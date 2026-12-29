//! GPU Compute Natural Paint, Multi-Bristle Dynamics, Dry-Brush, Granulation, Impasto &
//! Standard CSP Color-Mixing Stamp Engine (`natural_paint.rs`).
//!
//! Executes 100% on DX12 via `wgpu` Compute Shaders + `RGBA16F` / `R16F` sparse tile pools:
//! - Pass 1 (`cs_update_bristle_load`): Zero-readback GPU canvas pickup (active layer +
//!   optional `mixGroundColor` ground layers) into persistent 64-bristle `BrushLoadBuffer`
//!   honoring `autoClean: true/false`, all 4 `NaturalMixingMode`s (`blend`, `running_color`,
//!   `smear`, `impasto_mix`), Kubelka-Munk / OKLab mixing, depletion, and lateral bleed.
//! - Pass 2 (`cs_raster_natural_paint`): Per-tile `256×256` compute rasterizer for continuous
//!   bristle capsules + 5-band under-bed + hybrid stamp tips, 512×512 seamless surface
//!   heightfields (all 4 `GrainMappingMode`s + dual grain), `dryBrush` peak skipping with
//!   `penetrationCurve`, watercolor `granulation`, GPU `useBlur`/`blurStrength`, and simultaneous
//!   3D impasto `R16Float` heightfield accumulation (`depth`, `bristleRelief`, `edgeRidge`).
//! - Pass 3 (`cs_color_mix_pickup` + `cs_color_mix_stamp`): Zero-readback GPU 16×16 oriented
//!   `SpatialTipMixer` for non-bristle CSP `colorMixing` / blender / blur brushes.

use crate::gpu_texture::EngineTextures;
use crate::brush::shaders::{
    ANALYTICAL_ELLIPSE_SDF_WGSL, DUAL_BRUSH_COMBINE_WGSL, OKLAB_WET_EDGE_WGSL, PAPER_GRAIN_WGSL,
    TIP_SAMPLE_WGSL,
};
use crate::brush::{
    evaluate_csp_sensor, CompiledSensorLuts, DabPaintTelemetry, DualBrushCompositeMode,
    GpuBrushDab, GpuPaperTexture, GpuTipArray, NativeBrushConfig, NaturalPaintSettings,
    Xoshiro256StarStar,
};
use crate::document::{Document, LayerNode};
use crate::memory::{GpuTilePool, ScratchBackend};
use crate::natural_paint::bristle_ribbon::GpuBristleCapsule;
use crate::natural_paint::impasto::{
    CommittedNaturalPaintBatch, NaturalPaintCommitBegin, NaturalPaintTilePools,
};
use crate::natural_paint::pigment::{
    DirtyBrushGpuBank, GpuBristleSlot, MAX_BRISTLES, PIGMENT_WGSL, SPATIAL_TIP_GRID,
    TOTAL_BRISTLE_SLOTS,
};
use crate::stroke::{evaluate_fast_spline, CspTaperFactors};
use crate::tiles::{TileCoord, TILE_SIZE};
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::num::NonZeroU64;
use std::sync::{Arc, OnceLock};

const NP_UNIFORM_STRIDE: u64 = 256;

/// Packs the 8 neighboring tile slots around `coord` into 4 `u32`s (`16` bits per neighbor,
/// stored as `slot + 1`, with `0` meaning absent) so `use_blur` kernels can sample smoothly
/// across `256×256` tile boundaries without seams.
#[inline]
fn pack_blur_neighbor_slots(
    coord: TileCoord,
    coord_to_slot: &HashMap<TileCoord, u32>,
) -> [u32; 4] {
    let enc = |dx: i32, dy: i32| -> u32 {
        coord_to_slot
            .get(&TileCoord::new(coord.tx + dx, coord.ty + dy))
            .map(|&s| (s + 1).min(0xFFFF))
            .unwrap_or(0)
    };
    let tl = enc(-1, -1);
    let t = enc(0, -1);
    let tr = enc(1, -1);
    let l = enc(-1, 0);
    let r = enc(1, 0);
    let bl = enc(-1, 1);
    let b = enc(0, 1);
    let br = enc(1, 1);
    [
        tl | (t << 16),
        tr | (l << 16),
        r | (bl << 16),
        b | (br << 16),
    ]
}

/// Output of `cs_update_bristle_load` consumed by `cs_raster_natural_paint` (`128` bytes).
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct GpuResolvedCapsule {
    p0_p1: [f32; 4],
    geom: [f32; 4],
    strand: [f32; 4],
    motion: [f32; 4],
    /// `[r0, g0, b0, eff_alpha0]` — start-of-segment sRGB color & alpha.
    rgba0: [f32; 4],
    /// `[r1, g1, b1, eff_alpha1]` — end-of-segment sRGB color & alpha.
    rgba1: [f32; 4],
    /// `[load0, load1, h0, h1]` — start/end squeezed paint load & sculptural height.
    load_h: [f32; 4],
    /// `[wetness, pigment_strength, blur_strength, length_factor]`
    meta: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct PickupUniforms {
    /// `[fg_r, fg_g, fg_b, pigment_strength]`
    fg_pigment: [f32; 4],
    /// `[amount_of_paint, density_of_paint, color_stretch, wetness]`
    paint0: [f32; 4],
    /// `[depletion_rate, viscosity, charge_per_pressure, clumping]`
    paint1: [f32; 4],
    /// `[mixing_mode_u, spatial_mixing_u, mix_ground_u, capsule_count_u]`
    counts0: [u32; 4],
    /// `[total_slots_u, bristle_count_u, use_blur_u, perceptual_u]`
    counts1: [u32; 4],
    /// `[blur_strength, brush_size, auto_clean_u_f, init_paint_load]`
    extra: [f32; 4],
    /// `[grid_ox, grid_oy, grid_w, grid_h]` — O(1) dense bounding-box tile lookup grid
    grid_info: [i32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct RasterTileUniforms {
    /// `[tile_origin_x, tile_origin_y, tile_slot_f, 0.0]`
    tile_info: [f32; 4],
    /// `[dry_brush, granulation, penetration_curve, grain_strength]`
    surface0: [f32; 4],
    /// `[paper_scale, paper_rot_rad, dual_grain_depth, brush_size]`
    surface1: [f32; 4],
    /// `[impasto_depth, bristle_relief, edge_ridge, hardness]`
    impasto0: [f32; 4],
    /// `[grain_mode_u, impasto_enabled_u, alpha_lock_u, mixing_mode_u]`
    flags0: [u32; 4],
    /// `[has_surface_tex_u, has_dual_surface_u, has_tip_tex_u, use_blur_u]`
    flags1: [u32; 4],
    /// `[blur_strength, pigment_strength, anti_alias_f, opacity_cap]`
    extra: [f32; 4],
    /// `[sel_slot_f (-2=none, -1=default, >=0=tile slot), sel_default_f, 0.0, 0.0]`
    sel_info: [f32; 4],
    /// `[x0, y0, x1, y1]` — tight tile-local clipped pixel sub-rect in `[0..256]`
    rect: [u32; 4],
    /// `[bin_start, bin_count, track_cov_u, 0]` — per-tile binned capsule slice
    bin_info: [u32; 4],
    /// `[contrast_factor, brightness_norm, inverted_f, rand_cos]`
    paper_fx: [f32; 4],
    /// `[stroke_off_x, stroke_off_y, rand_sin, 0.0]`
    paper_off: [f32; 4],
    /// Packed 8-neighbor tile slots `(slot + 1) as u16` for seamless cross-tile `use_blur`
    blur_nb: [u32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct GpuColorMixStamp {
    /// `[x, y, rx, ry]`
    pos_rad: [f32; 4],
    /// `[angle_rad, opacity, pressure, hardness]`
    geom: [f32; 4],
    /// `[fg_r, fg_g, fg_b, amount_of_paint]`
    fg_amount: [f32; 4],
    /// `[density_of_paint, color_stretch, blur_strength, sub_tip_slice_f]`
    mix_params: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ColorMixPickupUniforms {
    /// `[stamp_x, stamp_y, rx, ry]`
    stamp_pos: [f32; 4],
    /// `[angle_rad, amount_of_paint, density_of_paint, color_stretch]`
    params0: [f32; 4],
    /// `[fg_r, fg_g, fg_b, pigment_strength]`
    fg_pigment: [f32; 4],
    /// `[wetness, blur_strength, pressure, step_norm]`
    params1: [f32; 4],
    /// `[mixing_mode_u, mix_ground_u, dry_media_flag_u, use_blur_u]`
    flags0: [u32; 4],
    /// `[perceptual_u, has_tip_tex_u, sub_tip_slice_u, 0]`
    flags1: [u32; 4],
    /// `[grid_ox, grid_oy, grid_w, grid_h]` — O(1) dense bounding-box tile lookup grid
    grid_info: [i32; 4],
    /// `[paper_size_x, paper_size_y, paper_offset_norm_x, paper_offset_norm_y]`
    paper0: [f32; 4],
    /// `[stroke_rand_off_x, stroke_rand_off_y, paper_brightness, paper_contrast]`
    paper1: [f32; 4],
    /// `[dry_media_str, paper_scale, paper_rot_rad, stroke_angle_rad]`
    paper_fx: [f32; 4],
    /// `[has_paper_u, grain_mapping_mode_u, paper_invert_u, emphasize_density_u]`
    paper_flags: [u32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ColorMixTileUniforms {
    /// `[tile_origin_x, tile_origin_y, tile_slot_f, alpha_lock_f]`
    tile_info: [f32; 4],
    /// `[stamp_x, stamp_y, rx, ry]`
    stamp_pos: [f32; 4],
    /// `[angle_rad, hardness, opacity_dab, density_of_paint]`
    geom: [f32; 4],
    /// `[pigment_strength, blur_strength, grain_strength, paper_scale]`
    fx0: [f32; 4],
    /// `[paper_rot_rad, sub_tip_slice_f, pressure, stroke_angle_rad]`
    fx1: [f32; 4],
    /// `[paper_size_x, paper_size_y, paper_offset_norm_x, paper_offset_norm_y]`
    paper0: [f32; 4],
    /// `[stroke_rand_off_x, stroke_rand_off_y, paper_brightness, paper_contrast]`
    paper1: [f32; 4],
    /// `[bg_r, bg_g, bg_b, amount_of_paint]`
    bg_amount: [f32; 4],
    /// `[flip_x, flip_y, sel_slot_f (-2=none, -1=default, >=0=tile slot), sel_default_f]`
    flip_sel: [f32; 4],
    /// `[x0, y0, x1, y1]` — tight tile-local clipped pixel sub-rect in `[0..256]`
    rect: [u32; 4],
    /// `[has_tip_tex_u, has_paper_tex_u, use_blur_u, anti_alias_u]`
    flags0: [u32; 4],
    /// `[paper_mode_u, grain_mapping_mode_u, paper_invert_u, emphasize_density_u]`
    flags1: [u32; 4],
    /// `[is_color_tip_u, is_dual_tone_tip_u, tip_layer_count_u, track_cov_u]`
    flags2: [u32; 4],
    /// `[dual_kind_i (0 off, 1 opacity, 2 color), dual_slot_i, dual_mode_i, mixing_mode_i]`
    dual_info: [i32; 4],
    /// `[step_norm, dry_media, csp_rules, 0.0]`; step_norm is the spacing-normalized deposition factor
    /// (`1.0` at ref spacing 0.25)
    step_info: [f32; 4],
    /// Packed 8-neighbor tile slots `(slot + 1) as u16` for seamless cross-tile `use_blur`
    blur_nb: [u32; 4],
}

const NP_BATCH_TILES: usize = 16;
const NP_BATCH_HEADER_BYTES: usize = 256;
const RASTER_BATCH_BYTES: u64 =
    (NP_BATCH_HEADER_BYTES + NP_BATCH_TILES * std::mem::size_of::<RasterTileUniforms>()) as u64;
const CMIX_STAMP_BATCH_BYTES: u64 =
    (NP_BATCH_HEADER_BYTES + NP_BATCH_TILES * std::mem::size_of::<ColorMixTileUniforms>()) as u64;
const MAX_NP_PASSES_PER_ENCODER: usize = 24;

const _: () = assert!(std::mem::size_of::<RasterTileUniforms>() <= NP_UNIFORM_STRIDE as usize);
const _: () = assert!(std::mem::size_of::<ColorMixTileUniforms>() <= NP_UNIFORM_STRIDE as usize);
const _: () = assert!(std::mem::size_of::<ColorMixPickupUniforms>() <= NP_UNIFORM_STRIDE as usize);
const _: () = assert!(std::mem::size_of::<CmixResolveUniforms>() <= NP_UNIFORM_STRIDE as usize);
const _: () = assert!(RASTER_BATCH_BYTES % 256 == 0);
const _: () = assert!(CMIX_STAMP_BATCH_BYTES % 256 == 0);

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct CmixResolveUniforms {
    /// `[TL, T, TR, L]` 3×3 neighbor slots in `cmix_cov`
    n0: [i32; 4],
    /// `[C, R, BL, B]` (`C` is the tile's own slot)
    n1: [i32; 4],
    /// `[BR, radius_px, alpha_lock_i, wet_active_i]`
    n2: [i32; 4],
    /// `[wet_edge, opacity_cap, alpha_power, value_power]`
    params: [f32; 4],
}

fn build_bristle_pickup_wgsl() -> String {
    format!(
        r#"
{PIGMENT_WGSL}

struct BristleSlot {{
    color_load: vec4<f32>,
    dirty_wet: vec4<f32>,
    state_carry: vec4<f32>,
    fg_meta: vec4<f32>,
}};

struct RawCapsule {{
    p0_p1: vec4<f32>,
    geom: vec4<f32>,
    strand: vec4<f32>,
    motion: vec4<f32>,
    phys: vec4<f32>,
}};

struct ResolvedCapsule {{
    p0_p1: vec4<f32>,
    geom: vec4<f32>,
    strand: vec4<f32>,
    motion: vec4<f32>,
    rgba0: vec4<f32>,
    rgba1: vec4<f32>,
    load_h: vec4<f32>,
    cap_meta: vec4<f32>,
}};

struct PickupUniforms {{
    fg_pigment: vec4<f32>,
    paint0: vec4<f32>,
    paint1: vec4<f32>,
    counts0: vec4<u32>,
    counts1: vec4<u32>,
    extra: vec4<f32>,
    grid_info: vec4<i32>,
}};

@group(0) @binding(0) var<uniform> u: PickupUniforms;
@group(0) @binding(1) var color_pool: texture_2d_array<f32>;
@group(0) @binding(2) var ground_pool: texture_2d_array<f32>;
@group(0) @binding(3) var<storage, read> tile_grid: array<i32>;
@group(0) @binding(4) var<storage, read> capsules_in: array<RawCapsule>;
@group(0) @binding(5) var<storage, read_write> bristle_load: array<BristleSlot>;
@group(0) @binding(6) var<storage, read_write> capsules_out: array<ResolvedCapsule>;

// O(1) dense bounding-box tile slot lookup (1 array load, ZERO O(T) linear scan!)
fn find_tile_slot(tx: i32, ty: i32) -> i32 {{
    let gx = tx - u.grid_info.x;
    let gy = ty - u.grid_info.y;
    if (gx < 0 || gy < 0 || gx >= u.grid_info.z || gy >= u.grid_info.w) {{
        return -1;
    }}
    return tile_grid[u32(gy * u.grid_info.z + gx)];
}}

fn div_floor_256(v: i32) -> i32 {{
    if (v >= 0) {{ return v / 256; }}
    return -(((-v) + 255) / 256);
}}

fn sample_canvas_doc(px: f32, py: f32) -> vec4<f32> {{
    let ix = i32(floor(px));
    let iy = i32(floor(py));
    let tx = div_floor_256(ix);
    let ty = div_floor_256(iy);
    let slot = find_tile_slot(tx, ty);
    if (slot < 0) {{
        return vec4<f32>(0.0);
    }}
    let lx = clamp(ix - tx * 256, 0, 255);
    let ly = clamp(iy - ty * 256, 0, 255);
    let active_px = textureLoad(color_pool, vec2<i32>(lx, ly), slot, 0);
    if (u.counts0.z == 0u) {{
        return active_px;
    }}
    let ground = textureLoad(ground_pool, vec2<i32>(lx, ly), slot, 0);
    let sa = clamp(active_px.a, 0.0, 1.0);
    let ga = clamp(ground.a, 0.0, 1.0);
    let out_a = sa + ga * (1.0 - sa);
    if (out_a <= 1e-5) {{
        return vec4<f32>(0.0);
    }}
    let rgb = (active_px.rgb * sa + ground.rgb * ga * (1.0 - sa)) / out_a;
    return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
}}

fn sample_canvas_footprint(x: f32, y: f32, radius: f32) -> vec4<f32> {{
    let off = clamp(radius * 0.45, 0.5, 6.0);
    let c0 = sample_canvas_doc(x, y);
    let c1 = sample_canvas_doc(x + off, y);
    let c2 = sample_canvas_doc(x - off, y);
    let c3 = sample_canvas_doc(x, y + off);
    let c4 = sample_canvas_doc(x, y - off);
    let sum_a = c0.a * 2.0 + c1.a + c2.a + c3.a + c4.a;
    if (sum_a <= 1e-4) {{
        return vec4<f32>(0.0);
    }}
    let rgb = (c0.rgb * c0.a * 2.0 + c1.rgb * c1.a + c2.rgb * c2.a + c3.rgb * c3.a + c4.rgb * c4.a) / sum_a;
    return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(sum_a / 6.0, 0.0, 1.0));
}}

fn mix_paint_color(c1: vec3<f32>, c2: vec3<f32>, t: f32) -> vec3<f32> {{
    let p_str = clamp(u.fg_pigment.w, 0.0, 1.0);
    if (p_str > 0.01) {{
        return mix_pigments_srgb(c1, c2, t, p_str);
    }}
    if (u.counts1.w != 0u) {{
        return mix_oklab_srgb(c1, c2, t);
    }}
    return lin_to_srgb(mix(srgb_to_lin(c1), srgb_to_lin(c2), clamp(t, 0.0, 1.0)));
}}

@compute @workgroup_size(128, 1, 1)
fn cs_update_bristle_load(@builtin(global_invocation_id) gid: vec3<u32>) {{
    let tid = gid.x;
    let is_spatial = (u.counts0.y != 0u);
    let total_slots = max(u.counts1.x, 69u);
    if (!is_spatial && tid != 0u) {{
        return;
    }}
    if (tid >= total_slots) {{
        return;
    }}

    let cap_count = u.counts0.w;
    let mode = u.counts0.x;
    let eff_amount = clamp(u.paint0.x, 0.0, 1.0);
    let density = clamp(u.paint0.y, 0.0, 1.0);
    let stretch = clamp(u.paint0.z, 0.0, 1.0);
    let wetness = clamp(u.paint0.w, 0.0, 1.0);
    let depletion = clamp(u.paint1.x, 0.0, 1.0);
    let viscosity = clamp(u.paint1.y, 0.0, 1.0);
    let charge_p = clamp(u.paint1.z, 0.0, 1.0);
    let fg = u.fg_pigment.xyz;
    let init_load = clamp(u.extra.w, 0.0, 1.0);
    let max_slot_f = f32(total_slots - 1u);

    let is_pure_blender = (mode == 2u) || (eff_amount <= 0.005);
    let is_full_fresh = (!is_pure_blender) && (eff_amount >= 0.995);
    let viscosity_resist = 1.0 - viscosity * 0.50;
    let mode_pickup_mult = select(select(0.90, 1.35, mode == 1u), 1.05, mode == 3u);

    var slot = bristle_load[tid];
    var prev_step_dist = -1e9;
    var prev_step_pos = vec2<f32>(-1e9, -1e9);

    var prev_out_rgb = slot.color_load.rgb;
    var prev_out_load = clamp(slot.color_load.w, 0.0, 1.0);
    if (is_pure_blender) {{
        prev_out_load = clamp(slot.state_carry.x, 0.0, 1.0);
    }}

    for (var i: u32 = 0u; i < cap_count; i = i + 1u) {{
        let cap = capsules_in[i];
        let b_idx = u32(clamp(cap.strand.x + 0.5, 0.0, max_slot_f));
        if (is_spatial && b_idx != tid) {{
            continue;
        }}

        var cur_rgb = slot.color_load.rgb;
        var cur_load = clamp(slot.color_load.w, 0.0, 1.0);
        var carry_a = clamp(slot.state_carry.x, 0.0, 1.0);
        var has_canvas = slot.state_carry.y;

        let pressure = clamp(cap.geom.z, 0.05, 1.0);
        let seg_vec = cap.p0_p1.zw - cap.p0_p1.xy;
        let ds = length(seg_vec);
        let length_f = clamp(cap.phys.w, 0.32, 1.0);
        // Per-capsule paint-contact factor (outer-flank feathering x staggered touchdown entry)
        let flank_drop = clamp(cap.strand.z, 0.05, 1.0);
        let flags_bits = u32(cap.strand.w + 0.5);
        let is_underbed = ((flags_bits & 1u) != 0u);

        let same_nonspatial_substep = (!is_spatial)
            && (i > 0u)
            && (cap_count > 8u)
            && (abs(cap.motion.y - prev_step_dist) <= 0.01)
            && (length(cap.p0_p1.zw - prev_step_pos) <= max(u.extra.y * 1.6, 12.0));

        var start_rgb = prev_out_rgb;
        var start_load = prev_out_load;

        if (!same_nonspatial_substep) {{
            prev_step_dist = cap.motion.y;
            prev_step_pos = cap.p0_p1.zw;

            // 1. Per-bristle paint depletion along stroke arc (shorter outer bristles exhaust earlier -> dry-brush tail!)
            if (!is_pure_blender && depletion > 0.001 && ds > 0.0) {{
                let exhaust_dist = 110.0 + (1.0 - depletion) * 1150.0;
                let load_endurance = 1.0 - eff_amount * 0.25;
                let drop = (ds / exhaust_dist)
                    * depletion
                    * (1.0 / length_f)
                    * load_endurance
                    * (1.15 - charge_p * pressure * 0.45);
                cur_load = max(0.0, cur_load - drop);
            }}

            // 2. Sample LEADING tip `p1` (+ slight forward lookahead) so forward motion reads TRUE
            //    underlying canvas pigment without self-dilution, while loops pick up earlier passes!
            var canvas = vec4<f32>(0.0);
            if (!is_full_fresh) {{
                let r = max(cap.geom.x, cap.geom.y);
                var sample_pt = cap.p0_p1.zw;
                if (ds > 0.25) {{
                    let dir = seg_vec / ds;
                    sample_pt = sample_pt + dir * min(r * 0.35, 2.5);
                }}
                canvas = sample_canvas_footprint(sample_pt.x, sample_pt.y, r);
            }}

            // 3. Exact pre-Rust continuous-distance equilibrium pigment mixing (`SpatialBristleReservoir::stepBristle`)
            if (is_full_fresh) {{
                cur_rgb = fg;
                carry_a = 1.0;
            }} else if (canvas.a > 0.015 && (wetness > 0.005 || is_pure_blender)) {{
                if (is_pure_blender) {{
                    if (has_canvas < 0.5) {{
                        cur_rgb = canvas.rgb;
                        carry_a = canvas.a;
                        has_canvas = 1.0;
                        // First touch of wet paint: the segment must start from the paint just
                        // picked up, not from the clean reservoir (which is the foreground color
                        // and used to smear a foreground-colored / muddy streak at every
                        // blender touchdown).
                        start_rgb = cur_rgb;
                        start_load = carry_a;
                    }} else {{
                        let smudge_dist = (7.0 + stretch * 46.0) * (0.70 + viscosity * 0.55);
                        let pickup = select(
                            min(0.75, canvas.a * viscosity_resist * 0.45),
                            1.0 - exp(-(ds * canvas.a * viscosity_resist * (0.55 + 0.45 * pressure)) / smudge_dist),
                            ds > 0.0
                        );
                        cur_rgb = mix_paint_color(cur_rgb, canvas.rgb, pickup);
                        carry_a = min(1.0, carry_a * 0.72 + canvas.a * 0.28);
                    }}
                }} else {{
                    // Loaded brush crossing wet paint: true physical equilibrium between canvas & fresh fg!
                    // Per-bristle marbled pickup variation: outer bristles & protruding hairs pick up rich
                    // underlying pigment (vivid green halo & picked-up streaks), while thick loaded belly
                    // tufts preserve luminous fresh color (just like real hog-bristle oil!).
                    let abs_off = abs(cap.strand.y);
                    let br_hash = fract(sin(f32(tid) * 12.9898 + 4.1414) * 43758.5453);
                    let edge_boost = 0.72 + abs_off * abs_off * 0.90;
                    let strand_var = 0.56 + br_hash * 0.88;
                    let length_pick = 0.85 + length_f * 0.30;
                    let bristle_pickup_mod = select(
                        clamp(edge_boost * strand_var * length_pick, 0.42, 1.85),
                        0.72,
                        is_underbed
                    );

                    let amount_allowance = max(0.0, 1.0 - pow(eff_amount, 1.9));
                    let load_ratio = select(0.0, min(1.0, cur_load / init_load), init_load > 0.05);
                    let depletion_pickup_boost = (1.0 - load_ratio) * 0.40 * (1.0 - eff_amount * 0.50);

                    // Bristle-scale wet pickup vs. the brush's own fresh paint reservoir: a well
                    // loaded brush keeps its color and only gradually marbles in the wet canvas paint.
                    let w_canvas = 1.35
                        * wetness
                        * canvas.a
                        * viscosity_resist
                        * mode_pickup_mult
                        * bristle_pickup_mod
                        * (0.30 + amount_allowance * 0.70 + depletion_pickup_boost)
                        * (0.55 + 0.45 * pressure);
                    let w_fresh = eff_amount
                        * (0.40 + 0.60 * cur_load)
                        * select(2.1, 1.6, mode == 1u);
                    let w_total = w_canvas + w_fresh;
                    let eq_fresh_ratio = select(1.0, w_fresh / w_total, w_total > 1e-4);

                    let eq_color = mix_paint_color(canvas.rgb, fg, eq_fresh_ratio);
                    // Large paint reservoirs (heavy load, big brushes) change color slowly along the stroke
                    let size_scale = clamp(u.extra.y / 60.0, 0.5, 3.0);
                    let char_dist = (48.0 + stretch * 130.0)
                        * (0.70 + viscosity * 0.55)
                        * (0.45 + 1.1 * eff_amount * max(load_ratio, 0.25))
                        * size_scale;
                    let step_rate = select(
                        min(0.35, (1.0 - eq_fresh_ratio) * 0.50 * canvas.a),
                        1.0 - exp(-(ds * max(0.45, w_total)) / char_dist),
                        ds > 0.0
                    );
                    cur_rgb = mix_paint_color(cur_rgb, eq_color, step_rate);
                    carry_a = min(1.0, max(carry_a, 0.50 + cur_load * 0.50));
                    has_canvas = 1.0;
                }}
            }} else if (ds > 0.0) {{
                // Moving over dry / unpainted canvas
                if (is_pure_blender) {{
                    if (has_canvas >= 0.5) {{
                        let drag_dist = max(28.0, stretch * 720.0);
                        let decay = 1.0 - exp(-ds / drag_dist);
                        carry_a = max(0.0, carry_a * (1.0 - decay * 1.45));
                    }}
                }} else if (has_canvas >= 0.5 && cur_load > 0.02) {{
                    // Smoothly recover toward loaded fg color as picked-up streaks trail off
                    let recover_dist = max(24.0, (0.20 + stretch * 0.80) * (220.0 / max(0.18, eff_amount)));
                    let recover = 1.0 - exp(-ds / recover_dist);
                    cur_rgb = mix_paint_color(cur_rgb, fg, recover);
                }}
            }}

            slot.color_load = vec4<f32>(cur_rgb, cur_load);
            slot.dirty_wet = vec4<f32>(cur_rgb, wetness);
            slot.state_carry = vec4<f32>(carry_a, has_canvas, fg.r, fg.g);
            slot.fg_meta.x = fg.b;
            slot.fg_meta.w = 1.0;
        }}

        // Effective squeezed load under stylus pressure
        let squeezed_load = select(
            clamp(cur_load * (1.0 - charge_p * 0.32 + charge_p * 0.62 * pressure), 0.0, 1.0),
            carry_a,
            is_pure_blender
        );
        let load_cov = select(
            min(1.0, pow(max(0.0, squeezed_load), 0.58) * 1.12),
            carry_a,
            is_pure_blender
        );
        let pressure_alpha = 0.50 + 0.50 * pow(pressure, 0.70);
        let step_a = clamp(density * load_cov * pressure_alpha, 0.0, 1.0);

        // If pure blender hasn't touched canvas paint yet, emit zero alpha
        let blender_gate = select(1.0, select(0.0, 1.0, has_canvas >= 0.5), is_pure_blender);
        let eff_a0 = clamp(step_a * cap.phys.x * blender_gate, 0.0, 1.0);
        let eff_a1 = clamp(step_a * cap.geom.w * blender_gate, 0.0, 1.0);

        let eff_load0 = clamp(start_load * flank_drop * blender_gate, 0.0, 1.0);
        let eff_load1 = clamp(squeezed_load * flank_drop * blender_gate, 0.0, 1.0);

        let h_mod = (0.28 + 0.72 * squeezed_load) * (0.45 + 0.55 * pressure) * blender_gate;
        let h0 = select(cap.phys.y * h_mod, eff_load0 * cap.phys.y, is_underbed);
        let h1 = select(cap.phys.z * h_mod, eff_load1 * cap.phys.z, is_underbed);

        prev_out_rgb = cur_rgb;
        prev_out_load = squeezed_load;

        var out_cap: ResolvedCapsule;
        out_cap.p0_p1 = cap.p0_p1;
        out_cap.geom = cap.geom;
        out_cap.strand = cap.strand;
        out_cap.motion = cap.motion;
        out_cap.rgba0 = vec4<f32>(start_rgb, eff_a0);
        out_cap.rgba1 = vec4<f32>(cur_rgb, eff_a1);
        out_cap.load_h = vec4<f32>(eff_load0, eff_load1, h0, h1);
        out_cap.cap_meta = vec4<f32>(wetness, u.fg_pigment.w, u.extra.x, length_f);
        capsules_out[i] = out_cap;
    }}

    bristle_load[tid] = slot;
}}
"#
    )
}

fn build_natural_paint_raster_wgsl() -> String {
    format!(
        r#"
{PIGMENT_WGSL}

struct ResolvedCapsule {{
    p0_p1: vec4<f32>,
    geom: vec4<f32>,
    strand: vec4<f32>,
    motion: vec4<f32>,
    rgba0: vec4<f32>,
    rgba1: vec4<f32>,
    load_h: vec4<f32>,
    cap_meta: vec4<f32>,
}};

struct RasterTileUniforms {{
    tile_info: vec4<f32>,
    surface0: vec4<f32>,
    surface1: vec4<f32>,
    impasto0: vec4<f32>,
    flags0: vec4<u32>,
    flags1: vec4<u32>,
    extra: vec4<f32>,
    sel_info: vec4<f32>,
    rect: vec4<u32>,
    bin_info: vec4<u32>,
    paper_fx: vec4<f32>,
    paper_off: vec4<f32>,
    blur_nb: vec4<u32>,
}};

struct RasterTileBatch {{
    // batch_info = [cell_wg_x, cell_wg_y, cols, job_count]
    batch_info: vec4<u32>,
    _pad: array<vec4<u32>, 15>,
    jobs: array<RasterTileUniforms, 16>,
}};

@group(0) @binding(0) var<uniform> batch: RasterTileBatch;
@group(0) @binding(1) var color_pool: texture_2d_array<f32>;
@group(0) @binding(2) var height_pool: texture_2d_array<f32>;
@group(0) @binding(3) var surface_tex: texture_2d<f32>;
@group(0) @binding(4) var dual_surface_tex: texture_2d<f32>;
@group(0) @binding(5) var tip_array: texture_2d_array<f32>;
@group(0) @binding(6) var<storage, read> capsules: array<ResolvedCapsule>;
@group(0) @binding(7) var dst_color: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var dst_height: texture_storage_2d<r32float, write>;
@group(0) @binding(9) var sel_mask_atlas: texture_2d_array<f32>;
@group(0) @binding(10) var<storage, read> binned_indices: array<u32>;
@group(0) @binding(11) var cov_pool: texture_2d_array<f32>;
@group(0) @binding(12) var dst_cov: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var surface_sampler: sampler;

// High-DPI 2x oversampled bilinear + 2-tap rotated-grid anti-aliased surface heightfield lookup
// matching `evaluateMappedSurfaceHeight` in `NaturalPaintRenderer.ts`!
fn sample_surface_height(
    u: RasterTileUniforms,
    doc_px: vec2<f32>,
    arc_u: f32,
    across_v: f32,
    half_brush_w: f32,
    seg_cos: f32,
    seg_sin: f32,
) -> f32 {{
    if (u.flags1.x == 0u) {{
        return 0.5;
    }}
    let dims = max(vec2<f32>(textureDimensions(surface_tex, 0)), vec2<f32>(1.0));
    let inv_scale = 1.0 / max(u.surface1.x, 0.05);
    let rot = u.surface1.y;
    let mode = u.flags0.x;

    var p = doc_px;
    if (mode == 1u) {{
        // BrushAligned: brush-local tangent/normal frame
        p = vec2<f32>(
            doc_px.x * seg_cos + doc_px.y * seg_sin,
            -doc_px.x * seg_sin + doc_px.y * seg_cos,
        );
    }} else if (mode == 2u) {{
        // StrokeFlow: continuous UV along stroke arcLength & across brush width
        p = vec2<f32>(arc_u, across_v * max(8.0, half_brush_w));
    }} else if (mode == 3u) {{
        // RandomPerStroke: deterministic random rotation & offset per stroke
        let rc = u.paper_fx.w;
        let rs = u.paper_off.z;
        p = vec2<f32>(
            doc_px.x * rc - doc_px.y * rs + u.paper_off.x,
            doc_px.x * rs + doc_px.y * rc + u.paper_off.y,
        );
    }}

    var tp = p * inv_scale;
    if (abs(rot) > 1e-4) {{
        let c = cos(rot);
        let s = sin(rot);
        tp = vec2<f32>(tp.x * c - tp.y * s, tp.x * s + tp.y * c);
    }}

    // 2x-DPI oversampled texels (`SURFACE_TEXELS_PER_PX = 2.0`) with mipmapped 2-tap rotated-grid AA
    let texels_per_px = select(1.0, 2.0, dims.x >= 768.0);
    let surf_lod = max(0.0, log2(max(0.25, texels_per_px * inv_scale)));
    let htp = tp * texels_per_px;
    let inv_dims = vec2<f32>(1.0) / dims;
    let uv_a = (htp + vec2<f32>(-0.32, 0.24)) * inv_dims;
    let uv_b = (htp + vec2<f32>(0.32, -0.24)) * inv_dims;
    let g_a = textureSampleLevel(surface_tex, surface_sampler, uv_a, surf_lod).r;
    let g_b = textureSampleLevel(surface_tex, surface_sampler, uv_b, surf_lod).r;
    var g = (g_a + g_b) * 0.5;

    if (u.flags1.y != 0u && u.surface1.z > 0.01) {{
        let d2 = max(vec2<f32>(textureDimensions(dual_surface_tex, 0)), vec2<f32>(1.0));
        let uv2 = (htp * 1.35) / d2;
        let dual_lod = max(0.0, log2(max(0.25, texels_per_px * inv_scale * 1.35)));
        let dg = textureSampleLevel(dual_surface_tex, surface_sampler, uv2, dual_lod).r;
        g = mix(g, dg, clamp(u.surface1.z * 0.5, 0.0, 0.5));
    }}

    if (u.paper_fx.z > 0.5) {{
        g = 1.0 - g;
    }}
    g = g + u.paper_fx.y;
    g = (g - 0.5) * u.paper_fx.x + 0.5;
    return clamp(g, 0.0, 1.0);
}}

// Physical paint <-> canvas tooth contact.
// `avail` is the paint actually available at the contact patch (bristle load x pressure x tilt):
// - loaded bristles under real pressure flood every canvas valley (solid buttery body, zero grid)
// - as paint runs out (stroke tails, touchdown, flicked outer hairs, dry brush) only the raised
//   weave peaks are caught, breaking the stroke into the crisp dotted "dry brush" texture.
fn evaluate_tooth_contact(
    h_canvas: f32,
    avail: f32,
    grain_depth: f32,
    dry_brush: f32,
) -> f32 {{
    let a = clamp(avail, 0.0, 1.0);
    let starve = 1.0 - a;
    // Allow subtle woven-canvas tooth drag for high dry_brush / grain_depth even at mid-pressure
    // (classical linen scumble/glaze feel), while heavy-body loaded pressure still floods cleanly.
    let base_dry = max(0.0, dry_brush - 0.36) * 0.48 + max(0.0, grain_depth - 0.42) * 0.24;
    let mid_tooth = base_dry * (1.0 - a * 0.55);
    let dryness = clamp(
        starve * starve * (0.58 + dry_brush * 0.92)
            + starve * (dry_brush * 0.36 + grain_depth * 0.22)
            + mid_tooth
            - 0.02,
        0.0,
        1.0,
    );
    if (dryness <= 0.001) {{
        return 1.0;
    }}
    // Threshold rises toward the weave peaks as the brush dries out
    let cutoff = dryness * 0.96 - 0.08;
    let soft = 0.12 + (1.0 - dryness) * 0.12;
    let caught = smoothstep(cutoff - soft, cutoff + soft, h_canvas);
    return mix(1.0, caught, clamp(dryness * 2.15, 0.0, 1.0));
}}

// Fraction of the wet relief that survives under a brush pass of coverage `a`
// (0.92 contact x 78% flattening; full coverage keeps 28% of the old body).
fn np_relief_keep(a: f32) -> f32 {{
    return max(1.0 - 0.7176 * clamp(a, 0.0, 1.0), 0.05);
}}

// Integer (PCG) hash of an integer-valued lattice coordinate. The previous `fract(sin(x) * 43758)`
// hash relied on `sin` of arguments in the 1e4..1e5 range, where DX12/Vulkan drivers only
// guarantee accuracy within [-pi, pi]: along long strokes the clumping noise degenerated into
// repeating/blocky patterns that differed per GPU vendor.
fn np_hash11(p: f32) -> f32 {{
    var h = bitcast<u32>(i32(floor(p))) * 747796405u + 2891336453u;
    h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
    h = (h >> 22u) ^ h;
    return f32(h) * (1.0 / 4294967296.0);
}}

// Smooth 1D value noise (C1) used for along-stroke paint clumping on every bristle track
fn np_vnoise1(x: f32) -> f32 {{
    let i = floor(x);
    let f = x - i;
    let w = f * f * (3.0 - 2.0 * f);
    return mix(np_hash11(i), np_hash11(i + 1.0), w);
}}

fn np_unpack_blur_nb(nb: vec4<u32>, ox: i32, oy: i32, center_slot: i32) -> i32 {{
    if (ox == 0 && oy == 0) {{
        return center_slot;
    }}
    var raw: u32 = 0u;
    if (oy < 0) {{
        if (ox < 0) {{ raw = nb.x & 0xffffu; }}
        else if (ox == 0) {{ raw = nb.x >> 16u; }}
        else {{ raw = nb.y & 0xffffu; }}
    }} else if (oy == 0) {{
        if (ox < 0) {{ raw = nb.y >> 16u; }}
        else {{ raw = nb.z & 0xffffu; }}
    }} else {{
        if (ox < 0) {{ raw = nb.z >> 16u; }}
        else if (ox == 0) {{ raw = nb.w & 0xffffu; }}
        else {{ raw = nb.w >> 16u; }}
    }}
    if (raw == 0u) {{
        return -1;
    }}
    return i32(raw - 1u);
}}

fn np_load_color_nb(nb: vec4<u32>, center_slot: i32, px: i32, py: i32) -> vec4<f32> {{
    var ox = 0;
    var lx = px;
    if (lx < 0) {{
        ox = -1;
        lx = lx + 256;
    }} else if (lx >= 256) {{
        ox = 1;
        lx = lx - 256;
    }}
    var oy = 0;
    var ly = py;
    if (ly < 0) {{
        oy = -1;
        ly = ly + 256;
    }} else if (ly >= 256) {{
        oy = 1;
        ly = ly - 256;
    }}
    let s = np_unpack_blur_nb(nb, ox, oy, center_slot);
    if (s < 0) {{
        return textureLoad(color_pool, vec2<i32>(clamp(px, 0, 255), clamp(py, 0, 255)), center_slot, 0);
    }}
    return textureLoad(color_pool, vec2<i32>(clamp(lx, 0, 255), clamp(ly, 0, 255)), s, 0);
}}

var<workgroup> np_wg_mask: array<atomic<u32>, 8>;
var<workgroup> np_wg_bin_count: u32;

@compute @workgroup_size(16, 16, 1)
fn cs_raster_natural_paint(
    @builtin(local_invocation_id) lid: vec3<u32>,
    @builtin(local_invocation_index) lidx: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {{
    let cell_wg_x = max(1u, batch.batch_info.x);
    let cell_wg_y = max(1u, batch.batch_info.y);
    let tile_col = wid.x / cell_wg_x;
    let tile_row = wid.y / cell_wg_y;
    let tile_idx = tile_row * 4u + tile_col;
    if (tile_col >= 4u || tile_row >= 4u || tile_idx >= batch.batch_info.w) {{
        return;
    }}
    let u = batch.jobs[tile_idx];
    let local_wg_x = wid.x - tile_col * cell_wg_x;
    let local_wg_y = wid.y - tile_row * cell_wg_y;
    let lx = u.rect.x + local_wg_x * 16u + lid.x;
    let ly = u.rect.y + local_wg_y * 16u + lid.y;
    let in_rect = (lx < u.rect.z && ly < u.rect.w);
    let lp = vec2<i32>(i32(min(lx, 255u)), i32(min(ly, 255u)));
    let dst_p = vec2<i32>(i32(tile_col * 256u + min(lx, 255u)), i32(tile_row * 256u + min(ly, 255u)));
    let slot = i32(u.tile_info.z + 0.5);
    let track_cov = (u.bin_info.z != 0u);
    var cur_col = vec4<f32>(0.0);
    var cur_h = 0.0;
    var meta_in = vec4<f32>(0.0);
    var sel_a = 1.0;
    if (in_rect) {{
        cur_col = textureLoad(color_pool, lp, slot, 0);
        cur_h = max(textureLoad(height_pool, lp, slot, 0).r, 0.0);
        if (track_cov) {{
            meta_in = textureLoad(cov_pool, lp, slot, 0);
        }}
        let sel_slot = i32(round(u.sel_info.x));
        if (sel_slot >= 0) {{
            sel_a = textureLoad(sel_mask_atlas, lp, sel_slot, 0).r;
        }} else if (sel_slot == -1) {{
            sel_a = u.sel_info.y;
        }}
    }}
    // Per-pixel stroke state (cleared when a tile is first touched by a stroke):
    //   r: accumulated stroke coverage, g: last arc position, b: last bristle,
    //   a: relief height at the start of the current pass (order-independent re-sculpting)
    var stroke_a = meta_in.r;
    var last_arc_u = select(-9999.0, (meta_in.g - 1.0) * 10.0, meta_in.g > 0.5);
    var last_bristle = i32(round(meta_in.b)) - 2; // -2=none, -1=underbed, 0..63=bristle
    var pass_base_h = meta_in.a;

    let bin_start = u.bin_info.x;
    if (lidx == 0u) {{
        np_wg_bin_count = u.bin_info.y;
    }}
    let bin_count = workgroupUniformLoad(&np_wg_bin_count);
    if (bin_count == 0u) {{
        if (in_rect) {{
            textureStore(dst_color, dst_p, cur_col);
            textureStore(dst_height, dst_p, vec4<f32>(cur_h, 0.0, 0.0, 0.0));
            if (track_cov) {{
                textureStore(dst_cov, dst_p, meta_in);
            }}
        }}
        return;
    }}

    let doc_pos = vec2<f32>(u.tile_info.x + f32(lx) + 0.5, u.tile_info.y + f32(ly) + 0.5);
    let wg_min = u.tile_info.xy + vec2<f32>(
        f32(u.rect.x + local_wg_x * 16u),
        f32(u.rect.y + local_wg_y * 16u),
    );
    let wg_max = wg_min + vec2<f32>(16.0);
    let dry_brush = clamp(u.surface0.x, 0.0, 1.0);
    let granulation = clamp(u.surface0.y, 0.0, 1.0);
    let pen_curve = clamp(u.surface0.z, 0.25, 3.0);
    let pen_is_linear = abs(pen_curve - 1.0) < 0.005;
    let grain_depth = clamp(u.surface0.w, 0.0, 1.0);
    let has_grain_or_dry = (grain_depth > 0.005) || (dry_brush > 0.005);
    let need_surf = has_grain_or_dry || (granulation > 0.005);
    let has_static_grain = (u.flags0.x == 0u) || (u.flags0.x == 3u);

    let impasto_enabled = (u.flags0.y != 0u);
    let bristle_relief = select(0.40, clamp(u.impasto0.y, 0.0, 1.5), impasto_enabled);
    let hardness = clamp(u.impasto0.w, 0.0, 1.0);
    let alpha_lock = (u.flags0.z != 0u);
    let mode = u.flags0.w;
    let base_alpha_lock = cur_col.a;
    let use_blur = (u.flags1.w != 0u) && (u.extra.x > 0.01);
    let blur_str = clamp(u.extra.x, 0.0, 1.0);
    let pigment_str = clamp(u.extra.y, 0.0, 1.0);

    let half_brush_w = max(2.0, u.surface1.w * 0.5);
    let self_pass_window = max(14.0, half_brush_w * 0.90);
    // Anti-aliased strand edge width in px (softer brushes -> softer bristle edges)
    let edge_soft = clamp(1.05 + (1.0 - hardness) * 1.1, 1.0, 2.4);
    // Bristle crest width relative to the strand's coverage radius: narrow crests carve visible
    // parallel grooves between neighboring bristles while coverage stays solid.
    let crest_frac = clamp(0.94 - bristle_relief * 0.26, 0.62, 0.94);
    let inv_crest = 1.0 / crest_frac;

    var has_static_h = false;
    var static_h_canvas = 0.5;
    var has_gran_h = false;
    var gran_h = 0.5;
    var did_paint_hit = false;
    var max_blur_f = 0.0;
    let can_paint = in_rect && (sel_a > 0.001);

    // Cooperative 16×16 workgroup capsule AABB culling in SLM: tests 256 capsules in parallel once
    // per 16×16 block so pixels only iterate the few capsules actually touching their block!
    for (var base: u32 = 0u; base < bin_count; base = base + 256u) {{
        if (lidx < 8u) {{
            atomicStore(&np_wg_mask[lidx], 0u);
        }}
        workgroupBarrier();

        let local_i = base + lidx;
        if (local_i < bin_count) {{
            let c_test = capsules[binned_indices[bin_start + local_i]];
            if (c_test.rgba0.a > 0.002 || c_test.rgba1.a > 0.002) {{
                let tp0 = c_test.p0_p1.xy;
                let tp1 = c_test.p0_p1.zw;
                let tr = max(c_test.geom.x, c_test.geom.y) + edge_soft + 0.5;
                if (max(tp0.x, tp1.x) + tr >= wg_min.x && min(tp0.x, tp1.x) - tr <= wg_max.x &&
                    max(tp0.y, tp1.y) + tr >= wg_min.y && min(tp0.y, tp1.y) - tr <= wg_max.y) {{
                    atomicOr(&np_wg_mask[lidx >> 5u], 1u << (lidx & 31u));
                }}
            }}
        }}
        workgroupBarrier();

        if (can_paint) {{
            for (var w: u32 = 0u; w < 8u; w = w + 1u) {{
                var bits = atomicLoad(&np_wg_mask[w]);
                loop {{
                    if (bits == 0u) {{
                        break;
                    }}
                    let b = firstTrailingBit(bits);
                    bits = bits & (bits - 1u);
                    let bi = base + w * 32u + b;
                    let cap = capsules[binned_indices[bin_start + bi]];
                    let a0 = cap.rgba0.a;
                    let a1 = cap.rgba1.a;
                    if (a0 <= 0.002 && a1 <= 0.002) {{
                        continue;
                    }}

        let p0 = cap.p0_p1.xy;
        let p1 = cap.p0_p1.zw;
        let r_max = max(cap.geom.x, cap.geom.y) + edge_soft + 0.5;
        if (doc_pos.x < min(p0.x, p1.x) - r_max || doc_pos.x > max(p0.x, p1.x) + r_max ||
            doc_pos.y < min(p0.y, p1.y) - r_max || doc_pos.y > max(p0.y, p1.y) + r_max) {{
            continue;
        }}

        let ab = p1 - p0;
        let ab2 = dot(ab, ab);
        var t = 0.0;
        if (ab2 > 1e-6) {{
            t = clamp(dot(doc_pos - p0, ab) / ab2, 0.0, 1.0);
        }}
        let closest = p0 + ab * t;
        let diff = doc_pos - closest;
        let rad = max(mix(cap.geom.x, cap.geom.y, t), 0.5);
        let dist2 = dot(diff, diff);
        let max_r = rad + edge_soft * 0.5;
        if (dist2 >= max_r * max_r) {{
            continue;
        }}

        let flags_bits = u32(cap.strand.w + 0.5);
        let is_underbed = ((flags_bits & 1u) != 0u);
        let is_hybrid = ((flags_bits & 2u) != 0u);
        let bristle_idx = select(i32(round(cap.strand.x)), -1, is_underbed);

        let arc_u = mix(cap.motion.x, cap.motion.y, t);
        let is_same_pass = (last_arc_u > -9000.0) && (abs(arc_u - last_arc_u) < self_pass_window);
        let is_same_bristle = is_same_pass && (!is_underbed) && (last_bristle == bristle_idx);

        // Skip exact duplicate trailing endcap of the same continuous bristle
        if (is_same_bristle && t <= 0.0001) {{
            continue;
        }}

        let pressure = clamp(cap.geom.z, 0.002, 1.0);
        let tilt_mag = clamp(cap.motion.z, 0.0, 1.0);
        let load = clamp(mix(cap.load_h.x, cap.load_h.y, t), 0.0, 1.0);
        let raw_h = max(mix(cap.load_h.z, cap.load_h.w, t), 0.0);
        let interp_a = mix(a0, a1, t);
        let dist = sqrt(dist2);
        let norm_d = dist / rad;

        var base_alpha = 0.0;
        var crest = 0.0;
        var avail_scale = 1.0;
        if (is_underbed) {{
            // Cohesive paint body: flat plateau with a soft shoulder
            let flank_t = clamp((norm_d - 0.55) / 0.45, 0.0, 1.0);
            let core_env = 1.0 - flank_t * flank_t * (3.0 - 2.0 * flank_t);
            base_alpha = interp_a * core_env;
            crest = core_env;
            avail_scale = 0.35 + 0.65 * core_env;
        }} else {{
            // Smooth anti-aliased coverage footprint
            let aa_edge = 1.0 - smoothstep(rad - edge_soft * 0.5, rad + edge_soft * 0.5, dist);
            base_alpha = interp_a * aa_edge;

            // BristleHybrid: modulate the hybrid stamp capsule by mipmapped brush tip texture
            if (is_hybrid) {{
                if (u.flags1.z != 0u) {{
                    let ang = cap.motion.w;
                    let ca = cos(-ang);
                    let sa = sin(-ang);
                    let rel = (doc_pos - p0) / max(rad, 1.0);
                    let rot_rel = vec2<f32>(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
                    let tip_uv = rot_rel * 0.5 + vec2<f32>(0.5);
                    // Anti-aliased tip border (the capsule itself only rounds its two end caps)
                    let tip_in_px = (vec2<f32>(1.0) - abs(rot_rel)) * max(rad, 1.0);
                    let tip_edge = clamp(tip_in_px + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
                    if (tip_edge.x * tip_edge.y <= 0.0) {{
                        continue;
                    }}
                    let tdims = max(vec2<f32>(textureDimensions(tip_array, 0)), vec2<f32>(1.0));
                    let half_px = vec2<f32>(0.5) / tdims;
                    let tip_uv_c = clamp(tip_uv, half_px, vec2<f32>(1.0) - half_px);
                    let tip_lod = max(0.0, log2(max(tdims.x, tdims.y) / max(rad * 2.0, 1.0)));
                    let tip_tex = textureSampleLevel(tip_array, surface_sampler, tip_uv_c, 0, tip_lod);
                    let tip_a = select(tip_tex.a, tip_tex.r, u.flags1.z >= 2u);
                    base_alpha = base_alpha * tip_a * tip_edge.x * tip_edge.y;
                }} else {{
                    base_alpha = base_alpha * (1.0 - smoothstep(0.35, 1.0, norm_d));
                }}
            }}

            // Bristle ridge: broad rounded top carved by a narrow groove at its foot (a combed
            // paint body, not a bundle of round wires)
            let cd = min(norm_d * inv_crest, 1.0);
            let cd2 = cd * cd;
            let c1 = 1.0 - cd2 * cd;
            crest = c1 * (0.55 + 0.45 * c1);
        }}

        base_alpha = base_alpha * sel_a;
        if (base_alpha <= 0.002) {{
            continue;
        }}

        // Along-stroke paint clumping: each bristle track thickens & thins organically
        var clump = 1.0;
        if (!is_underbed && (flags_bits & 4u) != 0u) {{
            // Palette knife: a smooth troweled plateau with only long, faint chatter striations
            clump = 0.95 + 0.07 * np_vnoise1(arc_u * 0.03 + f32(bristle_idx) * 3.7);
        }} else if (!is_underbed) {{
            let seed = f32(bristle_idx) * 7.137 + 3.1;
            let n1 = np_vnoise1(arc_u * 0.042 + seed);
            let n2 = np_vnoise1(arc_u * 0.13 + seed * 1.7 + 11.0);
            clump = 0.76 + 0.34 * n1 + 0.10 * (n2 - 0.5);
        }}

        let max_local_h = select(
            raw_h * (0.16 + 0.84 * crest) * clump,
            raw_h * (0.30 + 0.70 * crest),
            is_underbed
        );

        // Conservative early-outs (already fully covered & sculpted by this same pass)
        // (Only this pass's fresh film counts against the ridge; the retained old relief does not.)
        let pass_film = select(
            cur_h,
            cur_h - pass_base_h * np_relief_keep(stroke_a),
            mode != 2u
        );
        // (+0.05 covers the largest thin-film weave term a capsule can add)
        let film_done = !impasto_enabled || pass_film >= max_local_h + 0.05;
        if (is_underbed && is_same_pass && stroke_a >= base_alpha && film_done) {{
            last_arc_u = arc_u;
            continue;
        }}
        if (is_same_bristle && stroke_a >= base_alpha && film_done) {{
            last_arc_u = arc_u;
            continue;
        }}

        // High-DPI canvas surface heightfield (cached once per pixel for static mappings)
        var h_canvas = 0.5;
        if (need_surf) {{
            if (has_static_grain) {{
                if (!has_static_h) {{
                    static_h_canvas = sample_surface_height(u, doc_pos, arc_u, cap.strand.y, half_brush_w, 1.0, 0.0);
                    has_static_h = true;
                }}
                h_canvas = static_h_canvas;
            }} else {{
                let seg_len = sqrt(ab2);
                let seg_cos = select(1.0, ab.x / seg_len, seg_len > 1e-4);
                let seg_sin = select(0.0, ab.y / seg_len, seg_len > 1e-4);
                h_canvas = sample_surface_height(u, doc_pos, arc_u, cap.strand.y, half_brush_w, seg_cos, seg_sin);
            }}
        }}

        var tooth_contact = 1.0;
        if (has_grain_or_dry) {{
            let curved_p = select(pow(pressure, pen_curve), pressure, pen_is_linear);
            let tilt_red = 1.0 - tilt_mag * 0.40;
            let avail = clamp(
                (0.28 + 0.72 * curved_p) * pow(max(load * avail_scale, 0.0), 0.65) * tilt_red * 1.12,
                0.0,
                1.0,
            );
            tooth_contact = evaluate_tooth_contact(h_canvas, avail, grain_depth, dry_brush);
        }}

        var src_a = base_alpha * tooth_contact;
        var sr_rgb = mix(cap.rgba0.rgb, cap.rgba1.rgb, t);
        // Watercolor granulation: pigment settles into recessed paper valleys and drains off peaks
        if (granulation > 0.005) {{
            // Pigment settles over the paper's dome/valley structure, not its per-texel fiber
            // noise: low-pass the heightfield (5-tap, ~1.6 px) so granulation reads as soft
            // pooled pigment instead of digital speckle. Cached per pixel for static mappings.
            if (!has_gran_h) {{
                let o = 1.6;
                let s1 = sample_surface_height(u, doc_pos + vec2<f32>(o, 0.55), arc_u, cap.strand.y, half_brush_w, 1.0, 0.0);
                let s2 = sample_surface_height(u, doc_pos + vec2<f32>(-o, -0.55), arc_u, cap.strand.y, half_brush_w, 1.0, 0.0);
                let s3 = sample_surface_height(u, doc_pos + vec2<f32>(-0.55, o), arc_u, cap.strand.y, half_brush_w, 1.0, 0.0);
                let s4 = sample_surface_height(u, doc_pos + vec2<f32>(0.55, -o), arc_u, cap.strand.y, half_brush_w, 1.0, 0.0);
                gran_h = h_canvas * 0.36 + (s1 + s2 + s3 + s4) * 0.16;
                has_gran_h = has_static_grain;
            }}
            let valley = 1.0 - gran_h;
            // Dense, heavily charged washes saturate: settling shows mostly in lighter glazes
            let gran_eff = granulation * (1.0 - 0.45 * clamp(src_a, 0.0, 1.0));
            let gran_boost = clamp(1.0 + gran_eff * (valley * 1.75 - 0.34), 0.45, 2.4);
            src_a = clamp(src_a * gran_boost, 0.0, 1.0);
            sr_rgb = clamp(sr_rgb * (1.0 - gran_eff * valley * 0.22), vec3<f32>(0.0), vec3<f32>(1.0));
        }}
        if (src_a <= 0.002) {{
            continue;
        }}

        // Paint thickness that actually lands: starved contacts leave thin scumbled films
        var strand_h = max_local_h * (0.30 + 0.70 * tooth_contact);
        if (impasto_enabled && grain_depth > 0.01 && strand_h > 0.001) {{
            // Subtle woven canvas relief telegraphs softly through thin oil films and scumbles,
            // while thick buttery impasto crests bury the canvas weave under sculpted paint body.
            let film = raw_h * clump * (0.30 + 0.70 * tooth_contact);
            let starved = clamp((1.0 - tooth_contact) * 2.2, 0.0, 1.0);
            let thin_film = pow(clamp(1.0 - film * 1.35, 0.0, 1.0), 1.75);
            let weave_vis = clamp(starved * 0.85 + 0.32, 0.0, 1.0) * thin_film;
            strand_h = max(0.0, strand_h + (h_canvas - 0.5) * weave_vis * grain_depth * 0.11);
        }}

        did_paint_hit = true;
        if (use_blur) {{
            max_blur_f = max(max_blur_f, clamp(blur_str * src_a * 0.55, 0.0, 0.85));
        }}

        if (!is_same_pass) {{
            // First contact of this pass: lay new paint over whatever is on the canvas
            // (Kubelka-Munk wet-into-wet only where the film is thin) and re-sculpt the wet relief.
            let deposit_a = min(1.0, src_a);
            let km = pigment_str * (0.35 + 0.65 * (1.0 - deposit_a));
            cur_col = composite_pigment_over(cur_col, vec4<f32>(sr_rgb, deposit_a), km);
            stroke_a = min(1.0, stroke_a + deposit_a * (1.0 - stroke_a));
            pass_base_h = cur_h;
            if (impasto_enabled) {{
                if (mode == 2u) {{
                    // Pure blender drags existing ridges and carves its own bristle tracks
                    cur_h = mix(cur_h, max(cur_h * 0.80, strand_h + cur_h * 0.30), deposit_a * 0.75);
                }} else {{
                    // Wet relief under the brush is flattened in proportion to coverage and the new
                    // paint film lands on top of it: h = base * keep(coverage) + film.
                    cur_h = pass_base_h * np_relief_keep(stroke_a) + strand_h * deposit_a;
                }}
            }}
            last_bristle = bristle_idx;
        }} else {{
            // Same pass: overlapping bristles/body build up paint coverage (a continuous bristle
            // re-crossing its own track only extends coverage, never double-deposits)
            // Neighboring bristles of one pass close the body (the brush opacity still caps it)
            let overlap_gain = select(0.85, 0.0, is_same_bristle);
            let opacity_cap = max(src_a, clamp(u.extra.w, 0.01, 1.0));
            let target_a = min(opacity_cap, max(src_a, stroke_a + src_a * (1.0 - stroke_a) * overlap_gain));
            let a_before = stroke_a;
            if (target_a > stroke_a + 1e-4) {{
                let inc_a = clamp((target_a - stroke_a) / max(0.001, 1.0 - stroke_a), 0.0, 1.0);
                cur_col = composite_pigment_over(cur_col, vec4<f32>(sr_rgb, inc_a), pigment_str * 0.5);
                stroke_a = target_a;
            }}
            if (impasto_enabled && mode != 2u) {{
                // Order-independent re-sculpting: h = base * keep(coverage) + max(bristle films).
                // The relief retained under this pass depends only on the pass's accumulated
                // coverage and the fresh film is the union (max) of every bristle ridge, so the
                // result never depends on which capsule touched the pixel first (no joint
                // artifacts), and overlapping bristles of one pass never shave each other.
                let film = max(cur_h - pass_base_h * np_relief_keep(a_before), 0.0);
                cur_h = pass_base_h * np_relief_keep(stroke_a) + max(film, strand_h * src_a);
            }}
            if (!is_same_bristle && !is_underbed && last_bristle != -2) {{
                // Interleave neighboring bristles' individually picked-up colors (multi-color streaks)
                // (same pigment model as every other deposit: a plain sRGB lerp here used to
                // paint gray/muddy seams between neighboring bristles of complementary colors)
                let w = clamp(src_a * crest * 0.85, 0.0, 0.85);
                if (w > 0.002) {{
                    cur_col = vec4<f32>(mix_pigments_srgb(cur_col.rgb, sr_rgb, w, pigment_str), cur_col.a);
                }}
            }}
            if (impasto_enabled && mode == 2u) {{
                cur_h = max(cur_h, mix(cur_h, strand_h, 0.6));
            }}
            if (!is_underbed && crest > 0.25) {{
                last_bristle = bristle_idx;
            }} else if (last_bristle == -2) {{
                last_bristle = bristle_idx;
            }}
        }}
        last_arc_u = arc_u;
                }}
            }}
        }}
        workgroupBarrier();
    }}

    if (!in_rect) {{
        return;
    }}

    if (did_paint_hit) {{
        // 13-tap cross-tile isotropic premultiplied Gaussian softening blur when useBlur is enabled
        // (zero 256px tile seams, zero blocky ringing, zero black edge fringing!)
        if (use_blur && max_blur_f > 1e-4) {{
            let r1 = i32(clamp(round(1.5 + blur_str * 2.5), 1.0, 4.0));
            let r2 = i32(clamp(round(3.5 + blur_str * 5.5), 3.0, 10.0));
            var sum_p = vec4<f32>(0.0);
            let b0 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y);
            let b0a = clamp(b0.a, 0.0, 1.0);
            sum_p = sum_p + vec4<f32>(b0.rgb * b0a, b0a) * 4.0;
            let ba1 = np_load_color_nb(u.blur_nb, slot, lp.x - r1, lp.y);
            let ba2 = np_load_color_nb(u.blur_nb, slot, lp.x + r1, lp.y);
            let ba3 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y - r1);
            let ba4 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y + r1);
            sum_p = sum_p + (
                vec4<f32>(ba1.rgb * clamp(ba1.a, 0.0, 1.0), clamp(ba1.a, 0.0, 1.0)) +
                vec4<f32>(ba2.rgb * clamp(ba2.a, 0.0, 1.0), clamp(ba2.a, 0.0, 1.0)) +
                vec4<f32>(ba3.rgb * clamp(ba3.a, 0.0, 1.0), clamp(ba3.a, 0.0, 1.0)) +
                vec4<f32>(ba4.rgb * clamp(ba4.a, 0.0, 1.0), clamp(ba4.a, 0.0, 1.0))
            ) * 2.5;
            let bd1 = np_load_color_nb(u.blur_nb, slot, lp.x - r1, lp.y - r1);
            let bd2 = np_load_color_nb(u.blur_nb, slot, lp.x + r1, lp.y - r1);
            let bd3 = np_load_color_nb(u.blur_nb, slot, lp.x - r1, lp.y + r1);
            let bd4 = np_load_color_nb(u.blur_nb, slot, lp.x + r1, lp.y + r1);
            sum_p = sum_p + (
                vec4<f32>(bd1.rgb * clamp(bd1.a, 0.0, 1.0), clamp(bd1.a, 0.0, 1.0)) +
                vec4<f32>(bd2.rgb * clamp(bd2.a, 0.0, 1.0), clamp(bd2.a, 0.0, 1.0)) +
                vec4<f32>(bd3.rgb * clamp(bd3.a, 0.0, 1.0), clamp(bd3.a, 0.0, 1.0)) +
                vec4<f32>(bd4.rgb * clamp(bd4.a, 0.0, 1.0), clamp(bd4.a, 0.0, 1.0))
            ) * 1.5;
            let bo1 = np_load_color_nb(u.blur_nb, slot, lp.x - r2, lp.y);
            let bo2 = np_load_color_nb(u.blur_nb, slot, lp.x + r2, lp.y);
            let bo3 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y - r2);
            let bo4 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y + r2);
            sum_p = sum_p + (
                vec4<f32>(bo1.rgb * clamp(bo1.a, 0.0, 1.0), clamp(bo1.a, 0.0, 1.0)) +
                vec4<f32>(bo2.rgb * clamp(bo2.a, 0.0, 1.0), clamp(bo2.a, 0.0, 1.0)) +
                vec4<f32>(bo3.rgb * clamp(bo3.a, 0.0, 1.0), clamp(bo3.a, 0.0, 1.0)) +
                vec4<f32>(bo4.rgb * clamp(bo4.a, 0.0, 1.0), clamp(bo4.a, 0.0, 1.0))
            );
            let blur_p = sum_p / 24.0;
            let cur_a = clamp(cur_col.a, 0.0, 1.0);
            let cur_p = vec4<f32>(cur_col.rgb * cur_a, cur_a);
            let out_p = mix(cur_p, blur_p, max_blur_f);
            if (out_p.a <= 1e-5) {{
                cur_col = vec4<f32>(0.0);
            }} else {{
                cur_col = vec4<f32>(
                    clamp(out_p.rgb / out_p.a, vec3<f32>(0.0), vec3<f32>(1.0)),
                    clamp(out_p.a, 0.0, 1.0),
                );
            }}
        }}

        if (alpha_lock) {{
            cur_col.a = base_alpha_lock;
        }}
        if (u.extra.z < 0.5) {{
            cur_col.a = select(0.0, 1.0, cur_col.a >= 0.5);
        }}
    }}

    textureStore(dst_color, dst_p, cur_col);
    textureStore(dst_height, dst_p, vec4<f32>(cur_h, 0.0, 0.0, 0.0));
    if (track_cov) {{
        let enc_arc = select(0.0, clamp(last_arc_u * 0.1 + 1.0, 1.0, 65000.0), last_arc_u > -9000.0);
        let enc_br = f32(clamp(last_bristle + 2, 0, 66));
        textureStore(dst_cov, dst_p, vec4<f32>(stroke_a, enc_arc, enc_br, pass_base_h));
    }}
}}
"#
    )
}

fn build_color_mix_pickup_wgsl() -> String {
    format!(
        r#"
{PIGMENT_WGSL}

{PAPER_GRAIN_WGSL}

struct SpatialTipCell {{
    rgba: vec4<f32>,
    state: vec4<f32>,
}};

struct ColorMixPickupUniforms {{
    stamp_pos: vec4<f32>,
    params0: vec4<f32>,
    fg_pigment: vec4<f32>,
    params1: vec4<f32>,
    flags0: vec4<u32>,
    flags1: vec4<u32>,
    grid_info: vec4<i32>,
    paper0: vec4<f32>,
    paper1: vec4<f32>,
    paper_fx: vec4<f32>,
    paper_flags: vec4<u32>,
}};

@group(0) @binding(0) var<uniform> u: ColorMixPickupUniforms;
@group(0) @binding(1) var color_pool: texture_2d_array<f32>;
@group(0) @binding(2) var ground_pool: texture_2d_array<f32>;
@group(0) @binding(3) var<storage, read> tile_grid: array<i32>;
@group(0) @binding(4) var<storage, read_write> tip_cells: array<SpatialTipCell>;
@group(0) @binding(5) var paper_tex: texture_2d<f32>;
@group(0) @binding(6) var paper_sampler: sampler;

// O(1) dense bounding-box tile slot lookup (1 array read, zero linear scan!)
fn find_tile_slot(tx: i32, ty: i32) -> i32 {{
    let gx = tx - u.grid_info.x;
    let gy = ty - u.grid_info.y;
    if (gx < 0 || gy < 0 || gx >= u.grid_info.z || gy >= u.grid_info.w) {{
        return -1;
    }}
    return tile_grid[u32(gy * u.grid_info.z + gx)];
}}

fn div_floor_256(v: i32) -> i32 {{
    if (v >= 0) {{ return v / 256; }}
    return -(((-v) + 255) / 256);
}}

fn sample_canvas_doc(px: f32, py: f32) -> vec4<f32> {{
    let ix = i32(floor(px));
    let iy = i32(floor(py));
    let tx = div_floor_256(ix);
    let ty = div_floor_256(iy);
    let slot = find_tile_slot(tx, ty);
    if (slot < 0) {{
        return vec4<f32>(0.0);
    }}
    let lx = clamp(ix - tx * 256, 0, 255);
    let ly = clamp(iy - ty * 256, 0, 255);
    let active_px = textureLoad(color_pool, vec2<i32>(lx, ly), slot, 0);
    if (u.flags0.y == 0u) {{
        return active_px;
    }}
    let ground = textureLoad(ground_pool, vec2<i32>(lx, ly), slot, 0);
    let sa = clamp(active_px.a, 0.0, 1.0);
    let ga = clamp(ground.a, 0.0, 1.0);
    let out_a = sa + ga * (1.0 - sa);
    if (out_a <= 1e-5) {{
        return vec4<f32>(0.0);
    }}
    let rgb = (active_px.rgb * sa + ground.rgb * ga * (1.0 - sa)) / out_a;
    return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
}}

fn sample_pickup_tooth_weight(wx: f32, wy: f32, local_uv: vec2<f32>, valley_cut: f32) -> f32 {{
    let h = sample_paper_grain_height(
        paper_tex,
        paper_sampler,
        vec2<f32>(wx, wy),
        local_uv,
        u.paper_fx.w,
        u.paper0.xy,
        u.paper_flags.y,
        u.paper_fx.y,
        u.paper_fx.z,
        u.paper0.zw,
        u.paper1.xy,
        u.paper1.z,
        u.paper1.w,
        u.paper_flags.z,
    );
    return 0.08 + 0.92 * smoothstep(valley_cut - 0.18, valley_cut + 0.18, h);
}}

// 9-tap circular Gaussian-weighted footprint covering each mixer cell cleanly so large
// painterly flat/filbert brushes retain smooth bristle streaks without aliasing or blockiness.
// In dry-media blend mode (chalk blender / tortillon), taps are additionally weighted by
// raised paper peak height so pickup grabs pure chalk dust off peaks instead of valley voids!
fn sample_canvas_cell_footprint(
    wx: f32,
    wy: f32,
    rx: f32,
    ry: f32,
    ca: f32,
    sa: f32,
    local_uv: vec2<f32>,
    dry_media: bool,
    valley_cut: f32,
) -> vec4<f32> {{
    let ox = clamp(rx / 16.0, 0.35, 14.0);
    let oy = clamp(ry / 16.0, 0.35, 14.0);
    let ax_x = vec2<f32>(ox * ca, ox * sa);
    let ax_y = vec2<f32>(-oy * sa, oy * ca);
    let d1 = (ax_x + ax_y) * 0.52;
    let d2 = (ax_x - ax_y) * 0.52;
    let o1 = ax_x * 0.95;
    let o2 = ax_y * 0.95;

    var offs = array<vec2<f32>, 9>(
        vec2<f32>(0.0, 0.0),
        d1,
        -d1,
        d2,
        -d2,
        o1,
        -o1,
        o2,
        -o2,
    );
    var weights = array<f32, 9>(2.5, 1.2, 1.2, 1.2, 1.2, 0.9, 0.9, 0.9, 0.9);

    var sum_rgb = vec3<f32>(0.0);
    var sum_a = 0.0;
    var sum_w = 0.0;
    for (var i: i32 = 0; i < 9; i = i + 1) {{
        let sx = wx + offs[i].x;
        let sy = wy + offs[i].y;
        let c = sample_canvas_doc(sx, sy);
        var w = weights[i];
        if (dry_media) {{
            w = w * sample_pickup_tooth_weight(sx, sy, local_uv, valley_cut);
        }}
        let ca_w = c.a * w;
        sum_rgb = sum_rgb + c.rgb * ca_w;
        sum_a = sum_a + ca_w;
        sum_w = sum_w + w;
    }}
    if (sum_a <= 1e-4) {{
        return vec4<f32>(0.0);
    }}
    return vec4<f32>(
        clamp(sum_rgb / sum_a, vec3<f32>(0.0), vec3<f32>(1.0)),
        clamp(sum_a / max(sum_w, 1e-4), 0.0, 1.0),
    );
}}

@compute @workgroup_size(16, 16, 1)
fn cs_color_mix_pickup(@builtin(global_invocation_id) gid: vec3<u32>) {{
    if (gid.x >= 16u || gid.y >= 16u) {{
        return;
    }}
    let idx = gid.y * 16u + gid.x;
    let u_norm = (f32(gid.x) + 0.5) / 16.0 * 2.0 - 1.0;
    let v_norm = (f32(gid.y) + 0.5) / 16.0 * 2.0 - 1.0;
    let local_uv = vec2<f32>(u_norm * 0.5 + 0.5, v_norm * 0.5 + 0.5);

    let ang = u.params0.x;
    let ca = cos(ang);
    let sa = sin(ang);
    let lx = u_norm * u.stamp_pos.z;
    let ly = v_norm * u.stamp_pos.w;
    let wx = u.stamp_pos.x + lx * ca - ly * sa;
    let wy = u.stamp_pos.y + lx * sa + ly * ca;

    let pressure = clamp(u.params1.z, 0.02, 1.0);
    let dry_media = (u.flags0.z != 0u && u.paper_flags.x != 0u && u.paper_fx.x > 0.01);
    let dry_s = clamp(u.paper_fx.x, 0.0, 1.0);
    let valley_cut = mix(0.76, 0.22, pow(pressure, 0.90)) * (0.35 + 0.65 * dry_s);

    let canvas = sample_canvas_cell_footprint(
        wx,
        wy,
        u.stamp_pos.z,
        u.stamp_pos.w,
        ca,
        sa,
        local_uv,
        dry_media,
        valley_cut,
    );
    let mode = u.flags0.x;
    let amount = clamp(u.params0.y, 0.0, 1.0);
    let stretch = clamp(u.params0.w, 0.0, 1.0);
    let fg = u.fg_pigment.xyz;
    let p_str = clamp(u.fg_pigment.w, 0.0, 1.0);
    let wetness = clamp(u.params1.x, 0.0, 1.0);
    // Step-distance normalization calibrated at reference spacing = 0.25 so spacing 0.04 and 0.25
    // produce identical lush mixing without over-compounding / muddying!
    let step_norm = clamp(u.params1.w, 0.08, 2.5);

    var cell = tip_cells[idx];
    var cur_rgb = cell.rgba.rgb;
    var cur_a = cell.rgba.a;
    var has_p = cell.state.x;

    if (canvas.a > 0.015) {{
        // For Smear (mode == 2u), `stretch` directly governs carry distance (higher stretch =
        // lower replacement rate so chalk/oil pigment stretches 1.5-3x brush diameter!).
        let base_pick = select(
            clamp((1.0 - amount) * 0.55 + wetness * 0.35, 0.08, 0.85),
            clamp(0.08 + pow(1.0 - stretch, 1.35) * 0.72, 0.08, 0.85),
            mode == 2u
        );
        let raw_pick = clamp(base_pick * canvas.a, 0.0, 0.96);
        let eff_pick = clamp(1.0 - pow(1.0 - raw_pick, step_norm), 0.0, 0.96);
        if (has_p < 0.5 && mode == 2u) {{
            cur_rgb = canvas.rgb;
        }} else if (p_str > 0.01) {{
            cur_rgb = mix_pigments_srgb(cur_rgb, canvas.rgb, eff_pick, p_str);
        }} else if (u.flags1.x != 0u) {{
            cur_rgb = mix_oklab_srgb(cur_rgb, canvas.rgb, eff_pick);
        }} else {{
            cur_rgb = lin_to_srgb(mix(srgb_to_lin(cur_rgb), srgb_to_lin(canvas.rgb), eff_pick));
        }}
        cur_a = max(cur_a, canvas.a * (0.55 + 0.45 * stretch));
        has_p = 1.0;
    }} else {{
        let decay_ref = clamp(0.68 + 0.30 * stretch, 0.0, 0.985);
        cur_a = cur_a * pow(decay_ref, step_norm);
    }}

    // Blend in fresh foreground paint according to amountOfPaint (zero for pure Smear!)
    if (mode != 2u && amount > 0.005) {{
        let base_fresh = clamp(amount * (0.28 + 0.45 * pressure), 0.0, 0.95);
        let fresh_w = clamp(1.0 - pow(1.0 - base_fresh, step_norm), 0.0, 0.95);
        if (p_str > 0.01) {{
            cur_rgb = mix_pigments_srgb(cur_rgb, fg, fresh_w, p_str);
        }} else if (u.flags1.x != 0u) {{
            cur_rgb = mix_oklab_srgb(cur_rgb, fg, fresh_w);
        }} else {{
            cur_rgb = lin_to_srgb(mix(srgb_to_lin(cur_rgb), srgb_to_lin(fg), fresh_w));
        }}
        // Loaded oil brushes (amount >= 0.75) reach authoritative full body opacity while glazes stay translucent
        cur_a = max(cur_a, smoothstep(0.0, 0.75, amount));
    }}

    cell.rgba = vec4<f32>(cur_rgb, clamp(cur_a, 0.0, 1.0));
    cell.state.x = has_p;
    tip_cells[idx] = cell;
}}
"#
    )
}

fn build_color_mix_stamp_wgsl() -> String {
    let dual_pool_pages = crate::brush::stroke_pages::paged_pool_wgsl("dual_pool", 0, 9, 32);
    format!(
        r#"
{PIGMENT_WGSL}

{PAPER_GRAIN_WGSL}

{ANALYTICAL_ELLIPSE_SDF_WGSL}

{TIP_SAMPLE_WGSL}

{DUAL_BRUSH_COMBINE_WGSL}

struct SpatialTipCell {{
    rgba: vec4<f32>,
    state: vec4<f32>,
}};

struct ColorMixTileUniforms {{
    tile_info: vec4<f32>,
    stamp_pos: vec4<f32>,
    geom: vec4<f32>,
    fx0: vec4<f32>,
    fx1: vec4<f32>,
    paper0: vec4<f32>,
    paper1: vec4<f32>,
    bg_amount: vec4<f32>,
    flip_sel: vec4<f32>,
    rect: vec4<u32>,
    flags0: vec4<u32>,
    flags1: vec4<u32>,
    flags2: vec4<u32>,
    dual_info: vec4<i32>,
    step_info: vec4<f32>,
    blur_nb: vec4<u32>,
}};

struct ColorMixTileBatch {{
    // batch_info = [cell_wg_x, cell_wg_y, cols, job_count]
    batch_info: vec4<u32>,
    _pad: array<vec4<u32>, 15>,
    jobs: array<ColorMixTileUniforms, 16>,
}};

@group(0) @binding(0) var<uniform> batch: ColorMixTileBatch;
@group(0) @binding(1) var color_pool: texture_2d_array<f32>;
@group(0) @binding(2) var tip_array: texture_2d_array<f32>;
@group(0) @binding(3) var tip_sampler: sampler;
@group(0) @binding(4) var paper_tex: texture_2d<f32>;
@group(0) @binding(5) var paper_sampler: sampler;
@group(0) @binding(6) var<storage, read> tip_cells: array<SpatialTipCell>;
@group(0) @binding(7) var dst_color: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var sel_mask_atlas: texture_2d_array<f32>;
{dual_pool_pages}
@group(0) @binding(10) var cov_pool: texture_2d_array<f32>;
@group(0) @binding(11) var dst_cov: texture_storage_2d<rgba16float, write>;

// On-chip workgroup SLM cache of the 16x16 SpatialTipCell grid (64 threads x 4 loads = 256):
// eliminates ~20 global storage reads per pixel inside the Catmull-Rom bicubic filter!
var<workgroup> sh_tip: array<vec4<f32>, 256>;

fn cr_weights(t: f32) -> vec4<f32> {{
    let t2 = t * t;
    let t3 = t2 * t;
    return vec4<f32>(
        -0.5 * t + t2 - 0.5 * t3,
        1.0 - 2.5 * t2 + 1.5 * t3,
        0.5 * t + 2.0 * t2 - 1.5 * t3,
        -0.5 * t2 + 0.5 * t3,
    );
}}

fn load_tip_cell_premul(ix: i32, iy: i32) -> vec4<f32> {{
    let cx = u32(clamp(ix, 0, 15));
    let cy = u32(clamp(iy, 0, 15));
    let c = sh_tip[cy * 16u + cx];
    return vec4<f32>(c.rgb * c.a, c.a);
}}

// Clamped premultiplied Catmull-Rom bicubic sampling over the SLM-cached 16x16 SpatialTipCell grid:
// removes C0 bilinear grid-seam blockiness on large painterly flat/filbert strokes with zero ringing!
fn sample_tip_grid_smooth(uv: vec2<f32>) -> vec4<f32> {{
    let gx = clamp(uv.x * 16.0 - 0.5, 0.0, 15.0);
    let gy = clamp(uv.y * 16.0 - 0.5, 0.0, 15.0);
    let x0 = i32(floor(gx));
    let y0 = i32(floor(gy));
    let fx = gx - f32(x0);
    let fy = gy - f32(y0);
    let wx = cr_weights(fx);
    let wy = cr_weights(fy);

    // Local 2x2 neighborhood bounds to guarantee zero cubic overshoot/ringing
    let n00 = sh_tip[u32(clamp(y0, 0, 15)) * 16u + u32(clamp(x0, 0, 15))];
    let n10 = sh_tip[u32(clamp(y0, 0, 15)) * 16u + u32(clamp(x0 + 1, 0, 15))];
    let n01 = sh_tip[u32(clamp(y0 + 1, 0, 15)) * 16u + u32(clamp(x0, 0, 15))];
    let n11 = sh_tip[u32(clamp(y0 + 1, 0, 15)) * 16u + u32(clamp(x0 + 1, 0, 15))];
    let lo = min(min(n00, n10), min(n01, n11));
    let hi = max(max(n00, n10), max(n01, n11));

    var acc = vec4<f32>(0.0);
    for (var j: i32 = 0; j < 4; j = j + 1) {{
        let ry = y0 + j - 1;
        let row_p =
            load_tip_cell_premul(x0 - 1, ry) * wx.x +
            load_tip_cell_premul(x0,     ry) * wx.y +
            load_tip_cell_premul(x0 + 1, ry) * wx.z +
            load_tip_cell_premul(x0 + 2, ry) * wx.w;
        acc = acc + row_p * wy[j];
    }}
    let out_a = clamp(acc.a, lo.a, hi.a);
    if (out_a <= 1e-5) {{
        return vec4<f32>(clamp(mix(mix(n00.rgb, n10.rgb, fx), mix(n01.rgb, n11.rgb, fx), fy), vec3<f32>(0.0), vec3<f32>(1.0)), 0.0);
    }}
    let out_rgb = clamp(acc.rgb / max(acc.a, 1e-5), lo.rgb, hi.rgb);
    return vec4<f32>(clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(out_a, 0.0, 1.0));
}}

fn np_unpack_blur_nb(nb: vec4<u32>, ox: i32, oy: i32, center_slot: i32) -> i32 {{
    if (ox == 0 && oy == 0) {{
        return center_slot;
    }}
    var raw: u32 = 0u;
    if (oy < 0) {{
        if (ox < 0) {{ raw = nb.x & 0xffffu; }}
        else if (ox == 0) {{ raw = nb.x >> 16u; }}
        else {{ raw = nb.y & 0xffffu; }}
    }} else if (oy == 0) {{
        if (ox < 0) {{ raw = nb.y >> 16u; }}
        else {{ raw = nb.z & 0xffffu; }}
    }} else {{
        if (ox < 0) {{ raw = nb.z >> 16u; }}
        else if (ox == 0) {{ raw = nb.w & 0xffffu; }}
        else {{ raw = nb.w >> 16u; }}
    }}
    if (raw == 0u) {{
        return -1;
    }}
    return i32(raw - 1u);
}}

fn np_load_color_nb(nb: vec4<u32>, center_slot: i32, px: i32, py: i32) -> vec4<f32> {{
    var ox = 0;
    var lx = px;
    if (lx < 0) {{
        ox = -1;
        lx = lx + 256;
    }} else if (lx >= 256) {{
        ox = 1;
        lx = lx - 256;
    }}
    var oy = 0;
    var ly = py;
    if (ly < 0) {{
        oy = -1;
        ly = ly + 256;
    }} else if (ly >= 256) {{
        oy = 1;
        ly = ly - 256;
    }}
    let s = np_unpack_blur_nb(nb, ox, oy, center_slot);
    if (s < 0) {{
        return textureLoad(color_pool, vec2<i32>(clamp(px, 0, 255), clamp(py, 0, 255)), center_slot, 0);
    }}
    return textureLoad(color_pool, vec2<i32>(clamp(lx, 0, 255), clamp(ly, 0, 255)), s, 0);
}}

@compute @workgroup_size(16, 16, 1)
fn cs_color_mix_stamp(
    @builtin(local_invocation_id) lid: vec3<u32>,
    @builtin(local_invocation_index) lidx: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {{
    let cell_wg_x = max(1u, batch.batch_info.x);
    let cell_wg_y = max(1u, batch.batch_info.y);
    let tile_col = wid.x / cell_wg_x;
    let tile_row = wid.y / cell_wg_y;
    let tile_idx = tile_row * 4u + tile_col;
    if (tile_col >= 4u || tile_row >= 4u || tile_idx >= batch.batch_info.w) {{
        return;
    }}
    let tip_c = tip_cells[lidx].rgba;
    sh_tip[lidx] = vec4<f32>(tip_c.rgb, clamp(tip_c.a, 0.0, 1.0));
    workgroupBarrier();

    let u = batch.jobs[tile_idx];
    let local_wg_x = wid.x - tile_col * cell_wg_x;
    let local_wg_y = wid.y - tile_row * cell_wg_y;
    let lx = u.rect.x + local_wg_x * 16u + lid.x;
    let ly = u.rect.y + local_wg_y * 16u + lid.y;
    if (lx >= u.rect.z || ly >= u.rect.w) {{
        return;
    }}
    let lp = vec2<i32>(i32(lx), i32(ly));
    let dst_p = vec2<i32>(i32(tile_col * 256u + lx), i32(tile_row * 256u + ly));
    let slot = i32(u.tile_info.z + 0.5);
    var cur_col = textureLoad(color_pool, lp, slot, 0);
    let track_cov = (u.flags2.w != 0u);
    var cur_cov = select(0.0, textureLoad(cov_pool, lp, slot, 0).r, track_cov);

    var sel_a = 1.0;
    let sel_slot = i32(round(u.flip_sel.z));
    if (sel_slot >= 0) {{
        sel_a = textureLoad(sel_mask_atlas, lp, sel_slot, 0).r;
    }} else if (sel_slot == -1) {{
        sel_a = u.flip_sel.w;
    }}

    if (sel_a > 0.001) {{
        let doc_pos = vec2<f32>(u.tile_info.x + f32(lx) + 0.5, u.tile_info.y + f32(ly) + 0.5);
        let rel = doc_pos - u.stamp_pos.xy;
        let ang = u.geom.x;
        let ca = cos(-ang);
        let sa = sin(-ang);
        let local = vec2<f32>(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
        let safe_half = max(u.stamp_pos.zw, vec2<f32>(0.125));
        let norm = vec2<f32>(local.x / safe_half.x, local.y / safe_half.y);
        let has_tip = (u.flags0.x != 0u);
        let aa_level = u.flags0.w;
        let inside = select(
            abs(local.x) <= safe_half.x + 2.5 && abs(local.y) <= safe_half.y + 2.5,
            abs(local.x) <= safe_half.x + 0.5 && abs(local.y) <= safe_half.y + 0.5,
            has_tip
        );

        if (inside) {{
            let grid_uv = clamp(norm * 0.5 + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
            let tip_uv = vec2<f32>(
                norm.x * u.flip_sel.x * 0.5 + 0.5,
                norm.y * u.flip_sel.y * 0.5 + 0.5,
            );

            var mask_a = 1.0;
            var tip_tex_rgb = vec3<f32>(1.0);
            if (has_tip) {{
                let max_layer = max(1u, u.flags2.z) - 1u;
                let layer_i = i32(clamp(u32(round(u.fx1.y)), 0u, max_layer));
                let tdims = max(vec2<f32>(textureDimensions(tip_array, 0)), vec2<f32>(1.0));
                let dab_diam = max(safe_half * 2.0, vec2<f32>(1.0));
                let tex = sample_tip_filtered(tip_array, tip_sampler, tip_uv, layer_i, tdims, dab_diam);
                let is_r8_tip = (u.flags0.x >= 2u);
                mask_a = select(tex.a, tex.r, is_r8_tip);
                // Tips are stored premultiplied for bleed-free mipmapping (or R8 alpha mask with
                // white ink, mode 2, or black ink, mode 3)
                tip_tex_rgb = select(
                    select(
                        vec3<f32>(0.0),
                        clamp(tex.rgb / max(tex.a, 1e-5), vec3<f32>(0.0), vec3<f32>(1.0)),
                        tex.a > 1e-5,
                    ),
                    select(vec3<f32>(1.0), vec3<f32>(0.0), u.flags0.x == 3u),
                    is_r8_tip,
                );
                if (aa_level == 0u) {{
                    mask_a = step(0.5, mask_a);
                }} else if (aa_level == 1u) {{
                    mask_a = smoothstep(0.28, 0.72, mask_a);
                }}
                mask_a *= tip_edge_coverage(norm, safe_half, aa_level == 0u);
            }} else {{
                mask_a = eval_analytical_ellipse_shape(norm, safe_half, u.geom.y, aa_level, false);
            }}

            // All 9 CSP Paper Texture Modes + Tooth-Preserving Dry-Media Blend Physics (Chalk Blender / Tortillon)
            let dry_media_str = clamp(u.step_info.y, 0.0, 1.0);
            var dry_peak_transfer = 1.0;
            // Clip Studio brushes: like in the stamp shader, paper and second brush see the dab with its
            // density already in it.
            let csp_deposit = u.step_info.z > 0.5 && u.dual_info.w != 2 && dry_media_str <= 0.01;
            let dab_flow = select(u.geom.z, 1.0, csp_deposit);
            if (csp_deposit) {{
                mask_a = mask_a * u.geom.z;
            }}
            if (u.flags0.y != 0u && u.fx0.z > 0.005 && mask_a > 1e-4) {{
                let grain_h = sample_paper_grain_height(
                    paper_tex,
                    paper_sampler,
                    doc_pos,
                    tip_uv,
                    u.fx1.w,
                    u.paper0.xy,
                    u.flags1.y,
                    u.fx0.w,
                    u.fx1.x,
                    u.paper0.zw,
                    u.paper1.xy,
                    u.paper1.z,
                    u.paper1.w,
                    u.flags1.z,
                );
                if (dry_media_str > 0.01) {{
                    // Chalk Blender / Dry Tortillon: smudge chalk cleanly across raised paper peaks
                    // with crisp dry-valley cutoff so repeated passes blend 60-100px across peaks
                    // while recessed dry valleys stay genuinely crisp until heavy burnish pressure!
                    let pen = clamp(pow(clamp(u.fx1.z, 0.0, 1.0), 0.90), 0.0, 1.0);
                    let dry_cut = mix(0.82, 0.24, pen) * (0.35 + 0.65 * dry_media_str);
                    let dry_band = 0.065 + (1.0 - dry_media_str) * 0.075;
                    dry_peak_transfer = smoothstep(dry_cut - dry_band, dry_cut + dry_band, grain_h);
                    let peak_relief = mix(1.0, 0.58 + 0.52 * grain_h, dry_media_str * (0.90 - 0.35 * pen));
                    mask_a = clamp(mask_a * dry_peak_transfer * peak_relief, 0.0, 1.0);
                }} else {{
                    mask_a = apply_csp_paper_texture_mode(
                        mask_a,
                        grain_h,
                        u.fx0.z,
                        u.flags1.x,
                        u.flags1.w,
                        u.fx1.z,
                    );
                }}
            }}

            // Dual Brush: the secondary stroke cuts the mask or (Apply RGB) tints the paint below
            var dual_px = vec4<f32>(0.0);
            if (u.dual_info.x != 0 && u.dual_info.y >= 0) {{
                dual_px = dual_pool_load(lp, u.dual_info.y);
            }}
            if (u.dual_info.x == 1) {{
                mask_a = combine_dual_alpha(mask_a, dual_px.a, u32(max(0, u.dual_info.z)));
            }}

            if (aa_level == 0u && !csp_deposit) {{
                mask_a = step(0.5, mask_a);
            }}
            mask_a = mask_a * sel_a;

            if (mask_a > 1e-4) {{
                // Silky 13-tap isotropic cross-tile premultiplied Gaussian blur (zero tile seams, zero ringing!)
                if (u.flags0.z != 0u && u.fx0.y > 0.01) {{
                    let r1 = i32(clamp(round(1.5 + u.fx0.y * 2.5), 1.0, 4.0));
                    let r2 = i32(clamp(round(3.5 + u.fx0.y * 5.5), 3.0, 10.0));
                    var sum_p = vec4<f32>(0.0);
                    let b0 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y);
                    let b0a = clamp(b0.a, 0.0, 1.0);
                    sum_p = sum_p + vec4<f32>(b0.rgb * b0a, b0a) * 4.0;
                    let ba1 = np_load_color_nb(u.blur_nb, slot, lp.x - r1, lp.y);
                    let ba2 = np_load_color_nb(u.blur_nb, slot, lp.x + r1, lp.y);
                    let ba3 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y - r1);
                    let ba4 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y + r1);
                    sum_p = sum_p + (
                        vec4<f32>(ba1.rgb * clamp(ba1.a, 0.0, 1.0), clamp(ba1.a, 0.0, 1.0)) +
                        vec4<f32>(ba2.rgb * clamp(ba2.a, 0.0, 1.0), clamp(ba2.a, 0.0, 1.0)) +
                        vec4<f32>(ba3.rgb * clamp(ba3.a, 0.0, 1.0), clamp(ba3.a, 0.0, 1.0)) +
                        vec4<f32>(ba4.rgb * clamp(ba4.a, 0.0, 1.0), clamp(ba4.a, 0.0, 1.0))
                    ) * 2.5;
                    let bd1 = np_load_color_nb(u.blur_nb, slot, lp.x - r1, lp.y - r1);
                    let bd2 = np_load_color_nb(u.blur_nb, slot, lp.x + r1, lp.y - r1);
                    let bd3 = np_load_color_nb(u.blur_nb, slot, lp.x - r1, lp.y + r1);
                    let bd4 = np_load_color_nb(u.blur_nb, slot, lp.x + r1, lp.y + r1);
                    sum_p = sum_p + (
                        vec4<f32>(bd1.rgb * clamp(bd1.a, 0.0, 1.0), clamp(bd1.a, 0.0, 1.0)) +
                        vec4<f32>(bd2.rgb * clamp(bd2.a, 0.0, 1.0), clamp(bd2.a, 0.0, 1.0)) +
                        vec4<f32>(bd3.rgb * clamp(bd3.a, 0.0, 1.0), clamp(bd3.a, 0.0, 1.0)) +
                        vec4<f32>(bd4.rgb * clamp(bd4.a, 0.0, 1.0), clamp(bd4.a, 0.0, 1.0))
                    ) * 1.5;
                    let bo1 = np_load_color_nb(u.blur_nb, slot, lp.x - r2, lp.y);
                    let bo2 = np_load_color_nb(u.blur_nb, slot, lp.x + r2, lp.y);
                    let bo3 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y - r2);
                    let bo4 = np_load_color_nb(u.blur_nb, slot, lp.x, lp.y + r2);
                    sum_p = sum_p + (
                        vec4<f32>(bo1.rgb * clamp(bo1.a, 0.0, 1.0), clamp(bo1.a, 0.0, 1.0)) +
                        vec4<f32>(bo2.rgb * clamp(bo2.a, 0.0, 1.0), clamp(bo2.a, 0.0, 1.0)) +
                        vec4<f32>(bo3.rgb * clamp(bo3.a, 0.0, 1.0), clamp(bo3.a, 0.0, 1.0)) +
                        vec4<f32>(bo4.rgb * clamp(bo4.a, 0.0, 1.0), clamp(bo4.a, 0.0, 1.0))
                    );
                    let blur_p = sum_p / 24.0;
                    let bf = clamp(u.fx0.y * mask_a * pow(clamp(dab_flow, 0.0, 1.0), 0.55) * 1.15, 0.0, 0.92);
                    let cur_a = clamp(cur_col.a, 0.0, 1.0);
                    let cur_p = vec4<f32>(cur_col.rgb * cur_a, cur_a);
                    let out_p = mix(cur_p, blur_p, bf);
                    if (out_p.a <= 1e-5) {{
                        cur_col = vec4<f32>(0.0);
                    }} else {{
                        cur_col = vec4<f32>(
                            clamp(out_p.rgb / out_p.a, vec3<f32>(0.0), vec3<f32>(1.0)),
                            clamp(out_p.a, 0.0, 1.0),
                        );
                    }}
                }}

                let mixed = sample_tip_grid_smooth(grid_uv);
                var dep_rgb = mixed.rgb;
                if (has_tip) {{
                    if (u.flags2.x != 0u) {{
                        // isColorTip: preserve embedded RGB blended with wet pickup
                        let amt = clamp(u.bg_amount.w, 0.25, 1.0);
                        dep_rgb = mix(mixed.rgb, tip_tex_rgb, amt);
                    }} else if (u.flags2.y != 0u) {{
                        // isDualToneTip: luminance 0 -> mixed/fg, 1 -> bg_color
                        let lum = dot(tip_tex_rgb, vec3<f32>(0.299, 0.587, 0.114));
                        dep_rgb = mix(mixed.rgb, u.bg_amount.rgb, lum);
                    }}
                }}

                if (u.dual_info.x == 2 && dual_px.a > 0.0005) {{
                    dep_rgb = combine_dual_rgb(
                        dep_rgb,
                        clamp(dual_px.rgb / dual_px.a, vec3<f32>(0.0), vec3<f32>(1.0)),
                        dual_px.a,
                        u32(max(0, u.dual_info.z)),
                    );
                }}

                let is_smear_or_dry = (u.dual_info.w == 2 || dry_media_str > 0.01);
                var raw_dep = clamp(mask_a * dab_flow * u.geom.w * mixed.a, 0.0, 1.0);
                if (is_smear_or_dry) {{
                    raw_dep = clamp(raw_dep * 1.25, 0.0, 1.0);
                }}
                // Only apply extra valley_guard when feathering chalk dust onto bare/lightly painted
                // paper (`cur_col.a < 0.35`); already-painted chalk keeps full peak-transfer strength!
                if (dry_media_str > 0.01 && cur_col.a < 0.35) {{
                    let pen_g = clamp(pow(clamp(u.fx1.z, 0.0, 1.0), 0.82), 0.0, 1.0);
                    let valley_guard = mix(dry_peak_transfer, 1.0, pen_g * 0.45);
                    raw_dep = raw_dep * valley_guard;
                }}
                // Step-distance normalized deposition: keeps smooth mixing at tight spacing while giving
                // pure blenders authoritative 60-100px carry and loaded oils rich single-stroke body!
                let paint_boost = 1.0 + smoothstep(0.35, 0.85, u.bg_amount.w) * 0.85;
                let s_dep = clamp(u.step_info.x * select(paint_boost, 2.1, is_smear_or_dry), 0.22, 1.5);
                var dep_a = clamp(raw_dep * s_dep / (1.0 - raw_dep * (1.0 - s_dep) * 0.76), 0.0, 1.0);
                if (csp_deposit) {{
                    // Clip Studio: "Density of paint" only mixes the opacity of the brush with the
                    // canvas, "Amount of paint" only the color, and every dab lands in full.
                    let paint_a = mix(clamp(cur_col.a, 0.0, 1.0), 1.0, u.geom.w);
                    dep_a = clamp(mask_a * paint_a, 0.0, 1.0);
                }}
                if (dep_a > 1e-4) {{
                    let alpha_lock = (u.tile_info.w > 0.5);
                    let old_a = cur_col.a;
                    let next = composite_pigment_over_fast(
                        cur_col,
                        vec4<f32>(dep_rgb, dep_a),
                        clamp(u.fx0.x, 0.0, 1.0),
                    );
                    cur_col = select(next, vec4<f32>(next.rgb, old_a), alpha_lock);
                    if (track_cov) {{
                        cur_cov = clamp(cur_cov + dep_a * (1.0 - cur_cov), 0.0, 1.0);
                    }}
                }}
            }}
        }}
    }}

    if (track_cov) {{
        textureStore(dst_cov, dst_p, vec4<f32>(cur_cov, 0.0, 0.0, 1.0));
    }}
    textureStore(dst_color, dst_p, cur_col);
}}
"#
    )
}

/// Seamless 2-pass ColorMixing post-resolve compute shader (runs ONCE per frame ONLY when
/// `config.opacity < 0.999` or `config.wet_edge > 0.01`):
/// - `cs_cmix_wet_horiz`: 3×3 neighbor-aware horizontal Gaussian blur of `cov_pool` into `320×320` scratch (`pad = 32`, `r <= 30`)
/// - `cs_cmix_resolve`: vertical OKLab perceptual wet-edge inner-rim chroma-deepening + stroke-level
///   `config.opacity` capping against `base_pool`, writing straight RGBA16F into `dst_color` (`cmix_display_tex`).
fn build_cmix_resolve_wgsl() -> String {
    format!(
        r#"
{OKLAB_WET_EDGE_WGSL}

struct CmixResolveUniforms {{
    // 3x3 neighbor slots in cov_pool: n0=[TL,T,TR,L], n1=[C,R,BL,B], n2=[BR, radius_px, alpha_lock, wet_active]
    n0: vec4<i32>,
    n1: vec4<i32>,
    n2: vec4<i32>,
    // params = [wet_edge, opacity_cap, alpha_power, value_power]
    params: vec4<f32>,
}};

@group(0) @binding(0) var<uniform> u: CmixResolveUniforms;
@group(0) @binding(1) var color_pool: texture_2d_array<f32>;
@group(0) @binding(2) var base_pool: texture_2d_array<f32>;
@group(0) @binding(3) var cov_pool: texture_2d_array<f32>;
@group(0) @binding(4) var padded_in: texture_2d<f32>;
@group(0) @binding(5) var out_tex: texture_storage_2d<rgba16float, write>;

fn neighbor_slot(ox: i32, oy: i32) -> i32 {{
    let idx = (oy + 1) * 3 + (ox + 1);
    switch (idx) {{
        case 0: {{ return u.n0.x; }}
        case 1: {{ return u.n0.y; }}
        case 2: {{ return u.n0.z; }}
        case 3: {{ return u.n0.w; }}
        case 4: {{ return u.n1.x; }}
        case 5: {{ return u.n1.y; }}
        case 6: {{ return u.n1.z; }}
        case 7: {{ return u.n1.w; }}
        default: {{ return u.n2.x; }}
    }}
}}

fn load_cov_with_neighbors(px: i32, py: i32) -> f32 {{
    var ox = 0;
    var lx = px;
    if (lx < 0) {{
        ox = -1;
        lx += 256;
    }} else if (lx >= 256) {{
        ox = 1;
        lx -= 256;
    }}
    var oy = 0;
    var ly = py;
    if (ly < 0) {{
        oy = -1;
        ly += 256;
    }} else if (ly >= 256) {{
        oy = 1;
        ly -= 256;
    }}
    let slot = neighbor_slot(ox, oy);
    if (slot < 0) {{
        return 0.0;
    }}
    return textureLoad(cov_pool, vec2<i32>(clamp(lx, 0, 255), clamp(ly, 0, 255)), slot, 0).r;
}}

var<workgroup> cmix_sh_w: array<f32, 31>;
var<workgroup> cmix_sh_strip: array<f32, 512>;

@compute @workgroup_size(64, 4, 1)
fn cs_cmix_wet_horiz(
    @builtin(local_invocation_id) lid: vec3<u32>,
    @builtin(local_invocation_index) lidx: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {{
    let r = clamp(u.n2.y, 1, 30);
    let sigma = max(0.8, f32(r) * 0.5);
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    if (lidx <= u32(r)) {{
        cmix_sh_w[lidx] = exp(-f32(lidx * lidx) * inv_2s2);
    }}

    let local_x0 = wid.x * 64u;
    let py_row = wid.y * 4u + lid.y;
    let py = i32(py_row) - r;
    let row_valid = py_row < (256u + u32(2 * r));
    let span = 64u + u32(2 * r);
    let row_base = lid.y * 128u;
    if (row_valid) {{
        cmix_sh_strip[row_base + lid.x] = load_cov_with_neighbors(i32(local_x0) - r + i32(lid.x), py);
        let s2 = lid.x + 64u;
        if (s2 < span) {{
            cmix_sh_strip[row_base + s2] = load_cov_with_neighbors(i32(local_x0) - r + i32(s2), py);
        }}
    }}
    workgroupBarrier();

    if (!row_valid) {{
        return;
    }}
    let center = i32(lid.x) + r;
    var sum_a = cmix_sh_strip[row_base + u32(center)] * cmix_sh_w[0u];
    var sum_w = cmix_sh_w[0u];
    for (var d = 1; d <= r; d += 1) {{
        let w = cmix_sh_w[u32(d)];
        sum_a += (cmix_sh_strip[row_base + u32(center - d)] + cmix_sh_strip[row_base + u32(center + d)]) * w;
        sum_w += 2.0 * w;
    }}
    let blur_a = sum_a / max(1e-5, sum_w);
    textureStore(out_tex, vec2<i32>(i32(local_x0 + lid.x) + 32, py + 32), vec4<f32>(blur_a, 0.0, 0.0, 1.0));
}}

@compute @workgroup_size(16, 16, 1)
fn cs_cmix_resolve(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(local_invocation_index) lidx: u32,
) {{
    let r = clamp(u.n2.y, 1, 30);
    if (u.n2.w != 0 && lidx <= u32(r)) {{
        let sigma = max(0.8, f32(r) * 0.5);
        let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
        cmix_sh_w[lidx] = exp(-f32(lidx * lidx) * inv_2s2);
    }}
    workgroupBarrier();

    if (gid.x >= 256u || gid.y >= 256u) {{
        return;
    }}
    let xy = vec2<i32>(i32(gid.x), i32(gid.y));
    let slot = u.n1.x;
    if (slot < 0) {{
        textureStore(out_tex, xy, vec4<f32>(0.0));
        return;
    }}
    let base_col = textureLoad(base_pool, xy, slot, 0);
    var mix_col = textureLoad(color_pool, xy, slot, 0);

    // 1. Watercolor inner-rim wet-edge OKLab chroma-deepening & alpha boost along stroke coverage edge
    var rim = 0.0;
    let wet = clamp(u.params.x, 0.0, 1.0);
    let alpha_pow = max(0.0, u.params.z);
    let value_pow = max(0.0, u.params.w);
    if (u.n2.w != 0) {{
        let cov = textureLoad(cov_pool, xy, slot, 0).r;
        if (cov > 0.001) {{
            let cx = i32(gid.x) + 32;
            let cy = i32(gid.y) + 32;
            var sum_a = textureLoad(padded_in, vec2<i32>(cx, cy), 0).r * cmix_sh_w[0u];
            var sum_w = cmix_sh_w[0u];
            for (var d = 1; d <= r; d += 1) {{
                let w = cmix_sh_w[u32(d)];
                let h_lo = textureLoad(padded_in, vec2<i32>(cx, cy - d), 0).r;
                let h_hi = textureLoad(padded_in, vec2<i32>(cx, cy + d), 0).r;
                sum_a += (h_lo + h_hi) * w;
                sum_w += 2.0 * w;
            }}
            let blur_cov = sum_a / max(1e-5, sum_w);
            rim = clamp((cov - blur_cov) * 2.6, 0.0, 1.0);
            let wet_rgb = apply_watercolor_wet_edge_color(
                mix_col.rgb,
                wet * value_pow * rim * 0.58,
            );
            mix_col = vec4<f32>(
                clamp(wet_rgb, vec3<f32>(0.0), vec3<f32>(1.0)),
                clamp(mix_col.a + wet * alpha_pow * rim * 0.42 * (1.0 - mix_col.a * 0.35), 0.0, 1.0),
            );
        }}
    }}

    // 2. Stroke-level config.opacity cap against pre-stroke base tile (preserving wet-edge rim pooling
    //    on semi-transparent watercolor washes via sqrt(op) scaling so rims genuinely pool pigment
    //    above the wash interior while op == 0 stays strictly transparent)
    let op = clamp(u.params.y, 0.0, 1.0);
    let eff_op = select(
        op,
        clamp(op + wet * alpha_pow * rim * 0.45 * sqrt(op) * (1.0 - op * 0.35), 0.0, 1.0),
        u.n2.w != 0 && rim > 0.001
    );
    var out_col = mix_col;
    if (eff_op < 0.999) {{
        let ba = clamp(base_col.a, 0.0, 1.0);
        let ma = clamp(mix_col.a, 0.0, 1.0);
        let base_p = vec4<f32>(base_col.rgb * ba, ba);
        let mix_p = vec4<f32>(mix_col.rgb * ma, ma);
        let out_p = mix(base_p, mix_p, eff_op);
        if (out_p.a <= 1e-5) {{
            out_col = vec4<f32>(0.0);
        }} else {{
            out_col = vec4<f32>(
                clamp(out_p.rgb / out_p.a, vec3<f32>(0.0), vec3<f32>(1.0)),
                clamp(out_p.a, 0.0, 1.0),
            );
        }}
    }}

    if (u.n2.z != 0) {{
        out_col.a = base_col.a;
    }}
    textureStore(out_tex, xy, out_col);
}}
"#
    )
}

struct BristlePipelines {
    pickup_pipe: wgpu::ComputePipeline,
    raster_pipe: wgpu::ComputePipeline,
}

struct CmixPipelines {
    cmix_pickup_pipe: wgpu::ComputePipeline,
    cmix_stamp_pipe: wgpu::ComputePipeline,
}

struct CmixResolvePipelines {
    cmix_wet_horiz_pipe: wgpu::ComputePipeline,
    cmix_resolve_pipe: wgpu::ComputePipeline,
}

fn compile_bristle_pipelines(
    device: &wgpu::Device,
    pickup_bgl: &wgpu::BindGroupLayout,
    raster_bgl: &wgpu::BindGroupLayout,
) -> BristlePipelines {
    let _stall = crate::shader_stall::compiling("bristle_pipelines");
    let pickup_src = build_bristle_pickup_wgsl();
    let pickup_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("ink-np-pickup-wgsl"),
        source: wgpu::ShaderSource::Wgsl(Cow::Owned(pickup_src)),
    });
    let pickup_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("ink-np-pickup-pl"),
        bind_group_layouts: &[Some(pickup_bgl)],
        immediate_size: 0,
    });
    let pickup_pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("ink-np-pickup-pipe"),
        layout: Some(&pickup_pl),
        module: &pickup_shader,
        entry_point: Some("cs_update_bristle_load"),
        compilation_options: Default::default(),
        cache: None,
    });

    let raster_src = build_natural_paint_raster_wgsl();
    let raster_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("ink-np-raster-wgsl"),
        source: wgpu::ShaderSource::Wgsl(Cow::Owned(raster_src)),
    });
    let raster_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("ink-np-raster-pl"),
        bind_group_layouts: &[Some(raster_bgl)],
        immediate_size: 0,
    });
    let raster_pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("ink-np-raster-pipe"),
        layout: Some(&raster_pl),
        module: &raster_shader,
        entry_point: Some("cs_raster_natural_paint"),
        compilation_options: Default::default(),
        cache: None,
    });

    BristlePipelines {
        pickup_pipe,
        raster_pipe,
    }
}

fn compile_cmix_pipelines(
    device: &wgpu::Device,
    cmix_pickup_bgl: &wgpu::BindGroupLayout,
    cmix_stamp_bgl: &wgpu::BindGroupLayout,
) -> CmixPipelines {
    let _stall = crate::shader_stall::compiling("cmix_pipelines");
    let cmix_pickup_src = build_color_mix_pickup_wgsl();
    let cmix_pickup_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("ink-np-cmix-pickup-wgsl"),
        source: wgpu::ShaderSource::Wgsl(Cow::Owned(cmix_pickup_src)),
    });
    let cmix_pickup_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("ink-np-cmix-pickup-pl"),
        bind_group_layouts: &[Some(cmix_pickup_bgl)],
        immediate_size: 0,
    });
    let cmix_pickup_pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("ink-np-cmix-pickup-pipe"),
        layout: Some(&cmix_pickup_pl),
        module: &cmix_pickup_shader,
        entry_point: Some("cs_color_mix_pickup"),
        compilation_options: Default::default(),
        cache: None,
    });

    let cmix_stamp_src = build_color_mix_stamp_wgsl();
    let cmix_stamp_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("ink-np-cmix-stamp-wgsl"),
        source: wgpu::ShaderSource::Wgsl(Cow::Owned(cmix_stamp_src)),
    });
    let cmix_stamp_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("ink-np-cmix-stamp-pl"),
        bind_group_layouts: &[Some(cmix_stamp_bgl)],
        immediate_size: 0,
    });
    let cmix_stamp_pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("ink-np-cmix-stamp-pipe"),
        layout: Some(&cmix_stamp_pl),
        module: &cmix_stamp_shader,
        entry_point: Some("cs_color_mix_stamp"),
        compilation_options: Default::default(),
        cache: None,
    });

    CmixPipelines {
        cmix_pickup_pipe,
        cmix_stamp_pipe,
    }
}

fn compile_cmix_resolve_pipelines(
    device: &wgpu::Device,
    cmix_resolve_bgl: &wgpu::BindGroupLayout,
) -> CmixResolvePipelines {
    let _stall = crate::shader_stall::compiling("cmix_resolve_pipelines");
    let cmix_resolve_src = build_cmix_resolve_wgsl();
    let cmix_resolve_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("ink-np-cmix-resolve-wgsl"),
        source: wgpu::ShaderSource::Wgsl(Cow::Owned(cmix_resolve_src)),
    });
    let cmix_resolve_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("ink-np-cmix-resolve-pl"),
        bind_group_layouts: &[Some(cmix_resolve_bgl)],
        immediate_size: 0,
    });
    let cmix_wet_horiz_pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("ink-np-cmix-wet-horiz-pipe"),
        layout: Some(&cmix_resolve_pl),
        module: &cmix_resolve_shader,
        entry_point: Some("cs_cmix_wet_horiz"),
        compilation_options: Default::default(),
        cache: None,
    });
    let cmix_resolve_pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("ink-np-cmix-resolve-pipe"),
        layout: Some(&cmix_resolve_pl),
        module: &cmix_resolve_shader,
        entry_point: Some("cs_cmix_resolve"),
        compilation_options: Default::default(),
        cache: None,
    });
    CmixResolvePipelines {
        cmix_wet_horiz_pipe,
        cmix_resolve_pipe,
    }
}

#[cfg(test)]
pub(crate) struct SharedNaturalPaintPipelines {
    pickup_bgl: wgpu::BindGroupLayout,
    raster_bgl: wgpu::BindGroupLayout,
    bristle_pipelines: Arc<OnceLock<BristlePipelines>>,
    cmix_pickup_bgl: wgpu::BindGroupLayout,
    cmix_stamp_bgl: wgpu::BindGroupLayout,
    cmix_pipelines: Arc<OnceLock<CmixPipelines>>,
    cmix_resolve_bgl: wgpu::BindGroupLayout,
    cmix_resolve_pipelines: Arc<OnceLock<CmixResolvePipelines>>,
    pool_r32: (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::RenderPipeline>>),
    pool_ground: (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::ComputePipeline>>),
    pool_pack: (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::ComputePipeline>>),
}

/// Complete GPU Compute Natural Paint & Color Mixing Engine (`GpuNaturalPaintEngine`).
pub struct GpuNaturalPaintEngine {
    pub pools: NaturalPaintTilePools,
    pub dirty_bank: DirtyBrushGpuBank,

    // Pass 1: Bristle GPU pickup & load update (O(1) dense tile grid + 69 reservoir slots)
    pickup_bgl: wgpu::BindGroupLayout,
    bristle_pipelines: Arc<OnceLock<BristlePipelines>>,
    pickup_uniform_buf: wgpu::Buffer,
    np_tile_grid_buf: wgpu::Buffer,
    np_tile_grid_cap: usize,
    np_tile_grid_gen: u64,
    caps_in_buf: wgpu::Buffer,
    caps_in_cap: usize,
    caps_in_gen: u64,
    caps_out_buf: wgpu::Buffer,
    caps_out_cap: usize,
    caps_out_gen: u64,

    // Pass 2: Natural paint multi-bristle per-tile binned capsule + impasto compute rasterizer
    raster_bgl: wgpu::BindGroupLayout,
    raster_uniform_buf: wgpu::Buffer,
    raster_uniform_cap: usize,
    raster_uniform_gen: u64,
    binned_caps_buf: wgpu::Buffer,
    binned_caps_cap: usize,
    binned_caps_gen: u64,

    // Pass 3: Standard CSP Color-Mixing 16×16 SpatialTipMixer pickup + sub-rect stamp + post-resolve
    cmix_tip_sampler: wgpu::Sampler,
    cmix_paper_sampler: wgpu::Sampler,
    cmix_tile_grid_buf: wgpu::Buffer,
    cmix_tile_grid_cap: usize,
    cmix_tile_grid_gen: u64,
    cmix_pickup_bgl: wgpu::BindGroupLayout,
    cmix_pipelines: Arc<OnceLock<CmixPipelines>>,
    cmix_pickup_uniform_buf: wgpu::Buffer,
    cmix_pickup_uniform_cap: usize,
    cmix_pickup_uniform_gen: u64,
    cmix_stamp_bgl: wgpu::BindGroupLayout,
    cmix_stamp_uniform_buf: wgpu::Buffer,
    cmix_stamp_uniform_cap: usize,
    cmix_stamp_uniform_gen: u64,
    cmix_resolve_bgl: wgpu::BindGroupLayout,
    cmix_resolve_pipelines: Arc<OnceLock<CmixResolvePipelines>>,
    cmix_resolve_uniform_buf: wgpu::Buffer,
    cmix_resolve_uniform_cap: usize,
    cmix_resolve_uniform_gen: u64,
    _cmix_wet_padded_tex: wgpu::Texture,
    cmix_wet_padded_view: wgpu::TextureView,
    _dummy_2d_tex: wgpu::Texture,
    dummy_2d_view: wgpu::TextureView,
    _dummy_sel_tex: wgpu::Texture,
    dummy_sel_view: wgpu::TextureView,

    // Persistent scratch CPU staging buffers & cached BindGroups (ZERO per-frame allocations!)
    np_tile_grid_staging: Vec<i32>,
    np_binned_indices_staging: Vec<u32>,
    np_raster_staging: Vec<u8>,
    cmix_pick_staging: Vec<u8>,
    cmix_stamp_staging: Vec<u8>,
    cmix_tile_grid_staging: Vec<i32>,
    cmix_resolve_staging: Vec<u8>,
    cached_np_pickup_bg: Option<((u64, u64, u64, u64, u64), wgpu::BindGroup)>,
    cached_np_raster_bg: Option<((u64, u64, u64, u64, u64, u64, u64, u64), wgpu::BindGroup)>,
    cached_cmix_pick_bg: Option<((u64, u64, u64, u64, u64), wgpu::BindGroup)>,
    cached_cmix_stamp_bg: Option<((u64, u64, u64, u64, u64, u64, u64), wgpu::BindGroup)>,
    cached_cmix_wet_h_bg: Option<((u64, u64), wgpu::BindGroup)>,
    cached_cmix_resolve_bg: Option<((u64, u64), wgpu::BindGroup)>,

    // Pre-compiled per-stroke CSP sensor LUTs (compiled ONCE in begin_stroke!)
    cached_amount_luts: Option<CompiledSensorLuts>,
    cached_density_luts: Option<CompiledSensorLuts>,
    cached_stretch_luts: Option<CompiledSensorLuts>,
    cached_paint_load_luts: Option<CompiledSensorLuts>,
    cached_grain_pen_luts: Option<CompiledSensorLuts>,

    // Active stroke metadata
    active_preset_key: String,
    active_doc_id: String,
    active_layer_id: String,
    active: bool,
    active_has_impasto: bool,
    is_rerastering: bool,
    stroke_rand_offset: [f32; 2],
    last_cmix_dab_pos: Option<[f32; 2]>,
    sensor_rng: Xoshiro256StarStar,
    pending_cmix_telemetry: Vec<DabPaintTelemetry>,
    pending_bristle_context: (f32, CspTaperFactors),
    pub total_compute_dispatches: u64,
    pub np_last_batch_binned_checks: usize,
    pub np_last_batch_unbinned_checks: usize,
    pub np_last_batch_subrect_pixels: u64,
    pub np_bind_group_rebuilds: u64,
    pub cmix_last_batch_subrect_pixels: u64,
    pub cmix_last_batch_full_tile_pixels: u64,
    pub cmix_total_subrect_pixels: u64,
    pub cmix_total_full_tile_pixels: u64,
    pub cmix_last_batch_dispatched_dabs: usize,
    pub cmix_bind_group_rebuilds: u64,
}

impl GpuNaturalPaintEngine {
    pub fn new(device: &wgpu::Device) -> Self {
        // Start lean at 8 tile slices (auto-grows on demand) and defer heavy Kubelka-Munk
        // compute pipeline compilation until first use or post-startup background prewarm so
        // cold DX12 startup completes in <1s instead of blocking on FXC!
        let pools = NaturalPaintTilePools::new(device, 8);
        let dirty_bank = DirtyBrushGpuBank::new();

        // 1. Bristle pickup bind group layout & buffers
        let pickup_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-pickup-bgl"),
            entries: &[
                uniform_compute_entry(0),
                tex_array_compute_entry(1),
                tex_array_compute_entry(2),
                storage_compute_entry(3, true),
                storage_compute_entry(4, true),
                storage_compute_entry(5, false),
                storage_compute_entry(6, false),
            ],
        });

        let pickup_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-pickup-uniforms"),
            size: std::mem::size_of::<PickupUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let np_tile_grid_cap = 1024usize;
        let np_tile_grid_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-tile-grid"),
            size: (np_tile_grid_cap * std::mem::size_of::<i32>()) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let init_caps = 1024usize;
        let caps_in_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-caps-in"),
            size: (init_caps * std::mem::size_of::<GpuBristleCapsule>()) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let caps_out_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-caps-out"),
            size: (init_caps * std::mem::size_of::<GpuResolvedCapsule>()) as u64,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST
                | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });

        // 2. Natural paint per-tile binned capsule + impasto + wet-edge bind group layout & buffers
        let raster_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-raster-bgl"),
            entries: &[
                dyn_uniform_compute_entry(0, RASTER_BATCH_BYTES as usize),
                tex_array_compute_entry(1),
                tex_array_compute_entry(2),
                tex_2d_filterable_compute_entry(3),
                tex_2d_filterable_compute_entry(4),
                tex_array_filterable_compute_entry(5),
                storage_compute_entry(6, true),
                storage_tex_compute_entry(7, wgpu::TextureFormat::Rgba16Float),
                storage_tex_compute_entry(8, wgpu::TextureFormat::R32Float),
                tex_array_compute_entry(9),
                storage_compute_entry(10, true),
                tex_array_compute_entry(11),
                storage_tex_compute_entry(12, wgpu::TextureFormat::Rgba16Float),
                sampler_compute_entry(13),
            ],
        });
        let raster_uniform_cap = 16usize;
        let raster_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-raster-uniforms-dyn"),
            size: raster_uniform_cap as u64 * RASTER_BATCH_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let binned_caps_cap = 4096usize;
        let binned_caps_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-binned-caps"),
            size: (binned_caps_cap * std::mem::size_of::<u32>()) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        // 3. Standard CSP Color-Mixing 16×16 SpatialTipMixer + sub-rect stamp + post-resolve layouts
        let cmix_tip_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-np-cmix-tip-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        let cmix_paper_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-np-cmix-paper-sampler"),
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        let cmix_tile_grid_cap = 1024usize;
        let cmix_tile_grid_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-cmix-tile-grid"),
            size: (cmix_tile_grid_cap * std::mem::size_of::<i32>()) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let cmix_pickup_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-cmix-pickup-bgl"),
            entries: &[
                dyn_uniform_compute_entry(0, std::mem::size_of::<ColorMixPickupUniforms>()),
                tex_array_compute_entry(1),
                tex_array_compute_entry(2),
                storage_compute_entry(3, true),
                storage_compute_entry(4, false),
                tex_2d_filterable_compute_entry(5),
                sampler_compute_entry(6),
            ],
        });
        let cmix_pickup_uniform_cap = 64usize;
        let cmix_pickup_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-cmix-pickup-uniforms-dyn"),
            size: cmix_pickup_uniform_cap as u64 * NP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let cmix_stamp_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-cmix-stamp-bgl"),
            entries: &crate::brush::stroke_pages::with_extra_page_layouts(vec![
                dyn_uniform_compute_entry(0, CMIX_STAMP_BATCH_BYTES as usize),
                tex_array_compute_entry(1),
                tex_array_filterable_compute_entry(2),
                sampler_compute_entry(3),
                tex_2d_filterable_compute_entry(4),
                sampler_compute_entry(5),
                storage_compute_entry(6, true),
                storage_tex_compute_entry(7, wgpu::TextureFormat::Rgba16Float),
                tex_array_compute_entry(8),
                tex_array_compute_entry(9),
                tex_array_compute_entry(10),
                storage_tex_compute_entry(11, wgpu::TextureFormat::Rgba16Float),
            ], &[(9, 32)]),
        });
        let cmix_stamp_uniform_cap = 32usize;
        let cmix_stamp_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-cmix-stamp-uniforms-dyn"),
            size: cmix_stamp_uniform_cap as u64 * CMIX_STAMP_BATCH_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let cmix_resolve_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-cmix-resolve-bgl"),
            entries: &[
                dyn_uniform_compute_entry(0, std::mem::size_of::<CmixResolveUniforms>()),
                tex_array_compute_entry(1),
                tex_array_compute_entry(2),
                tex_array_compute_entry(3),
                tex_2d_compute_entry(4),
                storage_tex_compute_entry(5, wgpu::TextureFormat::Rgba16Float),
            ],
        });
        let cmix_resolve_uniform_cap = 64usize;
        let cmix_resolve_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-cmix-resolve-uniforms-dyn"),
            size: cmix_resolve_uniform_cap as u64 * NP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let cmix_wet_padded_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-np-cmix-wet-padded"),
            size: wgpu::Extent3d {
                width: 320,
                height: 320,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::STORAGE_BINDING | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let cmix_wet_padded_view =
            cmix_wet_padded_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let dummy_2d_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-np-dummy-2d-rgba16f"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let dummy_2d_view = dummy_2d_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let dummy_sel_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-np-dummy-sel-r8-array"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let dummy_sel_view = dummy_sel_tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(1),
            ..Default::default()
        });

        Self {
            pools,
            dirty_bank,
            pickup_bgl,
            bristle_pipelines: Arc::new(OnceLock::new()),
            pickup_uniform_buf,
            np_tile_grid_buf,
            np_tile_grid_cap,
            np_tile_grid_gen: 1,
            caps_in_buf,
            caps_in_cap: init_caps,
            caps_in_gen: 1,
            caps_out_buf,
            caps_out_cap: init_caps,
            caps_out_gen: 1,
            raster_bgl,
            raster_uniform_buf,
            raster_uniform_cap,
            raster_uniform_gen: 1,
            binned_caps_buf,
            binned_caps_cap,
            binned_caps_gen: 1,
            cmix_tip_sampler,
            cmix_paper_sampler,
            cmix_tile_grid_buf,
            cmix_tile_grid_cap,
            cmix_tile_grid_gen: 1,
            cmix_pickup_bgl,
            cmix_pipelines: Arc::new(OnceLock::new()),
            cmix_pickup_uniform_buf,
            cmix_pickup_uniform_cap,
            cmix_pickup_uniform_gen: 1,
            cmix_stamp_bgl,
            cmix_stamp_uniform_buf,
            cmix_stamp_uniform_cap,
            cmix_stamp_uniform_gen: 1,
            cmix_resolve_bgl,
            cmix_resolve_pipelines: Arc::new(OnceLock::new()),
            cmix_resolve_uniform_buf,
            cmix_resolve_uniform_cap,
            cmix_resolve_uniform_gen: 1,
            _cmix_wet_padded_tex: cmix_wet_padded_tex,
            cmix_wet_padded_view,
            _dummy_2d_tex: dummy_2d_tex,
            dummy_2d_view,
            _dummy_sel_tex: dummy_sel_tex,
            dummy_sel_view,
            np_tile_grid_staging: Vec::with_capacity(256),
            np_binned_indices_staging: Vec::with_capacity(2048),
            np_raster_staging: Vec::with_capacity(64 * NP_UNIFORM_STRIDE as usize),
            cmix_pick_staging: Vec::with_capacity(64 * NP_UNIFORM_STRIDE as usize),
            cmix_stamp_staging: Vec::with_capacity(128 * NP_UNIFORM_STRIDE as usize),
            cmix_tile_grid_staging: Vec::with_capacity(256),
            cmix_resolve_staging: Vec::with_capacity(64 * NP_UNIFORM_STRIDE as usize),
            cached_np_pickup_bg: None,
            cached_np_raster_bg: None,
            cached_cmix_pick_bg: None,
            cached_cmix_stamp_bg: None,
            cached_cmix_wet_h_bg: None,
            cached_cmix_resolve_bg: None,
            cached_amount_luts: None,
            cached_density_luts: None,
            cached_stretch_luts: None,
            cached_paint_load_luts: None,
            cached_grain_pen_luts: None,
            active_preset_key: String::new(),
            active_doc_id: String::new(),
            active_layer_id: String::new(),
            active: false,
            active_has_impasto: false,
            is_rerastering: false,
            stroke_rand_offset: [0.0, 0.0],
            last_cmix_dab_pos: None,
            sensor_rng: Xoshiro256StarStar::seed_from_u64(0x9E37_79B9_7F4A_7C15),
            pending_cmix_telemetry: Vec::new(),
            pending_bristle_context: (0.0, CspTaperFactors::default()),
            total_compute_dispatches: 0,
            np_last_batch_binned_checks: 0,
            np_last_batch_unbinned_checks: 0,
            np_last_batch_subrect_pixels: 0,
            np_bind_group_rebuilds: 0,
            cmix_last_batch_subrect_pixels: 0,
            cmix_last_batch_full_tile_pixels: 0,
            cmix_total_subrect_pixels: 0,
            cmix_total_full_tile_pixels: 0,
            cmix_last_batch_dispatched_dabs: 0,
            cmix_bind_group_rebuilds: 0,
        }
    }

    #[inline]
    fn ensure_bristle_pipelines(&self, device: &wgpu::Device) -> Arc<OnceLock<BristlePipelines>> {
        let _ = self
            .bristle_pipelines
            .get_or_init(|| compile_bristle_pipelines(device, &self.pickup_bgl, &self.raster_bgl));
        Arc::clone(&self.bristle_pipelines)
    }

    #[inline]
    fn ensure_cmix_pipelines(&self, device: &wgpu::Device) -> Arc<OnceLock<CmixPipelines>> {
        let _ = self.cmix_pipelines.get_or_init(|| {
            compile_cmix_pipelines(device, &self.cmix_pickup_bgl, &self.cmix_stamp_bgl)
        });
        Arc::clone(&self.cmix_pipelines)
    }

    #[inline]
    fn ensure_cmix_resolve_pipelines(
        &self,
        device: &wgpu::Device,
    ) -> Arc<OnceLock<CmixResolvePipelines>> {
        let _ = self
            .cmix_resolve_pipelines
            .get_or_init(|| compile_cmix_resolve_pipelines(device, &self.cmix_resolve_bgl));
        Arc::clone(&self.cmix_resolve_pipelines)
    }

    #[cfg(test)]
    pub(crate) fn export_shared_pipelines(&self) -> SharedNaturalPaintPipelines {
        let (r32, ground, pack) = self.pools.prewarm_handles();
        SharedNaturalPaintPipelines {
            pickup_bgl: self.pickup_bgl.clone(),
            raster_bgl: self.raster_bgl.clone(),
            bristle_pipelines: Arc::clone(&self.bristle_pipelines),
            cmix_pickup_bgl: self.cmix_pickup_bgl.clone(),
            cmix_stamp_bgl: self.cmix_stamp_bgl.clone(),
            cmix_pipelines: Arc::clone(&self.cmix_pipelines),
            cmix_resolve_bgl: self.cmix_resolve_bgl.clone(),
            cmix_resolve_pipelines: Arc::clone(&self.cmix_resolve_pipelines),
            pool_r32: r32,
            pool_ground: ground,
            pool_pack: pack,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_shared_pipelines(
        mut self,
        device: &wgpu::Device,
        shared: &SharedNaturalPaintPipelines,
    ) -> Self {
        self.pickup_bgl = shared.pickup_bgl.clone();
        self.raster_bgl = shared.raster_bgl.clone();
        self.bristle_pipelines = Arc::clone(&shared.bristle_pipelines);
        self.cmix_pickup_bgl = shared.cmix_pickup_bgl.clone();
        self.cmix_stamp_bgl = shared.cmix_stamp_bgl.clone();
        self.cmix_pipelines = Arc::clone(&shared.cmix_pipelines);
        self.cmix_resolve_bgl = shared.cmix_resolve_bgl.clone();
        self.cmix_resolve_pipelines = Arc::clone(&shared.cmix_resolve_pipelines);
        self.pools = self.pools.with_shared_pipelines(
            device,
            (shared.pool_r32.0.clone(), Arc::clone(&shared.pool_r32.1)),
            (
                shared.pool_ground.0.clone(),
                Arc::clone(&shared.pool_ground.1),
            ),
            (shared.pool_pack.0.clone(), Arc::clone(&shared.pool_pack.1)),
        );
        self.cached_np_pickup_bg = None;
        self.cached_np_raster_bg = None;
        self.cached_cmix_pick_bg = None;
        self.cached_cmix_stamp_bg = None;
        self.cached_cmix_wet_h_bg = None;
        self.cached_cmix_resolve_bg = None;
        self
    }

    /// Builds a self-contained prewarm task that compiles all deferred Natural Paint & Color-Mixing
    /// compute pipelines on whatever Rayon pool invokes it (keeps background prewarm off the global
    /// Rayon pool used by file I/O).
    pub(crate) fn build_prewarm_task(
        &self,
        device: wgpu::Device,
        should_continue: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Option<Box<dyn FnOnce() + Send + 'static>> {
        let ((r32_bgl, r32_cell), (ground_bgl, ground_cell), (pack_bgl, pack_cell)) =
            self.pools.prewarm_handles();
        if self.bristle_pipelines.get().is_some()
            && self.cmix_pipelines.get().is_some()
            && self.cmix_resolve_pipelines.get().is_some()
            && r32_cell.get().is_some()
            && ground_cell.get().is_some()
            && pack_cell.get().is_some()
        {
            return None;
        }
        let bristle_cell = Arc::clone(&self.bristle_pipelines);
        let cmix_cell = Arc::clone(&self.cmix_pipelines);
        let resolve_cell = Arc::clone(&self.cmix_resolve_pipelines);
        let pickup_bgl = self.pickup_bgl.clone();
        let raster_bgl = self.raster_bgl.clone();
        let cmix_pickup_bgl = self.cmix_pickup_bgl.clone();
        let cmix_stamp_bgl = self.cmix_stamp_bgl.clone();
        let cmix_resolve_bgl = self.cmix_resolve_bgl.clone();

        Some(Box::new(move || {
            // Compile sequentially on the 8 MB low-priority prewarm thread (never fanning out
            // onto 2 MB global Rayon threads) with per-step panic isolation.
            let steps: [(&'static str, Box<dyn FnOnce()>); 6] = [
                (
                    "bristle_pipelines",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = bristle_cell.get_or_init(|| {
                                compile_bristle_pipelines(&device, &pickup_bgl, &raster_bgl)
                            });
                        }
                    }),
                ),
                (
                    "r32_to_r16",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = r32_cell.get_or_init(|| {
                                NaturalPaintTilePools::compile_r32_to_r16_pipe(&device, &r32_bgl)
                            });
                        }
                    }),
                ),
                (
                    "pack_pipe",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = pack_cell.get_or_init(|| {
                                NaturalPaintTilePools::compile_pack_pipe(&device, &pack_bgl)
                            });
                        }
                    }),
                ),
                (
                    "ground_pipe",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = ground_cell.get_or_init(|| {
                                NaturalPaintTilePools::compile_ground_pipe(&device, &ground_bgl)
                            });
                        }
                    }),
                ),
                (
                    "cmix_pipelines",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = cmix_cell.get_or_init(|| {
                                compile_cmix_pipelines(&device, &cmix_pickup_bgl, &cmix_stamp_bgl)
                            });
                        }
                    }),
                ),
                (
                    "cmix_resolve",
                    Box::new(move || {
                        let _ = resolve_cell.get_or_init(|| {
                            compile_cmix_resolve_pipelines(&device, &cmix_resolve_bgl)
                        });
                    }),
                ),
            ];
            for (label, step) in steps {
                if !should_continue() {
                    return;
                }
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)).is_err() {
                    eprintln!("[ink-engine] NaturalPaint prewarm '{label}' panicked (skipping)");
                    return;
                }
            }
        }))
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.active
    }

    #[inline]
    pub fn has_live_impasto(&self) -> bool {
        self.active && self.active_has_impasto && !self.pools.coord_to_slot.is_empty()
    }

    /// Begins a new GPU Natural Paint / Color Mixing stroke, acquiring (or preserving when
    /// `autoClean == false`) the persistent GPU `BrushLoadBuffer` for this preset!
    pub fn begin_stroke(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        doc_id: &str,
        layer_id: &str,
        config: &NativeBrushConfig,
    ) {
        self.pools.reset_for_stroke();
        self.active = true;
        self.active_doc_id = doc_id.to_string();
        self.active_layer_id = layer_id.to_string();
        self.active_has_impasto = config.impasto.is_some_and(|i| i.enabled && i.depth > 0.001);
        self.last_cmix_dab_pos = None;
        self.np_last_batch_binned_checks = 0;
        self.np_last_batch_unbinned_checks = 0;
        self.np_last_batch_subrect_pixels = 0;
        self.cmix_last_batch_subrect_pixels = 0;
        self.cmix_last_batch_full_tile_pixels = 0;
        self.cmix_last_batch_dispatched_dabs = 0;

        // Pre-compile all CSP sensor LUTs ONCE on pen-down (ZERO per-frame LUT rebuilds!)
        self.cached_amount_luts = config
            .amount_of_paint_sensor
            .as_ref()
            .map(|s| CompiledSensorLuts::from_sensor(Some(s)));
        self.cached_density_luts = config
            .density_of_paint_sensor
            .as_ref()
            .map(|s| CompiledSensorLuts::from_sensor(Some(s)));
        self.cached_stretch_luts = config
            .color_stretch_sensor
            .as_ref()
            .map(|s| CompiledSensorLuts::from_sensor(Some(s)));
        self.cached_paint_load_luts = config
            .paint_load_sensor
            .as_ref()
            .map(|s| CompiledSensorLuts::from_sensor(Some(s)));
        self.cached_grain_pen_luts = config
            .grain_penetration_sensor
            .as_ref()
            .map(|s| CompiledSensorLuts::from_sensor(Some(s)));

        let preset_key = config
            .preset_key
            .clone()
            .unwrap_or_else(|| "default-natural-paint".to_string());
        self.active_preset_key = preset_key.clone();

        let np = config.natural_paint.clone().unwrap_or_default();
        let paint_load = if np.enabled {
            np.paint_load
        } else {
            config.amount_of_paint
        };
        let wetness = if np.enabled {
            np.wetness
        } else {
            (1.0 - config.amount_of_paint * 0.5).clamp(0.15, 0.95)
        };
        let auto_clean = if np.enabled { np.auto_clean } else { true };
        let is_reraster = self.is_rerastering;
        self.is_rerastering = false;
        self.pending_cmix_telemetry.clear();
        self.pending_bristle_context = (0.0, CspTaperFactors::default());

        if !is_reraster {
            // Deterministic per-stroke sensor RNG seed (re-seeded identically on finalize reraster)
            let seed = 0x9E37_79B9_7F4A_7C15_u64
                ^ self.total_compute_dispatches.wrapping_mul(0xBF58_476D_1CE4_E5B9);
            self.sensor_rng = Xoshiro256StarStar::seed_from_u64(seed);
            self.dirty_bank.clear_reraster_snapshots();
        }

        if config.is_natural_paint_brush() {
            let need_wet = config.wet_edge > 0.01;
            // Always enable cmix_cov (Rgba16Float) for NaturalPaint so cs_raster_natural_paint tracks
            // exact per-pixel (cov, last_arc_u, last_bristle, pass_base_height) same-pass/cross-pass state!
            self.pools.configure_cmix_post_pools(device, need_wet, true);
            if !is_reraster && !auto_clean {
                // Preserve pre-stroke dirty reservoir so finalize re-raster replays from the exact
                // same bristle pigment state instead of double-dirtying!
                self.dirty_bank
                    .snapshot_bristle_for_reraster(device, queue, &preset_key);
            } else if is_reraster && !auto_clean {
                let _ = self.dirty_bank.restore_bristle_from_reraster(
                    device,
                    queue,
                    &preset_key,
                    config.fg_color,
                    paint_load,
                    wetness,
                );
            }
            let _ = self.dirty_bank.acquire_bristle_buffer_with_id(
                device,
                queue,
                &preset_key,
                config.fg_color,
                paint_load,
                wetness,
                auto_clean,
            );
        } else {
            let need_cov = config.wet_edge > 0.01;
            let need_display = need_cov || config.opacity < 0.999;
            self.pools
                .configure_cmix_post_pools(device, need_display, need_cov);
            if !is_reraster && !auto_clean {
                self.dirty_bank
                    .snapshot_tip_mixer_for_reraster(device, queue, &preset_key);
            } else if is_reraster && !auto_clean {
                let _ = self.dirty_bank.restore_tip_mixer_from_reraster(
                    device,
                    queue,
                    &preset_key,
                    config.fg_color,
                    paint_load,
                    wetness,
                );
            }
            let _ = self.dirty_bank.acquire_tip_mixer_buffer_with_id(
                device,
                queue,
                &preset_key,
                config.fg_color,
                paint_load,
                wetness,
                auto_clean,
            );
        }
    }

    #[inline]
    pub fn set_stroke_rand_offset(&mut self, offset: [f32; 2]) {
        self.stroke_rand_offset = offset;
    }

    /// Marks that the next `cancel_stroke` + `begin_stroke` pair is a finalize re-raster so
    /// pre-stroke `autoClean == false` dirty reservoirs are restored rather than double-dirtied.
    #[inline]
    pub fn prepare_finalize_reraster(&mut self) {
        self.is_rerastering = true;
    }

    /// Supplies per-dab side-channel telemetry (`spine_x/y`, `tilt_mag`, `velocity_screen`,
    /// `arc_distance`, `taper_amount`, `taper_density`) for the next `dispatch_color_mixing_dabs`.
    #[inline]
    pub fn set_pending_cmix_telemetry(&mut self, telemetry: Vec<DabPaintTelemetry>) {
        self.pending_cmix_telemetry = telemetry;
    }

    /// Supplies batch-level `(avg_velocity_screen, avg_taper_factors)` for the next
    /// `dispatch_bristle_capsules` call so NaturalPaint sensors receive real velocity & taper.
    #[inline]
    pub fn set_pending_bristle_context(&mut self, avg_vel_screen: f32, taper: CspTaperFactors) {
        self.pending_bristle_context = (avg_vel_screen.max(0.0), taper);
    }

    /// Cancels an active stroke without committing to the layer.
    pub fn cancel_stroke(&mut self) {
        self.active = false;
        self.active_has_impasto = false;
        self.last_cmix_dab_pos = None;
        self.pending_cmix_telemetry.clear();
        self.pending_bristle_context = (0.0, CspTaperFactors::default());
        if !self.is_rerastering {
            self.dirty_bank.clear_reraster_snapshots();
        }
        self.pools.reset_for_stroke();
    }

    /// Dispatches GPU zero-readback canvas pickup (O(1) tile grid, 69 slots) + per-tile binned
    /// tight sub-rect `@workgroup_size(8,8,1)` multi-bristle capsule rasterization +
    /// simultaneous `R16Float` impasto heightfield accumulation + optional watercolor wet-edge
    /// resolve in **ONE `CommandEncoder` + ONE `queue.submit`**!
    ///
    /// Returns the newly dirtied document-space AABB `(min_x, min_y, max_x, max_y)` for tight scissor updates.
    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_bristle_capsules(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        config: &NativeBrushConfig,
        capsules: &[GpuBristleCapsule],
        surface_tex: Option<&GpuPaperTexture>,
        dual_surface_tex: Option<&GpuPaperTexture>,
        tip_arr: Option<&GpuTipArray>,
        dummy_paper_view: &wgpu::TextureView,
        dummy_tip_view: &wgpu::TextureView,
        scratch: Option<&dyn ScratchBackend>,
        selection: Option<&crate::selection::GpuSelectionOverlay>,
    ) -> Option<(f32, f32, f32, f32)> {
        if !self.active || capsules.is_empty() {
            return None;
        }

        // 1. Per-tile CPU capsule binning + tight tile-local sub-rect `[x0, y0, x1, y1]`
        let mut tile_bins: HashMap<TileCoord, ([u32; 4], Vec<u32>)> = HashMap::new();
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;

        let max_tx = (doc.dimensions.width.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
        let max_ty = (doc.dimensions.height.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
        for (cap_idx, cap) in capsules.iter().enumerate() {
            let (x0, y0, x1, y1) = cap.doc_bounds();
            if !x0.is_finite() || !y0.is_finite() || !x1.is_finite() || !y1.is_finite() {
                continue;
            }
            let tx0 = (x0.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
            let ty0 = (y0.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
            let tx1 = (x1.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_tx);
            let ty1 = (y1.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_ty);
            if tx0 > tx1 || ty0 > ty1 {
                continue;
            }
            min_x = min_x.min(x0);
            min_y = min_y.min(y0);
            max_x = max_x.max(x1);
            max_y = max_y.max(y1);
            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    let tile_ox = tx * TILE_SIZE as i32;
                    let tile_oy = ty * TILE_SIZE as i32;
                    let lx0 = ((x0.floor() as i32) - tile_ox).clamp(0, TILE_SIZE as i32) as u32;
                    let ly0 = ((y0.floor() as i32) - tile_oy).clamp(0, TILE_SIZE as i32) as u32;
                    let lx1 = ((x1.ceil() as i32) - tile_ox).clamp(0, TILE_SIZE as i32) as u32;
                    let ly1 = ((y1.ceil() as i32) - tile_oy).clamp(0, TILE_SIZE as i32) as u32;
                    if lx0 >= lx1 || ly0 >= ly1 {
                        continue;
                    }
                    let coord = TileCoord::new(tx, ty);
                    let entry = tile_bins
                        .entry(coord)
                        .or_insert_with(|| ([TILE_SIZE as u32, TILE_SIZE as u32, 0, 0], Vec::with_capacity(32)));
                    entry.0[0] = entry.0[0].min(lx0);
                    entry.0[1] = entry.0[1].min(ly0);
                    entry.0[2] = entry.0[2].max(lx1);
                    entry.0[3] = entry.0[3].max(ly1);
                    entry.1.push(cap_idx as u32);
                }
            }
        }
        if tile_bins.is_empty() {
            return None;
        }

        // 2. Prepare batched GPU tile initialization (ZERO per-tile queue.submit!)
        let mut touched_vec: Vec<TileCoord> = tile_bins.keys().copied().collect();
        touched_vec.sort_by_key(|c| (c.ty, c.tx));
        let init_plan = self.pools.prepare_init_tiles_batch(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            &touched_vec,
            config.mix_ground_color,
            scratch,
        );

        // 3. Build O(1) dense bounding-box tile lookup grid for ALL active stroke tiles
        let mut grid_min_tx = i32::MAX;
        let mut grid_min_ty = i32::MAX;
        let mut grid_max_tx = i32::MIN;
        let mut grid_max_ty = i32::MIN;
        for &coord in self.pools.coord_to_slot.keys() {
            grid_min_tx = grid_min_tx.min(coord.tx);
            grid_min_ty = grid_min_ty.min(coord.ty);
            grid_max_tx = grid_max_tx.max(coord.tx);
            grid_max_ty = grid_max_ty.max(coord.ty);
        }
        if grid_min_tx > grid_max_tx || grid_min_ty > grid_max_ty {
            self.pools.unpin_init_plan(tile_pool, init_plan);
            return None;
        }
        let grid_w = (grid_max_tx - grid_min_tx + 1).max(1);
        let grid_h = (grid_max_ty - grid_min_ty + 1).max(1);
        let grid_len = (grid_w as usize).saturating_mul(grid_h as usize);
        if grid_len > self.np_tile_grid_cap {
            let new_cap = grid_len.next_power_of_two().max(1024);
            self.np_tile_grid_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-np-tile-grid"),
                size: (new_cap * std::mem::size_of::<i32>()) as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.np_tile_grid_cap = new_cap;
            self.np_tile_grid_gen = self.np_tile_grid_gen.saturating_add(1);
        }
        self.np_tile_grid_staging.clear();
        self.np_tile_grid_staging.resize(grid_len, -1i32);
        for (&coord, &slot) in &self.pools.coord_to_slot {
            let gx = (coord.tx - grid_min_tx) as usize;
            let gy = (coord.ty - grid_min_ty) as usize;
            self.np_tile_grid_staging[gy * (grid_w as usize) + gx] = slot as i32;
        }
        queue.write_buffer(
            &self.np_tile_grid_buf,
            0,
            bytemuck::cast_slice(&self.np_tile_grid_staging),
        );
        let grid_info = [grid_min_tx, grid_min_ty, grid_w, grid_h];

        // 4. Grow & upload capsule buffers if needed
        if capsules.len() > self.caps_in_cap {
            self.caps_in_cap = capsules.len().next_power_of_two();
            self.caps_in_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-np-caps-in"),
                size: (self.caps_in_cap * std::mem::size_of::<GpuBristleCapsule>()) as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.caps_in_gen = self.caps_in_gen.saturating_add(1);
        }
        if capsules.len() > self.caps_out_cap {
            self.caps_out_cap = capsules.len().next_power_of_two();
            self.caps_out_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-np-caps-out"),
                size: (self.caps_out_cap * std::mem::size_of::<GpuResolvedCapsule>()) as u64,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_DST
                    | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            self.caps_out_gen = self.caps_out_gen.saturating_add(1);
        }
        queue.write_buffer(&self.caps_in_buf, 0, bytemuck::cast_slice(capsules));

        // Evaluate CSP paint sensors using cached pre-compiled LUTs + real velocity, RNG & taper!
        let (batch_vel_screen, batch_taper) = self.pending_bristle_context;
        self.pending_bristle_context = (0.0, CspTaperFactors::default());
        let avg_p = capsules.iter().map(|c| c.geom[2]).sum::<f32>() / capsules.len() as f32;
        let avg_tilt = capsules.iter().map(|c| c.motion[2]).sum::<f32>() / capsules.len() as f32;
        let avg_dist = capsules.last().map(|c| c.motion[1]).unwrap_or(0.0);
        let r_amt = self.sensor_rng.next_f32();
        let r_den = self.sensor_rng.next_f32();
        let r_str = self.sensor_rng.next_f32();
        let r_load = self.sensor_rng.next_f32();
        let r_pen = self.sensor_rng.next_f32();
        let eff_amount = (config
            .amount_of_paint_sensor
            .as_ref()
            .map(|s| {
                config.amount_of_paint
                    * evaluate_csp_sensor(
                        s,
                        self.cached_amount_luts.as_ref(),
                        avg_p,
                        avg_tilt,
                        batch_vel_screen,
                        avg_dist,
                        r_amt,
                    )
            })
            .unwrap_or(config.amount_of_paint)
            * batch_taper.amount_of_paint)
            .clamp(0.0, 1.0);
        let eff_density = (config
            .density_of_paint_sensor
            .as_ref()
            .map(|s| {
                config.density_of_paint
                    * evaluate_csp_sensor(
                        s,
                        self.cached_density_luts.as_ref(),
                        avg_p,
                        avg_tilt,
                        batch_vel_screen,
                        avg_dist,
                        r_den,
                    )
            })
            .unwrap_or(config.density_of_paint)
            * batch_taper.density_of_paint)
            .clamp(0.01, 1.0);
        let eff_stretch = config
            .color_stretch_sensor
            .as_ref()
            .map(|s| {
                config.color_stretch
                    * evaluate_csp_sensor(
                        s,
                        self.cached_stretch_luts.as_ref(),
                        avg_p,
                        avg_tilt,
                        batch_vel_screen,
                        avg_dist,
                        r_str,
                    )
            })
            .unwrap_or(config.color_stretch)
            .clamp(0.0, 1.0);

        let np = config.natural_paint.clone().unwrap_or(NaturalPaintSettings {
            enabled: true,
            ..Default::default()
        });
        let bs = config.bristle.unwrap_or_default();
        let imp = config.impasto.unwrap_or_default();
        let impasto_enabled = imp.enabled && imp.depth > 0.001;
        if impasto_enabled {
            self.pools.impasto_dirty = true;
        }

        let eff_paint_load_mod = (config
            .paint_load_sensor
            .as_ref()
            .map(|s| {
                evaluate_csp_sensor(
                    s,
                    self.cached_paint_load_luts.as_ref(),
                    avg_p,
                    avg_tilt,
                    batch_vel_screen,
                    avg_dist,
                    r_load,
                )
            })
            .unwrap_or(1.0)
            * batch_taper.load)
            .clamp(0.05, 2.0);
        let eff_dry_brush = config
            .grain_penetration_sensor
            .as_ref()
            .map(|s| {
                let pen = evaluate_csp_sensor(
                    s,
                    self.cached_grain_pen_luts.as_ref(),
                    avg_p,
                    avg_tilt,
                    batch_vel_screen,
                    avg_dist,
                    r_pen,
                );
                (np.dry_brush * (1.25 - 0.5 * pen)).clamp(0.0, 1.0)
            })
            .unwrap_or(np.dry_brush);
        let eff_pen_curve = if let Some(ref pts) = np.penetration_curve_points {
            if pts.len() >= 2 {
                let y_mid = evaluate_fast_spline(pts, 0.5).clamp(0.08, 0.92);
                (y_mid.ln() / 0.5_f32.ln()).clamp(0.25, 3.0)
            } else {
                np.penetration_curve.clamp(0.25, 3.0)
            }
        } else {
            np.penetration_curve.clamp(0.25, 3.0)
        };

        let init_paint_load = if np.enabled {
            np.paint_load.clamp(0.0, 1.0)
        } else {
            config.amount_of_paint.clamp(0.0, 1.0)
        };
        let pigment_str = config.effective_pigment_strength();
        let pickup_u = PickupUniforms {
            fg_pigment: [
                config.fg_color[0],
                config.fg_color[1],
                config.fg_color[2],
                pigment_str,
            ],
            paint0: [eff_amount, eff_density, eff_stretch, np.wetness.clamp(0.0, 1.0)],
            paint1: [
                (np.depletion_rate / eff_paint_load_mod.max(0.25)).clamp(0.0, 1.0),
                np.viscosity.clamp(0.0, 1.0),
                np.charge_per_pressure.clamp(0.0, 1.0),
                bs.clumping.clamp(0.0, 1.0),
            ],
            counts0: [
                config.mixing_mode.as_u32(),
                u32::from(np.spatial_mixing),
                u32::from(config.mix_ground_color),
                capsules.len() as u32,
            ],
            counts1: [
                TOTAL_BRISTLE_SLOTS as u32,
                bs.count.clamp(4, MAX_BRISTLES as u32),
                u32::from(config.use_blur),
                u32::from(config.perceptual_mixing),
            ],
            extra: [
                if config.use_blur {
                    config.blur_strength.clamp(0.0, 1.0)
                } else {
                    0.0
                },
                config.size,
                if np.auto_clean { 1.0 } else { 0.0 },
                init_paint_load,
            ],
            grid_info,
        };
        queue.write_buffer(&self.pickup_uniform_buf, 0, bytemuck::bytes_of(&pickup_u));

        // 5. Flatten per-tile binned capsule indices & pack Pass 2 dynamic uniforms
        let (surf_view, surf_id, has_surf) = match surface_tex {
            Some(s) => (&s.view, s.id, 1u32),
            None => (dummy_paper_view, 0u64, 0u32),
        };
        let (dual_surf_view, dual_surf_id, has_dual_surf) = match dual_surface_tex {
            Some(s) if config.dual_grain_depth > 0.005 => (&s.view, s.id, 1u32),
            _ => (dummy_paper_view, 0u64, 0u32),
        };
        let (tip_view, tip_id, has_tip) = match tip_arr {
            Some(t) => (&t.view, t.id, t.tip_mode()),
            None => (dummy_tip_view, 0u64, 0u32),
        };
        let grain_mode_u = config.grain_mapping_mode.as_u32();
        let alpha_lock = active_layer.meta.alpha_locked.unwrap_or(false);
        let active_sel = selection.filter(|s| s.is_active());
        let (sel_atlas_view, sel_gen) = match active_sel {
            Some(s) => (s.atlas_view(), s.atlas_gen()),
            None => (&self.dummy_sel_view, 0u64),
        };
        let sel_default_f = active_sel.map(|s| s.default_alpha_f32()).unwrap_or(1.0);
        let track_cov = self.pools.use_cmix_cov;
        let need_wet_resolve = self.pools.use_cmix_display && track_cov;

        self.np_binned_indices_staging.clear();
        let mut raster_jobs: Vec<(u32, [u32; 4])> = Vec::with_capacity(touched_vec.len());
        let mut raster_uniforms: Vec<RasterTileUniforms> = Vec::with_capacity(touched_vec.len());
        let mut total_binned_checks = 0usize;
        let mut total_subrect_pixels = 0u64;

        for &coord in &touched_vec {
            let Some(&slot) = self.pools.coord_to_slot.get(&coord) else {
                continue;
            };
            let Some((rect, indices)) = tile_bins.get(&coord) else {
                continue;
            };
            if indices.is_empty() || rect[0] >= rect[2] || rect[1] >= rect[3] {
                continue;
            }
            let bin_start = self.np_binned_indices_staging.len() as u32;
            let bin_count = indices.len() as u32;
            self.np_binned_indices_staging.extend_from_slice(indices);
            total_binned_checks += indices.len();
            total_subrect_pixels += (rect[2] - rect[0]) as u64 * (rect[3] - rect[1]) as u64;

            let sel_slot_f = match active_sel {
                Some(s) => s.tile_slot(&coord).map(|v| v as f32).unwrap_or(-1.0),
                None => -2.0,
            };
            let contrast_factor = if config.paper_texture_contrast.abs() > 1e-4 {
                (1.0 + config.paper_texture_contrast / 100.0).max(0.05).powi(2)
            } else {
                1.0
            };
            let brightness_norm = config.paper_texture_brightness / 100.0;
            let rand_rot = (self.stroke_rand_offset[0] * 17.31 + self.stroke_rand_offset[1] * 11.73)
                * std::f32::consts::TAU;
            raster_jobs.push((slot, *rect));
            raster_uniforms.push(RasterTileUniforms {
                tile_info: [
                    (coord.tx * TILE_SIZE as i32) as f32,
                    (coord.ty * TILE_SIZE as i32) as f32,
                    slot as f32,
                    0.0,
                ],
                surface0: [
                    eff_dry_brush,
                    np.granulation.clamp(0.0, 1.0),
                    eff_pen_curve,
                    config.effective_grain_strength(),
                ],
                surface1: [
                    config.paper_texture_scale.max(0.05),
                    config.paper_texture_rotate.to_radians(),
                    config.dual_grain_depth.clamp(0.0, 1.0),
                    config.size.max(1.0),
                ],
                impasto0: [
                    imp.depth.clamp(0.0, 2.5),
                    imp.bristle_relief.clamp(0.0, 1.5),
                    bs.edge_ridge.clamp(0.0, 1.5),
                    config.hardness.clamp(0.0, 1.0),
                ],
                flags0: [
                    grain_mode_u,
                    u32::from(impasto_enabled),
                    u32::from(alpha_lock),
                    config.mixing_mode.as_u32(),
                ],
                flags1: [
                    has_surf,
                    has_dual_surf,
                    has_tip,
                    u32::from(config.use_blur),
                ],
                extra: [
                    if config.use_blur {
                        config.blur_strength.clamp(0.0, 1.0)
                    } else {
                        0.0
                    },
                    pigment_str,
                    config.anti_alias as f32,
                    config.opacity.clamp(0.01, 1.0),
                ],
                sel_info: [sel_slot_f, sel_default_f, 0.0, 0.0],
                rect: *rect,
                bin_info: [bin_start, bin_count, u32::from(track_cov), 0],
                paper_fx: [
                    contrast_factor,
                    brightness_norm,
                    if config.paper_texture_invert { 1.0 } else { 0.0 },
                    rand_rot.cos(),
                ],
                paper_off: [
                    self.stroke_rand_offset[0] * 512.0,
                    self.stroke_rand_offset[1] * 512.0,
                    rand_rot.sin(),
                    0.0,
                ],
                blur_nb: pack_blur_neighbor_slots(coord, &self.pools.coord_to_slot),
            });
        }

        self.np_last_batch_binned_checks = total_binned_checks;
        self.np_last_batch_unbinned_checks = raster_jobs.len() * capsules.len();
        self.np_last_batch_subrect_pixels = total_subrect_pixels;

        if !self.np_binned_indices_staging.is_empty() {
            if self.np_binned_indices_staging.len() > self.binned_caps_cap {
                self.binned_caps_cap = self.np_binned_indices_staging.len().next_power_of_two().max(4096);
                let old = std::mem::replace(
                    &mut self.binned_caps_buf,
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("ink-np-binned-caps"),
                        size: (self.binned_caps_cap * std::mem::size_of::<u32>()) as u64,
                        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                );
                old.destroy();
                self.binned_caps_gen = self.binned_caps_gen.saturating_add(1);
            }
            queue.write_buffer(
                &self.binned_caps_buf,
                0,
                bytemuck::cast_slice(&self.np_binned_indices_staging),
            );
        }

        let stride = NP_UNIFORM_STRIDE as usize;
        // Pack up to 16 tiles per ComputePass (`RasterTileBatch`), expanding scratch atlases to
        // 1024×1024 lazily when >= 2 tiles are touched!
        let mut raster_batch_dispatches: Vec<(usize, usize, u32, u32, u32, u32)> = Vec::new();
        if !raster_uniforms.is_empty() {
            if raster_uniforms.len() >= 2 {
                self.pools.ensure_color_scratch_1024(device);
                self.pools.ensure_height_scratch_1024(device);
                if track_cov {
                    self.pools.ensure_cmix_cov_scratch_1024(device);
                }
            }
            let num_batches = raster_uniforms.len().div_ceil(NP_BATCH_TILES);
            if ensure_batch_uniform_buf(
                device,
                &mut self.raster_uniform_buf,
                &mut self.raster_uniform_cap,
                num_batches,
                RASTER_BATCH_BYTES,
                "ink-np-raster-uniforms-dyn",
            ) {
                self.raster_uniform_gen = self.raster_uniform_gen.saturating_add(1);
            }
            let batch_bytes = RASTER_BATCH_BYTES as usize;
            let elem_sz = std::mem::size_of::<RasterTileUniforms>();
            self.np_raster_staging.clear();
            self.np_raster_staging.resize(num_batches * batch_bytes, 0u8);
            raster_batch_dispatches.reserve(num_batches);
            for (b_idx, (u_chunk, j_chunk)) in raster_uniforms
                .chunks(NP_BATCH_TILES)
                .zip(raster_jobs.chunks(NP_BATCH_TILES))
                .enumerate()
            {
                let mut max_rw = 1u32;
                let mut max_rh = 1u32;
                for &(_, rect) in j_chunk {
                    max_rw = max_rw.max(rect[2].saturating_sub(rect[0]));
                    max_rh = max_rh.max(rect[3].saturating_sub(rect[1]));
                }
                let cell_wg_x = max_rw.div_ceil(16).max(1);
                let cell_wg_y = max_rh.div_ceil(16).max(1);
                let cols = j_chunk.len().min(4) as u32;
                let rows = j_chunk.len().div_ceil(4) as u32;
                let base = b_idx * batch_bytes;
                let meta: [u32; 4] = [cell_wg_x, cell_wg_y, cols, j_chunk.len() as u32];
                self.np_raster_staging[base..base + 16].copy_from_slice(bytemuck::bytes_of(&meta));
                for (k, u) in u_chunk.iter().enumerate() {
                    let off = base + NP_BATCH_HEADER_BYTES + k * elem_sz;
                    self.np_raster_staging[off..off + elem_sz]
                        .copy_from_slice(bytemuck::bytes_of(u));
                }
                let j_start = b_idx * NP_BATCH_TILES;
                raster_batch_dispatches.push((
                    j_start,
                    j_chunk.len(),
                    cell_wg_x * cols,
                    cell_wg_y * rows,
                    b_idx as u32,
                    cols,
                ));
            }
            queue.write_buffer(&self.raster_uniform_buf, 0, &self.np_raster_staging);
        }

        // 6. Acquire persistent GPU bristle buffer + cached BindGroups (ZERO per-frame BG churn!)
        let (bristle_buf, bristle_buf_id, _) = self.dirty_bank.acquire_bristle_buffer_with_id(
            device,
            queue,
            &self.active_preset_key,
            config.fg_color,
            np.paint_load,
            np.wetness,
            false, // never wipe mid-stroke!
        );

        let pick_key = (
            self.pools.atlas_gen,
            self.np_tile_grid_gen,
            self.caps_in_gen,
            self.caps_out_gen,
            bristle_buf_id,
        );
        if self
            .cached_np_pickup_bg
            .as_ref()
            .map(|(k, _)| *k != pick_key)
            .unwrap_or(true)
        {
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-np-pickup-bg"),
                layout: &self.pickup_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: self.pickup_uniform_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&self.pools.color_array_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(&self.pools.ground_array_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: self.np_tile_grid_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: self.caps_in_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 5,
                        resource: bristle_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 6,
                        resource: self.caps_out_buf.as_entire_binding(),
                    },
                ],
            });
            self.cached_np_pickup_bg = Some((pick_key, bg));
            self.np_bind_group_rebuilds += 1;
        }

        if !raster_jobs.is_empty() {
            let raster_key = (
                self.pools.atlas_gen,
                self.raster_uniform_gen,
                surf_id,
                dual_surf_id,
                tip_id,
                self.caps_out_gen,
                self.binned_caps_gen,
                sel_gen,
            );
            if self
                .cached_np_raster_bg
                .as_ref()
                .map(|(k, _)| *k != raster_key)
                .unwrap_or(true)
            {
                let cov_view = self.pools.cmix_cov_array_view();
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("ink-np-raster-bg"),
                    layout: &self.raster_bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &self.raster_uniform_buf,
                                offset: 0,
                                size: NonZeroU64::new(RASTER_BATCH_BYTES),
                            }),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::TextureView(
                                &self.pools.color_array_view,
                            ),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::TextureView(
                                &self.pools.height_array_view,
                            ),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: wgpu::BindingResource::TextureView(surf_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 4,
                            resource: wgpu::BindingResource::TextureView(dual_surf_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 5,
                            resource: wgpu::BindingResource::TextureView(tip_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 6,
                            resource: self.caps_out_buf.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 7,
                            resource: wgpu::BindingResource::TextureView(
                                &self.pools.color_scratch_view,
                            ),
                        },
                        wgpu::BindGroupEntry {
                            binding: 8,
                            resource: wgpu::BindingResource::TextureView(
                                &self.pools.height_scratch_r32f_view,
                            ),
                        },
                        wgpu::BindGroupEntry {
                            binding: 9,
                            resource: wgpu::BindingResource::TextureView(sel_atlas_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 10,
                            resource: self.binned_caps_buf.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 11,
                            resource: wgpu::BindingResource::TextureView(cov_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 12,
                            resource: wgpu::BindingResource::TextureView(
                                &self.pools.cmix_cov_scratch_view,
                            ),
                        },
                        wgpu::BindGroupEntry {
                            binding: 13,
                            resource: wgpu::BindingResource::Sampler(&self.cmix_paper_sampler),
                        },
                    ],
                });
                self.cached_np_raster_bg = Some((raster_key, bg));
                self.np_bind_group_rebuilds += 1;
            }
        }

        // Optional once-per-frame watercolor wet-edge resolve for NaturalPaint presets (e.g. granulating-watercolor)
        let mut resolve_slots: Vec<u32> = Vec::new();
        if need_wet_resolve {
            let mut post_set: HashSet<TileCoord> = HashSet::with_capacity(touched_vec.len() * 2);
            for &c in &touched_vec {
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        let nb = TileCoord::new(c.tx + dx, c.ty + dy);
                        if self.pools.coord_to_slot.contains_key(&nb) {
                            post_set.insert(nb);
                        }
                    }
                }
            }
            let mut post_coords: Vec<TileCoord> = post_set.into_iter().collect();
            post_coords.sort_by_key(|c| (c.ty, c.tx));
            let radius_px = (config.wet_edge_radius.round() as i32).clamp(1, 30);
            let mut resolve_uniforms: Vec<CmixResolveUniforms> =
                Vec::with_capacity(post_coords.len());
            for &coord in &post_coords {
                let Some(&center_slot) = self.pools.coord_to_slot.get(&coord) else {
                    continue;
                };
                let mut nb = [-1i32; 9];
                for oy in -1..=1 {
                    for ox in -1..=1 {
                        let nc = TileCoord::new(coord.tx + ox, coord.ty + oy);
                        nb[((oy + 1) * 3 + (ox + 1)) as usize] = self
                            .pools
                            .coord_to_slot
                            .get(&nc)
                            .map(|&s| s as i32)
                            .unwrap_or(-1);
                    }
                }
                resolve_slots.push(center_slot);
                resolve_uniforms.push(CmixResolveUniforms {
                    n0: [nb[0], nb[1], nb[2], nb[3]],
                    n1: [nb[4], nb[5], nb[6], nb[7]],
                    n2: [nb[8], radius_px, i32::from(alpha_lock), 1],
                    params: [
                        config.wet_edge.clamp(0.0, 1.0),
                        1.0, // NaturalPaint already modulates capsule deposit alpha by config.opacity
                        config.wet_edge_alpha_power.clamp(0.0, 4.0),
                        config.wet_edge_value_power.clamp(0.0, 4.0),
                    ],
                });
            }
            if !resolve_uniforms.is_empty() {
                if ensure_dyn_uniform_buf(
                    device,
                    &mut self.cmix_resolve_uniform_buf,
                    &mut self.cmix_resolve_uniform_cap,
                    resolve_uniforms.len(),
                    "ink-np-cmix-resolve-uniforms-dyn",
                ) {
                    self.cmix_resolve_uniform_gen = self.cmix_resolve_uniform_gen.saturating_add(1);
                }
                let rlen = resolve_uniforms.len() * stride;
                self.cmix_resolve_staging.clear();
                self.cmix_resolve_staging.resize(rlen, 0u8);
                for (i, u) in resolve_uniforms.iter().enumerate() {
                    let src = bytemuck::bytes_of(u);
                    self.cmix_resolve_staging[i * stride..i * stride + src.len()]
                        .copy_from_slice(src);
                }
                queue.write_buffer(&self.cmix_resolve_uniform_buf, 0, &self.cmix_resolve_staging);

                let rkey = (self.pools.atlas_gen, self.cmix_resolve_uniform_gen);
                let base_view = self
                    .pools
                    .cmix_base
                    .as_ref()
                    .map(|b| &b.array_view)
                    .unwrap_or(&self.pools.dummy_rgba16f_array_view);
                let cov_view = self.pools.cmix_cov_array_view();
                if self
                    .cached_cmix_wet_h_bg
                    .as_ref()
                    .map(|(k, _)| *k != rkey)
                    .unwrap_or(true)
                {
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("ink-np-cmix-wet-h-bg"),
                        layout: &self.cmix_resolve_bgl,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &self.cmix_resolve_uniform_buf,
                                    offset: 0,
                                    size: NonZeroU64::new(
                                        std::mem::size_of::<CmixResolveUniforms>() as u64,
                                    ),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.pools.color_array_view,
                                ),
                            },
                            wgpu::BindGroupEntry {
                                binding: 2,
                                resource: wgpu::BindingResource::TextureView(base_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 3,
                                resource: wgpu::BindingResource::TextureView(cov_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 4,
                                resource: wgpu::BindingResource::TextureView(&self.dummy_2d_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 5,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.cmix_wet_padded_view,
                                ),
                            },
                        ],
                    });
                    self.cached_cmix_wet_h_bg = Some((rkey, bg));
                }
                if self
                    .cached_cmix_resolve_bg
                    .as_ref()
                    .map(|(k, _)| *k != rkey)
                    .unwrap_or(true)
                {
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("ink-np-cmix-resolve-bg"),
                        layout: &self.cmix_resolve_bgl,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &self.cmix_resolve_uniform_buf,
                                    offset: 0,
                                    size: NonZeroU64::new(
                                        std::mem::size_of::<CmixResolveUniforms>() as u64,
                                    ),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.pools.color_array_view,
                                ),
                            },
                            wgpu::BindGroupEntry {
                                binding: 2,
                                resource: wgpu::BindingResource::TextureView(base_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 3,
                                resource: wgpu::BindingResource::TextureView(cov_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 4,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.cmix_wet_padded_view,
                                ),
                            },
                            wgpu::BindGroupEntry {
                                binding: 5,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.pools.color_scratch_view,
                                ),
                            },
                        ],
                    });
                    self.cached_cmix_resolve_bg = Some((rkey, bg));
                }
            }
        }

        // 7. Encode Tile Inits + Pass 1 (Pickup) + ALL tiles' binned sub-rect Pass 2 (Raster + Impasto)
        //    + optional wet-edge resolve into ONE CommandEncoder + ONE queue.submit!
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-np-pickup-and-raster-batch-enc"),
        });

        self.pools
            .encode_init_tiles_plan(device, tile_pool, &mut encoder, &init_plan);

        let bristle_pipes_cell = self.ensure_bristle_pipelines(device);
        let bristle_pipes = bristle_pipes_cell.get().expect("bristle pipelines initialized");
        let pickup_bg = &self
            .cached_np_pickup_bg
            .as_ref()
            .expect("pickup_bg cached")
            .1;
        {
            let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("ink-np-pickup-pass"),
                timestamp_writes: None,
            });
            cpass.set_pipeline(&bristle_pipes.pickup_pipe);
            cpass.set_bind_group(0, pickup_bg, &[]);
            cpass.dispatch_workgroups(1, 1, 1); // 128 threads = all 64 bristles + 5 underbed slots in parallel!
        }
        self.total_compute_dispatches += 1;

        let mut passes_in_enc = 1usize;
        if !raster_batch_dispatches.is_empty() {
            if let Some((_, ref rbg)) = self.cached_np_raster_bg {
                for &(j_start, j_count, wg_x, wg_y, b_idx, _cols) in &raster_batch_dispatches {
                    if passes_in_enc >= MAX_NP_PASSES_PER_ENCODER {
                        queue.submit(Some(encoder.finish()));
                        encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                            label: Some("ink-np-raster-chunk-enc"),
                        });
                        passes_in_enc = 0;
                    }
                    let dyn_off = b_idx * (RASTER_BATCH_BYTES as u32);
                    {
                        let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("ink-np-tile-raster-batch-pass"),
                            timestamp_writes: None,
                        });
                        cpass.set_pipeline(&bristle_pipes.raster_pipe);
                        cpass.set_bind_group(0, rbg, &[dyn_off]);
                        cpass.dispatch_workgroups(wg_x, wg_y, 1);
                    }
                    passes_in_enc += 1;
                    self.total_compute_dispatches += 1;
                    for (k, &(slot, rect)) in raster_jobs[j_start..j_start + j_count].iter().enumerate() {
                        let rw = rect[2] - rect[0];
                        let rh = rect[3] - rect[1];
                        self.pools.flush_scratch_cell_subrect_to_slot(
                            device,
                            &mut encoder,
                            k as u32,
                            slot,
                            rect[0],
                            rect[1],
                            rw,
                            rh,
                            impasto_enabled,
                        );
                        if impasto_enabled {
                            passes_in_enc += 1;
                        }
                        if track_cov {
                            self.pools.flush_cov_scratch_cell_subrect_to_slot(
                                &mut encoder,
                                k as u32,
                                slot,
                                rect[0],
                                rect[1],
                                rw,
                                rh,
                            );
                        }
                    }
                }
            }
        }

        if need_wet_resolve && !resolve_slots.is_empty() {
            let resolve_pipes_cell = self.ensure_cmix_resolve_pipelines(device);
            let resolve_pipes = resolve_pipes_cell.get().expect("cmix resolve pipelines initialized");
            let wet_radius_u = (config.wet_edge_radius.round() as u32).clamp(1, 30);
            let wet_horiz_wg_y = (256u32 + 2u32 * wet_radius_u).div_ceil(4);
            if let (Some((_, ref wh_bg)), Some((_, ref res_bg))) =
                (self.cached_cmix_wet_h_bg.as_ref(), self.cached_cmix_resolve_bg.as_ref())
            {
                for (i, &slot) in resolve_slots.iter().enumerate() {
                    if passes_in_enc >= MAX_NP_PASSES_PER_ENCODER {
                        queue.submit(Some(encoder.finish()));
                        encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                            label: Some("ink-np-wet-resolve-chunk-enc"),
                        });
                        passes_in_enc = 0;
                    }
                    let dyn_off = (i as u32) * (NP_UNIFORM_STRIDE as u32);
                    {
                        let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("ink-np-wet-horiz"),
                            timestamp_writes: None,
                        });
                        cpass.set_pipeline(&resolve_pipes.cmix_wet_horiz_pipe);
                        cpass.set_bind_group(0, wh_bg, &[dyn_off]);
                        cpass.dispatch_workgroups(4, wet_horiz_wg_y, 1);
                    }
                    {
                        let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("ink-np-wet-resolve"),
                            timestamp_writes: None,
                        });
                        cpass.set_pipeline(&resolve_pipes.cmix_resolve_pipe);
                        cpass.set_bind_group(0, res_bg, &[dyn_off]);
                        cpass.dispatch_workgroups(16, 16, 1);
                    }
                    self.pools
                        .flush_color_scratch_to_display_slot(&mut encoder, slot);
                    passes_in_enc += 2;
                    self.total_compute_dispatches += 1;
                }
            }
        }

        queue.submit(Some(encoder.finish()));
        self.pools.unpin_init_plan(tile_pool, init_plan);

        Some((min_x, min_y, max_x, max_y))
    }

    /// Dispatches zero-readback GPU 16×16 `SpatialTipMixer` pickup + tight sub-rect `@workgroup_size(8,8,1)`
    /// stamp deposition + optional single-pass opacity/wet-edge post-resolve for non-bristle CSP
    /// `colorMixing` / watercolor / oil-blender / blur brushes in **ONE `CommandEncoder` + ONE `queue.submit`**!
    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_color_mixing_dabs(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        config: &NativeBrushConfig,
        dabs: &[GpuBrushDab],
        tip_arr: Option<&GpuTipArray>,
        paper_tex: Option<&GpuPaperTexture>,
        dummy_tip_view: &wgpu::TextureView,
        dummy_paper_view: &wgpu::TextureView,
        scratch: Option<&dyn ScratchBackend>,
        selection: Option<&crate::selection::GpuSelectionOverlay>,
        dual_secondary: Option<(
            [&wgpu::TextureView; crate::brush::stroke_pages::STROKE_POOL_PAGES],
            u64,
            &HashMap<TileCoord, u32>,
            (DualBrushCompositeMode, bool),
        )>,
    ) -> Option<(f32, f32, f32, f32)> {
        if !self.active || dabs.is_empty() {
            return None;
        }
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;

        // 0. Adaptive micro-step coalescing scaled by BOTH dab count AND total tile-stamps so
        //    huge 400-2000px ColorMixing brushes never explode into 2,500 serialized tile-copies
        //    while small/medium brushes (<= 256px, <= 32 dabs/frame) remain 100% untouched.
        //    `step_norm` in `cs_color_mix_pickup`/`cs_color_mix_stamp` is calibrated at 0.25×diam
        //    specifically so coalesced steps preserve identical lush coverage and color carry!
        let pending_tel = std::mem::take(&mut self.pending_cmix_telemetry);
        let has_matching_tel = pending_tel.len() == dabs.len();
        let mut active_dabs: Vec<(GpuBrushDab, f32, DabPaintTelemetry)> =
            Vec::with_capacity(dabs.len().min(128));
        let mut est_tile_stamps: usize = 0;
        let mut max_dab_diam: f32 = 0.0;
        for d in dabs {
            let diam = (d.pos_size[2].max(d.pos_size[3]) * 2.0).max(1.0);
            max_dab_diam = max_dab_diam.max(diam);
            let span = ((diam / TILE_SIZE as f32).ceil() as usize) + 1;
            est_tile_stamps = est_tile_stamps.saturating_add(span * span);
        }
        let coalesce = dabs.len() > 32 || (max_dab_diam > 280.0 && est_tile_stamps > 64);
        // CSP dabs land in full instead of being scaled by their step, so skipping some would tear the
        // stroke into separate stamps.
        let min_step_radii = if config.csp_rules { 0.03 } else { 0.08 };
        let extra_scale = if dabs.len() > 32 && !config.csp_rules {
            (dabs.len() as f32 / 48.0).clamp(1.0, 2.25)
        } else {
            1.0
        };
        let huge_min_step_frac = if max_dab_diam > 280.0 && est_tile_stamps > 64 {
            // Smoothly ramp coalescing step from 0.12×diam (at 400px) up to 0.26×diam (at >= 1000px)
            // — still ~4× overlap, calibrated right at `cs_color_mix_pickup`'s 0.25 reference spacing!
            let size_t = ((max_dab_diam - 280.0) / 720.0).clamp(0.0, 1.0);
            let burst_t = ((est_tile_stamps as f32 - 64.0) / 256.0).clamp(0.0, 1.0);
            0.12 + 0.14 * size_t.max(burst_t * 0.7)
        } else {
            0.0
        };
        let mut prev_pos = self.last_cmix_dab_pos;
        let mut accum_step_dist = 0.0_f32;
        let last_idx = dabs.len() - 1;
        for (i, &orig_dab) in dabs.iter().enumerate() {
            let cx = orig_dab.pos_size[0];
            let cy = orig_dab.pos_size[1];
            let radius = orig_dab.pos_size[2].max(orig_dab.pos_size[3]).max(0.5);
            let diam = (radius * 2.0).max(2.0);
            let tel = if has_matching_tel {
                pending_tel[i]
            } else {
                DabPaintTelemetry::default()
            };

            let seg_dist = if has_matching_tel {
                if tel.spine_step_dist > 1e-4 {
                    tel.spine_step_dist
                } else if prev_pos.is_none() {
                    diam * 0.25
                } else {
                    0.0
                }
            } else {
                match prev_pos {
                    Some([px, py]) => (cx - px).hypot(cy - py),
                    None => diam * 0.25,
                }
            };
            accum_step_dist += seg_dist;
            prev_pos = Some([cx, cy]);

            if coalesce && i > 0 && i < last_idx {
                let min_step = (radius * min_step_radii * extra_scale)
                    .max(diam * huge_min_step_frac)
                    .max(if config.csp_rules { 0.5 } else { 1.0 });
                if accum_step_dist < min_step {
                    continue;
                }
            }

            let step_dist = accum_step_dist;
            accum_step_dist = 0.0;
            active_dabs.push((orig_dab, step_dist, tel));
        }
        self.last_cmix_dab_pos = prev_pos;
        if active_dabs.is_empty() {
            return None;
        }

        // 1. Collect all touched tiles & exact per-(dab, tile) clipped pixel sub-rects `[x0, y0, x1, y1]`
        let mut all_touched: HashSet<TileCoord> = HashSet::new();
        let mut dab_tile_rects: Vec<Vec<(TileCoord, [u32; 4])>> =
            Vec::with_capacity(active_dabs.len());
        let max_tx = (doc.dimensions.width.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
        let max_ty = (doc.dimensions.height.max(1).saturating_sub(1) / TILE_SIZE as u32) as i32;
        for &(dab, _, _) in &active_dabs {
            let (dx0, dy0, dx1, dy1) = dab.doc_bounds();
            if !dx0.is_finite() || !dy0.is_finite() || !dx1.is_finite() || !dy1.is_finite() {
                dab_tile_rects.push(Vec::new());
                continue;
            }
            let tx0 = (dx0.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
            let ty0 = (dy0.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
            let tx1 = (dx1.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_tx);
            let ty1 = (dy1.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_ty);
            if tx0 > tx1 || ty0 > ty1 {
                dab_tile_rects.push(Vec::new());
                continue;
            }
            min_x = min_x.min(dx0);
            min_y = min_y.min(dy0);
            max_x = max_x.max(dx1);
            max_y = max_y.max(dy1);
            let mut rects = Vec::with_capacity(((tx1 - tx0 + 1) * (ty1 - ty0 + 1)).max(1) as usize);
            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    let tile_ox = tx * TILE_SIZE as i32;
                    let tile_oy = ty * TILE_SIZE as i32;
                    let x0 = ((dx0.floor() as i32) - tile_ox).clamp(0, TILE_SIZE as i32) as u32;
                    let y0 = ((dy0.floor() as i32) - tile_oy).clamp(0, TILE_SIZE as i32) as u32;
                    let x1 = ((dx1.ceil() as i32) - tile_ox).clamp(0, TILE_SIZE as i32) as u32;
                    let y1 = ((dy1.ceil() as i32) - tile_oy).clamp(0, TILE_SIZE as i32) as u32;
                    if x0 >= x1 || y0 >= y1 {
                        continue;
                    }
                    let c = TileCoord::new(tx, ty);
                    all_touched.insert(c);
                    rects.push((c, [x0, y0, x1, y1]));
                }
            }
            dab_tile_rects.push(rects);
        }
        if all_touched.is_empty() {
            return None;
        }

        // 2. Prepare batched GPU tile initialization for all touched tiles ONCE
        let mut touched_vec: Vec<TileCoord> = all_touched.into_iter().collect();
        touched_vec.sort_by_key(|c| (c.ty, c.tx));
        let init_plan = self.pools.prepare_init_tiles_batch(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            &touched_vec,
            config.mix_ground_color,
            scratch,
        );

        // 3. Build O(1) dense bounding-box tile lookup grid for ALL active stroke tiles
        //    (1 indexed array load in WGSL, zero linear scan!)
        let mut grid_min_tx = i32::MAX;
        let mut grid_min_ty = i32::MAX;
        let mut grid_max_tx = i32::MIN;
        let mut grid_max_ty = i32::MIN;
        for &coord in self.pools.coord_to_slot.keys() {
            grid_min_tx = grid_min_tx.min(coord.tx);
            grid_min_ty = grid_min_ty.min(coord.ty);
            grid_max_tx = grid_max_tx.max(coord.tx);
            grid_max_ty = grid_max_ty.max(coord.ty);
        }
        if grid_min_tx > grid_max_tx || grid_min_ty > grid_max_ty {
            self.pools.unpin_init_plan(tile_pool, init_plan);
            return None;
        }
        let grid_w = (grid_max_tx - grid_min_tx + 1).max(1);
        let grid_h = (grid_max_ty - grid_min_ty + 1).max(1);
        let grid_len = (grid_w as usize).saturating_mul(grid_h as usize);
        if grid_len > self.cmix_tile_grid_cap {
            let new_cap = grid_len.next_power_of_two().max(1024);
            self.cmix_tile_grid_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-np-cmix-tile-grid"),
                size: (new_cap * std::mem::size_of::<i32>()) as u64,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.cmix_tile_grid_cap = new_cap;
            self.cmix_tile_grid_gen = self.cmix_tile_grid_gen.saturating_add(1);
        }
        self.cmix_tile_grid_staging.clear();
        self.cmix_tile_grid_staging.resize(grid_len, -1i32);
        for (&coord, &slot) in &self.pools.coord_to_slot {
            let gx = (coord.tx - grid_min_tx) as usize;
            let gy = (coord.ty - grid_min_ty) as usize;
            self.cmix_tile_grid_staging[gy * (grid_w as usize) + gx] = slot as i32;
        }
        queue.write_buffer(
            &self.cmix_tile_grid_buf,
            0,
            bytemuck::cast_slice(&self.cmix_tile_grid_staging),
        );
        let grid_info = [grid_min_tx, grid_min_ty, grid_w, grid_h];

        let (tip_view, tip_id, has_tip, tip_layers) = match tip_arr {
            Some(t) => (
                &t.view,
                t.id,
                t.tip_mode(),
                t.layer_count.max(1),
            ),
            None => (dummy_tip_view, 0u64, 0u32, 1u32),
        };
        let (paper_view, paper_id, paper_size, has_paper) = match paper_tex {
            Some(p) if config.effective_grain_strength() > 0.005 => (
                &p.view,
                p.id,
                [p.width.max(1) as f32, p.height.max(1) as f32],
                1u32,
            ),
            _ => (dummy_paper_view, 0u64, [512.0, 512.0], 0u32),
        };
        let alpha_lock = active_layer.meta.alpha_locked.unwrap_or(false);
        let active_sel = selection.filter(|s| s.is_active());
        let (sel_atlas_view, sel_gen) = match active_sel {
            Some(s) => (s.atlas_view(), s.atlas_gen()),
            None => (&self.dummy_sel_view, 0u64),
        };
        let sel_default_f = active_sel.map(|s| s.default_alpha_f32()).unwrap_or(1.0);
        let (dual_view_opt, dual_gen, dual_map, dual_enabled, dual_mode_i) = match dual_secondary {
            // 2 = the second brush blends its color, 1 = only its opacity
            Some((v, g, map, (mode, blend_color))) => (
                Some(v),
                g,
                Some(map),
                1 + i32::from(blend_color),
                mode.as_u32() as i32,
            ),
            None => (None, 0u64, None, 0i32, 0i32),
        };
        let pigment_str = config.effective_pigment_strength();
        let wetness = config
            .natural_paint
            .as_ref()
            .map(|n| n.wetness)
            .unwrap_or((1.0 - config.amount_of_paint * 0.5).clamp(0.2, 0.95));
        let track_cov = self.pools.use_cmix_cov;
        let need_post = self.pools.use_cmix_display;
        let paper_offset_norm = [
            config.paper_texture_offset_x / paper_size[0].max(1.0),
            config.paper_texture_offset_y / paper_size[1].max(1.0),
        ];

        // Reuse pre-compiled sensor LUTs cached in `begin_stroke` (ZERO per-frame LUT rebuilds!)
        let amount_luts = self.cached_amount_luts.as_ref();
        let density_luts = self.cached_density_luts.as_ref();
        let stretch_luts = self.cached_stretch_luts.as_ref();

        // 4. Pack ALL dabs' pickup uniforms & tight sub-rect per-tile stamp uniforms
        let mut pickup_uniforms: Vec<ColorMixPickupUniforms> =
            Vec::with_capacity(active_dabs.len());
        let mut stamp_uniforms: Vec<ColorMixTileUniforms> =
            Vec::with_capacity(active_dabs.len() * 2);
        let mut stamp_jobs: Vec<(u32, [u32; 4])> = Vec::with_capacity(active_dabs.len() * 2);
        let mut dab_stamp_ranges: Vec<(usize, usize)> = Vec::with_capacity(active_dabs.len());
        let mut batch_subrect_pixels: u64 = 0;
        let mut batch_full_tile_pixels: u64 = 0;

        for (&(dab, step_dist, tel), rects) in active_dabs.iter().zip(dab_tile_rects.iter()) {
            if rects.is_empty() {
                continue;
            }
            let pressure = dab.extra[2].clamp(0.002, 1.0);
            let angle_rad = dab.rot_tip[1].atan2(dab.rot_tip[0]);
            let diam = (dab.pos_size[2].max(dab.pos_size[3]) * 2.0).max(2.0);
            let step_ratio = (step_dist / diam).clamp(0.02, 1.0);
            let step_norm = (step_ratio / 0.25).clamp(0.08, 2.5);
            let r_amt = self.sensor_rng.next_f32();
            let r_den = self.sensor_rng.next_f32();
            let r_str = self.sensor_rng.next_f32();

            let eff_amount = (config
                .amount_of_paint_sensor
                .as_ref()
                .map(|s| {
                    config.amount_of_paint
                        * evaluate_csp_sensor(
                            s,
                            amount_luts,
                            pressure,
                            tel.tilt_mag,
                            tel.velocity_screen,
                            tel.arc_distance,
                            r_amt,
                        )
                })
                .unwrap_or(config.amount_of_paint)
                * tel.taper_amount)
                .clamp(0.0, 1.0);
            let eff_density = (config
                .density_of_paint_sensor
                .as_ref()
                .map(|s| {
                    config.density_of_paint
                        * evaluate_csp_sensor(
                            s,
                            density_luts,
                            pressure,
                            tel.tilt_mag,
                            tel.velocity_screen,
                            tel.arc_distance,
                            r_den,
                        )
                })
                .unwrap_or(config.density_of_paint)
                * tel.taper_density)
                .clamp(0.01, 1.0);
            let eff_stretch = config
                .color_stretch_sensor
                .as_ref()
                .map(|s| {
                    config.color_stretch
                        * evaluate_csp_sensor(
                            s,
                            stretch_luts,
                            pressure,
                            tel.tilt_mag,
                            tel.velocity_screen,
                            tel.arc_distance,
                            r_str,
                        )
                })
                .unwrap_or(config.color_stretch)
                .clamp(0.0, 1.0);

            let dab_grain = if dab.bg_grain[3] > 0.001 {
                dab.bg_grain[3]
            } else {
                config.effective_grain_strength()
            };
            let flip_x = dab.flip_x_sign();
            let flip_y = if dab.extra[1].abs() > 0.5 {
                dab.extra[1]
            } else {
                1.0
            };

            let is_dry_media_blend =
                has_paper != 0 && dab_grain > 0.25 && eff_amount < 0.15 && !config.use_blur;
            let dry_media_str = if is_dry_media_blend {
                dab_grain.clamp(0.0, 1.0)
            } else {
                0.0
            };

            let stamp_start = stamp_uniforms.len();
            for &(coord, rect) in rects {
                let Some(&slot) = self.pools.coord_to_slot.get(&coord) else {
                    continue;
                };
                let sel_slot_f = match active_sel {
                    Some(s) => s.tile_slot(&coord).map(|v| v as f32).unwrap_or(-1.0),
                    None => -2.0,
                };
                let dual_slot_i = dual_map
                    .and_then(|m| m.get(&coord).copied())
                    .map(|s| s as i32)
                    .unwrap_or(-1);
                let rw = rect[2] - rect[0];
                let rh = rect[3] - rect[1];
                batch_subrect_pixels += (rw as u64) * (rh as u64);
                batch_full_tile_pixels += (TILE_SIZE as u64) * (TILE_SIZE as u64);

                stamp_jobs.push((slot, rect));
                stamp_uniforms.push(ColorMixTileUniforms {
                    tile_info: [
                        (coord.tx * TILE_SIZE as i32) as f32,
                        (coord.ty * TILE_SIZE as i32) as f32,
                        slot as f32,
                        if alpha_lock { 1.0 } else { 0.0 },
                    ],
                    stamp_pos: [
                        dab.pos_size[0],
                        dab.pos_size[1],
                        dab.pos_size[2].max(0.15),
                        dab.pos_size[3].max(0.15),
                    ],
                    geom: [
                        angle_rad,
                        dab.rot_tip[3].clamp(0.0, 1.0),
                        dab.color_rgba[3].clamp(0.002, 1.0),
                        eff_density,
                    ],
                    fx0: [
                        pigment_str,
                        if config.use_blur {
                            config.blur_strength.clamp(0.0, 1.0)
                        } else {
                            0.0
                        },
                        dab_grain,
                        config.paper_texture_scale.clamp(0.05, 10.0),
                    ],
                    fx1: [
                        config.paper_texture_rotate.to_radians(),
                        dab.rot_tip[2],
                        pressure,
                        dab.extra[3],
                    ],
                    paper0: [
                        paper_size[0],
                        paper_size[1],
                        paper_offset_norm[0],
                        paper_offset_norm[1],
                    ],
                    paper1: [
                        self.stroke_rand_offset[0],
                        self.stroke_rand_offset[1],
                        config.paper_texture_brightness,
                        config.paper_texture_contrast,
                    ],
                    bg_amount: [
                        dab.bg_grain[0],
                        dab.bg_grain[1],
                        dab.bg_grain[2],
                        eff_amount,
                    ],
                    flip_sel: [flip_x, flip_y, sel_slot_f, sel_default_f],
                    rect,
                    flags0: [
                        has_tip,
                        has_paper,
                        u32::from(config.use_blur),
                        config.raster_anti_alias() as u32,
                    ],
                    flags1: [
                        config.paper_texture_mode.as_u32(),
                        config.grain_mapping_mode.as_u32(),
                        u32::from(config.paper_texture_invert),
                        u32::from(config.emphasize_density),
                    ],
                    flags2: [
                        u32::from(config.is_color_tip),
                        u32::from(config.is_dual_tone_tip),
                        tip_layers,
                        u32::from(track_cov),
                    ],
                    dual_info: [
                        dual_enabled,
                        dual_slot_i,
                        dual_mode_i,
                        config.mixing_mode.as_u32() as i32,
                    ],
                    step_info: [
                        step_norm,
                        dry_media_str,
                        if config.csp_rules { 1.0 } else { 0.0 },
                        0.0,
                    ],
                    blur_nb: pack_blur_neighbor_slots(coord, &self.pools.coord_to_slot),
                });
            }
            let stamp_count = stamp_uniforms.len() - stamp_start;
            if stamp_count == 0 {
                continue;
            }
            pickup_uniforms.push(ColorMixPickupUniforms {
                stamp_pos: [
                    dab.pos_size[0],
                    dab.pos_size[1],
                    dab.pos_size[2].max(0.15),
                    dab.pos_size[3].max(0.15),
                ],
                params0: [angle_rad, eff_amount, eff_density, eff_stretch],
                fg_pigment: [
                    dab.color_rgba[0],
                    dab.color_rgba[1],
                    dab.color_rgba[2],
                    pigment_str,
                ],
                params1: [
                    wetness,
                    if config.use_blur {
                        config.blur_strength.clamp(0.0, 1.0)
                    } else {
                        0.0
                    },
                    pressure,
                    step_norm,
                ],
                flags0: [
                    config.mixing_mode.as_u32(),
                    u32::from(config.mix_ground_color),
                    u32::from(is_dry_media_blend),
                    u32::from(config.use_blur),
                ],
                flags1: [
                    u32::from(config.perceptual_mixing),
                    has_tip,
                    dab.rot_tip[2].max(0.0) as u32,
                    0,
                ],
                grid_info,
                paper0: [
                    paper_size[0],
                    paper_size[1],
                    paper_offset_norm[0],
                    paper_offset_norm[1],
                ],
                paper1: [
                    self.stroke_rand_offset[0],
                    self.stroke_rand_offset[1],
                    config.paper_texture_brightness,
                    config.paper_texture_contrast,
                ],
                paper_fx: [
                    dry_media_str,
                    config.paper_texture_scale.clamp(0.05, 10.0),
                    config.paper_texture_rotate.to_radians(),
                    dab.extra[3],
                ],
                paper_flags: [
                    has_paper,
                    config.grain_mapping_mode.as_u32(),
                    u32::from(config.paper_texture_invert),
                    u32::from(config.emphasize_density),
                ],
            });
            dab_stamp_ranges.push((stamp_start, stamp_count));
        }

        if pickup_uniforms.is_empty() {
            self.pools.unpin_init_plan(tile_pool, init_plan);
            return None;
        }

        self.cmix_last_batch_subrect_pixels = batch_subrect_pixels;
        self.cmix_last_batch_full_tile_pixels = batch_full_tile_pixels;
        self.cmix_total_subrect_pixels += batch_subrect_pixels;
        self.cmix_total_full_tile_pixels += batch_full_tile_pixels;
        self.cmix_last_batch_dispatched_dabs = pickup_uniforms.len();

        if ensure_dyn_uniform_buf(
            device,
            &mut self.cmix_pickup_uniform_buf,
            &mut self.cmix_pickup_uniform_cap,
            pickup_uniforms.len(),
            "ink-np-cmix-pickup-uniforms-dyn",
        ) {
            self.cmix_pickup_uniform_gen = self.cmix_pickup_uniform_gen.saturating_add(1);
        }

        // Batch each dab's touched tiles in 4×4 (up to 16-tile) ComputePasses so huge 1000-2000px
        // ColorMixing dabs run in 1-2 ComputePasses instead of 25-49 serialized passes!
        let max_dab_tiles = dab_stamp_ranges.iter().map(|&(_, c)| c).max().unwrap_or(0);
        if max_dab_tiles >= 2 {
            self.pools.ensure_color_scratch_1024(device);
            if track_cov {
                self.pools.ensure_cmix_cov_scratch_1024(device);
            }
        }
        let total_stamp_batches: usize = dab_stamp_ranges
            .iter()
            .map(|&(_, c)| c.div_ceil(NP_BATCH_TILES))
            .sum();
        if ensure_batch_uniform_buf(
            device,
            &mut self.cmix_stamp_uniform_buf,
            &mut self.cmix_stamp_uniform_cap,
            total_stamp_batches.max(1),
            CMIX_STAMP_BATCH_BYTES,
            "ink-np-cmix-stamp-uniforms-dyn",
        ) {
            self.cmix_stamp_uniform_gen = self.cmix_stamp_uniform_gen.saturating_add(1);
        }

        // Pack into persistent scratch Vec<u8> buffers (ZERO per-frame heap allocations!)
        let stride = NP_UNIFORM_STRIDE as usize;
        let pick_len = pickup_uniforms.len() * stride;
        self.cmix_pick_staging.clear();
        self.cmix_pick_staging.resize(pick_len, 0u8);
        for (i, u) in pickup_uniforms.iter().enumerate() {
            let src = bytemuck::bytes_of(u);
            self.cmix_pick_staging[i * stride..i * stride + src.len()].copy_from_slice(src);
        }
        queue.write_buffer(&self.cmix_pickup_uniform_buf, 0, &self.cmix_pick_staging);

        let stamp_batch_bytes = CMIX_STAMP_BATCH_BYTES as usize;
        let stamp_elem_sz = std::mem::size_of::<ColorMixTileUniforms>();
        self.cmix_stamp_staging.clear();
        self.cmix_stamp_staging
            .resize(total_stamp_batches.max(1) * stamp_batch_bytes, 0u8);
        // `(s_start, s_count, wg_x, wg_y, batch_idx)` per 16-tile chunk, grouped per dab!
        let mut dab_batch_ranges: Vec<(usize, usize)> = Vec::with_capacity(dab_stamp_ranges.len());
        let mut stamp_batch_dispatches: Vec<(usize, usize, u32, u32, u32)> =
            Vec::with_capacity(total_stamp_batches);
        for &(stamp_start, stamp_count) in &dab_stamp_ranges {
            let b_start = stamp_batch_dispatches.len();
            let mut cur = stamp_start;
            let end = stamp_start + stamp_count;
            while cur < end {
                let take = (end - cur).min(NP_BATCH_TILES);
                let mut max_rw = 1u32;
                let mut max_rh = 1u32;
                for &(_, rect) in &stamp_jobs[cur..cur + take] {
                    max_rw = max_rw.max(rect[2].saturating_sub(rect[0]));
                    max_rh = max_rh.max(rect[3].saturating_sub(rect[1]));
                }
                let cell_wg_x = max_rw.div_ceil(16).max(1);
                let cell_wg_y = max_rh.div_ceil(16).max(1);
                let cols = take.min(4) as u32;
                let rows = take.div_ceil(4) as u32;
                let b_idx = stamp_batch_dispatches.len();
                let base = b_idx * stamp_batch_bytes;
                let meta: [u32; 4] = [cell_wg_x, cell_wg_y, cols, take as u32];
                self.cmix_stamp_staging[base..base + 16].copy_from_slice(bytemuck::bytes_of(&meta));
                for (k, u) in stamp_uniforms[cur..cur + take].iter().enumerate() {
                    let off = base + NP_BATCH_HEADER_BYTES + k * stamp_elem_sz;
                    self.cmix_stamp_staging[off..off + stamp_elem_sz]
                        .copy_from_slice(bytemuck::bytes_of(u));
                }
                stamp_batch_dispatches.push((
                    cur,
                    take,
                    cell_wg_x * cols,
                    cell_wg_y * rows,
                    b_idx as u32,
                ));
                cur += take;
            }
            dab_batch_ranges.push((b_start, stamp_batch_dispatches.len() - b_start));
        }
        queue.write_buffer(&self.cmix_stamp_uniform_buf, 0, &self.cmix_stamp_staging);

        let (tip_buf, tip_buf_id, _) = self.dirty_bank.acquire_tip_mixer_buffer_with_id(
            device,
            queue,
            &self.active_preset_key,
            config.fg_color,
            config.amount_of_paint,
            wetness,
            false,
        );

        // Cached BindGroups keyed by resource generations/IDs (ZERO BindGroup churn on consecutive frames!)
        let pick_key = (
            self.pools.atlas_gen,
            self.cmix_pickup_uniform_gen,
            self.cmix_tile_grid_gen,
            tip_buf_id,
            paper_id,
        );
        let rebuild_pick = self
            .cached_cmix_pick_bg
            .as_ref()
            .map(|(k, _)| *k != pick_key)
            .unwrap_or(true);
        if rebuild_pick {
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-np-cmix-pickup-bg"),
                layout: &self.cmix_pickup_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.cmix_pickup_uniform_buf,
                            offset: 0,
                            size: NonZeroU64::new(
                                std::mem::size_of::<ColorMixPickupUniforms>() as u64,
                            ),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&self.pools.color_array_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(&self.pools.ground_array_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: self.cmix_tile_grid_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: tip_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 5,
                        resource: wgpu::BindingResource::TextureView(paper_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 6,
                        resource: wgpu::BindingResource::Sampler(&self.cmix_paper_sampler),
                    },
                ],
            });
            self.cached_cmix_pick_bg = Some((pick_key, bg));
            self.cmix_bind_group_rebuilds += 1;
        }

        let stamp_key = (
            self.pools.atlas_gen,
            self.cmix_stamp_uniform_gen,
            tip_id,
            paper_id,
            tip_buf_id,
            sel_gen,
            dual_gen,
        );
        let rebuild_stamp = self
            .cached_cmix_stamp_bg
            .as_ref()
            .map(|(k, _)| *k != stamp_key)
            .unwrap_or(true);
        if rebuild_stamp {
            let cov_view = self.pools.cmix_cov_array_view();
            let dual_views = dual_view_opt.unwrap_or(
                [&self.pools.dummy_rgba16f_array_view; crate::brush::stroke_pages::STROKE_POOL_PAGES],
            );
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-np-cmix-stamp-bg"),
                layout: &self.cmix_stamp_bgl,
                entries: &crate::brush::stroke_pages::with_extra_page_views(vec![
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.cmix_stamp_uniform_buf,
                            offset: 0,
                            size: NonZeroU64::new(CMIX_STAMP_BATCH_BYTES),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&self.pools.color_array_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(tip_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: wgpu::BindingResource::Sampler(&self.cmix_tip_sampler),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: wgpu::BindingResource::TextureView(paper_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 5,
                        resource: wgpu::BindingResource::Sampler(&self.cmix_paper_sampler),
                    },
                    wgpu::BindGroupEntry {
                        binding: 6,
                        resource: tip_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 7,
                        resource: wgpu::BindingResource::TextureView(&self.pools.color_scratch_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 8,
                        resource: wgpu::BindingResource::TextureView(sel_atlas_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 9,
                        resource: wgpu::BindingResource::TextureView(dual_views[0]),
                    },
                    wgpu::BindGroupEntry {
                        binding: 10,
                        resource: wgpu::BindingResource::TextureView(cov_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 11,
                        resource: wgpu::BindingResource::TextureView(
                            &self.pools.cmix_cov_scratch_view,
                        ),
                    },
                ], 9, 32, &dual_views),
            });
            self.cached_cmix_stamp_bg = Some((stamp_key, bg));
            self.cmix_bind_group_rebuilds += 1;
        }

        // Prepare optional once-per-frame post-resolve (opacity cap + watercolor wet edge)
        let mut resolve_slots: Vec<u32> = Vec::new();
        if need_post {
            let mut post_set: HashSet<TileCoord> = HashSet::with_capacity(touched_vec.len() * 2);
            if track_cov {
                for &c in &touched_vec {
                    for dy in -1..=1 {
                        for dx in -1..=1 {
                            let nb = TileCoord::new(c.tx + dx, c.ty + dy);
                            if self.pools.coord_to_slot.contains_key(&nb) {
                                post_set.insert(nb);
                            }
                        }
                    }
                }
            } else {
                for &c in &touched_vec {
                    if self.pools.coord_to_slot.contains_key(&c) {
                        post_set.insert(c);
                    }
                }
            }

            let mut post_coords: Vec<TileCoord> = post_set.into_iter().collect();
            post_coords.sort_by_key(|c| (c.ty, c.tx));
            let radius_px = (config.wet_edge_radius.round() as i32).clamp(1, 30);
            let mut resolve_uniforms: Vec<CmixResolveUniforms> =
                Vec::with_capacity(post_coords.len());
            for &coord in &post_coords {
                let Some(&center_slot) = self.pools.coord_to_slot.get(&coord) else {
                    continue;
                };
                let mut nb = [-1i32; 9];
                if track_cov {
                    for oy in -1..=1 {
                        for ox in -1..=1 {
                            let nc = TileCoord::new(coord.tx + ox, coord.ty + oy);
                            nb[((oy + 1) * 3 + (ox + 1)) as usize] = self
                                .pools
                                .coord_to_slot
                                .get(&nc)
                                .map(|&s| s as i32)
                                .unwrap_or(-1);
                        }
                    }
                } else {
                    nb[4] = center_slot as i32;
                }
                resolve_slots.push(center_slot);
                resolve_uniforms.push(CmixResolveUniforms {
                    n0: [nb[0], nb[1], nb[2], nb[3]],
                    n1: [nb[4], nb[5], nb[6], nb[7]],
                    n2: [nb[8], radius_px, i32::from(alpha_lock), i32::from(track_cov)],
                    params: [
                        config.wet_edge.clamp(0.0, 1.0),
                        config.opacity.clamp(0.0, 1.0),
                        config.wet_edge_alpha_power.clamp(0.0, 4.0),
                        config.wet_edge_value_power.clamp(0.0, 4.0),
                    ],
                });
            }

            if !resolve_uniforms.is_empty() {
                if ensure_dyn_uniform_buf(
                    device,
                    &mut self.cmix_resolve_uniform_buf,
                    &mut self.cmix_resolve_uniform_cap,
                    resolve_uniforms.len(),
                    "ink-np-cmix-resolve-uniforms-dyn",
                ) {
                    self.cmix_resolve_uniform_gen = self.cmix_resolve_uniform_gen.saturating_add(1);
                }
                let rlen = resolve_uniforms.len() * stride;
                self.cmix_resolve_staging.clear();
                self.cmix_resolve_staging.resize(rlen, 0u8);
                for (i, u) in resolve_uniforms.iter().enumerate() {
                    let src = bytemuck::bytes_of(u);
                    self.cmix_resolve_staging[i * stride..i * stride + src.len()]
                        .copy_from_slice(src);
                }
                queue.write_buffer(&self.cmix_resolve_uniform_buf, 0, &self.cmix_resolve_staging);

                let rkey = (self.pools.atlas_gen, self.cmix_resolve_uniform_gen);
                let base_view = self
                    .pools
                    .cmix_base
                    .as_ref()
                    .map(|b| &b.array_view)
                    .unwrap_or(&self.pools.dummy_rgba16f_array_view);
                let cov_view = self.pools.cmix_cov_array_view();
                if track_cov
                    && self
                        .cached_cmix_wet_h_bg
                        .as_ref()
                        .map(|(k, _)| *k != rkey)
                        .unwrap_or(true)
                {
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("ink-np-cmix-wet-h-bg"),
                        layout: &self.cmix_resolve_bgl,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &self.cmix_resolve_uniform_buf,
                                    offset: 0,
                                    size: NonZeroU64::new(
                                        std::mem::size_of::<CmixResolveUniforms>() as u64,
                                    ),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.pools.color_array_view,
                                ),
                            },
                            wgpu::BindGroupEntry {
                                binding: 2,
                                resource: wgpu::BindingResource::TextureView(base_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 3,
                                resource: wgpu::BindingResource::TextureView(cov_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 4,
                                resource: wgpu::BindingResource::TextureView(&self.dummy_2d_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 5,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.cmix_wet_padded_view,
                                ),
                            },
                        ],
                    });
                    self.cached_cmix_wet_h_bg = Some((rkey, bg));
                }
                if self
                    .cached_cmix_resolve_bg
                    .as_ref()
                    .map(|(k, _)| *k != rkey)
                    .unwrap_or(true)
                {
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("ink-np-cmix-resolve-bg"),
                        layout: &self.cmix_resolve_bgl,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &self.cmix_resolve_uniform_buf,
                                    offset: 0,
                                    size: NonZeroU64::new(
                                        std::mem::size_of::<CmixResolveUniforms>() as u64,
                                    ),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.pools.color_array_view,
                                ),
                            },
                            wgpu::BindGroupEntry {
                                binding: 2,
                                resource: wgpu::BindingResource::TextureView(base_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 3,
                                resource: wgpu::BindingResource::TextureView(cov_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 4,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.cmix_wet_padded_view,
                                ),
                            },
                            wgpu::BindGroupEntry {
                                binding: 5,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.pools.color_scratch_view,
                                ),
                            },
                        ],
                    });
                    self.cached_cmix_resolve_bg = Some((rkey, bg));
                }
            }
        }

        // 5. Encode Tile Inits + ALL dabs' Pickup & Tight Sub-Rect Stamp passes (+ optional Post-Resolve)
        //    into ONE CommandEncoder + ONE queue.submit!
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-np-cmix-batch-enc"),
        });

        self.pools
            .encode_init_tiles_plan(device, tile_pool, &mut encoder, &init_plan);

        let cmix_pipes_cell = self.ensure_cmix_pipelines(device);
        let cmix_pipes = cmix_pipes_cell.get().expect("cmix pipelines initialized");
        let pick_bg = &self.cached_cmix_pick_bg.as_ref().expect("pick_bg cached").1;
        let stamp_bg = &self
            .cached_cmix_stamp_bg
            .as_ref()
            .expect("stamp_bg cached")
            .1;

        let mut passes_in_enc = 0usize;
        for (dab_idx, &(b_start, b_count)) in dab_batch_ranges.iter().enumerate() {
            if passes_in_enc >= MAX_NP_PASSES_PER_ENCODER {
                queue.submit(Some(encoder.finish()));
                encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-np-cmix-batch-chunk-enc"),
                });
                passes_in_enc = 0;
            }
            let pick_off = (dab_idx as u32) * (NP_UNIFORM_STRIDE as u32);
            {
                let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("ink-np-cmix-pickup-pass"),
                    timestamp_writes: None,
                });
                cpass.set_pipeline(&cmix_pipes.cmix_pickup_pipe);
                cpass.set_bind_group(0, pick_bg, &[pick_off]);
                cpass.dispatch_workgroups(1, 1, 1); // 16×16 spatial tip cells!
            }
            passes_in_enc += 1;
            self.total_compute_dispatches += 1;

            for &(s_start, s_count, wg_x, wg_y, b_idx) in
                &stamp_batch_dispatches[b_start..b_start + b_count]
            {
                if passes_in_enc >= MAX_NP_PASSES_PER_ENCODER {
                    queue.submit(Some(encoder.finish()));
                    encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("ink-np-cmix-stamp-chunk-enc"),
                    });
                    passes_in_enc = 0;
                }
                let st_off = b_idx * (CMIX_STAMP_BATCH_BYTES as u32);
                {
                    let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some("ink-np-cmix-stamp-batch-pass"),
                        timestamp_writes: None,
                    });
                    cpass.set_pipeline(&cmix_pipes.cmix_stamp_pipe);
                    cpass.set_bind_group(0, stamp_bg, &[st_off]);
                    cpass.dispatch_workgroups(wg_x, wg_y, 1);
                }
                passes_in_enc += 1;
                self.total_compute_dispatches += 1;
                for (k, &(slot, rect)) in stamp_jobs[s_start..s_start + s_count].iter().enumerate() {
                    let rw = rect[2] - rect[0];
                    let rh = rect[3] - rect[1];
                    self.pools.flush_color_scratch_cell_subrect_to_slot(
                        &mut encoder,
                        k as u32,
                        slot,
                        rect[0],
                        rect[1],
                        rw,
                        rh,
                    );
                    if track_cov {
                        self.pools.flush_cov_scratch_cell_subrect_to_slot(
                            &mut encoder,
                            k as u32,
                            slot,
                            rect[0],
                            rect[1],
                            rw,
                            rh,
                        );
                    }
                }
            }
        }

        // Optional once-per-frame opacity-cap / watercolor wet-edge post-resolve into cmix_display
        if need_post && !resolve_slots.is_empty() {
            let resolve_pipes_cell = self.ensure_cmix_resolve_pipelines(device);
            let resolve_pipes = resolve_pipes_cell.get().expect("cmix resolve pipelines initialized");
            let wet_radius_u = (config.wet_edge_radius.round() as u32).clamp(1, 30);
            let wet_horiz_wg_y = (256u32 + 2u32 * wet_radius_u).div_ceil(4);
            if let Some((_, ref res_bg)) = self.cached_cmix_resolve_bg {
                for (i, &slot) in resolve_slots.iter().enumerate() {
                    if passes_in_enc >= MAX_NP_PASSES_PER_ENCODER {
                        queue.submit(Some(encoder.finish()));
                        encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                            label: Some("ink-np-cmix-resolve-chunk-enc"),
                        });
                        passes_in_enc = 0;
                    }
                    let dyn_off = (i as u32) * (NP_UNIFORM_STRIDE as u32);
                    if track_cov {
                        if let Some((_, ref wh_bg)) = self.cached_cmix_wet_h_bg {
                            let mut cpass =
                                encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                                    label: Some("ink-np-cmix-wet-horiz"),
                                    timestamp_writes: None,
                                });
                            cpass.set_pipeline(&resolve_pipes.cmix_wet_horiz_pipe);
                            cpass.set_bind_group(0, wh_bg, &[dyn_off]);
                            cpass.dispatch_workgroups(4, wet_horiz_wg_y, 1);
                            passes_in_enc += 1;
                        }
                    }
                    {
                        let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("ink-np-cmix-resolve"),
                            timestamp_writes: None,
                        });
                        cpass.set_pipeline(&resolve_pipes.cmix_resolve_pipe);
                        cpass.set_bind_group(0, res_bg, &[dyn_off]);
                        cpass.dispatch_workgroups(16, 16, 1);
                    }
                    self.pools
                        .flush_color_scratch_to_display_slot(&mut encoder, slot);
                    passes_in_enc += 1;
                    self.total_compute_dispatches += 1;
                }
            }
        }

        queue.submit(Some(encoder.finish()));
        self.pools.unpin_init_plan(tile_pool, init_plan);

        if min_x.is_finite() {
            Some((min_x, min_y, max_x, max_y))
        } else {
            None
        }
    }

    /// Commits all touched GPU color & `R16Float` impasto tiles into `GpuTilePool` and returns
    /// CoW-ready tiles for `SparseLayerGrid` + Undo/Redo!
    pub fn commit_stroke(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
    ) -> Result<CommittedNaturalPaintBatch, String> {
        self.active = false;
        self.active_has_impasto = false;
        self.is_rerastering = false;
        self.last_cmix_dab_pos = None;
        self.pending_cmix_telemetry.clear();
        self.pending_bristle_context = (0.0, CspTaperFactors::default());
        self.dirty_bank.clear_reraster_snapshots();
        let doc_id = self.active_doc_id.clone();
        let layer_id = self.active_layer_id.clone();
        self.pools
            .commit_to_layer_pool(device, queue, tile_pool, &doc_id, &layer_id)
    }

    /// TASK-208 follow-up: begins a NaturalPaint pen-up commit.
    ///
    /// Native: same state reset as [`Self::commit_stroke`] + blocking commit. WASM
    /// (wasm32): submits GPU work + non-blocking `map_async` readback and queues the
    /// commit; [`Self::drain_natural_paint_commits`] completes it on later frames —
    /// never blocking (the old `gpu_sync` wait panicked on wasm32).
    pub fn commit_stroke_async(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
    ) -> Result<NaturalPaintCommitBegin, String> {
        self.active = false;
        self.active_has_impasto = false;
        self.is_rerastering = false;
        self.last_cmix_dab_pos = None;
        self.pending_cmix_telemetry.clear();
        self.pending_bristle_context = (0.0, CspTaperFactors::default());
        self.dirty_bank.clear_reraster_snapshots();
        let doc_id = self.active_doc_id.clone();
        let layer_id = self.active_layer_id.clone();
        self.pools
            .begin_natural_paint_commit(device, queue, tile_pool, &doc_id, &layer_id)
    }

    /// WASM (TASK-208 follow-up): drains deferred NaturalPaint commits whose readback
    /// resolved. Returns `(seq, result)` per completed commit, in submission order.
    #[cfg(target_arch = "wasm32")]
    pub fn drain_natural_paint_commits(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
    ) -> Vec<(u64, Result<CommittedNaturalPaintBatch, String>)> {
        self.pools
            .drain_natural_paint_commits(device, queue, tile_pool)
    }

    /// WASM (TASK-208 follow-up): true while deferred NaturalPaint commits await readback.
    #[cfg(target_arch = "wasm32")]
    pub fn wasm_np_commits_pending(&self) -> bool {
        self.pools.wasm_np_commits_pending()
    }

    /// Returns `(color_array_view, coord_to_slot)` for live viewport overlay projection!
    #[inline]
    pub fn active_color_atlas(&self) -> (&wgpu::TextureView, &HashMap<TileCoord, u32>) {
        (
            self.pools.active_display_color_view(),
            &self.pools.coord_to_slot,
        )
    }

    /// Returns `(height_array_view, coord_to_slot)` for live 120 FPS impasto relief lighting!
    #[inline]
    pub fn active_impasto_atlas(&self) -> (&wgpu::TextureView, &HashMap<TileCoord, u32>) {
        (&self.pools.height_array_view, &self.pools.coord_to_slot)
    }

    /// Drops all cached NaturalPaint & ColorMixing BindGroups so shrunken/released pool textures
    /// are freed by DX12 immediately instead of being retained until the next stroke.
    pub fn clear_cached_bind_groups(&mut self) {
        self.cached_np_pickup_bg = None;
        self.cached_np_raster_bg = None;
        self.cached_cmix_pick_bg = None;
        self.cached_cmix_stamp_bg = None;
        self.cached_cmix_wet_h_bg = None;
        self.cached_cmix_resolve_bg = None;
    }

    /// Shrinks oversized NaturalPaint / ColorMixing GPU storage/uniform buffers and CPU staging
    /// vectors back to baseline when idle (`force_baseline = true`) or excessively large.
    pub fn shrink_buffers_if_oversized(&mut self, device: &wgpu::Device, force_baseline: bool) -> bool {
        if self.active {
            return false;
        }
        let mut shrunk = false;
        let shrink_buf = |buf: &mut wgpu::Buffer,
                          cap: &mut usize,
                          gen: &mut u64,
                          base_cap: usize,
                          thresh: usize,
                          elem_bytes: usize,
                          label: &str,
                          usage: wgpu::BufferUsages|
         -> bool {
            if *cap > thresh {
                let old = std::mem::replace(
                    buf,
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some(label),
                        size: (base_cap * elem_bytes) as u64,
                        usage,
                        mapped_at_creation: false,
                    }),
                );
                old.destroy();
                *cap = base_cap;
                *gen = gen.saturating_add(1);
                true
            } else {
                false
            }
        };
        let storage_rw = wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST;
        let storage_out = wgpu::BufferUsages::STORAGE
            | wgpu::BufferUsages::COPY_DST
            | wgpu::BufferUsages::COPY_SRC;
        let uniform_rw = wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST;
        let stride = NP_UNIFORM_STRIDE as usize;

        shrunk |= shrink_buf(
            &mut self.caps_in_buf,
            &mut self.caps_in_cap,
            &mut self.caps_in_gen,
            1024,
            if force_baseline { 1024 } else { 8192 },
            std::mem::size_of::<GpuBristleCapsule>(),
            "ink-np-caps-in",
            storage_rw,
        );
        shrunk |= shrink_buf(
            &mut self.caps_out_buf,
            &mut self.caps_out_cap,
            &mut self.caps_out_gen,
            1024,
            if force_baseline { 1024 } else { 8192 },
            std::mem::size_of::<GpuResolvedCapsule>(),
            "ink-np-caps-out",
            storage_out,
        );
        shrunk |= shrink_buf(
            &mut self.binned_caps_buf,
            &mut self.binned_caps_cap,
            &mut self.binned_caps_gen,
            4096,
            if force_baseline { 4096 } else { 65536 },
            std::mem::size_of::<u32>(),
            "ink-np-binned-caps",
            storage_rw,
        );
        shrunk |= shrink_buf(
            &mut self.raster_uniform_buf,
            &mut self.raster_uniform_cap,
            &mut self.raster_uniform_gen,
            16,
            if force_baseline { 16 } else { 64 },
            RASTER_BATCH_BYTES as usize,
            "ink-np-raster-uniforms-dyn",
            uniform_rw,
        );
        shrunk |= shrink_buf(
            &mut self.cmix_pickup_uniform_buf,
            &mut self.cmix_pickup_uniform_cap,
            &mut self.cmix_pickup_uniform_gen,
            64,
            if force_baseline { 64 } else { 512 },
            stride,
            "ink-np-cmix-pickup-uniforms-dyn",
            uniform_rw,
        );
        shrunk |= shrink_buf(
            &mut self.cmix_stamp_uniform_buf,
            &mut self.cmix_stamp_uniform_cap,
            &mut self.cmix_stamp_uniform_gen,
            32,
            if force_baseline { 32 } else { 128 },
            CMIX_STAMP_BATCH_BYTES as usize,
            "ink-np-cmix-stamp-uniforms-dyn",
            uniform_rw,
        );
        shrunk |= shrink_buf(
            &mut self.cmix_resolve_uniform_buf,
            &mut self.cmix_resolve_uniform_cap,
            &mut self.cmix_resolve_uniform_gen,
            64,
            if force_baseline { 64 } else { 512 },
            stride,
            "ink-np-cmix-resolve-uniforms-dyn",
            uniform_rw,
        );
        if force_baseline {
            if self.np_binned_indices_staging.capacity() > 16384 {
                self.np_binned_indices_staging = Vec::with_capacity(2048);
            }
            if self.np_raster_staging.capacity() > 256 * stride {
                self.np_raster_staging = Vec::with_capacity(64 * stride);
            }
            if self.cmix_pick_staging.capacity() > 256 * stride {
                self.cmix_pick_staging = Vec::with_capacity(64 * stride);
            }
            if self.cmix_stamp_staging.capacity() > 512 * stride {
                self.cmix_stamp_staging = Vec::with_capacity(128 * stride);
            }
            if self.cmix_resolve_staging.capacity() > 256 * stride {
                self.cmix_resolve_staging = Vec::with_capacity(64 * stride);
            }
        }
        if shrunk {
            self.clear_cached_bind_groups();
        }
        shrunk
    }

    /// Explicitly cleans one preset's or all presets' persistent dirty GPU brush reservoirs.
    pub fn clean_dirty_brush(&mut self, preset_key: Option<&str>) {
        self.dirty_bank.clean(preset_key);
        self.cached_np_pickup_bg = None;
        self.cached_cmix_pick_bg = None;
        self.cached_cmix_stamp_bg = None;
    }

    /// Test helper: reads back the 64 GPU bristle slots for `preset_key`.
    pub fn readback_bristle_slots(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
    ) -> Option<Vec<GpuBristleSlot>> {
        self.dirty_bank
            .readback_bristle_slots(device, queue, preset_key)
    }
}

fn uniform_compute_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

fn dyn_uniform_compute_entry(binding: u32, size_bytes: usize) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: true,
            min_binding_size: NonZeroU64::new(size_bytes as u64),
        },
        count: None,
    }
}

fn ensure_dyn_uniform_buf(
    device: &wgpu::Device,
    buf: &mut wgpu::Buffer,
    cap: &mut usize,
    needed: usize,
    label: &str,
) -> bool {
    if needed <= *cap {
        return false;
    }
    let new_cap = needed.next_power_of_two().max(64);
    let old = std::mem::replace(
        buf,
        device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: new_cap as u64 * NP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }),
    );
    old.destroy();
    *cap = new_cap;
    true
}

fn ensure_batch_uniform_buf(
    device: &wgpu::Device,
    buf: &mut wgpu::Buffer,
    cap_batches: &mut usize,
    needed_batches: usize,
    batch_bytes: u64,
    label: &str,
) -> bool {
    if needed_batches <= *cap_batches {
        return false;
    }
    let new_cap = needed_batches.next_power_of_two().max(16);
    let old = std::mem::replace(
        buf,
        device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: new_cap as u64 * batch_bytes,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }),
    );
    old.destroy();
    *cap_batches = new_cap;
    true
}

fn storage_compute_entry(binding: u32, read_only: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

fn sampler_compute_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
        count: None,
    }
}

fn tex_2d_compute_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: false },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn tex_2d_filterable_compute_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: true },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn tex_array_compute_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: false },
            view_dimension: wgpu::TextureViewDimension::D2Array,
            multisampled: false,
        },
        count: None,
    }
}

fn tex_array_filterable_compute_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: true },
            view_dimension: wgpu::TextureViewDimension::D2Array,
            multisampled: false,
        },
        count: None,
    }
}

fn storage_tex_compute_entry(
    binding: u32,
    format: wgpu::TextureFormat,
) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::StorageTexture {
            access: wgpu::StorageTextureAccess::WriteOnly,
            format,
            view_dimension: wgpu::TextureViewDimension::D2,
        },
        count: None,
    }
}

/// Suppresses unused import warning when `SPATIAL_TIP_GRID` / `GpuColorMixStamp` are exported for tests.
#[allow(dead_code)]
const _ASSERT_SPATIAL_GRID_SIZE: usize = SPATIAL_TIP_GRID;
#[allow(dead_code)]
type _AssertStampPod = GpuColorMixStamp;
