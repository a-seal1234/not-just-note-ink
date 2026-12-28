//! Non-destructive Adjustment Layer WGSL shader (`curves`, `levels`, `gradient-map`, `color-balance`).
//!
//! - Mode 0 (`curves`, `levels`): per-channel 256×1 RGBA8 LUT lookup
//! - Mode 1 (`gradient-map`): BT.601 luminance 256×1 RGBA8 LUT lookup
//! - Mode 2 (`color-balance`): exact analytic shadows/midtones/highlights shifts + `preserveLuminosity`
//! - Mode 3 (`hue-saturation`): HSL shift, mode 4 (`binarization`): BT.601 luminance threshold
//! - Mode 5 (`posterization`): per-channel LUT lookup without blending between two entries
//! - Honors all 28 `layer.meta.blend_mode`s on adjustment output.

use super::blend_modes::BLEND_MODES_WGSL;

pub fn build_adjustment_shader_wgsl() -> String {
    format!(
        r#"
struct AdjustmentUniforms {{
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    opacity: f32,
    // flags = [adj_mode (0: per-channel LUT, 1: gradient-map, 2: color-balance, 3: hue-saturation, 4: binarization, 5: posterization), mask_enabled, clip_enabled, preserve_luminosity]
    flags: vec4<u32>,
    // Color balance [-100..100] shifts packed as xyz. Mode 3 keeps its hue (turns), saturation and
    // luminosity (-1..1) in cb_shadows, mode 4 its threshold (0..255) in cb_shadows.x
    cb_shadows: vec4<f32>,
    cb_midtones: vec4<f32>,
    cb_highlights: vec4<f32>,
    // blend_flags = [blend_mode, 0, 0, 0]
    blend_flags: vec4<u32>,
}};

@group(0) @binding(0) var<uniform> u: AdjustmentUniforms;
@group(0) @binding(1) var backdrop_tex: texture_2d<f32>;
@group(0) @binding(2) var lut_tex: texture_2d<f32>;
@group(0) @binding(3) var doc_mask_tex: texture_2d<f32>;
@group(0) @binding(4) var clip_mask_tex: texture_2d<f32>;
@group(0) @binding(5) var linear_sampler: sampler;

struct VsOut {{
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
}};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {{
    let x = f32((vid << 1u) & 2u);
    let y = f32(vid & 2u);
    var out: VsOut;
    out.uv = vec2<f32>(x, y);
    out.pos = vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
    return out;
}}

{BLEND_MODES_WGSL}

fn phys_to_doc(phys: vec2<f32>) -> vec2<f32> {{
    let safe_dpr = max(0.05, u.dpr);
    let safe_zoom = max(0.0001, u.zoom);
    let css = phys / safe_dpr;
    let rel = (css - u.pan_css) / safe_zoom;
    let c = cos(u.rotation_rad);
    let s = sin(u.rotation_rad);
    let unrot = vec2<f32>(
        rel.x * c + rel.y * s,
        -rel.x * s + rel.y * c,
    );
    return unrot * u.flip + u.doc_size * 0.5;
}}

fn sample_lut_u(val: f32) -> f32 {{
    return (clamp(val, 0.0, 1.0) * 255.0 + 0.5) / 256.0;
}}

// Corrections with hard steps work on 8-bit values, like the CPU renderer
fn to_8bit(rgb: vec3<f32>) -> vec3<f32> {{
    return floor(rgb * 255.0 + 0.5);
}}

fn evaluate_color_balance(rgb: vec3<f32>) -> vec3<f32> {{
    let lum = dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
    let w_shad = pow(max(0.0, 1.0 - lum * 2.0), 2.0);
    let w_high = pow(max(0.0, lum * 2.0 - 1.0), 2.0);
    let w_mid = max(0.0, 1.0 - w_shad - w_high);

    let delta = (u.cb_shadows.rgb * w_shad + u.cb_midtones.rgb * w_mid + u.cb_highlights.rgb * w_high)
        * (1.28 / 255.0);
    var out_rgb = clamp(rgb + delta, vec3<f32>(0.0), vec3<f32>(1.0));

    if (u.flags.w != 0u) {{
        let new_lum = dot(out_rgb, vec3<f32>(0.299, 0.587, 0.114));
        if (new_lum > 0.0001) {{
            out_rgb = clamp(out_rgb * (lum / new_lum), vec3<f32>(0.0), vec3<f32>(1.0));
        }}
    }}
    return out_rgb;
}}

fn hue_to_channel(p: f32, q: f32, turn: f32) -> f32 {{
    let t = fract(turn);
    if (t < 1.0 / 6.0) {{ return p + (q - p) * 6.0 * t; }}
    if (t < 0.5) {{ return q; }}
    if (t < 2.0 / 3.0) {{ return p + (q - p) * (2.0 / 3.0 - t) * 6.0; }}
    return p;
}}

fn shift_toward_one(v: f32, d: f32) -> f32 {{
    return clamp(select(v * (1.0 + d), v + (1.0 - v) * d, d >= 0.0), 0.0, 1.0);
}}

// Same steps as `hue_saturation_pixel` in tools/filters.rs
fn evaluate_hue_saturation(rgb: vec3<f32>, shift: vec3<f32>) -> vec3<f32> {{
    let hi = max(rgb.r, max(rgb.g, rgb.b));
    let lo = min(rgb.r, min(rgb.g, rgb.b));
    let d = hi - lo;
    let l0 = 0.5 * (hi + lo);
    let l = shift_toward_one(l0, shift.z);
    // Grays keep no hue; half an 8-bit step hides the rounding of the backdrop
    if (d < 0.002) {{ return vec3<f32>(l); }}
    let s0 = select(d / max(hi + lo, 0.000001), d / max(2.0 - hi - lo, 0.000001), l0 > 0.5);
    var h: f32;
    if (rgb.r >= hi) {{
        h = (rgb.g - rgb.b) / d;
    }} else if (rgb.g >= hi) {{
        h = (rgb.b - rgb.r) / d + 2.0;
    }} else {{
        h = (rgb.r - rgb.g) / d + 4.0;
    }}
    h = h / 6.0 + shift.x;
    let s = shift_toward_one(s0, shift.y);
    let q = select(l + s - l * s, l * (1.0 + s), l < 0.5);
    let p = 2.0 * l - q;
    return vec3<f32>(
        hue_to_channel(p, q, h + 1.0 / 3.0),
        hue_to_channel(p, q, h),
        hue_to_channel(p, q, h - 1.0 / 3.0),
    );
}}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {{
    let px_coord = clamp(
        vec2<i32>(in.pos.xy),
        vec2<i32>(0),
        max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
    );
    let base_color = textureLoad(backdrop_tex, px_coord, 0);
    if (base_color.a < 0.0005) {{
        return base_color;
    }}

    let doc_coord = phys_to_doc(in.pos.xy);
    if (
        doc_coord.x < 0.0 ||
        doc_coord.y < 0.0 ||
        doc_coord.x > u.doc_size.x ||
        doc_coord.y > u.doc_size.y
    ) {{
        return base_color;
    }}

    let unpremult = clamp(base_color.rgb / max(0.0005, base_color.a), vec3<f32>(0.0), vec3<f32>(1.0));
    var adjusted: vec3<f32>;

    if (u.flags.x == 1u) {{
        // Gradient map: map BT.601 luminance to 256x1 RGBA LUT
        let lum = dot(unpremult, vec3<f32>(0.299, 0.587, 0.114));
        adjusted = textureSampleLevel(lut_tex, linear_sampler, vec2<f32>(sample_lut_u(lum), 0.5), 0.0).rgb;
    }} else if (u.flags.x == 2u) {{
        // Analytic Color Balance (shadows/midtones/highlights + optional preserveLuminosity)
        adjusted = evaluate_color_balance(unpremult);
    }} else if (u.flags.x == 3u) {{
        adjusted = evaluate_hue_saturation(unpremult, u.cb_shadows.xyz);
    }} else if (u.flags.x == 4u) {{
        // Same whole numbers as `binarize_pixel` in tools/filters.rs
        let lum = dot(to_8bit(unpremult), vec3<f32>(299.0, 587.0, 114.0));
        adjusted = vec3<f32>(select(0.0, 1.0, lum >= u.cb_shadows.x * 1000.0));
    }} else if (u.flags.x == 5u) {{
        let i = vec3<i32>(to_8bit(unpremult));
        adjusted = vec3<f32>(
            textureLoad(lut_tex, vec2<i32>(i.r, 0), 0).r,
            textureLoad(lut_tex, vec2<i32>(i.g, 0), 0).g,
            textureLoad(lut_tex, vec2<i32>(i.b, 0), 0).b,
        );
    }} else {{
        // Curves / Levels: per-channel LUT lookup
        let r = textureSampleLevel(lut_tex, linear_sampler, vec2<f32>(sample_lut_u(unpremult.r), 0.5), 0.0).r;
        let g = textureSampleLevel(lut_tex, linear_sampler, vec2<f32>(sample_lut_u(unpremult.g), 0.5), 0.0).g;
        let b = textureSampleLevel(lut_tex, linear_sampler, vec2<f32>(sample_lut_u(unpremult.b), 0.5), 0.0).b;
        adjusted = vec3<f32>(r, g, b);
    }}

    let blend_mode = u.blend_flags.x;
    if (blend_mode != 0u && blend_mode != 12u) {{
        adjusted = evaluate_blend_mode(unpremult, adjusted, blend_mode);
    }}

    var mask_factor = clamp(u.opacity, 0.0, 1.0);
    if (u.flags.y != 0u) {{
        let mask_uv = clamp(in.pos.xy / max(vec2<f32>(1.0), u.viewport_size_phys), vec2<f32>(0.0), vec2<f32>(1.0));
        let mask_val = textureSampleLevel(doc_mask_tex, linear_sampler, mask_uv, 0.0).r;
        mask_factor *= mask_val;
    }}
    if (u.flags.z != 0u) {{
        let clip_a = textureLoad(clip_mask_tex, px_coord, 0).a;
        mask_factor *= clamp(clip_a, 0.0, 1.0);
    }}

    let final_rgb = mix(unpremult, adjusted, mask_factor);
    return vec4<f32>(final_rgb * base_color.a, base_color.a);
}}
"#
    )
}
