//! Complete WGSL shader library for InkStudio's Phase 4 GPU Instanced Brush Engine:
//!
//! 1. `PAPER_GRAIN_WGSL`: All 9 `CspPaperTextureMode`s + all 4 `GrainMappingMode`s +
//!    brightness, contrast, scale, rotate, offset, invert, emphasizeDensity, pressure penetration.
//! 2. `BRUSH_DAB_TILE_WGSL`: Instanced dab rasterizer into `256×256` `Rgba16Float` sparse
//!    stroke tiles (and camera-projected transient prediction overlay!), supporting analytical
//!    SDF tips (`hardness`, `antiAlias` 0..3 including crisp 1-bit binary manga ink), textured
//!    multi-subTip `texture_2d_array<f32>`, `flipH`/`flipV`, `isColorTip`, `isDualToneTip`,
//!    and per-dab paper grain.
//! 3. `STROKE_DARKEN_MERGE_WGSL`: Exact `blendTipsMode::Darken` tile merge compute shader.
//! 4. `STROKE_POST_TILE_WGSL`: Dual Brush combine (all 12 `DualBrushCompositeMode`s) +
//!    Per-Stroke Paper Grain (`paperTextureApplyEachPlot == false`) compute shader.
//! 5. `WET_EDGE_TILE_WGSL`: Seamless 2-pass separable Gaussian alpha-blur + watercolor
//!    inner-rim darkening & alpha-boost compute shader with 3×3 neighbor tile sampling.
//! 6. `TILE_COMMIT_COMPUTE_WGSL`: Sub-millisecond GPU-to-GPU tile commit into `GpuTilePool`
//!    with all 32 `CspBrushCombineMode`s, `alphaLocked`, `isEraser`/`isTransparentInk`/
//!    `isBgEraser`, monochrome 1-bit binarization, selection-mask hook, and simultaneous
//!    packed RGBA8 readback generation for `SparseLayerGrid` + CoW Undo.

use super::stroke_pages::paged_pool_wgsl;
use crate::compositor::shaders::blend_modes::BLEND_MODES_WGSL;
use crate::natural_paint::{PIGMENT_STROKE_WGSL, PIGMENT_WGSL};

/// Shared WGSL paper grain sampling & 9-mode CSP paper texture modulation.
pub const PAPER_GRAIN_WGSL: &str = r#"
fn sample_paper_grain_height(
    paper_tex: texture_2d<f32>,
    paper_sampler: sampler,
    doc_coord: vec2<f32>,
    local_uv: vec2<f32>,
    stroke_angle_rad: f32,
    paper_size: vec2<f32>,
    mapping_mode: u32,
    scale: f32,
    rot_rad: f32,
    offset_norm: vec2<f32>,
    stroke_rand_offset: vec2<f32>,
    brightness: f32,
    contrast: f32,
    invert_flag: u32,
) -> f32 {
    let safe_scale = max(0.05, scale);
    // Built-in surface heightfields are 1024x1024 (2x high-DPI for 512x512 logical doc px),
    // matching NaturalPaint's `texels_per_px = select(1.0, 2.0, dims.x >= 768.0)`.
    let texels_per_px = select(1.0, 2.0, paper_size.x >= 768.0);
    let logical_size = max(vec2<f32>(1.0), paper_size / texels_per_px);
    let inv_size = 1.0 / max(vec2<f32>(1.0), logical_size * safe_scale);

    var base_uv: vec2<f32>;
    switch (mapping_mode) {
        case 1u: {
            // brush-aligned: sample in dab local space
            base_uv = (local_uv - vec2<f32>(0.5)) / safe_scale + vec2<f32>(0.5);
        }
        case 2u: {
            // stroke-flow: rotate canvas coordinate into stroke tangent space
            let cs = cos(-stroke_angle_rad);
            let sn = sin(-stroke_angle_rad);
            let flow = vec2<f32>(
                doc_coord.x * cs - doc_coord.y * sn,
                doc_coord.x * sn + doc_coord.y * cs,
            );
            base_uv = flow * inv_size;
        }
        case 3u: {
            // random-per-stroke: canvas-locked shifted by per-stroke PRNG offset
            base_uv = doc_coord * inv_size + stroke_rand_offset;
        }
        default: {
            // 0: canvas-locked
            base_uv = doc_coord * inv_size;
        }
    }

    let c = cos(rot_rad);
    let s = sin(rot_rad);
    let rot_uv = vec2<f32>(
        base_uv.x * c - base_uv.y * s,
        base_uv.x * s + base_uv.y * c,
    ) + offset_norm;

    // 2x high-DPI mipmapped LOD + 2-tap rotated-grid AA matching NaturalPaint
    let paper_lod = max(0.0, log2(max(0.25, texels_per_px / safe_scale)));
    let inv_dims = vec2<f32>(1.0) / max(paper_size, vec2<f32>(1.0));
    let sample_a = textureSampleLevel(
        paper_tex,
        paper_sampler,
        rot_uv + vec2<f32>(-0.32, 0.24) * inv_dims,
        paper_lod,
    );
    let sample_b = textureSampleLevel(
        paper_tex,
        paper_sampler,
        rot_uv + vec2<f32>(0.32, -0.24) * inv_dims,
        paper_lod,
    );
    // Paper textures are stored as 1-channel R8Unorm luminance heightfields (r = Rec.601 luma).
    var h = (sample_a.r + sample_b.r) * 0.5;

    // Apply brightness (-100..100 normalized to -1..1) and contrast (-100..100)
    let b_norm = clamp(brightness * 0.01, -1.0, 1.0);
    let c_norm = clamp(contrast * 0.01, -0.95, 0.99);
    let c_gain = (1.0 + c_norm) / max(0.05, 1.0 - c_norm * 0.85);
    h = clamp((h - 0.5) * c_gain + 0.5 + b_norm * 0.5, 0.0, 1.0);
    if (invert_flag != 0u) {
        h = 1.0 - h;
    }
    return h;
}

/// Applies all 9 CSP Paper Texture Modes to stroke/dab alpha `a_in` using paper height `h`
/// (`0.0` = deep valley, `1.0` = high peak) and strength `strength` (`0..=1`).
/// Exact parity with `BrushEngine.ts` & `WebGlBrushEngine.ts`.
fn apply_csp_paper_texture_mode(
    a_in: f32,
    h_raw: f32,
    strength: f32,
    mode: u32,
    emphasize_density: u32,
    pressure: f32,
) -> f32 {
    if (strength <= 0.001 || a_in <= 0.0005) {
        return a_in;
    }
    let s = clamp(strength, 0.0, 1.0);
    // Higher stylus pressure penetrates progressively deeper into paper valleys when
    // emphasizeDensity is active, while retaining a subtle micro-tooth floor for dry media.
    var eff_s = s;
    let p_clamped = clamp(pressure, 0.0, 1.0);
    if (emphasize_density != 0u) {
        eff_s = clamp(s * (1.26 - pow(p_clamped, 0.85) * 0.68), s * 0.28, 1.0);
    }
    // Paper tooth darkness `t` (0 = valley/unpainted, 1 = peak/tooth catching pigment)
    let h = clamp(h_raw, 0.0, 1.0);
    let inv_h = 1.0 - h;
    var mod_a = a_in;

    switch (mode) {
        case 0u: {
            // subtract: subtracts paper valley depth from dab density
            mod_a = max(0.0, a_in - inv_h * eff_s);
        }
        case 1u: {
            // multiply: multiplies alpha by paper peak height
            mod_a = a_in * mix(1.0, h, eff_s);
        }
        case 2u: {
            // compare: crisp tooth threshold — paint catches peaks where a_in + h crosses threshold
            let thresh = inv_h * eff_s;
            let softness = 0.08 + (1.0 - eff_s) * 0.12;
            let mask = smoothstep(thresh - softness, thresh + softness, a_in);
            mod_a = a_in * mask;
        }
        case 3u: {
            // overlay: deepens valleys and boosts peaks
            var ov: f32;
            if (a_in < 0.5) {
                ov = 2.0 * a_in * h;
            } else {
                ov = 1.0 - 2.0 * (1.0 - a_in) * (1.0 - h);
            }
            mod_a = mix(a_in, ov, eff_s);
        }
        case 4u: {
            // outline: emphasizes paper grain contours along partial-alpha edges
            let edge_weight = clamp(1.0 - abs(a_in * 2.0 - 1.0), 0.0, 1.0);
            mod_a = clamp(a_in * mix(1.0, h, eff_s * (0.35 + 0.65 * edge_weight)), 0.0, 1.0);
        }
        case 5u: {
            // normal: linear mix toward paper texture density
            mod_a = mix(a_in, a_in * h, eff_s * 0.85);
        }
        case 6u: {
            // color-burn: high-contrast dry-media tooth burn
            let burned = select(0.0, 1.0 - min(1.0, (1.0 - a_in) / max(0.02, h)), h > 0.02);
            mod_a = mix(a_in, burned, eff_s);
        }
        case 7u: {
            // linear-burn: linear tooth subtraction with sharp dark valleys
            let lb = clamp(a_in + h - 1.0, 0.0, 1.0);
            mod_a = mix(a_in, lb, eff_s);
        }
        case 8u: {
            // height: physical dry-media heightfield tooth contact.
            // Light pressure catches only upper paper peaks cleanly without multi-dab valley bleed;
            // firm pressure progressively packs valleys while preserving an organic micro-tooth floor.
            let penetration = select(
                clamp(a_in * 0.88 + 0.08, 0.0, 1.0),
                clamp(pow(p_clamped, 0.90) * 0.78 + a_in * 0.22, 0.0, 1.0),
                emphasize_density != 0u,
            );
            let cutoff = mix(0.88, 0.08, penetration) * (0.28 + 0.72 * s);
            let band = 0.065 + (1.0 - s) * 0.075;
            let tooth_catch = smoothstep(cutoff - band, cutoff + band, h);
            let micro_relief = mix(1.0, 0.74 + 0.38 * h, s * (0.85 - 0.38 * penetration));
            let tooth_factor = mix(1.0, tooth_catch * micro_relief, smoothstep(0.0, 0.20, s));
            mod_a = a_in * tooth_factor;
        }
        case 9u: {
            // color-dodge: peaks turn solid, valleys keep the dab's own density
            mod_a = min(1.0, a_in / max(0.02, 1.0 - h * eff_s));
        }
        case 10u: {
            // hard-mix: solid paint where density and paper together pass the threshold
            mod_a = mix(a_in, smoothstep(0.92, 1.08, a_in + h), eff_s);
        }
        case 11u: {
            // height-linear: dense paint fills the paper, thin paint only its peaks
            mod_a = a_in * 10.0 * eff_s - inv_h;
        }
        default: {
            mod_a = a_in * mix(1.0, h, eff_s);
        }
    }
    return clamp(mod_a, 0.0, 1.0);
}
"#;

/// Shared analytical elliptical SDF AA + C1-continuous hardness falloff WGSL helper.
/// Used identically across `BRUSH_DAB_TILE_WGSL`, `STROKE_DAB_COMPUTE_WGSL`, and `cs_color_mix_stamp`.
pub const ANALYTICAL_ELLIPSE_SDF_WGSL: &str = r#"
fn eval_analytical_ellipse_shape(
    local_unit: vec2<f32>,
    half_size: vec2<f32>,
    hardness: f32,
    aa_level: u32,
    mono_1bit: bool,
) -> f32 {
    let r = length(local_unit);
    if (aa_level == 0u || mono_1bit) {
        return select(0.0, 1.0, r <= 1.0);
    }
    let safe_half = max(half_size, vec2<f32>(0.125));
    let grad_len = length(local_unit / safe_half);
    // Exact first-order Euclidean SDF distance (in doc px) to the ellipse boundary:
    // negative inside, 0 on boundary, positive outside — equal AA width on major & minor axes!
    let pixel_dist = select(
        -min(safe_half.x, safe_half.y),
        (r - 1.0) * r / max(grad_len, 1e-5),
        r > 1e-5,
    );
    let aa_width_px = select(select(0.85, 1.35, aa_level == 2u), 2.1, aa_level >= 3u);
    let half_aa = aa_width_px * 0.5;
    if (pixel_dist > half_aa + 0.25) {
        return 0.0;
    }
    let aa_mask = 1.0 - smoothstep(-half_aa, half_aa, pixel_dist);
    let h = clamp(hardness, 0.0, 1.0);
    let softness = 1.0 - h;
    if (softness <= 1e-4) {
        return aa_mask;
    }
    let soft_edge = 1.0 - smoothstep(h, 1.0, r);
    let soft_bell = pow(clamp(soft_edge, 0.0, 1.0), 1.0 + softness * 0.85);
    let hard_blend = smoothstep(0.0, 0.06, softness);
    return aa_mask * mix(1.0, soft_bell, hard_blend);
}
"#;

/// Shared perceptual OKLab watercolor wet-edge chroma-deepening WGSL helper.
/// Prevents bright yellows from turning muddy olive when darkened along watercolor edges.
pub const OKLAB_WET_EDGE_WGSL: &str = r#"
fn wet_srgb_to_linear_ch(c: f32) -> f32 {
    return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);
}
fn wet_linear_to_srgb_ch(c: f32) -> f32 {
    let x = clamp(c, 0.0, 1.0);
    return select(1.055 * pow(x, 1.0 / 2.4) - 0.055, 12.92 * x, x <= 0.0031308);
}
fn wet_srgb_to_oklab(srgb: vec3<f32>) -> vec3<f32> {
    let lin = vec3<f32>(
        wet_srgb_to_linear_ch(srgb.r),
        wet_srgb_to_linear_ch(srgb.g),
        wet_srgb_to_linear_ch(srgb.b),
    );
    let l = 0.4122214708 * lin.r + 0.5363325363 * lin.g + 0.0514459929 * lin.b;
    let m = 0.2119034982 * lin.r + 0.6806995451 * lin.g + 0.1073969566 * lin.b;
    let s = 0.0883024619 * lin.r + 0.2817188376 * lin.g + 0.6299787005 * lin.b;
    let l_ = pow(max(0.0, l), 1.0 / 3.0);
    let m_ = pow(max(0.0, m), 1.0 / 3.0);
    let s_ = pow(max(0.0, s), 1.0 / 3.0);
    return vec3<f32>(
        0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
        1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
        0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
    );
}
fn wet_oklab_to_srgb(lab: vec3<f32>) -> vec3<f32> {
    let l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
    let m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
    let s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
    let l = l_ * l_ * l_;
    let m = m_ * m_ * m_;
    let s = s_ * s_ * s_;
    let r =  4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    let g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    let b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
    return vec3<f32>(
        wet_linear_to_srgb_ch(r),
        wet_linear_to_srgb_ch(g),
        wet_linear_to_srgb_ch(b),
    );
}
fn apply_watercolor_wet_edge_color(orig_rgb: vec3<f32>, strength: f32) -> vec3<f32> {
    let s = clamp(strength, 0.0, 0.85);
    var lab = wet_srgb_to_oklab(orig_rgb);
    // Deepen perceptual lightness while boosting watercolor pigment chroma
    lab.x = clamp(lab.x * (1.0 - s * 0.34), 0.0, 1.0);
    let chroma = length(lab.yz);
    let chroma_boost = 1.0 + s * 0.42;
    lab.y *= chroma_boost;
    lab.z *= chroma_boost;
    // Gently shift bright yellows toward warm golden amber instead of muddy olive green
    let yellow_w = smoothstep(0.06, 0.16, lab.z) * (1.0 - smoothstep(0.06, 0.16, abs(lab.y)));
    lab.y += yellow_w * s * 0.048 * clamp(chroma * 5.0, 0.0, 1.0);
    return wet_oklab_to_srgb(lab);
}
"#;

/// Instanced GPU brush dab rasterizer rendering into either:
/// - `vs_tile`: a `256×256` `Rgba16Float` sparse stroke tile at `tile_origin_doc`, OR
/// - `vs_viewport`: the camera-projected viewport predicted-head target!
pub fn build_brush_dab_wgsl() -> String {
    format!(
        r#"
struct DabPassUniforms {{
    // Tile mode: origin_doc = [tx * 256, ty * 256], doc_size = [doc_w, doc_h]
    tile_origin_doc: vec2<f32>,
    doc_size: vec2<f32>,
    // Viewport prediction mode camera transform
    viewport_size_phys: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    paper_scale: f32,
    paper_rot_rad: f32,
    paper_brightness: f32,
    paper_contrast: f32,
    _pad0: f32,
    paper_size: vec2<f32>,
    paper_offset_norm: vec2<f32>,
    stroke_rand_offset: vec2<f32>,
    // flags0 = [use_tip_tex, is_color_tip, is_dual_tone_tip, anti_alias]
    flags0: vec4<u32>,
    // flags1 = [paper_apply_per_dab, paper_mode, grain_mapping_mode, paper_invert]
    flags1: vec4<u32>,
    // flags2 = [emphasize_density, tip_layer_count, mono_1bit, _pad]
    flags2: vec4<u32>,
}};

@group(0) @binding(0) var<uniform> u: DabPassUniforms;
@group(0) @binding(1) var tip_tex_array: texture_2d_array<f32>;
@group(0) @binding(2) var tip_sampler: sampler;
@group(0) @binding(3) var paper_tex: texture_2d<f32>;
@group(0) @binding(4) var paper_sampler: sampler;

struct DabInstance {{
    @location(0) pos_size: vec4<f32>,
    @location(1) rot_tip: vec4<f32>,
    @location(2) color_rgba: vec4<f32>,
    @location(3) bg_grain: vec4<f32>,
    @location(4) extra: vec4<f32>,
}};

struct VsOut {{
    @builtin(position) pos: vec4<f32>,
    @location(0) local_unit: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) half_size: vec2<f32>,
    @location(3) color_rgba: vec4<f32>,
    @location(4) bg_grain: vec4<f32>,
    @location(5) tip_params: vec4<f32>,
    @location(6) extra: vec4<f32>,
}};

fn quad_corner(vid: u32) -> vec2<f32> {{
    switch (vid) {{
        case 0u: {{ return vec2<f32>(-1.0, -1.0); }}
        case 1u: {{ return vec2<f32>( 1.0, -1.0); }}
        case 2u: {{ return vec2<f32>(-1.0,  1.0); }}
        case 3u: {{ return vec2<f32>(-1.0,  1.0); }}
        case 4u: {{ return vec2<f32>( 1.0, -1.0); }}
        default: {{ return vec2<f32>( 1.0,  1.0); }}
    }}
}}

fn dynamic_quad_pad() -> f32 {{
    let aa_level = u.flags0.w;
    let mono_1bit = u.flags2.z != 0u;
    return select(
        select(select(1.5, 2.0, aa_level == 2u), 2.75, aa_level >= 3u),
        1.0,
        aa_level == 0u || mono_1bit,
    );
}}

@vertex
fn vs_tile(@builtin(vertex_index) vid: u32, inst: DabInstance) -> VsOut {{
    let corner = quad_corner(vid);
    let pad = dynamic_quad_pad();
    // Area-preserving sub-pixel footprint (alpha gain forwarded in `tip_params.z`)
    let fp = subpixel_footprint(
        inst.pos_size.zw,
        u.flags0.w != 0u && u.flags2.z == 0u,
    );
    let hw = fp.x;
    let hh = fp.y;
    let local_px = vec2<f32>(corner.x * (hw + pad), corner.y * (hh + pad));
    let c = inst.rot_tip.x;
    let s = inst.rot_tip.y;
    let rot_px = vec2<f32>(
        local_px.x * c - local_px.y * s,
        local_px.x * s + local_px.y * c,
    );
    let doc_pos = inst.pos_size.xy + rot_px;
    let tile_local = doc_pos - u.tile_origin_doc;
    let ndc = vec2<f32>(
        (tile_local.x / 256.0) * 2.0 - 1.0,
        1.0 - (tile_local.y / 256.0) * 2.0,
    );

    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.local_unit = vec2<f32>(local_px.x / hw, local_px.y / hh);
    out.doc_coord = doc_pos;
    out.half_size = vec2<f32>(hw, hh);
    out.color_rgba = inst.color_rgba;
    out.bg_grain = inst.bg_grain;
    out.tip_params = vec4<f32>(inst.rot_tip.z, inst.rot_tip.w, fp.z, 0.0);
    out.extra = inst.extra;
    return out;
}}

@vertex
fn vs_viewport(@builtin(vertex_index) vid: u32, inst: DabInstance) -> VsOut {{
    let corner = quad_corner(vid);
    let base_pad = dynamic_quad_pad();
    let pad = max(base_pad, base_pad / max(0.05, u.zoom));
    // Area-preserving sub-pixel footprint (alpha gain forwarded in `tip_params.z`)
    let fp = subpixel_footprint(
        inst.pos_size.zw,
        u.flags0.w != 0u && u.flags2.z == 0u,
    );
    let hw = fp.x;
    let hh = fp.y;
    let local_px = vec2<f32>(corner.x * (hw + pad), corner.y * (hh + pad));
    let c = inst.rot_tip.x;
    let s = inst.rot_tip.y;
    let rot_px = vec2<f32>(
        local_px.x * c - local_px.y * s,
        local_px.x * s + local_px.y * c,
    );
    let doc_pos = inst.pos_size.xy + rot_px;

    let centered = (doc_pos - u.doc_size * 0.5) * u.flip;
    let cr = cos(u.rotation_rad);
    let sr = sin(u.rotation_rad);
    let rotated = vec2<f32>(
        centered.x * cr - centered.y * sr,
        centered.x * sr + centered.y * cr,
    );
    let screen_phys = (u.pan_css + rotated * u.zoom) * u.dpr;
    let ndc = vec2<f32>(
        (2.0 * screen_phys.x / max(1.0, u.viewport_size_phys.x)) - 1.0,
        1.0 - (2.0 * screen_phys.y / max(1.0, u.viewport_size_phys.y)),
    );

    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.local_unit = vec2<f32>(local_px.x / hw, local_px.y / hh);
    out.doc_coord = doc_pos;
    out.half_size = vec2<f32>(hw, hh);
    out.color_rgba = inst.color_rgba;
    out.bg_grain = inst.bg_grain;
    out.tip_params = vec4<f32>(inst.rot_tip.z, inst.rot_tip.w, fp.z, 0.0);
    out.extra = inst.extra;
    return out;
}}

{PAPER_GRAIN_WGSL}

{ANALYTICAL_ELLIPSE_SDF_WGSL}

{SUBPIXEL_FOOTPRINT_WGSL}

{TIP_SAMPLE_WGSL}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {{
    if (
        in.doc_coord.x < 0.0 ||
        in.doc_coord.y < 0.0 ||
        in.doc_coord.x >= u.doc_size.x ||
        in.doc_coord.y >= u.doc_size.y
    ) {{
        discard;
    }}

    let aa_level = u.flags0.w;
    let mono_1bit = u.flags2.z != 0u;
    var rgb = in.color_rgba.rgb;
    var shape_a = 0.0;
    let flip_x = select(-1.0, 1.0, in.extra.x >= 0.0);
    let uv = vec2<f32>(
        in.local_unit.x * flip_x * 0.5 + 0.5,
        in.local_unit.y * in.extra.y * 0.5 + 0.5,
    );

    if (u.flags0.x != 0u) {{
        // Textured tip (single or multi-subTip premultiplied mipmap array)
        let edge_cov = tip_edge_coverage(in.local_unit, in.half_size, aa_level == 0u || mono_1bit);
        if (edge_cov <= 0.0) {{
            discard;
        }}
        let max_layer = max(1u, u.flags2.y) - 1u;
        let layer_i = i32(clamp(u32(round(in.tip_params.x)), 0u, max_layer));
        let tip_dims = vec2<f32>(textureDimensions(tip_tex_array, 0));
        let dab_diam = max(vec2<f32>(0.5), in.half_size * 2.0);
        let tex = sample_tip_filtered(tip_tex_array, tip_sampler, uv, layer_i, tip_dims, dab_diam);
        // flags0.x == 2u indicates a 1-channel R8Unorm alpha-mask tip (alpha in .r, white RGB);
        // flags0.x == 1u indicates a premultiplied Rgba8Unorm tip (color/dual-tone/non-white).
        // flags0.x == 3u is the same R8 alpha mask with black ink (Clip Studio alpha-only tips).
        let is_r8_tip = (u.flags0.x >= 2u);
        shape_a = select(tex.a, tex.r, is_r8_tip);
        let straight_rgb = select(
            select(
                vec3<f32>(0.0),
                clamp(tex.rgb / max(tex.a, 1e-5), vec3<f32>(0.0), vec3<f32>(1.0)),
                tex.a > 1e-5,
            ),
            select(vec3<f32>(1.0), vec3<f32>(0.0), u.flags0.x == 3u),
            is_r8_tip,
        );
        if (u.flags0.y != 0u) {{
            // Color tip preserves unpremultiplied embedded RGB with zero edge fringe
            rgb = straight_rgb;
        }} else if (u.flags0.z != 0u) {{
            // Dual-tone tip maps luminance 0 -> fg_color, 1 -> bg_color
            let lum = dot(straight_rgb, vec3<f32>(0.299, 0.587, 0.114));
            rgb = mix(in.color_rgba.rgb, in.bg_grain.rgb, lum);
        }}
        // Anti-aliasing shaping for textured tips (0 = binary 1-bit crisp manga ink)
        if (aa_level == 0u || mono_1bit) {{
            shape_a = step(0.5, shape_a);
        }} else if (aa_level == 1u) {{
            shape_a = smoothstep(0.28, 0.72, shape_a);
        }}
        shape_a *= edge_cov;
    }} else {{
        // Analytical circular / elliptical tip with exact ellipse SDF AA & C1 hardness
        shape_a = eval_analytical_ellipse_shape(
            in.local_unit,
            in.half_size,
            in.tip_params.y,
            aa_level,
            mono_1bit,
        );
        if (shape_a <= 0.0005) {{
            discard;
        }}
    }}

    var alpha = clamp(shape_a * in.color_rgba.a * in.tip_params.z, 0.0, 1.0);

    // Per-dab paper grain modulation (`paperTextureApplyEachPlot == true`)
    if (u.flags1.x != 0u && in.bg_grain.w > 0.001 && alpha > 0.001) {{
        let grain_h = sample_paper_grain_height(
            paper_tex,
            paper_sampler,
            in.doc_coord,
            uv,
            in.extra.w,
            u.paper_size,
            u.flags1.z,
            u.paper_scale,
            u.paper_rot_rad,
            u.paper_offset_norm,
            u.stroke_rand_offset,
            u.paper_brightness,
            u.paper_contrast,
            u.flags1.w,
        );
        alpha = apply_csp_paper_texture_mode(
            alpha,
            grain_h,
            in.bg_grain.w,
            u.flags1.y,
            u.flags2.x,
            in.extra.z,
        );
    }}

    if (aa_level == 0u || mono_1bit) {{
        alpha = step(0.5, alpha);
    }}
    if (alpha <= 0.001) {{
        discard;
    }}
    return vec4<f32>(rgb * alpha, alpha);
}}
"#
    )
}

/// Shared WGSL helper: area-preserving minimum dab footprint.
///
/// Dabs thinner than `MIN_DAB_HALF_PX` on either axis are rasterized at that minimum half-extent
/// with alpha scaled by the true/rendered area ratio. Total ink coverage is conserved, so hairlines,
/// tapered tails and low-pressure pencil strokes stay continuous and smooth instead of breaking
/// into sub-pixel "beads" whose darkness depends on where each dab lands on the pixel grid.
pub const SUBPIXEL_FOOTPRINT_WGSL: &str = r#"
const MIN_DAB_HALF_PX: f32 = 0.7;

// Returns `(eff_half_w, eff_half_h, alpha_gain)`.
fn subpixel_footprint(half_size: vec2<f32>, enabled: bool) -> vec3<f32> {
    let h = max(half_size, vec2<f32>(0.125));
    if (!enabled) {
        return vec3<f32>(h, 1.0);
    }
    let eff = max(h, vec2<f32>(MIN_DAB_HALF_PX));
    return vec3<f32>(eff, (h.x * h.y) / (eff.x * eff.y));
}
"#;

/// Shared WGSL helpers for textured tips: footprint-matched filtering and border coverage.
///
/// `sample_tip_filtered` averages up to 8 taps along the more minified tip axis, so a flattened
/// dab (thickness < 100%) stays sharp along its long side instead of being blurred by the mip level
/// its short side needs. Tips drawn at their own aspect ratio still cost one tap.
///
/// `tip_edge_coverage` is the exact box-filter coverage of the dab rectangle, so tips with ink up
/// to the texture border get an anti-aliased outline at every angle and sub-pixel position.
pub const TIP_SAMPLE_WGSL: &str = r#"
fn sample_tip_filtered(
    tex: texture_2d_array<f32>,
    samp: sampler,
    uv: vec2<f32>,
    layer: i32,
    tip_dims: vec2<f32>,
    dab_diam: vec2<f32>,
) -> vec4<f32> {
    let texels_per_px = max(tip_dims / dab_diam, vec2<f32>(1e-4));
    let major = max(texels_per_px.x, texels_per_px.y);
    let minor = max(1.0, min(texels_per_px.x, texels_per_px.y));
    let taps = i32(clamp(round(major / minor), 1.0, 8.0));
    let lod = max(0.0, log2(max(major / f32(taps), minor)));
    let step_uv = select(
        vec2<f32>(0.0, 1.0 / dab_diam.y),
        vec2<f32>(1.0 / dab_diam.x, 0.0),
        texels_per_px.x >= texels_per_px.y,
    );
    var acc = vec4<f32>(0.0);
    for (var i: i32 = 0; i < taps; i += 1) {
        let t = (f32(i) + 0.5) / f32(taps) - 0.5;
        acc += textureSampleLevel(tex, samp, uv + step_uv * t, layer, lod);
    }
    return acc / f32(taps);
}

fn tip_edge_coverage(local_unit: vec2<f32>, half_size: vec2<f32>, crisp: bool) -> f32 {
    let lo = (vec2<f32>(1.0) + local_unit) * half_size;
    let hi = (vec2<f32>(1.0) - local_unit) * half_size;
    if (crisp) {
        return select(0.0, 1.0, all(lo >= vec2<f32>(0.0)) && all(hi >= vec2<f32>(0.0)));
    }
    let c = clamp(
        min(lo, vec2<f32>(0.5)) + min(hi, vec2<f32>(0.5)),
        vec2<f32>(0.0),
        vec2<f32>(1.0),
    );
    return c.x * c.y;
}
"#;

/// Programmable per-dab compute rasterizer into `256×256` `Rgba16Float` sparse stroke tiles.
///
/// Uses flat dynamic-offset `DabComputeUniforms` (`dispatch_workgroups(16, 16, 1)`, no `wid.z`
/// job indexing so Intel Iris Xe cold DX12 shader caches compile reliably) paired with cooperative
/// 16×16 per-workgroup 256-bit dab culling so every pixel only evaluates dabs that reach it.
///
/// Supports:
/// - Mode 0 (`Normal` with per-dab Opacity Ceiling): builds up via Flow without exceeding `op_cap`,
/// - Mode 1 (`Darken`): frame-rate-independent per-dab Darken (identical on `is_new` & finalize),
/// - Mode 2 (`Compare`): premul-safe Compare Density (`rgb <= a` strictly preserved, zero magenta/white corruption).
pub fn build_stroke_dab_compute_wgsl() -> String {
    let acc_pool_pages = paged_pool_wgsl("acc_pool", 0, 2, 16);
    format!(
        r#"
struct DabComputeUniforms {{
    tile_origin_doc: vec2<f32>,
    doc_size: vec2<f32>,
    paper_size: vec2<f32>,
    paper_offset_norm: vec2<f32>,
    stroke_rand_offset: vec2<f32>,
    paper_scale: f32,
    paper_rot_rad: f32,
    paper_brightness: f32,
    paper_contrast: f32,
    _pad0: f32,
    _pad1: f32,
    // flags0 = [use_tip_tex, is_color_tip, is_dual_tone_tip, anti_alias]
    flags0: vec4<u32>,
    // flags1 = [paper_apply_per_dab, paper_mode, grain_mapping_mode, paper_invert]
    flags1: vec4<u32>,
    // flags2 = [emphasize_density, tip_layer_count, mono_1bit, blend_mode (0=NormalCap, 1=Darken, 2=Compare)]
    flags2: vec4<u32>,
    // range = [dst_slot (-1 if newly allocated), dab_start, dab_count, _pad]
    range: vec4<i32>,
}};

struct DabComputeBatch {{
    jobs: array<DabComputeUniforms, 16>,
}};

struct GpuBrushDab {{
    pos_size: vec4<f32>,
    rot_tip: vec4<f32>,
    color_rgba: vec4<f32>,
    bg_grain: vec4<f32>,
    extra: vec4<f32>,
}};

@group(0) @binding(0) var<uniform> batch: DabComputeBatch;
@group(0) @binding(1) var<storage, read> dabs: array<GpuBrushDab>;
{acc_pool_pages}
@group(0) @binding(3) var tip_tex_array: texture_2d_array<f32>;
@group(0) @binding(4) var tip_sampler: sampler;
@group(0) @binding(5) var paper_tex: texture_2d<f32>;
@group(0) @binding(6) var paper_sampler: sampler;
@group(0) @binding(7) var out_tile: texture_storage_2d<rgba16float, write>;

{PAPER_GRAIN_WGSL}

{ANALYTICAL_ELLIPSE_SDF_WGSL}

{SUBPIXEL_FOOTPRINT_WGSL}

{TIP_SAMPLE_WGSL}

// 256-bit visibility mask of the current 256-dab chunk for this 16×16 workgroup.
var<workgroup> wg_mask: array<atomic<u32>, 8>;
var<workgroup> wg_dab_count: u32;

fn composite_dab(
    u: DabComputeUniforms,
    acc_in: vec4<f32>,
    dab: GpuBrushDab,
    doc_coord: vec2<f32>,
    pad: f32,
    tip_dims: vec2<f32>,
    max_layer: u32,
    footprint_on: bool,
) -> vec4<f32> {{
    var acc = acc_in;
    let aa_level = u.flags0.w;
    let mono_1bit = u.flags2.z != 0u;
    let blend_mode = u.flags2.w;

    let fp = subpixel_footprint(dab.pos_size.zw, footprint_on);
    let hw = fp.x;
    let hh = fp.y;
    let c = dab.rot_tip.x;
    let s = dab.rot_tip.y;
    let dx = doc_coord.x - dab.pos_size.x;
    let dy = doc_coord.y - dab.pos_size.y;
    let ex = hw * abs(c) + hh * abs(s) + pad;
    let ey = hw * abs(s) + hh * abs(c) + pad;
    if (abs(dx) > ex || abs(dy) > ey) {{
        return acc;
    }}

    let lx = dx * c + dy * s;
    let ly = -dx * s + dy * c;
    let local_unit = vec2<f32>(lx / hw, ly / hh);
    let flip_x = select(-1.0, 1.0, dab.extra.x >= 0.0);
    let uv = vec2<f32>(
        local_unit.x * flip_x * 0.5 + 0.5,
        local_unit.y * dab.extra.y * 0.5 + 0.5,
    );

    var rgb = dab.color_rgba.rgb;
    var shape_a = 0.0;
    if (u.flags0.x != 0u) {{
        let edge_cov =
            tip_edge_coverage(local_unit, vec2<f32>(hw, hh), aa_level == 0u || mono_1bit);
        if (edge_cov <= 0.0) {{
            return acc;
        }}
        let layer_i = i32(clamp(u32(round(dab.rot_tip.z)), 0u, max_layer));
        let dab_diam = max(vec2<f32>(0.5), vec2<f32>(hw, hh) * 2.0);
        let tex = sample_tip_filtered(tip_tex_array, tip_sampler, uv, layer_i, tip_dims, dab_diam);
        // flags0.x == 2u indicates a 1-channel R8Unorm alpha-mask tip (alpha in .r, white RGB);
        // flags0.x == 1u indicates a premultiplied Rgba8Unorm tip (color/dual-tone/non-white).
        // flags0.x == 3u is the same R8 alpha mask with black ink (Clip Studio alpha-only tips).
        let is_r8_tip = (u.flags0.x >= 2u);
        shape_a = select(tex.a, tex.r, is_r8_tip);
        let straight_rgb = select(
            select(
                vec3<f32>(0.0),
                clamp(tex.rgb / max(tex.a, 1e-5), vec3<f32>(0.0), vec3<f32>(1.0)),
                tex.a > 1e-5,
            ),
            select(vec3<f32>(1.0), vec3<f32>(0.0), u.flags0.x == 3u),
            is_r8_tip,
        );
        if (u.flags0.y != 0u) {{
            rgb = straight_rgb;
        }} else if (u.flags0.z != 0u) {{
            let lum = dot(straight_rgb, vec3<f32>(0.299, 0.587, 0.114));
            rgb = mix(dab.color_rgba.rgb, dab.bg_grain.rgb, lum);
        }}
        if (aa_level == 0u || mono_1bit) {{
            shape_a = step(0.5, shape_a);
        }} else if (aa_level == 1u) {{
            shape_a = smoothstep(0.28, 0.72, shape_a);
        }}
        shape_a *= edge_cov;
    }} else {{
        shape_a = eval_analytical_ellipse_shape(
            local_unit,
            vec2<f32>(hw, hh),
            dab.rot_tip.w,
            aa_level,
            mono_1bit,
        );
    }}

    if (shape_a <= 0.0005) {{
        return acc;
    }}

    var alpha = clamp(shape_a * dab.color_rgba.a * fp.z, 0.0, 1.0);
    if (u.flags1.x != 0u && dab.bg_grain.w > 0.001 && alpha > 0.001) {{
        let grain_h = sample_paper_grain_height(
            paper_tex,
            paper_sampler,
            doc_coord,
            uv,
            dab.extra.w,
            u.paper_size,
            u.flags1.z,
            u.paper_scale,
            u.paper_rot_rad,
            u.paper_offset_norm,
            u.stroke_rand_offset,
            u.paper_brightness,
            u.paper_contrast,
            u.flags1.w,
        );
        alpha = apply_csp_paper_texture_mode(
            alpha,
            grain_h,
            dab.bg_grain.w,
            u.flags1.y,
            u.flags2.x,
            dab.extra.z,
        );
    }}

    if (aa_level == 0u || mono_1bit) {{
        alpha = step(0.5, alpha);
    }}
    if (alpha <= 0.0005) {{
        return acc;
    }}

    let op_cap = clamp(abs(dab.extra.x), 0.004, 1.0);
    if (blend_mode == 2u) {{
        // Premul-safe Compare Density: alpha takes max without compounding, RGB blends
        // convexly so premultiplied invariant `rgb <= a` is NEVER violated!
        let target_a = max(acc.a, alpha);
        if (acc.a <= 0.0005) {{
            acc = vec4<f32>(rgb * target_a, target_a);
        }} else {{
            let d_rgb = clamp(acc.rgb / acc.a, vec3<f32>(0.0), vec3<f32>(1.0));
            let delta_a = max(0.0, alpha - acc.a);
            let mix_t = clamp((delta_a + alpha * 0.25) / max(1e-5, target_a + alpha * 0.25), 0.0, 1.0);
            let out_rgb = mix(d_rgb, rgb, mix_t);
            acc = vec4<f32>(out_rgb * target_a, target_a);
        }}
    }} else if (blend_mode == 1u) {{
        // Frame-rate-independent per-dab Darken + Opacity Ceiling
        if (acc.a <= 0.0005) {{
            let out_a = min(alpha, op_cap);
            acc = vec4<f32>(rgb * out_a, out_a);
        }} else {{
            let d_rgb = clamp(acc.rgb / acc.a, vec3<f32>(0.0), vec3<f32>(1.0));
            let dark_rgb = min(d_rgb, rgb);
            let raw_over_a = clamp(alpha + acc.a * (1.0 - alpha), 0.0, 1.0);
            let cap_a = max(acc.a, op_cap);
            let out_a = min(raw_over_a, cap_a);
            let eff_a = select(
                alpha,
                clamp((out_a - acc.a) / max(1e-5, 1.0 - acc.a), 0.0, alpha),
                raw_over_a > cap_a + 1e-6,
            );
            let out_rgb =
                dark_rgb * (eff_a * acc.a)
                + rgb * (eff_a * (1.0 - acc.a))
                + d_rgb * (acc.a * (1.0 - eff_a));
            acc = vec4<f32>(min(out_rgb, vec3<f32>(out_a)), out_a);
        }}
    }} else {{
        // Normal accumulation with per-dab Opacity Ceiling (Flow builds up, Opacity caps!)
        let raw_over_a = clamp(acc.a + alpha * (1.0 - acc.a), 0.0, 1.0);
        let cap_a = max(acc.a, op_cap);
        let out_a = min(raw_over_a, cap_a);
        let eff_a = select(
            alpha,
            clamp((out_a - acc.a) / max(1e-5, 1.0 - acc.a), 0.0, alpha),
            raw_over_a > cap_a + 1e-6,
        );
        let out_rgb = rgb * eff_a + acc.rgb * (1.0 - eff_a);
        acc = vec4<f32>(min(out_rgb, vec3<f32>(out_a)), out_a);
    }}
    return acc;
}}

@compute @workgroup_size(16, 16, 1)
fn cs_stamp(
    @builtin(local_invocation_id) lid: vec3<u32>,
    @builtin(local_invocation_index) lidx: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {{
    let tile_col = wid.x >> 4u;
    let tile_row = wid.y >> 4u;
    if (tile_col >= 4u || tile_row >= 4u) {{
        return;
    }}
    let tile_idx = tile_row * 4u + tile_col;
    let u = batch.jobs[tile_idx];
    if (u.range.z < 0) {{
        return;
    }}
    let local_wg = vec2<u32>(wid.x & 15u, wid.y & 15u);
    let px = local_wg * 16u + lid.xy;
    let xy = vec2<i32>(px);
    let out_xy = vec2<i32>(i32(tile_col * 256u + px.x), i32(tile_row * 256u + px.y));
    let tile_origin = u.tile_origin_doc;
    let doc_coord = tile_origin + vec2<f32>(px) + vec2<f32>(0.5);

    var acc = vec4<f32>(0.0);
    if (u.range.x >= 0) {{
        acc = acc_pool_load(xy, u.range.x);
    }}
    let in_doc = doc_coord.x >= 0.0
        && doc_coord.y >= 0.0
        && doc_coord.x < u.doc_size.x
        && doc_coord.y < u.doc_size.y;

    let aa_level = u.flags0.w;
    let mono_1bit = u.flags2.z != 0u;
    let footprint_on = aa_level != 0u && !mono_1bit;
    let pad = select(
        select(select(1.5, 2.0, aa_level == 2u), 2.75, aa_level >= 3u),
        1.0,
        aa_level == 0u || mono_1bit,
    );
    let tip_dims = vec2<f32>(textureDimensions(tip_tex_array, 0));
    let max_layer = max(1u, u.flags2.y) - 1u;
    let wg_min = tile_origin + vec2<f32>(local_wg * 16u);
    let wg_max = wg_min + vec2<f32>(16.0);
    let dab_start = u32(max(0, u.range.y));
    let dab_count_u = u32(max(0, u.range.z));

    if (lidx == 0u) {{
        wg_dab_count = dab_count_u;
    }}
    let dab_count = workgroupUniformLoad(&wg_dab_count);

    for (var base = 0u; base < dab_count; base += 256u) {{
        if (lidx < 8u) {{
            atomicStore(&wg_mask[lidx], 0u);
        }}
        workgroupBarrier();

        // Cooperative cull: thread `lidx` tests dab `base + lidx` against this workgroup's rect.
        let local_i = base + lidx;
        if (local_i < dab_count) {{
            let dab = dabs[dab_start + local_i];
            let fp = subpixel_footprint(dab.pos_size.zw, footprint_on);
            let ac = abs(dab.rot_tip.x);
            let asn = abs(dab.rot_tip.y);
            let ex = fp.x * ac + fp.y * asn + pad;
            let ey = fp.x * asn + fp.y * ac + pad;
            let ctr = dab.pos_size.xy;
            if (ctr.x + ex >= wg_min.x && ctr.x - ex <= wg_max.x
                && ctr.y + ey >= wg_min.y && ctr.y - ey <= wg_max.y) {{
                atomicOr(&wg_mask[lidx >> 5u], 1u << (lidx & 31u));
            }}
        }}
        workgroupBarrier();

        // Composite only the surviving dabs, in submission order.
        if (in_doc) {{
            for (var w = 0u; w < 8u; w += 1u) {{
                var bits = atomicLoad(&wg_mask[w]);
                loop {{
                    if (bits == 0u) {{
                        break;
                    }}
                    let b = firstTrailingBit(bits);
                    bits = bits & (bits - 1u);
                    acc = composite_dab(
                        u,
                        acc,
                        dabs[dab_start + base + w * 32u + b],
                        doc_coord,
                        pad,
                        tip_dims,
                        max_layer,
                        footprint_on,
                    );
                }}
            }}
        }}
        workgroupBarrier();
    }}

    textureStore(out_tile, out_xy, acc);
}}
"#
    )
}

/// Exact `blendTipsMode::Darken` merge pass: merges a newly rasterized `256×256` batch
/// tile onto the existing accumulated primary stroke tile slice (preserving premultiplied alpha).
pub const STROKE_DARKEN_MERGE_WGSL: &str = r#"
struct DarkenParams {
    dst_slot: i32,
    _pad0: i32,
    _pad1: i32,
    _pad2: i32,
};

@group(0) @binding(0) var<uniform> p: DarkenParams;
@group(0) @binding(1) var acc_pool: texture_2d_array<f32>;
@group(0) @binding(2) var batch_tex: texture_2d<f32>;
@group(0) @binding(3) var out_tex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(16, 16, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= 256u || gid.y >= 256u) {
        return;
    }
    let xy = vec2<i32>(i32(gid.x), i32(gid.y));
    let dst = select(vec4<f32>(0.0), textureLoad(acc_pool, xy, p.dst_slot, 0), p.dst_slot >= 0);
    let src = textureLoad(batch_tex, xy, 0);

    if (src.a <= 0.0005) {
        textureStore(out_tex, xy, dst);
        return;
    }
    if (dst.a <= 0.0005) {
        textureStore(out_tex, xy, src);
        return;
    }

    let d_rgb = clamp(dst.rgb / dst.a, vec3<f32>(0.0), vec3<f32>(1.0));
    let s_rgb = clamp(src.rgb / src.a, vec3<f32>(0.0), vec3<f32>(1.0));
    let dark_rgb = min(d_rgb, s_rgb);
    let out_a = clamp(src.a + dst.a * (1.0 - src.a), 0.0, 1.0);
    let out_rgb_premul =
        dark_rgb * (src.a * dst.a)
        + s_rgb * (src.a * (1.0 - dst.a))
        + d_rgb * (dst.a * (1.0 - src.a));
    textureStore(out_tex, xy, vec4<f32>(out_rgb_premul, out_a));
}
"#;

/// Shared WGSL helpers implementing the CSP Dual Brush composite modes (`DualBrushEngine.ts` parity):
/// `combine_dual_alpha` for opacity and `combine_dual_rgb` for CSP's "Apply RGB value".
pub const DUAL_BRUSH_COMBINE_WGSL: &str = r#"
fn combine_dual_alpha(a1: f32, a2: f32, mode: u32) -> f32 {
    let p = clamp(a1, 0.0, 1.0);
    let s = clamp(a2, 0.0, 1.0);
    switch (mode) {
        case 0u: {
            // multiply
            return p * s;
        }
        case 1u: {
            // darken
            return min(p, s);
        }
        case 2u: {
            // subtract (cuts secondary mask out of primary)
            return max(0.0, p - s);
        }
        case 3u: {
            // compare-density
            return min(p, max(0.0, s));
        }
        case 4u: {
            // linear-burn
            return max(0.0, p + s - 1.0);
        }
        case 5u: {
            // color-burn
            if (p <= 0.0005) { return 0.0; }
            if (s <= 0.0005) { return 0.0; }
            return clamp(1.0 - min(1.0, (1.0 - p) / max(0.005, s)), 0.0, 1.0) * step(0.001, p);
        }
        case 6u: {
            // height (physical tooth cut modulated by secondary alpha)
            return clamp(smoothstep(0.0, 0.55, p + s - 0.85) * p, 0.0, 1.0);
        }
        case 7u: {
            // overlay (masked to primary stroke silhouette so empty canvas stays clean)
            if (p <= 0.0005) { return 0.0; }
            let ov = select(1.0 - 2.0 * (1.0 - p) * (1.0 - s), 2.0 * p * s, p < 0.5);
            return clamp(ov, 0.0, 1.0);
        }
        case 8u: {
            // screen
            return clamp(p + s - p * s, 0.0, 1.0);
        }
        case 9u: {
            // lighten
            return max(p, s);
        }
        case 10u: {
            // hard-mix
            if (p <= 0.0005) { return 0.0; }
            return step(1.0, p + s);
        }
        case 12u: {
            // add (glow), kept inside the main brush's silhouette
            return clamp(p + s * min(1.0, p * 4.0), 0.0, 1.0);
        }
        case 13u: {
            // color-dodge
            return clamp(p / max(0.02, 1.0 - s), 0.0, 1.0);
        }
        case 14u: {
            // height (linear): the second brush presses the paint down but never through; the 0.2 is
            // matched by eye to Clip Studio
            return p * (1.0 - 0.2 * s);
        }
        default: {
            // 11: normal (unmasked primary over secondary union)
            return clamp(p + s * (1.0 - p), 0.0, 1.0);
        }
    }
}

// Straight color `p` of the stroke under color `s` of the second brush with coverage `a`.
fn combine_dual_rgb(p: vec3<f32>, s: vec3<f32>, a: f32, mode: u32) -> vec3<f32> {
    let one = vec3<f32>(1.0);
    var c = s;
    switch (mode) {
        case 0u: { c = p * s; }
        case 1u, 3u: { c = min(p, s); }
        case 2u, 14u: { return max(vec3<f32>(0.0), p - s * a); }
        case 4u: { c = max(vec3<f32>(0.0), p + s - one); }
        case 5u, 6u: { c = one - min(one, (one - p) / max(vec3<f32>(0.005), s)); }
        case 7u: { c = select(one - 2.0 * (one - p) * (one - s), 2.0 * p * s, p < vec3<f32>(0.5)); }
        case 8u: { c = p + s - p * s; }
        case 9u: { c = max(p, s); }
        case 10u: { c = step(one, p + s); }
        case 12u: { return min(one, p + s * a); }
        case 13u: { return min(one, p / max(vec3<f32>(0.02), one - s * a)); }
        default: {}
    }
    return clamp(mix(p, c, a), vec3<f32>(0.0), one);
}
"#;

/// Per-tile post-processing compute shader implementing:
/// 1. All 12 CSP Dual Brush composite modes (`primary_slot` + `secondary_slot`), AND
/// 2. Per-stroke Paper Grain (`paperTextureApplyEachPlot == false`, i.e., `TextureForPlot = 0`)
///    across all 9 `CspPaperTextureMode`s.
pub fn build_stroke_post_tile_wgsl() -> String {
    let primary_pool_pages = paged_pool_wgsl("primary_pool", 0, 1, 16);
    let secondary_pool_pages = paged_pool_wgsl("secondary_pool", 0, 2, 32);
    format!(
        r#"
struct StrokePostUniforms {{
    tile_origin_doc: vec2<f32>,
    stroke_origin_doc: vec2<f32>,
    paper_size: vec2<f32>,
    paper_offset_norm: vec2<f32>,
    stroke_rand_offset: vec2<f32>,
    paper_scale: f32,
    paper_rot_rad: f32,
    paper_brightness: f32,
    paper_contrast: f32,
    grain_strength: f32,
    avg_pressure: f32,
    stroke_angle_rad: f32,
    _pad0: f32,
    _pad1: f32,
    _pad2: f32,
    // Per-stroke paper of the second brush:
    // dual_paper0 = [size.x, size.y, scale, rot_rad], dual_paper1 = [brightness, contrast, strength, 0]
    dual_paper0: vec4<f32>,
    dual_paper1: vec4<f32>,
    // dual_paper_flags = [apply, paper_mode, mapping_mode, invert | emphasize << 1]
    dual_paper_flags: vec4<u32>,
    // slots = [primary_slot, secondary_slot, dual_enabled, dual_mode]
    slots: vec4<i32>,
    // paper_flags = [apply_stroke_paper, paper_mode, mapping_mode, invert_flag]
    paper_flags: vec4<u32>,
    // extra_flags = [emphasize_density, mono_1bit, dual_blends_color, inactive]
    extra_flags: vec4<u32>,
}};

struct StrokePostBatch {{
    jobs: array<StrokePostUniforms, 16>,
}};

@group(0) @binding(0) var<uniform> batch: StrokePostBatch;
{primary_pool_pages}
{secondary_pool_pages}
@group(0) @binding(3) var paper_tex: texture_2d<f32>;
@group(0) @binding(4) var paper_sampler: sampler;
@group(0) @binding(5) var out_tile: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var dual_paper_tex: texture_2d<f32>;

{PAPER_GRAIN_WGSL}

{DUAL_BRUSH_COMBINE_WGSL}

// Per-stroke paper grain (`paperTextureApplyEachPlot == false`).
// Uses continuous document-relative BrushAligned coordinates anchored to frozen `stroke_origin_doc`
// and frozen `stroke_angle_rad` (eliminating 256px tile seams & mid-stroke grain swimming!),
// and drives `emphasize_density` from per-pixel alpha rather than drifting global `avg_pressure`.
fn stroke_paper_alpha(u: StrokePostUniforms, a_in: f32, local_x: u32, local_y: u32) -> f32 {{
    var out_a = a_in;
    if (u.paper_flags.x != 0u && u.grain_strength > 0.001 && out_a > 0.0005) {{
        let doc_coord = u.tile_origin_doc + vec2<f32>(f32(local_x) + 0.5, f32(local_y) + 0.5);
        let rel = doc_coord - u.stroke_origin_doc;
        let cs = cos(-u.stroke_angle_rad);
        let sn = sin(-u.stroke_angle_rad);
        let brush_rel = vec2<f32>(rel.x * cs - rel.y * sn, rel.x * sn + rel.y * cs);
        let brush_uv = brush_rel / max(vec2<f32>(1.0), u.paper_size) + vec2<f32>(0.5);
        let h = sample_paper_grain_height(
            paper_tex,
            paper_sampler,
            doc_coord,
            brush_uv,
            u.stroke_angle_rad,
            u.paper_size,
            u.paper_flags.z,
            u.paper_scale,
            u.paper_rot_rad,
            u.paper_offset_norm,
            u.stroke_rand_offset,
            u.paper_brightness,
            u.paper_contrast,
            u.paper_flags.w,
        );
        out_a = apply_csp_paper_texture_mode(
            out_a,
            h,
            u.grain_strength,
            u.paper_flags.y,
            u.extra_flags.x,
            out_a,
        );
    }}
    return out_a;
}}

@compute @workgroup_size(16, 16, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {{
    let tile_col = gid.x >> 8u;
    let tile_row = gid.y >> 8u;
    if (tile_col >= 4u || tile_row >= 4u) {{
        return;
    }}
    let tile_idx = tile_row * 4u + tile_col;
    let u = batch.jobs[tile_idx];
    if (u.extra_flags.w != 0u) {{
        return;
    }}
    let local_x = gid.x & 255u;
    let local_y = gid.y & 255u;
    let xy = vec2<i32>(i32(local_x), i32(local_y));
    let out_xy = vec2<i32>(i32(gid.x), i32(gid.y));
    let p_px = select(vec4<f32>(0.0), primary_pool_load(xy, u.slots.x), u.slots.x >= 0);
    let s_px = select(vec4<f32>(0.0), secondary_pool_load(xy, u.slots.y), u.slots.y >= 0);

    var rgb = select(vec3<f32>(0.0), clamp(p_px.rgb / p_px.a, vec3<f32>(0.0), vec3<f32>(1.0)), p_px.a > 0.0005);
    var out_a = p_px.a;

    // Clip Studio lays the paper into the main brush first and then adds the second brush.
    let paper_first = u.paper_flags.x == 2u;
    if (paper_first) {{
        out_a = stroke_paper_alpha(u, out_a, local_x, local_y);
    }}

    // 1. Dual Brush Combine
    if (u.slots.z != 0) {{
        let dual_mode = u32(max(0, u.slots.w));
        var s_a = s_px.a;
        if (u.dual_paper_flags.x != 0u && s_a > 0.0005) {{
            let h = sample_paper_grain_height(
                dual_paper_tex,
                paper_sampler,
                u.tile_origin_doc + vec2<f32>(f32(local_x) + 0.5, f32(local_y) + 0.5),
                vec2<f32>(0.5),
                u.stroke_angle_rad,
                u.dual_paper0.xy,
                u.dual_paper_flags.z,
                u.dual_paper0.z,
                u.dual_paper0.w,
                vec2<f32>(0.0),
                u.stroke_rand_offset,
                u.dual_paper1.x,
                u.dual_paper1.y,
                u.dual_paper_flags.w & 1u,
            );
            s_a = apply_csp_paper_texture_mode(
                s_a,
                h,
                u.dual_paper1.z,
                u.dual_paper_flags.y,
                u.dual_paper_flags.w >> 1u,
                s_a,
            );
        }}
        let s_rgb = clamp(s_px.rgb / max(s_px.a, 0.0005), vec3<f32>(0.0), vec3<f32>(1.0));
        var new_a = out_a;
        if (u.extra_flags.z != 0u) {{
            rgb = combine_dual_rgb(rgb, s_rgb, s_a, dual_mode);
        }} else {{
            new_a = combine_dual_alpha(out_a, s_a, dual_mode);
        }}
        if (p_px.a <= 0.0005 && s_px.a > 0.0005 && new_a > 0.0005) {{
            // Screen / Lighten / Normal additive modes can introduce pixels where primary had 0
            rgb = s_rgb;
        }}
        out_a = new_a;
    }}

    // 2. Per-Stroke Paper Grain
    if (!paper_first) {{
        out_a = stroke_paper_alpha(u, out_a, local_x, local_y);
    }}

    if (u.extra_flags.y != 0u) {{
        out_a = step(0.5, out_a);
    }}
    out_a = clamp(out_a, 0.0, 1.0);
    if (out_a <= 0.0005) {{
        textureStore(out_tile, out_xy, vec4<f32>(0.0));
    }} else {{
        textureStore(out_tile, out_xy, vec4<f32>(rgb * out_a, out_a));
    }}
}}
"#
    )
}

/// Seamless 2-pass separable Gaussian alpha-blur + Watercolor Wet Edge compute shader.
///
/// Pass 0 (Horizontal): reads 3 horizontal neighbor tiles (`left`, `center`, `right`) from
/// `src_pool` and writes blurred horizontal alpha into `horiz_pool` / `horiz_scratch`.
/// Actually, to avoid needing an entire second 3×3 horizontal pool, we run Pass 0 into a
/// single `256×(256 + 2*R)` or `288×288` padded scratch texture (`R <= 16`, so `288×288` covers
/// the entire 256×256 tile PLUS 16px top/bottom/left/right margins from all 3×3 neighbor tiles
/// in ONE horizontal pass + ONE vertical pass per dirty tile!!).
///
/// Look how brilliant that is:
/// - Pass 1 (`cs_wet_horiz`): dispatches `18×18` workgroups (`288×288` pixels covering `[-16..272, -16..272]`)
///   sampling the 3×3 neighbor slots from `src_pool` -> writes horizontal Gaussian alpha into `padded_blur_h` (288×288 R16Float/Rgba16Float)!
/// - Pass 2 (`cs_wet_vert`): dispatches `16×16` workgroups (`256×256` pixels), performs vertical
///   Gaussian blur on `padded_blur_h`, computes inner-rim pigment concentration, and writes final
///   wet-edge darkened premult RGBA16F to `out_tile`! Zero extra pool memory, 100% seamless across tiles!
///
/// Builds the seamless 2-pass separable Gaussian alpha-blur + OKLab watercolor inner-rim
/// darkening & alpha-boost compute shader (`320×320` padded scratch, radius up to `30px`!).
pub fn build_wet_edge_tile_wgsl() -> String {
    let src_pool_pages = paged_pool_wgsl("src_pool", 0, 1, 16);
    format!(
        r#"
struct WetEdgeUniforms {{
    // 3×3 neighbor slots in src_pool:
    // n0 = [TL, T, TR, L], n1 = [C, R, BL, B], n2 = [BR, radius_px, 0, 0]
    n0: vec4<i32>,
    n1: vec4<i32>,
    n2: vec4<i32>,
    // params = [wet_edge, radius_f, alpha_power, value_power]
    params: vec4<f32>,
}};

struct WetEdgeBatch {{
    jobs: array<WetEdgeUniforms, 4>,
}};

@group(0) @binding(0) var<uniform> batch: WetEdgeBatch;
{src_pool_pages}
@group(0) @binding(2) var padded_in: texture_2d<f32>;
@group(0) @binding(3) var out_tex: texture_storage_2d<rgba16float, write>;

var<workgroup> sh_w: array<f32, 31>;
var<workgroup> sh_strip: array<f32, 512>;

{OKLAB_WET_EDGE_WGSL}

fn neighbor_slot(u: WetEdgeUniforms, ox: i32, oy: i32) -> i32 {{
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

fn load_src_alpha(u: WetEdgeUniforms, px: i32, py: i32) -> f32 {{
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

    let slot = neighbor_slot(u, ox, oy);
    if (slot < 0) {{
        return 0.0;
    }}
    return src_pool_load(vec2<i32>(clamp(lx, 0, 255), clamp(ly, 0, 255)), slot).a;
}}

// Pass 1: Batched (up to 4 tiles horizontally in 1024x320) SLM-accelerated horizontal Gaussian
// alpha blur over exact `256 x (256 + 2*r)` active strip (zero wasted X-padding columns,
// 30x fewer texture loads, 256x fewer exp() calls!).
@compute @workgroup_size(64, 4, 1)
fn cs_wet_horiz(
    @builtin(local_invocation_id) lid: vec3<u32>,
    @builtin(local_invocation_index) lidx: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {{
    let tile_idx = wid.x >> 2u;
    if (tile_idx >= 4u) {{
        return;
    }}
    let u = batch.jobs[tile_idx];
    if (u.n2.z != 0) {{
        return;
    }}
    let r = clamp(u.n2.y, 1, 30);
    let sigma = max(0.8, f32(r) * 0.5);
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    if (lidx <= u32(r)) {{
        sh_w[lidx] = exp(-f32(lidx * lidx) * inv_2s2);
    }}

    let local_x0 = (wid.x & 3u) * 64u;
    let py_row = wid.y * 4u + lid.y;
    let py = i32(py_row) - r;
    let row_valid = py_row < (256u + u32(2 * r));
    let span = 64u + u32(2 * r);
    let row_base = lid.y * 128u;
    if (row_valid) {{
        sh_strip[row_base + lid.x] = load_src_alpha(u, i32(local_x0) - r + i32(lid.x), py);
        let s2 = lid.x + 64u;
        if (s2 < span) {{
            sh_strip[row_base + s2] = load_src_alpha(u, i32(local_x0) - r + i32(s2), py);
        }}
    }}
    workgroupBarrier();

    if (!row_valid) {{
        return;
    }}

    let center = i32(lid.x) + r;
    var sum_a = sh_strip[row_base + u32(center)] * sh_w[0u];
    var sum_w = sh_w[0u];
    for (var d = 1; d <= r; d += 1) {{
        let w = sh_w[u32(d)];
        sum_a += (sh_strip[row_base + u32(center - d)] + sh_strip[row_base + u32(center + d)]) * w;
        sum_w += 2.0 * w;
    }}
    let blur_a = sum_a / max(1e-5, sum_w);
    let out_x = i32(tile_idx * 256u + local_x0 + lid.x);
    let out_y = py + 32;
    textureStore(out_tex, vec2<i32>(out_x, out_y), vec4<f32>(blur_a, 0.0, 0.0, 1.0));
}}

// Pass 2: Batched (up to 4 tiles horizontally in 1024x256) SLM-accelerated vertical Gaussian
// alpha blur + OKLab watercolor inner-rim darkening & alpha boost.
@compute @workgroup_size(4, 64, 1)
fn cs_wet_vert(
    @builtin(local_invocation_id) lid: vec3<u32>,
    @builtin(local_invocation_index) lidx: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {{
    let tile_idx = wid.x >> 6u;
    if (tile_idx >= 4u) {{
        return;
    }}
    let u = batch.jobs[tile_idx];
    if (u.n2.z != 0) {{
        return;
    }}
    let r = clamp(u.n2.y, 1, 30);
    let sigma = max(0.8, f32(r) * 0.5);
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    if (lidx <= u32(r)) {{
        sh_w[lidx] = exp(-f32(lidx * lidx) * inv_2s2);
    }}

    let local_x = (wid.x & 63u) * 4u + lid.x;
    let local_y0 = wid.y * 64u;
    let local_y = local_y0 + lid.y;
    let pad_x = i32(tile_idx * 256u + local_x);
    let span = 64u + u32(2 * r);
    let col_base = lid.x * 128u;

    let py1 = i32(local_y0) - r + i32(lid.y) + 32;
    sh_strip[col_base + lid.y] = textureLoad(padded_in, vec2<i32>(pad_x, py1), 0).r;
    let s2 = lid.y + 64u;
    if (s2 < span) {{
        let py2 = i32(local_y0) - r + i32(s2) + 32;
        sh_strip[col_base + s2] = textureLoad(padded_in, vec2<i32>(pad_x, py2), 0).r;
    }}
    workgroupBarrier();

    let xy = vec2<i32>(i32(local_x), i32(local_y));
    let out_xy = vec2<i32>(pad_x, i32(local_y));
    let center_slot = u.n1.x;
    if (center_slot < 0) {{
        textureStore(out_tex, out_xy, vec4<f32>(0.0));
        return;
    }}
    let src = src_pool_load(xy, center_slot);
    if (src.a <= 0.001) {{
        // Strictly preserve transparent exterior (zero outer halo!)
        textureStore(out_tex, out_xy, vec4<f32>(0.0));
        return;
    }}

    let center = i32(lid.y) + r;
    var sum_a = sh_strip[col_base + u32(center)] * sh_w[0u];
    var sum_w = sh_w[0u];
    for (var d = 1; d <= r; d += 1) {{
        let w = sh_w[u32(d)];
        sum_a += (sh_strip[col_base + u32(center - d)] + sh_strip[col_base + u32(center + d)]) * w;
        sum_w += 2.0 * w;
    }}
    let blur_a = sum_a / max(1e-5, sum_w);

    // Inner-rim pigment pooling: positive where stroke edge transitions into empty paper
    let wet = clamp(u.params.x, 0.0, 1.0);
    let alpha_pow = max(0.0, u.params.z);
    let value_pow = max(0.0, u.params.w);
    let rim = clamp((src.a - blur_a) * 2.6, 0.0, 1.0);

    let orig_rgb = clamp(src.rgb / src.a, vec3<f32>(0.0), vec3<f32>(1.0));
    let rim_rgb = apply_watercolor_wet_edge_color(orig_rgb, wet * value_pow * rim * 0.58);
    let rim_a = clamp(src.a + wet * alpha_pow * rim * 0.42 * (1.0 - src.a * 0.35), 0.0, 1.0);

    textureStore(out_tex, out_xy, vec4<f32>(rim_rgb * rim_a, rim_a));
}}
"#
    )
}

/// Sub-millisecond GPU-to-GPU stroke tile commit compute shader:
/// Composites one resolved `256×256` sparse stroke tile onto a layer's LOD 0 `Rgba16Float`
/// tile in `GpuTilePool` (straight RGBA16F), supporting:
/// - All 28 standard `BlendMode`s (`0..=27`) + `28: Add`, `29: Behind`, `30: Clear`, `31: CompareDensity`
/// - `brush_opacity`, `is_eraser` / `is_transparent_ink`, `is_bg_eraser`, `alpha_locked`
/// - Monochrome 1-bit layer quantization (`mono_1bit`)
/// - Optional selection mask tile (`selection_slot >= 0`) hook (wired in Phase 6)
/// - Simultaneously writes straight `Rgba16Float` to `out_tile_16f` AND packed `u32` RGBA8
///   to `out_rgba8_buf[tile_offset + y * 256 + x]` for fast single-submit CoW Undo sync!
pub fn build_tile_commit_compute_wgsl() -> String {
    let stroke_atlas_pages = paged_pool_wgsl("stroke_atlas", 0, 2, 16);
    format!(
        r#"
struct TileCommitUniforms {{
    // slots = [base_slot, stroke_slot, selection_slot (-2=none, -1=default, >=0=tile slot), out_tile_index]
    slots: vec4<i32>,
    // flags = [combine_mode, is_eraser, alpha_locked, mono_1bit]
    flags: vec4<u32>,
    // extra = [is_bg_eraser, sel_default_u8, pigment_strength (f32 bits), _pad]
    extra: vec4<u32>,
    // params = [brush_opacity, bg_r, bg_g, bg_b]
    params: vec4<f32>,
}};

struct TileCommitBatch {{
    jobs: array<TileCommitUniforms, 16>,
}};

// Batched 4x4 (up to 16 tiles/ComputePass) dynamic-offset uniform (pure 2D `gid.xy`, zero `gid.z`).
@group(0) @binding(0) var<uniform> batch: TileCommitBatch;
@group(0) @binding(1) var base_atlas: texture_2d_array<f32>;
{stroke_atlas_pages}
@group(0) @binding(3) var sel_mask_atlas: texture_2d_array<f32>;
// Dithered RGBA8 result: read back for the CPU tile AND copied into the `Rgba8Unorm` atlas.
@group(0) @binding(5) var<storage, read_write> out_rgba8_buf: array<u32>;

{BLEND_MODES_WGSL}

fn bayer_4x4(xy: vec2<u32>) -> f32 {{
    let idx = (xy.y & 3u) * 4u + (xy.x & 3u);
    var m = array<f32, 16>(
         0.0,  8.0,  2.0, 10.0,
        12.0,  4.0, 14.0,  6.0,
         3.0, 11.0,  1.0,  9.0,
        15.0,  7.0, 13.0,  5.0,
    );
    // Zero-mean ordered dither scaled to [-0.410, +0.410] LSB (< 0.5 LSB) so untouched RGBA8
    // pixels re-quantize to themselves (bit-exact across commits) while smooth stroke gradients
    // break up into a fine 4x4 pattern instead of 8-bit bands.
    return ((m[idx] + 0.5) / 16.0 - 0.5) * 0.875;
}}

{PIGMENT_WGSL}
{PIGMENT_STROKE_WGSL}

fn dither_channel_u8(val: f32, d: f32) -> u32 {{
    if (val <= 0.0001) {{ return 0u; }}
    if (val >= 0.9999) {{ return 255u; }}
    return u32(clamp(round(val * 255.0 + d), 0.0, 255.0));
}}

fn pack_rgba8_dithered(c: vec4<f32>, xy: vec2<u32>, enable_dither: bool) -> u32 {{
    let d = select(0.0, bayer_4x4(xy), enable_dither);
    let r = dither_channel_u8(c.r, d);
    let g = dither_channel_u8(c.g, d);
    let b = dither_channel_u8(c.b, d);
    let a = dither_channel_u8(c.a, d);
    return r | (g << 8u) | (b << 16u) | (a << 24u);
}}

@compute @workgroup_size(16, 16, 1)
fn cs_commit(@builtin(global_invocation_id) gid: vec3<u32>) {{
    let tile_col = gid.x >> 8u;
    let tile_row = gid.y >> 8u;
    if (tile_col >= 4u || tile_row >= 4u) {{
        return;
    }}
    let batch_slot = tile_row * 4u + tile_col;
    let u = batch.jobs[batch_slot];
    if (u.slots.w < 0) {{
        return;
    }}
    let local_x = gid.x & 255u;
    let local_y = gid.y & 255u;
    let xy = vec2<i32>(i32(local_x), i32(local_y));
    var dst = vec4<f32>(0.0);
    if (u.slots.x >= 0) {{
        dst = textureLoad(base_atlas, xy, u.slots.x, 0);
    }}
    var s_premul = vec4<f32>(0.0);
    if (u.slots.y >= 0) {{
        s_premul = stroke_atlas_load(xy, u.slots.y);
    }}

    var sel_a = 1.0;
    if (u.slots.z >= 0) {{
        sel_a = textureLoad(sel_mask_atlas, xy, u.slots.z, 0).r;
    }} else if (u.slots.z == -1) {{
        sel_a = f32(u.extra.y) / 255.0;
    }}

    let stroke_a = clamp(s_premul.a * u.params.x * sel_a, 0.0, 1.0);
    var out_straight = dst;

    if (stroke_a > 0.0005) {{
        let src_rgb = select(
            vec3<f32>(0.0),
            clamp(s_premul.rgb / max(1e-5, s_premul.a), vec3<f32>(0.0), vec3<f32>(1.0)),
            s_premul.a > 0.0005,
        );
        let dst_rgb = clamp(dst.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
        let dst_a = clamp(dst.a, 0.0, 1.0);
        let combine_mode = u.flags.x;
        let is_eraser = u.flags.y != 0u || combine_mode == 30u;
        let alpha_locked = u.flags.z != 0u;
        let is_bg_eraser = u.extra.x != 0u;
        let pigment = bitcast<f32>(u.extra.z);

        if (is_bg_eraser) {{
            // Background eraser paints background color onto canvas
            let bg_rgb = u.params.yzw;
            if (alpha_locked) {{
                if (dst_a > 0.0005) {{
                    out_straight = vec4<f32>(mix(dst_rgb, bg_rgb, stroke_a), dst_a);
                }}
            }} else {{
                let out_a = clamp(stroke_a + dst_a * (1.0 - stroke_a), 0.0, 1.0);
                let out_rgb = (bg_rgb * stroke_a + dst_rgb * dst_a * (1.0 - stroke_a)) / max(1e-5, out_a);
                out_straight = vec4<f32>(clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
            }}
        }} else if (is_eraser) {{
            if (!alpha_locked) {{
                let new_a = clamp(dst_a * (1.0 - stroke_a), 0.0, 1.0);
                out_straight = select(vec4<f32>(0.0), vec4<f32>(dst_rgb, new_a), new_a > 0.0005);
            }}
        }} else if (merges_as_pigment(combine_mode, dst_a, pigment)) {{
            out_straight = merge_pigment_stroke(
                dst_rgb, dst_a, src_rgb, stroke_a, combine_mode, alpha_locked, pigment);
        }} else if (combine_mode == 29u) {{
            // Behind (destination-over): paint strictly into transparent areas behind existing ink
            if (!alpha_locked) {{
                let inv_da = 1.0 - dst_a;
                let out_a = clamp(dst_a + stroke_a * inv_da, 0.0, 1.0);
                if (out_a > 0.0005) {{
                    let out_rgb = (dst_rgb * dst_a + src_rgb * stroke_a * inv_da) / out_a;
                    out_straight = vec4<f32>(clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
                }}
            }}
        }} else if (combine_mode == 31u) {{
            // Compare Density: keeps maximum alpha without compounding semi-transparent layers,
            // while blending RGB with smooth Porter-Duff weighting (never jumping to 1.0 overwrite
            // when stroke_a == dst_a!).
            let target_a = select(max(dst_a, stroke_a), dst_a, alpha_locked);
            if (target_a > 0.0005) {{
                let over_a = stroke_a + dst_a * (1.0 - stroke_a);
                let blend_t = select(stroke_a / max(1e-5, over_a), stroke_a, alpha_locked);
                let out_rgb = mix(dst_rgb, src_rgb, clamp(blend_t, 0.0, 1.0));
                out_straight = vec4<f32>(clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), target_a);
            }}
        }} else if (combine_mode == 28u) {{
            // Add: additive RGB energy accumulation
            let out_a = select(clamp(stroke_a + dst_a * (1.0 - stroke_a), 0.0, 1.0), dst_a, alpha_locked);
            if (out_a > 0.0005) {{
                let add_premul = clamp(dst_rgb * dst_a + src_rgb * stroke_a, vec3<f32>(0.0), vec3<f32>(out_a));
                out_straight = vec4<f32>(clamp(add_premul / out_a, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
            }}
        }} else {{
            // Standard Porter-Duff + all 28 blend modes (`0..=27`)
            let blended_rgb = select(
                evaluate_blend_mode(dst_rgb, src_rgb, combine_mode),
                src_rgb,
                combine_mode == 0u || dst_a <= 0.0005,
            );
            if (alpha_locked) {{
                if (dst_a > 0.0005) {{
                    let out_rgb = mix(dst_rgb, blended_rgb, stroke_a);
                    out_straight = vec4<f32>(clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), dst_a);
                }}
            }} else {{
                let out_a = clamp(stroke_a + dst_a * (1.0 - stroke_a), 0.0, 1.0);
                if (out_a > 0.0005) {{
                    let premul =
                        blended_rgb * (stroke_a * dst_a)
                        + src_rgb * (stroke_a * (1.0 - dst_a))
                        + dst_rgb * (dst_a * (1.0 - stroke_a));
                    out_straight = vec4<f32>(clamp(premul / out_a, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
                }}
            }}
        }}
    }}

    // Monochrome 1-bit layer quantization
    if (u.flags.w != 0u) {{
        let bin_a = step(0.5, out_straight.a);
        out_straight = select(vec4<f32>(0.0), vec4<f32>(out_straight.rgb, 1.0), bin_a > 0.5);
    }}

    let tile_idx = u32(max(0, u.slots.w));
    let flat = tile_idx * 65536u + local_y * 256u + local_x;
    out_rgba8_buf[flat] = pack_rgba8_dithered(out_straight, vec2<u32>(local_x, local_y), u.flags.w == 0u);
}}
"#
    )
}
