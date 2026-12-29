//! Phase 6 Native Interactive Raster/GPU Tool Engines (`tools/`):
//! - `liquify`: Interactive DX12 GPU `RG16Float` displacement field Liquify (all 8 modes + multi-layer)
//! - `fill`: Direct Rust Flood Fill, Lasso Fill, Smart Line Fill (`enclose-and-fill`, `paint-unfilled`),
//!   and <0.1 ms native Eyedropper / Pipette
//! - `easy_fill`: Easy Fill Brush, fills every lineart area a brush trail crosses
//! - `transform`: Interactive DX12 GPU 5-mode Transform & Warp (`affine`, `perspective`, `mesh`, `puppet`, `cage`)
//! - `retouch`: Direct Rust Smudge (KM pigment), Blur, Dodge, Burn, Sponge, Clone Stamp, Heal
//! - `gradient`: Direct Rust + GPU Live Preview Gradients (`linear`, `radial`, `conical`, `diamond`, `mesh`)
//! - `shape`: Direct Rust + GPU Live Preview Shapes (8 kinds) + QuickShape auto-snap recognizer
//! - `filters`: Direct Rust + Live GPU Preview Spatial Filters (Gaussian, Motion, Unsharp, Film Grain),
//!   all 9 Tonal Corrections, and <2 ms Layer Histogram
//! - `filter_effects`: Color, sharpening, artistic and edge filter algorithms used by `filters`
//! - `vector`: Direct Rust Vector Layer & Cubic Bézier Pen rasterization

pub mod easy_fill;
pub mod fill;
pub mod filter_effects;
pub mod filters;
pub mod gradient;
pub mod liquify;
pub mod retouch;
pub mod shape;
pub mod transform;
pub mod vector;

use crate::gpu_texture::EngineTextures;
use crate::tiles::RectI32;
use crate::types::CameraState;
use bytemuck::{Pod, Zeroable};
use rayon::prelude::*;
use std::borrow::Cow;

/// Integer box factor that brings a `w×h` preview image under the device's 2D texture limit
/// (a 20 000 px layer is wider than the 16 384 px D3D12 maximum). `1` when it already fits.
pub(crate) fn preview_downscale_factor(w: u32, h: u32, max_dim: u32) -> u32 {
    w.max(h).div_ceil(max_dim.max(1)).max(1)
}

/// Alpha-weighted `k×k` box downscale of straight RGBA8 (result straight RGBA8). Only used for
/// GPU previews that are sampled by UV, so a smaller texture shows the same picture.
pub(crate) fn downscale_rgba8_box(w: u32, h: u32, rgba: &[u8], k: u32) -> (u32, u32, Vec<u8>) {
    let k = k.max(1) as usize;
    let (w, h) = (w as usize, h as usize);
    let ow = w.div_ceil(k);
    let oh = h.div_ceil(k);
    let mut out = vec![0u8; ow * oh * 4];
    out.par_chunks_exact_mut(ow * 4).enumerate().for_each(|(oy, row)| {
        let y0 = oy * k;
        let y1 = (y0 + k).min(h);
        for ox in 0..ow {
            let x0 = ox * k;
            let x1 = (x0 + k).min(w);
            let (mut r, mut g, mut b, mut a) = (0u64, 0u64, 0u64, 0u64);
            for y in y0..y1 {
                for x in x0..x1 {
                    let p = (y * w + x) * 4;
                    let pa = u64::from(rgba[p + 3]);
                    r += u64::from(rgba[p]) * pa;
                    g += u64::from(rgba[p + 1]) * pa;
                    b += u64::from(rgba[p + 2]) * pa;
                    a += pa;
                }
            }
            if a == 0 {
                continue;
            }
            let n = ((y1 - y0) * (x1 - x0)) as u64;
            let d = &mut row[ox * 4..ox * 4 + 4];
            d[0] = ((r + a / 2) / a).min(255) as u8;
            d[1] = ((g + a / 2) / a).min(255) as u8;
            d[2] = ((b + a / 2) / a).min(255) as u8;
            d[3] = ((a + n / 2) / n).min(255) as u8;
        }
    });
    (ow as u32, oh as u32, out)
}

/// Straight RGBA8 preview image fitted to the device's texture limit: borrowed as-is when it
/// fits, otherwise box-downscaled. Returns `(tex_w, tex_h, pixels)`.
pub(crate) fn fit_preview_rgba8<'a>(
    device: &wgpu::Device,
    w: u32,
    h: u32,
    rgba: &'a [u8],
) -> (u32, u32, Cow<'a, [u8]>) {
    let k = preview_downscale_factor(w, h, device.limits().max_texture_dimension_2d);
    if k <= 1 {
        return (w, h, Cow::Borrowed(rgba));
    }
    let (tw, th, v) = downscale_rgba8_box(w, h, rgba, k);
    (tw, th, Cow::Owned(v))
}

pub use easy_fill::{
    easy_fill_document, easy_fill_preview, EasyFillCache, EasyFillParams, EasyFillPreview,
    EasyFillPreviewOptions,
};
pub use fill::{
    enclose_and_fill_document, flood_fill_document, lasso_fill_document, paint_unfilled_document,
    pick_color_document, pick_color_document_for_layer, pick_color_document_for_layer_with_radius,
    EncloseFillParams, EncloseTarget, FillOutcome, FillReferMode, FloodFillParams, LassoFillParams,
    PaintUnfilledParams, PickedColorDto,
};
pub use filters::{
    apply_filter_rgba8, apply_image_op_to_document, apply_tonal_rgba8, compute_layer_histogram,
    film_grain_rgba8, gaussian_blur_rgba8, motion_blur_rgba8, render_image_op_layer_preview_rgba,
    render_image_op_preview_rgba, unsharp_mask_rgba8, CurvePoint, FilterApplyResult, FilterSpec,
    GradientMapStop, ImageOpSpec, LayerHistogram, LevelChannel, TonalSpec,
};
pub use gradient::{
    commit_gradient_to_document, render_gradient_rgba8, GradientBlendMode, GradientCommitResult,
    GradientMeshNode, GradientMeshParams, GradientParams, GradientRepeatMode, GradientStop,
    GradientType,
};
pub use liquify::{GpuLiquifyEngine, LiquifyMode, LiquifySettings, LiquifyStepParams};
pub use retouch::{
    CloneSampleMode, RetouchCommitResult, RetouchKind, RetouchSession, RetouchSettings,
    RetouchStepParams, SpongeMode, TonalRange,
};
pub use shape::{
    commit_shape_to_document, recognize_quick_shape, render_shape_rgba8, shape_bounds,
    QuickShapeKind, QuickShapeResult, ShapeCommitResult, ShapeKind, ShapeMode, ShapeParams,
};
pub use transform::{
    AffineState, CageState, GpuTransformEngine, MeshState, Point2D, PuppetPin, PuppetState,
    TransformCommitResult, TransformMode, TransformSessionSnapshot, TransformUpdatePayload,
};
pub use vector::{
    rasterize_bezier_path, rasterize_vector_layer, BezierAnchor, BezierPathParams,
    VectorRasterResult, VectorStrokePath, VectorStrokePoint,
};

// ============================================================================
// Unified Live GPU Overlay Preview Renderer (Gradients, Shapes, Filters/Tonal)
// ============================================================================

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ToolOverlayUniforms {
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

const TOOL_OVERLAY_QUAD_WGSL: &str = r#"
struct ToolOverlayUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    opacity: f32,
    rect_doc: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: ToolOverlayUniforms;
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
    let rot = vec2<f32>(centered.x * c - centered.y * s, centered.x * s + centered.y * c);
    let screen_phys = (u.pan_css + rot * u.zoom) * u.dpr;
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

struct ToolPreviewGpu {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
    uniform_buf: wgpu::Buffer,
    sampler: wgpu::Sampler,
}

/// Lightweight DX12 GPU quad overlay used for live interactive previews of Gradients,
/// Shapes, and live Filter/Tonal previews (zero WebView2 `<canvas>`!).
pub struct GpuToolPreviewOverlay {
    surface_format: wgpu::TextureFormat,
    gpu: Option<ToolPreviewGpu>,
    active_tex: Option<(wgpu::Texture, wgpu::TextureView, wgpu::BindGroup, RectI32, f32)>,
    /// When set, hides this layer in the base compositor while a live Filter/Tonal replacement preview is shown.
    pub replaced_layer_id: Option<String>,
}

impl GpuToolPreviewOverlay {
    pub fn new(_device: &wgpu::Device, surface_format: wgpu::TextureFormat) -> Self {
        Self {
            surface_format,
            gpu: None,
            active_tex: None,
            replaced_layer_id: None,
        }
    }

    fn init_gpu(device: &wgpu::Device, surface_format: wgpu::TextureFormat) -> ToolPreviewGpu {
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-tool-overlay-bgl"),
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
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-tool-overlay-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(TOOL_OVERLAY_QUAD_WGSL)),
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-tool-overlay-pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-tool-overlay-pipeline"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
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
        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-tool-overlay-uniforms"),
            size: std::mem::size_of::<ToolOverlayUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-tool-overlay-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });

        ToolPreviewGpu {
            bgl,
            pipeline,
            uniform_buf,
            sampler,
        }
    }

    pub fn is_active(&self) -> bool {
        self.active_tex.is_some()
    }

    pub fn set_rgba8_preview(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        rect: RectI32,
        rgba: &[u8],
        opacity: f32,
        replaced_layer_id: Option<String>,
    ) {
        if rect.is_empty() || rgba.len() != (rect.width as usize) * (rect.height as usize) * 4 {
            self.clear();
            return;
        }
        let surface_format = self.surface_format;
        let gpu = self
            .gpu
            .get_or_insert_with(|| Self::init_gpu(device, surface_format));
        // The quad still covers `rect`; only the sampled texture shrinks past the GPU limit.
        let (tex_w, tex_h, rgba) = fit_preview_rgba8(device, rect.width, rect.height, rgba);
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-tool-preview-rgba8"),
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
            &rgba,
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
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-tool-overlay-bg"),
            layout: &gpu.bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: gpu.uniform_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&gpu.sampler),
                },
            ],
        });
        self.active_tex = Some((tex, view, bg, rect, opacity.clamp(0.0, 1.0)));
        self.replaced_layer_id = replaced_layer_id;
    }

    pub fn clear(&mut self) {
        self.active_tex = None;
        self.replaced_layer_id = None;
    }

    /// Releases the lazily-allocated preview GPU pipeline & uniform buffer when no overlay is active.
    pub fn release_gpu_if_idle(&mut self) {
        if self.active_tex.is_none() {
            self.gpu = None;
        }
    }

    /// Estimated VRAM bytes currently occupied by the active tool preview texture.
    pub fn allocated_vram_bytes(&self) -> u64 {
        let mut bytes = if self.gpu.is_some() {
            std::mem::size_of::<ToolOverlayUniforms>() as u64
        } else {
            0
        };
        if let Some((_, _, _, rect, _)) = &self.active_tex {
            bytes = bytes.saturating_add((rect.width as u64) * (rect.height as u64) * 4);
        }
        bytes
    }

    #[allow(clippy::too_many_arguments)]
    pub fn encode(
        &self,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        doc_w: u32,
        doc_h: u32,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
        target_view: &wgpu::TextureView,
    ) {
        let Some(ref gpu) = self.gpu else {
            return;
        };
        let Some((_, _, ref bg, rect, opacity)) = self.active_tex else {
            return;
        };
        if vp_w == 0 || vp_h == 0 || rect.is_empty() {
            return;
        }
        let u = ToolOverlayUniforms {
            viewport_size_phys: [vp_w as f32, vp_h as f32],
            doc_size: [doc_w as f32, doc_h as f32],
            pan_css: [camera.pan_x, camera.pan_y],
            zoom: camera.zoom.max(0.01),
            rotation_rad: camera.rotation.to_radians(),
            flip: [
                if camera.flip_x { -1.0 } else { 1.0 },
                if camera.flip_y { -1.0 } else { 1.0 },
            ],
            dpr: dpr.max(0.05),
            opacity,
            rect_doc: [
                rect.x as f32,
                rect.y as f32,
                rect.width as f32,
                rect.height as f32,
            ],
        };
        queue.write_buffer(&gpu.uniform_buf, 0, bytemuck::bytes_of(&u));
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-tool-overlay-pass"),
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
        pass.set_viewport(0.0, 0.0, vp_w as f32, vp_h as f32, 0.0, 1.0);
        pass.set_scissor_rect(0, 0, vp_w, vp_h);
        pass.set_pipeline(&gpu.pipeline);
        pass.set_bind_group(0, bg, &[]);
        pass.draw(0..6, 0..1);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        doc_w: u32,
        doc_h: u32,
        camera: &CameraState,
        vp_w: u32,
        vp_h: u32,
        dpr: f32,
        target_view: &wgpu::TextureView,
    ) {
        if self.active_tex.is_none() || vp_w == 0 || vp_h == 0 {
            return;
        }
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-tool-overlay-enc"),
        });
        self.encode(queue, &mut enc, doc_w, doc_h, camera, vp_w, vp_h, dpr, target_view);
        queue.submit(Some(enc.finish()));
    }
}

#[cfg(test)]
mod vector_stroke_list_tests;
#[cfg(test)]
mod easy_fill_tests;
#[cfg(test)]
mod wave2c_tools_tests;

#[cfg(test)]
mod preview_fit_tests {
    use super::*;

    #[test]
    fn oversized_previews_fit_the_texture_limit() {
        assert_eq!(preview_downscale_factor(16384, 900, 16384), 1);
        assert_eq!(preview_downscale_factor(20000, 20000, 16384), 2);
        assert_eq!(preview_downscale_factor(20000, 100, 8192), 3);
        for (w, h, max) in [(20000u32, 20000u32, 16384u32), (20000, 7, 8192), (16385, 16385, 16384)] {
            let k = preview_downscale_factor(w, h, max);
            assert!(w.div_ceil(k) <= max && h.div_ceil(k) <= max, "{w}x{h} k={k}");
        }
    }

    #[test]
    fn box_downscale_keeps_colour_under_partial_alpha() {
        // 3×2 image, k = 2: left block mixes opaque red with transparent garbage colour.
        let px = |r: u8, g: u8, b: u8, a: u8| [r, g, b, a];
        let rows = [
            [px(255, 0, 0, 255), px(0, 255, 0, 0), px(10, 20, 30, 200)],
            [px(255, 0, 0, 255), px(0, 0, 255, 0), px(10, 20, 30, 200)],
        ];
        let rgba: Vec<u8> = rows.iter().flatten().flatten().copied().collect();
        let (w, h, out) = downscale_rgba8_box(3, 2, &rgba, 2);
        assert_eq!((w, h), (2, 1));
        // Transparent texels carry no colour: still pure red, at half coverage.
        assert_eq!(&out[0..4], &[255, 0, 0, 128]);
        // Edge block is narrower (1 column) and keeps its own alpha.
        assert_eq!(&out[4..8], &[10, 20, 30, 200]);
    }
}
