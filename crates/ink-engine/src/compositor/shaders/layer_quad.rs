//! Decoupled `PdfLinked` GPU quad compositor WGSL shader.
//!
//! Renders a layer's transient `Rgba8Unorm` `base` full-page texture and optional
//! higher-resolution viewport `lod` sub-rect texture directly in document space
//! in a single draw call (zero double-blending at partial opacity, zero allocation
//! in `SparseLayerGrid` or the `Rgba16Float` `GpuTilePool`).

use super::blend_modes::BLEND_MODES_WGSL;

pub fn build_layer_quad_shader_wgsl() -> String {
    build_layer_quad_shader_wgsl_impl(true)
}

pub fn build_layer_quad_normal_shader_wgsl() -> String {
    build_layer_quad_shader_wgsl_impl(false)
}

fn build_layer_quad_shader_wgsl_impl(include_blend_modes: bool) -> String {
    let blend_defs = if include_blend_modes {
        BLEND_MODES_WGSL
    } else {
        ""
    };
    let blend_eval_block = if include_blend_modes {
        r#"    let blend_mode = u.flags.z;
    let has_backdrop = u.flags.w;
    if (has_backdrop != 0u && blend_mode != 0u && blend_mode != 12u) {
        let px_coord = clamp(
            vec2<i32>(in.pos.xy),
            vec2<i32>(0),
            max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
        );
        let dst_premul = textureLoad(backdrop_tex, px_coord, 0);
        var cb = vec3<f32>(1.0);
        if (dst_premul.a > 0.0005) {
            cb = clamp(dst_premul.rgb / dst_premul.a, vec3<f32>(0.0), vec3<f32>(1.0));
        }
        let blended = evaluate_blend_mode(cb, cs, blend_mode);
        if (clip_mode == 2u) {
            // Hardware source-atop multiplies output RGB by dst_a, so no src-outside-dst mix.
            cs = blended;
        } else {
            let dst_a = clamp(dst_premul.a, 0.0, 1.0);
            cs = mix(cs, blended, dst_a);
        }
    }"#
    } else {
        ""
    };
    format!(
        r#"
struct LayerQuadUniforms {{
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    opacity: f32,
    // Bounding quad drawn in doc space: [x, y, w, h]
    draw_rect: vec4<f32>,
    // Base full-page quad rect in doc space: [x, y, w, h]
    base_rect: vec4<f32>,
    // High-res LOD viewport sub-rect in doc space: [x, y, w, h]
    lod_rect: vec4<f32>,
    // flags = [has_base, has_lod, blend_mode, has_backdrop]
    flags: vec4<u32>,
    // flags2 = [clip_mode, _pad, _pad, _pad]
    flags2: vec4<u32>,
}};

@group(0) @binding(0) var<uniform> u: LayerQuadUniforms;
@group(0) @binding(1) var base_tex: texture_2d<f32>;
@group(0) @binding(2) var lod_tex: texture_2d<f32>;
@group(0) @binding(3) var backdrop_tex: texture_2d<f32>;
@group(0) @binding(4) var clip_mask_tex: texture_2d<f32>;
@group(0) @binding(5) var linear_sampler: sampler;

struct VsOut {{
    @builtin(position) pos: vec4<f32>,
    @location(0) doc_coord: vec2<f32>,
}};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {{
    var corner: vec2<f32>;
    switch (vid) {{
        case 0u: {{ corner = vec2<f32>(0.0, 0.0); }}
        case 1u: {{ corner = vec2<f32>(1.0, 0.0); }}
        case 2u: {{ corner = vec2<f32>(0.0, 1.0); }}
        case 3u: {{ corner = vec2<f32>(0.0, 1.0); }}
        case 4u: {{ corner = vec2<f32>(1.0, 0.0); }}
        default: {{ corner = vec2<f32>(1.0, 1.0); }}
    }}

    // Exact same camera projection as layer_tile.rs so quad edges lock 1:1 to ink strokes.
    let doc_pos = u.draw_rect.xy + corner * u.draw_rect.zw;
    let centered = (doc_pos - u.doc_size * 0.5) * u.flip;
    let cos_r = cos(u.rotation_rad);
    let sin_r = sin(u.rotation_rad);
    let rotated = vec2<f32>(
        centered.x * cos_r - centered.y * sin_r,
        centered.x * sin_r + centered.y * cos_r,
    );
    let screen_phys = (u.pan_css + rotated * u.zoom) * u.dpr;
    let ndc = vec2<f32>(
        (2.0 * screen_phys.x / max(1.0, u.viewport_size_phys.x)) - 1.0,
        1.0 - (2.0 * screen_phys.y / max(1.0, u.viewport_size_phys.y)),
    );

    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.doc_coord = doc_pos;
    return out;
}}

{blend_defs}

fn in_rect(p: vec2<f32>, r: vec4<f32>) -> bool {{
    return p.x >= r.x && p.y >= r.y && p.x <= (r.x + r.z) && p.y <= (r.y + r.w);
}}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {{
    let has_base = u.flags.x != 0u;
    let has_lod = u.flags.y != 0u;
    let p = in.doc_coord;

    var sampled = vec4<f32>(0.0);
    var hit = false;

    if (has_lod && u.lod_rect.z > 0.0 && u.lod_rect.w > 0.0 && in_rect(p, u.lod_rect)) {{
        let uv = clamp((p - u.lod_rect.xy) / u.lod_rect.zw, vec2<f32>(0.0), vec2<f32>(1.0));
        sampled = textureSampleLevel(lod_tex, linear_sampler, uv, 0.0);
        hit = true;
    }} else if (has_base && u.base_rect.z > 0.0 && u.base_rect.w > 0.0 && in_rect(p, u.base_rect)) {{
        let uv = clamp((p - u.base_rect.xy) / u.base_rect.zw, vec2<f32>(0.0), vec2<f32>(1.0));
        sampled = textureSampleLevel(base_tex, linear_sampler, uv, 0.0);
        hit = true;
    }}

    if (!hit) {{
        discard;
    }}

    var src_a = sampled.a * u.opacity;
    if (src_a < 0.0005) {{
        discard;
    }}

    let clip_mode = u.flags2.x;
    if (clip_mode == 1u) {{
        let px_coord = clamp(
            vec2<i32>(in.pos.xy),
            vec2<i32>(0),
            max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
        );
        let clip_a = textureLoad(clip_mask_tex, px_coord, 0).a;
        src_a *= clamp(clip_a, 0.0, 1.0);
        if (src_a < 0.0005) {{
            discard;
        }}
    }}

    var cs = clamp(sampled.rgb, vec3<f32>(0.0), vec3<f32>(1.0));

{blend_eval_block}

    return vec4<f32>(cs * src_a, src_a);
}}
"#
    )
}
