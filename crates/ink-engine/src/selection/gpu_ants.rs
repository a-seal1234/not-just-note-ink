//! GPU `R8Unorm` Sparse Selection Mask Atlas + Animated Display-Resolution GPU Marching Ants
//! Overlay Shader (`gpu_ants.rs`).
//!
//! 1. Uploads sparse `256×256` `R8Unorm` selection mask tiles directly to VRAM so all
//!    Phase 4/5 brush commit shaders, natural paint compute shaders, and live-stroke
//!    compositor merges clip pixel-accurately to the active selection.
//! 2. Projects visible selection tiles into a lightweight viewport-resolution `R8Unorm`
//!    target (`vp_w × vp_h`, 1 byte/px) and renders crisp animated black-and-white
//!    marching ants via display-resolution 4-neighbor edge detection — completely replacing
//!    heavy DOM SVG marching ants!

use super::mask::SparseSelectionMask;
use crate::gpu_texture::EngineTextures;
use crate::tiles::{TileCoord, TILE_SIZE};
use crate::types::CameraState;
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::collections::HashMap;

/// Projects sparse `256×256` `R8Unorm` selection tiles into viewport space.
pub const SELECTION_PROJECT_WGSL: &str = r#"
struct SelProjectUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    default_val: f32,
};

@group(0) @binding(0) var<uniform> u: SelProjectUniforms;
@group(0) @binding(1) var sel_atlas: texture_2d_array<f32>;

struct SelTileInst {
    @location(0) tile_origin_doc: vec2<f32>,
    @location(1) slot_f: f32,
    @location(2) _pad: f32,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) @interpolate(flat) slot_i: i32,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: SelTileInst) -> VsOut {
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
    let c = cos(u.rotation_rad);
    let s = sin(u.rotation_rad);
    let rotated = vec2<f32>(
        centered.x * c - centered.y * s,
        centered.x * s + centered.y * c,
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
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    if (
        in.doc_coord.x < 0.0 ||
        in.doc_coord.y < 0.0 ||
        in.doc_coord.x >= u.doc_size.x ||
        in.doc_coord.y >= u.doc_size.y
    ) {
        discard;
    }
    var a = u.default_val;
    if (in.slot_i >= 0) {
        let px = clamp(vec2<i32>(floor(in.uv * 256.0)), vec2<i32>(0), vec2<i32>(255));
        a = textureLoad(sel_atlas, px, in.slot_i, 0).r;
    }
    return vec4<f32>(a, 0.0, 0.0, 1.0);
}
"#;

/// Builds the WGSL shader that projects live sparse `Rgba16Float` selection brush stroke tiles
/// (from `SparseStrokeEngine`'s paged stroke pool) directly into the viewport `R8Unorm` mask.
fn live_sel_stroke_project_wgsl() -> String {
    let pool_wgsl = crate::brush::stroke_pages::paged_pool_wgsl("stroke_pool", 0, 1, 2);
    format!(
        r#"
struct SelProjectUniforms {{
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    default_val: f32,
}};

@group(0) @binding(0) var<uniform> u: SelProjectUniforms;
{pool_wgsl}

struct SelTileInst {{
    @location(0) tile_origin_doc: vec2<f32>,
    @location(1) slot_f: f32,
    @location(2) _pad: f32,
}};

struct VsOut {{
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) @interpolate(flat) slot_i: i32,
}};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: SelTileInst) -> VsOut {{
    var uv: vec2<f32>;
    switch (vid) {{
        case 0u: {{ uv = vec2<f32>(0.0, 0.0); }}
        case 1u: {{ uv = vec2<f32>(1.0, 0.0); }}
        case 2u: {{ uv = vec2<f32>(0.0, 1.0); }}
        case 3u: {{ uv = vec2<f32>(0.0, 1.0); }}
        case 4u: {{ uv = vec2<f32>(1.0, 0.0); }}
        default: {{ uv = vec2<f32>(1.0, 1.0); }}
    }}
    let doc_pos = inst.tile_origin_doc + uv * 256.0;
    let centered = (doc_pos - u.doc_size * 0.5) * u.flip;
    let c = cos(u.rotation_rad);
    let s = sin(u.rotation_rad);
    let rotated = vec2<f32>(
        centered.x * c - centered.y * s,
        centered.x * s + centered.y * c,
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
    return out;
}}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {{
    if (
        in.doc_coord.x < 0.0 ||
        in.doc_coord.y < 0.0 ||
        in.doc_coord.x >= u.doc_size.x ||
        in.doc_coord.y >= u.doc_size.y ||
        in.slot_i < 0
    ) {{
        discard;
    }}
    let px = clamp(vec2<i32>(floor(in.uv * 256.0)), vec2<i32>(0), vec2<i32>(255));
    let a = clamp(stroke_pool_load(px, in.slot_i).a, 0.0, 1.0);
    if (a <= 0.0001) {{
        discard;
    }}
    return vec4<f32>(a, 0.0, 0.0, a);
}}
"#
    )
}

/// Borrowed view of an active Select Pen / Select Eraser sparse GPU stroke so
/// [`GpuSelectionOverlay`] can composite live marching ants into the viewport mask in real time.
pub struct LiveSelectionStroke<'a> {
    pub pool_id: (u8, u64),
    pub page_views: [&'a wgpu::TextureView; crate::brush::stroke_pages::STROKE_POOL_PAGES],
    pub coord_to_slot: &'a HashMap<TileCoord, u32>,
    pub doc_width: u32,
    pub doc_height: u32,
    pub erase: bool,
}

/// Animated display-resolution GPU Marching Ants shader.
/// Performs crisp 4-neighbor edge detection on the viewport `R8Unorm` selection mask and
/// draws animated alternating black/white diagonal stripes at 60 FPS with zero DOM SVG overhead!
pub const MARCHING_ANTS_WGSL: &str = r#"
struct MarchingAntsUniforms {
    viewport_size_phys: vec2<f32>,
    dpr: f32,
    time_sec: f32,
    active_flag: u32,
    _pad0: u32,
    _pad1: u32,
    _pad2: u32,
};

@group(0) @binding(0) var<uniform> u: MarchingAntsUniforms;
@group(0) @binding(1) var sel_vp_tex: texture_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    let x = f32((vid << 1u) & 2u);
    let y = f32(vid & 2u);
    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}

fn load_sel(p: vec2<i32>, dims: vec2<i32>) -> f32 {
    if (p.x < 0 || p.y < 0 || p.x >= dims.x || p.y >= dims.y) {
        return 0.0;
    }
    return textureLoad(sel_vp_tex, p, 0).r;
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
    if (u.active_flag == 0u) {
        discard;
    }
    let dims = vec2<i32>(max(vec2<f32>(1.0), u.viewport_size_phys));
    let p = vec2<i32>(pos.xy);
    let center = load_sel(p, dims) >= 0.5;

    let step_px = max(1, i32(round(u.dpr * 1.15)));
    let l = load_sel(p + vec2<i32>(-step_px, 0), dims) >= 0.5;
    let r = load_sel(p + vec2<i32>( step_px, 0), dims) >= 0.5;
    let t = load_sel(p + vec2<i32>(0, -step_px), dims) >= 0.5;
    let b = load_sel(p + vec2<i32>(0,  step_px), dims) >= 0.5;

    let is_edge = center && (!l || !r || !t || !b);
    if (!is_edge) {
        discard;
    }

    let safe_dpr = max(0.5, u.dpr);
    let stripe_coord = (pos.x + pos.y) / safe_dpr + u.time_sec * 18.0;
    let phase = fract(stripe_coord / 8.0);
    if (phase < 0.5) {
        return vec4<f32>(1.0, 1.0, 1.0, 0.96);
    }
    return vec4<f32>(0.05, 0.05, 0.07, 0.96);
}
"#;

/// Full-document floating selection RGBA quad projector (zero DOM `<canvas>`!).
const FLOATING_SEL_QUAD_WGSL: &str = r#"
struct FloatingQuadUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    opacity: f32,
    rect_doc: vec4<f32>, // [x, y, width, height]
};

@group(0) @binding(0) var<uniform> u: FloatingQuadUniforms;
@group(0) @binding(1) var src_tex: texture_2d<f32>;
@group(0) @binding(2) var src_sampler: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    var uv: vec2<f32>;
    switch (vid) {
        case 0u: { uv = vec2<f32>(0.0, 0.0); }
        case 1u: { uv = vec2<f32>(1.0, 0.0); }
        case 2u: { uv = vec2<f32>(0.0, 1.0); }
        case 3u: { uv = vec2<f32>(0.0, 1.0); }
        case 4u: { uv = vec2<f32>(1.0, 0.0); }
        default: { uv = vec2<f32>(1.0, 1.0); }
    }
    let doc_pos = u.rect_doc.xy + uv * u.rect_doc.zw;
    let centered = (doc_pos - u.doc_size * 0.5) * u.flip;
    let c = cos(u.rotation_rad);
    let s = sin(u.rotation_rad);
    let rotated = vec2<f32>(
        centered.x * c - centered.y * s,
        centered.x * s + centered.y * c,
    );
    let screen_phys = (u.pan_css + rotated * u.zoom) * u.dpr;
    let ndc = vec2<f32>(
        (2.0 * screen_phys.x / max(1.0, u.viewport_size_phys.x)) - 1.0,
        1.0 - (2.0 * screen_phys.y / max(1.0, u.viewport_size_phys.y)),
    );
    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.uv = uv;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let px = textureSampleLevel(src_tex, src_sampler, in.uv, 0.0);
    let a = clamp(px.a * u.opacity, 0.0, 1.0);
    if (a <= 0.001) {
        discard;
    }
    return vec4<f32>(px.rgb * a, a);
}
"#;

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct SelProjectUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    default_val: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct SelTileInst {
    tile_origin_doc: [f32; 2],
    slot_f: f32,
    _pad: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct MarchingAntsUniforms {
    viewport_size_phys: [f32; 2],
    dpr: f32,
    time_sec: f32,
    active_flag: u32,
    _pad0: u32,
    _pad1: u32,
    _pad2: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct FloatingQuadUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    opacity: f32,
    rect_doc: [f32; 4],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct VpMaskCacheKey {
    synced_version: u64,
    atlas_gen: u64,
    doc_width: u32,
    doc_height: u32,
    default_value: u8,
    vp_w: u32,
    vp_h: u32,
    camera_sig: u64,
    shift_x_bits: u32,
    shift_y_bits: u32,
}

#[inline]
fn hash_sel_camera(camera: &CameraState, dpr: f32) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    let mix = |h: &mut u64, v: u32| {
        *h ^= u64::from(v);
        *h = h.wrapping_mul(0x100000001b3);
    };
    let fbits = |f: f32| if f == 0.0 { 0u32 } else { f.to_bits() };
    mix(&mut h, fbits(camera.pan_x));
    mix(&mut h, fbits(camera.pan_y));
    mix(&mut h, fbits(camera.zoom));
    mix(&mut h, fbits(camera.rotation));
    mix(&mut h, u32::from(camera.flip_x) | (u32::from(camera.flip_y) << 1));
    mix(&mut h, fbits(dpr));
    h
}

/// Step granularity (in physical pixels) used to cushion drag-resize viewport selection mask
/// allocations so dragging a window edge does not churn `vp_tex` and bind groups on every pixel.
const SEL_VP_SLACK_STEP: u32 = 128;

#[inline]
fn round_up_vp_slack(dim: u32, max_dim: u32) -> u32 {
    let clamped = dim.max(1).min(max_dim);
    (clamped.div_ceil(SEL_VP_SLACK_STEP) * SEL_VP_SLACK_STEP).min(max_dim)
}

/// Lazily-initialized DX12 GPU pipelines & small uniform buffers for selection projection,
/// floating selection, and animated marching ants (kept warm across quick deselect/reselect,
/// dropped on idle or explicit release).
struct SelectionOverlayPipelines {
    project_bgl: wgpu::BindGroupLayout,
    project_pipeline: wgpu::RenderPipeline,
    project_uniform_buf: wgpu::Buffer,

    live_stroke_bgl: wgpu::BindGroupLayout,
    live_stroke_add_pipeline: wgpu::RenderPipeline,
    live_stroke_erase_pipeline: wgpu::RenderPipeline,

    ants_bgl: wgpu::BindGroupLayout,
    ants_pipeline: wgpu::RenderPipeline,
    ants_uniform_buf: wgpu::Buffer,

    floating_bgl: wgpu::BindGroupLayout,
    floating_pipeline: wgpu::RenderPipeline,
    floating_uniform_buf: wgpu::Buffer,
    linear_sampler: wgpu::Sampler,
}

/// VRAM-backed GPU textures, dynamic instance buffer, and texture-referencing bind groups for
/// an active selection. Dropped immediately when the selection becomes empty so `atlas_tex`
/// (up to 64 MiB on 8K) and `vp_tex` never linger in VRAM after deselecting.
struct SelectionOverlayTargets {
    atlas_tex: wgpu::Texture,
    atlas_view: wgpu::TextureView,
    atlas_capacity: u32,

    vp_tex: wgpu::Texture,
    vp_view: wgpu::TextureView,
    vp_width: u32,
    vp_height: u32,
    vp_alloc_width: u32,
    vp_alloc_height: u32,

    project_bg: Option<wgpu::BindGroup>,
    live_stroke_bg: Option<((u8, u64), wgpu::BindGroup)>,
    ants_bg: Option<wgpu::BindGroup>,
    inst_buf: wgpu::Buffer,
    inst_cap: usize,
    live_inst_buf: wgpu::Buffer,
    live_inst_cap: usize,

    // Floating selection GPU texture (allocated strictly while floating move is active)
    floating_tex: Option<(wgpu::Texture, wgpu::TextureView, u32, u32, u64)>,
    floating_bg: Option<wgpu::BindGroup>,
}

/// Manages sparse `R8Unorm` GPU selection tiles, viewport selection mask projection,
/// floating selection RGBA preview, and animated GPU marching ants rendering.
pub struct GpuSelectionOverlay {
    surface_format: wgpu::TextureFormat,
    pipelines: Option<SelectionOverlayPipelines>,
    targets: Option<SelectionOverlayTargets>,
    atlas_gen: u64,
    coord_to_slot: HashMap<TileCoord, u32>,
    synced_version: u64,
    active: bool,
    live_preview_active: bool,
    default_value: u8,
    doc_width: u32,
    doc_height: u32,

    vp_mask_view_id: u64,
    vp_mask_cache_key: Option<VpMaskCacheKey>,
    vp_mask_rebuilds: u64,

    last_ants_render_ms: f64,
    last_ants_uniform_key: Option<(u32, u32, u32, u64)>,
}

impl GpuSelectionOverlay {
    pub fn new(_device: &wgpu::Device, surface_format: wgpu::TextureFormat) -> Self {
        Self {
            surface_format,
            pipelines: None,
            targets: None,
            atlas_gen: 1,
            coord_to_slot: HashMap::new(),
            synced_version: 0,
            active: false,
            live_preview_active: false,
            default_value: 0,
            doc_width: 1,
            doc_height: 1,
            vp_mask_view_id: 1,
            vp_mask_cache_key: None,
            vp_mask_rebuilds: 0,
            last_ants_render_ms: -1e9,
            last_ants_uniform_key: None,
        }
    }

    fn init_pipelines(
        device: &wgpu::Device,
        surface_format: wgpu::TextureFormat,
    ) -> SelectionOverlayPipelines {

        let project_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-sel-project-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });
        let project_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-sel-project-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(SELECTION_PROJECT_WGSL)),
        });
        let project_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-sel-project-pl"),
            bind_group_layouts: &[Some(&project_bgl)],
            immediate_size: 0,
        });
        let inst_layout = wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<SelTileInst>() as u64,
            step_mode: wgpu::VertexStepMode::Instance,
            attributes: &[
                wgpu::VertexAttribute {
                    offset: 0,
                    shader_location: 0,
                    format: wgpu::VertexFormat::Float32x2,
                },
                wgpu::VertexAttribute {
                    offset: 8,
                    shader_location: 1,
                    format: wgpu::VertexFormat::Float32,
                },
                wgpu::VertexAttribute {
                    offset: 12,
                    shader_location: 2,
                    format: wgpu::VertexFormat::Float32,
                },
            ],
        };
        let project_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-sel-project-pipeline"),
            layout: Some(&project_pl),
            vertex: wgpu::VertexState {
                module: &project_shader,
                entry_point: Some("vs_main"),
                buffers: &[Some(inst_layout.clone())],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &project_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::R8Unorm,
                    blend: Some(wgpu::BlendState::REPLACE),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });

        let project_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-sel-project-uniforms"),
            size: std::mem::size_of::<SelProjectUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let live_stroke_entries = crate::brush::stroke_pages::with_extra_page_layouts(
            vec![
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
            &[(1, 2)],
        );
        let live_stroke_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-sel-live-stroke-bgl"),
            entries: &live_stroke_entries,
        });
        let live_stroke_wgsl = live_sel_stroke_project_wgsl();
        let live_stroke_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-sel-live-stroke-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(live_stroke_wgsl)),
        });
        let live_stroke_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-sel-live-stroke-pl"),
            bind_group_layouts: &[Some(&live_stroke_bgl)],
            immediate_size: 0,
        });
        let make_live_stroke_pipeline = |label: &str, blend: wgpu::BlendState| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&live_stroke_pl),
                vertex: wgpu::VertexState {
                    module: &live_stroke_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(inst_layout.clone())],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &live_stroke_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::R8Unorm,
                        blend: Some(blend),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };
        let live_stroke_add_pipeline = make_live_stroke_pipeline(
            "ink-sel-live-stroke-add-pipeline",
            wgpu::BlendState {
                color: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                    operation: wgpu::BlendOperation::Add,
                },
                alpha: wgpu::BlendComponent::REPLACE,
            },
        );
        let live_stroke_erase_pipeline = make_live_stroke_pipeline(
            "ink-sel-live-stroke-erase-pipeline",
            wgpu::BlendState {
                color: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::One,
                    operation: wgpu::BlendOperation::ReverseSubtract,
                },
                alpha: wgpu::BlendComponent::REPLACE,
            },
        );

        let ants_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-marching-ants-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });
        let ants_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-marching-ants-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(MARCHING_ANTS_WGSL)),
        });
        let ants_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-marching-ants-pl"),
            bind_group_layouts: &[Some(&ants_bgl)],
            immediate_size: 0,
        });
        let ants_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-marching-ants-pipeline"),
            layout: Some(&ants_pl),
            vertex: wgpu::VertexState {
                module: &ants_shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &ants_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: surface_format,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        let ants_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-marching-ants-uniforms"),
            size: std::mem::size_of::<MarchingAntsUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let floating_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-sel-floating-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let floating_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-sel-floating-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(FLOATING_SEL_QUAD_WGSL)),
        });
        let floating_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-sel-floating-pl"),
            bind_group_layouts: &[Some(&floating_bgl)],
            immediate_size: 0,
        });
        let floating_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-sel-floating-pipeline"),
            layout: Some(&floating_pl),
            vertex: wgpu::VertexState {
                module: &floating_shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &floating_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: surface_format,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        let floating_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-sel-floating-uniforms"),
            size: std::mem::size_of::<FloatingQuadUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let linear_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-sel-linear-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });

        SelectionOverlayPipelines {
            project_bgl,
            project_pipeline,
            project_uniform_buf,
            live_stroke_bgl,
            live_stroke_add_pipeline,
            live_stroke_erase_pipeline,
            ants_bgl,
            ants_pipeline,
            ants_uniform_buf,
            floating_bgl,
            floating_pipeline,
            floating_uniform_buf,
            linear_sampler,
        }
    }

    fn init_targets(device: &wgpu::Device, initial_atlas_cap: u32) -> SelectionOverlayTargets {
        let (atlas_tex, atlas_view, atlas_capacity) = Self::alloc_atlas(device, initial_atlas_cap);
        let (vp_tex, vp_view) = Self::alloc_vp_mask(device, 1, 1);
        let inst_cap = 64usize;
        let inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-sel-tile-insts"),
            size: (inst_cap * std::mem::size_of::<SelTileInst>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let live_inst_cap = 64usize;
        let live_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-sel-live-tile-insts"),
            size: (live_inst_cap * std::mem::size_of::<SelTileInst>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        SelectionOverlayTargets {
            atlas_tex,
            atlas_view,
            atlas_capacity,
            vp_tex,
            vp_view,
            vp_width: 0,
            vp_height: 0,
            vp_alloc_width: 1,
            vp_alloc_height: 1,
            project_bg: None,
            live_stroke_bg: None,
            ants_bg: None,
            inst_buf,
            inst_cap,
            live_inst_buf,
            live_inst_cap,
            floating_tex: None,
            floating_bg: None,
        }
    }

    fn alloc_atlas(device: &wgpu::Device, capacity: u32) -> (wgpu::Texture, wgpu::TextureView, u32) {
        let cap = capacity.clamp(4, device.limits().max_texture_array_layers.max(4));
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-sel-mask-atlas-r8"),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: cap,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = tex.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-sel-mask-atlas-r8-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(cap),
            ..Default::default()
        });
        (tex, view, cap)
    }

    fn alloc_vp_mask(device: &wgpu::Device, w: u32, h: u32) -> (wgpu::Texture, wgpu::TextureView) {
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-sel-vp-mask-r8"),
            size: wgpu::Extent3d {
                width: w.max(1),
                height: h.max(1),
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
        (tex, view)
    }

    fn drop_targets(&mut self) -> bool {
        if self.targets.take().is_some() {
            self.atlas_gen = self.atlas_gen.saturating_add(1);
            self.vp_mask_view_id = self.vp_mask_view_id.saturating_add(1);
            self.last_ants_uniform_key = None;
            true
        } else {
            false
        }
    }

    /// Unconditionally releases all selection GPU textures (`atlas_tex`, `vp_tex`, `floating_tex`),
    /// buffers, bind groups, and pipelines, resetting active selection state. The next non-empty
    /// `sync_from_mask` cleanly recreates all GPU resources lazily on demand.
    pub fn release_gpu_resources(&mut self) {
        self.active = false;
        self.live_preview_active = false;
        self.coord_to_slot.clear();
        self.synced_version = 0;
        self.vp_mask_cache_key = None;
        self.last_ants_uniform_key = None;
        let dropped_targets = self.drop_targets();
        let dropped_pipelines = self.pipelines.take().is_some();
        if !dropped_targets && dropped_pipelines {
            self.atlas_gen = self.atlas_gen.saturating_add(1);
            self.vp_mask_view_id = self.vp_mask_view_id.saturating_add(1);
        }
    }

    /// Drops the cached bind group referencing `SparseStrokeEngine` pool pages so freed stroke
    /// pools are never retained across idle trims.
    pub fn clear_live_stroke_bind_group(&mut self) {
        self.live_preview_active = false;
        if let Some(ref mut targets) = self.targets {
            targets.live_stroke_bg = None;
        }
    }

    /// Releases selection GPU resources strictly when no selection is currently active (safe for
    /// idle VRAM trim ticks). Returns `true` if any GPU resources were freed; leaves visible
    /// active selections untouched.
    pub fn release_gpu_if_inactive(&mut self) -> bool {
        if self.active || self.live_preview_active {
            return false;
        }
        let had_any = self.targets.is_some() || self.pipelines.is_some();
        if had_any {
            self.release_gpu_resources();
        }
        had_any
    }

    /// Estimated VRAM bytes currently occupied by selection GPU textures (`atlas_tex`, `vp_tex`,
    /// and optional `floating_tex`). Returns `0` when inactive/released.
    pub fn allocated_vram_bytes(&self) -> u64 {
        let Some(ref t) = self.targets else {
            return 0;
        };
        let atlas_bytes = (TILE_SIZE as u64) * (TILE_SIZE as u64) * (t.atlas_capacity as u64);
        let vp_bytes = (t.vp_alloc_width as u64) * (t.vp_alloc_height as u64);
        let floating_bytes = t
            .floating_tex
            .as_ref()
            .map(|(_, _, w, h, _)| (*w as u64) * (*h as u64) * 4)
            .unwrap_or(0);
        atlas_bytes
            .saturating_add(vp_bytes)
            .saturating_add(floating_bytes)
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.active
    }

    /// Returns `true` when either a committed selection or a live Select Pen / Select Eraser
    /// stroke preview should render marching ants.
    #[inline]
    pub fn has_visible_ants(&self) -> bool {
        self.active || self.live_preview_active
    }

    #[inline]
    pub fn atlas_view(&self) -> &wgpu::TextureView {
        &self
            .targets
            .as_ref()
            .expect("selection overlay GPU targets initialized when active")
            .atlas_view
    }

    #[inline]
    pub fn atlas_gen(&self) -> u64 {
        self.atlas_gen
    }

    #[inline]
    pub fn default_alpha_f32(&self) -> f32 {
        self.default_value as f32 / 255.0
    }

    /// Returns the sparse GPU `R8Unorm` slot index for `coord` (or `None` if unallocated -> use `default_alpha_f32()`).
    #[inline]
    pub fn tile_slot(&self, coord: &TileCoord) -> Option<u32> {
        self.coord_to_slot.get(coord).copied()
    }

    /// Idle marching-ants cadence (~18 Hz) so static selections stay visually smooth while keeping GPU cool.
    pub const ANTS_IDLE_HZ: f32 = 18.0;
    /// Minimum interval in milliseconds between idle marching-ants redraw ticks (~55.56 ms).
    pub const ANTS_IDLE_INTERVAL_MS: f64 = 1000.0 / 18.0;

    #[inline]
    pub fn viewport_mask_view(&self) -> &wgpu::TextureView {
        &self
            .targets
            .as_ref()
            .expect("selection overlay GPU targets initialized when active")
            .vp_view
    }

    /// Monotonic identifier bumped whenever the viewport selection mask `TextureView` is reallocated.
    /// Used by `WgpuCompositor` to cache `live_merge` bind groups with zero per-frame allocations!
    #[inline]
    pub fn vp_mask_view_id(&self) -> u64 {
        self.vp_mask_view_id
    }

    #[inline]
    pub fn vp_mask_rebuilds(&self) -> u64 {
        self.vp_mask_rebuilds
    }

    /// Quantizes continuous elapsed seconds to crisp ~18 Hz marching-ants animation steps.
    #[inline]
    pub fn quantized_ants_time(time_sec: f32) -> f32 {
        let clamped = if time_sec.is_finite() && time_sec > 0.0 {
            time_sec
        } else {
            0.0
        };
        (clamped * Self::ANTS_IDLE_HZ).floor() / Self::ANTS_IDLE_HZ
    }

    /// Returns true if an active selection (or live selection brush stroke) needs an idle
    /// marching-ants redraw tick at `now_ms`.
    #[inline]
    pub fn should_redraw_ants_idle(&self, now_ms: f64) -> bool {
        (self.active || self.live_preview_active)
            && (now_ms - self.last_ants_render_ms) >= Self::ANTS_IDLE_INTERVAL_MS
    }

    /// Records that a marching-ants frame was presented at `now_ms`.
    #[inline]
    pub fn mark_ants_rendered(&mut self, now_ms: f64) {
        self.last_ants_render_ms = now_ms;
    }

    /// Synchronizes a `Document`'s [`SparseSelectionMask`] into GPU `R8Unorm` sparse tiles (O(1) no-op if unchanged).
    pub fn sync_from_mask(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mask_opt: Option<&SparseSelectionMask>,
    ) {
        let Some(mask) = mask_opt.filter(|m| !m.is_empty()) else {
            self.active = false;
            self.coord_to_slot.clear();
            self.synced_version = 0;
            self.vp_mask_cache_key = None;
            // Release VRAM-heavy selection textures (`atlas_tex`, `vp_tex`, `floating_tex`,
            // `inst_buf`) immediately when deselected while keeping compiled pipelines warm.
            self.drop_targets();
            return;
        };

        let surface_format = self.surface_format;
        let _ = self
            .pipelines
            .get_or_insert_with(|| Self::init_pipelines(device, surface_format));
        let needed = (mask.tiles.len() as u32).max(1);
        let max_layers = device.limits().max_texture_array_layers.max(4);
        let init_cap = needed.max(16).next_power_of_two().min(max_layers);
        let targets = self
            .targets
            .get_or_insert_with(|| Self::init_targets(device, init_cap));

        self.active = true;
        self.doc_width = mask.doc_width;
        self.doc_height = mask.doc_height;
        self.default_value = mask.default_value;

        // Sync floating pixels texture if floating selection is active
        if let Some(ref fl) = mask.floating {
            let needs_upload = targets
                .floating_tex
                .as_ref()
                .map(|(_, _, w, h, v)| *w != fl.width || *h != fl.height || *v != fl.version)
                .unwrap_or(true);
            if needs_upload && fl.width > 0 && fl.height > 0 {
                // Sampled by UV: past the GPU's 2D limit upload a box-downscaled copy.
                let (tex_w, tex_h, fl_rgba) = if fl.rgba.len()
                    == (fl.width as usize) * (fl.height as usize) * 4
                {
                    crate::tools::fit_preview_rgba8(device, fl.width, fl.height, &fl.rgba)
                } else {
                    (fl.width, fl.height, std::borrow::Cow::Borrowed(&fl.rgba[..]))
                };
                let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
                    label: Some("ink-sel-floating-rgba8"),
                    size: wgpu::Extent3d {
                        width: tex_w,
                        height: tex_h,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                });
                let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    &fl_rgba,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(tex_w * 4),
                        rows_per_image: Some(tex_h),
                    },
                    wgpu::Extent3d {
                        width: tex_w,
                        height: tex_h,
                        depth_or_array_layers: 1,
                    },
                );
                targets.floating_tex = Some((tex, view, fl.width, fl.height, fl.version));
                targets.floating_bg = None;
            }
        } else {
            targets.floating_tex = None;
            targets.floating_bg = None;
        }

        if self.synced_version == mask.version {
            return;
        }

        let should_grow = needed > targets.atlas_capacity && targets.atlas_capacity < max_layers;
        let should_shrink =
            targets.atlas_capacity > 64 && needed.saturating_mul(4) <= targets.atlas_capacity;
        if should_grow || should_shrink {
            let new_cap = needed.max(16).next_power_of_two().min(max_layers);
            if new_cap != targets.atlas_capacity {
                let (tex, view, actual_cap) = Self::alloc_atlas(device, new_cap);
                targets.atlas_tex = tex;
                targets.atlas_view = view;
                targets.atlas_capacity = actual_cap;
                self.atlas_gen = self.atlas_gen.saturating_add(1);
                targets.project_bg = None;
            }
        }

        self.coord_to_slot.clear();
        for (slot_idx, &coord) in mask.tiles.keys().enumerate() {
            if (slot_idx as u32) >= targets.atlas_capacity {
                break;
            }
            let raw = mask.materialize_tile(coord);
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &targets.atlas_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d {
                        x: 0,
                        y: 0,
                        z: slot_idx as u32,
                    },
                    aspect: wgpu::TextureAspect::All,
                },
                &raw,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(TILE_SIZE as u32), // 256 bytes exact alignment
                    rows_per_image: Some(TILE_SIZE as u32),
                },
                wgpu::Extent3d {
                    width: TILE_SIZE as u32,
                    height: TILE_SIZE as u32,
                    depth_or_array_layers: 1,
                },
            );
            self.coord_to_slot.insert(coord, slot_idx as u32);
        }
        self.synced_version = mask.version;
        self.vp_mask_cache_key = None;
    }

    /// Projects sparse `R8Unorm` selection tiles into viewport-resolution `self.vp_view`
    /// by recording the pass directly into a caller-supplied `CommandEncoder` (zero extra submit).
    ///
    /// Cached by `(synced_version, atlas_gen, doc_size, default_value, vp_size, camera_sig, floating_shift)`
    /// so 240 Hz hover cursor moves and 30 Hz marching-ants ticks do ZERO selection re-projection!
    #[allow(clippy::too_many_arguments)]
    pub fn encode_viewport_mask(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        mask_opt: Option<&SparseSelectionMask>,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
    ) {
        self.sync_from_mask(device, queue, mask_opt);
        if !self.active || vp_w == 0 || vp_h == 0 {
            return;
        }
        let Some(mask) = mask_opt else {
            return;
        };

        let max_dim = device.limits().max_texture_dimension_2d.min(16384).max(1);
        let vp_w = vp_w.min(max_dim);
        let vp_h = vp_h.min(max_dim);

        let safe_dpr = dpr.max(0.05);
        let (shift_x, shift_y) = mask
            .floating
            .as_ref()
            .map(|fl| ((fl.x - fl.orig_x) as f32, (fl.y - fl.orig_y) as f32))
            .unwrap_or((0.0, 0.0));

        let cache_key = VpMaskCacheKey {
            synced_version: self.synced_version,
            atlas_gen: self.atlas_gen,
            doc_width: self.doc_width,
            doc_height: self.doc_height,
            default_value: self.default_value,
            vp_w,
            vp_h,
            camera_sig: hash_sel_camera(camera, safe_dpr),
            shift_x_bits: if shift_x == 0.0 { 0 } else { shift_x.to_bits() },
            shift_y_bits: if shift_y == 0.0 { 0 } else { shift_y.to_bits() },
        };

        let (Some(ref pipelines), Some(ref mut targets)) = (&self.pipelines, &mut self.targets)
        else {
            return;
        };

        if targets.vp_width == vp_w
            && targets.vp_height == vp_h
            && self.vp_mask_cache_key == Some(cache_key)
        {
            return;
        }

        let target_alloc_w = round_up_vp_slack(vp_w, max_dim);
        let target_alloc_h = round_up_vp_slack(vp_h, max_dim);
        let need_grow = vp_w > targets.vp_alloc_width || vp_h > targets.vp_alloc_height;
        let need_shrink = targets.vp_alloc_width
            > target_alloc_w.saturating_add(SEL_VP_SLACK_STEP.saturating_mul(2))
            || targets.vp_alloc_height
                > target_alloc_h.saturating_add(SEL_VP_SLACK_STEP.saturating_mul(2));
        if need_grow || need_shrink {
            let next_w = if need_grow {
                target_alloc_w.max(targets.vp_alloc_width)
            } else {
                target_alloc_w
            };
            let next_h = if need_grow {
                target_alloc_h.max(targets.vp_alloc_height)
            } else {
                target_alloc_h
            };
            let (t, v) = Self::alloc_vp_mask(device, next_w, next_h);
            targets.vp_tex = t;
            targets.vp_view = v;
            targets.vp_alloc_width = next_w;
            targets.vp_alloc_height = next_h;
            self.vp_mask_view_id = self.vp_mask_view_id.saturating_add(1);
            targets.ants_bg = None;
            self.last_ants_uniform_key = None;
        }
        targets.vp_width = vp_w;
        targets.vp_height = vp_h;

        // Frustum-cull emitted selection tile quads against the visible document bounds
        // (critical for inverted selections on 4K–8K canvases!).
        let frustum = crate::compositor::calculate_visible_doc_bounds(
            vp_w as f32 / safe_dpr,
            vp_h as f32 / safe_dpr,
            camera,
            self.doc_width,
            self.doc_height,
        );
        let vis_min_tx =
            ((frustum.min_x as f32 - shift_x).floor() as i32).div_euclid(TILE_SIZE as i32) - 1;
        let vis_max_tx =
            ((frustum.max_x as f32 - shift_x).ceil() as i32).div_euclid(TILE_SIZE as i32) + 1;
        let vis_min_ty =
            ((frustum.min_y as f32 - shift_y).floor() as i32).div_euclid(TILE_SIZE as i32) - 1;
        let vis_max_ty =
            ((frustum.max_y as f32 - shift_y).ceil() as i32).div_euclid(TILE_SIZE as i32) + 1;

        let mut insts = Vec::with_capacity(self.coord_to_slot.len().min(64).max(16));
        if self.default_value > 0 {
            let max_tx = (self.doc_width.saturating_sub(1) / TILE_SIZE as u32) as i32;
            let max_ty = (self.doc_height.saturating_sub(1) / TILE_SIZE as u32) as i32;
            let tx0 = vis_min_tx.clamp(0, max_tx);
            let tx1 = vis_max_tx.clamp(0, max_tx);
            let ty0 = vis_min_ty.clamp(0, max_ty);
            let ty1 = vis_max_ty.clamp(0, max_ty);
            if !frustum.is_empty() && tx0 <= tx1 && ty0 <= ty1 {
                for ty in ty0..=ty1 {
                    for tx in tx0..=tx1 {
                        let coord = TileCoord::new(tx, ty);
                        let slot = self
                            .coord_to_slot
                            .get(&coord)
                            .map(|&s| s as f32)
                            .unwrap_or(-1.0);
                        insts.push(SelTileInst {
                            tile_origin_doc: [
                                (tx * TILE_SIZE as i32) as f32 + shift_x,
                                (ty * TILE_SIZE as i32) as f32 + shift_y,
                            ],
                            slot_f: slot,
                            _pad: 0.0,
                        });
                    }
                }
            }
        } else if !frustum.is_empty() {
            for (&coord, &slot) in &self.coord_to_slot {
                if coord.tx < vis_min_tx
                    || coord.tx > vis_max_tx
                    || coord.ty < vis_min_ty
                    || coord.ty > vis_max_ty
                {
                    continue;
                }
                insts.push(SelTileInst {
                    tile_origin_doc: [
                        (coord.tx * TILE_SIZE as i32) as f32 + shift_x,
                        (coord.ty * TILE_SIZE as i32) as f32 + shift_y,
                    ],
                    slot_f: slot as f32,
                    _pad: 0.0,
                });
            }
        }

        if insts.len() > targets.inst_cap {
            targets.inst_cap = insts.len().next_power_of_two();
            targets.inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-sel-tile-insts"),
                size: (targets.inst_cap * std::mem::size_of::<SelTileInst>()) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        if !insts.is_empty() {
            queue.write_buffer(&targets.inst_buf, 0, bytemuck::cast_slice(&insts));
        }

        let proj_u = SelProjectUniforms {
            viewport_size_phys: [vp_w as f32, vp_h as f32],
            doc_size: [self.doc_width as f32, self.doc_height as f32],
            pan_css: [camera.pan_x, camera.pan_y],
            zoom: camera.zoom.max(0.01),
            rotation_rad: camera.rotation.to_radians(),
            flip: [
                if camera.flip_x { -1.0 } else { 1.0 },
                if camera.flip_y { -1.0 } else { 1.0 },
            ],
            dpr: safe_dpr,
            default_val: self.default_value as f32 / 255.0,
        };
        queue.write_buffer(&pipelines.project_uniform_buf, 0, bytemuck::bytes_of(&proj_u));

        let proj_bgl = &pipelines.project_bgl;
        let project_uniform_buf = &pipelines.project_uniform_buf;
        let atlas_view = &targets.atlas_view;
        let proj_bg = targets.project_bg.get_or_insert_with(|| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-sel-project-bg"),
                layout: proj_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: project_uniform_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(atlas_view),
                    },
                ],
            })
        });

        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-sel-project-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &targets.vp_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            // Map NDC strictly into the top-left `[0..vp_w, 0..vp_h]` region of the slack-allocated `vp_tex`.
            pass.set_viewport(0.0, 0.0, vp_w as f32, vp_h as f32, 0.0, 1.0);
            pass.set_scissor_rect(0, 0, vp_w, vp_h);
            if !insts.is_empty() {
                pass.set_pipeline(&pipelines.project_pipeline);
                pass.set_bind_group(0, &*proj_bg, &[]);
                pass.set_vertex_buffer(0, targets.inst_buf.slice(..));
                pass.draw(0..6, 0..insts.len() as u32);
            }
        }
        self.vp_mask_cache_key = Some(cache_key);
        self.vp_mask_rebuilds = self.vp_mask_rebuilds.saturating_add(1);
    }

    /// Projects `mask_opt` AND an optional live Select Pen / Select Eraser sparse GPU stroke into
    /// `self.vp_view` in a single `CommandEncoder` so animated GPU Marching Ants appear in real
    /// time while dragging (before mouse-up commit!).
    #[allow(clippy::too_many_arguments)]
    pub fn encode_viewport_mask_with_live_stroke(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        mask_opt: Option<&SparseSelectionMask>,
        live_stroke: Option<&LiveSelectionStroke<'_>>,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
    ) {
        let has_base_mask = mask_opt.is_some_and(|m| !m.is_empty());
        let active_live = live_stroke.filter(|live| {
            !live.coord_to_slot.is_empty() && (!live.erase || has_base_mask)
        });
        let Some(live) = active_live else {
            self.clear_live_stroke_bind_group();
            self.encode_viewport_mask(device, queue, encoder, mask_opt, camera, vp_w, vp_h, dpr);
            return;
        };
        if vp_w == 0 || vp_h == 0 {
            self.live_preview_active = false;
            return;
        }

        let max_dim = device.limits().max_texture_dimension_2d.min(16384).max(1);
        let vp_w = vp_w.min(max_dim);
        let vp_h = vp_h.min(max_dim);
        let safe_dpr = dpr.max(0.05);

        let load_op = if has_base_mask {
            // Re-project the clean committed mask first (previous frame's `vp_tex` had live stroke
            // dabs blended into it), then keep `vp_mask_cache_key = None` so post-stroke frames
            // also re-project cleanly.
            self.vp_mask_cache_key = None;
            self.encode_viewport_mask(device, queue, encoder, mask_opt, camera, vp_w, vp_h, dpr);
            self.vp_mask_cache_key = None;
            wgpu::LoadOp::Load
        } else {
            let surface_format = self.surface_format;
            let _ = self
                .pipelines
                .get_or_insert_with(|| Self::init_pipelines(device, surface_format));
            let targets = self
                .targets
                .get_or_insert_with(|| Self::init_targets(device, 4));
            self.active = false;
            self.coord_to_slot.clear();
            self.synced_version = 0;
            self.vp_mask_cache_key = None;
            self.doc_width = live.doc_width.max(1);
            self.doc_height = live.doc_height.max(1);
            self.default_value = 0;

            let target_alloc_w = round_up_vp_slack(vp_w, max_dim);
            let target_alloc_h = round_up_vp_slack(vp_h, max_dim);
            let need_grow = vp_w > targets.vp_alloc_width || vp_h > targets.vp_alloc_height;
            let need_shrink = targets.vp_alloc_width
                > target_alloc_w.saturating_add(SEL_VP_SLACK_STEP.saturating_mul(2))
                || targets.vp_alloc_height
                    > target_alloc_h.saturating_add(SEL_VP_SLACK_STEP.saturating_mul(2));
            if need_grow || need_shrink {
                let next_w = if need_grow {
                    target_alloc_w.max(targets.vp_alloc_width)
                } else {
                    target_alloc_w
                };
                let next_h = if need_grow {
                    target_alloc_h.max(targets.vp_alloc_height)
                } else {
                    target_alloc_h
                };
                let (t, v) = Self::alloc_vp_mask(device, next_w, next_h);
                targets.vp_tex = t;
                targets.vp_view = v;
                targets.vp_alloc_width = next_w;
                targets.vp_alloc_height = next_h;
                self.vp_mask_view_id = self.vp_mask_view_id.saturating_add(1);
                targets.ants_bg = None;
                self.last_ants_uniform_key = None;
            }
            targets.vp_width = vp_w;
            targets.vp_height = vp_h;

            if let Some(ref pipelines) = self.pipelines {
                let proj_u = SelProjectUniforms {
                    viewport_size_phys: [vp_w as f32, vp_h as f32],
                    doc_size: [self.doc_width as f32, self.doc_height as f32],
                    pan_css: [camera.pan_x, camera.pan_y],
                    zoom: camera.zoom.max(0.01),
                    rotation_rad: camera.rotation.to_radians(),
                    flip: [
                        if camera.flip_x { -1.0 } else { 1.0 },
                        if camera.flip_y { -1.0 } else { 1.0 },
                    ],
                    dpr: safe_dpr,
                    default_val: 0.0,
                };
                queue.write_buffer(&pipelines.project_uniform_buf, 0, bytemuck::bytes_of(&proj_u));
            }
            wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
        };

        let (Some(ref pipelines), Some(ref mut targets)) = (&self.pipelines, &mut self.targets)
        else {
            self.live_preview_active = false;
            return;
        };

        let frustum = crate::compositor::calculate_visible_doc_bounds(
            vp_w as f32 / safe_dpr,
            vp_h as f32 / safe_dpr,
            camera,
            self.doc_width,
            self.doc_height,
        );
        let mut live_insts = Vec::with_capacity(live.coord_to_slot.len().min(64).max(8));
        if !frustum.is_empty() {
            let vis_min_tx = frustum.min_x.div_euclid(TILE_SIZE as i32) - 1;
            let vis_max_tx = frustum.max_x.div_euclid(TILE_SIZE as i32) + 1;
            let vis_min_ty = frustum.min_y.div_euclid(TILE_SIZE as i32) - 1;
            let vis_max_ty = frustum.max_y.div_euclid(TILE_SIZE as i32) + 1;
            for (&coord, &slot) in live.coord_to_slot {
                if coord.tx < vis_min_tx
                    || coord.tx > vis_max_tx
                    || coord.ty < vis_min_ty
                    || coord.ty > vis_max_ty
                {
                    continue;
                }
                live_insts.push(SelTileInst {
                    tile_origin_doc: [
                        (coord.tx * TILE_SIZE as i32) as f32,
                        (coord.ty * TILE_SIZE as i32) as f32,
                    ],
                    slot_f: slot as f32,
                    _pad: 0.0,
                });
            }
        }

        if live_insts.len() > targets.live_inst_cap {
            targets.live_inst_cap = live_insts.len().next_power_of_two();
            targets.live_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-sel-live-tile-insts"),
                size: (targets.live_inst_cap * std::mem::size_of::<SelTileInst>()) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        if !live_insts.is_empty() {
            queue.write_buffer(&targets.live_inst_buf, 0, bytemuck::cast_slice(&live_insts));
        }

        let need_bg = targets
            .live_stroke_bg
            .as_ref()
            .is_none_or(|(id, _)| *id != live.pool_id);
        if need_bg {
            let entries = crate::brush::stroke_pages::with_extra_page_views(
                vec![
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: pipelines.project_uniform_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(live.page_views[0]),
                    },
                ],
                1,
                2,
                &live.page_views,
            );
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-sel-live-stroke-bg"),
                layout: &pipelines.live_stroke_bgl,
                entries: &entries,
            });
            targets.live_stroke_bg = Some((live.pool_id, bg));
        }
        let Some((_, ref live_bg)) = targets.live_stroke_bg else {
            return;
        };

        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-sel-live-stroke-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &targets.vp_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: load_op,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_viewport(0.0, 0.0, vp_w as f32, vp_h as f32, 0.0, 1.0);
            pass.set_scissor_rect(0, 0, vp_w, vp_h);
            if !live_insts.is_empty() {
                let pipeline = if live.erase {
                    &pipelines.live_stroke_erase_pipeline
                } else {
                    &pipelines.live_stroke_add_pipeline
                };
                pass.set_pipeline(pipeline);
                pass.set_bind_group(0, live_bg, &[]);
                pass.set_vertex_buffer(0, targets.live_inst_buf.slice(..));
                pass.draw(0..6, 0..live_insts.len() as u32);
            }
        }
        self.live_preview_active = true;
    }

    /// Projects sparse `R8Unorm` selection tiles into viewport-resolution `self.vp_view`
    /// so both `WgpuCompositor` (live stroke clipping) and `render_floating_and_ants` can read it.
    #[allow(clippy::too_many_arguments)]
    pub fn project_viewport_mask(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mask_opt: Option<&SparseSelectionMask>,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
    ) {
        self.sync_from_mask(device, queue, mask_opt);
        if !self.active || vp_w == 0 || vp_h == 0 {
            return;
        }
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-sel-project-encoder"),
        });
        self.encode_viewport_mask(device, queue, &mut encoder, mask_opt, camera, vp_w, vp_h, dpr);
        queue.submit(Some(encoder.finish()));
    }

    /// Encodes optional floating selection pixels + animated display-resolution GPU Marching Ants
    /// onto `target_view` inside a caller-supplied `CommandEncoder` (zero extra submit).
    #[allow(clippy::too_many_arguments)]
    pub fn encode_floating_and_ants(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        mask_opt: Option<&SparseSelectionMask>,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
        time_sec: f32,
        target_view: &wgpu::TextureView,
    ) {
        if !self.has_visible_ants() || vp_w == 0 || vp_h == 0 {
            return;
        }
        let (Some(ref pipelines), Some(ref mut targets)) = (&self.pipelines, &mut self.targets)
        else {
            return;
        };

        let q_time = Self::quantized_ants_time(time_sec);
        let ants_step = (q_time * Self::ANTS_IDLE_HZ).round() as u64;
        let safe_dpr = dpr.max(0.05);
        let u_key = (vp_w, vp_h, safe_dpr.to_bits(), ants_step);
        if self.last_ants_uniform_key != Some(u_key) {
            let ants_u = MarchingAntsUniforms {
                viewport_size_phys: [vp_w as f32, vp_h as f32],
                dpr: safe_dpr,
                time_sec: q_time,
                active_flag: 1,
                _pad0: 0,
                _pad1: 0,
                _pad2: 0,
            };
            queue.write_buffer(&pipelines.ants_uniform_buf, 0, bytemuck::bytes_of(&ants_u));
            self.last_ants_uniform_key = Some(u_key);
        }

        let ants_bgl = &pipelines.ants_bgl;
        let ants_uniform_buf = &pipelines.ants_uniform_buf;
        let vp_view = &targets.vp_view;
        let ants_bg = targets.ants_bg.get_or_insert_with(|| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-marching-ants-bg"),
                layout: ants_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: ants_uniform_buf.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(vp_view),
                    },
                ],
            })
        });

        // Pass 1: Draw optional floating selection pixels directly onto swapchain target
        if let (Some(mask), Some((_, ref fl_view, _, _, _))) = (mask_opt, &targets.floating_tex) {
          if let Some(ref fl) = mask.floating {
            let fl_u = FloatingQuadUniforms {
                viewport_size_phys: [vp_w as f32, vp_h as f32],
                doc_size: [self.doc_width as f32, self.doc_height as f32],
                pan_css: [camera.pan_x, camera.pan_y],
                zoom: camera.zoom.max(0.01),
                rotation_rad: camera.rotation.to_radians(),
                flip: [
                    if camera.flip_x { -1.0 } else { 1.0 },
                    if camera.flip_y { -1.0 } else { 1.0 },
                ],
                dpr: dpr.max(0.05),
                opacity: 1.0,
                rect_doc: [fl.x as f32, fl.y as f32, fl.width as f32, fl.height as f32],
            };
            queue.write_buffer(&pipelines.floating_uniform_buf, 0, bytemuck::bytes_of(&fl_u));
            let floating_bgl = &pipelines.floating_bgl;
            let floating_uniform_buf = &pipelines.floating_uniform_buf;
            let linear_sampler = &pipelines.linear_sampler;
            let fl_bg = targets.floating_bg.get_or_insert_with(|| {
                device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("ink-sel-floating-bg"),
                    layout: floating_bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: floating_uniform_buf.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::TextureView(fl_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::Sampler(linear_sampler),
                        },
                    ],
                })
            });
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-sel-floating-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&pipelines.floating_pipeline);
            pass.set_bind_group(0, &*fl_bg, &[]);
            pass.draw(0..6, 0..1);
          }
        }

        // Pass 2: Animated Display-Resolution GPU Marching Ants
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-marching-ants-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&pipelines.ants_pipeline);
            pass.set_bind_group(0, &*ants_bg, &[]);
            pass.draw(0..3, 0..1);
        }
    }

    /// Renders optional floating selection pixels + animated display-resolution GPU Marching Ants
    /// onto `target_view` using the already-projected `self.vp_view`.
    #[allow(clippy::too_many_arguments)]
    pub fn render_floating_and_ants(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mask_opt: Option<&SparseSelectionMask>,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
        time_sec: f32,
        target_view: &wgpu::TextureView,
    ) {
        if !self.active || vp_w == 0 || vp_h == 0 || mask_opt.is_none() {
            return;
        }
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-sel-ants-encoder"),
        });
        self.encode_floating_and_ants(
            device,
            queue,
            &mut encoder,
            mask_opt,
            camera,
            vp_w,
            vp_h,
            dpr,
            time_sec,
            target_view,
        );
        queue.submit(Some(encoder.finish()));
    }

    /// Projects the sparse `R8Unorm` selection tiles into viewport space and renders
    /// floating pixels + animated display-resolution GPU Marching Ants onto `target_view`.
    #[allow(clippy::too_many_arguments)]
    pub fn render_overlay(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mask_opt: Option<&SparseSelectionMask>,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
        time_sec: f32,
        target_view: &wgpu::TextureView,
    ) {
        self.project_viewport_mask(device, queue, mask_opt, camera, vp_w, vp_h, dpr);
        self.render_floating_and_ants(device, queue, mask_opt, camera, vp_w, vp_h, dpr, time_sec, target_view);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu::GpuRenderer;
    use crate::types::SurfaceTarget;

    #[test]
    fn selection_overlay_releases_gpu_on_empty_and_recreates_lazily() {
        let _dx12_guard = crate::lock_dx12_test();
        let Ok(renderer) = GpuRenderer::new_with_vram(
            SurfaceTarget::Headless {
                width: 256,
                height: 256,
            },
            256,
            256,
            32 * 1024 * 1024,
        ) else {
            return;
        };

        let mut overlay = GpuSelectionOverlay::new(renderer.device(), wgpu::TextureFormat::Bgra8Unorm);
        assert!(!overlay.is_active());
        assert_eq!(overlay.allocated_vram_bytes(), 0);
        assert!(!overlay.release_gpu_if_inactive());

        let mut mask = SparseSelectionMask::new_empty(512, 512);
        mask.set_tile_raw(TileCoord::new(0, 0), vec![255u8; TILE_SIZE * TILE_SIZE]);
        mask.recompute_bounds();
        mask.bump_version();
        let cam = CameraState {
            pan_x: 200.0,
            pan_y: 150.0,
            zoom: 1.0,
            ..CameraState::default()
        };

        // Lazy allocation on first non-empty selection + projection with resize slack.
        overlay.project_viewport_mask(renderer.device(), renderer.queue(), Some(&mask), &cam, 400, 300, 1.0);
        assert!(overlay.is_active());
        assert!(overlay.allocated_vram_bytes() > 0);
        let vp_id_1 = overlay.vp_mask_view_id();
        let atlas_gen_1 = overlay.atlas_gen();

        // Minor resize within 128px slack reuses `vp_tex` without reallocating or bumping `vp_mask_view_id`.
        overlay.project_viewport_mask(renderer.device(), renderer.queue(), Some(&mask), &cam, 390, 295, 1.0);
        assert_eq!(overlay.vp_mask_view_id(), vp_id_1);

        // Idle release must NOT tear down an active visible selection.
        assert!(!overlay.release_gpu_if_inactive());
        assert!(overlay.is_active());
        assert!(overlay.allocated_vram_bytes() > 0);

        // Clearing selection eagerly releases heavy textures (`atlas_tex`, `vp_tex`) and bumps IDs.
        overlay.sync_from_mask(renderer.device(), renderer.queue(), None);
        assert!(!overlay.is_active());
        assert_eq!(overlay.allocated_vram_bytes(), 0);
        assert!(overlay.atlas_gen() > atlas_gen_1);
        assert!(overlay.vp_mask_view_id() > vp_id_1);

        // Idle release when inactive frees remaining compiled pipelines cleanly.
        assert!(overlay.release_gpu_if_inactive());
        assert!(!overlay.release_gpu_if_inactive());

        // Next non-empty selection lazily recreates pipelines + targets cleanly with zero errors.
        overlay.project_viewport_mask(renderer.device(), renderer.queue(), Some(&mask), &cam, 400, 300, 1.0);
        assert!(overlay.is_active());
        assert!(overlay.allocated_vram_bytes() > 0);

        // Explicit full release drops everything unconditionally.
        overlay.release_gpu_resources();
        assert!(!overlay.is_active());
        assert_eq!(overlay.allocated_vram_bytes(), 0);
    }

    #[test]
    fn live_pen_selection_and_eraser_render_marching_ants_before_commit() {
        let _dx12_guard = crate::lock_dx12_test();
        let Ok(renderer) = GpuRenderer::new_with_vram(
            SurfaceTarget::Headless {
                width: 256,
                height: 256,
            },
            256,
            256,
            32 * 1024 * 1024,
        ) else {
            return;
        };
        let device = renderer.device();
        let queue = renderer.queue();

        let mut stroke_engine = crate::brush::GpuBrushEngine::new(device, queue);
        let mut brush = crate::brush::NativeBrushConfig::default();
        brush.size = 60.0;
        brush.hardness = 1.0;
        brush.opacity = 0.55;
        brush.fg_color = [0.18, 0.78, 0.45];

        stroke_engine.begin_stroke(256, 256, false, brush.clone(), [0.0, 0.0]);
        stroke_engine.set_selection_brush_stroke_mode(true, false);
        let dab = crate::brush::GpuBrushDab {
            pos_size: [128.0, 128.0, 30.0, 30.0],
            rot_tip: [1.0, 0.0, 0.0, 1.0],
            color_rgba: [0.18, 0.78, 0.45, 1.0],
            bg_grain: [1.0, 1.0, 1.0, 0.0],
            extra: [1.0, 1.0, 1.0, 0.0],
        };
        let touched = stroke_engine.stamp_dabs(device, queue, &[dab], &[]);
        assert!(!touched.is_empty(), "select-pen dab must touch at least one tile");

        let mut overlay = GpuSelectionOverlay::new(device, wgpu::TextureFormat::Bgra8Unorm);
        let cam = CameraState {
            pan_x: 128.0,
            pan_y: 128.0,
            zoom: 1.0,
            ..CameraState::default()
        };

        let render_and_readback =
            |overlay: &mut GpuSelectionOverlay,
             mask_opt: Option<&SparseSelectionMask>,
             live_opt: Option<&LiveSelectionStroke<'_>>|
             -> Vec<u8> {
                let target_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
                    label: Some("test-sel-ants-target"),
                    size: wgpu::Extent3d {
                        width: 256,
                        height: 256,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Bgra8Unorm,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                    view_formats: &[],
                });
                let target_view = target_tex.create_view(&wgpu::TextureViewDescriptor::default());
                let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("test-sel-ants-enc"),
                });
                overlay.encode_viewport_mask_with_live_stroke(
                    device,
                    queue,
                    &mut encoder,
                    mask_opt,
                    live_opt,
                    &cam,
                    256,
                    256,
                    1.0,
                );
                {
                    let _clear_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: Some("test-clear"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view: &target_view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Clear(wgpu::Color {
                                    r: 0.5,
                                    g: 0.5,
                                    b: 0.5,
                                    a: 1.0,
                                }),
                                store: wgpu::StoreOp::Store,
                            },
                        })],
                        depth_stencil_attachment: None,
                        timestamp_writes: None,
                        occlusion_query_set: None,
                        multiview_mask: None,
                    });
                }
                overlay.encode_floating_and_ants(
                    device,
                    queue,
                    &mut encoder,
                    mask_opt,
                    &cam,
                    256,
                    256,
                    1.0,
                    0.0,
                    &target_view,
                );
                let staging = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("test-sel-ants-staging"),
                    size: 256 * 256 * 4,
                    usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        texture: &target_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer: &staging,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(256 * 4),
                            rows_per_image: Some(256),
                        },
                    },
                    wgpu::Extent3d {
                        width: 256,
                        height: 256,
                        depth_or_array_layers: 1,
                    },
                );
                queue.submit(Some(encoder.finish()));
                let slice = staging.slice(..);
                let (tx, rx) = std::sync::mpsc::channel();
                slice.map_async(wgpu::MapMode::Read, move |r| {
                    let _ = tx.send(r);
                });
                let _ = device.poll(wgpu::PollType::wait_indefinitely());
                rx.recv().unwrap().unwrap();
                let data = slice.get_mapped_range().unwrap().to_vec();
                staging.unmap();
                data
            };

        // 1. Live Select Pen with NO committed selection yet (`mask_opt = None`):
        let (pool_id, page_views, coord_to_slot) = stroke_engine.active_stroke_atlas_with_id();
        let live_add = LiveSelectionStroke {
            pool_id,
            page_views,
            coord_to_slot,
            doc_width: 256,
            doc_height: 256,
            erase: false,
        };
        let pixels = render_and_readback(&mut overlay, None, Some(&live_add));
        assert!(!overlay.is_active(), "committed selection is still None");
        assert!(
            overlay.has_visible_ants(),
            "live Pen Selection stroke must enable marching ants before mouse release"
        );
        // Far corner (10, 10) must remain mid-gray (~128).
        let corner_off = (10 * 256 + 10) * 4;
        assert!(
            (pixels[corner_off] as i32 - 128).abs() <= 2,
            "outside stroke must remain untouched"
        );
        // Count pixels drawn as marching ants (strongly white or dark, far from 128).
        let ants_pixels = pixels
            .chunks_exact(4)
            .filter(|px| (px[0] as i32 - 128).abs() > 80)
            .count();
        assert!(
            ants_pixels > 100,
            "live Pen Selection dab perimeter must render visible marching ants, got {ants_pixels}"
        );

        // 2. Live Select Eraser cutting a hole in an existing full selection:
        let mut full_mask = SparseSelectionMask::new_empty(256, 256);
        full_mask.set_tile_raw(TileCoord::new(0, 0), vec![255u8; TILE_SIZE * TILE_SIZE]);
        full_mask.recompute_bounds();
        full_mask.bump_version();
        let live_erase = LiveSelectionStroke {
            pool_id,
            page_views,
            coord_to_slot,
            doc_width: 256,
            doc_height: 256,
            erase: true,
        };
        let erase_pixels = render_and_readback(&mut overlay, Some(&full_mask), Some(&live_erase));
        // Interior box [80..176, 80..176] has NO ants on a full-canvas selection, so any ants
        // inside that box MUST come from the live Select Eraser cutout perimeter!
        let mut hole_ants = 0usize;
        for y in 80..176 {
            for x in 80..176 {
                let o = (y * 256 + x) * 4;
                if (erase_pixels[o] as i32 - 128).abs() > 80 {
                    hole_ants += 1;
                }
            }
        }
        assert!(
            hole_ants > 100,
            "live Select Eraser cutout must render real-time marching ants, got {hole_ants}"
        );

        // 3. Clearing the live stroke with no committed selection releases resources cleanly:
        let _ = render_and_readback(&mut overlay, None, None);
        assert!(!overlay.has_visible_ants());
        assert_eq!(overlay.allocated_vram_bytes(), 0);
    }
}
