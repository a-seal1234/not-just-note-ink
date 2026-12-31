//! Camera-projected GPU live stroke rasterizer, sparse GPU stroke tile projector,
//! and full 32-mode in-stack active-layer merger.
//!
//! 1. `SPARSE_STROKE_PROJECT_WGSL`: Projects active `256×256` `Rgba16Float` sparse GPU
//!    stroke tiles from `GpuBrushEngine::active_stroke_atlas()` into `live_stroke_surface`
//!    in a single instanced draw call (zero 8K FBO!).
//! 2. `LIVE_DAB_VIEWPORT_WGSL`: Legacy radial live dab shader retained for Phase 3 tests.
//! 3. `LIVE_STROKE_MERGE_WGSL`: Merges `active_layer_base_surface` + `live_stroke_surface`
//!    in-stack with ALL 32 `CspBrushCombineMode`s (all 28 blend modes + `add`, `behind`,
//!    `clear`, `compare-density`), `brush_opacity`, `is_eraser`, `is_bg_eraser`,
//!    `alpha_locked`, expression color, screentone, layer color tint, and layer mask
//!    so live strokes are 100% WYSIWYG beneath upper layers & blend modes!

use super::blend_modes::BLEND_MODES_WGSL;
use crate::natural_paint::{PIGMENT_STROKE_WGSL, PIGMENT_WGSL};
use super::screentone::SCREENTONE_WGSL;

/// Instanced projector drawing sparse `256×256` `R8Unorm` layer mask tiles from
/// `GpuTilePool::mask_atlas` directly into a viewport-resolution `R8Unorm` mask target.
///
/// Uses `textureLoad` bilinear (or nearest when `u._pad > 0.5`) matching `sample_sparse_mask`
/// in `layer_tile.rs` identically so 4K–8K masks stay razor-sharp with zero pen-down snap!
pub const SPARSE_MASK_PROJECT_WGSL: &str = r#"
struct SparseMaskProjectUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    use_nearest: f32,
};

@group(0) @binding(0) var<uniform> u: SparseMaskProjectUniforms;
@group(0) @binding(1) var mask_atlas: texture_2d_array<f32>;

struct SparseTileInst {
    @location(0) tile_origin_doc: vec2<f32>,
    @location(1) slot_f: f32,
    @location(2) aux_f: f32,
    @location(3) neighbors_cardinal: vec4<i32>, // (L, R, T, B); -1 = default, -2 = clamp-to-self
    @location(4) neighbors_diag: vec4<i32>,     // (TL, TR, BL, BR)
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) @interpolate(flat) slot_i: i32,
    @location(3) @interpolate(flat) mask_default: f32,
    @location(4) @interpolate(flat) neighbors_cardinal: vec4<i32>,
    @location(5) @interpolate(flat) neighbors_diag: vec4<i32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: SparseTileInst) -> VsOut {
    var uv: vec2<f32>;
    switch (vid) {
        case 0u: { uv = vec2<f32>(0.0, 0.0); }
        case 1u: { uv = vec2<f32>(1.0, 0.0); }
        case 2u: { uv = vec2<f32>(0.0, 1.0); }
        case 3u: { uv = vec2<f32>(0.0, 1.0); }
        case 4u: { uv = vec2<f32>(1.0, 0.0); }
        default: { uv = vec2<f32>(1.0, 1.0); }
    }

    let doc_pos = inst.tile_origin_doc + uv * 256.0;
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
    out.uv = uv;
    out.doc_coord = doc_pos;
    out.slot_i = i32(round(inst.slot_f));
    out.mask_default = inst.aux_f;
    out.neighbors_cardinal = inst.neighbors_cardinal;
    out.neighbors_diag = inst.neighbors_diag;
    return out;
}

fn load_mask_texel(
    lx: i32,
    ly: i32,
    slot_c: i32,
    mask_default: f32,
    card: vec4<i32>,
    diag: vec4<i32>,
) -> f32 {
    var enc = slot_c;
    var px = lx;
    var py = ly;
    if (lx < 0) {
        px = lx + 256;
        if (ly < 0) {
            py = ly + 256;
            enc = diag.x; // TL
        } else if (ly >= 256) {
            py = ly - 256;
            enc = diag.z; // BL
        } else {
            enc = card.x; // L
        }
    } else if (lx >= 256) {
        px = lx - 256;
        if (ly < 0) {
            py = ly + 256;
            enc = diag.y; // TR
        } else if (ly >= 256) {
            py = ly - 256;
            enc = diag.w; // BR
        } else {
            enc = card.y; // R
        }
    } else if (ly < 0) {
        py = ly + 256;
        enc = card.z; // T
    } else if (ly >= 256) {
        py = ly - 256;
        enc = card.w; // B
    }

    if (enc == -1) {
        return mask_default;
    }
    if (enc < -1) {
        return textureLoad(
            mask_atlas,
            clamp(vec2<i32>(lx, ly), vec2<i32>(0), vec2<i32>(255)),
            slot_c,
            0,
        ).r;
    }
    return textureLoad(
        mask_atlas,
        clamp(vec2<i32>(px, py), vec2<i32>(0), vec2<i32>(255)),
        enc,
        0,
    ).r;
}

fn sample_mask_bilinear(
    uv: vec2<f32>,
    slot_c: i32,
    mask_default: f32,
    card: vec4<i32>,
    diag: vec4<i32>,
) -> f32 {
    let p = uv * 256.0 - vec2<f32>(0.5);
    let p_floor = floor(p);
    let i0 = vec2<i32>(p_floor);
    let i1 = i0 + vec2<i32>(1, 1);
    let f = clamp(p - p_floor, vec2<f32>(0.0), vec2<f32>(1.0));
    let m00 = load_mask_texel(i0.x, i0.y, slot_c, mask_default, card, diag);
    let m10 = load_mask_texel(i1.x, i0.y, slot_c, mask_default, card, diag);
    let m01 = load_mask_texel(i0.x, i1.y, slot_c, mask_default, card, diag);
    let m11 = load_mask_texel(i1.x, i1.y, slot_c, mask_default, card, diag);
    return mix(mix(m00, m10, f.x), mix(m01, m11, f.x), f.y);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // Compute derivatives in strictly uniform control flow BEFORE any early discard
    let d_uv_x = dpdx(in.uv);
    let d_uv_y = dpdy(in.uv);

    if (
        in.doc_coord.x < 0.0 ||
        in.doc_coord.y < 0.0 ||
        in.doc_coord.x >= u.doc_size.x ||
        in.doc_coord.y >= u.doc_size.y
    ) {
        discard;
    }
    var m: f32;
    if (u.use_nearest > 0.5) {
        let coord = clamp(vec2<i32>(floor(in.uv * 256.0)), vec2<i32>(0), vec2<i32>(255));
        m = textureLoad(mask_atlas, coord, in.slot_i, 0).r;
    } else {
        let texels_per_px = max(length(d_uv_x), length(d_uv_y)) * 256.0;
        if (texels_per_px > 2.2) {
            var acc = 0.0;
            for (var sy: i32 = 0; sy < 4; sy += 1) {
                let fy = (f32(sy) - 1.5) * 0.25;
                for (var sx: i32 = 0; sx < 4; sx += 1) {
                    let fx = (f32(sx) - 1.5) * 0.25;
                    acc += sample_mask_bilinear(
                        in.uv + d_uv_x * fx + d_uv_y * fy,
                        in.slot_i,
                        in.mask_default,
                        in.neighbors_cardinal,
                        in.neighbors_diag,
                    );
                }
            }
            m = acc * 0.0625;
        } else if (texels_per_px > 1.05) {
            let ox = d_uv_x * 0.25;
            let oy = d_uv_y * 0.25;
            m = (
                sample_mask_bilinear(in.uv - ox - oy, in.slot_i, in.mask_default, in.neighbors_cardinal, in.neighbors_diag) +
                sample_mask_bilinear(in.uv + ox - oy, in.slot_i, in.mask_default, in.neighbors_cardinal, in.neighbors_diag) +
                sample_mask_bilinear(in.uv - ox + oy, in.slot_i, in.mask_default, in.neighbors_cardinal, in.neighbors_diag) +
                sample_mask_bilinear(in.uv + ox + oy, in.slot_i, in.mask_default, in.neighbors_cardinal, in.neighbors_diag)
            ) * 0.25;
        } else {
            m = sample_mask_bilinear(in.uv, in.slot_i, in.mask_default, in.neighbors_cardinal, in.neighbors_diag);
        }
    }
    return vec4<f32>(m, 0.0, 0.0, 1.0);
}
"#;

/// Instanced projector drawing active `256×256` `Rgba16Float` (premultiplied or straight) sparse GPU
/// stroke tiles into the viewport `live_stroke_surface` with exact camera transform, cross-tile
/// neighbor filtering, nearest parity (`zoom >= 4.0` / Mono / Tone), and 2×2 SSAA at `zoom < 0.5`.
///
/// The stroke pool is paged: `//__STROKE_ATLAS_PAGES__` is replaced with the page bindings
/// (page 0 at binding 1, pages 1.. at 16..) and `stroke_atlas_load` by
/// [`sparse_stroke_project_wgsl`].
pub const SPARSE_STROKE_PROJECT_WGSL: &str = r#"
struct SparseStrokeProjectUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    // Packed flags: bit 0 = premultiply_straight, bit 1 = use_nearest,
    // bit 2 = binarize_mono (direct-replace tiles of a zoomed-out Monochrome layer),
    // bit 3 = single_page (one unpaged atlas: `slot` is the array layer itself).
    flags_f: f32,
};

@group(0) @binding(0) var<uniform> u: SparseStrokeProjectUniforms;
//__STROKE_ATLAS_PAGES__
@group(0) @binding(2) var stroke_sampler: sampler;

struct SparseTileInst {
    @location(0) tile_origin_doc: vec2<f32>,
    @location(1) slot_f: f32,
    @location(2) aux_f: f32,                    // Monochrome threshold (0..1) for `binarize_mono`
    @location(3) neighbors_cardinal: vec4<i32>, // (L, R, T, B); -1 = empty, -2 = clamp-to-self
    @location(4) neighbors_diag: vec4<i32>,     // (TL, TR, BL, BR)
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) @interpolate(flat) slot_i: i32,
    @location(3) @interpolate(flat) neighbors_cardinal: vec4<i32>,
    @location(4) @interpolate(flat) neighbors_diag: vec4<i32>,
    @location(5) @interpolate(flat) mono_thresh: f32,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: SparseTileInst) -> VsOut {
    var uv: vec2<f32>;
    switch (vid) {
        case 0u: { uv = vec2<f32>(0.0, 0.0); }
        case 1u: { uv = vec2<f32>(1.0, 0.0); }
        case 2u: { uv = vec2<f32>(0.0, 1.0); }
        case 3u: { uv = vec2<f32>(0.0, 1.0); }
        case 4u: { uv = vec2<f32>(1.0, 0.0); }
        default: { uv = vec2<f32>(1.0, 1.0); }
    }

    let doc_pos = inst.tile_origin_doc + uv * 256.0;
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
    out.uv = uv;
    out.doc_coord = doc_pos;
    out.slot_i = i32(round(inst.slot_f));
    out.neighbors_cardinal = inst.neighbors_cardinal;
    out.neighbors_diag = inst.neighbors_diag;
    out.mono_thresh = inst.aux_f;
    return out;
}

// Same as `binarize_mono_bw` in `layer_tile.rs`: straight texel -> premultiplied black / white /
// transparent, so touched direct-replace tiles of a Monochrome layer filter exactly like the
// untouched tiles drawn by `render_layer_raw_tiles`.
fn binarize_mono_bw(c: vec4<f32>, thresh: f32) -> vec4<f32> {
    if (c.a < 0.5) {
        return vec4<f32>(0.0);
    }
    let lum = dot(c.rgb, vec3<f32>(0.299, 0.587, 0.114));
    if (lum < thresh) {
        return vec4<f32>(0.0, 0.0, 0.0, 1.0);
    }
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
}

fn load_stroke_texel_premul(
    lx: i32,
    ly: i32,
    slot_c: i32,
    card: vec4<i32>,
    diag: vec4<i32>,
    premul_straight: bool,
    binarize_mono: bool,
    mono_thresh: f32,
    single_page: bool,
) -> vec4<f32> {
    var enc = slot_c;
    var px = lx;
    var py = ly;
    if (lx < 0) {
        px = lx + 256;
        if (ly < 0) {
            py = ly + 256;
            enc = diag.x; // TL
        } else if (ly >= 256) {
            py = ly - 256;
            enc = diag.z; // BL
        } else {
            enc = card.x; // L
        }
    } else if (lx >= 256) {
        px = lx - 256;
        if (ly < 0) {
            py = ly + 256;
            enc = diag.y; // TR
        } else if (ly >= 256) {
            py = ly - 256;
            enc = diag.w; // BR
        } else {
            enc = card.y; // R
        }
    } else if (ly < 0) {
        py = ly + 256;
        enc = card.z; // T
    } else if (ly >= 256) {
        py = ly - 256;
        enc = card.w; // B
    }

    if (enc == -1) {
        return vec4<f32>(0.0);
    }
    // `-2`: clamp to this tile's own edge texel.
    let clamp_self = enc < -1;
    let slot = select(enc, slot_c, clamp_self);
    let xy = select(vec2<i32>(px, py), vec2<i32>(lx, ly), clamp_self);
    // The ONLY paged-pool fetch site of the fragment stage: every texel goes through here from
    // inside the (dynamic) tap loop below, so the page `switch` is emitted once instead of once
    // per unrolled bilinear tap (which made FXC spend seconds compiling this pipeline).
    let cxy = clamp(xy, vec2<i32>(0), vec2<i32>(255));
    var c: vec4<f32>;
    if (single_page) {
        // Natural Paint / Color Mixing pool: one array that can grow past 256 layers, so the
        // slot must not be split into `page << 8 | layer` (slot 256+ would hit a dummy page).
        c = textureLoad(stroke_atlas_p0, cxy, slot, 0);
    } else {
        c = stroke_atlas_load(cxy, slot);
    }
    if (premul_straight) {
        if (binarize_mono) {
            return binarize_mono_bw(c, mono_thresh);
        }
        let a = clamp(c.a, 0.0, 1.0);
        return vec4<f32>(clamp(c.rgb, vec3<f32>(0.0), vec3<f32>(1.0)) * a, a);
    }
    return c;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // Compute derivatives in strictly uniform control flow BEFORE any early discard
    let d_uv_x = dpdx(in.uv);
    let d_uv_y = dpdy(in.uv);

    if (
        in.doc_coord.x < 0.0 ||
        in.doc_coord.y < 0.0 ||
        in.doc_coord.x >= u.doc_size.x ||
        in.doc_coord.y >= u.doc_size.y
    ) {
        discard;
    }

    let flags = u32(round(max(0.0, u.flags_f)));
    let premul_straight = (flags & 1u) != 0u;
    let use_nearest = (flags & 2u) != 0u;
    let binarize_mono = (flags & 4u) != 0u;
    let single_page = (flags & 8u) != 0u;

    var px: vec4<f32>;
    if (use_nearest) {
        let coord = clamp(vec2<i32>(floor(in.uv * 256.0)), vec2<i32>(0), vec2<i32>(255));
        px = load_stroke_texel_premul(
            coord.x,
            coord.y,
            in.slot_i,
            in.neighbors_cardinal,
            in.neighbors_diag,
            premul_straight,
            binarize_mono,
            in.mono_thresh,
            single_page,
        );
    } else {
        // n×n subpixel supersampling of a cross-tile bilinear filter: 4×4 when zoomed far out,
        // 2×2 when minifying (stroke_atlas is always LOD 0!), 1×1 otherwise — matches committed
        // `layer_tile.rs` LOD filtering so pen-up never pops or shimmers! Sample `s` sits at
        // `(s - (n - 1) / 2) / n` texels-per-pixel along each screen axis.
        let texels_per_px = max(length(d_uv_x), length(d_uv_y)) * 256.0;
        var n = 1;
        if (texels_per_px > 2.2) {
            n = 4;
        } else if (texels_per_px > 1.05 || u.zoom < 0.5) {
            n = 2;
        }
        let half_span = f32(n - 1) * 0.5;
        let inv_n = 1.0 / f32(n);
        var acc = vec4<f32>(0.0);
        let taps = n * n * 4;
        for (var i = 0; i < taps; i += 1) {
            let s = i >> 2u;
            let tap = i & 3;
            let sx = s % n;
            let sy = s / n;
            let fx = (f32(sx) - half_span) * inv_n;
            let fy = (f32(sy) - half_span) * inv_n;
            let uv = in.uv + d_uv_x * fx + d_uv_y * fy;
            let p = uv * 256.0 - vec2<f32>(0.5);
            let p_floor = floor(p);
            let f = clamp(p - p_floor, vec2<f32>(0.0), vec2<f32>(1.0));
            let dx = tap & 1;
            let dy = tap >> 1u;
            let w = select(1.0 - f.x, f.x, dx == 1) * select(1.0 - f.y, f.y, dy == 1);
            let t = vec2<i32>(p_floor) + vec2<i32>(dx, dy);
            acc += w * load_stroke_texel_premul(
                t.x,
                t.y,
                in.slot_i,
                in.neighbors_cardinal,
                in.neighbors_diag,
                premul_straight,
                binarize_mono,
                in.mono_thresh,
                single_page,
            );
        }
        px = acc * (inv_n * inv_n);
    }

    if (!premul_straight && px.a <= 0.0005) {
        discard;
    }
    return px;
}
"#;

pub const LIVE_DAB_VIEWPORT_WGSL: &str = r#"
struct LiveDabUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    _pad: f32,
};

@group(0) @binding(0) var<uniform> u: LiveDabUniforms;

struct DabInstance {
    @location(0) center_doc: vec2<f32>,
    @location(1) radius_doc: f32,
    @location(2) hardness: f32,
    @location(3) color_rgba: vec4<f32>,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) local_doc: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) radius_doc: f32,
    @location(3) hardness: f32,
    @location(4) color_rgba: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: DabInstance) -> VsOut {
    var corner: vec2<f32>;
    switch (vid) {
        case 0u: { corner = vec2<f32>(-1.0, -1.0); }
        case 1u: { corner = vec2<f32>( 1.0, -1.0); }
        case 2u: { corner = vec2<f32>(-1.0,  1.0); }
        case 3u: { corner = vec2<f32>(-1.0,  1.0); }
        case 4u: { corner = vec2<f32>( 1.0, -1.0); }
        default: { corner = vec2<f32>( 1.0,  1.0); }
    }

    let extent = inst.radius_doc + max(1.5, 1.5 / max(0.05, u.zoom));
    let local_doc = corner * extent;
    let doc_pos = inst.center_doc + local_doc;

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
    out.local_doc = local_doc;
    out.doc_coord = doc_pos;
    out.radius_doc = inst.radius_doc;
    out.hardness = inst.hardness;
    out.color_rgba = inst.color_rgba;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    if (
        in.doc_coord.x < 0.0 ||
        in.doc_coord.y < 0.0 ||
        in.doc_coord.x > u.doc_size.x ||
        in.doc_coord.y > u.doc_size.y
    ) {
        discard;
    }

    let dist = length(in.local_doc);
    let r = max(0.35, in.radius_doc);
    if (dist > r + 1.0) {
        discard;
    }

    let h = clamp(in.hardness, 0.0, 1.0);
    let inner_r = r * h * 0.96;
    let aa_edge = max(0.75, r - inner_r);
    let falloff = 1.0 - smoothstep(max(0.0, r - aa_edge), r + 0.5, dist);
    let alpha = clamp(in.color_rgba.a * falloff, 0.0, 1.0);
    if (alpha < 0.002) {
        discard;
    }
    return vec4<f32>(in.color_rgba.rgb * alpha, alpha);
}
"#;

pub fn build_live_stroke_merge_wgsl() -> String {
    format!(
        r#"
struct LiveStrokeMergeUniforms {{
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    layer_opacity: f32,
    // flags0 = [is_eraser, alpha_locked, mask_enabled, combine_mode]
    flags0: vec4<u32>,
    // expr_flags = [expression_mode, mono_express_black, mono_express_white, layer_color_enabled]
    expr_flags: vec4<u32>,
    // tone_flags = [tone_enabled, tone_dot_shape, tone_density_type, is_bg_eraser]
    tone_flags: vec4<u32>,
    // tone_params = [cell_side_x, cell_side_y, tone_angle_rad, tone_density]
    tone_params: vec4<f32>,
    layer_color_and_mono: vec4<f32>,
    layer_sub_color: vec4<f32>,
    // brush_params = [bg_r, bg_g, bg_b, brush_opacity]
    brush_params: vec4<f32>,
    // tone_ext = [offset_x, offset_y, texel_px, texture_mix]
    tone_ext: vec4<f32>,
    // tone_ext_flags = [map_mode, invert_texture, reflect_opacity, white_between_dots]
    tone_ext_flags: vec4<u32>,
    // pigment = [strength, _, _, _]
    pigment: vec4<f32>,
    // Posterization steps, see `tone_maps::pack_posterize`
    tone_post: mat4x4<f32>,
}};

@group(0) @binding(0) var<uniform> u: LiveStrokeMergeUniforms;
@group(0) @binding(1) var base_layer_tex: texture_2d<f32>;
@group(0) @binding(2) var stroke_tex: texture_2d<f32>;
@group(0) @binding(3) var doc_mask_tex: texture_2d<f32>;
@group(0) @binding(4) var linear_sampler: sampler;
@group(0) @binding(5) var sel_vp_mask_tex: texture_2d<f32>;
@group(0) @binding(6) var tone_cell_map: texture_2d<f32>;
@group(0) @binding(7) var tone_tex_map: texture_2d<f32>;

struct VsOut {{
    @builtin(position) pos: vec4<f32>,
    @location(0) doc_coord: vec2<f32>,
}};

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

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {{
    let x = f32((vid << 1u) & 2u);
    let y = f32(vid & 2u);
    let phys = vec2<f32>(x, y) * u.viewport_size_phys;
    var out: VsOut;
    out.pos = vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
    out.doc_coord = phys_to_doc(phys);
    return out;
}}

{BLEND_MODES_WGSL}

{SCREENTONE_WGSL}

{PIGMENT_WGSL}
{PIGMENT_STROKE_WGSL}

// Fused live-stroke composite (`fs_fused`): BelowCache + merged active layer + AboveCache
// written straight into FinalScene in one pass. Group 1 is only bound by that pipeline.
struct FusedCompositeUniforms {{
    // [layer_blend_code, above_blend_code, flags (bit0 has_below, bit1 has_above), _]
    modes: vec4<u32>,
    // [unit_opacity, _, _, _]
    params: vec4<f32>,
}};
@group(1) @binding(0) var<uniform> fu: FusedCompositeUniforms;
@group(1) @binding(1) var below_tex: texture_2d<f32>;
@group(1) @binding(2) var above_tex: texture_2d<f32>;

/// Premultiplied source-over of `src_premul * opacity` onto `dst` with blend mode `mode`,
/// matching the blit shader followed by `PREMULTIPLIED_ALPHA_BLENDING`.
fn fused_blend_over(dst: vec4<f32>, src_premul: vec4<f32>, mode: u32, opacity: f32) -> vec4<f32> {{
    let src_a = src_premul.a * opacity;
    if (src_a < 0.0005) {{
        return dst;
    }}
    var cs = vec3<f32>(0.0);
    if (src_premul.a > 0.0005) {{
        cs = clamp(src_premul.rgb / src_premul.a, vec3<f32>(0.0), vec3<f32>(1.0));
    }}
    if (mode != 0u && mode != 12u) {{
        var cb = vec3<f32>(1.0);
        if (dst.a > 0.0005) {{
            cb = clamp(dst.rgb / dst.a, vec3<f32>(0.0), vec3<f32>(1.0));
        }}
        let blended = evaluate_blend_mode(cb, cs, mode);
        cs = mix(cs, blended, clamp(dst.a, 0.0, 1.0));
    }}
    return vec4<f32>(cs * src_a, src_a) + dst * (1.0 - src_a);
}}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {{
    return merge_live_premul(in);
}}

@fragment
fn fs_fused(in: VsOut) -> @location(0) vec4<f32> {{
    let layer_premul = merge_live_premul(in);
    let px = clamp(
        vec2<i32>(in.pos.xy),
        vec2<i32>(0),
        max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
    );
    var out = vec4<f32>(0.0);
    if ((fu.modes.z & 1u) != 0u) {{
        out = textureLoad(below_tex, px, 0);
    }}
    out = fused_blend_over(out, layer_premul, fu.modes.x, fu.params.x);
    if ((fu.modes.z & 2u) != 0u) {{
        out = fused_blend_over(out, textureLoad(above_tex, px, 0), fu.modes.y, 1.0);
    }}
    return out;
}}

fn merge_live_premul(in: VsOut) -> vec4<f32> {{
    let d_doc_x = dpdx(in.doc_coord);
    let d_doc_y = dpdy(in.doc_coord);

    let px_coord = clamp(
        vec2<i32>(in.pos.xy),
        vec2<i32>(0),
        max(vec2<i32>(0), vec2<i32>(u.viewport_size_phys) - vec2<i32>(1)),
    );

    let base_premul = textureLoad(base_layer_tex, px_coord, 0);
    let stroke_raw = textureLoad(stroke_tex, px_coord, 0);
    var sel_a = 1.0;
    if (u.layer_sub_color.w > 0.5) {{
        let sel_dims = vec2<i32>(textureDimensions(sel_vp_mask_tex, 0));
        let sel_px = clamp(
            vec2<i32>(in.pos.xy * u.layer_sub_color.w),
            vec2<i32>(0),
            max(vec2<i32>(0), sel_dims - vec2<i32>(1)),
        );
        sel_a = textureLoad(sel_vp_mask_tex, sel_px, 0).r;
    }}
    let brush_opacity = clamp(u.brush_params.w, 0.0, 1.0);
    let stroke_a = clamp(stroke_raw.a * brush_opacity * sel_a, 0.0, 1.0);

    var merged_premul = base_premul;
    let combine_mode = u.flags0.w;
    let is_eraser = u.flags0.x != 0u || combine_mode == 30u;
    let alpha_locked = u.flags0.y != 0u;
    let is_bg_eraser = u.tone_flags.w != 0u;

    let expr_mode = u.expr_flags.x;
    let crisp_mono = (u.zoom >= 0.99) && ((u.zoom * u.dpr) >= 0.99);

    if (combine_mode == 33u) {{
        // Live Layer Mask editing mode: keep layer RGB artwork intact and modulate mask alpha below!
        merged_premul = base_premul;
    }} else if (combine_mode == 32u) {{
        // Phase 5 Direct Layer Replacement mode (Natural Paint & Color Mixing):
        // `stroke_tex` already holds Base + Mixed Stroke in premultiplied Rgba16Float!
        merged_premul = stroke_raw;
    }} else if (stroke_a > 0.0005) {{
        var src_rgb = select(
            vec3<f32>(0.0),
            clamp(stroke_raw.rgb / max(1e-5, stroke_raw.a), vec3<f32>(0.0), vec3<f32>(1.0)),
            stroke_raw.a > 0.0005,
        );
        if (expr_mode == 2u && !crisp_mono) {{
            let s_lum = dot(src_rgb, vec3<f32>(0.299, 0.587, 0.114));
            src_rgb = select(vec3<f32>(1.0), vec3<f32>(0.0), s_lum < u.layer_color_and_mono.w);
        }}
        let dst_a = clamp(base_premul.a, 0.0, 1.0);
        let dst_rgb = select(
            vec3<f32>(0.0),
            clamp(base_premul.rgb / max(1e-5, dst_a), vec3<f32>(0.0), vec3<f32>(1.0)),
            dst_a > 0.0005,
        );

        if (is_bg_eraser) {{
            var bg_rgb = u.brush_params.xyz;
            if (expr_mode == 2u && !crisp_mono) {{
                let bg_lum = dot(bg_rgb, vec3<f32>(0.299, 0.587, 0.114));
                bg_rgb = select(vec3<f32>(1.0), vec3<f32>(0.0), bg_lum < u.layer_color_and_mono.w);
            }}
            if (alpha_locked) {{
                if (dst_a > 0.0005) {{
                    let out_rgb = mix(dst_rgb, bg_rgb, stroke_a);
                    merged_premul = vec4<f32>(out_rgb * dst_a, dst_a);
                }}
            }} else {{
                let out_a = clamp(stroke_a + dst_a * (1.0 - stroke_a), 0.0, 1.0);
                merged_premul = vec4<f32>(bg_rgb * stroke_a + base_premul.rgb * (1.0 - stroke_a), out_a);
            }}
        }} else if (is_eraser) {{
            if (!alpha_locked) {{
                let keep = clamp(1.0 - stroke_a, 0.0, 1.0);
                merged_premul = base_premul * keep;
            }}
        }} else if (merges_as_pigment(combine_mode, dst_a, u.pigment.x)) {{
            let mixed = merge_pigment_stroke(
                dst_rgb, dst_a, src_rgb, stroke_a, combine_mode, alpha_locked, u.pigment.x);
            merged_premul = vec4<f32>(mixed.rgb * mixed.a, mixed.a);
        }} else if (combine_mode == 29u) {{
            // Behind (destination-over)
            if (!alpha_locked) {{
                let inv_da = 1.0 - dst_a;
                let out_a = clamp(dst_a + stroke_a * inv_da, 0.0, 1.0);
                merged_premul = vec4<f32>(base_premul.rgb + src_rgb * stroke_a * inv_da, out_a);
            }}
        }} else if (combine_mode == 31u) {{
            // Compare Density (matches Wave 1 TILE_COMMIT_COMPUTE_WGSL Porter-Duff RGB blend!)
            let target_a = select(max(dst_a, stroke_a), dst_a, alpha_locked);
            if (target_a > 0.0005) {{
                let over_a = stroke_a + dst_a * (1.0 - stroke_a);
                let blend_t = select(stroke_a / max(1e-5, over_a), stroke_a, alpha_locked);
                let out_rgb = mix(dst_rgb, src_rgb, clamp(blend_t, 0.0, 1.0));
                merged_premul = vec4<f32>(out_rgb * target_a, target_a);
            }}
        }} else if (combine_mode == 28u) {{
            // Add
            let out_a = select(clamp(stroke_a + dst_a * (1.0 - stroke_a), 0.0, 1.0), dst_a, alpha_locked);
            let add_rgb = clamp(base_premul.rgb + src_rgb * stroke_a, vec3<f32>(0.0), vec3<f32>(out_a));
            merged_premul = vec4<f32>(add_rgb, out_a);
        }} else {{
            let blended_rgb = select(
                evaluate_blend_mode(dst_rgb, src_rgb, combine_mode),
                src_rgb,
                combine_mode == 0u || dst_a <= 0.0005,
            );
            if (alpha_locked) {{
                if (dst_a > 0.0005) {{
                    let out_rgb = mix(dst_rgb, blended_rgb, stroke_a);
                    merged_premul = vec4<f32>(out_rgb * dst_a, dst_a);
                }}
            }} else {{
                let out_a = clamp(stroke_a + dst_a * (1.0 - stroke_a), 0.0, 1.0);
                let premul =
                    blended_rgb * (stroke_a * dst_a)
                    + src_rgb * (stroke_a * (1.0 - dst_a))
                    + dst_rgb * (dst_a * (1.0 - stroke_a));
                merged_premul = vec4<f32>(premul, out_a);
            }}
        }}
    }}

    if (merged_premul.a < 0.0005) {{
        return vec4<f32>(0.0);
    }}

    var final_color = vec4<f32>(
        clamp(merged_premul.rgb / merged_premul.a, vec3<f32>(0.0), vec3<f32>(1.0)),
        clamp(merged_premul.a, 0.0, 1.0),
    );

    // Apply expression color (0: color, 1: gray, 2: monochrome)
    if (expr_mode == 1u) {{
        let g_lum = dot(final_color.rgb, vec3<f32>(0.299, 0.587, 0.114));
        final_color = vec4<f32>(vec3<f32>(g_lum), final_color.a);
    }} else if (expr_mode == 2u) {{
        let m_lum = clamp(dot(final_color.rgb, vec3<f32>(0.299, 0.587, 0.114)), 0.0, 1.0);
        let exp_black = u.expr_flags.y != 0u;
        let exp_white = u.expr_flags.z != 0u;
        if (crisp_mono) {{
            let mono_alpha = step(0.5, final_color.a);
            if (m_lum < u.layer_color_and_mono.w) {{
                if (exp_black) {{
                    final_color = vec4<f32>(0.0, 0.0, 0.0, mono_alpha);
                }} else {{
                    return vec4<f32>(0.0);
                }}
            }} else {{
                if (exp_white) {{
                    final_color = vec4<f32>(1.0, 1.0, 1.0, mono_alpha);
                }} else {{
                    return vec4<f32>(0.0);
                }}
            }}
        }} else {{
            // Zoomed out: match `layer_tile.rs` smooth area-averaged monochrome expression
            // so pen-down / live drawing / pen-up have zero stair-stepping or visual pop!
            if (exp_black && exp_white) {{
                final_color = vec4<f32>(vec3<f32>(m_lum), final_color.a);
            }} else if (exp_black) {{
                final_color = vec4<f32>(0.0, 0.0, 0.0, final_color.a * (1.0 - m_lum));
            }} else if (exp_white) {{
                final_color = vec4<f32>(1.0, 1.0, 1.0, final_color.a * m_lum);
            }} else {{
                return vec4<f32>(0.0);
            }}
        }}
    }}

    var mask_a = 1.0;
    if (u.flags0.z != 0u) {{
        let mask_uv = clamp(in.pos.xy / max(vec2<f32>(1.0), u.viewport_size_phys), vec2<f32>(0.0), vec2<f32>(1.0));
        mask_a = textureSampleLevel(doc_mask_tex, linear_sampler, mask_uv, 0.0).r;
    }}
    if (combine_mode == 33u && stroke_a > 0.0005) {{
        let stroke_lum = select(
            0.0,
            clamp(stroke_raw.r / max(1e-5, stroke_raw.a), 0.0, 1.0),
            stroke_raw.a > 0.0005,
        );
        mask_a = mix(mask_a, stroke_lum, stroke_a);
    }}

    if (u.tone_flags.x != 0u) {{
        let reflect_opacity = u.tone_ext_flags.z != 0u;
        if (reflect_opacity) {{
            final_color.a *= mask_a * u.layer_opacity;
        }} else {{
            final_color.a *= mask_a;
        }}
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
        if (!reflect_opacity) {{
            final_color.a *= u.layer_opacity;
        }}
        if (u.expr_flags.w != 0u) {{
            let lum = dot(final_color.rgb, vec3<f32>(0.299, 0.587, 0.114));
            final_color = vec4<f32>(mix(u.layer_color_and_mono.rgb, u.layer_sub_color.rgb, lum), final_color.a);
        }}
    }} else {{
        if (u.expr_flags.w != 0u) {{
            let lum = dot(final_color.rgb, vec3<f32>(0.299, 0.587, 0.114));
            final_color = vec4<f32>(mix(u.layer_color_and_mono.rgb, u.layer_sub_color.rgb, lum), final_color.a);
        }}
        final_color.a *= mask_a * u.layer_opacity;
    }}

    if (final_color.a < 0.0005) {{
        return vec4<f32>(0.0);
    }}
    return vec4<f32>(final_color.rgb * final_color.a, final_color.a);
}}
"#
    )
}

/// [`SPARSE_STROKE_PROJECT_WGSL`] with the paged stroke pool bindings filled in.
pub fn sparse_stroke_project_wgsl() -> String {
    SPARSE_STROKE_PROJECT_WGSL.replace(
        "//__STROKE_ATLAS_PAGES__",
        &crate::brush::stroke_pages::paged_pool_wgsl("stroke_atlas", 0, 1, 16),
    )
}
