//! Instanced `Rgba16Float` `Texture2DArray` tile compositor WGSL shader.
//!
//! Renders an entire layer's visible frustum tiles in a single instanced draw call directly
//! from `GpuTilePool`'s `Rgba16Float` tile array and `R8Unorm` sparse mask array, evaluating:
//! - Exact 2D camera affine transform (pan, zoom, rotation, flipX, flipY, dpr)
//! - Halo-free premultiplied bilinear sampling of straight-alpha `Rgba16Float` tiles
//! - CSP Expression Color (`color` / `gray` / `monochrome` with threshold & black/white toggles)
//! - CSP Screentones (`circle` / `euclidean` / `line` / `diamond`, specified vs image density)
//! - Two-tone Layer Color tint (`layerColor` + `layerSubColor`)
//! - Sparse `R8Unorm` mask tiles (LOD 0) OR cached full-doc `R8Unorm` mask (LOD 1..3)
//! - Continuous-alpha clipping mask (`clip_mask_tex`) for `clipped: true` sibling chains
//! - All 28 blend modes (`0..=27`) against the `Rgba16Float` ping-pong backdrop

use super::blend_modes::BLEND_MODES_WGSL;
use super::screentone::SCREENTONE_WGSL;

pub fn build_layer_tile_shader_wgsl() -> String {
    build_layer_tile_shader_wgsl_impl(true)
}

/// Fast-path instanced tile compositor shader for `BlendMode::Normal` without screentone
/// (~95% of all layers and 100% of blank startup canvases). Compiles ~8x faster in DX12 FXC
/// and uses far fewer fragment VGPRs than the full 28-blend-mode + screentone ubershader.
pub fn build_layer_tile_normal_shader_wgsl() -> String {
    build_layer_tile_shader_wgsl_impl(false)
}

fn build_layer_tile_shader_wgsl_impl(include_blend_and_tone: bool) -> String {
    let blend_defs = if include_blend_and_tone {
        BLEND_MODES_WGSL
    } else {
        ""
    };
    let screentone_defs = if include_blend_and_tone {
        SCREENTONE_WGSL
    } else {
        ""
    };
    let tone_and_tint_block = if include_blend_and_tone {
        r#"    // Screentone halftone & Layer Color tint ordering matching coreShaders.ts
    if (u.tone_flags.x != 0u) {
        // CSP "Reflect layer opacity": opacity shrinks dots (on) or fades them (off).
        let reflect_opacity = u.tone_ext_flags.z != 0u;
        if (reflect_opacity) {
            final_color.a *= mask_alpha * u.layer_opacity;
        } else {
            final_color.a *= mask_alpha;
        }
        final_color = evaluate_screentone(
            final_color,
            in.doc_coord,
            d_doc_x,
            d_doc_y,
            u.tone_params,
            u.tone_flags.y,
            u.tone_flags.z,
            u.zoom,
            u.tone_ext,
            u.tone_ext_flags,
            u.tone_post,
            tone_cell_map,
            tone_tex_map,
        );
        if (!reflect_opacity) {
            final_color.a *= u.layer_opacity;
        }
        if (u.expr_flags.w != 0u) {
            final_color = apply_layer_tint(final_color);
        }
    } else {
        if (u.expr_flags.w != 0u) {
            final_color = apply_layer_tint(final_color);
        }
        final_color.a *= mask_alpha * u.layer_opacity;
    }"#
    } else {
        r#"    if (u.expr_flags.w != 0u) {
        final_color = apply_layer_tint(final_color);
    }
    final_color.a *= mask_alpha * u.layer_opacity;"#
    };
    let blend_eval_block = if include_blend_and_tone {
        r#"    let blend_mode = u.flags0.x;
    let has_backdrop = u.flags0.y;
    if (has_backdrop != 0u && blend_mode != 0u && blend_mode != 12u) {
        let px_coord = clamp(
            vec2<i32>(in.pos.xy),
            vec2<i32>(0),
            max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
        );
        let dst_premul = textureLoad(backdrop_tex, px_coord, 0);
        var cb = vec3<f32>(1.0);
        if (dst_premul.a > 0.001) {
            cb = clamp(dst_premul.rgb / dst_premul.a, vec3<f32>(0.0), vec3<f32>(1.0));
        }
        let cs = clamp(final_color.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
        let blended = evaluate_blend_mode(cb, cs, blend_mode);
        if (clip_mode == 2u) {
            // Hardware source-atop multiplies output RGB by dst_a, so no src-outside-dst mix!
            final_color = vec4<f32>(blended, final_color.a);
        } else {
            let dst_a = clamp(dst_premul.a, 0.0, 1.0);
            final_color = vec4<f32>(mix(cs, blended, dst_a), final_color.a);
        }
    }"#
    } else {
        ""
    };
    let d_doc_derivs = if include_blend_and_tone {
        "    let d_doc_x = dpdx(in.doc_coord);\n    let d_doc_y = dpdy(in.doc_coord);\n"
    } else {
        ""
    };
    format!(
        r#"
struct LayerTileUniforms {{
    // Row 0: viewport & document dimensions
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    // Row 1: camera transform
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    // Row 2: flip, dpr, layer_opacity
    flip: vec2<f32>,
    dpr: f32,
    layer_opacity: f32,
    // Row 3: flags0 = [blend_mode, has_backdrop, clip_enabled, mask_mode]
    //   mask_mode: 0 = none, 1 = sparse tile mask_atlas, 2 = full-doc doc_mask_tex
    flags0: vec4<u32>,
    // Row 4: expr_flags = [expression_mode, mono_express_black, mono_express_white, layer_color_enabled]
    //   expression_mode: 0 = color, 1 = gray, 2 = monochrome
    expr_flags: vec4<u32>,
    // Row 5: tone_flags = [tone_enabled, tone_dot_shape, tone_density_type, nearest_filter]
    tone_flags: vec4<u32>,
    // Row 6: tone_params = [cell_side_x, cell_side_y, tone_angle_rad, tone_density]
    tone_params: vec4<f32>,
    // Row 7: layer_color (rgb) + mono_threshold (w, 0..1)
    layer_color_and_mono: vec4<f32>,
    // Row 8: layer_sub_color (rgb) + is_lod0 (w > 0.5 when sampling LOD 0 source tiles)
    layer_sub_color: vec4<f32>,
    // Row 9: tone_ext = [offset_x, offset_y, texel_px, texture_mix]
    tone_ext: vec4<f32>,
    // Row 10: tone_ext_flags = [map_mode, invert_texture, reflect_opacity, white_between_dots]
    tone_ext_flags: vec4<u32>,
    // Rows 11-14: posterization steps, see `tone_maps::pack_posterize`
    tone_post: mat4x4<f32>,
}};

@group(0) @binding(0) var<uniform> u: LayerTileUniforms;
@group(0) @binding(1) var tile_atlas: texture_2d_array<f32>;
@group(0) @binding(2) var mask_atlas: texture_2d_array<f32>;
@group(0) @binding(3) var backdrop_tex: texture_2d<f32>;
@group(0) @binding(4) var clip_mask_tex: texture_2d<f32>;
@group(0) @binding(5) var doc_mask_tex: texture_2d<f32>;
@group(0) @binding(6) var linear_sampler: sampler;
@group(0) @binding(7) var tone_cell_map: texture_2d<f32>;
@group(0) @binding(8) var tone_tex_map: texture_2d<f32>;

struct TileInstance {{
    @location(0) tile_origin_doc: vec2<f32>,
    @location(1) tile_size_doc: vec2<f32>,
    @location(2) atlas_slice: i32,
    @location(3) mask_slice: i32,
    @location(4) mask_default: f32,
    @location(5) _pad: f32,
    // Adjacent tile atlas slices for seamless cross-tile bilinear / supersampled filtering:
    //   >= 0: resident neighbor atlas slice
    //   -1  : genuinely empty in-bounds sparse neighbor tile (samples as transparent vec4(0.0))
    //   -2  : document border or off-frustum neighbor (clamps cleanly to center tile edge)
    @location(6) neighbors_cardinal: vec4<i32>, // (L, R, T, B)
    @location(7) neighbors_diag: vec4<i32>,     // (TL, TR, BL, BR)
    @location(8) mask_neighbors_cardinal: vec4<i32>, // (L, R, T, B); -1 = mask_default, -2 = clamp
    @location(9) mask_neighbors_diag: vec4<i32>,     // (TL, TR, BL, BR)
}};

struct VsOut {{
    @builtin(position) pos: vec4<f32>,
    @location(0) tex_uv: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) @interpolate(flat) atlas_slice: i32,
    @location(3) @interpolate(flat) mask_slice: i32,
    @location(4) @interpolate(flat) mask_default: f32,
    @location(5) @interpolate(flat) neighbors_cardinal: vec4<i32>,
    @location(6) @interpolate(flat) neighbors_diag: vec4<i32>,
    @location(7) @interpolate(flat) mask_neighbors_cardinal: vec4<i32>,
    @location(8) @interpolate(flat) mask_neighbors_diag: vec4<i32>,
}};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: TileInstance) -> VsOut {{
    var corner: vec2<f32>;
    switch (vid) {{
        case 0u: {{ corner = vec2<f32>(0.0, 0.0); }}
        case 1u: {{ corner = vec2<f32>(1.0, 0.0); }}
        case 2u: {{ corner = vec2<f32>(0.0, 1.0); }}
        case 3u: {{ corner = vec2<f32>(0.0, 1.0); }}
        case 4u: {{ corner = vec2<f32>(1.0, 0.0); }}
        default: {{ corner = vec2<f32>(1.0, 1.0); }}
    }}

    let doc_pos = inst.tile_origin_doc + corner * inst.tile_size_doc;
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
    out.tex_uv = corner;
    out.doc_coord = doc_pos;
    out.atlas_slice = inst.atlas_slice;
    out.mask_slice = inst.mask_slice;
    out.mask_default = inst.mask_default;
    out.neighbors_cardinal = inst.neighbors_cardinal;
    out.neighbors_diag = inst.neighbors_diag;
    out.mask_neighbors_cardinal = inst.mask_neighbors_cardinal;
    out.mask_neighbors_diag = inst.mask_neighbors_diag;
    return out;
}}

{blend_defs}

{screentone_defs}

fn load_tile_texel_with_neighbors(
    lx: i32,
    ly: i32,
    slot_c: i32,
    card: vec4<i32>,
    diag: vec4<i32>,
) -> vec4<f32> {{
    var enc = slot_c;
    var px = lx;
    var py = ly;
    if (lx < 0) {{
        px = lx + 256;
        if (ly < 0) {{
            py = ly + 256;
            enc = diag.x; // TL
        }} else if (ly >= 256) {{
            py = ly - 256;
            enc = diag.z; // BL
        }} else {{
            enc = card.x; // L
        }}
    }} else if (lx >= 256) {{
        px = lx - 256;
        if (ly < 0) {{
            py = ly + 256;
            enc = diag.y; // TR
        }} else if (ly >= 256) {{
            py = ly - 256;
            enc = diag.w; // BR
        }} else {{
            enc = card.y; // R
        }}
    }} else if (ly < 0) {{
        py = ly + 256;
        enc = card.z; // T
    }} else if (ly >= 256) {{
        py = ly - 256;
        enc = card.w; // B
    }}

    if (enc == -1) {{
        return vec4<f32>(0.0);
    }}
    if (enc < -1) {{
        // Document border or off-frustum fallback: clamp cleanly to center tile edge
        return textureLoad(
            tile_atlas,
            clamp(vec2<i32>(lx, ly), vec2<i32>(0), vec2<i32>(255)),
            slot_c,
            0,
        );
    }}
    return textureLoad(
        tile_atlas,
        clamp(vec2<i32>(px, py), vec2<i32>(0), vec2<i32>(255)),
        enc,
        0,
    );
}}

fn binarize_mono_bw(c: vec4<f32>, thresh: f32) -> vec4<f32> {{
    if (c.a < 0.5) {{
        return vec4<f32>(0.0);
    }}
    let lum = dot(c.rgb, vec3<f32>(0.299, 0.587, 0.114));
    if (lum < thresh) {{
        return vec4<f32>(0.0, 0.0, 0.0, 1.0);
    }}
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
}}

fn texel_to_premul(c: vec4<f32>, binarize_mono: bool, mono_thresh: f32) -> vec4<f32> {{
    if (binarize_mono) {{
        return binarize_mono_bw(c, mono_thresh);
    }}
    return vec4<f32>(c.rgb * c.a, c.a);
}}

fn sample_tile_bilinear_premul(
    uv: vec2<f32>,
    slot_c: i32,
    card: vec4<i32>,
    diag: vec4<i32>,
    binarize_mono: bool,
    mono_thresh: f32,
) -> vec4<f32> {{
    // Halo-free premultiplied 2x2 bilinear interpolation seamlessly crossing tile boundaries
    let p = uv * 256.0 - vec2<f32>(0.5);
    let p_floor = floor(p);
    let i0 = vec2<i32>(p_floor);
    let i1 = i0 + vec2<i32>(1, 1);
    let f = clamp(p - p_floor, vec2<f32>(0.0), vec2<f32>(1.0));

    let c00 = load_tile_texel_with_neighbors(i0.x, i0.y, slot_c, card, diag);
    let c10 = load_tile_texel_with_neighbors(i1.x, i0.y, slot_c, card, diag);
    let c01 = load_tile_texel_with_neighbors(i0.x, i1.y, slot_c, card, diag);
    let c11 = load_tile_texel_with_neighbors(i1.x, i1.y, slot_c, card, diag);

    let p00 = texel_to_premul(c00, binarize_mono, mono_thresh);
    let p10 = texel_to_premul(c10, binarize_mono, mono_thresh);
    let p01 = texel_to_premul(c01, binarize_mono, mono_thresh);
    let p11 = texel_to_premul(c11, binarize_mono, mono_thresh);

    let top = mix(p00, p10, f.x);
    let bot = mix(p01, p11, f.x);
    return mix(top, bot, f.y);
}}

fn sample_tile_straight(
    uv: vec2<f32>,
    d_uv_x: vec2<f32>,
    d_uv_y: vec2<f32>,
    slice: i32,
    card: vec4<i32>,
    diag: vec4<i32>,
    use_nearest: bool,
    binarize_mono: bool,
    mono_thresh: f32,
) -> vec4<f32> {{
    if (slice < 0) {{
        return vec4<f32>(0.0);
    }}
    if (use_nearest) {{
        let coord = clamp(vec2<i32>(floor(uv * 256.0)), vec2<i32>(0), vec2<i32>(255));
        let c = textureLoad(tile_atlas, coord, slice, 0);
        if (binarize_mono) {{
            return binarize_mono_bw(c, mono_thresh);
        }}
        return c;
    }}

    // When zoomed out between LOD levels (1.05..2+ tile texels per physical pixel),
    // 2x2 (or 4x4 beyond LOD 3) subpixel supersampling eliminates thin-line breaks, cuts,
    // and shimmering across both color and 1-bit monochrome artwork.
    // A single runtime-bounded loop avoids 21x FXC static loop unrolling of `load_tile_texel_with_neighbors`
    // (cutting DX12 HLSL compile time by ~10x while sampling the exact same 1x1 / 2x2 / 4x4 coordinates).
    let texels_per_px = max(length(d_uv_x), length(d_uv_y)) * 256.0;
    let grid_n = select(select(1, 2, texels_per_px > 1.05), 4, texels_per_px > 2.2);
    let total = grid_n * grid_n;
    let inv_n = 1.0 / f32(grid_n);
    let half_span = -0.5 + 0.5 * inv_n;
    var acc = vec4<f32>(0.0);
    for (var idx: i32 = 0; idx < total; idx += 1) {{
        let sy = idx / grid_n;
        let sx = idx - sy * grid_n;
        let fx = half_span + f32(sx) * inv_n;
        let fy = half_span + f32(sy) * inv_n;
        acc += sample_tile_bilinear_premul(
            uv + d_uv_x * fx + d_uv_y * fy,
            slice,
            card,
            diag,
            binarize_mono,
            mono_thresh,
        );
    }}
    let premul = acc * (inv_n * inv_n);

    if (premul.a <= 0.0001) {{
        return vec4<f32>(0.0);
    }}
    return vec4<f32>(
        clamp(premul.rgb / premul.a, vec3<f32>(0.0), vec3<f32>(1.0)),
        clamp(premul.a, 0.0, 1.0),
    );
}}

fn load_mask_texel_with_neighbors(
    lx: i32,
    ly: i32,
    slot_c: i32,
    mask_default: f32,
    card: vec4<i32>,
    diag: vec4<i32>,
) -> f32 {{
    var enc = slot_c;
    var px = lx;
    var py = ly;
    if (lx < 0) {{
        px = lx + 256;
        if (ly < 0) {{
            py = ly + 256;
            enc = diag.x; // TL
        }} else if (ly >= 256) {{
            py = ly - 256;
            enc = diag.z; // BL
        }} else {{
            enc = card.x; // L
        }}
    }} else if (lx >= 256) {{
        px = lx - 256;
        if (ly < 0) {{
            py = ly + 256;
            enc = diag.y; // TR
        }} else if (ly >= 256) {{
            py = ly - 256;
            enc = diag.w; // BR
        }} else {{
            enc = card.y; // R
        }}
    }} else if (ly < 0) {{
        py = ly + 256;
        enc = card.z; // T
    }} else if (ly >= 256) {{
        py = ly - 256;
        enc = card.w; // B
    }}

    if (enc == -1) {{
        return mask_default;
    }}
    if (enc < -1) {{
        if (slot_c < 0) {{
            return mask_default;
        }}
        return textureLoad(
            mask_atlas,
            clamp(vec2<i32>(lx, ly), vec2<i32>(0), vec2<i32>(255)),
            slot_c,
            0,
        ).r;
    }}
    return textureLoad(
        mask_atlas,
        clamp(vec2<i32>(px, py), vec2<i32>(0), vec2<i32>(255)),
        enc,
        0,
    ).r;
}}

fn sample_sparse_mask(
    uv: vec2<f32>,
    d_uv_x: vec2<f32>,
    d_uv_y: vec2<f32>,
    mask_slice: i32,
    mask_default: f32,
    card: vec4<i32>,
    diag: vec4<i32>,
    use_nearest: bool,
) -> f32 {{
    if (use_nearest) {{
        if (mask_slice < 0) {{
            return mask_default;
        }}
        let coord = clamp(vec2<i32>(floor(uv * 256.0)), vec2<i32>(0), vec2<i32>(255));
        return textureLoad(mask_atlas, coord, mask_slice, 0).r;
    }}
    // Same supersampling grid as the layer colour (`sample_tile_straight`) and the stand-alone mask
    // projection: hard mask edges would otherwise stair-step and shimmer below 100% zoom.
    let texels_per_px = max(length(d_uv_x), length(d_uv_y)) * 256.0;
    let grid_n = select(select(1, 2, texels_per_px > 1.05), 4, texels_per_px > 2.2);
    let total = grid_n * grid_n;
    let inv_n = 1.0 / f32(grid_n);
    let half_span = -0.5 + 0.5 * inv_n;
    var acc = 0.0;
    for (var idx: i32 = 0; idx < total; idx += 1) {{
        let sy = idx / grid_n;
        let sx = idx - sy * grid_n;
        let tap_uv = uv
            + d_uv_x * (half_span + f32(sx) * inv_n)
            + d_uv_y * (half_span + f32(sy) * inv_n);
        let p = tap_uv * 256.0 - vec2<f32>(0.5);
        let p_floor = floor(p);
        let i0 = vec2<i32>(p_floor);
        let i1 = i0 + vec2<i32>(1, 1);
        let f = clamp(p - p_floor, vec2<f32>(0.0), vec2<f32>(1.0));
        let m00 = load_mask_texel_with_neighbors(i0.x, i0.y, mask_slice, mask_default, card, diag);
        let m10 = load_mask_texel_with_neighbors(i1.x, i0.y, mask_slice, mask_default, card, diag);
        let m01 = load_mask_texel_with_neighbors(i0.x, i1.y, mask_slice, mask_default, card, diag);
        let m11 = load_mask_texel_with_neighbors(i1.x, i1.y, mask_slice, mask_default, card, diag);
        acc += mix(mix(m00, m10, f.x), mix(m01, m11, f.x), f.y);
    }}
    return acc * (inv_n * inv_n);
}}

fn apply_layer_tint(color: vec4<f32>) -> vec4<f32> {{
    if (u.expr_flags.w == 0u) {{
        return color;
    }}
    let lum = dot(color.rgb, vec3<f32>(0.299, 0.587, 0.114));
    let tinted = mix(u.layer_color_and_mono.rgb, u.layer_sub_color.rgb, lum);
    return vec4<f32>(tinted, color.a);
}}

fn evaluate_mask_alpha(
    in: VsOut,
    d_uv_x: vec2<f32>,
    d_uv_y: vec2<f32>,
    use_nearest: bool,
) -> f32 {{
    let mask_mode = u.flags0.w;
    if (mask_mode == 1u) {{
        return sample_sparse_mask(
            in.tex_uv,
            d_uv_x,
            d_uv_y,
            in.mask_slice,
            in.mask_default,
            in.mask_neighbors_cardinal,
            in.mask_neighbors_diag,
            use_nearest,
        );
    }} else if (mask_mode == 2u) {{
        let mask_uv = clamp(in.pos.xy / max(vec2<f32>(1.0), u.viewport_size_phys), vec2<f32>(0.0), vec2<f32>(1.0));
        return textureSampleLevel(doc_mask_tex, linear_sampler, mask_uv, 0.0).r;
    }}
    return 1.0;
}}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {{
    // Compute derivatives in strictly uniform control flow BEFORE any early discard
{d_doc_derivs}    let d_uv_x = dpdx(in.tex_uv);
    let d_uv_y = dpdy(in.tex_uv);

    if (
        in.doc_coord.x < 0.0 ||
        in.doc_coord.y < 0.0 ||
        in.doc_coord.x > u.doc_size.x ||
        in.doc_coord.y > u.doc_size.y
    ) {{
        discard;
    }}

    let use_nearest = u.tone_flags.w != 0u;
    let expr_mode = u.expr_flags.x;
    let is_lod0 = u.layer_sub_color.w > 0.5;
    let binarize_mono = (expr_mode == 2u) && is_lod0;
    var final_color = sample_tile_straight(
        in.tex_uv,
        d_uv_x,
        d_uv_y,
        in.atlas_slice,
        in.neighbors_cardinal,
        in.neighbors_diag,
        use_nearest,
        binarize_mono,
        u.layer_color_and_mono.w,
    );
    if (final_color.a < 0.002) {{
        discard;
    }}

    // CSP Expression Color (0: color, 1: gray, 2: monochrome)
    if (expr_mode == 1u) {{
        let g_lum = dot(final_color.rgb, vec3<f32>(0.299, 0.587, 0.114));
        final_color = vec4<f32>(vec3<f32>(g_lum), final_color.a);
    }} else if (expr_mode == 2u) {{
        // Source texels are binarized to transparent / black(0) / white(1) BEFORE filtering
        // (per-texel here at LOD 0, and during LOD 0 -> LOD 1 compute mipmap generation for
        // LOD 1..3). Thus `m_lum = w / (b + w)` and `a = (b + w) / N`:
        // - At >= 100% zoom (`use_nearest`, LOD 0): `m_lum` is strictly 0 or 1 and `a` is 1.
        // - Below 100% zoom: black/white/transparent coverages blend smoothly with zero
        //   post-filter stair-stepping or vanishing thin lines!
        let m_lum = clamp(dot(final_color.rgb, vec3<f32>(0.299, 0.587, 0.114)), 0.0, 1.0);
        let exp_black = u.expr_flags.y != 0u;
        let exp_white = u.expr_flags.z != 0u;
        if (exp_black && exp_white) {{
            final_color = vec4<f32>(vec3<f32>(m_lum), final_color.a);
        }} else if (exp_black) {{
            final_color = vec4<f32>(0.0, 0.0, 0.0, final_color.a * (1.0 - m_lum));
        }} else if (exp_white) {{
            final_color = vec4<f32>(1.0, 1.0, 1.0, final_color.a * m_lum);
        }} else {{
            discard;
        }}
        if (final_color.a < 0.002) {{
            discard;
        }}
    }}

    let mask_alpha = evaluate_mask_alpha(in, d_uv_x, d_uv_y, use_nearest);

{tone_and_tint_block}

    // Continuous-alpha clip mask (flags0.z == 1u: comic frame mask; 2u: hardware source-atop)
    let clip_mode = u.flags0.z;
    if (clip_mode == 1u) {{
        let px_coord = clamp(
            vec2<i32>(in.pos.xy),
            vec2<i32>(0),
            max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
        );
        let clip_a = textureLoad(clip_mask_tex, px_coord, 0).a;
        final_color.a *= clamp(clip_a, 0.0, 1.0);
    }}

    if (final_color.a < 0.002) {{
        discard;
    }}

{blend_eval_block}

    return vec4<f32>(final_color.rgb * final_color.a, final_color.a);
}}
"#
    )
}
