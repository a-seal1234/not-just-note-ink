//! Clip Studio Paint style 1-bit rational-lattice screentone halftone WGSL evaluator.
//!
//! The dots follow what csp-format measured in exports of Clip Studio Paint: a lattice of whole
//! pixels from the canvas origin, and for every pixel the exact share of its cell that is inked
//! before it. A pixel is ink where the density is above that share.
//!
//! `tone_params = [cell_side_x, cell_side_y, angle_rad, density]`; the cell side comes from
//! `tone_maps::rational_basis`. Besides the closed-form spot functions, tones can be driven by
//! rank-equalized threshold maps (see `compositor::tone_maps`):
//! - mode 1: dot-shape cell map (star, heart, flower, …) on the halftone lattice
//! - mode 2: document-space texture map (noise / paper / user texture tones)
//! - mode 3: cell map roughened by a texture, re-uniformized so density stays exact
//!
//! `tone_ext = [offset_x, offset_y, texel_px, texture_mix]`,
//! `tone_ext_flags = [mode, invert_texture, reflect_opacity, white_between_dots]`,
//! `tone_post` holds the steps of `tone_maps::pack_posterize`.
//! The CPU reference is `tone_maps::ToneEvaluator`.

pub const SCREENTONE_WGSL: &str = r#"
fn tone_load_raw(map: texture_2d<f32>, c: vec2<i32>, size: vec2<i32>) -> f32 {
    let w = ((c % size) + size) % size;
    return textureLoad(map, w, 0).r * 255.0;
}

// Periodic bilinear sample of an equalized threshold map at texel-space `t`; returns the
// uniform threshold in (0, 1).
fn tone_sample_map(map: texture_2d<f32>, t: vec2<f32>) -> f32 {
    let size = max(vec2<i32>(textureDimensions(map, 0)), vec2<i32>(1));
    let p = t - vec2<f32>(0.5);
    let p0 = floor(p);
    let f = p - p0;
    let i0 = vec2<i32>(p0);
    let a = tone_load_raw(map, i0, size);
    let b = tone_load_raw(map, i0 + vec2<i32>(1, 0), size);
    let c = tone_load_raw(map, i0 + vec2<i32>(0, 1), size);
    let d = tone_load_raw(map, i0 + vec2<i32>(1, 1), size);
    return (mix(mix(a, b, f.x), mix(c, d, f.x), f.y) + 0.5) / 256.0;
}

// CDF of a*U1 + b*U2 (a + b = 1): maps a mix of two uniform thresholds back to uniform.
fn tone_sum_uniform_cdf(x: f32, a: f32, b: f32) -> f32 {
    let lo = min(a, b);
    let hi = max(max(a, b), 0.0001);
    if (lo < 0.0001) {
        return clamp(x / hi, 0.0, 1.0);
    }
    if (x <= 0.0) {
        return 0.0;
    }
    if (x >= 1.0) {
        return 1.0;
    }
    let two_ab = 2.0 * a * b;
    if (x < lo) {
        return x * x / two_ab;
    }
    if (x < hi) {
        return (x - lo * 0.5) / hi;
    }
    let y = 1.0 - x;
    return 1.0 - y * y / two_ab;
}

// Same as `tone_maps::atan_unit`. The built-in functions may be off by more than a dot can take.
fn tone_atan(x: f32) -> f32 {
    let s = x * x;
    return x * (1.0 + s * (-0.3333314528 + s * (0.1999355085 + s * (-0.1420889944 + s * (0.1065626393
        + s * (-0.0752896400 + s * (0.0429096138 + s * (-0.0161657367 + s * 0.0028662257))))))));
}

// Share of the square [-1, 1]^2 inside a circle around its middle, by squared radius.
fn tone_circle_share(r2_in: f32) -> f32 {
    if (r2_in <= 1.0) {
        return 0.78539816 * r2_in;
    }
    let r2 = min(r2_in, 2.0);
    let x = sqrt(r2 - 1.0);
    return (0.78539816 - tone_atan(x)) * r2 + x;
}

// Same as `tone_maps::TONE_TIE`
const TONE_TIE: f32 = 1e-5;

// Share of the cell inked before the place `p`: 0 in the middle of the dot, 1 at the cell edge.
fn tone_analytic_threshold(shape: u32, p: vec2<f32>) -> f32 {
    let sum = p.x + p.y;
    if (shape == 2u) {
        // Line along the screen angle
        return p.y;
    } else if (shape == 3u) {
        // Lozenge
        return select(1.0 - 0.5 * (2.0 - sum) * (2.0 - sum), 0.5 * sum * sum, sum <= 1.0);
    } else if (shape == 5u) {
        // Square
        let m = max(p.x, p.y);
        return m * m;
    } else if (shape == 4u) {
        // Circles inside the lozenge that halves the cell, round holes outside of it
        let is_dot = sum <= 1.0 + TONE_TIE;
        let q = select(vec2<f32>(1.0) - p, p, is_dot);
        let half_share = 0.5 * tone_circle_share(2.0 * dot(q, q));
        return select(1.0 - half_share, half_share, is_dot);
    } else if (shape == 1u) {
        // Euclidean cosine dot
        let spot = 0.5 + 0.25 * (cos(3.14159265 * p.x) + cos(3.14159265 * p.y));
        let off = min(spot, 1.0 - spot);
        let e = (0.78539816 - sqrt(max(0.0, 0.6168503 - 1.1415926 * off))) / 0.5707963;
        return select(1.0 - 0.5 * e, 0.5 * e, spot >= 0.5);
    }
    // Circle that goes on growing past the cell edge
    return tone_circle_share(dot(p, p));
}

fn tone_wrap(v: i32, n: i32) -> i32 {
    return ((v % n) + n) % n;
}

// Share of the ink that is on the paper before the document pixel `px` gets some.
fn tone_threshold(
    px: vec2<f32>,
    side: vec2<i32>,
    dot_shape: u32,
    angle_rad: f32,
    ext: vec4<f32>,
    ext_flags: vec4<u32>,
    cell_map: texture_2d<f32>,
    tex_map: texture_2d<f32>,
) -> f32 {
    let doc_px = floor(px) + floor(ext.xy);
    let mode = ext_flags.x;

    var t_tex = 0.5;
    if (mode >= 2u) {
        let c = doc_px + vec2<f32>(0.5);
        let cs = cos(angle_rad);
        let sn = sin(angle_rad);
        let rt = vec2<f32>(c.x * cs + c.y * sn, -c.x * sn + c.y * cs) / max(0.05, ext.z);
        t_tex = tone_sample_map(tex_map, rt);
        if (ext_flags.y != 0u) {
            t_tex = 1.0 - t_tex;
        }
        if (mode == 2u) {
            return t_tex;
        }
    }

    // Place of the top-left corner of the pixel in its cell, in whole 1 / denom
    let p = vec2<i32>(doc_px);
    let denom = max(1, side.x * side.x + side.y * side.y);
    let cell = vec2<i32>(
        tone_wrap(p.x * side.x + p.y * side.y, denom),
        tone_wrap(p.y * side.x - p.x * side.y, denom),
    );
    if (mode == 0u) {
        return tone_analytic_threshold(dot_shape, vec2<f32>(abs(2 * cell - vec2<i32>(denom))) / f32(denom));
    }
    let csize = vec2<f32>(textureDimensions(cell_map, 0));
    let t = tone_sample_map(cell_map, vec2<f32>(cell) / f32(denom) * csize);
    if (mode == 3u) {
        let wb = clamp(ext.w, 0.0, 1.0);
        let wa = 1.0 - wb;
        return tone_sum_uniform_cdf(wa * t + wb * t_tex, wa, wb);
    }
    return t;
}

// Share of a pixel the dots cover, for two densities at once.
fn tone_coverage(
    density: vec2<f32>,
    doc_coord: vec2<f32>,
    d_doc_x: vec2<f32>,
    d_doc_y: vec2<f32>,
    side: vec2<i32>,
    dot_shape: u32,
    angle_rad: f32,
    zoom: f32,
    ext: vec4<f32>,
    ext_flags: vec4<u32>,
    cell_map: texture_2d<f32>,
    tex_map: texture_2d<f32>,
) -> vec2<f32> {
    let solid = step(vec2<f32>(0.999), density);
    let is_flat = abs(density - vec2<f32>(0.5)) >= vec2<f32>(0.499);
    if (all(is_flat)) {
        return solid;
    }

    // At 100%+ zoom (and 1:1 GPU export), strictly 1-bit pixels as in CSP: one sample. Below, the
    // mean of the 1-bit pixels under the screen pixel, going over to the plain density where the
    // dots get too small to be told apart
    let is_exact = zoom >= 0.99;
    var cell_px = length(vec2<f32>(side));
    if (ext_flags.x == 2u) {
        // Texture / noise tones: grain size is a few texels.
        cell_px = max(1.5, ext.z * 2.5);
    }
    let footprint = max(length(d_doc_x), length(d_doc_y));
    let moire_blend = select(1.0 - smoothstep(cell_px * 0.35, cell_px * 0.85, footprint), 1.0, is_exact);
    if (moire_blend <= 0.001) {
        return select(density, solid, is_flat);
    }

    // Maps cost up to eight texture reads a sample
    let max_n = select(3, 4, ext_flags.x == 0u);
    let n = select(clamp(i32(ceil(footprint)), 2, max_n), 1, is_exact);
    let count = n * n;
    var inked = vec2<f32>(0.0);
    // The only call: the old shader compiler of DirectX takes seconds for each one more
    for (var i = 0; i < count; i++) {
        let f = (vec2<f32>(f32(i % n), f32(i / n)) + vec2<f32>(0.5)) / f32(n) - vec2<f32>(0.5);
        let at = doc_coord + f.x * d_doc_x + f.y * d_doc_y;
        let t = tone_threshold(at, side, dot_shape, angle_rad, ext, ext_flags, cell_map, tex_map);
        inked += select(vec2<f32>(0.0), vec2<f32>(1.0), density > vec2<f32>(t + TONE_TIE));
    }
    return select(mix(density, inked / f32(count), moire_blend), solid, is_flat);
}

// Applies two posterization steps (from which density, drawn with which density).
fn tone_apply_steps(density: f32, drawn: f32, steps: vec4<f32>) -> f32 {
    let first = select(drawn, steps.y, density >= steps.x);
    return select(first, steps.w, density >= steps.z);
}

fn tone_posterize(density: f32, post: mat4x4<f32>) -> f32 {
    // The first step nobody reaches: posterization is off
    if (post[0].x > 1.0) {
        return density;
    }
    var drawn = tone_apply_steps(density, 0.0, post[0]);
    drawn = tone_apply_steps(density, drawn, post[1]);
    drawn = tone_apply_steps(density, drawn, post[2]);
    return tone_apply_steps(density, drawn, post[3]);
}

fn evaluate_screentone(
    src_color: vec4<f32>,
    doc_coord: vec2<f32>,
    d_doc_x: vec2<f32>,
    d_doc_y: vec2<f32>,
    tone_params: vec4<f32>,
    tone_dot_shape: u32,
    tone_density_type: u32,
    zoom: f32,
    ext: vec4<f32>,
    ext_flags: vec4<u32>,
    post: mat4x4<f32>,
    cell_map: texture_2d<f32>,
    tex_map: texture_2d<f32>,
) -> vec4<f32> {
    if (src_color.a < 0.0039) {
        return vec4<f32>(0.0);
    }

    var density: f32;
    if (tone_density_type == 0u) {
        // Specified density (dedicated CSP tone layer)
        density = clamp(tone_params.w * src_color.a, 0.0, 1.0);
    } else {
        // Density of the image, weighted as in `tone_maps::DARKNESS_WEIGHTS`
        let light = dot(src_color.rgb, vec3<f32>(0.114, 0.299, 0.587));
        density = tone_posterize(clamp((1.0 - light) * src_color.a, 0.0, 1.0), post);
    }

    // White between the dots, where the opacity of the layer covers its place in the pattern
    let has_white = ext_flags.w != 0u && tone_density_type != 0u;
    let densities = vec2<f32>(density, select(density, clamp(src_color.a, 0.0, 1.0), has_white));
    let coverage = tone_coverage(densities, doc_coord, d_doc_x, d_doc_y, vec2<i32>(tone_params.xy), tone_dot_shape, tone_params.z, zoom, ext, ext_flags, cell_map, tex_map);
    let ink = coverage.x;
    // Shows where the tone is: the high bit, and the color in the low ones
    if ((ext_flags.w & 0x80000000u) != 0u) {
        let gaps = src_color.a * (1.0 - ink);
        let area = vec3<f32>((vec3<u32>(ext_flags.w) >> vec3<u32>(16u, 8u, 0u)) & vec3<u32>(255u)) / 255.0;
        return vec4<f32>(area * gaps / max(ink + gaps, 1e-4), ink + gaps);
    }
    if (!has_white) {
        return vec4<f32>(0.0, 0.0, 0.0, ink);
    }
    let alpha = max(coverage.y, ink);
    if (alpha <= 0.0) {
        return vec4<f32>(0.0);
    }
    return vec4<f32>(vec3<f32>(1.0 - ink / alpha), alpha);
}
"#;
