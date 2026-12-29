//! Final Viewport Presentation WGSL Shader:
//! - Pasteboard matte background + optional soft artboard drop shadow
//! - 16px document-space checkerboard or crisp white paper behind transparent artboard regions
//! - Premultiplied `Rgba16Float` composited artwork layer stack sampling
//! - CMYK Soft Proofing (`japan-color-2001`, `us-web-coated-swop`, `iso-coated-v2`) +
//!   CIE76 Lab Delta-E > 0.05 out-of-gamut warning overlay
//! - Live 1-Click Value Check (true linear-light Rec.709 / CIE Y perceptual B/W luminance)
//! - High-Zoom Pixel Grid (smooth fade-in at >= 800% zoom, adaptive high-contrast 1px lines)

pub const VIEWPORT_PRESENT_WGSL: &str = r#"
struct ViewportPresentUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    // 1.0 = draw the artboard drop shadow, 0.0 = plain matte
    canvas_shadow: f32,
    matte_color: vec4<f32>,
    gamut_warning_color: vec4<f32>,
    // flags0 = [show_checkerboard, proof_enabled, gamut_warning, proof_standard (0=JP,1=SWOP,2=ISO)]
    flags0: vec4<u32>,
    // flags1 = [value_check, show_pixel_grid, hide_artboard_chrome, transparent_bg]
    flags1: vec4<u32>,
    // canvas_tex_params = [strength (0..1), scale (0.25..4.0), reserved, reserved]
    canvas_tex_params: vec4<f32>,
    // scene_info = [scene_w, scene_h, scene_scale (comp_dpr / output_dpr),
    //               1.0 = export only what is on the canvas]
    scene_info: vec4<f32>,
    // ghost_flags = [ghosts_active, _pad, _pad, _pad]; Continuous-Scroll neighbor ghost pages
    // are projected OUTSIDE the active artboard rect, so the pasteboard matte must not
    // cover them when ghost slots are active.
    ghost_flags: vec4<u32>,
};

@group(0) @binding(0) var<uniform> u: ViewportPresentUniforms;
@group(0) @binding(1) var scene_tex: texture_2d<f32>;
@group(0) @binding(2) var canvas_tex: texture_2d<f32>;
@group(0) @binding(3) var canvas_tex_sampler: sampler;
@group(0) @binding(4) var scene_sampler: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    let x = f32((vid << 1u) & 2u);
    let y = f32(vid & 2u);
    var out: VsOut;
    out.uv = vec2<f32>(x, y);
    out.pos = vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
    return out;
}

fn phys_to_doc(phys: vec2<f32>) -> vec2<f32> {
    let safe_dpr = max(0.05, u.dpr);
    let safe_zoom = max(0.01, u.zoom);
    let css = phys / safe_dpr;
    let rel = css - u.pan_css;
    let c = cos(u.rotation_rad);
    let s = sin(u.rotation_rad);
    let unrot = vec2<f32>(
        rel.x * c + rel.y * s,
        -rel.x * s + rel.y * c,
    );
    return u.doc_size * 0.5 + (unrot * u.flip) / safe_zoom;
}

// sRGB <-> Linear RGB (exact match to softProofShaders.ts & valueCheck.ts)
fn srgb_to_linear(c: vec3<f32>) -> vec3<f32> {
    let clamped = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
    let low = clamped / 12.92;
    let high = pow((clamped + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4));
    return mix(low, high, step(vec3<f32>(0.04045), clamped));
}

fn linear_to_srgb(c_in: vec3<f32>) -> vec3<f32> {
    let c = clamp(c_in, vec3<f32>(0.0), vec3<f32>(1.0));
    let low = c * 12.92;
    let high = 1.055 * pow(c, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055);
    return mix(low, high, step(vec3<f32>(0.0031308), c));
}

fn linear_to_xyz(rgb: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(
        dot(rgb, vec3<f32>(0.4124564, 0.3575761, 0.1804375)),
        dot(rgb, vec3<f32>(0.2126729, 0.7151522, 0.0721750)),
        dot(rgb, vec3<f32>(0.0193339, 0.1191920, 0.9503041)),
    );
}

fn f_lab(t: f32) -> f32 {
    let delta = 6.0 / 29.0;
    let delta3 = delta * delta * delta;
    if (t > delta3) {
        return pow(t, 1.0 / 3.0);
    }
    return t / (3.0 * delta * delta) + 4.0 / 29.0;
}

fn srgb_to_lab(srgb: vec3<f32>) -> vec3<f32> {
    let lin = srgb_to_linear(srgb);
    let xyz = linear_to_xyz(lin);
    let white = vec3<f32>(0.95047, 1.0, 1.08883);
    let v = xyz / white;
    let fx = f_lab(v.x);
    let fy = f_lab(v.y);
    let fz = f_lab(v.z);
    return vec3<f32>(
        116.0 * fy - 16.0,
        500.0 * (fx - fy),
        200.0 * (fy - fz),
    );
}

// CMYK soft-proofing simulation matching softProofShaders.ts
fn simulate_cmyk(srgb: vec3<f32>, standard: u32) -> vec3<f32> {
    let lin_rgb = srgb_to_linear(srgb);
    let c0 = 1.0 - lin_rgb.r;
    let m0 = 1.0 - lin_rgb.g;
    let y0 = 1.0 - lin_rgb.b;

    // Standard 0: Japan Color 2001 (TAC ~350%)
    var tac_limit = 3.5;
    var tvi = 0.14;
    var gcr_exp = 1.4;
    var ucr_factor = 0.80;
    var dens_c = vec3<f32>(1.42, 0.17, 0.07);
    var dens_m = vec3<f32>(0.06, 1.35, 0.15);
    var dens_y = vec3<f32>(0.02, 0.04, 1.25);
    var dens_k = vec3<f32>(1.80, 1.80, 1.78);
    var paper_reflect = vec3<f32>(0.96, 0.96, 0.97);

    if (standard == 1u) {
        // US Web Coated (SWOP) (TAC ~300%)
        tac_limit = 3.0;
        tvi = 0.20;
        gcr_exp = 1.15;
        ucr_factor = 0.90;
        dens_c = vec3<f32>(1.28, 0.24, 0.14);
        dens_m = vec3<f32>(0.08, 1.22, 0.22);
        dens_y = vec3<f32>(0.03, 0.07, 1.15);
        dens_k = vec3<f32>(1.65, 1.65, 1.62);
        paper_reflect = vec3<f32>(0.94, 0.93, 0.88);
    } else if (standard == 2u) {
        // ISO Coated v2 (FOGRA39) (TAC ~330%)
        tac_limit = 3.3;
        tvi = 0.16;
        gcr_exp = 1.3;
        ucr_factor = 0.85;
        dens_c = vec3<f32>(1.36, 0.19, 0.09);
        dens_m = vec3<f32>(0.07, 1.30, 0.17);
        dens_y = vec3<f32>(0.02, 0.05, 1.20);
        dens_k = vec3<f32>(1.72, 1.72, 1.70);
        paper_reflect = vec3<f32>(0.95, 0.95, 0.94);
    }

    let k0 = min(c0, min(m0, y0));
    var k = pow(max(0.0, k0), gcr_exp);
    let denom = max(0.001, 1.0 - k * 0.35);
    var c1 = clamp((c0 - k * ucr_factor) / denom, 0.0, 1.0);
    var m1 = clamp((m0 - k * ucr_factor) / denom, 0.0, 1.0);
    var y1 = clamp((y0 - k * ucr_factor) / denom, 0.0, 1.0);

    let total_ink = c1 + m1 + y1 + k;
    if (total_ink > tac_limit) {
        let scale = (tac_limit - k) / max(0.001, total_ink - k);
        c1 *= scale;
        m1 *= scale;
        y1 *= scale;
    }

    // Tone Value Increase (dot gain)
    c1 = clamp(c1 + 4.0 * tvi * c1 * (1.0 - c1), 0.0, 1.0);
    m1 = clamp(m1 + 4.0 * tvi * m1 * (1.0 - m1), 0.0, 1.0);
    y1 = clamp(y1 + 4.0 * tvi * y1 * (1.0 - y1), 0.0, 1.0);
    k  = clamp(k  + 4.0 * tvi * k  * (1.0 - k),  0.0, 1.0);

    // Inter-ink trapping
    let cm_trap = c1 * m1 * 0.12;
    let cy_trap = c1 * y1 * 0.10;
    let my_trap = m1 * y1 * 0.10;

    let total_density = c1 * dens_c + m1 * dens_m + y1 * dens_y + k * dens_k
        - cm_trap * (dens_c + dens_m) * 0.2
        - cy_trap * (dens_c + dens_y) * 0.2
        - my_trap * (dens_m + dens_y) * 0.2;

    let reflectance = paper_reflect * exp(-total_density * 2.302585) + vec3<f32>(0.012);
    return linear_to_srgb(reflectance);
}

fn apply_canvas_texture_overlay(rgb: vec3<f32>, doc_coord: vec2<f32>, weight: f32) -> vec3<f32> {
    let strength = clamp(u.canvas_tex_params.x, 0.0, 1.0) * clamp(weight, 0.0, 1.0);
    if (strength <= 0.0005) {
        return rgb;
    }
    let scale = max(0.25, u.canvas_tex_params.y);
    let tile_span = 512.0 * scale;
    let tex_dims = vec2<f32>(textureDimensions(canvas_tex, 0));
    let safe_tex_w = max(1.0, tex_dims.x);
    let safe_scale_px = max(0.01, u.zoom * u.dpr);
    let texels_per_px = (safe_tex_w / tile_span) / safe_scale_px;
    let lod = clamp(log2(max(1.0, texels_per_px)), 0.0, 8.0);

    let uv = doc_coord / tile_span;
    let h = textureSampleLevel(canvas_tex, canvas_tex_sampler, uv, lod).r;
    let eps = exp2(lod) / safe_tex_w;
    let h_r = textureSampleLevel(canvas_tex, canvas_tex_sampler, uv + vec2<f32>(eps, 0.0), lod).r;
    let h_d = textureSampleLevel(canvas_tex, canvas_tex_sampler, uv + vec2<f32>(0.0, eps), lod).r;

    let lod_damp = 1.0 / (1.0 + lod * 0.30);
    let slope = -((h_r - h) + (h_d - h)) * 0.70710678;
    let bump = clamp(slope * 2.8 * lod_damp, -1.0, 1.0);

    // 1. Midtone overlay grain contrast
    let ov_tex = clamp(0.5 + (h - 0.5) * 0.34 + bump * 0.24, 0.0, 1.0);
    let ov_dark = 2.0 * rgb * ov_tex;
    let ov_light = vec3<f32>(1.0) - 2.0 * (vec3<f32>(1.0) - rgb) * (1.0 - ov_tex);
    let ov_rgb = mix(ov_dark, ov_light, step(vec3<f32>(0.5), rgb));
    var out_rgb = mix(rgb, ov_rgb, strength * 0.55);

    // 2. Physical paper/canvas valley ambient occlusion & leeward micro-shadow (clearly visible on white!)
    let valley = clamp(1.0 - h, 0.0, 1.0);
    let ao_shade = 1.0 - strength * (0.20 * valley + 0.14 * max(0.0, -bump));
    out_rgb = out_rgb * clamp(ao_shade, 0.45, 1.0);

    // 3. Subtle lit-crest sheen (keeps canvas weave tactile over dark paint without washing out blacks)
    let lit = max(0.0, bump) * (0.35 + 0.65 * h);
    out_rgb = out_rgb + (vec3<f32>(1.0) - out_rgb) * (strength * 0.08 * lit);

    return clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0));
}

fn apply_display_color_passes(rgb_in: vec3<f32>) -> vec3<f32> {
    var out_rgb = clamp(rgb_in, vec3<f32>(0.0), vec3<f32>(1.0));
    let proof_enabled = u.flags0.y != 0u;
    let gamut_warning = u.flags0.z != 0u;
    if (proof_enabled || gamut_warning) {
        let proof_rgb = simulate_cmyk(out_rgb, u.flags0.w);
        if (proof_enabled) {
            out_rgb = proof_rgb;
        }
        if (gamut_warning) {
            let lab_orig = srgb_to_lab(rgb_in);
            let lab_proof = srgb_to_lab(proof_rgb);
            let delta_e = length(lab_orig - lab_proof) / 100.0;
            if (delta_e > 0.05) {
                out_rgb = u.gamut_warning_color.rgb;
            }
        }
    }

    // Live 1-Click Value Check (linear-light Rec.709 / CIE Y perceptual luminance)
    if (u.flags1.x != 0u) {
        let lin_out = srgb_to_linear(out_rgb);
        let lum_lin = dot(lin_out, vec3<f32>(0.2126729, 0.7151522, 0.0721750));
        out_rgb = linear_to_srgb(vec3<f32>(lum_lin));
    }
    return out_rgb;
}

fn bayer_4x4(px: vec2<i32>) -> f32 {
    let x = u32(px.x) & 3u;
    let y = u32(px.y) & 3u;
    let idx = (y << 2u) | x;
    switch idx {
        case 0u:  { return 0.0 / 16.0; }
        case 1u:  { return 8.0 / 16.0; }
        case 2u:  { return 2.0 / 16.0; }
        case 3u:  { return 10.0 / 16.0; }
        case 4u:  { return 12.0 / 16.0; }
        case 5u:  { return 4.0 / 16.0; }
        case 6u:  { return 14.0 / 16.0; }
        case 7u:  { return 6.0 / 16.0; }
        case 8u:  { return 3.0 / 16.0; }
        case 9u:  { return 11.0 / 16.0; }
        case 10u: { return 1.0 / 16.0; }
        case 11u: { return 9.0 / 16.0; }
        case 12u: { return 15.0 / 16.0; }
        case 13u: { return 7.0 / 16.0; }
        case 14u: { return 13.0 / 16.0; }
        default:  { return 5.0 / 16.0; }
    }
}

/// Zero-mean ordered 4×4 Bayer dithering with deterministic explicit 8-bit quantization.
///
/// - Preserves pure `0.0` (black) and `1.0` (white) endpoints cleanly (zero speckle on solid
///   white/black backgrounds).
/// - Uses amplitude `0.875` LSB (`[-0.410, +0.410]` LSB across the 16 Bayer levels) with explicit
///   `floor(v * 255.0 + dither_lsb + 0.5) / 255.0` quantization so:
///   1. Every exact 8-bit solid fill `k / 255.0` (`k in 0..=255`) survives `Rgba16Float` f16
///      round-trip error (`<= 0.0623` LSB) with ZERO ±1 speckle on all 16 Bayer cells and all GPUs.
///   2. Smooth 16-bit gradients dither cleanly across all 16 ordered thresholds with zero banding!
fn dither_channel_8bit(v_in: f32, dither_lsb: f32) -> f32 {
    let v = clamp(v_in, 0.0, 1.0);
    if (v <= 0.0) {
        return 0.0;
    }
    if (v >= 1.0) {
        return 1.0;
    }
    let q = floor(clamp(v * 255.0 + dither_lsb, 0.0, 255.0) + 0.5);
    return q / 255.0;
}

fn apply_bayer_dither_rgb(rgb: vec3<f32>, px: vec2<i32>) -> vec3<f32> {
    let dither_lsb = (bayer_4x4(px) - (7.5 / 16.0)) * 0.875;
    return vec3<f32>(
        dither_channel_8bit(rgb.r, dither_lsb),
        dither_channel_8bit(rgb.g, dither_lsb),
        dither_channel_8bit(rgb.b, dither_lsb),
    );
}

fn sample_scene(frag_pos: vec2<f32>, px_coord: vec2<i32>) -> vec4<f32> {
    let scene_scale = u.scene_info.z;
    if (abs(scene_scale - 1.0) < 0.0005) {
        let scene_max = max(vec2<i32>(0), vec2<i32>(u.scene_info.xy) - vec2<i32>(1));
        return textureLoad(scene_tex, clamp(px_coord, vec2<i32>(0), scene_max), 0);
    }
    let scene_size = max(vec2<f32>(1.0), u.scene_info.xy);
    let tex_dims = max(vec2<f32>(1.0), vec2<f32>(textureDimensions(scene_tex, 0)));
    let scene_pos = clamp(
        frag_pos * scene_scale,
        vec2<f32>(0.5),
        max(vec2<f32>(0.5), scene_size - vec2<f32>(0.5)),
    );
    return textureSampleLevel(scene_tex, scene_sampler, scene_pos / tex_dims, 0.0);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let doc_coord = phys_to_doc(in.pos.xy);
    let safe_zoom = max(0.01, u.zoom);
    let safe_dpr = max(0.05, u.dpr);

    let px_coord = clamp(
        vec2<i32>(in.pos.xy),
        vec2<i32>(0),
        max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
    );
    let scene_premul = sample_scene(in.pos.xy, px_coord);

    // Headless transparent export mode (no pasteboard matte or artboard chrome)
    if (u.flags1.w != 0u) {
        if (scene_premul.a < 0.0005) {
            return vec4<f32>(0.0);
        }
        let rgb = clamp(scene_premul.rgb / scene_premul.a, vec3<f32>(0.0), vec3<f32>(1.0));
        let textured_rgb = apply_canvas_texture_overlay(rgb, doc_coord, 1.0);
        let out_rgb = apply_bayer_dither_rgb(apply_display_color_passes(textured_rgb), px_coord);
        let a = clamp(scene_premul.a, 0.0, 1.0);
        return vec4<f32>(out_rgb * a, a);
    }

    let outside_doc = max(vec2<f32>(0.0), max(-doc_coord, doc_coord - u.doc_size));
    if (outside_doc.x > 0.0 || outside_doc.y > 0.0) {
        if (u.flags1.z != 0u) {
            return vec4<f32>(u.matte_color.rgb, 1.0);
        }
        // Continuous Scroll: neighbor ghost pages project outside the active artboard rect.
        // When ghost slots are active, composite their premultiplied scene pixels over the
        // pasteboard matte (under the border/shadow chrome) so the notebook reads as one
        // continuous page stack. With `ghosts_active == 0` this is a no-op (base = matte).
        var base_rgb = u.matte_color.rgb;
        if (u.ghost_flags.x != 0u && scene_premul.a > 0.0005) {
            let g_a = clamp(scene_premul.a, 0.0, 1.0);
            base_rgb = clamp(
                scene_premul.rgb + u.matte_color.rgb * (1.0 - g_a),
                vec3<f32>(0.0),
                vec3<f32>(1.0),
            );
        }
        if (u.canvas_shadow < 0.5) {
            return vec4<f32>(base_rgb, 1.0);
        }

        let shadow_doc = phys_to_doc(in.pos.xy - vec2<f32>(0.0, 10.0 * safe_dpr));
        let shadow_outside = max(vec2<f32>(0.0), max(-shadow_doc, shadow_doc - u.doc_size));
        let shadow_dist = length(shadow_outside * safe_zoom);
        let shadow_a = 0.55 * exp(-(shadow_dist * shadow_dist) / 520.0) * smoothstep(48.0, 0.0, shadow_dist);
        let shaded = base_rgb * (1.0 - shadow_a);
        return vec4<f32>(apply_bayer_dither_rgb(shaded, px_coord), 1.0);
    }

    // Artboard background: 16px document-space checkerboard or white paper
    var bg_rgb: vec3<f32>;
    if (u.flags0.x != 0u) {
        let check_coord = floor(doc_coord / 16.0);
        let check = abs((check_coord.x + check_coord.y) - 2.0 * floor((check_coord.x + check_coord.y) * 0.5));
        if (check > 0.5) {
            bg_rgb = vec3<f32>(0.157, 0.157, 0.157);
        } else {
            bg_rgb = vec3<f32>(0.125, 0.125, 0.125);
        }
    } else {
        bg_rgb = vec3<f32>(1.0, 1.0, 1.0);
    }

    // Composite premultiplied Rgba16Float artwork over artboard background
    let art_a = clamp(scene_premul.a, 0.0, 1.0);
    let art_rgb = clamp(scene_premul.rgb + bg_rgb * (1.0 - art_a), vec3<f32>(0.0), vec3<f32>(1.0));

    // Apply document-level canvas/paper surface texture overlay strictly above all layers
    let tex_weight = select(1.0, art_a, u.flags0.x != 0u);
    let textured_rgb = apply_canvas_texture_overlay(art_rgb, doc_coord, tex_weight);

    // Apply CMYK Soft Proofing, Gamut Warning, and Live Perceptual Value Check strictly inside artboard
    var out_rgb = apply_display_color_passes(textured_rgb);

    // High-Zoom Pixel Grid (>= 800% zoom, crisp 1px adaptive boundaries)
    if (u.flags1.y != 0u && safe_zoom >= 8.0) {
        let grid_fade = clamp((safe_zoom - 8.0) / 4.0, 0.0, 1.0);
        let frac_px = fract(doc_coord);
        let px_w = 1.0 / max(1.0, safe_zoom * safe_dpr);
        if (frac_px.x < px_w || frac_px.y < px_w) {
            let lum = dot(out_rgb, vec3<f32>(0.299, 0.587, 0.114));
            var grid_col = vec3<f32>(0.82);
            if (lum > 0.5) {
                grid_col = vec3<f32>(0.22);
            }
            out_rgb = mix(out_rgb, grid_col, 0.32 * grid_fade);
        }
    }

    return vec4<f32>(apply_bayer_dither_rgb(out_rgb, px_coord), 1.0);
}

/// Share of the pixel that lies on the canvas, for exports that can see past its edges.
fn canvas_coverage(doc_coord: vec2<f32>) -> f32 {
    if (u.scene_info.w < 0.5) {
        return 1.0;
    }
    let inside = min(doc_coord, u.doc_size - doc_coord) * u.zoom * u.dpr;
    return clamp(min(inside.x, inside.y) + 0.5, 0.0, 1.0);
}

/// GPU Rgba16Float -> straight RGBA8 export/readback fragment entry point.
/// Performs unpremultiplication, display color passes, and full-LSB 4x4 ordered Bayer dithering
/// directly on the GPU so readback transfers 4 B/px (`Rgba8Unorm`) instead of 8 B/px!
@fragment
fn fs_export_rgba8(in: VsOut) -> @location(0) vec4<f32> {
    let doc_coord = phys_to_doc(in.pos.xy);
    let px_coord = clamp(
        vec2<i32>(in.pos.xy),
        vec2<i32>(0),
        max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
    );
    let scene_premul = sample_scene(in.pos.xy, px_coord);
    let coverage = canvas_coverage(doc_coord);

    // Transparent straight-alpha export (PNG with transparency, brush previews, layer thumbnails)
    if (u.flags1.w != 0u) {
        let a = clamp(scene_premul.a, 0.0, 1.0);
        if (a * coverage <= 0.0001) {
            return vec4<f32>(0.0, 0.0, 0.0, 0.0);
        }
        let rgb = clamp(scene_premul.rgb / a, vec3<f32>(0.0), vec3<f32>(1.0));
        let textured_rgb = apply_canvas_texture_overlay(rgb, doc_coord, 1.0);
        let out_rgb = apply_bayer_dither_rgb(apply_display_color_passes(textured_rgb), px_coord);
        return vec4<f32>(out_rgb, a * coverage);
    }

    // Opaque artboard background (white paper or 16px checkerboard)
    var bg_rgb: vec3<f32>;
    if (u.flags0.x != 0u) {
        let check_coord = floor(doc_coord / 16.0);
        let check = abs((check_coord.x + check_coord.y) - 2.0 * floor((check_coord.x + check_coord.y) * 0.5));
        if (check > 0.5) {
            bg_rgb = vec3<f32>(0.157, 0.157, 0.157);
        } else {
            bg_rgb = vec3<f32>(0.125, 0.125, 0.125);
        }
    } else {
        bg_rgb = vec3<f32>(1.0, 1.0, 1.0);
    }

    let art_a = clamp(scene_premul.a, 0.0, 1.0);
    let art_rgb = clamp(scene_premul.rgb + bg_rgb * (1.0 - art_a), vec3<f32>(0.0), vec3<f32>(1.0));
    let tex_weight = select(1.0, art_a, u.flags0.x != 0u);
    let textured_rgb = apply_canvas_texture_overlay(art_rgb, doc_coord, tex_weight);
    let canvas_rgb = apply_display_color_passes(textured_rgb);
    let out_rgb = apply_bayer_dither_rgb(mix(bg_rgb, canvas_rgb, coverage), px_coord);
    return vec4<f32>(out_rgb, 1.0);
}
"#;
