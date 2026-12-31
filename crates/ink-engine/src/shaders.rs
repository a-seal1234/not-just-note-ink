//! WGSL shaders for the Phase 1 wgpu (DX12) engine:
//! 1. Viewport compositor (canvas matte, 16px document-space checkerboard, document texture composite).
//! 2. Instanced GPU brush dab rasterizer (soft/hard anti-aliased circular dabs).
//! 3. Analytic SDF dual-tone GPU brush outline cursor ring.

pub const VIEWPORT_SHADER_WGSL: &str = r#"
struct ViewportUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    show_checkerboard: u32,
    matte_color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: ViewportUniforms;
@group(0) @binding(1) var doc_tex: texture_2d<f32>;
@group(0) @binding(2) var doc_sampler_linear: sampler;
@group(0) @binding(3) var doc_sampler_nearest: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    // Fullscreen triangle covering NDC [-1, 1] x [-1, 1]
    let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
    let y = 1.0 - f32(vid & 2u) * 2.0;
    var out: VsOut;
    out.pos = vec4<f32>(x, y, 0.0, 1.0);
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

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // in.pos.xy is in physical swapchain pixel centers (top-left origin)
    let doc_coord = phys_to_doc(in.pos.xy);
    let safe_zoom = max(0.01, u.zoom);

    // Distance outside [0, doc_size] in document pixels
    let outside_doc = max(vec2<f32>(0.0), max(-doc_coord, doc_coord - u.doc_size));
    if (outside_doc.x > 0.0 || outside_doc.y > 0.0) {
        return vec4<f32>(u.matte_color.rgb, 1.0);
    }

    // Artboard background: 16px document-space checkerboard or crisp white paper
    var bg_rgb: vec3<f32>;
    if (u.show_checkerboard != 0u) {
        let check_coord = floor(doc_coord / 16.0);
        let check = abs((check_coord.x + check_coord.y) - 2.0 * floor((check_coord.x + check_coord.y) * 0.5));
        bg_rgb = select(vec3<f32>(0.125), vec3<f32>(0.157), check > 0.5);
    } else {
        bg_rgb = vec3<f32>(1.0, 1.0, 1.0);
    }

    let uv = clamp(doc_coord / max(vec2<f32>(1.0), u.doc_size), vec2<f32>(0.0), vec2<f32>(1.0));
    let sample_linear = textureSample(doc_tex, doc_sampler_linear, uv);
    let sample_nearest = textureSample(doc_tex, doc_sampler_nearest, uv);
    // Use crisp nearest-neighbor pixel grid when zoomed in >= 400% (manga/pixel precision)
    let layer_premul = select(sample_linear, sample_nearest, safe_zoom >= 4.0);

    // Premultiplied source-over onto opaque artboard background
    let out_rgb = clamp(layer_premul.rgb + bg_rgb * (1.0 - layer_premul.a), vec3<f32>(0.0), vec3<f32>(1.0));
    return vec4<f32>(out_rgb, 1.0);
}
"#;

pub const DAB_SHADER_WGSL: &str = r#"
struct DabUniforms {
    doc_size: vec2<f32>,
    _pad: vec2<f32>,
};

@group(0) @binding(0) var<uniform> u: DabUniforms;

struct DabInstance {
    @location(0) center_doc: vec2<f32>,
    @location(1) radius_doc: f32,
    @location(2) hardness: f32,
    @location(3) color_rgba: vec4<f32>,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) local_pos: vec2<f32>,
    @location(1) radius_doc: f32,
    @location(2) hardness: f32,
    @location(3) color_rgba: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: DabInstance) -> VsOut {
    // 6-vertex quad covering [-1, 1] x [-1, 1] padded by 1.5px for anti-aliasing
    var corner: vec2<f32>;
    switch (vid) {
        case 0u: { corner = vec2<f32>(-1.0, -1.0); }
        case 1u: { corner = vec2<f32>( 1.0, -1.0); }
        case 2u: { corner = vec2<f32>(-1.0,  1.0); }
        case 3u: { corner = vec2<f32>(-1.0,  1.0); }
        case 4u: { corner = vec2<f32>( 1.0, -1.0); }
        default: { corner = vec2<f32>( 1.0,  1.0); }
    }

    let extent = inst.radius_doc + 1.5;
    let local_px = corner * extent;
    let doc_px = inst.center_doc + local_px;
    let ndc = vec2<f32>(
        (doc_px.x / max(1.0, u.doc_size.x)) * 2.0 - 1.0,
        1.0 - (doc_px.y / max(1.0, u.doc_size.y)) * 2.0,
    );

    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.local_pos = local_px;
    out.radius_doc = inst.radius_doc;
    out.hardness = inst.hardness;
    out.color_rgba = inst.color_rgba;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let dist = length(in.local_pos);
    let r = max(0.35, in.radius_doc);
    if (dist > r + 1.0) {
        discard;
    }

    let h = clamp(in.hardness, 0.0, 1.0);
    // Inner solid plateau + smooth radial feather + 1px anti-aliased edge
    let inner_r = r * h * 0.96;
    let aa_edge = max(0.75, r - inner_r);
    let falloff = 1.0 - smoothstep(max(0.0, r - aa_edge), r + 0.5, dist);
    let alpha = clamp(in.color_rgba.a * falloff, 0.0, 1.0);
    if (alpha < 0.002) {
        discard;
    }

    // Premultiplied RGBA output for clean alpha compositing & destination-out erasing
    return vec4<f32>(in.color_rgba.rgb * alpha, alpha);
}
"#;

pub const CURSOR_SHADER_WGSL: &str = r#"
struct CursorUniforms {
    viewport_size_phys: vec2<f32>,
    center_phys: vec2<f32>,
    half_extents_phys: vec2<f32>,
    angle_rad: f32,
    dpr: f32,
    is_square: u32,
    visible: u32,
    use_shape: u32,
    // Bitmask: bit 0 = center dot, bit 1 = crosshair, bit 2 = direction tick, bit 3 = pull-string tether
    pro_flags: u32,
    // Viewport flip signs (+-1) applied in tip space so asymmetric silhouettes mirror correctly.
    flip: vec2<f32>,
    // Fraction of the SDF texture covered by the tip's own extent (rest is outside padding).
    shape_content_scale: vec2<f32>,
    // Pull-string / Lazy-Mouse tether anchor in viewport-local physical pixels (active when bit 3 set).
    tether_anchor_phys: vec2<f32>,
    // [center_dot_min_radius_phys, tick_len_phys]
    pro_params: vec2<f32>,
};

@group(0) @binding(0) var<uniform> u: CursorUniforms;
// Brush-tip signed distance field in texels (negative inside the tip silhouette).
@group(0) @binding(1) var shape_tex: texture_2d<f32>;
@group(0) @binding(2) var shape_samp: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) local_phys: vec2<f32>,
    @location(1) screen_phys: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    var corner: vec2<f32>;
    switch (vid) {
        case 0u: { corner = vec2<f32>(-1.0, -1.0); }
        case 1u: { corner = vec2<f32>( 1.0, -1.0); }
        case 2u: { corner = vec2<f32>(-1.0,  1.0); }
        case 3u: { corner = vec2<f32>(-1.0,  1.0); }
        case 4u: { corner = vec2<f32>( 1.0, -1.0); }
        default: { corner = vec2<f32>( 1.0,  1.0); }
    }

    var out: VsOut;
    if (u.visible == 0u) {
        out.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
        out.local_phys = vec2<f32>(0.0);
        out.screen_phys = vec2<f32>(0.0);
        return out;
    }

    let dpr = max(1.0, u.dpr);
    let tick_pad = select(0.0, max(0.0, u.pro_params.y) + 3.0 * dpr, (u.pro_flags & 4u) != 0u);
    let pad = 6.0 * dpr + tick_pad;
    let box_half = max(vec2<f32>(1.0), u.half_extents_phys) + vec2<f32>(pad, pad);

    let c = cos(u.angle_rad);
    let s = sin(u.angle_rad);

    // Axis-aligned screen-space bounds of the rotated cursor quad
    let reach_x = abs(c) * box_half.x + abs(s) * box_half.y;
    let reach_y = abs(s) * box_half.x + abs(c) * box_half.y;
    var min_p = u.center_phys - vec2<f32>(reach_x, reach_y);
    var max_p = u.center_phys + vec2<f32>(reach_x, reach_y);

    // Expand quad cleanly to enclose the Lazy-Mouse / Pull-String tether when active
    if ((u.pro_flags & 8u) != 0u) {
        let t_pad = vec2<f32>(6.0 * dpr);
        min_p = min(min_p, u.tether_anchor_phys - t_pad);
        max_p = max(max_p, u.tether_anchor_phys + t_pad);
    }

    let t = corner * 0.5 + vec2<f32>(0.5);
    let screen_p = mix(min_p, max_p, t);
    let rel = screen_p - u.center_phys;
    // Inverse rotation (R(-angle_rad)) into cursor-local space
    let local_p = vec2<f32>(
        rel.x * c + rel.y * s,
        -rel.x * s + rel.y * c,
    );

    let ndc = vec2<f32>(
        (screen_p.x / max(1.0, u.viewport_size_phys.x)) * 2.0 - 1.0,
        1.0 - (screen_p.y / max(1.0, u.viewport_size_phys.y)) * 2.0,
    );

    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.local_phys = local_p;
    out.screen_phys = screen_p;
    return out;
}

fn dist_to_segment(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
    let ab = b - a;
    let len_sq = dot(ab, ab);
    if (len_sq < 1e-5) {
        return length(p - a);
    }
    let h = clamp(dot(p - a, ab) / len_sq, 0.0, 1.0);
    return length(p - (a + ab * h));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let dpr = max(1.0, u.dpr);
    let half_ext = max(vec2<f32>(1.0), u.half_extents_phys);

    // Sample the tip SDF and its screen-space gradient up front (derivatives need uniform control flow).
    let p_tip = in.local_phys * u.flip;
    let shape_uv = vec2<f32>(0.5) + (p_tip / half_ext) * 0.5 * u.shape_content_scale;
    let shape_sd_texels = textureSampleLevel(shape_tex, shape_samp, shape_uv, 0.0).r;
    let shape_grad = length(vec2<f32>(dpdx(shape_sd_texels), dpdy(shape_sd_texels)));

    if (u.visible == 0u) {
        discard;
    }

    var sd: f32 = 1e6;
    if (u.use_shape != 0u) {
        let inside_tex = all(shape_uv >= vec2<f32>(0.0)) && all(shape_uv <= vec2<f32>(1.0));
        if (inside_tex && shape_grad >= 1e-5) {
            // Convert texel distance to physical screen pixels for a uniform-width outline.
            sd = shape_sd_texels / shape_grad;
        }
    } else if (u.is_square != 0u) {
        let q = abs(in.local_phys) - half_ext;
        sd = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
    } else {
        // Gradient-normalized ellipse SDF for uniform stroke width across eccentricities
        let p = in.local_phys;
        let inv = vec2<f32>(1.0) / half_ext;
        let k0 = length(p * inv);
        let k1 = length(p * inv * inv);
        if (k1 < 1e-6) {
            sd = -min(half_ext.x, half_ext.y);
        } else {
            sd = k0 * (k0 - 1.0) / k1;
        }
    }

    // Razor-sharp dual-tone cursor ring positioned strictly AT/OUTSIDE `sd >= 0`:
    // - At 1x DPR: 1.0px dark core (`sd in [0, 1]`) + 1.0px bright outer halo (`sd in [1, 2]`),
    //   0.5px exact Nyquist AA -> zero fuzziness and 100% hollow interior even on 2px-6px nibs!
    // - At 2x DPR: 1.4px dark core + 1.2px bright outer halo -> crisp HiDPI outline.
    let aa = 0.5;
    let dpr_t = clamp(dpr - 1.0, 0.0, 1.0);
    let core_w = mix(1.0, 1.4, dpr_t);
    let halo_w = mix(1.0, 1.2, dpr_t);
    let total_w = core_w + halo_w;

    let outer_enter = smoothstep(-aa, aa, sd);
    let ring_cov = outer_enter * (1.0 - smoothstep(total_w - aa, total_w + aa, sd));
    let core_cov = outer_enter * (1.0 - smoothstep(core_w - aa, core_w + aa, sd));

    var dark_cov = core_cov * 0.94;
    var bright_cov = clamp(ring_cov - core_cov, 0.0, 1.0) * 0.90;

    // Optional Pro feature (a): 1px dual-tone center dot or precision crosshair
    // Only shown when brush radius >= threshold so small 2px-14px nibs remain 100% hollow!
    let min_half = min(half_ext.x, half_ext.y);
    let dot_thresh = max(4.0 * dpr, u.pro_params.x);
    let want_dot = (u.pro_flags & 1u) != 0u;
    let want_cross = (u.pro_flags & 2u) != 0u;
    if ((want_dot || want_cross) && min_half >= dot_thresh) {
        let lp = abs(in.local_phys);
        var c_dist: f32 = 1e6;
        if (want_cross) {
            let arm = min(4.0 * dpr, min_half * 0.42);
            let dh = max(lp.x - arm, lp.y);
            let dv = max(lp.y - arm, lp.x);
            c_dist = min(dh, dv);
        } else {
            c_dist = length(in.local_phys);
        }
        let dot_r = mix(0.75, 1.05, dpr_t);
        let dot_halo_r = dot_r + mix(0.95, 1.15, dpr_t);
        let d_core = 1.0 - smoothstep(dot_r - aa, dot_r + aa, c_dist);
        let d_halo = (1.0 - smoothstep(dot_halo_r - aa, dot_halo_r + aa, c_dist)) * (1.0 - d_core);
        dark_cov = max(dark_cov, d_core * 0.92);
        bright_cov = max(bright_cov, d_halo * 0.85);
    }

    // Optional Pro feature (b): short radial direction tick on rotating circular/elliptical cursors
    // Evaluated in `p_tip = in.local_phys * u.flip` so horizontal/vertical viewport flips mirror accurately!
    if ((u.pro_flags & 4u) != 0u && u.is_square == 0u) {
        let tick_len = max(3.5 * dpr, u.pro_params.y);
        let t_start = vec2<f32>(half_ext.x + core_w * 0.5, 0.0);
        let t_end = vec2<f32>(half_ext.x + core_w + tick_len, 0.0);
        let td = dist_to_segment(p_tip, t_start, t_end);
        let t_core_r = mix(0.55, 0.8, dpr_t);
        let t_halo_r = t_core_r + mix(0.9, 1.1, dpr_t);
        let t_core = 1.0 - smoothstep(t_core_r - aa, t_core_r + aa, td);
        let t_halo = (1.0 - smoothstep(t_halo_r - aa, t_halo_r + aa, td)) * (1.0 - t_core);
        dark_cov = max(dark_cov, t_core * 0.92);
        bright_cov = max(bright_cov, t_halo * 0.85);
    }

    // Optional Pro feature (c): Pull-String / Lazy-Mouse tether line + anchor dot
    if ((u.pro_flags & 8u) != 0u) {
        let seg_len = length(u.tether_anchor_phys - u.center_phys);
        if (seg_len >= 2.0 * dpr) {
            let line_d = dist_to_segment(in.screen_phys, u.center_phys, u.tether_anchor_phys);
            let l_core_r = mix(0.55, 0.8, dpr_t);
            let l_halo_r = l_core_r + mix(0.85, 1.05, dpr_t);
            let l_core = 1.0 - smoothstep(l_core_r - aa, l_core_r + aa, line_d);
            let l_halo = (1.0 - smoothstep(l_halo_r - aa, l_halo_r + aa, line_d)) * (1.0 - l_core);

            // Small contrast anchor ring at the stabilized brush head (`tether_anchor_phys`)
            let anch_d = abs(length(in.screen_phys - u.tether_anchor_phys) - 2.2 * dpr);
            let a_core = 1.0 - smoothstep(l_core_r - aa, l_core_r + aa, anch_d);
            let a_halo = (1.0 - smoothstep(l_halo_r - aa, l_halo_r + aa, anch_d)) * (1.0 - a_core);

            // Tether line uses bright core + dark contrast halo (high visibility during lazy-mouse drag)
            bright_cov = max(bright_cov, max(l_core, a_core) * 0.88);
            dark_cov = max(dark_cov, max(l_halo, a_halo) * 0.78);
        }
    }

    let total_alpha = clamp(dark_cov + bright_cov * (1.0 - dark_cov), 0.0, 1.0);
    if (total_alpha < 0.005) {
        discard;
    }

    let dark_rgb = vec3<f32>(0.05, 0.05, 0.06);
    let bright_rgb = vec3<f32>(1.0, 1.0, 1.0);
    let premul_rgb = dark_rgb * dark_cov + bright_rgb * bright_cov * (1.0 - dark_cov);
    return vec4<f32>(premul_rgb, total_alpha);
}
"#;
