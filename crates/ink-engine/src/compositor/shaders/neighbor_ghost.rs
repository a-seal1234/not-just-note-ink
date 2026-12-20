//! Continuous-Scroll neighbor ghost page WGSL shader.
//!
//! Draws one neighbor notebook page (paper backdrop + cached RGBA8 ink/PDF preview) at its
//! exact World-Space offset around the active page. The vertex projection is copied
//! pixel-for-pixel from `layer_quad.rs`, so ghost rects outside the active document rect
//! (`[0..doc_w] x [0..doc_h]`) project through the SAME camera as live tiles and lock 1:1
//! to them — no stitch-and-split, no pixel copying between pages.
//!
//! Output is premultiplied (backdrop "under" preview, both scaled by slot opacity). The
//! pipeline runs in WRITE mode (no blending): the pass executes on every frame immediately
//! before present — on the single-pass, stack-cache, and both fast paths — so its quads
//! deterministically replace FinalScene pixels instead of double-compositing translucent
//! previews on redraw. The present shader composites the premultiplied result over the
//! pasteboard matte outside the active doc rect (`ghost_flags.x`).

pub const NEIGHBOR_GHOST_WGSL: &str = r#"
struct NeighborGhostUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    opacity: f32,
    // World-Space rect of the neighbor page in ACTIVE-doc pixels: [x, y, w, h].
    // May sit outside [0..doc_w] x [0..doc_h]; the projection handles any coordinates.
    world_rect: vec4<f32>,
    // Straight RGBA paper backdrop (0..1), premultiplied by opacity in-shader.
    backdrop_rgba: vec4<f32>,
    // flags = [has_texture, _pad, _pad, _pad]
    flags: vec4<u32>,
};

@group(0) @binding(0) var<uniform> u: NeighborGhostUniforms;
@group(0) @binding(1) var ghost_tex: texture_2d<f32>;
@group(0) @binding(2) var linear_sampler: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    var corner: vec2<f32>;
    switch (vid) {
        case 0u: { corner = vec2<f32>(0.0, 0.0); }
        case 1u: { corner = vec2<f32>(1.0, 0.0); }
        case 2u: { corner = vec2<f32>(0.0, 1.0); }
        case 3u: { corner = vec2<f32>(0.0, 1.0); }
        case 4u: { corner = vec2<f32>(1.0, 0.0); }
        default: { corner = vec2<f32>(1.0, 1.0); }
    }

    // Exact same camera projection as layer_quad.rs so ghost edges lock 1:1 to ink strokes.
    let doc_pos = u.world_rect.xy + corner * u.world_rect.zw;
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
    out.uv = corner;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    // Paper backdrop, premultiplied by slot opacity.
    let bd_a = clamp(u.backdrop_rgba.a * u.opacity, 0.0, 1.0);
    var cs = vec3<f32>(u.backdrop_rgba.rgb * bd_a);
    var cs_a = bd_a;

    if (u.flags.x != 0u) {
        // Cached low-res ink/PDF preview (straight RGBA8), premultiplied "over" the backdrop.
        let t = textureSample(ghost_tex, linear_sampler, in.uv);
        let t_a = clamp(t.a * u.opacity, 0.0, 1.0);
        let t_rgb = t.rgb * t_a;
        cs = t_rgb + cs * (1.0 - t_a);
        cs_a = t_a + cs_a * (1.0 - t_a);
    }

    if (cs_a < 0.0005) {
        discard;
    }
    return vec4<f32>(cs, cs_a);
}
"#;