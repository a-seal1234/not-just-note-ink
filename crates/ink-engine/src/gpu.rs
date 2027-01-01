//! `wgpu` 30.x DirectX 12 GPU renderer for InkStudio.
//!
//! Renders into a Windows DirectComposition visual (`IDCompositionVisual` via
//! `wgpu::SurfaceTargetUnsafe::CompositionVisual`) using a DXGI flip-model
//! composition swapchain with `SetMaximumFrameLatency(1)` + waitable frame latency object.
//! Also supports headless offscreen rendering for automated GPU tests.

pub(crate) mod early;

use crate::gpu_texture::EngineTextures;
use crate::brush::{
    BrushTextureKind, CommittedTileBatch, GpuBrushDab, GpuBrushEngine, NativeBrushConfig,
    StrokeDabEmitter,
};
use crate::compositor::{
    CompositorDisplayConfig, DocBounds, FlattenOptions, InStackOverlays, LiveGpuStrokeOverlay,
    ScissorRect, StackCacheStats, WgpuCompositor,
};
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNode};
use crate::memory::{
    layer_mono_mipmap_threshold, regenerate_grid_lods_batched_with_mono, GpuPoolStats, GpuTileKey,
    GpuTilePool, ScratchBackend,
};
use crate::collab::{RemotePeerDraftManager, RemoteStrokePoint, RemoteStrokeStartParams};
use crate::natural_paint::{
    BristleRibbonSimulator, CommittedNaturalPaintBatch, GpuBristleCapsule,
    NaturalPaintCommitBegin, RibbonMeshBuilder,
    RibbonVertex,
};
use crate::selection::GpuSelectionOverlay;
use crate::shaders::{CURSOR_SHADER_WGSL, DAB_SHADER_WGSL, VIEWPORT_SHADER_WGSL};
use crate::stroke::{polyline_to_bezier_segments, DabInstance, StrokePoint};
use crate::tiles::{RectI32, SparseLayerGrid, TileCoord};
use crate::tools::{
    GpuLiquifyEngine, GpuToolPreviewOverlay, GpuTransformEngine, LiquifyStepParams,
    TransformCommitResult, TransformMode, TransformSessionSnapshot, TransformUpdatePayload,
};
use crate::types::{
    CameraState, CursorConfig, GpuInitPreferences, GpuPowerPreference, SurfaceTarget, ViewportRect,
};
#[cfg(target_arch = "wasm32")]
use crate::types::WasmCanvas;
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::collections::HashMap;
#[cfg(any(target_os = "windows", target_os = "macos"))]
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(target_arch = "wasm32")]
use web_time::Instant;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

/// Tile-pool budget on WARP. Its "VRAM" is system RAM the CPU rasterizer walks every frame.
pub(crate) const SOFTWARE_ADAPTER_VRAM_CAP_BYTES: u64 = 64 * 1024 * 1024;

/// GPU API name shown in diagnostics (`EngineDiagnostics::backend`, composition labels).
#[cfg(target_os = "windows")]
pub(crate) const GPU_BACKEND_LABEL: &str = "DX12";
#[cfg(target_os = "macos")]
pub(crate) const GPU_BACKEND_LABEL: &str = "Metal";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub(crate) const GPU_BACKEND_LABEL: &str = "Vulkan";

/// Name of the OS software rasterizer the GPU path can fall back to (headless targets only).
#[cfg(target_os = "windows")]
const SOFTWARE_ADAPTER_LABEL: &str = "WARP";
#[cfg(target_os = "macos")]
const SOFTWARE_ADAPTER_LABEL: &str = "software";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const SOFTWARE_ADAPTER_LABEL: &str = "llvmpipe";

/// Layout of the brush cursor overlay.
fn create_cursor_bgl(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("ink-cursor-bgl"),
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
    })
}

fn create_cursor_pipeline(
    device: &wgpu::Device,
    cursor_bgl: &wgpu::BindGroupLayout,
    surface_format: wgpu::TextureFormat,
) -> wgpu::RenderPipeline {
    let cursor_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("ink-cursor-shader"),
        source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(CURSOR_SHADER_WGSL)),
    });
    let cursor_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("ink-cursor-pl"),
        bind_group_layouts: &[Some(cursor_bgl)],
        immediate_size: 0,
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-cursor-pipeline"),
            layout: Some(&cursor_pl),
            vertex: wgpu::VertexState {
                module: &cursor_shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &cursor_shader,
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
        })
}

/// Logs which shader compiler built the renderer. Only DX12 has a choice (DXC / FXC / Auto);
/// Metal and Vulkan always use their single path, so there it just names the API.
fn log_shader_compiler(compiler_label: &str) {
    if cfg!(target_os = "windows") {
        eprintln!("[ink-engine] DX12 shader compiler: {compiler_label}");
    } else {
        eprintln!("[ink-engine] GPU API: {GPU_BACKEND_LABEL}");
    }
}

/// Swapchain frame latency. DX12 keeps 1 (DXGI waitable object, lowest input lag). On Linux
/// Vulkan 2 avoids stalling the FIFO frame-callback chain on Mesa/Mutter/NVIDIA Wayland.
#[cfg(not(target_os = "linux"))]
const SURFACE_MAX_FRAME_LATENCY: u32 = 1;
#[cfg(target_os = "linux")]
const SURFACE_MAX_FRAME_LATENCY: u32 = 2;

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ViewportUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    show_checkerboard: u32,
    matte_color: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct DabUniforms {
    doc_size: [f32; 2],
    _pad: [f32; 2],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct CursorUniforms {
    viewport_size_phys: [f32; 2],
    center_phys: [f32; 2],
    half_extents_phys: [f32; 2],
    angle_rad: f32,
    dpr: f32,
    is_square: u32,
    visible: u32,
    use_shape: u32,
    pro_flags: u32,
    flip: [f32; 2],
    shape_content_scale: [f32; 2],
    tether_anchor_phys: [f32; 2],
    pro_params: [f32; 2],
}

/// Optional pro GPU brush-cursor visual features (backward-compatible defaults).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CursorProOptions {
    /// Show a crisp 1px dual-tone center dot when cursor radius >= `center_dot_min_radius_css`.
    pub show_center_dot: bool,
    /// Show a compact 1px dual-tone center crosshair instead of a single dot.
    pub show_crosshair: bool,
    /// Show a radial direction tick on circular/elliptical cursors (`None` = auto when rotating).
    pub show_direction_tick: Option<bool>,
    /// Minimum radius in CSS px before showing center dot/crosshair (keeps 2px–15px nibs hollow).
    pub center_dot_min_radius_css: f32,
}

impl Default for CursorProOptions {
    fn default() -> Self {
        Self {
            show_center_dot: false,
            show_crosshair: false,
            show_direction_tick: None,
            center_dot_min_radius_css: 8.0,
        }
    }
}

/// Uploaded brush-tip silhouette SDF for the GPU cursor.
struct CursorShapeGpu {
    _texture: wgpu::Texture,
    bind_group: wgpu::BindGroup,
    content_scale: [f32; 2],
}

/// Creates a filterable `R16Float` signed-distance texture for the GPU brush cursor.
fn create_cursor_sdf_texture(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    width: u32,
    height: u32,
    distances: &[f32],
) -> wgpu::Texture {
    let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
        label: Some("ink-cursor-shape-sdf"),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::R16Float,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    let texels: Vec<u16> = distances
        .iter()
        .map(|&d| half::f16::from_f32(d).to_bits())
        .collect();
    queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        bytemuck::cast_slice(&texels),
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(width * 2),
            rows_per_image: Some(height),
        },
        wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    texture
}

fn create_cursor_bind_group(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    uniforms: &wgpu::Buffer,
    shape_texture: &wgpu::Texture,
    sampler: &wgpu::Sampler,
) -> wgpu::BindGroup {
    let view = shape_texture.create_view(&wgpu::TextureViewDescriptor::default());
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("ink-cursor-bg"),
        layout,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: uniforms.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::TextureView(&view),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::Sampler(sampler),
            },
        ],
    })
}

/// Cursor silhouette extent in CSS px for a brush of `diam_css`, matching Wave 1's
/// `compute_tip_stamp_dimensions` (tip aspect + `0.05..=20.0` thickness, longest side = brush size).
pub(crate) fn cursor_extent_css(cfg: &CursorConfig, diam_css: f32) -> (f32, f32) {
    let thick = cfg.thickness_ratio.clamp(0.05, 20.0);
    let aspect = if cfg.use_tip_shape && cfg.tip_aspect.is_finite() {
        cfg.tip_aspect.clamp(0.02, 50.0)
    } else {
        1.0
    };
    let (raw_w, raw_h) = if cfg.thickness_vertical {
        (thick, aspect)
    } else {
        (1.0, aspect * thick)
    };
    let max_raw = raw_w.max(raw_h).max(1e-4);
    (diam_css * raw_w / max_raw, diam_css * raw_h / max_raw)
}

/// Computes the screen-space cursor rotation in radians matching `dynamics.rs` dab orientation
/// under camera rotation, horizontal/vertical flips, and stylus tilt (`atan2(ty, tx)`).
pub(crate) fn compute_cursor_total_angle_rad(
    cursor_cfg: &CursorConfig,
    camera: &CameraState,
    dynamic_angle_deg: f32,
) -> f32 {
    let flip_sign = if camera.flip_x ^ camera.flip_y { -1.0 } else { 1.0 };
    let dynamic = match cursor_cfg.rotation_source {
        crate::types::CursorRotationSource::None => 0.0,
        // `engine.rs` computes tilt azimuth as `tx.atan2(-ty)` (+90° ahead of `dynamics.rs`
        // `compute_tilt_azimuth_rad` = `ty.atan2(tx)`). Subtract 90° so the cursor silhouette
        // matches stamped brush dabs 1:1 across rotated & flipped canvases!
        crate::types::CursorRotationSource::Tilt => dynamic_angle_deg - 90.0,
        crate::types::CursorRotationSource::Direction
        | crate::types::CursorRotationSource::Twist => dynamic_angle_deg,
    };
    let tip_angle = cursor_cfg.tip_angle_deg + cursor_cfg.orientation_offset_deg + dynamic;
    (camera.rotation + flip_sign * tip_angle).to_radians()
}

pub enum RenderOutcome {
    Presented,
    Skipped,
    NeedsReconfigure,
    DeviceLost,
}

/// Swapchain frame target acquired BEFORE the final post-VSync input drain so samples arriving
/// during the DXGI frame-latency wait are rendered into the very next display scanout.
pub enum AcquiredFrame {
    Surface(wgpu::SurfaceTexture),
    Headless,
}

enum OutputTarget {
    Surface {
        surface: wgpu::Surface<'static>,
        config: wgpu::SurfaceConfiguration,
        configured: bool,
        pending_reconfigure: bool,
        needs_commit_after_present: bool,
        /// The last composition commit asked to be retried (see `CompositionCommitStatus::Retry`).
        commit_retry_pending: bool,
        visual_ptr: usize,
        on_configured: Arc<dyn Fn() -> crate::types::CompositionCommitStatus + Send + Sync>,
        on_recover_visual: Option<Arc<dyn Fn() -> Option<usize> + Send + Sync>>,
        /// Wayland canvas surface this swapchain lives on (`SurfaceTarget::RawWindow`).
        #[cfg(target_os = "linux")]
        wayland: Option<WaylandSurfaceBinding>,
        /// Android canvas window this swapchain lives on (`SurfaceTarget::AndroidNdk`).
        #[cfg(target_os = "android")]
        android: Option<AndroidSurfaceBinding>,
    },
    Headless {
        texture: wgpu::Texture,
        view: wgpu::TextureView,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
    },
    /// Offscreen frame handed to the host after every present (`SurfaceTarget::ExternalFrame`).
    #[cfg(target_os = "linux")]
    External(ExternalOutput),
}

/// The `SurfaceTarget::RawWindow` data a Wayland swapchain keeps for resizes and recovery.
#[cfg(target_os = "linux")]
struct WaylandSurfaceBinding {
    handles: crate::types::LinuxRawSurfaceHandles,
    on_resize: Arc<dyn Fn(u32, u32) + Send + Sync>,
}

/// The `SurfaceTarget::AndroidNdk` data an Android swapchain keeps for resizes and recovery.
#[cfg(target_os = "android")]
struct AndroidSurfaceBinding {
    native_window: usize,
    on_resize: Arc<dyn Fn(u32, u32) + Send + Sync>,
}

/// Offscreen `Bgra8Unorm` target plus the persistent readback buffer of an external-frame output.
#[cfg(target_os = "linux")]
struct ExternalOutput {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    width: u32,
    height: u32,
    sink: Arc<dyn crate::types::ExternalFrameSink>,
    /// `MAP_READ` staging buffer reused across frames; rebuilt only when the size changes.
    staging: Option<ExternalStaging>,
    /// Number of staging buffers created so far (tests check it is reused across frames).
    staging_allocations: u64,
}

#[cfg(target_os = "linux")]
struct ExternalStaging {
    buffer: wgpu::Buffer,
    width: u32,
    height: u32,
    bytes_per_row: u32,
}

#[cfg(target_os = "linux")]
const EXTERNAL_FRAME_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Bgra8Unorm;

/// Row pitch of a `width`-pixel BGRA8 copy, aligned as `copy_texture_to_buffer` requires.
#[cfg(target_os = "linux")]
fn external_bytes_per_row(width: u32) -> u32 {
    (width * 4).div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT) * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT
}

#[cfg(target_os = "linux")]
fn create_external_texture(device: &wgpu::Device, width: u32, height: u32) -> (wgpu::Texture, wgpu::TextureView) {
    let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
        label: Some("ink-engine-external-frame"),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: EXTERNAL_FRAME_FORMAT,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    (texture, view)
}

/// Swapchain usage on Linux: `COPY_SRC` too when the surface supports it, so a requested
/// viewport capture copies the presented image instead of rendering the frame offscreen.
#[cfg(target_os = "linux")]
pub(crate) fn linux_swapchain_usage(supported: wgpu::TextureUsages) -> wgpu::TextureUsages {
    let mut usage = wgpu::TextureUsages::RENDER_ATTACHMENT;
    if supported.contains(wgpu::TextureUsages::COPY_SRC) {
        usage |= wgpu::TextureUsages::COPY_SRC;
    }
    usage
}

/// Readback of one viewport frame, encoded into the frame's command buffer.
#[cfg(target_os = "linux")]
struct ViewportCaptureCopy {
    buffer: wgpu::Buffer,
    width: u32,
    height: u32,
    bytes_per_row: u32,
    format: wgpu::TextureFormat,
    reply: crate::types::ViewportFrameReply,
}

/// Padded readback rows of a `format` texture as tightly packed opaque BGRA bytes.
#[cfg(target_os = "linux")]
pub(crate) fn readback_rows_to_bgra(
    bytes: &[u8],
    width: u32,
    height: u32,
    bytes_per_row: u32,
    format: wgpu::TextureFormat,
) -> Result<Vec<u8>, String> {
    use wgpu::TextureFormat as F;
    let swap_rb = match format {
        F::Bgra8Unorm | F::Bgra8UnormSrgb => false,
        F::Rgba8Unorm | F::Rgba8UnormSrgb => true,
        other => return Err(format!("Canvas capture does not support the {other:?} swapchain format")),
    };
    let (w, h, stride) = (width as usize, height as usize, bytes_per_row as usize);
    if w == 0 || h == 0 || stride < w * 4 || bytes.len() < stride * (h - 1) + w * 4 {
        return Err("Canvas capture readback has the wrong size".to_string());
    }
    let mut out = Vec::with_capacity(w * h * 4);
    for row in 0..h {
        for px in bytes[row * stride..row * stride + w * 4].chunks_exact(4) {
            if swap_rb {
                out.extend_from_slice(&[px[2], px[1], px[0], 255]);
            } else {
                out.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
    }
    Ok(out)
}

/// Lazily-allocated Phase 1 PoC single-texture canvas fallback (zero VRAM when a real `Document` exists).
struct LegacyDocSurface {
    _texture: wgpu::Texture,
    view: wgpu::TextureView,
    viewport_bind_group: wgpu::BindGroup,
    width: u32,
    height: u32,
}

/// Lazily-initialized Phase 1 PoC fallback pipelines & buffers (NEVER compiled in production
/// where a real `Document` is rendered via `WgpuCompositor`!).
struct LegacyPocState {
    doc: Option<LegacyDocSurface>,
    viewport_uniform_buf: wgpu::Buffer,
    viewport_bgl: wgpu::BindGroupLayout,
    viewport_pipeline: wgpu::RenderPipeline,
    doc_sampler_linear: wgpu::Sampler,
    doc_sampler_nearest: wgpu::Sampler,
    dab_uniform_buf: wgpu::Buffer,
    dab_bind_group: wgpu::BindGroup,
    dab_paint_pipeline: wgpu::RenderPipeline,
    dab_erase_pipeline: wgpu::RenderPipeline,
    dab_instance_buf: wgpu::Buffer,
    dab_instance_capacity: usize,
}

#[cfg(test)]
struct SharedTestDx12Env {
    instance: wgpu::Instance,
    adapter: wgpu::Adapter,
    device: wgpu::Device,
    queue: wgpu::Queue,
    adapter_name: String,
    device_error_flag: Arc<AtomicBool>,
    validation_error_count: Arc<AtomicU64>,
    compositor_pipelines: Arc<crate::compositor::renderer::CompositorPipelines>,
    cursor_bgl: wgpu::BindGroupLayout,
    cursor_pipeline: wgpu::RenderPipeline,
    cursor_sampler: wgpu::Sampler,
    mipmap_bgl: wgpu::BindGroupLayout,
    mipmap_pipeline: Arc<std::sync::OnceLock<wgpu::ComputePipeline>>,
    brush_pipelines: crate::brush::sparse_stroke::SharedBrushPipelines,
}

/// Owns the live `GpuTilePool` while allowing VRAM budget shrink to strictly drop the old D3D12
/// textures BEFORE allocating the smaller replacement (preventing 2× VRAM double-peaks).
struct TilePoolSlot(Option<GpuTilePool>);

impl std::ops::Deref for TilePoolSlot {
    type Target = GpuTilePool;

    #[inline]
    fn deref(&self) -> &Self::Target {
        self.0
            .as_ref()
            .expect("GpuTilePool must be present during active renderer lifecycle")
    }
}

impl std::ops::DerefMut for TilePoolSlot {
    #[inline]
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.0
            .as_mut()
            .expect("GpuTilePool must be present during active renderer lifecycle")
    }
}

pub struct GpuRenderer {
    instance: wgpu::Instance,
    adapter: wgpu::Adapter,
    device: wgpu::Device,
    device_error_flag: Arc<AtomicBool>,
    /// First fatal (non-validation) wgpu error / device-lost message reported for this device.
    last_fatal_error: Arc<Mutex<Option<String>>>,
    /// Active in-flight vector stroke preview (transient, rendered via `vello_gpu`).
    in_flight_vector_stroke: Option<crate::vector::InFlightVectorStroke>,
    /// Profiling: CPU nanoseconds spent encoding the last document frame's compositor passes.
    pub last_composite_encode_ns: u64,
    /// Linux: reply for a requested viewport frame readback (`request_viewport_capture`).
    #[cfg(target_os = "linux")]
    pending_viewport_capture: Option<crate::types::ViewportFrameReply>,
    /// Linux: a capture rendered offscreen left the swapchain frame unpresented, so the engine
    /// draws one more frame.
    #[cfg(target_os = "linux")]
    viewport_capture_redraw: bool,
    validation_error_count: Arc<AtomicU64>,
    validation_error_baseline: u64,
    /// D: compute shader dispatches (for WASM debugging)
    pub compute_dispatches: std::sync::atomic::AtomicU64,
    queue: wgpu::Queue,
    output: OutputTarget,
    surface_format: wgpu::TextureFormat,

    adapter_name: String,
    is_intel_uma_adapter: bool,
    /// WARP / Microsoft Basic Render Driver: a CPU emulating a GPU. Every budget and background
    /// job on this adapter competes with the rasterizer for the same CPU cores and system RAM.
    is_software_adapter: bool,
    uma_freed_bytes_since_flush: u64,
    present_mode_label: String,
    composition_mode_label: String,
    gpu_preferences: GpuInitPreferences,

    // Document canvas surface & Phase 1 PoC pipelines (lazily allocated ONLY if legacy path runs)
    doc_width: u32,
    doc_height: u32,
    legacy_poc: Option<LegacyPocState>,

    // GPU brush cursor ring pipeline
    cursor_uniform_buf: wgpu::Buffer,
    cursor_bind_group: wgpu::BindGroup,
    cursor_pipeline: wgpu::RenderPipeline,
    cursor_bgl: wgpu::BindGroupLayout,
    cursor_sampler: wgpu::Sampler,
    cursor_shape: Option<CursorShapeGpu>,
    /// Live cursor rotation (canvas-space degrees) driven by stroke direction / tilt / twist.
    cursor_dynamic_angle_deg: f32,
    /// Pro cursor display options (center dot, crosshair, direction tick).
    cursor_pro_options: CursorProOptions,
    /// Optional Pull-String / Lazy-Mouse tether anchor in viewport-local physical pixels.
    cursor_tether_anchor_phys: Option<(f32, f32)>,

    // Phase 2: L1 GPU VRAM Rgba16Float tile atlas pool + compute mipmap pyramid
    tile_pool: TilePoolSlot,
    vram_budget_bytes: u64,

    // Phase 3: Feature-complete native WGSL Rgba16Float Layer Compositor
    compositor: WgpuCompositor,

    // Phase 4: Native Sparse GPU Instanced Brush Engine (tip/paper cache, dual brush, wet edge, <1ms tile commit)
    brush_engine: GpuBrushEngine,

    // Phase 6: Native Sparse R8Unorm Selection Mask Atlas & Animated GPU Marching Ants Overlay
    selection_overlay: GpuSelectionOverlay,
    ants_start_instant: Instant,
    // Phase 6: Native GPU Liquify, 5-Mode Transform/Warp, Live Tool/Filter Preview & Collab GPU Drafts
    liquify_engine: GpuLiquifyEngine,
    transform_engine: GpuTransformEngine,
    tool_preview: GpuToolPreviewOverlay,
    remote_drafts: RemotePeerDraftManager,

    // Background shader prewarm lifecycle (joined strictly BEFORE device/queue drop)
    prewarm_stop: Arc<AtomicBool>,
    prewarm_thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for GpuRenderer {
    fn drop(&mut self) {
        self.prewarm_stop.store(true, Ordering::Release);
        if let Some(handle) = self.prewarm_thread.take() {
            let _ = handle.join();
        }
    }
}

fn record_fatal_error_once(slot: &Mutex<Option<String>>, msg: &str) {
    if let Ok(mut g) = slot.lock() {
        if g.is_none() {
            *g = Some(msg.to_string());
        }
    }
}

fn describe_dxgi_hresult(hr: i32) -> &'static str {
    match hr as u32 {
        0x887A_0001 => "DXGI_ERROR_INVALID_CALL",
        0x887A_0005 => "DXGI_ERROR_DEVICE_REMOVED",
        0x887A_0006 => "DXGI_ERROR_DEVICE_HUNG",
        0x887A_0007 => "DXGI_ERROR_DEVICE_RESET",
        0x887A_0020 => "DXGI_ERROR_DRIVER_INTERNAL_ERROR",
        0x8007_000E => "E_OUTOFMEMORY",
        _ => "unknown HRESULT",
    }
}

/// Global mutex to serialize wgpu instance creation — prevents Vulkan loader race
/// when multiple threads call `vkEnumerateInstanceExtensionProperties` simultaneously.
static INSTANCE_CREATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl GpuRenderer {
    pub fn new(target: SurfaceTarget, doc_width: u32, doc_height: u32) -> Result<Self, String> {
        Self::new_with_vram(target, doc_width, doc_height, 256 * 1024 * 1024)
    }

    pub fn new_with_vram(
        target: SurfaceTarget,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
    ) -> Result<Self, String> {
        Self::new_with_options(
            target,
            doc_width,
            doc_height,
            vram_budget_bytes,
            GpuInitPreferences::default(),
        )
    }

    /// Initializes the DX12 GPU renderer with multi-compiler (FXC primary, Auto fallback),
    /// multi-adapter (Discrete -> Integrated -> WARP, honoring `preferences`), and low-VRAM
    /// automatic fallback so broken/unsigned `dxcompiler.dll`, sleeping discrete GPUs, or tight
    /// iGPU VRAM never leave InkStudio with a blank canvas.
    // TASK-207 wasm stack: ~38 KB return value; never inline into recovery/spawn frames.
    #[inline(never)]
    pub fn new_with_options(
        target: SurfaceTarget,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
        preferences: GpuInitPreferences,
    ) -> Result<Self, String> {
        #[cfg(test)]
        if let SurfaceTarget::Headless { width, height } = target {
            if preferences == GpuInitPreferences::default() {
                if let Some(res) = Self::try_build_from_shared_test_env(
                    width.max(1),
                    height.max(1),
                    doc_width,
                    doc_height,
                    vram_budget_bytes,
                ) {
                    return res;
                }
            }
        }
        Self::new_with_options_uncached(
            target,
            doc_width,
            doc_height,
            vram_budget_bytes,
            preferences,
        )
    }

    /// WASM async bootstrap: creates a WebGPU device + surface on the host `<canvas>`.
    ///
    /// Replaces the synchronous `new_with_options` (which uses `pollster::block_on`) with
    /// proper `async` adapter/device requests via `wasm-bindgen-futures`. The caller must
    /// `.await` this before the first `EngineCore::step()`.
    #[cfg(target_arch = "wasm32")]
    // TASK-207 wasm stack: big async body; never inline into the spawn_wasm future frame.
    #[inline(never)]
    pub async fn new_wasm(
        canvas: WasmCanvas,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
        preferences: GpuInitPreferences,
    ) -> Result<Self, String> {
        use wgpu::{Backends, InstanceDescriptor, RequestAdapterOptions, PowerPreference};
        // 1. Create instance with BROWSER_WEBGPU backend only.
        let mut instance_desc = InstanceDescriptor::new_without_display_handle();
        instance_desc.backends = Backends::BROWSER_WEBGPU;
        let instance = wgpu::Instance::new(instance_desc);
        // 2. Create surface from the WasmCanvas wrapper (no transmute needed).
        let surface = instance.create_surface(wgpu::SurfaceTarget::Canvas(canvas.0.clone()))
            .map_err(|e| format!("WASM create_surface failed: {e}"))?;
        // 3. Request adapter (async — no pollster).
        let adapter = instance
            .request_adapter(&RequestAdapterOptions {
                power_preference: PowerPreference::HighPerformance,
                compatible_surface: Some(&surface),
                ..Default::default()
            })
            .await
            .map_err(|e| format!("WASM: no WebGPU adapter found: {e}"))?;
        // 4. Request device (async — no pollster).
        let (device, queue) = adapter
            .request_device(&wgpu::DeviceDescriptor {
                label: Some("ink-engine-wasm-device"),
                ..Default::default()
            })
            .await
            .map_err(|e| format!("WASM request_device failed: {e}"))?;
        // 5. Build the full renderer on the prepared adapter/device.
        let target = SurfaceTarget::Canvas {
            canvas,
            on_resize: Arc::new(|_, _| {}),
        };
        Self::try_build_on_adapter_with_device(
            instance,
            adapter,
            target,
            doc_width,
            doc_height,
            vram_budget_bytes,
            preferences,
            false,
            Some((device, queue)),
            None,
        )
    }

    #[cfg(test)]
    fn shared_test_env() -> Option<&'static Result<SharedTestDx12Env, String>> {
        if std::env::var_os("INK_TEST_UNCACHED_GPU").is_some() {
            return None;
        }
        static SHARED_ENV: std::sync::OnceLock<Result<SharedTestDx12Env, String>> =
            std::sync::OnceLock::new();
        Some(SHARED_ENV.get_or_init(|| {
            let seed = Self::new_with_options_uncached(
                SurfaceTarget::Headless {
                    width: 16,
                    height: 16,
                },
                256,
                256,
                16 * 1024 * 1024,
                GpuInitPreferences::default(),
            )?;
            let (mipmap_bgl, mipmap_pipeline) = seed.tile_pool.mipmap_prewarm_handles();
            let brush_pipelines = seed.brush_engine.export_shared_pipelines();
            let compositor_pipelines = seed.compositor.pipelines_arc();
            Ok(SharedTestDx12Env {
                instance: seed.instance.clone(),
                adapter: seed.adapter.clone(),
                device: seed.device.clone(),
                queue: seed.queue.clone(),
                adapter_name: seed.adapter_name.clone(),
                device_error_flag: Arc::clone(&seed.device_error_flag),
                validation_error_count: Arc::clone(&seed.validation_error_count),
                compositor_pipelines,
                cursor_bgl: seed.cursor_bgl.clone(),
                cursor_pipeline: seed.cursor_pipeline.clone(),
                cursor_sampler: seed.cursor_sampler.clone(),
                mipmap_bgl,
                mipmap_pipeline,
                brush_pipelines,
            })
        }))
    }

    #[cfg(test)]
    pub(crate) fn shared_test_device_and_queue() -> Option<(wgpu::Device, wgpu::Queue)> {
        let env = Self::shared_test_env()?.as_ref().ok()?;
        if env.device_error_flag.load(Ordering::Acquire) {
            return None;
        }
        let _ = crate::gpu_sync::wait_idle(&env.device);
        Some((env.device.clone(), env.queue.clone()))
    }

    #[cfg(test)]
    fn try_build_from_shared_test_env(
        width: u32,
        height: u32,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
    ) -> Option<Result<Self, String>> {
        let env_res = Self::shared_test_env()?;
        let env = match env_res {
            Ok(e) => e,
            Err(err) => return Some(Err(err.clone())),
        };
        if env.device_error_flag.load(Ordering::Acquire) {
            return None;
        }
        // Reclaim any GPU textures/buffers dropped by prior tests before allocating new pools.
        let _ = crate::gpu_sync::wait_idle(&env.device);
        let device = env.device.clone();
        let queue = env.queue.clone();
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-engine-headless-target"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let output = OutputTarget::Headless {
            texture,
            view,
            width,
            height,
            format,
        };
        // Document size, not a texture size: the canvas lives in sparse tiles.
        let doc_w = doc_width.clamp(1, crate::MAX_CANVAS_DIM);
        let doc_h = doc_height.clamp(1, crate::MAX_CANVAS_DIM);

        let cursor_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-cursor-uniforms"),
            size: std::mem::size_of::<CursorUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let cursor_placeholder = create_cursor_sdf_texture(&device, &queue, 1, 1, &[64.0]);
        let cursor_bind_group = create_cursor_bind_group(
            &device,
            &env.cursor_bgl,
            &cursor_uniform_buf,
            &cursor_placeholder,
            &env.cursor_sampler,
        );

        let compositor = WgpuCompositor::new_with_pipelines(
            &device,
            &queue,
            Arc::clone(&env.compositor_pipelines),
            width,
            height,
        );
        let mut brush_engine = GpuBrushEngine::new(&device, &queue)
            .with_shared_pipelines(&device, &env.brush_pipelines);
        brush_engine.set_viewport_format(compositor.target_format());

        let compositor_vram = compositor.total_compositor_vram_bytes();
        let tile_pool_budget = vram_budget_bytes
            .saturating_sub(compositor_vram)
            .max((vram_budget_bytes / 2).max(16 * 512 * 1024));
        let tile_pool = GpuTilePool::new(&device, tile_pool_budget).with_shared_mipmap(
            &device,
            env.mipmap_bgl.clone(),
            Arc::clone(&env.mipmap_pipeline),
        );

        let selection_overlay = GpuSelectionOverlay::new(&device, format);
        let liquify_engine = GpuLiquifyEngine::new(&device);
        let transform_engine =
            GpuTransformEngine::new(&device, compositor.target_format());
        let tool_preview = GpuToolPreviewOverlay::new(&device, compositor.target_format());
        let remote_drafts =
            RemotePeerDraftManager::new(&device, compositor.target_format());

        // The Intel UMA driver-cache flush works around Intel's D3D12 driver; never on Mesa.
        let is_intel_uma_adapter = cfg!(target_os = "windows") && {
            let info = env.adapter.get_info();
            info.device_type == wgpu::DeviceType::IntegratedGpu
                && info.name.to_ascii_lowercase().contains("intel")
        };
        let validation_error_baseline = env.validation_error_count.load(Ordering::Relaxed);
        Some(Ok(Self {
            instance: env.instance.clone(),
            adapter: env.adapter.clone(),
            device,
            device_error_flag: Arc::clone(&env.device_error_flag),
            last_fatal_error: Arc::new(Mutex::new(None)),
            in_flight_vector_stroke: None,
            last_composite_encode_ns: 0,
            #[cfg(target_os = "linux")]
            pending_viewport_capture: None,
            #[cfg(target_os = "linux")]
            viewport_capture_redraw: false,
            validation_error_count: Arc::clone(&env.validation_error_count),
            validation_error_baseline,
            queue,
            output,
            surface_format: format,
            adapter_name: env.adapter_name.clone(),
            is_intel_uma_adapter,
            is_software_adapter: env.adapter.get_info().device_type == wgpu::DeviceType::Cpu,
            uma_freed_bytes_since_flush: 0,
            present_mode_label: "Headless".to_string(),
            compute_dispatches: std::sync::atomic::AtomicU64::new(0),
            composition_mode_label: format!("Headless {GPU_BACKEND_LABEL}"),
            gpu_preferences: GpuInitPreferences::default(),
            doc_width: doc_w,
            doc_height: doc_h,
            legacy_poc: None,
            cursor_uniform_buf,
            cursor_bind_group,
            cursor_pipeline: env.cursor_pipeline.clone(),
            cursor_bgl: env.cursor_bgl.clone(),
            cursor_sampler: env.cursor_sampler.clone(),
            cursor_shape: None,
            cursor_dynamic_angle_deg: 0.0,
            cursor_pro_options: CursorProOptions::default(),
            cursor_tether_anchor_phys: None,
            tile_pool: TilePoolSlot(Some(tile_pool)),
            vram_budget_bytes,
            compositor,
            brush_engine,
            selection_overlay,
            ants_start_instant: Instant::now(),
            liquify_engine,
            transform_engine,
            tool_preview,
            remote_drafts,
            prewarm_stop: Arc::new(AtomicBool::new(false)),
            prewarm_thread: None,
        }))
    }

    pub(crate) fn new_with_options_uncached(
        target: SurfaceTarget,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
        preferences: GpuInitPreferences,
    ) -> Result<Self, String> {
        if let SurfaceTarget::CompositionVisual { visual_ptr: 0, .. } = &target {
            return Err("Null DirectComposition visual pointer".to_string());
        }

        let compiler_order = Self::shader_compiler_passes();

        let mut attempt_errors: Vec<String> = Vec::new();

        let profile_init = std::env::var_os("INK_ENGINE_PROFILE_INIT").is_some();
        // Hardware adapters get every compiler first; WARP is only a last resort. Under DXC, wgpu
        // drops hardware adapters whose driver lacks Shader Model 6 but still exposes WARP (which
        // has SM 6), so a mixed pass would hand a real GPU's user a software renderer before FXC
        // ever got to try that GPU.
        // A window target without a usable hardware adapter gets the CPU compatibility renderer
        // (`crate::cpu`) instead of WARP: WARP is far slower and kept losing the device on the
        // PCs that ended up there (issue #8). WARP stays available as an explicit debug choice
        // (`INK_ENGINE_BACKEND=warp`) and as the last resort for headless tests / exports.
        let allow_warp_fallback = !target.is_visual();
        // Metal has no software adapter, so on macOS a forced software mode
        // (`INK_ENGINE_BACKEND=warp`) uses the real GPU instead of failing to start.
        let software_passes: &[bool] = if cfg!(target_os = "macos") {
            if preferences.force_software_adapter {
                eprintln!("[ink-engine] Metal has no software adapter; using the GPU");
            }
            &[false]
        } else if preferences.force_software_adapter {
            &[true]
        } else if allow_warp_fallback {
            &[false, true]
        } else {
            &[false]
        };
        // The device the host started before its windows existed, when it fits.
        if target.is_visual() {
            if let Some(early) = early::take(preferences) {
                let label = early.compiler_label;
                match Self::build_from_early(
                    early,
                    target.clone(),
                    doc_width,
                    doc_height,
                    vram_budget_bytes,
                    preferences,
                ) {
                    Ok(renderer) => {
                        log_shader_compiler(label);
                        return Ok(renderer);
                    }
                    Err(err) => {
                        eprintln!("[ink-engine] Early graphics start failed ({label}): {err}");
                        attempt_errors.push(format!("{label} early start: {err}"));
                    }
                }
            }
        }
        for &software_pass in software_passes {
            if software_pass && !preferences.force_software_adapter {
                eprintln!(
                    "[ink-engine] No hardware {GPU_BACKEND_LABEL} adapter initialized ({}); falling back to {SOFTWARE_ADAPTER_LABEL}",
                    attempt_errors.join(" | ")
                );
            }
            let adapter_matches_pass =
                |a: &wgpu::Adapter| (a.get_info().device_type == wgpu::DeviceType::Cpu) == software_pass;
            for (compiler_label, compiler) in compiler_order.iter().cloned() {
                let t_inst = Instant::now();
                let instance = Self::create_platform_instance(compiler);
                if profile_init {
                    eprintln!("[gpu-init] create_instance({compiler_label}): {:.1} ms", t_inst.elapsed().as_secs_f64() * 1000.0);
                }
                let probe_surface = match &target {
                    SurfaceTarget::CompositionVisual { visual_ptr, .. } => unsafe {
                        match Self::create_visual_surface(&instance, *visual_ptr) {
                            Ok(s) => Some(s),
                            Err(e) => {
                                attempt_errors.push(format!(
                                    "{compiler_label}: create_surface_unsafe failed: {e}"
                                ));
                                continue;
                            }
                        }
                    },
                    SurfaceTarget::Headless { .. } => None,
                    #[cfg(target_os = "linux")]
                    SurfaceTarget::RawWindow { handles, .. } => unsafe {
                        match Self::create_wayland_surface(&instance, *handles) {
                            Ok(s) => Some(s),
                            Err(e) => {
                                attempt_errors.push(format!(
                                    "{compiler_label}: Wayland create_surface_unsafe failed: {e}"
                                ));
                                continue;
                            }
                        }
                    },
                    #[cfg(target_os = "android")]
                    SurfaceTarget::AndroidNdk { native_window, .. } => unsafe {
                        match Self::create_android_surface(&instance, *native_window) {
                            Ok(s) => Some(s),
                            Err(e) => {
                                attempt_errors.push(format!(
                                    "{compiler_label}: Android create_surface_unsafe failed: {e}"
                                ));
                                continue;
                            }
                        }
                    },
                    #[cfg(target_os = "linux")]
                    SurfaceTarget::ExternalFrame { .. } => None,
                    #[cfg(target_arch = "wasm32")]
                    SurfaceTarget::Canvas { .. } => None,
                    #[cfg(target_os = "macos")]
                    SurfaceTarget::CoreAnimationLayer { layer_ptr } => unsafe {
                        match Self::create_metal_layer_surface(&instance, *layer_ptr) {
                            Ok(s) => Some(s),
                            Err(e) => {
                                attempt_errors.push(format!(
                                    "{compiler_label}: CAMetalLayer create_surface_unsafe failed: {e}"
                                ));
                                continue;
                            }
                        }
                    },
                };

                // Fast path: probe the single OS/user-preferred DX12 adapter first via `request_adapter`
                // (avoids waking sleeping secondary GPUs or probing all DXGI adapters on cold launch).
                // Fall back to full `enumerate_adapters` multi-adapter iteration only if this fails!
                let t_enum = Instant::now();
                let req_power = Self::wgpu_power_preference(preferences);
                let fast_adapter = pollster::block_on(instance.request_adapter(
                    &wgpu::RequestAdapterOptions {
                        power_preference: req_power,
                        force_fallback_adapter: software_pass,
                        compatible_surface: probe_surface.as_ref(),
                        apply_limit_buckets: false,
                    },
                ))
                .ok()
                .filter(|a| adapter_matches_pass(a));
                if profile_init {
                    eprintln!(
                        "[gpu-init] request_adapter(hit={}): {:.1} ms",
                        fast_adapter.is_some(),
                        t_enum.elapsed().as_secs_f64() * 1000.0
                    );
                }
                if let Some(adapter) = fast_adapter {
                    drop(probe_surface);
                    let info = adapter.get_info();
                    let is_cpu = info.device_type == wgpu::DeviceType::Cpu;
                    let primary_vram = if is_cpu {
                        vram_budget_bytes.min(SOFTWARE_ADAPTER_VRAM_CAP_BYTES)
                    } else {
                        vram_budget_bytes
                    };
                    match Self::try_build_on_adapter(
                        instance.clone(),
                        adapter.clone(),
                        target.clone(),
                        doc_width,
                        doc_height,
                        primary_vram,
                        preferences,
                        false,
                        None,
                    ) {
                        Ok(renderer) => {
                            log_shader_compiler(compiler_label);
                            return Ok(renderer);
                        }
                        Err(err) => {
                            eprintln!(
                                "[ink-engine] DX12 fast-path init failed on '{}' ({:?}, {}): {err}",
                                info.name, info.device_type, compiler_label
                            );
                            attempt_errors.push(format!(
                                "{compiler_label}/fast/'{}' ({:?}): {err}",
                                info.name, info.device_type
                            ));
                        }
                    }
                    // Re-create probe_surface for multi-adapter fallback enumeration
                    let probe_surface_fb = match &target {
                        SurfaceTarget::CompositionVisual { visual_ptr, .. } => unsafe {
                            Self::create_visual_surface(&instance, *visual_ptr).ok()
                        },
                        SurfaceTarget::Headless { .. } => None,
                        #[cfg(target_os = "linux")]
                        SurfaceTarget::RawWindow { handles, .. } => unsafe {
                            Self::create_wayland_surface(&instance, *handles).ok()
                        },
                        #[cfg(target_os = "android")]
                        SurfaceTarget::AndroidNdk { native_window, .. } => unsafe {
                            Self::create_android_surface(&instance, *native_window).ok()
                        },
                        #[cfg(target_os = "linux")]
                        SurfaceTarget::ExternalFrame { .. } => None,
                        #[cfg(target_arch = "wasm32")]
                        SurfaceTarget::Canvas { .. } => None,
                        #[cfg(target_os = "macos")]
                        SurfaceTarget::CoreAnimationLayer { layer_ptr } => unsafe {
                            Self::create_metal_layer_surface(&instance, *layer_ptr).ok()
                        },
                    };
                    let mut adapters =
                        pollster::block_on(instance.enumerate_adapters(Self::active_backends()));
                    adapters.retain(|a| adapter_matches_pass(a));
                    if let Some(ref surface) = probe_surface_fb {
                        adapters.retain(|a| a.is_surface_supported(surface));
                    }
                    drop(probe_surface_fb);
                    adapters.sort_by_key(|a| {
                        Self::adapter_priority_rank(a.get_info().device_type, preferences)
                    });
                    for fb_adapter in adapters {
                        let fb_info = fb_adapter.get_info();
                        let fb_is_cpu = fb_info.device_type == wgpu::DeviceType::Cpu;
                        let fb_vram = if fb_is_cpu {
                            vram_budget_bytes.min(SOFTWARE_ADAPTER_VRAM_CAP_BYTES)
                        } else {
                            vram_budget_bytes
                        };
                        if let Ok(renderer) = Self::try_build_on_adapter(
                            instance.clone(),
                            fb_adapter.clone(),
                            target.clone(),
                            doc_width,
                            doc_height,
                            fb_vram,
                            preferences,
                            false,
                            None,
                        ) {
                            return Ok(renderer);
                        }
                        if let Ok(renderer) = Self::try_build_on_adapter(
                            instance.clone(),
                            fb_adapter,
                            target.clone(),
                            doc_width,
                            doc_height,
                            fb_vram.min(64 * 1024 * 1024),
                            preferences,
                            true,
                            None,
                        ) {
                            return Ok(renderer);
                        }
                    }
                    continue;
                }

                let mut adapters = pollster::block_on(instance.enumerate_adapters(Self::active_backends()));
                if profile_init {
                    eprintln!("[gpu-init] enumerate_adapters({}): {:.1} ms", adapters.len(), t_enum.elapsed().as_secs_f64() * 1000.0);
                }
                adapters.retain(|a| adapter_matches_pass(a));
                if let Some(ref surface) = probe_surface {
                    adapters.retain(|a| a.is_surface_supported(surface));
                }
                if adapters.is_empty() && software_pass {
                    // Explicitly probe fallback/WARP adapter in case enumeration filtered it out.
                    if let Ok(fallback) = pollster::block_on(instance.request_adapter(
                        &wgpu::RequestAdapterOptions {
                            power_preference: wgpu::PowerPreference::LowPower,
                            force_fallback_adapter: true,
                            compatible_surface: probe_surface.as_ref(),
                            apply_limit_buckets: false,
                        },
                    )) {
                        adapters.push(fallback);
                    }
                }
                drop(probe_surface);

                if adapters.is_empty() {
                    attempt_errors.push(format!(
                        "{compiler_label}: no compatible {GPU_BACKEND_LABEL} {} adapters found",
                        if software_pass { SOFTWARE_ADAPTER_LABEL } else { "hardware" }
                    ));
                    continue;
                }

                adapters.sort_by_key(|a| Self::adapter_priority_rank(a.get_info().device_type, preferences));

                for adapter in adapters {
                    let info = adapter.get_info();
                    let is_cpu = info.device_type == wgpu::DeviceType::Cpu;
                    let primary_vram = if is_cpu {
                        vram_budget_bytes.min(SOFTWARE_ADAPTER_VRAM_CAP_BYTES)
                    } else {
                        vram_budget_bytes
                    };
                    let conservative_vram = primary_vram.min(64 * 1024 * 1024);

                    // Attempt 1: Full adapter resolution + array-layer limits with `MemoryUsage` hints.
                    match Self::try_build_on_adapter(
                        instance.clone(),
                        adapter.clone(),
                        target.clone(),
                        doc_width,
                        doc_height,
                        primary_vram,
                        preferences,
                        false,
                        None,
                    ) {
                        Ok(renderer) => {
                            log_shader_compiler(compiler_label);
                            return Ok(renderer);
                        }
                        Err(err) => {
                            eprintln!(
                                "[ink-engine] DX12 init failed on '{}' ({:?}, {}): {err}",
                                info.name, info.device_type, compiler_label
                            );
                            attempt_errors.push(format!(
                                "{compiler_label}/'{}' ({:?}): {err}",
                                info.name, info.device_type
                            ));
                        }
                    }

                    // Attempt 2: Conservative `Limits::default()` + 64 MB tile pool on the same adapter
                    // (recovers from low-VRAM / ResourceHeapTier 1 OOM without dropping to software).
                    match Self::try_build_on_adapter(
                        instance.clone(),
                        adapter,
                        target.clone(),
                        doc_width,
                        doc_height,
                        conservative_vram,
                        preferences,
                        true,
                        None,
                    ) {
                        Ok(renderer) => {
                            log_shader_compiler(compiler_label);
                            return Ok(renderer);
                        }
                        Err(err) => {
                            eprintln!(
                                "[ink-engine] DX12 conservative retry failed on '{}' ({:?}, {}): {err}",
                                info.name, info.device_type, compiler_label
                            );
                            attempt_errors.push(format!(
                                "{compiler_label}/'{}' conservative ({:?}): {err}",
                                info.name, info.device_type
                            ));
                        }
                    }
                }
            }
        }

        Err(format!(
            "Failed to initialize {GPU_BACKEND_LABEL} renderer after {} attempt(s): {}",
            attempt_errors.len(),
            attempt_errors.join(" | ")
        ))
    }

    fn adapter_priority_rank(device_type: wgpu::DeviceType, prefs: GpuInitPreferences) -> u8 {
        if prefs.force_software_adapter {
            return match device_type {
                wgpu::DeviceType::Cpu => 0,
                wgpu::DeviceType::IntegratedGpu => 1,
                wgpu::DeviceType::DiscreteGpu => 2,
                wgpu::DeviceType::Other => 3,
                wgpu::DeviceType::VirtualGpu => 4,
            };
        }
        match prefs.power_preference {
            GpuPowerPreference::HighPerformance => match device_type {
                wgpu::DeviceType::DiscreteGpu => 0,
                wgpu::DeviceType::IntegratedGpu => 1,
                wgpu::DeviceType::Other => 2,
                wgpu::DeviceType::VirtualGpu => 3,
                wgpu::DeviceType::Cpu => 4,
            },
            GpuPowerPreference::LowPower => match device_type {
                wgpu::DeviceType::IntegratedGpu => 0,
                wgpu::DeviceType::DiscreteGpu => 1,
                wgpu::DeviceType::Other => 2,
                wgpu::DeviceType::VirtualGpu => 3,
                wgpu::DeviceType::Cpu => 4,
            },
            GpuPowerPreference::Default => match device_type {
                // Preserve Windows DXGI OS-preferred ordering between discrete & integrated GPUs.
                wgpu::DeviceType::DiscreteGpu | wgpu::DeviceType::IntegratedGpu => 0,
                wgpu::DeviceType::Other => 1,
                wgpu::DeviceType::VirtualGpu => 2,
                wgpu::DeviceType::Cpu => 3,
            },
        }
    }

    fn wgpu_power_preference(preferences: GpuInitPreferences) -> wgpu::PowerPreference {
        match preferences.power_preference {
            GpuPowerPreference::HighPerformance => wgpu::PowerPreference::HighPerformance,
            GpuPowerPreference::LowPower => wgpu::PowerPreference::LowPower,
            GpuPowerPreference::Default => wgpu::PowerPreference::None,
        }
    }

    fn request_engine_device(
        adapter: &wgpu::Adapter,
        conservative_limits: bool,
    ) -> Result<(wgpu::Device, wgpu::Queue), String> {
        let adapter_limits = adapter.limits();
        let mut required_limits = if conservative_limits {
            wgpu::Limits::default()
        } else {
            let mut limits = wgpu::Limits::default().using_resolution(adapter_limits.clone());
            // `using_resolution` only copies 1D/2D/3D texture dimensions and leaves
            // `max_texture_array_layers` at the WebGPU default (256), artificially capping
            // `GpuTilePool` at 256 slots (128 MB) instead of the adapter's hardware limit (2048 on DX12).
            limits.max_texture_array_layers = adapter_limits.max_texture_array_layers;
            limits
        };
        // Paged stroke pools bind every page of up to two pools in one shader (see
        // `brush::stroke_pages`). Every D3D12 device exposes at least 128 SRVs per stage (resource
        // binding tier 1), so asking for 32 is safe even in conservative mode.
        required_limits.max_sampled_textures_per_shader_stage = required_limits
            .max_sampled_textures_per_shader_stage
            .max(crate::brush::stroke_pages::STROKE_POOL_MIN_SAMPLED_TEXTURES)
            .min(adapter_limits.max_sampled_textures_per_shader_stage);

        // Use `MemoryHints::MemoryUsage` (8 MB min / 64 MB max device blocks, 4 MB host blocks)
        // instead of `Performance` (128-256 MB per D3D12 heap category) so low-VRAM iGPUs &
        // ResourceHeapTier 1 adapters never OOM during cold launch.
        pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("ink-engine-dx12-device"),
            // Empty unless `INK_PROF_GPU_PASSES` asks for GPU pass timestamps (profiling only).
            required_features: crate::gpu_timing::required_features(adapter.features()),
            required_limits,
            memory_hints: wgpu::MemoryHints::MemoryUsage,
            ..Default::default()
        }))
        .map_err(|e| format!("Failed to create DX12 wgpu device: {e}"))
    }

    /// Builds the renderer on a device from [`early::start`].
    fn build_from_early(
        early: early::EarlyGpu,
        target: SurfaceTarget,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
        preferences: GpuInitPreferences,
    ) -> Result<Self, String> {
        Self::try_build_on_adapter(
            early.instance,
            early.adapter,
            target,
            doc_width,
            doc_height,
            vram_budget_bytes,
            preferences,
            false,
            Some((early.device, early.queue, early.pipelines)),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn try_build_on_adapter(
        instance: wgpu::Instance,
        adapter: wgpu::Adapter,
        target: SurfaceTarget,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
        gpu_preferences: GpuInitPreferences,
        conservative_limits: bool,
        prepared: Option<(wgpu::Device, wgpu::Queue, early::FirstFramePipelines)>,
    ) -> Result<Self, String> {
        let pre_dev = prepared.as_ref().map(|(d, q, _)| (d.clone(), q.clone()));
        let pre_pipelines = prepared.map(|(_, _, p)| p);
        Self::try_build_on_adapter_with_device(
            instance, adapter, target, doc_width, doc_height, vram_budget_bytes,
            gpu_preferences, conservative_limits, pre_dev, pre_pipelines,
        )
    }

    fn try_build_on_adapter_with_device(
        instance: wgpu::Instance,
        adapter: wgpu::Adapter,
        target: SurfaceTarget,
        doc_width: u32,
        doc_height: u32,
        vram_budget_bytes: u64,
        gpu_preferences: GpuInitPreferences,
        conservative_limits: bool,
        pre_created_device: Option<(wgpu::Device, wgpu::Queue)>,
        prepared_pipelines_in: Option<early::FirstFramePipelines>,
    ) -> Result<Self, String> {
        #[cfg(target_os = "linux")]
        let mut wayland_binding: Option<WaylandSurfaceBinding> = None;
        #[cfg(target_os = "android")]
        let mut android_binding: Option<AndroidSurfaceBinding> = None;
        #[cfg(target_os = "linux")]
        let mut external_sink: Option<Arc<dyn crate::types::ExternalFrameSink>> = None;
        let (raw_surface, visual_ptr_opt, on_configured_opt, on_recover_opt, headless_dims) =
            match target {
                SurfaceTarget::CompositionVisual {
                    visual_ptr,
                    on_configured,
                    on_recover_visual,
                } => {
                    if visual_ptr == 0 {
                        return Err("Null DirectComposition visual pointer".to_string());
                    }
                    let surface = unsafe { Self::create_visual_surface(&instance, visual_ptr) }
                        .map_err(|e| format!("Failed to create wgpu DX12 composition surface: {e}"))?;
                    (
                        Some(surface),
                        Some(visual_ptr),
                        Some(on_configured),
                        on_recover_visual,
                        None,
                    )
                }
                SurfaceTarget::Headless { width, height } => {
                    (None, None, None, None, Some((width.max(1), height.max(1))))
                }
                #[cfg(target_os = "linux")]
                SurfaceTarget::RawWindow { handles, on_resize } => {
                    let surface = unsafe { Self::create_wayland_surface(&instance, handles) }
                        .map_err(|e| format!("Failed to create wgpu Vulkan Wayland surface: {e}"))?;
                    wayland_binding = Some(WaylandSurfaceBinding { handles, on_resize });
                    (Some(surface), None, None, None, None)
                }
                #[cfg(target_os = "android")]
                SurfaceTarget::AndroidNdk { native_window, on_resize } => {
                    if native_window == 0 {
                        return Err("Null ANativeWindow pointer".to_string());
                    }
                    let surface = unsafe { Self::create_android_surface(&instance, native_window) }
                        .map_err(|e| format!("Failed to create wgpu Vulkan Android surface: {e}"))?;
                    android_binding = Some(AndroidSurfaceBinding { native_window, on_resize });
                    (Some(surface), None, None, None, None)
                }
                #[cfg(target_os = "linux")]
                SurfaceTarget::ExternalFrame { sink, width, height } => {
                    external_sink = Some(sink);
                    (None, None, None, None, Some((width.max(1), height.max(1))))
                }
                #[cfg(target_arch = "wasm32")]
                SurfaceTarget::Canvas { canvas, .. } => {
                    let surface = instance.create_surface(wgpu::SurfaceTarget::Canvas(canvas.0.clone()))
                        .map_err(|e| format!("WASM create_surface failed: {e}"))?;
                    (Some(surface), None, None, None, None)
                }
                #[cfg(target_os = "macos")]
                SurfaceTarget::CoreAnimationLayer { layer_ptr } => {
                    let surface = unsafe { Self::create_metal_layer_surface(&instance, layer_ptr) }
                        .map_err(|e| format!("Failed to create wgpu Metal layer surface: {e}"))?;
                    (Some(surface), None, None, None, None)
                }
            };

        let adapter_info = adapter.get_info();
        let is_software_adapter = adapter_info.device_type == wgpu::DeviceType::Cpu;
        // The Intel UMA driver-cache flush works around Intel's D3D12 driver; never on Mesa.
        let is_intel_uma_adapter = cfg!(target_os = "windows")
            && adapter_info.device_type == wgpu::DeviceType::IntegratedGpu
            && adapter_info.name.to_ascii_lowercase().contains("intel");
        let adapter_name = if adapter_info.name.is_empty() {
            format!("{GPU_BACKEND_LABEL} GPU")
        } else {
            adapter_info.name.clone()
        };

        #[cfg(not(target_os = "windows"))]
        let adapter_limits = adapter.limits();
        // Every D3D12 device has at least 128 per stage; old Vulkan drivers may have fewer. Such an
        // adapter can't run the brush shaders, so it is skipped (window targets then get the CPU
        // renderer) instead of failing at the first stroke.
        #[cfg(not(target_os = "windows"))]
        if adapter_limits.max_sampled_textures_per_shader_stage
            < crate::brush::stroke_pages::STROKE_POOL_MIN_SAMPLED_TEXTURES
        {
            return Err(format!(
                "'{}' allows only {} sampled textures per shader stage ({} needed)",
                adapter_name,
                adapter_limits.max_sampled_textures_per_shader_stage,
                crate::brush::stroke_pages::STROKE_POOL_MIN_SAMPLED_TEXTURES
            ));
        }
        let profile_init = std::env::var_os("INK_ENGINE_PROFILE_INIT").is_some();
        let t_dev = Instant::now();
        #[cfg(target_arch = "wasm32")]
        let (device, queue) = pre_created_device
            .ok_or_else(|| "WASM: device must be pre-created asynchronously".to_string())?;
        #[cfg(not(target_arch = "wasm32"))]
        let (device, queue) = match pre_created_device {
            Some((d, q)) => (d, q),
            None => Self::request_engine_device(&adapter, conservative_limits)?,
        };
        let prepared_pipelines: Option<early::FirstFramePipelines> = prepared_pipelines_in;
        if profile_init {
            eprintln!("[gpu-init] request_device('{}'): {:.1} ms", adapter_name, t_dev.elapsed().as_secs_f64() * 1000.0);
        }

        let device_error_flag = Arc::new(AtomicBool::new(false));
        let last_fatal_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let validation_error_count = Arc::new(AtomicU64::new(0));
        {
            let flag = Arc::clone(&device_error_flag);
            let fatal_msg = Arc::clone(&last_fatal_error);
            let val_count = Arc::clone(&validation_error_count);
            device.on_uncaptured_error(Arc::new(move |err| {
                // Separate non-fatal Validation errors from fatal DeviceLost / OutOfMemory errors
                // so a shader/binding validation issue logs cleanly without triggering infinite
                // device-rebuild recovery loops!
                if matches!(err, wgpu::Error::Validation { .. }) {
                    val_count.fetch_add(1, Ordering::Relaxed);
                    crate::gpu_log::error("GPU validation error", &err.to_string());
                    #[cfg(target_arch = "wasm32")]
                    web_sys::console::error_1(
                        &format!("[ink-engine] Non-fatal wgpu validation error: {err}").into(),
                    );
                    eprintln!(
                        "[ink-engine] Non-fatal wgpu validation error (device retained): {err}"
                    );
                } else {
                    let msg = err.to_string();
                    crate::gpu_log::error("Fatal GPU error", &msg);
                    #[cfg(target_arch = "wasm32")]
                    web_sys::console::error_1(
                        &format!("[ink-engine] Fatal wgpu device error: {msg}").into(),
                    );
                    eprintln!("[ink-engine] Fatal wgpu device error (triggering recovery): {msg}");
                    if let Ok(mut g) = fatal_msg.lock() {
                        if g.is_none() {
                            *g = Some(msg);
                        }
                    }
                    flag.store(true, Ordering::Release);
                }
            }));
            let lost_flag = Arc::clone(&device_error_flag);
            let lost_msg = Arc::clone(&last_fatal_error);
            device.set_device_lost_callback(move |reason, message| {
                if !matches!(reason, wgpu::DeviceLostReason::Destroyed) {
                    crate::gpu_log::error("GPU device lost", &format!("{reason:?}: {message}"));
                    eprintln!(
                        "[ink-engine] DX12 device lost ({reason:?}): {message}"
                    );
                    if let Ok(mut g) = lost_msg.lock() {
                        if g.is_none() {
                            *g = Some(format!("DeviceLost({reason:?}): {message}"));
                        }
                    }
                    lost_flag.store(true, Ordering::Release);
                }
            });
        }

        let (output, surface_format, present_mode_label, composition_mode_label) =
            if let Some(surface) = raw_surface {
                let caps = surface.get_capabilities(&adapter);
                if caps.formats.is_empty() || caps.present_modes.is_empty() {
                    return Err(format!(
                        "DX12 surface reported empty capabilities on '{}'",
                        adapter_name
                    ));
                }
                let format = Self::pick_surface_format(&caps.formats);
                let present_mode = Self::pick_present_mode(&caps.present_modes);
                let alpha_mode = Self::pick_alpha_mode(&caps.alpha_modes);

                #[cfg(not(target_os = "linux"))]
                let usage = wgpu::TextureUsages::RENDER_ATTACHMENT;
                // Linux: readable swapchain images (time-lapse capture) when the driver allows.
                #[cfg(target_os = "linux")]
                let usage = linux_swapchain_usage(caps.usages);
                let config = wgpu::SurfaceConfiguration {
                    usage,
                    format,
                    color_space: wgpu::SurfaceColorSpace::Srgb,
                    width: 1,
                    height: 1,
                    present_mode,
                    desired_maximum_frame_latency: SURFACE_MAX_FRAME_LATENCY,
                    alpha_mode,
                    view_formats: vec![],
                };

                let pm_label = format!("{present_mode:?}");
                #[cfg(target_os = "macos")]
                let comp_label = "CoreAnimation (Metal)".to_string();
                #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "android")))]
                let comp_label = if is_software_adapter {
                    "DirectComposition (DX12 WARP Software)".to_string()
                } else {
                    "DirectComposition (DX12 Flip-Discard)".to_string()
                };
                #[cfg(target_os = "linux")]
                let comp_label = if is_software_adapter {
                    format!("Wayland Subsurface (Vulkan {SOFTWARE_ADAPTER_LABEL} Software)")
                } else {
                    "Wayland Subsurface (Vulkan)".to_string()
                };
                #[cfg(target_os = "android")]
                let comp_label = if is_software_adapter {
                    format!("Android Surface (Vulkan {SOFTWARE_ADAPTER_LABEL} Software)")
                } else {
                    "Android Surface (Vulkan)".to_string()
                };
                (
                    OutputTarget::Surface {
                        surface,
                        config,
                        configured: false,
                        pending_reconfigure: false,
                        needs_commit_after_present: false,
                        commit_retry_pending: false,
                        visual_ptr: visual_ptr_opt.unwrap_or(0),
                        on_configured: on_configured_opt.unwrap_or_else(|| {
                            Arc::new(|| crate::types::CompositionCommitStatus::Committed)
                        }),
                        on_recover_visual: on_recover_opt,
                        #[cfg(target_os = "linux")]
                        wayland: wayland_binding.take(),
                        #[cfg(target_os = "android")]
                        android: android_binding.take(),
                    },
                    format,
                    pm_label,
                    comp_label,
                )
            } else if let Some(external) = {
                #[cfg(target_os = "linux")]
                let external = external_sink.take().map(|sink| {
                    let (w, h) = headless_dims.unwrap_or((64, 64));
                    let (texture, view) = create_external_texture(&device, w, h);
                    let comp_label = if is_software_adapter {
                        format!("GTK Overlay (Vulkan {SOFTWARE_ADAPTER_LABEL} readback)")
                    } else {
                        "GTK Overlay (Vulkan readback)".to_string()
                    };
                    (
                        OutputTarget::External(ExternalOutput {
                            texture,
                            view,
                            width: w,
                            height: h,
                            sink,
                            staging: None,
                            staging_allocations: 0,
                        }),
                        EXTERNAL_FRAME_FORMAT,
                        "External frame".to_string(),
                        comp_label,
                    )
                });
                #[cfg(not(target_os = "linux"))]
                let external: Option<(OutputTarget, wgpu::TextureFormat, String, String)> = None;
                external
            } {
                external
            } else {
                let (w, h) = headless_dims.unwrap_or((64, 64));
                let format = wgpu::TextureFormat::Bgra8Unorm;
                let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
                    label: Some("ink-engine-headless-target"),
                    size: wgpu::Extent3d {
                        width: w,
                        height: h,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                    view_formats: &[],
                });
                let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
                let comp_label = if is_software_adapter {
                    format!("Headless {GPU_BACKEND_LABEL} ({SOFTWARE_ADAPTER_LABEL} Software)")
                } else {
                    format!("Headless {GPU_BACKEND_LABEL}")
                };
                (
                    OutputTarget::Headless {
                        texture,
                        view,
                        width: w,
                        height: h,
                        format,
                    },
                    format,
                    "Headless".to_string(),
                    comp_label,
                )
            };

        // Document size, not a texture size: the canvas lives in sparse tiles.
        let doc_w = doc_width.clamp(1, crate::MAX_CANVAS_DIM);
        let doc_h = doc_height.clamp(1, crate::MAX_CANVAS_DIM);

        let (init_w, init_h) = match &output {
            OutputTarget::Headless { width, height, .. } => (*width, *height),
            OutputTarget::Surface { .. } => (1, 1),
            #[cfg(target_os = "linux")]
            OutputTarget::External(ext) => (ext.width, ext.height),
        };

        // Compile ONLY the essential first-frame presentation subsystems strictly sequentially
        // on a single 8 MB-stack thread (never nested `rayon::join` across multiple threads, which
        // hits concurrent DX12 PSO / `wgpu::Queue::PendingWrites` contention on AMD/Intel drivers,
        // and never the default 2 MB stack which `naga` + FXC + `amdxc64.dll` can overflow):
        // - WgpuCompositor (4 core first-frame shaders; secondary shaders compile lazily/prewarm)
        // - Cursor overlay pipeline
        // - Lightweight zero-shader constructors for BrushEngine, Selection, Liquify, Transform,
        //   ToolPreview, RemoteDrafts (all heavy shaders deferred to first use or background prewarm!)
        // 8-bit viewport compositor targets on integrated/software GPUs and 4K displays.
        let (viewport_target_format, viewport_target_reason) =
            crate::compositor::target_policy::choose_viewport_target_format(
                adapter_info.device_type,
                u64::from(init_w) * u64::from(init_h),
                crate::compositor::target_policy::effective_largest_display_pixels(),
            );
        crate::gpu_log::info(&format!(
            "GPU adapter: '{}', driver='{}', vendor=0x{:04X}, device=0x{:04X}, type={:?}, backend={:?}, layer_targets='{}'",
            adapter_name,
            format!("{} {}", adapter_info.driver, adapter_info.driver_info).trim(),
            adapter_info.vendor,
            adapter_info.device,
            adapter_info.device_type,
            adapter_info.backend,
            viewport_target_reason,
        ));
        if profile_init {
            eprintln!("[gpu-init] compositor targets: {viewport_target_reason}");
        }
        let t_sub = Instant::now();
        // Shaders compiled for other formats than this window's are useless.
        let prepared_pipelines = prepared_pipelines.filter(|p| {
            p.surface_format == surface_format && p.target_format == viewport_target_format
        });
        let build_startup_subsystems = move |device: wgpu::Device,
                                             queue: wgpu::Queue,
                                             prepared: Option<early::FirstFramePipelines>| {
            let tc = Instant::now();
            let (compositor, prepared_cursor) = match prepared {
                Some(p) => (
                    WgpuCompositor::new_with_pipelines(&device, &queue, p.compositor, init_w, init_h),
                    Some((p.cursor_bgl, p.cursor)),
                ),
                None => (
                    WgpuCompositor::new_with_target_format(
                        &device,
                        &queue,
                        surface_format,
                        viewport_target_format,
                        init_w,
                        init_h,
                    ),
                    None,
                ),
            };
            if profile_init {
                eprintln!(
                    "[gpu-init] WgpuCompositor::new: {:.1} ms",
                    tc.elapsed().as_secs_f64() * 1000.0
                );
            }

            let tb = Instant::now();
            let mut brush_engine = GpuBrushEngine::new(&device, &queue);
            brush_engine.set_viewport_format(viewport_target_format);
            if profile_init {
                eprintln!(
                    "[gpu-init] GpuBrushEngine::new: {:.1} ms",
                    tb.elapsed().as_secs_f64() * 1000.0
                );
            }

            // --- GPU Brush Cursor Pipeline ---
            let cursor_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-cursor-uniforms"),
                size: std::mem::size_of::<CursorUniforms>() as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let (cursor_bgl, cursor_pipeline) = prepared_cursor.unwrap_or_else(|| {
                let bgl = create_cursor_bgl(&device);
                let pipeline = create_cursor_pipeline(&device, &bgl, surface_format);
                (bgl, pipeline)
            });
            let cursor_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("ink-cursor-shape-sampler"),
                address_mode_u: wgpu::AddressMode::ClampToEdge,
                address_mode_v: wgpu::AddressMode::ClampToEdge,
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            });
            // 1x1 "far outside" placeholder so the ellipse/square cursor binds a valid texture.
            let cursor_placeholder =
                create_cursor_sdf_texture(&device, &queue, 1, 1, &[64.0]);
            let cursor_bind_group = create_cursor_bind_group(
                &device,
                &cursor_bgl,
                &cursor_uniform_buf,
                &cursor_placeholder,
                &cursor_sampler,
            );
            (
                compositor,
                brush_engine,
                cursor_uniform_buf,
                cursor_bind_group,
                cursor_pipeline,
                cursor_bgl,
                cursor_sampler,
            )
        };
        let (
            compositor,
            brush_engine,
            cursor_uniform_buf,
            cursor_bind_group,
            cursor_pipeline,
            cursor_bgl,
            cursor_sampler,
        ) = {
            let dev_clone = device.clone();
            let q_clone = queue.clone();
            #[cfg(target_arch = "wasm32")]
            let startup_result = build_startup_subsystems(dev_clone, q_clone, prepared_pipelines);
            #[cfg(not(target_arch = "wasm32"))]
            let startup_result = {
                let prepared_clone = prepared_pipelines.clone();
                match std::thread::Builder::new()
                    .name("ink-dx12-init".to_string())
                    .stack_size(8 * 1024 * 1024)
                    .spawn(move || build_startup_subsystems(dev_clone, q_clone, prepared_clone))
                {
                    Ok(handle) => handle
                        .join()
                        .map_err(|_| "DX12 startup subsystem initialization thread panicked".to_string())?,
                    Err(_) => build_startup_subsystems(device.clone(), queue.clone(), prepared_pipelines),
                }
            };
            startup_result
        };

        let selection_overlay = GpuSelectionOverlay::new(&device, surface_format);
        let liquify_engine = GpuLiquifyEngine::new(&device);
        let transform_engine =
            GpuTransformEngine::new(&device, compositor.target_format());
        let tool_preview = GpuToolPreviewOverlay::new(&device, compositor.target_format());
        let remote_drafts =
            RemotePeerDraftManager::new(&device, compositor.target_format());

        // Account for compositor targets/caches inside `vram_budget_bytes` while always preserving
        // a healthy floor (>= 50% of budget and >= 16 tile slots) for the tile atlas!
        let compositor_vram = compositor.total_compositor_vram_bytes();
        let tile_pool_budget = vram_budget_bytes
            .saturating_sub(compositor_vram)
            .max((vram_budget_bytes / 2).max(16 * 512 * 1024));
        let t_pool = Instant::now();
        let tile_pool = GpuTilePool::new(&device, tile_pool_budget);
        if profile_init {
            eprintln!(
                "[gpu-init] subsystems_total: {:.1} ms, tile_pool: {:.1} ms",
                t_sub.elapsed().as_secs_f64() * 1000.0,
                t_pool.elapsed().as_secs_f64() * 1000.0,
            );
        }
        let ants_start_instant = Instant::now();

        // Flush any deferred OOM/DeviceLost error reported during resource or pipeline creation so
        // `new_with_options` can automatically retry conservative VRAM or advance to iGPU/WARP.
        let _ = device.poll(wgpu::PollType::Poll);
        if device_error_flag.load(Ordering::Acquire) {
            let reason = last_fatal_error
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_else(|| "Fatal DX12 device error during initialization".to_string());
            return Err(reason);
        }

        let renderer = Self {
            instance,
            adapter,
            device,
            device_error_flag,
            last_fatal_error,
            in_flight_vector_stroke: None,
            last_composite_encode_ns: 0,
            #[cfg(target_os = "linux")]
            pending_viewport_capture: None,
            #[cfg(target_os = "linux")]
            viewport_capture_redraw: false,
            validation_error_count,
            validation_error_baseline: 0,
            compute_dispatches: std::sync::atomic::AtomicU64::new(0),
            queue,
            output,
            surface_format,
            adapter_name,
            is_intel_uma_adapter,
            is_software_adapter,
            uma_freed_bytes_since_flush: 0,
            present_mode_label,
            composition_mode_label,
            gpu_preferences,
            doc_width: doc_w,
            doc_height: doc_h,
            legacy_poc: None,
            cursor_uniform_buf,
            cursor_bind_group,
            cursor_pipeline,
            cursor_bgl,
            cursor_sampler,
            cursor_shape: None,
            cursor_dynamic_angle_deg: 0.0,
            cursor_pro_options: CursorProOptions::default(),
            cursor_tether_anchor_phys: None,
            tile_pool: TilePoolSlot(Some(tile_pool)),
            vram_budget_bytes,
            compositor,
            brush_engine,
            selection_overlay,
            ants_start_instant,
            liquify_engine,
            transform_engine,
            tool_preview,
            remote_drafts,
            prewarm_stop: Arc::new(AtomicBool::new(false)),
            prewarm_thread: None,
        };
        Ok(renderer)
    }

    /// Spawns a single low-priority 8 MB-stack sequential background prewarm thread so deferred
    /// Brush, Compositor, Mipmap, and Natural Paint shader compilation:
    /// - waits until after splash handoff & first-frame DX12 presentation settle (~750 ms),
    /// - never competes with global Rayon file I/O or multi-threaded CPU spikes during cold launch,
    /// - never overflows Windows' default 2 MB thread stack inside `naga` / FXC / AMD `amdxc64.dll`,
    /// - never hits concurrent DX12 PSO compilation or `wgpu::Queue::PendingWrites` contention, and
    /// - isolates any shader compilation panic and is joined cleanly in `Drop` BEFORE device teardown.
    pub fn spawn_background_prewarm(&mut self, running: Arc<AtomicBool>) {
        // WASM: single-threaded — skip background prewarm entirely (no idle thread budget).
        #[cfg(target_arch = "wasm32")]
        {
            let _ = running;
            return;
        }
        if let Some(prev) = self.prewarm_thread.take() {
            self.prewarm_stop.store(true, Ordering::Release);
            let _ = prev.join();
        }
        self.prewarm_stop.store(false, Ordering::Release);
        let prewarm_stop = Arc::clone(&self.prewarm_stop);
        let device_error_flag = Arc::clone(&self.device_error_flag);
        let should_continue: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
            running.load(Ordering::Acquire)
                && !prewarm_stop.load(Ordering::Acquire)
                && !device_error_flag.load(Ordering::Acquire)
        });
        let (brush_first_stroke_task, brush_rest_task) = self.brush_engine.build_prewarm_task(
            self.device.clone(),
            Arc::clone(&should_continue),
        );
        let comp_pipes = self.compositor.pipelines_arc();
        let (mipmap_bgl, mipmap_cell) = self.tile_pool.mipmap_prewarm_handles();
        let slot_to_f16_cell = self.tile_pool.slot_to_f16_handle();
        let device = self.device.clone();
        self.prewarm_thread = std::thread::Builder::new()
            .name("ink-engine-prewarm".to_string())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                #[cfg(target_os = "windows")]
                unsafe {
                    use windows_sys::Win32::System::Threading::{
                        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
                    };
                    let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
                }

                // Wait in short slices so splash handoff, window maximize, first swapchain
                // configure/present, and tablet init complete uncontended while shutdown exits fast.
                for _ in 0..15 {
                    if !should_continue() {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }

                if !should_continue() {
                    return;
                }
                let prewarm_started = Instant::now();
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _ = mipmap_cell.get_or_init(|| {
                        GpuTilePool::compile_mipmap_pipeline(&device, &mipmap_bgl)
                    });
                }));

                // First-stroke set first: the live-stroke compositor passes plus brush dab
                // stamping / commit, which EVERY plain stroke needs. Anything not compiled yet
                // when the pen touches down is compiled on the render thread, which freezes the
                // stroke (~2 s here on a GTX 1650, 15+ s on WARP software rendering).
                if !should_continue() {
                    return;
                }
                let comp_ok =
                    comp_pipes.prewarm_live_stroke_pipelines(&device, should_continue.as_ref());

                if !should_continue() {
                    return;
                }
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
                    brush_first_stroke_task,
                ));
                let first_stroke_ms = prewarm_started.elapsed().as_millis();

                // Then the slower, situational ones (28-mode blend, atop, adjustments, impasto,
                // compute dabs, wet edge, ribbon, Natural Paint).
                if comp_ok && should_continue() {
                    comp_pipes.prewarm_interactive_pipelines(&device, should_continue.as_ref());
                }

                if !should_continue() {
                    return;
                }
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _ = slot_to_f16_cell
                        .get_or_init(|| GpuTilePool::compile_slot_to_f16(&device));
                }));
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(brush_rest_task));
                if should_continue() {
                    crate::gpu_log::info(&format!(
                        "Shaders ready: first stroke {first_stroke_ms} ms, all {} ms",
                        prewarm_started.elapsed().as_millis()
                    ));
                    #[cfg(test)]
                    {
                        println!("[prewarm] first stroke {first_stroke_ms} ms, all {} ms", prewarm_started.elapsed().as_millis());
                        crate::shader_stall::PREWARMS_DONE.fetch_add(1, Ordering::Release);
                    }
                }
            })
            .ok();
    }

    pub fn mark_device_error(&self, reason: &str) {
        record_fatal_error_once(&self.last_fatal_error, reason);
        self.device_error_flag.store(true, Ordering::Release);
        self.prewarm_stop.store(true, Ordering::Release);
    }

    #[inline]
    pub fn has_device_error(&self) -> bool {
        self.device_error_flag.load(Ordering::Acquire)
    }

    pub fn gpu_preferences(&self) -> GpuInitPreferences {
        self.gpu_preferences
    }

    /// Human-readable reason this device stopped rendering, for engine.log: the first fatal
    /// wgpu error / device-lost message plus D3D12 `GetDeviceRemovedReason()`. Without this,
    /// a WARP/driver device removal in the field only shows up as "device recovered".
    pub fn device_lost_diagnosis(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        if let Some(msg) = self.last_fatal_error.lock().ok().and_then(|g| g.clone()) {
            parts.push(msg);
        }
        if let Some(hr) = self.device_removed_reason() {
            parts.push(format!(
                "D3D12 GetDeviceRemovedReason=0x{:08X} ({})",
                hr as u32,
                describe_dxgi_hresult(hr)
            ));
        }
        if parts.is_empty() {
            "no wgpu error reported and D3D12 device not removed".to_string()
        } else {
            parts.join("; ")
        }
    }

    #[cfg(target_os = "windows")]
    fn device_removed_reason(&self) -> Option<i32> {
        // SAFETY: read-only query on the raw ID3D12Device; the hal guard keeps it alive.
        let hal_device = unsafe { self.device.as_hal::<wgpu::hal::api::Dx12>() }?;
        match unsafe { hal_device.raw_device().GetDeviceRemovedReason() } {
            Ok(()) => None,
            Err(e) => Some(e.code().0),
        }
    }

    /// D3D12's device-removed reason has no Vulkan counterpart.
    #[cfg(not(target_os = "windows"))]
    fn device_removed_reason(&self) -> Option<i32> {
        None
    }

    /// Shader-compiler passes tried in order, each with its own `wgpu::Instance`.
    #[cfg(target_os = "windows")]
    fn shader_compiler_passes() -> Vec<(&'static str, wgpu::Dx12Compiler)> {
        // Prefer the DXC build shipped next to the executable (loaded by absolute path, never from
        // PATH, so a stale/unsigned `dxcompiler.dll` from Chrome/EdgeWebView/games can't be picked
        // up). DXC compiles our shaders 3-7x faster than FXC (e.g. Natural Paint 10.7 s -> 1.6 s on
        // Iris Xe), which removes multi-second first-stroke and document-open stalls. wgpu only
        // exposes Shader Model 6 adapters under DXC, so older GPUs find no adapter here and fall
        // through to FXC (`D3DCompiler_47.dll`, in every Windows 10/11 install, SM 5.1 + WARP).
        // `Auto` stays as the last resort. `INK_ENGINE_DX12_COMPILER=fxc|auto` overrides the order.
        let compiler_override = std::env::var("INK_ENGINE_DX12_COMPILER")
            .ok()
            .map(|v| v.trim().to_ascii_lowercase());
        let bundled_dxc = Self::bundled_dxc_path();
        let mut compiler_order: Vec<(&'static str, wgpu::Dx12Compiler)> = Vec::with_capacity(3);
        match compiler_override.as_deref() {
            Some("auto") => {
                compiler_order.push(("Auto", wgpu::Dx12Compiler::Auto));
                compiler_order.push(("FXC", wgpu::Dx12Compiler::Fxc));
            }
            Some("fxc") => {
                compiler_order.push(("FXC", wgpu::Dx12Compiler::Fxc));
                compiler_order.push(("Auto", wgpu::Dx12Compiler::Auto));
            }
            _ => {
                if let Some(dxc_path) = bundled_dxc {
                    compiler_order.push(("DXC", wgpu::Dx12Compiler::DynamicDxc { dxc_path }));
                }
                compiler_order.push(("FXC", wgpu::Dx12Compiler::Fxc));
                compiler_order.push(("Auto", wgpu::Dx12Compiler::Auto));
            }
        }
        compiler_order
    }

    /// Vulkan and Metal compile WGSL through Naga: one pass, and the DX12 compiler value is unused.
    #[cfg(not(target_os = "windows"))]
    fn shader_compiler_passes() -> Vec<(&'static str, wgpu::Dx12Compiler)> {
        vec![(GPU_BACKEND_LABEL, wgpu::Dx12Compiler::Auto)]
    }

    /// GPU APIs the engine enumerates adapters on.
    #[cfg(target_os = "windows")]
    fn active_backends() -> wgpu::Backends {
        wgpu::Backends::DX12
    }

    #[cfg(target_os = "macos")]
    fn active_backends() -> wgpu::Backends {
        wgpu::Backends::METAL
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    fn active_backends() -> wgpu::Backends {
        wgpu::Backends::VULKAN
    }

    #[cfg(target_os = "windows")]
    fn create_platform_instance(shader_compiler: wgpu::Dx12Compiler) -> wgpu::Instance {
        Self::create_dx12_instance_with_compiler(shader_compiler)
    }

    #[cfg(not(target_os = "windows"))]
    fn create_platform_instance(_shader_compiler: wgpu::Dx12Compiler) -> wgpu::Instance {
        // Serialize instance creation to prevent Vulkan loader race condition.
        let _lock = INSTANCE_CREATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = Self::active_backends();
        desc.flags = if std::env::var_os("INK_ENGINE_GPU_VALIDATION").is_some() {
            wgpu::InstanceFlags::VALIDATION
        } else {
            wgpu::InstanceFlags::empty()
        };
        wgpu::Instance::new(desc)
    }

    /// Creates the swapchain surface on a DirectComposition visual.
    ///
    /// # Safety
    /// `visual_ptr` must be a live `IDCompositionVisual` (see `SurfaceTarget::CompositionVisual`).
    #[cfg(target_os = "windows")]
    unsafe fn create_visual_surface(
        instance: &wgpu::Instance,
        visual_ptr: usize,
    ) -> Result<wgpu::Surface<'static>, String> {
        unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CompositionVisual(
                visual_ptr as *mut c_void,
            ))
        }
        .map_err(|e| e.to_string())
    }

    /// Creates the Vulkan swapchain surface on the host's Wayland canvas `wl_surface`.
    ///
    /// # Safety
    /// Both pointers must be live (see `SurfaceTarget::RawWindow`).
    #[cfg(target_os = "linux")]
    unsafe fn create_wayland_surface(
        instance: &wgpu::Instance,
        handles: crate::types::LinuxRawSurfaceHandles,
    ) -> Result<wgpu::Surface<'static>, String> {
        use wgpu::rwh::{RawDisplayHandle, RawWindowHandle, WaylandDisplayHandle, WaylandWindowHandle};
        let display = std::ptr::NonNull::new(handles.wl_display as *mut std::ffi::c_void)
            .ok_or_else(|| "null wl_display".to_string())?;
        let surface = std::ptr::NonNull::new(handles.wl_surface as *mut std::ffi::c_void)
            .ok_or_else(|| "null wl_surface".to_string())?;
        unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: Some(RawDisplayHandle::Wayland(WaylandDisplayHandle::new(display))),
                raw_window_handle: RawWindowHandle::Wayland(WaylandWindowHandle::new(surface)),
            })
        }
        .map_err(|e| e.to_string())
    }

    /// Creates the Vulkan swapchain surface on the host's Android `ANativeWindow`.
    ///
    /// # Safety
    /// `native_window` must be a live `ANativeWindow*` (see `SurfaceTarget::AndroidNdk`).
    #[cfg(target_os = "android")]
    unsafe fn create_android_surface(
        instance: &wgpu::Instance,
        native_window: usize,
    ) -> Result<wgpu::Surface<'static>, String> {
        use wgpu::rwh::{RawDisplayHandle, RawWindowHandle, AndroidNdkWindowHandle};
        let window = std::ptr::NonNull::new(native_window as *mut std::ffi::c_void)
            .ok_or_else(|| "null ANativeWindow".to_string())?;
        unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: Some(RawDisplayHandle::Android(
                    wgpu::rwh::AndroidDisplayHandle::new(),
                )),
                raw_window_handle: RawWindowHandle::AndroidNdk(AndroidNdkWindowHandle::new(window)),
            })
        }
        .map_err(|e| e.to_string())
    }

    /// Creates the Metal swapchain surface on the host's `CAMetalLayer`.
    ///
    /// # Safety
    /// `layer_ptr` must be a live `CAMetalLayer*` (see `SurfaceTarget::CoreAnimationLayer`).
    #[cfg(target_os = "macos")]
    unsafe fn create_metal_layer_surface(
        instance: &wgpu::Instance,
        layer_ptr: usize,
    ) -> Result<wgpu::Surface<'static>, String> {
        if layer_ptr == 0 {
            return Err("null CAMetalLayer".to_string());
        }
        unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(
                layer_ptr as *mut c_void,
            ))
        }
        .map_err(|e| e.to_string())
    }

    /// DirectComposition exists only on Windows; Linux hosts never build this target.
    /// DirectComposition exists only on Windows; Linux and macOS hosts never build this target.
    #[cfg(not(target_os = "windows"))]
    unsafe fn create_visual_surface(
        _instance: &wgpu::Instance,
        _visual_ptr: usize,
    ) -> Result<wgpu::Surface<'static>, String> {
        Err("DirectComposition visual targets are only supported on Windows".to_string())
    }

    /// Absolute path of the `dxcompiler.dll` bundled with the app, if both it and its `dxil.dll`
    /// validator sit next to the running executable. `INK_ENGINE_DXC_PATH` (path to a
    /// `dxcompiler.dll`) overrides the location, e.g. for tests and profiling.
    #[cfg(target_os = "windows")]
    fn bundled_dxc_path() -> Option<String> {
        let dxc = match std::env::var_os("INK_ENGINE_DXC_PATH") {
            Some(p) => std::path::PathBuf::from(p),
            None => std::env::current_exe().ok()?.parent()?.join("dxcompiler.dll"),
        };
        let dxil = dxc.with_file_name("dxil.dll");
        if dxc.is_file() && dxil.is_file() {
            Some(dxc.to_string_lossy().into_owned())
        } else {
            None
        }
    }

    #[cfg(target_os = "windows")]
    fn create_dx12_instance_with_compiler(shader_compiler: wgpu::Dx12Compiler) -> wgpu::Instance {
        let flags = if std::env::var_os("INK_ENGINE_GPU_VALIDATION").is_some() {
            wgpu::InstanceFlags::VALIDATION
        } else {
            wgpu::InstanceFlags::empty()
        };

        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = wgpu::Backends::DX12;
        desc.flags = flags;
        desc.backend_options = wgpu::BackendOptions {
            dx12: wgpu::Dx12BackendOptions {
                shader_compiler,
                presentation_system: wgpu::Dx12SwapchainKind::DxgiFromVisual,
                latency_waitable_object: wgpu::Dx12UseFrameLatencyWaitableObject::Wait,
                ..Default::default()
            },
            ..Default::default()
        };
        wgpu::Instance::new(desc)
    }

    fn pick_surface_format(formats: &[wgpu::TextureFormat]) -> wgpu::TextureFormat {
        // Prefer linear-pass-through Bgra8Unorm so CSS sRGB colors match identically
        for &preferred in &[
            wgpu::TextureFormat::Bgra8Unorm,
            wgpu::TextureFormat::Rgba8Unorm,
            wgpu::TextureFormat::Bgra8UnormSrgb,
            wgpu::TextureFormat::Rgba8UnormSrgb,
        ] {
            if formats.contains(&preferred) {
                return preferred;
            }
        }
        formats
            .first()
            .copied()
            .unwrap_or(wgpu::TextureFormat::Bgra8Unorm)
    }

    fn pick_present_mode(modes: &[wgpu::PresentMode]) -> wgpu::PresentMode {
        // Prefer Fifo with `desired_maximum_frame_latency = 1` + DXGI waitable latency object
        // + post-acquire input drain: paces cleanly to native display refresh rate (60–360 Hz)
        // with zero discarded Mailbox frames / 100% GPU hover burn and minimal input-to-photon!
        if modes.contains(&wgpu::PresentMode::Fifo) {
            wgpu::PresentMode::Fifo
        } else if modes.contains(&wgpu::PresentMode::Mailbox) {
            wgpu::PresentMode::Mailbox
        } else {
            modes.first().copied().unwrap_or(wgpu::PresentMode::Fifo)
        }
    }

    fn pick_alpha_mode(modes: &[wgpu::CompositeAlphaMode]) -> wgpu::CompositeAlphaMode {
        // CreateSwapChainForComposition requires explicit Opaque (DXGI_ALPHA_MODE_IGNORE)
        // or PreMultiplied (DXGI_ALPHA_MODE_PREMULTIPLIED) — never Auto/Inherit (UNSPECIFIED).
        if modes.contains(&wgpu::CompositeAlphaMode::Opaque) {
            wgpu::CompositeAlphaMode::Opaque
        } else if modes.contains(&wgpu::CompositeAlphaMode::PreMultiplied) {
            wgpu::CompositeAlphaMode::PreMultiplied
        } else {
            modes
                .first()
                .copied()
                .unwrap_or(wgpu::CompositeAlphaMode::PreMultiplied)
        }
    }

    fn create_doc_texture(
        device: &wgpu::Device,
        width: u32,
        height: u32,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-poc-canvas-texture"),
            size: wgpu::Extent3d {
                width: width.max(1),
                height: height.max(1),
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        (texture, view)
    }

    fn create_viewport_bind_group(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        uniform_buf: &wgpu::Buffer,
        doc_view: &wgpu::TextureView,
        linear_sampler: &wgpu::Sampler,
        nearest_sampler: &wgpu::Sampler,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-viewport-bg"),
            layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(doc_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(linear_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::Sampler(nearest_sampler),
                },
            ],
        })
    }

    pub fn adapter_name(&self) -> &str {
        &self.adapter_name
    }

    /// D: compute shader dispatches counter (for WASM debugging).
    pub fn compute_dispatches(&self) -> u64 {
        self.compute_dispatches.load(std::sync::atomic::Ordering::Relaxed)
            + crate::brush::sparse_stroke::DAB_COMPUTE_DISPATCHES
                .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// True on WARP (Microsoft Basic Render Driver), the DX12 software rasterizer.
    pub fn is_software_adapter(&self) -> bool {
        self.is_software_adapter
    }

    pub fn present_mode_label(&self) -> &str {
        &self.present_mode_label
    }

    pub fn composition_mode_label(&self) -> &str {
        &self.composition_mode_label
    }

    pub fn swapchain_size(&self) -> (u32, u32) {
        match &self.output {
            OutputTarget::Surface {
                config, configured, ..
            } => {
                if *configured {
                    (config.width, config.height)
                } else {
                    (0, 0)
                }
            }
            OutputTarget::Headless { width, height, .. } => (*width, *height),
            #[cfg(target_os = "linux")]
            OutputTarget::External(ext) => (ext.width, ext.height),
        }
    }

    pub fn doc_size(&self) -> (u32, u32) {
        (self.doc_width, self.doc_height)
    }

    pub fn device(&self) -> &wgpu::Device {
        &self.device
    }

    pub fn queue(&self) -> &wgpu::Queue {
        &self.queue
    }

    pub fn tile_pool(&self) -> &GpuTilePool {
        &self.tile_pool
    }

    pub fn tile_pool_mut(&mut self) -> &mut GpuTilePool {
        &mut self.tile_pool
    }

    pub fn gpu_pool_stats(&self) -> GpuPoolStats {
        let mut stats = self.tile_pool.stats();
        let comp_bytes = self.compositor.total_compositor_vram_bytes();
        let stroke_bytes = self.brush_engine.stroke_pools_vram_bytes();
        let tip_bytes = self.brush_engine.tip_cache.allocated_vram_bytes();
        let sel_bytes = self.selection_overlay.allocated_vram_bytes();
        let tool_bytes = self
            .liquify_engine
            .allocated_vram_bytes()
            .saturating_add(self.transform_engine.allocated_vram_bytes())
            .saturating_add(self.tool_preview.allocated_vram_bytes())
            .saturating_add(self.remote_drafts.allocated_vram_bytes());
        stats.used_bytes = stats
            .used_bytes
            .saturating_add(comp_bytes)
            .saturating_add(stroke_bytes)
            .saturating_add(tip_bytes)
            .saturating_add(sel_bytes)
            .saturating_add(tool_bytes);
        stats.capacity_bytes = self
            .vram_budget_bytes
            .max(stats.capacity_bytes.saturating_add(comp_bytes));
        stats
    }

    /// Total estimated VRAM bytes currently allocated: the tile atlases' full array capacity
    /// (what D3D12 committed, not just occupied slots) plus compositor targets/caches, brush and
    /// natural-paint working pools, tip cache, selection overlay and tool scratch. Unlike
    /// `gpu_pool_stats().capacity_bytes` this is never padded up to the VRAM budget.
    pub fn total_allocated_vram_bytes(&self) -> u64 {
        let atlas_bytes = self.tile_pool.stats().capacity_bytes;
        let tool_bytes = self
            .liquify_engine
            .allocated_vram_bytes()
            .saturating_add(self.transform_engine.allocated_vram_bytes())
            .saturating_add(self.tool_preview.allocated_vram_bytes())
            .saturating_add(self.remote_drafts.allocated_vram_bytes());
        atlas_bytes
            .saturating_add(self.compositor.total_compositor_vram_bytes())
            .saturating_add(self.brush_engine.stroke_pools_vram_bytes())
            .saturating_add(self.brush_engine.tip_cache.allocated_vram_bytes())
            .saturating_add(self.selection_overlay.allocated_vram_bytes())
            .saturating_add(tool_bytes)
    }

    pub fn compositor_vram_bytes(&self) -> u64 {
        self.compositor.total_compositor_vram_bytes()
    }

    /// Updates the transient in-flight vector stroke rendered by `vello_gpu`.
    pub fn set_in_flight_vector_stroke(
        &mut self,
        stroke: Option<crate::vector::InFlightVectorStroke>,
    ) {
        self.in_flight_vector_stroke = stroke;
    }

    /// Evicts a specific `(doc_id, layer_id)` cached vector texture from the compositor.
    pub fn clear_vector_layer(&mut self, doc_id: &str, layer_id: &str) {
        self.compositor.clear_vector_layer(doc_id, layer_id);
    }

    /// Phase 2: Forward vector mesh update to the compositor.
    pub fn update_vector_mesh(
        &mut self,
        layer_id: &str,
        vertices: Vec<f64>,
        indices: Vec<u32>,
        color: [f32; 4],
        opacity: f32,
    ) {
        self.compositor.update_vector_mesh(layer_id, vertices, indices, color, opacity);
    }

    /// Phase 2: Forward vector mesh clear to the compositor.
    pub fn clear_vector_mesh(&mut self, layer_id: &str) {
        self.compositor.clear_vector_mesh(layer_id);
    }

    pub fn color_atlas_evictions(&self) -> u64 {
        self.tile_pool.color_atlas_evictions()
    }

    pub fn color_atlas_grows(&self) -> u64 {
        self.tile_pool.color_atlas_grows()
    }

    pub fn validation_error_count(&self) -> u64 {
        self.validation_error_count
            .load(Ordering::Relaxed)
            .saturating_sub(self.validation_error_baseline)
    }

    pub fn live_merge_bg_cache_stats(&self) -> (u64, u64) {
        self.compositor.live_merge_bg_cache_stats()
    }

    pub fn tree_cache_stats(&self) -> (u64, u64) {
        self.compositor.tree_cache_stats()
    }

    /// Returns true if an active selection needs an idle marching-ants tick (~18 Hz) at `now_ms`.
    pub fn should_redraw_marching_ants_idle(&self, now_ms: f64) -> bool {
        self.selection_overlay.should_redraw_ants_idle(now_ms)
    }

    pub fn mark_marching_ants_rendered(&mut self, now_ms: f64) {
        self.selection_overlay.mark_ants_rendered(now_ms);
    }

    pub fn last_composite_scissor(&self) -> Option<ScissorRect> {
        self.compositor.last_composite_scissor()
    }

    pub fn doc_mask_rebuilds(&self) -> u64 {
        self.compositor.doc_mask_rebuilds()
    }

    pub fn selection_vp_mask_rebuilds(&self) -> u64 {
        self.selection_overlay.vp_mask_rebuilds()
    }

    pub fn vram_budget_bytes(&self) -> u64 {
        self.vram_budget_bytes
    }

    pub fn set_vram_budget(&mut self, budget_bytes: u64) {
        let mut clamped = budget_bytes.max(16 * 512 * 1024);
        if self.is_software_adapter {
            // WARP "VRAM" is ordinary RAM the CPU rasterizer must touch every frame: the UI's
            // GPU cache preset must never lift it past the 64 MiB chosen at initialization.
            clamped = clamped.min(SOFTWARE_ADAPTER_VRAM_CAP_BYTES);
        }
        if clamped == self.vram_budget_bytes {
            return;
        }
        self.vram_budget_bytes = clamped;
        let comp_vram = self.compositor.total_compositor_vram_bytes();
        let pool_budget = clamped
            .saturating_sub(comp_vram)
            .max((clamped / 2).max(16 * 512 * 1024));
        // Zero-reallocation fast path: if currently allocated atlases already fit within the new
        // budget (e.g. small-start 64-slot pool or budget increase), update `max_grow_capacity`
        // in-place without dropping textures, flushing tiles, or invalidating compositor caches.
        if self
            .tile_pool
            .try_update_budget_in_place(&self.device, pool_budget)
        {
            return;
        }
        // Shrinking below current allocated capacity: preserve the compiled mipmap compute
        // pipeline, release compositor BindGroup refs to the old atlas, wait for GPU idle, and
        // DROP the old `GpuTilePool` strictly BEFORE allocating the smaller replacement!
        let (mipmap_bgl, mipmap_pipeline) = self.tile_pool.mipmap_prewarm_handles();
        let slot_to_f16 = self.tile_pool.slot_to_f16_handle();
        self.compositor.invalidate_all_caches();
        let _ = crate::gpu_sync::wait_idle(&self.device);
        self.tile_pool.0 = None;
        let _ = self.device.poll(wgpu::PollType::Poll);
        let replacement = GpuTilePool::new(&self.device, pool_budget)
            .with_shared_mipmap(&self.device, mipmap_bgl, mipmap_pipeline)
            .with_slot_to_f16(slot_to_f16);
        self.tile_pool.0 = Some(replacement);
    }

    pub fn flush_gpu_pool(&mut self) {
        let before = self.total_allocated_vram_bytes();
        self.tile_pool.flush_all();
        self.tool_preview.clear();
        self.tool_preview.release_gpu_if_idle();
        self.liquify_engine.release_gpu_if_idle();
        self.transform_engine.release_gpu_if_idle();
        self.remote_drafts.release_gpu_if_empty();
        self.brush_engine
            .shrink_pools_if_oversized(&self.device, true);
        self.selection_overlay.release_gpu_if_inactive();
        // Clear compositor intermediates & caches AFTER shrinking brush/selection pools so cached
        // BindGroups never retain Arcs to superseded textures!
        self.compositor.trim_on_idle(&self.device);
        self.compositor.invalidate_all_caches();
        self.tile_pool.release_transient_upload_buffers();
        self.tile_pool.shrink_if_idle(&self.device, 0);
        let _ = crate::gpu_sync::wait_idle(&self.device);
        let _ = self.device.poll(wgpu::PollType::Poll);
        let after = self.total_allocated_vram_bytes();
        self.uma_freed_bytes_since_flush = self
            .uma_freed_bytes_since_flush
            .saturating_add(before.saturating_sub(after));
        self.flush_intel_uma_driver_cache_if_needed(true);
    }

    /// Uploads (or clears) the brush-tip silhouette SDF the GPU cursor draws when
    /// `CursorConfig::use_tip_shape` is set.
    pub fn set_cursor_shape(&mut self, shape: Option<&crate::types::CursorShape>) {
        let Some(shape) = shape else {
            self.cursor_shape = None;
            return;
        };
        let (w, h) = (shape.width, shape.height);
        if w == 0 || h == 0 || w > 1024 || h > 1024 || shape.sdf.len() != (w * h) as usize {
            self.cursor_shape = None;
            return;
        }
        let distances: Vec<f32> = shape.sdf.iter().map(|&q| q as f32 / 16.0).collect();
        let texture = create_cursor_sdf_texture(&self.device, &self.queue, w, h, &distances);
        let bind_group = create_cursor_bind_group(
            &self.device,
            &self.cursor_bgl,
            &self.cursor_uniform_buf,
            &texture,
            &self.cursor_sampler,
        );
        let sanitize = |v: f32| if v.is_finite() { v.clamp(0.05, 1.0) } else { 1.0 };
        self.cursor_shape = Some(CursorShapeGpu {
            _texture: texture,
            bind_group,
            content_scale: [sanitize(shape.content_scale[0]), sanitize(shape.content_scale[1])],
        });
    }

    /// Sets the live cursor rotation (canvas-space degrees) tracked from pointer input.
    pub fn set_cursor_dynamic_angle(&mut self, angle_deg: f32) {
        self.cursor_dynamic_angle_deg = if angle_deg.is_finite() { angle_deg } else { 0.0 };
    }

    /// Configures optional pro GPU cursor features (center dot, crosshair, direction tick).
    pub fn set_cursor_pro_options(&mut self, options: CursorProOptions) {
        self.cursor_pro_options = options;
    }

    pub fn cursor_pro_options(&self) -> CursorProOptions {
        self.cursor_pro_options
    }

    /// Sets or clears the Pull-String / Lazy-Mouse tether anchor point (viewport-local physical px).
    pub fn set_cursor_tether(&mut self, anchor_local_phys: Option<(f32, f32)>) {
        self.cursor_tether_anchor_phys = anchor_local_phys
            .filter(|(x, y)| x.is_finite() && y.is_finite());
    }

    pub fn cursor_tether(&self) -> Option<(f32, f32)> {
        self.cursor_tether_anchor_phys
    }

    /// Builds the cursor uniform block and returns the bind group the cursor pass should use.
    fn prepare_cursor_uniforms(
        &self,
        cursor_cfg: &CursorConfig,
        camera: &CameraState,
        vp_size_phys: [f32; 2],
        center_phys: (f32, f32),
        dpr: f32,
        visible: bool,
    ) -> &wgpu::BindGroup {
        let shape = self
            .cursor_shape
            .as_ref()
            .filter(|_| cursor_cfg.use_tip_shape && !cursor_cfg.is_square);
        let safe_dpr = dpr.max(1.0);
        let diam_css = (cursor_cfg.size * camera.zoom.max(0.01)).max(2.0);
        let shape_cfg = CursorConfig {
            use_tip_shape: shape.is_some(),
            ..*cursor_cfg
        };
        let (w_css, h_css) = cursor_extent_css(&shape_cfg, diam_css);
        let total_angle_rad =
            compute_cursor_total_angle_rad(cursor_cfg, camera, self.cursor_dynamic_angle_deg);

        let mut pro_flags = 0u32;
        if self.cursor_pro_options.show_center_dot {
            pro_flags |= 1u32;
        }
        if self.cursor_pro_options.show_crosshair {
            pro_flags |= 2u32;
        }
        let show_tick = self.cursor_pro_options.show_direction_tick.unwrap_or(
            cursor_cfg.rotation_source != crate::types::CursorRotationSource::None
                && !cursor_cfg.is_square,
        );
        if show_tick {
            pro_flags |= 4u32;
        }
        let tether_anchor = if let Some((tx, ty)) = self.cursor_tether_anchor_phys {
            pro_flags |= 8u32;
            [tx, ty]
        } else {
            [center_phys.0, center_phys.1]
        };

        let uniforms = CursorUniforms {
            viewport_size_phys: vp_size_phys,
            center_phys: [center_phys.0, center_phys.1],
            half_extents_phys: [
                (w_css * 0.5 * safe_dpr).max(1.0),
                (h_css * 0.5 * safe_dpr).max(1.0),
            ],
            angle_rad: total_angle_rad,
            dpr: safe_dpr,
            is_square: u32::from(cursor_cfg.is_square),
            visible: u32::from(visible),
            use_shape: u32::from(shape.is_some()),
            pro_flags,
            flip: [
                if camera.flip_x { -1.0 } else { 1.0 },
                if camera.flip_y { -1.0 } else { 1.0 },
            ],
            shape_content_scale: shape.map_or([1.0, 1.0], |s| s.content_scale),
            tether_anchor_phys: tether_anchor,
            pro_params: [
                self.cursor_pro_options.center_dot_min_radius_css.max(4.0) * safe_dpr,
                4.5 * safe_dpr,
            ],
        };
        self.queue
            .write_buffer(&self.cursor_uniform_buf, 0, bytemuck::bytes_of(&uniforms));
        shape.map_or(&self.cursor_bind_group, |s| &s.bind_group)
    }

    pub fn compositor(&self) -> &WgpuCompositor {
        &self.compositor
    }

    pub fn compositor_mut(&mut self) -> &mut WgpuCompositor {
        &mut self.compositor
    }

    /// Color format of the viewport compositor targets (`Rgba8Unorm` on weak GPUs / 4K).
    pub fn compositor_target_format(&self) -> wgpu::TextureFormat {
        self.compositor.target_format()
    }

    /// Test hook: rebuilds the viewport compositor (and every overlay that renders into its
    /// surfaces) with `format`, so one process can exercise both 8-bit and 16-bit targets.
    #[cfg(test)]
    pub(crate) fn force_compositor_target_format(&mut self, format: wgpu::TextureFormat) {
        if self.compositor.target_format() == format {
            return;
        }
        self.compositor = self.compositor.rebuilt_with_target_format(&self.device, &self.queue, format);
        self.brush_engine.set_viewport_format(format);
        self.transform_engine = GpuTransformEngine::new(&self.device, format);
        self.tool_preview = GpuToolPreviewOverlay::new(&self.device, format);
        self.remote_drafts = RemotePeerDraftManager::new(&self.device, format);
    }

    pub fn set_camera_navigating(&mut self, active: bool) {
        self.compositor.set_camera_navigating(active);
    }

    pub fn stack_cache_stats(&self) -> StackCacheStats {
        self.compositor.stack_cache_stats()
    }

    pub fn invalidate_compositor_cache(&mut self) {
        self.compositor.invalidate_all_caches();
    }

    pub fn set_selection_brush_stroke(&mut self, active: bool) {
        self.brush_engine.set_selection_brush_stroke(active);
    }

    pub fn set_selection_brush_stroke_mode(&mut self, active: bool, erase: bool) {
        self.brush_engine
            .set_selection_brush_stroke_mode(active, erase);
    }

    /// Hands stroke pool pages (and oversized commit/dab staging buffers) back once they have sat
    /// unused for [`crate::brush::sparse_stroke::STROKE_POOL_IDLE_TTL`]. Cheap no-op otherwise;
    /// the engine calls it from its idle tick.
    /// Uploads the brush textures and allocates stroke memory ahead of the first dab.
    pub fn prepare_brush(&mut self, brush: &NativeBrushConfig) {
        self.brush_engine
            .prepare_brush(&self.device, &self.queue, brush);
    }

    pub fn release_idle_stroke_pools(&mut self) -> bool {
        let before = self.total_allocated_vram_bytes();
        if !self
            .brush_engine
            .shrink_pools_if_oversized(&self.device, false)
        {
            return false;
        }
        self.compositor.invalidate_live_stroke_bind_groups();
        self.selection_overlay.clear_live_stroke_bind_group();
        let _ = self.device.poll(wgpu::PollType::Poll);
        let after = self.total_allocated_vram_bytes();
        self.uma_freed_bytes_since_flush = self
            .uma_freed_bytes_since_flush
            .saturating_add(before.saturating_sub(after));
        true
    }

    /// Test hook: VRAM held by the brush engine's stroke pools and staging buffers.
    #[cfg(test)]
    pub(crate) fn stroke_pools_vram_bytes(&self) -> u64 {
        self.brush_engine.stroke_pools_vram_bytes()
    }

    /// Test hook: pretends the stroke pools were last used `by` ago (idle TTL tests).
    #[cfg(test)]
    pub(crate) fn age_stroke_pools_for_test(&mut self, by: std::time::Duration) {
        self.brush_engine.age_stroke_pools_for_test(by);
    }

    pub fn clear_live_stroke(&mut self) {
        let before = self.total_allocated_vram_bytes();
        self.compositor.clear_live_stroke();
        self.selection_overlay.clear_live_stroke_bind_group();
        self.brush_engine.set_selection_brush_stroke(false);
        self.brush_engine.clear_stroke();
        if self
            .brush_engine
            .shrink_pools_if_oversized(&self.device, false)
        {
            self.compositor.invalidate_live_stroke_bind_groups();
            let _ = self.device.poll(wgpu::PollType::Poll);
            let after = self.total_allocated_vram_bytes();
            self.uma_freed_bytes_since_flush = self
                .uma_freed_bytes_since_flush
                .saturating_add(before.saturating_sub(after));
        }
    }

    pub fn brush_engine(&self) -> &GpuBrushEngine {
        &self.brush_engine
    }

    pub fn brush_engine_mut(&mut self) -> &mut GpuBrushEngine {
        &mut self.brush_engine
    }

    /// WASM (TASK-207): drains stroke-commit chunks whose non-blocking `map_async`
    /// readback has resolved. Never blocks; un-ready chunks stay queued for a later
    /// frame. Returns one entry per fully drained commit, in completion order.
    #[cfg(target_arch = "wasm32")]
    pub fn drain_ready_wasm_stroke_commits(
        &mut self,
    ) -> Vec<(u64, Result<Vec<(TileCoord, Vec<u8>, u64)>, String>)> {
        self.brush_engine
            .drain_ready_wasm_chunks(&mut self.tile_pool)
    }

    /// Resolves tip layer count & natural aspect ratio for a brush configuration so
    /// `StrokeDabEmitter` steps and cycles sub-tips accurately.
    pub fn resolve_brush_tip_metrics(&mut self, brush: &NativeBrushConfig) -> (usize, f32) {
        let (_, arr) = self.brush_engine.tip_cache.resolve_tip_set(
            &self.device,
            &self.queue,
            brush.tip_key.as_deref(),
            &brush.sub_tip_keys,
        );
        (arr.layer_count.max(1) as usize, arr.aspect_w_over_h)
    }

    pub fn upload_brush_texture(
        &mut self,
        hash: String,
        kind: BrushTextureKind,
        is_png: bool,
        width: u32,
        height: u32,
        data: Vec<u8>,
    ) -> Result<(), String> {
        if is_png {
            self.brush_engine
                .upload_texture_png(&self.device, &self.queue, hash, kind, &data)?;
            Ok(())
        } else {
            self.brush_engine.upload_texture_rgba8(
                &self.device,
                &self.queue,
                hash,
                kind,
                width,
                height,
                data,
            )
        }
    }

    pub fn take_brush_texture_cpu_cache(&mut self) -> crate::brush::TipCpuCacheSnapshot {
        self.brush_engine.tip_cache.take_cpu_cache()
    }

    pub fn restore_brush_texture_cpu_cache(
        &mut self,
        snapshot: crate::brush::TipCpuCacheSnapshot,
    ) {
        self.brush_engine
            .tip_cache
            .restore_cpu_cache(&self.device, &self.queue, snapshot);
    }

    pub fn begin_gpu_stroke(
        &mut self,
        doc_width: u32,
        doc_height: u32,
        mono_1bit: bool,
        brush: NativeBrushConfig,
        stroke_rand_offset: [f32; 2],
    ) {
        if self
            .brush_engine
            .release_inactive_natural_paint_pools(&self.device)
        {
            self.compositor.invalidate_live_stroke_bind_groups();
        }
        self.brush_engine.begin_stroke(
            doc_width,
            doc_height,
            mono_1bit,
            brush,
            stroke_rand_offset,
        );
    }

    pub fn touched_stroke_coords(&self) -> Vec<TileCoord> {
        self.brush_engine.touched_tile_coords()
    }

    pub fn stamp_gpu_stroke_dabs(
        &mut self,
        primary_dabs: &[GpuBrushDab],
        secondary_dabs: &[GpuBrushDab],
    ) -> Vec<TileCoord> {
        self.brush_engine
            .stamp_dabs(&self.device, &self.queue, primary_dabs, secondary_dabs)
    }

    /// Commits all touched sparse GPU stroke tiles directly into `GpuTilePool` LOD 0 slots
    /// and returns packed RGBA8 bytes for `SparseLayerGrid` + CoW Undo.
    #[allow(clippy::too_many_arguments)]
    pub fn commit_gpu_stroke_to_layer(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        layer_grid: &SparseLayerGrid,
        scratch: Option<&dyn ScratchBackend>,
        alpha_locked: bool,
        mono_layer: bool,
    ) -> Result<CommittedTileBatch, String> {
        self.tile_pool.begin_frame();
        let res = self.brush_engine.commit_to_layer_pool(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc_id,
            layer_id,
            layer_grid,
            scratch,
            alpha_locked,
            mono_layer,
        );
        if let Ok(batch) = &res {
            self.note_committed_stroke_area(doc_id, layer_id, batch);
        }
        self.escalate_gpu_wait_failure(res)
    }

    /// Lets the next frame re-composite only the committed stroke's area (see
    /// `WgpuCompositor::note_committed_stroke`) instead of re-rendering the whole active layer.
    fn note_committed_stroke_area(&mut self, doc_id: &str, layer_id: &str, batch: &CommittedTileBatch) {
        let r = batch.dirty_rect;
        let bounds = crate::compositor::DocBounds {
            min_x: r.x,
            min_y: r.y,
            max_x: r.x.saturating_add(r.width as i32),
            max_y: r.y.saturating_add(r.height as i32),
        };
        self.compositor.note_committed_stroke(doc_id, layer_id, bounds);
    }

    /// A commit readback that timed out or lost its GPU wait means the device is hung (e.g. a
    /// TDR): flag it so the engine loop runs device-lost recovery instead of carrying on with a
    /// device that will fail every later submission too.
    fn escalate_gpu_wait_failure<T>(&self, res: Result<T, String>) -> Result<T, String> {
        if let Err(err) = &res {
            if crate::gpu_sync::is_gpu_wait_failure(err) {
                self.mark_device_error(&format!("GPU stroke commit stalled: {err}"));
            }
        }
        res
    }

    #[allow(clippy::too_many_arguments)]
    pub fn commit_gpu_stroke_to_layer_with_selection(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        layer_grid: &SparseLayerGrid,
        selection: Option<&crate::selection::SparseSelectionMask>,
        scratch: Option<&dyn ScratchBackend>,
        alpha_locked: bool,
        mono_layer: bool,
    ) -> Result<CommittedTileBatch, String> {
        self.tile_pool.begin_frame();
        self.selection_overlay
            .sync_from_mask(&self.device, &self.queue, selection);
        let res = self.brush_engine.commit_to_layer_pool_with_selection(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc_id,
            layer_id,
            layer_grid,
            scratch,
            alpha_locked,
            mono_layer,
            Some(&self.selection_overlay),
        );
        if let Ok(batch) = &res {
            self.note_committed_stroke_area(doc_id, layer_id, batch);
        }
        self.escalate_gpu_wait_failure(res)
    }

    pub fn readback_stroke_alpha_tiles(&mut self) -> Result<Vec<(TileCoord, Vec<u8>)>, String> {
        self.tile_pool.begin_frame();
        self.brush_engine
            .readback_stroke_alpha_tiles(&self.device, &self.queue, &mut self.tile_pool)
    }

    // ========================================================================
    // Phase 6 GPU Liquify, 5-Mode Transform/Warp, Tool Preview & Collab Drafts
    // ========================================================================

    pub fn liquify_begin(
        &mut self,
        doc: &Document,
        multi_layer: bool,
        explicit_layer_ids: Option<&[String]>,
    ) -> Result<Vec<String>, String> {
        self.liquify_engine
            .begin_session(&self.device, doc, multi_layer, explicit_layer_ids)
    }

    pub fn liquify_step(
        &mut self,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        step: LiquifyStepParams,
    ) -> Result<RectI32, String> {
        self.tile_pool.begin_frame();
        self.selection_overlay
            .sync_from_mask(&self.device, &self.queue, doc.selection.as_ref());
        self.liquify_engine.apply_step(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc,
            scratch,
            Some(&self.selection_overlay),
            step,
        )
    }

    pub fn liquify_commit(
        &mut self,
        doc: &mut Document,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(Vec<String>, RectI32), String> {
        self.tile_pool.begin_frame();
        let res = self.liquify_engine.commit_session(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc,
            scratch,
        );
        self.compositor.invalidate_all_caches();
        res
    }

    pub fn liquify_cancel(&mut self) {
        self.liquify_engine.cancel_session();
        self.compositor.invalidate_all_caches();
    }

    pub fn liquify_engine(&self) -> &GpuLiquifyEngine {
        &self.liquify_engine
    }

    pub fn transform_begin(
        &mut self,
        doc: &mut Document,
        mode: TransformMode,
        explicit_layer_ids: Option<&[String]>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<TransformSessionSnapshot, String> {
        self.transform_begin_with_options(doc, mode, explicit_layer_ids, false, scratch)
    }

    pub fn transform_begin_with_options(
        &mut self,
        doc: &mut Document,
        mode: TransformMode,
        explicit_layer_ids: Option<&[String]>,
        ignore_selection: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<TransformSessionSnapshot, String> {
        let snap = self.transform_engine.begin_session_with_options(
            &self.device,
            &self.queue,
            doc,
            mode,
            explicit_layer_ids,
            ignore_selection,
            scratch,
        )?;
        self.compositor.invalidate_all_caches();
        Ok(snap)
    }

    pub fn transform_update(
        &mut self,
        payload: TransformUpdatePayload,
    ) -> Result<TransformSessionSnapshot, String> {
        self.transform_engine.update_state(payload)
    }

    pub fn transform_switch_mode(
        &mut self,
        next_mode: TransformMode,
    ) -> Result<TransformSessionSnapshot, String> {
        self.transform_engine
            .switch_mode(&self.device, &self.queue, next_mode)
    }

    pub fn transform_commit(
        &mut self,
        doc: &mut Document,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<TransformCommitResult, String> {
        let res = self.transform_engine.commit_session(doc, scratch)?;
        self.compositor.invalidate_all_caches();
        Ok(res)
    }

    pub fn transform_cancel(&mut self, doc: Option<&mut Document>) {
        self.transform_engine.cancel_session(doc);
        self.compositor.invalidate_all_caches();
    }

    pub fn transform_engine(&self) -> &GpuTransformEngine {
        &self.transform_engine
    }

    pub fn set_tool_preview_rgba8(
        &mut self,
        rect: RectI32,
        rgba: &[u8],
        opacity: f32,
        replaced_layer_id: Option<String>,
    ) {
        self.tool_preview.set_rgba8_preview(
            &self.device,
            &self.queue,
            rect,
            rgba,
            opacity,
            replaced_layer_id,
        );
        self.compositor.invalidate_all_caches();
    }

    pub fn clear_tool_preview(&mut self) {
        if self.tool_preview.is_active() {
            self.tool_preview.clear();
            self.compositor.invalidate_all_caches();
        }
    }

    pub fn remote_stroke_start(&mut self, params: RemoteStrokeStartParams) {
        self.remote_drafts.start_stroke(params);
    }

    pub fn remote_stroke_chunk(
        &mut self,
        peer_id: &str,
        stroke_id: &str,
        points: &[RemoteStrokePoint],
    ) {
        // Brush tip from the shared tip cache (uploaded by the frontend from the peer's
        // brush assets); unknown keys fall back to the antialiased ellipse.
        let tip_key = self.remote_drafts.session_tip_hash(peer_id, stroke_id);
        let tip = match tip_key.as_deref() {
            Some(key) => {
                let (textured, arr) = self.brush_engine.tip_cache.resolve_tip_set(
                    &self.device,
                    &self.queue,
                    Some(key),
                    &[],
                );
                textured.then(|| crate::collab::DraftTip {
                    view: &arr.view,
                    mode: arr.tip_mode(),
                    aspect_w_over_h: arr.aspect_w_over_h,
                })
            }
            None => None,
        };
        self.remote_drafts
            .push_chunk(&self.device, &self.queue, peer_id, stroke_id, points, tip);
    }

    pub fn remote_stroke_finish(&mut self, peer_id: &str, stroke_id: &str) {
        self.remote_drafts.finish_stroke(peer_id, stroke_id);
    }

    pub fn remote_stroke_dispose(&mut self, peer_id: &str, stroke_id: &str) {
        self.remote_drafts.dispose_stroke(peer_id, stroke_id);
    }

    pub fn remote_peer_dispose(&mut self, peer_id: &str) {
        self.remote_drafts.dispose_peer(peer_id);
    }

    /// Drops every draft painted on `layer_id` (layer deleted / cleared).
    pub fn remote_layer_dispose(&mut self, layer_id: &str) {
        self.remote_drafts.dispose_layer(layer_id);
    }

    /// Drops the drafts of strokes whose committed tiles were just applied (handoff).
    pub fn remote_strokes_handoff(&mut self, strokes: &[(String, String)]) {
        self.remote_drafts.hand_off(strokes);
    }

    pub fn remote_drafts_clear_all(&mut self) {
        self.remote_drafts.clear_all();
    }

    pub fn remote_drafts(&self) -> &RemotePeerDraftManager {
        &self.remote_drafts
    }

    // ========================================================================
    // Phase 5 Natural Paint, Ribbon, Impasto, Mask & Preview GPU Forwarding
    // ========================================================================

    pub fn resolve_ribbon_tip_dims(&mut self, brush: &NativeBrushConfig) -> (u32, u32, usize) {
        self.brush_engine
            .resolve_tip_dims(&self.device, &self.queue, brush)
    }

    pub fn stamp_gpu_ribbon_vertices(
        &mut self,
        primary_verts: &[RibbonVertex],
        secondary_verts: &[RibbonVertex],
        clear_existing: bool,
    ) -> Vec<TileCoord> {
        self.brush_engine.stamp_ribbon_vertices(
            &self.device,
            &self.queue,
            primary_verts,
            secondary_verts,
            clear_existing,
        )
    }

    pub fn begin_natural_paint_stroke(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        doc_width: u32,
        doc_height: u32,
        brush: NativeBrushConfig,
    ) {
        if self.brush_engine.release_inactive_stamp_pools(&self.device) {
            self.compositor.invalidate_live_stroke_bind_groups();
        }
        self.brush_engine.begin_natural_paint_stroke(
            &self.device,
            &self.queue,
            doc_id,
            layer_id,
            doc_width,
            doc_height,
            brush,
        );
    }

    #[allow(clippy::type_complexity)]
    pub fn dispatch_natural_paint_capsules(
        &mut self,
        doc: &Document,
        active_layer: &LayerNode,
        capsules: &[GpuBristleCapsule],
        scratch: Option<&dyn ScratchBackend>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        self.tile_pool.begin_frame();
        self.selection_overlay
            .sync_from_mask(&self.device, &self.queue, doc.selection.as_ref());
        self.brush_engine.dispatch_natural_paint_capsules_with_selection(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc,
            active_layer,
            capsules,
            scratch,
            Some(&self.selection_overlay),
        )
    }

    #[inline]
    pub fn set_natural_paint_stroke_rand_offset(&mut self, offset: [f32; 2]) {
        self.brush_engine
            .set_natural_paint_stroke_rand_offset(offset);
    }

    #[allow(clippy::type_complexity)]
    pub fn dispatch_color_mixing_dabs(
        &mut self,
        doc: &Document,
        active_layer: &LayerNode,
        dabs: &[GpuBrushDab],
        scratch: Option<&dyn ScratchBackend>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        self.dispatch_color_mixing_dabs_with_secondary(doc, active_layer, dabs, &[], scratch)
    }

    #[allow(clippy::type_complexity)]
    pub fn dispatch_color_mixing_dabs_with_secondary(
        &mut self,
        doc: &Document,
        active_layer: &LayerNode,
        dabs: &[GpuBrushDab],
        secondary_dabs: &[GpuBrushDab],
        scratch: Option<&dyn ScratchBackend>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        // D: compute shader dispatches counter (for WASM debugging)
        self.compute_dispatches.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.tile_pool.begin_frame();
        self.selection_overlay
            .sync_from_mask(&self.device, &self.queue, doc.selection.as_ref());
        self.brush_engine
            .dispatch_color_mixing_dabs_with_dual_and_selection(
                &self.device,
                &self.queue,
                &mut self.tile_pool,
                doc,
                active_layer,
                dabs,
                secondary_dabs,
                scratch,
                Some(&self.selection_overlay),
            )
    }

    pub fn commit_natural_paint_to_layer(
        &mut self,
    ) -> Result<CommittedNaturalPaintBatch, String> {
        let before = self.total_allocated_vram_bytes();
        self.tile_pool.begin_frame();
        let res = self.brush_engine
            .commit_natural_paint_to_layer(&self.device, &self.queue, &mut self.tile_pool);
        if self
            .brush_engine
            .shrink_pools_if_oversized(&self.device, false)
        {
            self.compositor.invalidate_live_stroke_bind_groups();
            let _ = self.device.poll(wgpu::PollType::Poll);
            let after = self.total_allocated_vram_bytes();
            self.uma_freed_bytes_since_flush = self
                .uma_freed_bytes_since_flush
                .saturating_add(before.saturating_sub(after));
        }
        res
    }

    /// TASK-208 follow-up: begins a NaturalPaint pen-up commit (native: blocking; wasm32:
    /// async readback state machine — completed by [`Self::drain_natural_paint_commits`]).
    pub fn commit_natural_paint_to_layer_async(
        &mut self,
    ) -> Result<NaturalPaintCommitBegin, String> {
        let before = self.total_allocated_vram_bytes();
        self.tile_pool.begin_frame();
        let res = self.brush_engine.commit_natural_paint_to_layer_async(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
        );
        if self
            .brush_engine
            .shrink_pools_if_oversized(&self.device, false)
        {
            self.compositor.invalidate_live_stroke_bind_groups();
            let _ = self.device.poll(wgpu::PollType::Poll);
            let after = self.total_allocated_vram_bytes();
            self.uma_freed_bytes_since_flush = self
                .uma_freed_bytes_since_flush
                .saturating_add(before.saturating_sub(after));
        }
        res
    }

    /// WASM (TASK-208 follow-up): drains deferred NaturalPaint commits whose readback
    /// resolved (non-blocking — unresolved chunks stay queued for a later frame).
    #[cfg(target_arch = "wasm32")]
    pub fn drain_natural_paint_commits(
        &mut self,
    ) -> Vec<(u64, Result<CommittedNaturalPaintBatch, String>)> {
        self.tile_pool.begin_frame();
        let res = self.brush_engine.drain_natural_paint_commits(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
        );
        if self
            .brush_engine
            .shrink_pools_if_oversized(&self.device, false)
        {
            self.compositor.invalidate_live_stroke_bind_groups();
            let _ = self.device.poll(wgpu::PollType::Poll);
        }
        res
    }

    pub fn clean_dirty_brush(&mut self, preset_key: Option<&str>) {
        self.brush_engine.clean_dirty_brush(preset_key);
    }

    /// Renders an authentic GPU S-curve brush preview (`width × height`, straight RGBA8) using
    /// the exact same native DX12 brush engine (Stamp, Ribbon, BristleRibbon, Impasto, Dual Brush,
    /// Color Mixing, Paper Grain, Wet Edge)!
    pub fn render_brush_preview_rgba8(
        &mut self,
        brush: &NativeBrushConfig,
        width: u32,
        height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let w = width.clamp(32, 1024);
        let h = height.clamp(16, 512);
        let mut preview_brush = brush.clone();
        // Clamp preview brush diameter gracefully so huge 250px brushes fit cleanly inside the card!
        let max_prev_size = (h as f32 * 0.56).max(6.0);
        if preview_brush.size > max_prev_size {
            preview_brush.size = max_prev_size;
        }
        // Brushes keep the ink colour the UI sent: it is the theme's text colour, so strokes stay
        // readable on light and dark cards. Erasers get a neutral grey that works on both.
        if preview_brush.is_effective_eraser() {
            preview_brush.is_eraser = false;
            preview_brush.is_transparent_ink = false;
            preview_brush.brush_combine_mode = crate::brush::CspBrushCombineMode::Normal;
            preview_brush.fg_color = [0.42, 0.45, 0.52];
        }
        // Always clean preview brush state and use a dedicated ephemeral preset key
        preview_brush.preset_key = Some("__preview__".to_string());
        if let Some(ref mut np) = preview_brush.natural_paint {
            np.auto_clean = true;
        }

        // Build an ephemeral 1-layer Rust Document for the S-curve preview
        let mut doc = Document::new_blank(
            "__brush_preview_doc__",
            "Brush Preview",
            CanvasDimensions {
                width: w,
                height: h,
                dpi: 72,
            },
            CanvasColorMode::Color,
            "transparent",
            60.0,
            1,
        );
        // Remove solid white background so preview PNG has clean alpha transparency
        doc.layers.retain(|l| !Document::is_background_layer_id(&l.meta.id));
        if doc.layers.is_empty() {
            let _ = doc.add_layer(
                crate::document::LayerNodeMeta::new_raster("preview-layer", "Preview"),
                None,
                true,
                false,
            );
        }
        let doc_id = doc.id.clone();
        let layer_id = doc.layers[0].meta.id.clone();
        doc.active_layer_id = Some(layer_id.clone());

        // Pure blenders (smudge / chalk blender / tortillon / sfumato mop with amountOfPaint < 0.08)
        // carry little or no fresh paint of their own, so stroking an empty transparent layer yields
        // blank alpha. Seed a clean two-tone tapered pigment ribbon across the card center first so
        // the S-curve visibly demonstrates the brush's exact smear, Gaussian soften, or chalk tooth!
        let is_pure_blender = (preview_brush.is_color_mixing_stamp_brush()
            && preview_brush.amount_of_paint < 0.08)
            || (preview_brush.is_natural_paint_brush()
                && (preview_brush.mixing_mode == crate::brush::NaturalMixingMode::Smear
                    || preview_brush.amount_of_paint < 0.08));
        if is_pure_blender {
            let mut swab = vec![0u8; (w as usize) * (h as usize) * 4];
            let pad_swab_x = (w as f32 * 0.12).max(8.0);
            let span_swab_x = (w as f32 - pad_swab_x * 2.0).max(8.0);
            let mid_swab_y = h as f32 * 0.5;
            let wave_amp = (h as f32 * 0.14).max(2.0);
            let sigma_y = (h as f32 * 0.20).max(3.5);
            // Dark ink means a light card: the pale half of the ribbon would vanish on it.
            let [ink_r, ink_g, ink_b] = preview_brush.fg_color;
            let light_card = ink_r * 0.2126 + ink_g * 0.7152 + ink_b * 0.0722 < 0.5;
            let (warm, cool) = if light_card {
                ([0.72_f32, 0.48, 0.28], [0.22_f32, 0.30, 0.48])
            } else {
                ([0.96_f32, 0.93, 0.88], [0.34_f32, 0.42, 0.56])
            };
            let smooth01 = |e0: f32, e1: f32, x: f32| -> f32 {
                let t = ((x - e0) / (e1 - e0).max(1e-5)).clamp(0.0, 1.0);
                t * t * (3.0 - 2.0 * t)
            };
            for py in 0..h {
                let fy = py as f32 + 0.5;
                for px in 0..w {
                    let fx = px as f32 + 0.5;
                    let u = (fx - pad_swab_x) / span_swab_x;
                    if u <= -0.04 || u >= 1.04 {
                        continue;
                    }
                    // Soft organic tapered cloud counter-waving across the blender S-curve
                    // (zero boxy horizontal bar edges!)
                    let cy = mid_swab_y + (u * std::f32::consts::TAU).sin() * wave_amp;
                    let dy = (fy - cy) / sigma_y;
                    let vy = (-dy * dy * 1.15).exp();
                    let vx = smooth01(0.0, 0.22, u) * (1.0 - smooth01(0.78, 1.0, u));
                    let a = (vx * vy * 0.90).clamp(0.0, 1.0);
                    if a <= 0.008 {
                        continue;
                    }
                    // High-contrast two-tone pigment seam (warm <-> cool slate blue)
                    // sliced cleanly by the S-curve so chalk tooth drag, Gaussian sfumato melt,
                    // and directional bristle smears read immediately on the brush card!
                    let slant = u + (fy - mid_swab_y) / (w as f32).max(1.0) * 0.45;
                    let right_side = smooth01(0.45, 0.51, slant);
                    let r = warm[0] + (cool[0] - warm[0]) * right_side;
                    let g = warm[1] + (cool[1] - warm[1]) * right_side;
                    let b = warm[2] + (cool[2] - warm[2]) * right_side;
                    let off = ((py * w + px) * 4) as usize;
                    swab[off] = (r * 255.0 + 0.5) as u8;
                    swab[off + 1] = (g * 255.0 + 0.5) as u8;
                    swab[off + 2] = (b * 255.0 + 0.5) as u8;
                    swab[off + 3] = (a * 255.0 + 0.5) as u8;
                }
            }
            if let Some(layer) = doc.layer_mut(&layer_id) {
                let _ = layer.grid.write_rgba8_rect(
                    &swab,
                    RectI32::new(0, 0, w, h),
                    128,
                    None,
                );
            }
        }

        // Generate smooth pressure-tapered S-curve points across the preview strip,
        // honoring the pen's custom pressure sensitivity (curve, gamma, input range, min size).
        let preview_pressure_lut = preview_brush
            .effective_pressure_curve()
            .map(crate::stroke::CompiledCurveLut::compile);
        let steps = 48usize;
        let pad_x = (w as f32 * 0.10).max(8.0);
        let span_x = (w as f32 - pad_x * 2.0).max(16.0);
        let mid_y = h as f32 * 0.5;
        let amp_y = (h as f32 * 0.28).max(4.0);
        let mut pts = Vec::with_capacity(steps + 1);
        for i in 0..=steps {
            let t = i as f32 / steps as f32;
            let x = pad_x + span_x * t;
            let y = mid_y - (t * std::f32::consts::TAU).sin() * amp_y;
            let raw_p = (t * std::f32::consts::PI)
                .sin()
                .max(0.0)
                .powf(0.65)
                .clamp(0.08, 1.0);
            let cal_p = crate::stroke::apply_pen_pressure_input_calibration(
                raw_p,
                preview_brush.pressure_input_min,
                preview_brush.pressure_input_max,
                preview_brush.pressure_curve_gamma,
            );
            let width = crate::stroke::calculate_stroke_width(
                cal_p,
                preview_brush.size,
                preview_brush.use_pressure,
                preview_brush.min_size_factor,
                1.0,
                preview_pressure_lut.as_ref(),
            );
            pts.push(StrokePoint {
                x: x as f64,
                y: y as f64,
                pressure: cal_p,
                width,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                velocity: 0.4,
                timestamp_ms: i as f64 * 4.0,
                is_corner: false,
            });
        }

        // Save any active stroke state? Preview only runs when user opens Brush Library (no active stroke).
        let was_active = self.brush_engine.is_active();
        if was_active {
            return Err("Cannot render brush preview during active stroke".to_string());
        }

        // TASK-208 follow-up audit: the NaturalPaint and color-mixing stamp previews
        // commit tile readback synchronously — on wasm32 that wait panics
        // (`map_async` callbacks cannot fire mid-call, so the `gpu_sync` fail-fast
        // guard trips). Fail gracefully before any GPU work: `renderNativeScratchpadPreview`
        // catches the error and the UI falls back to its 2D canvas replay preview.
        #[cfg(target_arch = "wasm32")]
        if preview_brush.is_natural_paint_brush() || preview_brush.is_color_mixing_stamp_brush() {
            return Err(
                "natural paint / color-mixing brush preview requires synchronous GPU readback; not available on the web engine (2D fallback)"
                    .to_string(),
            );
        }

        // Guaranteed cleanup scope: even if any `?` step fails mid-preview, always reset live
        // stroke state, invalidate ephemeral preview tiles, and clean the preview brush reservoir!
        let res = (|| -> Result<(u32, u32, Vec<u8>), String> {
            if preview_brush.is_natural_paint_brush() {
                let mut sim = BristleRibbonSimulator::new(&preview_brush, 0x51A0_1234);
                let mut caps = Vec::with_capacity(512);
                sim.step_points(&pts, &preview_brush, &mut caps);
                self.begin_natural_paint_stroke(&doc.id, &layer_id, w, h, preview_brush.clone());
                if let Some(layer) = doc.layer(&layer_id).cloned() {
                    let _ = self.dispatch_natural_paint_capsules(&doc, &layer, &caps, None);
                }
                let batch = self.commit_natural_paint_to_layer()?;
                if let Some(layer) = doc.layer_mut(&layer_id) {
                    let empty_snap = HashMap::new();
                    let _ = layer
                        .grid
                        .apply_gpu_committed_tiles(&layer_id, batch.color_tiles, &empty_snap, 128);
                    if !batch.impasto_tiles.is_empty() {
                        let _ = layer.grid.apply_gpu_committed_impasto_tiles(
                            &layer_id,
                            batch.impasto_tiles,
                            &empty_snap,
                        );
                        layer.meta.impasto_light = preview_brush.impasto_layer_light();
                    }
                }
            } else if preview_brush.is_ribbon_brush() {
                let (tw, th, sub_c) = self.resolve_ribbon_tip_dims(&preview_brush);
                let mut rb = RibbonMeshBuilder::new(tw, th, sub_c, 0x51A0_5678);
                let mut verts = Vec::with_capacity(512);
                rb.push_points(&pts, &preview_brush, &mut verts);
                rb.finish(&preview_brush, &mut verts);
                self.begin_gpu_stroke(w, h, false, preview_brush.clone(), [0.0, 0.0]);
                let _ = self.stamp_gpu_ribbon_vertices(&verts, &[], false);
                if let Some(layer) = doc.layer_mut(&layer_id) {
                    let batch = self.commit_gpu_stroke_to_layer(
                        &doc_id,
                        &layer_id,
                        &layer.grid,
                        None,
                        false,
                        false,
                    )?;
                    let empty_snap = HashMap::new();
                    let _ = layer
                        .grid
                        .apply_gpu_committed_tiles(&layer_id, batch.tiles, &empty_snap, 128);
                }
                self.clear_live_stroke();
            } else if preview_brush.is_color_mixing_stamp_brush() {
                let metrics = self.resolve_brush_tip_metrics(&preview_brush);
                let mut emitter = StrokeDabEmitter::new(preview_brush.clone(), 0x51A0_9999, metrics.0, metrics.1);
                let mut sec_emitter = preview_brush.build_secondary_brush_config().map(|sc| {
                    let sm = self.resolve_brush_tip_metrics(&sc);
                    StrokeDabEmitter::new(sc, 0x51A0_AAAA, sm.0, sm.1)
                });
                let segs = polyline_to_bezier_segments(&pts, 0.0);
                let mut dabs = Vec::with_capacity(256);
                let mut s_dabs = Vec::with_capacity(256);
                emitter.emit_initial_point(&pts[0], None, 0.0, &mut dabs);
                if let Some(ref mut se) = sec_emitter {
                    se.emit_initial_point(&pts[0], None, 0.0, &mut s_dabs);
                }
                for seg in &segs {
                    emitter.emit_segment(seg, None, 0.0, &mut dabs);
                    if let Some(ref mut se) = sec_emitter {
                        se.emit_segment(seg, None, 0.0, &mut s_dabs);
                    }
                }
                self.begin_natural_paint_stroke(&doc.id, &layer_id, w, h, preview_brush.clone());
                self.set_natural_paint_stroke_rand_offset(emitter.stroke_grain_offset);
                if let Some(layer) = doc.layer(&layer_id).cloned() {
                    let _ = self.dispatch_color_mixing_dabs_with_secondary(
                        &doc, &layer, &dabs, &s_dabs, None,
                    );
                }
                let batch = self.commit_natural_paint_to_layer()?;
                if let Some(layer) = doc.layer_mut(&layer_id) {
                    let empty_snap = HashMap::new();
                    let _ = layer
                        .grid
                        .apply_gpu_committed_tiles(&layer_id, batch.color_tiles, &empty_snap, 128);
                }
            } else {
                let metrics = self.resolve_brush_tip_metrics(&preview_brush);
                let mut emitter = StrokeDabEmitter::new(preview_brush.clone(), 0x51A0_7777, metrics.0, metrics.1);
                let mut sec_emitter = preview_brush.build_secondary_brush_config().map(|sc| {
                    let sm = self.resolve_brush_tip_metrics(&sc);
                    StrokeDabEmitter::new(sc, 0x51A0_8888, sm.0, sm.1)
                });
                let segs = polyline_to_bezier_segments(&pts, 0.0);
                let mut p_dabs = Vec::with_capacity(256);
                let mut s_dabs = Vec::with_capacity(256);
                emitter.emit_initial_point(&pts[0], None, 0.0, &mut p_dabs);
                if let Some(ref mut se) = sec_emitter {
                    se.emit_initial_point(&pts[0], None, 0.0, &mut s_dabs);
                }
                for seg in &segs {
                    emitter.emit_segment(seg, None, 0.0, &mut p_dabs);
                    if let Some(ref mut se) = sec_emitter {
                        se.emit_segment(seg, None, 0.0, &mut s_dabs);
                    }
                }
                self.begin_gpu_stroke(w, h, false, preview_brush.clone(), emitter.stroke_grain_offset);
                let _ = self.stamp_gpu_stroke_dabs(&p_dabs, &s_dabs);
                if let Some(layer) = doc.layer_mut(&layer_id) {
                    let batch = self.commit_gpu_stroke_to_layer(
                        &doc_id,
                        &layer_id,
                        &layer.grid,
                        None,
                        false,
                        false,
                    )?;
                    let empty_snap = HashMap::new();
                    let _ = layer
                        .grid
                        .apply_gpu_committed_tiles(&layer_id, batch.tiles, &empty_snap, 128);
                }
                self.clear_live_stroke();
            }

            // Flatten preview document on DX12 (including live Impasto 3D relief lighting!)
            let opts = FlattenOptions {
                fill_white_background: false,
                show_checkerboard: false,
                ..Default::default()
            };
            self.render_document_flattened(&doc, None, &opts)
        })();

        self.clear_live_stroke();
        self.tile_pool.invalidate_document(&doc_id);
        self.compositor.invalidate_document(&doc_id);
        self.clean_dirty_brush(Some("__preview__"));
        res
    }

    /// Re-renders user-drawn Brush Studio scratchpad strokes on DX12 with the live-edited
    /// [`NativeBrushConfig`] (full fidelity for Size, Pressure Curve, Stabilization, Taper,
    /// Dual Brush, Grain/Texture, Natural Paint Bristles, Color Mixing, Wet Edge, and Impasto).
    pub fn render_scratchpad_preview_rgba8(
        &mut self,
        brush: &NativeBrushConfig,
        strokes: &[crate::types::ScratchpadStrokeInput],
        width: u32,
        height: u32,
        global_pressure_curve: &crate::stroke::GlobalPressureCurve,
        global_pressure_lut: Option<&crate::stroke::CompiledCurveLut>,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let w = width.clamp(32, 1024);
        let h = height.clamp(32, 1024);

        if strokes.is_empty() {
            return Ok((w, h, vec![0u8; (w as usize) * (h as usize) * 4]));
        }

        if self.brush_engine.is_active() {
            return Err("Cannot render scratchpad preview during active stroke".to_string());
        }

        let mut doc = Document::new_blank(
            "__studio_scratchpad_doc__",
            "Brush Studio Scratchpad",
            CanvasDimensions {
                width: w,
                height: h,
                dpi: 72,
            },
            CanvasColorMode::Color,
            "transparent",
            60.0,
            1,
        );
        doc.layers
            .retain(|l| !Document::is_background_layer_id(&l.meta.id));
        if doc.layers.is_empty() {
            let _ = doc.add_layer(
                crate::document::LayerNodeMeta::new_raster("scratchpad-layer", "Scratchpad"),
                None,
                true,
                false,
            );
        }
        let doc_id = doc.id.clone();
        let layer_id = doc.layers[0].meta.id.clone();
        doc.active_layer_id = Some(layer_id.clone());

        let brush_pressure_lut = brush
            .effective_pressure_curve()
            .map(crate::stroke::CompiledCurveLut::compile);

        // Reset ephemeral dirty brush state before replaying the scratchpad sequence
        self.clean_dirty_brush(Some("__studio_scratchpad__"));

        // Guaranteed cleanup scope so any `?` early return always clears live stroke state,
        // invalidates ephemeral scratchpad GPU tiles, and cleans the scratchpad brush reservoir!
        let res = (|| -> Result<(u32, u32, Vec<u8>), String> {
            for (stroke_idx, stroke_in) in strokes.iter().enumerate() {
                if stroke_in.points.is_empty() {
                    continue;
                }
                let mut preview_brush = brush.clone();
                preview_brush.size = preview_brush.size.clamp(0.5, 220.0);
                if preview_brush.is_effective_eraser() {
                    preview_brush.is_eraser = false;
                    preview_brush.is_transparent_ink = false;
                    preview_brush.brush_combine_mode = crate::brush::CspBrushCombineMode::Normal;
                }
                preview_brush.fg_color = [
                    stroke_in.color[0].clamp(0.0, 1.0),
                    stroke_in.color[1].clamp(0.0, 1.0),
                    stroke_in.color[2].clamp(0.0, 1.0),
                ];
                preview_brush.preset_key = Some("__studio_scratchpad__".to_string());

                let pipe_cfg = crate::stroke::StrokePipelineConfig {
                    base_size: preview_brush.size,
                    min_size_factor: preview_brush.min_size_factor,
                    use_pressure: preview_brush.use_pressure,
                    pressure_curve_gamma: preview_brush.pressure_curve_gamma,
                    brush_pressure_lut: brush_pressure_lut.clone(),
                    pressure_smoothing: preview_brush.pressure_smoothing,
                    pressure_input_min: preview_brush.pressure_input_min,
                    pressure_input_max: preview_brush.pressure_input_max,
                    ignore_global_pressure_curve: preview_brush.ignore_global_pressure_curve,
                    global_pressure_curve: global_pressure_curve.clone(),
                    global_pressure_lut: global_pressure_lut.cloned(),
                    stabilization: preview_brush.stabilization,
                    sharp_corners: preview_brush.sharp_corners,
                    post_correction: preview_brush.post_correction,
                    smoothing: preview_brush.smoothing,
                    enable_flick_taper: preview_brush.enable_flick_taper,
                    natural_pressure_tips: preview_brush.natural_pressure_tips(),
                    zoom: 1.0,
                    straight_ruler: None,
                    perspective_ruler: None,
                };

                let mut pipeline = crate::stroke::NativeStrokePipeline::new();
                let first = stroke_in.points[0];
                let first_ts = if first.timestamp_ms.is_finite() && first.timestamp_ms > 0.0 {
                    first.timestamp_ms
                } else {
                    0.0
                };
                let _ = pipeline.begin(
                    first.x as f64,
                    first.y as f64,
                    first.pressure,
                    first.tilt_x,
                    first.tilt_y,
                    first.twist,
                    first_ts,
                    false,
                    None,
                    pipe_cfg,
                );
                let mut last_ts = first_ts;
                for (pt_idx, pt) in stroke_in.points.iter().enumerate().skip(1) {
                    let ts = if pt.timestamp_ms.is_finite() && pt.timestamp_ms > last_ts {
                        pt.timestamp_ms
                    } else {
                        last_ts + 4.0 + (pt_idx as f64) * 0.001
                    };
                    last_ts = ts;
                    let _ = pipeline.push_move(
                        pt.x as f64,
                        pt.y as f64,
                        pt.pressure,
                        pt.tilt_x,
                        pt.tilt_y,
                        pt.twist,
                        ts,
                        false,
                    );
                }
                let end_step = pipeline.end(last_ts + 4.0);
                let pts = end_step
                    .finalized_points
                    .unwrap_or_else(|| pipeline.committed_points().to_vec());
                if pts.is_empty() {
                    continue;
                }

                let total_len: f64 = pts
                    .windows(2)
                    .map(|win| (win[1].x - win[0].x).hypot(win[1].y - win[0].y))
                    .sum();
                let exit_vel = pts.last().map(|p| p.velocity).unwrap_or(0.0);
                let seed = if stroke_in.seed != 0 {
                    stroke_in.seed
                } else {
                    0x51A0_0001u64.wrapping_add((stroke_idx as u64).wrapping_mul(0x9E37_79B9))
                };

                if preview_brush.is_natural_paint_brush() {
                    let mut sim = BristleRibbonSimulator::new(&preview_brush, seed as u32);
                    let mut caps = Vec::with_capacity(512);
                    sim.step_points(&pts, &preview_brush, &mut caps);
                    sim.flush_pending_tap(&preview_brush, &mut caps);
                    self.begin_natural_paint_stroke(&doc_id, &layer_id, w, h, preview_brush.clone());
                    if let Some(layer) = doc.layer(&layer_id).cloned() {
                        let _ = self.dispatch_natural_paint_capsules(&doc, &layer, &caps, None);
                    }
                    let batch = self.commit_natural_paint_to_layer()?;
                    if let Some(layer) = doc.layer_mut(&layer_id) {
                        let empty_snap = HashMap::new();
                        let _ = layer.grid.apply_gpu_committed_tiles(
                            &layer_id,
                            batch.color_tiles,
                            &empty_snap,
                            128,
                        );
                        if !batch.impasto_tiles.is_empty() {
                            let _ = layer.grid.apply_gpu_committed_impasto_tiles(
                                &layer_id,
                                batch.impasto_tiles,
                                &empty_snap,
                            );
                            layer.meta.impasto_light = preview_brush.impasto_layer_light();
                        }
                    }
                } else if preview_brush.is_ribbon_brush() {
                    let (tw, th, sub_c) = self.resolve_ribbon_tip_dims(&preview_brush);
                    let mut rb = RibbonMeshBuilder::new(tw, th, sub_c, seed);
                    let mut verts = Vec::with_capacity(512);
                    let segs = polyline_to_bezier_segments(&pts, 0.0);
                    let mut sampled = Vec::with_capacity(pts.len() * 2);
                    sampled.push(pts[0]);
                    for seg in &segs {
                        let chord = (seg.p3.x - seg.p0.x).hypot(seg.p3.y - seg.p0.y);
                        let steps = ((chord / 3.5).ceil() as usize).clamp(2, 16);
                        for s in 1..=steps {
                            sampled.push(seg.sample_point(s as f64 / steps as f64));
                        }
                    }
                    let _ = rb.push_points(&sampled, &preview_brush, &mut verts);
                    let _ = rb.finish(&preview_brush, &mut verts);
                    let mut sec_verts = Vec::new();
                    if let Some(scfg) = preview_brush.build_secondary_brush_config() {
                        if scfg.is_ribbon {
                            let (stw, sth, ssub) = self.resolve_ribbon_tip_dims(&scfg);
                            let mut srb =
                                RibbonMeshBuilder::new(stw, sth, ssub, seed ^ 0xA5A5_5A5A_F0F0_0F0F);
                            let _ = srb.push_points(&sampled, &scfg, &mut sec_verts);
                            let _ = srb.finish(&scfg, &mut sec_verts);
                        }
                    }
                    self.begin_gpu_stroke(w, h, false, preview_brush.clone(), [0.0, 0.0]);
                    let is_once =
                        preview_brush.ribbon_repeat_mode == crate::brush::RibbonRepeatMode::Once;
                    let _ = self.stamp_gpu_ribbon_vertices(&verts, &sec_verts, is_once);
                    if let Some(layer) = doc.layer_mut(&layer_id) {
                        let batch = self.commit_gpu_stroke_to_layer(
                            &doc_id,
                            &layer_id,
                            &layer.grid,
                            None,
                            false,
                            false,
                        )?;
                        let empty_snap = HashMap::new();
                        let _ = layer
                            .grid
                            .apply_gpu_committed_tiles(&layer_id, batch.tiles, &empty_snap, 128);
                    }
                    self.clear_live_stroke();
                } else if preview_brush.is_color_mixing_stamp_brush() {
                    let metrics = self.resolve_brush_tip_metrics(&preview_brush);
                    let mut emitter =
                        StrokeDabEmitter::new(preview_brush.clone(), seed, metrics.0, metrics.1);
                    let mut sec_emitter = preview_brush.build_secondary_brush_config().map(|sc| {
                        let sm = self.resolve_brush_tip_metrics(&sc);
                        StrokeDabEmitter::new(sc, seed ^ 0xA5A5_5A5A_F0F0_0F0F, sm.0, sm.1)
                    });
                    let mut dabs = Vec::with_capacity(256);
                    let mut s_dabs = Vec::with_capacity(256);
                    if pts.len() < 2 {
                        emitter.emit_initial_point(&pts[0], Some(total_len), exit_vel, &mut dabs);
                        if let Some(ref mut se) = sec_emitter {
                            se.emit_initial_point(&pts[0], Some(total_len), exit_vel, &mut s_dabs);
                        }
                    } else {
                        let segs = polyline_to_bezier_segments(&pts, 0.0);
                        for seg in &segs {
                            emitter.emit_segment(seg, Some(total_len), exit_vel, &mut dabs);
                            if let Some(ref mut se) = sec_emitter {
                                se.emit_segment(seg, Some(total_len), exit_vel, &mut s_dabs);
                            }
                        }
                    }
                    self.begin_natural_paint_stroke(&doc_id, &layer_id, w, h, preview_brush.clone());
                    self.set_natural_paint_stroke_rand_offset(emitter.stroke_grain_offset);
                    if let Some(layer) = doc.layer(&layer_id).cloned() {
                        let _ = self.dispatch_color_mixing_dabs_with_secondary(
                            &doc, &layer, &dabs, &s_dabs, None,
                        );
                    }
                    let batch = self.commit_natural_paint_to_layer()?;
                    if let Some(layer) = doc.layer_mut(&layer_id) {
                        let empty_snap = HashMap::new();
                        let _ = layer.grid.apply_gpu_committed_tiles(
                            &layer_id,
                            batch.color_tiles,
                            &empty_snap,
                            128,
                        );
                    }
                } else {
                    let metrics = self.resolve_brush_tip_metrics(&preview_brush);
                    let mut emitter =
                        StrokeDabEmitter::new(preview_brush.clone(), seed, metrics.0, metrics.1);
                    let mut sec_emitter = preview_brush.build_secondary_brush_config().map(|sc| {
                        let sm = self.resolve_brush_tip_metrics(&sc);
                        StrokeDabEmitter::new(sc, seed ^ 0xA5A5_5A5A_F0F0_0F0F, sm.0, sm.1)
                    });
                    let mut p_dabs = Vec::with_capacity(256);
                    let mut s_dabs = Vec::with_capacity(256);
                    if pts.len() < 2 {
                        emitter.emit_initial_point(&pts[0], Some(total_len), exit_vel, &mut p_dabs);
                        if let Some(ref mut se) = sec_emitter {
                            se.emit_initial_point(&pts[0], Some(total_len), exit_vel, &mut s_dabs);
                        }
                    } else {
                        let segs = polyline_to_bezier_segments(&pts, 0.0);
                        for seg in &segs {
                            emitter.emit_segment(seg, Some(total_len), exit_vel, &mut p_dabs);
                            if let Some(ref mut se) = sec_emitter {
                                se.emit_segment(seg, Some(total_len), exit_vel, &mut s_dabs);
                            }
                        }
                    }
                    self.begin_gpu_stroke(
                        w,
                        h,
                        false,
                        preview_brush.clone(),
                        emitter.stroke_grain_offset,
                    );
                    let _ = self.stamp_gpu_stroke_dabs(&p_dabs, &s_dabs);
                    if let Some(layer) = doc.layer_mut(&layer_id) {
                        let batch = self.commit_gpu_stroke_to_layer(
                            &doc_id,
                            &layer_id,
                            &layer.grid,
                            None,
                            false,
                            false,
                        )?;
                        let empty_snap = HashMap::new();
                        let _ = layer
                            .grid
                            .apply_gpu_committed_tiles(&layer_id, batch.tiles, &empty_snap, 128);
                    }
                    self.clear_live_stroke();
                }
            }

            let opts = FlattenOptions {
                fill_white_background: false,
                show_checkerboard: false,
                ..Default::default()
            };
            self.render_document_flattened(&doc, None, &opts)
        })();

        self.clear_live_stroke();
        self.tile_pool.invalidate_document(&doc_id);
        self.compositor.invalidate_document(&doc_id);
        self.clean_dirty_brush(Some("__studio_scratchpad__"));
        res
    }

    /// Regenerates dirty LOD 1..3 compute mipmap tiles directly on GPU for `layer_id`
    /// in **ONE batched `CommandEncoder` + ONE `queue.submit`** and evicts any LOD 0 tiles
    /// that became completely transparent.
    ///
    /// Guarantees every existing sibling child tile in `grid.tiles` (and child LOD 1..2 tiles)
    /// is resident and pinned before `cs_downsample`, so evicted siblings can NEVER erase
    /// a quadrant to transparent.
    pub fn regenerate_layer_mipmaps(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        grid: &mut SparseLayerGrid,
        cleared_coords: &[TileCoord],
        scratch: Option<&dyn ScratchBackend>,
    ) {
        let dirty_lods: [Vec<TileCoord>; crate::tiles::LOD_LEVELS] =
            grid.dirty_lods.each_mut().map(|set| set.drain().collect());
        self.regenerate_layer_mipmaps_from_dirty(
            doc_id,
            layer_id,
            grid,
            &dirty_lods,
            cleared_coords,
            scratch,
        );
    }

    /// Read-only-grid variant of [`Self::regenerate_layer_mipmaps`] accepting already-drained
    /// `dirty_lods` so `documents.write()` can be released BEFORE submitting mipmap GPU work.
    pub fn regenerate_layer_mipmaps_from_dirty(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        grid: &SparseLayerGrid,
        dirty_lods: &[Vec<TileCoord>; crate::tiles::LOD_LEVELS],
        cleared_coords: &[TileCoord],
        scratch: Option<&dyn ScratchBackend>,
    ) {
        self.regenerate_layer_mipmaps_from_dirty_with_mono(
            doc_id,
            layer_id,
            grid,
            dirty_lods,
            cleared_coords,
            None,
            scratch,
        );
    }

    /// Monochrome-aware variant of [`Self::regenerate_layer_mipmaps_from_dirty`] that binarizes
    /// LOD-0 texels at `mono_thresh` before LOD 0 -> LOD 1 compute downsampling.
    #[allow(clippy::too_many_arguments)]
    pub fn regenerate_layer_mipmaps_from_dirty_with_mono(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        grid: &SparseLayerGrid,
        dirty_lods: &[Vec<TileCoord>; crate::tiles::LOD_LEVELS],
        cleared_coords: &[TileCoord],
        mono_thresh: Option<u8>,
        scratch: Option<&dyn ScratchBackend>,
    ) {
        if !cleared_coords.is_empty() {
            let doc_key = self.tile_pool.intern_doc(doc_id);
            let layer_key = self.tile_pool.intern_layer(layer_id);
            for &coord in cleared_coords {
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                self.tile_pool.evict_key(&key);
            }
        }

        let doc_w = self.doc_width;
        let doc_h = self.doc_height;
        regenerate_grid_lods_batched_with_mono(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc_id,
            layer_id,
            grid,
            doc_w,
            doc_h,
            dirty_lods,
            true,
            mono_thresh,
            scratch,
        );
    }

    /// Viewport-aware pen-up mipmap update: evicts cleared LOD-0 coords and non-visible dirty
    /// LODs (rebuilt lazily on demand if the user later zooms), and only eagerly regenerates
    /// `active_lod` when zoomed out (`1..=3`). Avoids multi-hundred-ms pen-up mipmap storms on
    /// huge brushes while keeping the active viewport 100% up to date.
    #[allow(clippy::too_many_arguments)]
    pub fn update_layer_mipmaps_for_active_lod(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        grid: &SparseLayerGrid,
        dirty_lods: &[Vec<TileCoord>; crate::tiles::LOD_LEVELS],
        cleared_coords: &[TileCoord],
        active_lod: u8,
        mono_thresh: Option<u8>,
        scratch: Option<&dyn ScratchBackend>,
    ) {
        if !cleared_coords.is_empty() {
            let doc_key = self.tile_pool.intern_doc(doc_id);
            let layer_key = self.tile_pool.intern_layer(layer_id);
            for &coord in cleared_coords {
                self.tile_pool.evict_key(&GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                });
            }
        }

        let target_lod = if (1..=crate::tiles::MAX_TILE_LOD).contains(&active_lod) {
            Some(active_lod)
        } else {
            None
        };
        // Cheaply evict stale non-visible LODs (O(k) HashMap removes, 0 GPU work)
        self.tile_pool
            .evict_dirty_lods(doc_id, layer_id, dirty_lods, target_lod);

        if let Some(lod) = target_lod {
            let idx = (lod - 1) as usize;
            if !dirty_lods[idx].is_empty() {
                let mut only_active: [Vec<TileCoord>; crate::tiles::LOD_LEVELS] =
                    crate::tiles::per_lod();
                only_active[idx] = dirty_lods[idx].clone();
                let doc_w = self.doc_width;
                let doc_h = self.doc_height;
                regenerate_grid_lods_batched_with_mono(
                    &self.device,
                    &self.queue,
                    &mut self.tile_pool,
                    doc_id,
                    layer_id,
                    grid,
                    doc_w,
                    doc_h,
                    &only_active,
                    true,
                    mono_thresh,
                    scratch,
                );
            }
        }
    }

    /// Executes headless document-space GPU flattening directly on DX12 using the warm L1 tile pool.
    pub fn render_document_flattened(
        &mut self,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        options: &FlattenOptions,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        self.compositor.render_document_flattened(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc,
            scratch,
            options,
        )
    }

    /// Renders a GPU-accurate per-layer thumbnail (with expression color, screentone, tint, mask).
    pub fn render_layer_thumbnail_gpu(
        &mut self,
        doc: &Document,
        layer_id: &str,
        scratch: Option<&dyn ScratchBackend>,
        max_dim: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        self.compositor.render_layer_thumbnail_gpu(
            &self.device,
            &self.queue,
            &mut self.tile_pool,
            doc,
            layer_id,
            scratch,
            max_dim,
        )
    }

    /// Completes a frame that has no swapchain to present to: external-frame targets hand the
    /// frame to the host, headless targets just wait for the GPU.
    fn finish_offscreen_frame(&mut self) {
        #[cfg(target_os = "linux")]
        if matches!(self.output, OutputTarget::External(_)) {
            self.deliver_external_frame();
            return;
        }
        let _ = crate::gpu_sync::wait_idle(&self.device);
    }

    /// Linux: reads back the next rendered viewport frame and answers `reply` with it. A newer
    /// request replaces an older one (its receiver sees a disconnect).
    #[cfg(target_os = "linux")]
    pub fn request_viewport_capture(&mut self, reply: crate::types::ViewportFrameReply) {
        self.pending_viewport_capture = Some(reply);
    }

    /// Linux: `true` once after a capture frame was rendered offscreen and not presented.
    #[cfg(target_os = "linux")]
    pub fn take_viewport_capture_redraw(&mut self) -> bool {
        std::mem::take(&mut self.viewport_capture_redraw)
    }

    /// When a capture is pending and the acquired swapchain image cannot be copied from, a
    /// one-off offscreen target (swapchain format, `COPY_SRC`) the frame is rendered into.
    #[cfg(target_os = "linux")]
    fn viewport_capture_offscreen(
        &self,
        surface_acquired: bool,
        width: u32,
        height: u32,
    ) -> Option<(wgpu::Texture, wgpu::TextureView)> {
        if self.pending_viewport_capture.is_none() || !surface_acquired {
            return None;
        }
        let OutputTarget::Surface { config, .. } = &self.output else {
            return None;
        };
        if config.usage.contains(wgpu::TextureUsages::COPY_SRC) {
            return None;
        }
        let texture = self.device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-viewport-capture-offscreen"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: config.format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        Some((texture, view))
    }

    /// Encodes the copy of the finished frame (offscreen capture target, readable swapchain
    /// image, or the offscreen output) into a one-off staging buffer.
    #[cfg(target_os = "linux")]
    fn encode_viewport_capture(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        reply: crate::types::ViewportFrameReply,
        surface_texture: Option<&wgpu::Texture>,
        offscreen: Option<&wgpu::Texture>,
    ) -> Option<ViewportCaptureCopy> {
        let source = match (offscreen, surface_texture, &self.output) {
            (Some(t), _, _) => Some(t),
            (None, Some(t), _) => Some(t),
            (None, None, OutputTarget::Headless { texture, .. }) => Some(texture),
            (None, None, OutputTarget::External(ext)) => Some(&ext.texture),
            (None, None, OutputTarget::Surface { .. }) => None,
        };
        let Some(source) = source.filter(|t| t.usage().contains(wgpu::TextureUsages::COPY_SRC)) else {
            let _ = reply.send(Err("The canvas frame cannot be read back".to_string()));
            return None;
        };
        let (width, height) = (source.width(), source.height());
        let bytes_per_row = external_bytes_per_row(width);
        let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-viewport-capture-staging"),
            size: u64::from(bytes_per_row) * u64::from(height),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: source,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(bytes_per_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        Some(ViewportCaptureCopy {
            buffer,
            width,
            height,
            bytes_per_row,
            format: source.format(),
            reply,
        })
    }

    /// After the frame was submitted: drops a swapchain image whose frame went to the
    /// offscreen capture target (nothing was drawn into it) and asks for one more frame.
    #[cfg(target_os = "linux")]
    fn discard_frame_rendered_offscreen(
        &mut self,
        frame: Option<wgpu::SurfaceTexture>,
        rendered_offscreen: bool,
    ) -> Option<wgpu::SurfaceTexture> {
        if rendered_offscreen && frame.is_some() {
            // Dropping an unpresented `SurfaceTexture` hands the image back to the swapchain;
            // the screen keeps the previous frame until the redraw.
            drop(frame);
            self.viewport_capture_redraw = true;
            return None;
        }
        frame
    }

    /// Waits for the capture copy (bounded), converts it to BGRA and answers the request.
    #[cfg(target_os = "linux")]
    fn finish_viewport_capture(&mut self, copy: ViewportCaptureCopy) {
        let slice = copy.buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let res = crate::gpu_sync::wait_for_buffer_map(&self.device, &copy.buffer, None, &rx, "Viewport capture readback")
            .and_then(|()| {
                let out = match slice.get_mapped_range() {
                    Ok(mapped) => {
                        readback_rows_to_bgra(&mapped[..], copy.width, copy.height, copy.bytes_per_row, copy.format)
                    }
                    Err(e) => Err(format!("Viewport capture get_mapped_range failed: {e}")),
                };
                copy.buffer.unmap();
                out
            });
        if let Err(err) = &res {
            if crate::gpu_sync::is_gpu_wait_failure(err) {
                self.mark_device_error(err);
            }
        }
        let _ = copy.reply.send(res.map(|bgra| (copy.width, copy.height, bgra)));
    }

    /// Copies the finished external frame into the persistent staging buffer, maps it (bounded
    /// wait; the map is cancelled on failure) and hands the bytes to the host sink.
    #[cfg(target_os = "linux")]
    fn deliver_external_frame(&mut self) {
        let failure = {
            let OutputTarget::External(ext) = &mut self.output else {
                return;
            };
            let (w, h) = (ext.width, ext.height);
            if ext
                .staging
                .as_ref()
                .is_none_or(|s| s.width != w || s.height != h)
            {
                let bytes_per_row = external_bytes_per_row(w);
                let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-external-frame-staging"),
                    size: u64::from(bytes_per_row) * u64::from(h),
                    usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                    mapped_at_creation: false,
                });
                ext.staging = Some(ExternalStaging {
                    buffer,
                    width: w,
                    height: h,
                    bytes_per_row,
                });
                ext.staging_allocations += 1;
            }
            let Some(staging) = ext.staging.as_ref() else {
                return;
            };
            let mut encoder = self
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-external-frame-readback"),
                });
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &ext.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &staging.buffer,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(staging.bytes_per_row),
                        rows_per_image: Some(h),
                    },
                },
                wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
            );
            let submission = self.queue.submit(Some(encoder.finish()));
            let slice = staging.buffer.slice(..);
            let (tx, rx) = std::sync::mpsc::channel();
            slice.map_async(wgpu::MapMode::Read, move |res| {
                let _ = tx.send(res);
            });
            match crate::gpu_sync::wait_for_buffer_map(
                &self.device,
                &staging.buffer,
                Some(submission),
                &rx,
                "External frame readback",
            ) {
                Err(err) => Some(err),
                Ok(()) => {
                    match slice.get_mapped_range() {
                        Ok(mapped) => {
                            ext.sink.present(&crate::types::ExternalFrame {
                                bytes: &mapped[..],
                                stride: staging.bytes_per_row as usize,
                                width: w,
                                height: h,
                                dirty: None,
                            });
                        }
                        Err(e) => eprintln!("[ink-engine] external frame get_mapped_range failed: {e}"),
                    }
                    staging.buffer.unmap();
                    None
                }
            }
        };
        if let Some(err) = failure {
            if crate::gpu_sync::is_gpu_wait_failure(&err) {
                self.mark_device_error(&err);
            } else {
                eprintln!("[ink-engine] {err}");
            }
        }
    }

    /// Staging buffers an external-frame output has created (`None` for other outputs).
    #[cfg(target_os = "linux")]
    pub fn external_staging_allocations(&self) -> Option<u64> {
        match &self.output {
            OutputTarget::External(ext) => Some(ext.staging_allocations),
            _ => None,
        }
    }

    /// Reads back the headless render target (`Bgra8Unorm`) converted to straight `RGBA8`.
    pub fn readback_headless_rgba8(&self) -> Result<(u32, u32, Vec<u8>), String> {
        let OutputTarget::Headless {
            texture,
            width,
            height,
            ..
        } = &self.output
        else {
            return Err("readback_headless_rgba8 called on non-headless surface".to_string());
        };
        let w = *width;
        let h = *height;
        let raw_bpr = w * 4;
        let aligned_bpr = raw_bpr.div_ceil(256) * 256;
        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-headless-readback-staging"),
            size: (aligned_bpr as u64) * (h as u64),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-headless-readback-encoder"),
            });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(aligned_bpr),
                    rows_per_image: Some(h),
                },
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(Some(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        crate::gpu_sync::wait_for_buffer_map(&self.device, &staging, None, &rx, "Headless readback")?;

        let mapped = slice
            .get_mapped_range()
            .map_err(|e| format!("Headless readback get_mapped_range failed: {e}"))?;
        let mut rgba = vec![0u8; (raw_bpr * h) as usize];
        for y in 0..h as usize {
            let src_row = &mapped[y * aligned_bpr as usize..y * aligned_bpr as usize + raw_bpr as usize];
            let dst_row = &mut rgba[y * raw_bpr as usize..(y + 1) * raw_bpr as usize];
            // Headless target format is Bgra8Unorm -> swizzle B and R to RGBA8
            for (s, d) in src_row.as_chunks::<4>().0.iter().zip(dst_row.as_chunks_mut::<4>().0.iter_mut()) {
                d[0] = s[2];
                d[1] = s[1];
                d[2] = s[0];
                d[3] = s[3];
            }
        }
        drop(mapped);
        staging.unmap();
        Ok((w, h, rgba))
    }

    /// O(resident_slots) lazy document metadata sync used by the live render loop under a
    /// read-only `documents.read()` lock: updates document dimensions and evicts any stale/removed
    /// resident VRAM keys while deferring actual tile uploads to frustum-culled rendering!
    pub fn sync_document_lazy(&mut self, doc: &Document) {
        self.doc_width = doc.dimensions.width.max(1);
        self.doc_height = doc.dimensions.height.max(1);
        self.tile_pool.prune_stale_document_keys(doc);
        if doc.selection.as_ref().is_none_or(|s| s.is_empty()) && self.selection_overlay.is_active()
        {
            self.selection_overlay
                .sync_from_mask(&self.device, &self.queue, None);
            self.compositor.invalidate_selection_bind_groups();
            self.brush_engine.natural_paint.clear_cached_bind_groups();
        }
        self.compositor.invalidate_final_scene_cache();
    }

    /// Synchronizes an entire Rust `Document` into L1 GPU VRAM (`GpuTilePool`):
    /// 1. Ensures active visible LOD 0 tiles and 8-bit masks are uploaded into the L1
    ///    `Rgba16Float` / `R8Unorm` `GpuTilePool` texture arrays.
    /// 2. Dispatches the WGSL compute mipmap shader (`cs_downsample`) for dirty LOD 1..3 tiles.
    ///
    /// (Phase 3: zero CPU full-canvas flattening — `WgpuCompositor` composites directly on GPU!)
    pub fn sync_document(
        &mut self,
        doc: &mut Document,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(), String> {
        self.doc_width = doc.dimensions.width.max(1);
        self.doc_height = doc.dimensions.height.max(1);

        self.tile_pool.begin_frame();
        let doc_id = doc.id.clone();
        let doc_color_mode = doc.color_mode;
        let doc_key = self.tile_pool.intern_doc(&doc_id);

        // 1. Upload visible layers' tiles into L1 Rgba16Float atlas + generate dirty compute mipmaps
        let visible_ids: Vec<String> = doc
            .layers
            .iter()
            .filter(|l| {
                // `LayerType::PdfLinked` layers use decoupled transient RGBA8 quads
                // rendered by `WgpuCompositor` directly in layer z-order — never
                // allocate or upload them into `SparseLayerGrid` / `GpuTilePool`.
                l.meta.layer_type.has_tiles() && doc.is_layer_effectively_visible(&l.meta.id)
            })
            .map(|l| l.meta.id.clone())
            .collect();

        for layer_id in &visible_ids {
            let Some(layer) = doc.layer_mut(layer_id) else {
                continue;
            };
            let layer_key = self.tile_pool.intern_layer(layer_id);

            // Upload LOD 0 raster tiles (version-checked; skips unchanged tiles in O(1))
            for (&coord, tile_arc) in &layer.grid.tiles {
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                let _ = self.tile_pool.ensure_tile_uploaded_growable(
                    &self.device,
                    &self.queue,
                    key,
                    tile_arc,
                    scratch,
                );
            }

            // Upload 8-bit mask tiles into compact R8Unorm mask array
            if layer.grid.has_mask && layer.meta.mask_enabled.unwrap_or(true) {
                for (&coord, mask_arc) in &layer.grid.mask_tiles {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: 0,
                        coord,
                    };
                    let _ = self
                        .tile_pool
                        .ensure_mask_uploaded(&self.device, &self.queue, key, mask_arc, scratch);
                }
            }

            // Lazily upload R16Float impasto height tiles when present
            if !layer.grid.impasto_tiles.is_empty() {
                for (&coord, imp_arc) in &layer.grid.impasto_tiles {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: 0,
                        coord,
                    };
                    let _ = self.tile_pool.ensure_impasto_uploaded(
                        &self.device,
                        &self.queue,
                        key,
                        imp_arc,
                        scratch,
                    );
                }
            }

            // Regenerate dirty GPU compute mipmap pyramid levels LOD 1 -> 2 -> 3 in ONE batch submit
            let doc_w = self.doc_width;
            let doc_h = self.doc_height;
            let mono_thresh = layer_mono_mipmap_threshold(layer, doc_color_mode);
            let dirty_lods: [Vec<TileCoord>; crate::tiles::LOD_LEVELS] =
                layer.grid.dirty_lods.each_mut().map(|set| set.drain().collect());
            regenerate_grid_lods_batched_with_mono(
                &self.device,
                &self.queue,
                &mut self.tile_pool,
                &doc_id,
                layer_id,
                &layer.grid,
                doc_w,
                doc_h,
                &dirty_lods,
                true,
                mono_thresh,
                scratch,
            );
        }

        doc.dirty_for_render = false;
        Ok(())
    }

    pub fn surface_target_for_recovery(&self) -> SurfaceTarget {
        #[cfg(target_os = "linux")]
        if let OutputTarget::Surface { wayland: Some(binding), .. } = &self.output {
            return SurfaceTarget::RawWindow {
                handles: binding.handles,
                on_resize: Arc::clone(&binding.on_resize),
            };
        }
        #[cfg(target_os = "android")]
        if let OutputTarget::Surface { android: Some(binding), .. } = &self.output {
            return SurfaceTarget::AndroidNdk {
                native_window: binding.native_window,
                on_resize: Arc::clone(&binding.on_resize),
            };
        }
        match &self.output {
            #[cfg(target_os = "linux")]
            OutputTarget::External(ext) => SurfaceTarget::ExternalFrame {
                sink: Arc::clone(&ext.sink),
                width: ext.width,
                height: ext.height,
            },
            OutputTarget::Surface {
                visual_ptr,
                on_configured,
                on_recover_visual,
                ..
            } => SurfaceTarget::CompositionVisual {
                visual_ptr: *visual_ptr,
                on_configured: Arc::clone(on_configured),
                on_recover_visual: on_recover_visual.as_ref().map(Arc::clone),
            },
            OutputTarget::Headless { width, height, .. } => SurfaceTarget::Headless {
                width: *width,
                height: *height,
            },
        }
    }

    fn configure_surface_safe(
        device: &wgpu::Device,
        surface: &wgpu::Surface<'static>,
        config: &wgpu::SurfaceConfiguration,
        device_error_flag: &AtomicBool,
    ) -> bool {
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            surface.configure(device, config);
        }));
        if res.is_err() {
            eprintln!(
                "[ink-engine] DX12 surface.configure({}x{}) panicked — flagging device recovery",
                config.width, config.height
            );
            device_error_flag.store(true, Ordering::Release);
            return false;
        }
        let _ = device.poll(wgpu::PollType::Poll);
        !device_error_flag.load(Ordering::Acquire)
    }

    pub fn resize_surface(&mut self, width: u32, height: u32) {
        if width == 0 || height == 0 {
            return;
        }
        let max_dim = self.device.limits().max_texture_dimension_2d.min(16384);
        let w = width.clamp(1, max_dim);
        let h = height.clamp(1, max_dim);

        match &mut self.output {
            OutputTarget::Surface {
                surface,
                config,
                configured,
                pending_reconfigure,
                needs_commit_after_present,
                ..
            } => {
                if *configured && !*pending_reconfigure && config.width == w && config.height == h {
                    return;
                }
                config.width = w;
                config.height = h;
                if !Self::configure_surface_safe(
                    &self.device,
                    surface,
                    config,
                    &self.device_error_flag,
                ) {
                    *configured = false;
                    return;
                }
                *configured = true;
                *pending_reconfigure = false;
                // Defer `IDCompositionDevice::Commit()` until strictly AFTER `queue.present()`!
                // Both `CreateSwapChainForComposition` (`visual.SetContent`) and `ResizeBuffers`
                // leave backbuffers unpresented; committing DComp ahead of `present()` exposes
                // a blank/transparent swapchain frame to DWM.
                *needs_commit_after_present = true;
            }
            OutputTarget::Headless {
                texture,
                view,
                width: cur_w,
                height: cur_h,
                format,
            } => {
                if *cur_w == w && *cur_h == h {
                    return;
                }
                *cur_w = w;
                *cur_h = h;
                *texture = self.device.create_engine_texture(&wgpu::TextureDescriptor {
                    label: Some("ink-engine-headless-target"),
                    size: wgpu::Extent3d {
                        width: w,
                        height: h,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: *format,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                    view_formats: &[],
                });
                *view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            }
            #[cfg(target_os = "linux")]
            OutputTarget::External(ext) => {
                if ext.width == w && ext.height == h {
                    return;
                }
                let (texture, view) = create_external_texture(&self.device, w, h);
                ext.texture = texture;
                ext.view = view;
                ext.width = w;
                ext.height = h;
                // The staging buffer is rebuilt for the new size on the next readback.
            }
        }
        // A Wayland swapchain just took a new size: let the host stage the matching
        // `wp_viewport` destination before the first present at that size commits it.
        #[cfg(target_os = "linux")]
        if let OutputTarget::Surface {
            configured: true,
            wayland: Some(binding),
            config,
            ..
        } = &self.output
        {
            if config.width == w && config.height == h {
                (binding.on_resize)(w, h);
            }
        }
    }

    /// Wayland: re-offers the current swapchain size to the host before every present. The
    /// host's callback only sends `wp_viewport.set_destination` when the logical size
    /// changed, so this is free per frame and fixes the scale right away when the window
    /// moves between 1x and 2x monitors without a buffer resize.
    #[inline]
    fn stage_wayland_destination(&self) {
        #[cfg(target_os = "linux")]
        if let OutputTarget::Surface {
            configured: true,
            wayland: Some(binding),
            config,
            ..
        } = &self.output
        {
            (binding.on_resize)(config.width, config.height);
        }
    }

    /// Marks the swapchain for reconfiguration on the next frame acquire (using the latest
    /// viewport dimensions rather than stale pre-resize dimensions).
    pub fn schedule_reconfigure(&mut self) {
        if let OutputTarget::Surface {
            pending_reconfigure,
            ..
        } = &mut self.output
        {
            *pending_reconfigure = true;
        }
    }

    /// Marks the swapchain as needing an atomic DirectComposition `Commit()` strictly after
    /// the next `queue.present()` (e.g. when viewport offset/clip changed without resizing).
    pub fn mark_viewport_commit_pending(&mut self) {
        if let OutputTarget::Surface {
            needs_commit_after_present,
            ..
        } = &mut self.output
        {
            *needs_commit_after_present = true;
        }
    }

    /// Commits any pending DirectComposition swapchain binding or staged viewport offset/clip
    /// strictly AFTER `queue.present()` so DWM never observes an unpresented flip-model buffer.
    fn commit_after_present_if_needed(&mut self) {
        let pending = matches!(
            &self.output,
            OutputTarget::Surface {
                configured: true,
                needs_commit_after_present: true,
                ..
            }
        );
        if pending {
            self.run_composition_commit();
        }
    }

    /// Invokes the host commit callback and acts on its status: `Retry` keeps a commit pending
    /// (both after the next present and from the idle loop), `Lost` starts device-lost recovery.
    fn run_composition_commit(&mut self) {
        use crate::types::CompositionCommitStatus;
        let mut lost = false;
        if let OutputTarget::Surface {
            needs_commit_after_present,
            commit_retry_pending,
            on_configured,
            ..
        } = &mut self.output
        {
            *needs_commit_after_present = false;
            *commit_retry_pending = false;
            match (on_configured)() {
                CompositionCommitStatus::Committed => {}
                CompositionCommitStatus::Retry => {
                    *needs_commit_after_present = true;
                    *commit_retry_pending = true;
                }
                CompositionCommitStatus::Lost => lost = true,
            }
        }
        if lost {
            self.mark_composition_lost();
        }
    }

    /// Re-runs a composition commit that the host asked to retry. Called from the engine loop
    /// outside frame acquisition, so a retry happens even when no new frame is presented.
    pub fn retry_pending_composition_commit(&mut self) {
        let pending = matches!(
            &self.output,
            OutputTarget::Surface {
                configured: true,
                commit_retry_pending: true,
                ..
            }
        );
        if pending {
            self.run_composition_commit();
        }
    }

    /// The host reported its composition device lost: route it through the regular device-lost
    /// recovery (which rebuilds the surface on the fresh visual from `on_recover_visual`).
    fn mark_composition_lost(&self) {
        self.mark_device_error(
            "DirectComposition device lost (commit failed, CheckDeviceState=false)",
        );
    }

    /// Commits any staged DirectComposition viewport offset/clip update immediately when
    /// swapchain dimensions did not change and a frame has already been presented.
    pub fn commit_surface_viewport(&mut self) {
        if matches!(&self.output, OutputTarget::Surface { configured: true, .. }) {
            self.run_composition_commit();
        }
    }

    /// Unconditionally commits staged DirectComposition viewport state (e.g. hiding to 0×0 clip
    /// when `SetVisible(false)` runs on the render thread, even before the first frame presents).
    pub fn commit_surface_viewport_unconditional(&mut self) {
        if matches!(&self.output, OutputTarget::Surface { .. }) {
            self.run_composition_commit();
        }
    }

    pub fn invalidate_layer_tiles(&mut self, doc_id: &str, layer_id: &str) {
        self.tile_pool.invalidate_layer(doc_id, layer_id);
    }

    /// Evicts all GPU tile pool, compositor, and (when no documents remain) selection/brush/tool
    /// resources owned by a closed document, shrinking oversized or empty atlases back down.
    pub fn invalidate_document(&mut self, doc_id: &str, no_active_documents: bool) {
        self.tile_pool.invalidate_document(doc_id);
        if self.liquify_engine.doc_id() == doc_id || no_active_documents {
            self.liquify_engine.cancel_session();
        }
        if self.transform_engine.doc_id() == doc_id || no_active_documents {
            self.transform_engine.cancel_session(None);
        }
        if no_active_documents {
            self.tool_preview.clear();
            self.tool_preview.release_gpu_if_idle();
            self.remote_drafts.clear_all();
            self.selection_overlay.release_gpu_resources();
            self.brush_engine
                .shrink_pools_if_oversized(&self.device, true);
            self.brush_engine.natural_paint.clear_cached_bind_groups();
            self.compositor.invalidate_selection_bind_groups();
            self.compositor.invalidate_live_stroke_bind_groups();
            self.compositor.release_all_optional_surfaces();
        } else {
            self.remote_drafts.release_gpu_if_empty();
        }
        self.compositor.invalidate_document(doc_id);
        // When no documents remain (or only a tiny residue <= 16 tiles remains while the pool is
        // oversized), drop cached compositor bind groups first so old atlas Arcs release cleanly,
        // then shrink the tile pool back to its compact initial footprint.
        let shrink_threshold = if no_active_documents { 0 } else { 16 };
        if self.tile_pool.needs_idle_shrink(shrink_threshold) {
            self.compositor.invalidate_all_caches();
            self.tile_pool
                .shrink_if_idle(&self.device, shrink_threshold);
        }
    }

    /// Drains any custom brush tip / paper texture hashes evicted by bounded LRU so the engine
    /// can notify the JS bridge to clear them from `uploadedBrushTextureHashes`.
    pub fn drain_evicted_brush_texture_hashes(&mut self) -> Vec<String> {
        self.brush_engine.tip_cache.drain_evicted_hashes()
    }

    /// Releases GPU resources that are unused while the engine has no active open document
    /// (e.g. Welcome / Home screen after closing the last tab).
    pub fn trim_when_no_active_document(&mut self) {
        let before = self.total_allocated_vram_bytes();
        self.liquify_engine.cancel_session();
        self.transform_engine.cancel_session(None);
        self.tool_preview.clear();
        self.tool_preview.release_gpu_if_idle();
        self.remote_drafts.clear_all();
        self.selection_overlay.release_gpu_resources();
        self.brush_engine.tip_cache.trim_gpu_on_idle();
        self.brush_engine
            .shrink_pools_if_oversized(&self.device, true);
        self.brush_engine.natural_paint.clear_cached_bind_groups();
        self.compositor.release_all_optional_surfaces();
        self.compositor.trim_on_idle(&self.device);
        self.tile_pool.release_transient_upload_buffers();
        if self.tile_pool.needs_idle_shrink(0) {
            self.compositor.invalidate_all_caches();
            self.tile_pool.shrink_if_idle(&self.device, 0);
        }
        let _ = self.device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(std::time::Duration::from_millis(250)),
        });
        let _ = self.device.poll(wgpu::PollType::Poll);
        let after = self.total_allocated_vram_bytes();
        self.uma_freed_bytes_since_flush = self
            .uma_freed_bytes_since_flush
            .saturating_add(before.saturating_sub(after));
        self.flush_intel_uma_driver_cache_if_needed(true);
    }

    pub fn trim_compositor_on_idle(&mut self) {
        let before = self.total_allocated_vram_bytes();
        // Shrink brush/selection/tool pools BEFORE clearing compositor `bg_cache` so dropped
        // textures are never kept alive by cached BindGroups until the next frame!
        let shrunk_brush = self
            .brush_engine
            .shrink_pools_if_oversized(&self.device, true);
        self.selection_overlay.release_gpu_if_inactive();
        self.liquify_engine.release_gpu_if_idle();
        self.transform_engine.release_gpu_if_idle();
        self.tool_preview.release_gpu_if_idle();
        self.remote_drafts.release_gpu_if_empty();
        self.brush_engine.tip_cache.trim_gpu_on_idle();
        if shrunk_brush {
            self.compositor.invalidate_live_stroke_bind_groups();
        }
        if !self.selection_overlay.is_active() {
            self.compositor.invalidate_selection_bind_groups();
            self.brush_engine.natural_paint.clear_cached_bind_groups();
        }
        self.compositor.trim_on_idle(&self.device);
        self.tile_pool.release_transient_upload_buffers();
        if self.tile_pool.needs_idle_shrink(0) {
            self.compositor.invalidate_all_caches();
            self.tile_pool.shrink_if_idle(&self.device, 0);
        }
        // Flush wgpu-core's completed submissions & deferred resource destructions so dropped
        // D3D12 textures and staging buffers are returned to Windows OS immediately on idle!
        let _ = self.device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(std::time::Duration::from_millis(250)),
        });
        let _ = self.device.poll(wgpu::PollType::Poll);
        let after = self.total_allocated_vram_bytes();
        self.uma_freed_bytes_since_flush = self
            .uma_freed_bytes_since_flush
            .saturating_add(before.saturating_sub(after));
    }

    /// Deep-idle VRAM reclamation (called after 20 s of complete silence or when the window is
    /// hidden/minimized): runs full [`Self::trim_compositor_on_idle`], shrinks an oversized
    /// `GpuTilePool` (`> 256` slots = 128 MiB) back down to its compact initial capacity (32 MiB),
    /// polls DX12, and flushes Intel UMA's retired committed-resource UMD cache back to Windows OS.
    pub fn trim_deep_idle(&mut self) {
        self.trim_compositor_on_idle();
        let before = self.total_allocated_vram_bytes();
        if self.tile_pool.shrink_oversized_deep_idle(&self.device) {
            self.compositor.invalidate_all_caches();
            let _ = self.device.poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(std::time::Duration::from_millis(250)),
            });
            let _ = self.device.poll(wgpu::PollType::Poll);
            let after = self.total_allocated_vram_bytes();
            self.uma_freed_bytes_since_flush = self
                .uma_freed_bytes_since_flush
                .saturating_add(before.saturating_sub(after));
        }
        self.flush_intel_uma_driver_cache_if_needed(false);
    }

    /// On Intel integrated UMA GPUs (e.g. Iris Xe), `wgpu-hal` disables suballocation due to
    /// driver bugs and allocates every resource via `CreateCommittedResource`. Intel's DX12 UMD
    /// (`igd12umd64.dll`) caches destroyed committed resources up to ~512 MiB in a private
    /// per-`ID3D12Device` free-list that appears as permanent process Private Bytes even when
    /// idle. Empirically, creating and immediately destroying a single 256 MiB committed buffer
    /// overflows Intel's UMD free-list watermark and flushes the entire retired cache back to
    /// Windows OS in ~50 ms. Only invoked on deep-idle / window-hide / doc-close / explicit flush.
    fn flush_intel_uma_driver_cache_if_needed(&mut self, force: bool) {
        const MIN_FREED_TO_FLUSH: u64 = 48 * 1024 * 1024;
        const FLUSH_PROBE_BYTES: u64 = 256 * 1024 * 1024;
        if !self.is_intel_uma_adapter {
            return;
        }
        if !force && self.uma_freed_bytes_since_flush < MIN_FREED_TO_FLUSH {
            return;
        }
        if self.device.limits().max_buffer_size < FLUSH_PROBE_BYTES {
            return;
        }
        // On UMA the probe commits real system RAM. Skip it when the machine is already short on
        // memory (4-8 GB laptops), and keep an allocation failure inside an error scope: an
        // uncaptured out-of-memory here would be treated as a fatal device loss.
        if !crate::sysmem::has_available_physical_memory(FLUSH_PROBE_BYTES.saturating_mul(4)) {
            return;
        }
        let oom_scope = self.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let probe = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-uma-driver-cache-flush-probe"),
            size: FLUSH_PROBE_BYTES,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        probe.destroy();
        drop(probe);
        if let Some(err) = pollster::block_on(oom_scope.pop()) {
            eprintln!("[ink-engine] UMA driver-cache flush probe skipped: {err}");
        }
        let _ = self.device.poll(wgpu::PollType::Poll);
        self.uma_freed_bytes_since_flush = 0;
    }

    /// Non-blocking poll that reclaims completed GPU submissions & dropped resources while idle.
    /// Returns `true` when the GPU queue is completely drained.
    pub fn poll_reclaim_idle(&self) -> bool {
        matches!(
            self.device.poll(wgpu::PollType::Poll),
            Ok(wgpu::PollStatus::QueueEmpty)
        )
    }

    pub fn force_reconfigure(&mut self) -> bool {
        if let OutputTarget::Surface {
            surface,
            config,
            configured,
            pending_reconfigure,
            needs_commit_after_present,
            ..
        } = &mut self.output
        {
            // Never prematurely configure the initial placeholder 1x1 surface before
            // the host reports the real physical viewport cutout dimensions.
            if *configured && config.width > 0 && config.height > 0 {
                if !Self::configure_surface_safe(
                    &self.device,
                    surface,
                    config,
                    &self.device_error_flag,
                ) {
                    *configured = false;
                    return false;
                }
                *pending_reconfigure = false;
                // Defer DComp Commit until strictly after the replacement frame is presented.
                *needs_commit_after_present = true;
                return true;
            }
        }
        false
    }

    pub fn set_document_size(&mut self, width: u32, height: u32) {
        // Document size, not a texture size: the canvas lives in sparse tiles.
        let w = width.clamp(1, crate::MAX_CANVAS_DIM);
        let h = height.clamp(1, crate::MAX_CANVAS_DIM);
        if self.doc_width == w && self.doc_height == h {
            return;
        }
        self.doc_width = w;
        self.doc_height = h;
        // Drop any lazily-allocated legacy PoC canvas so it reallocates only if actually used.
        if let Some(ref mut poc) = self.legacy_poc {
            poc.doc = None;
        }
    }

    fn init_legacy_poc(device: &wgpu::Device, surface_format: wgpu::TextureFormat) -> LegacyPocState {
        let doc_sampler_linear = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-doc-sampler-linear"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let doc_sampler_nearest = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-doc-sampler-nearest"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Nearest,
            min_filter: wgpu::FilterMode::Nearest,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let viewport_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-viewport-uniforms"),
            size: std::mem::size_of::<ViewportUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let viewport_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-viewport-bgl"),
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
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering),
                    count: None,
                },
            ],
        });
        let viewport_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-viewport-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(VIEWPORT_SHADER_WGSL)),
        });
        let viewport_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-viewport-pl"),
            bind_group_layouts: &[Some(&viewport_bgl)],
            immediate_size: 0,
        });
        let viewport_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-viewport-pipeline"),
            layout: Some(&viewport_pl),
            vertex: wgpu::VertexState {
                module: &viewport_shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &viewport_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: surface_format,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });

        let dab_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-dab-uniforms"),
            size: std::mem::size_of::<DabUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let dab_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-dab-bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let dab_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-dab-bg"),
            layout: &dab_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: dab_uniform_buf.as_entire_binding(),
            }],
        });
        let dab_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-dab-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(DAB_SHADER_WGSL)),
        });
        let dab_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-dab-pl"),
            bind_group_layouts: &[Some(&dab_bgl)],
            immediate_size: 0,
        });
        let dab_instance_layout = wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<DabInstance>() as wgpu::BufferAddress,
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
                wgpu::VertexAttribute {
                    offset: 16,
                    shader_location: 3,
                    format: wgpu::VertexFormat::Float32x4,
                },
            ],
        };
        let dab_paint_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-dab-paint-pipeline"),
            layout: Some(&dab_pl),
            vertex: wgpu::VertexState {
                module: &dab_shader,
                entry_point: Some("vs_main"),
                buffers: &[Some(dab_instance_layout.clone())],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &dab_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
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
        let dab_erase_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-dab-erase-pipeline"),
            layout: Some(&dab_pl),
            vertex: wgpu::VertexState {
                module: &dab_shader,
                entry_point: Some("vs_main"),
                buffers: &[Some(dab_instance_layout)],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &dab_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: Some(wgpu::BlendState {
                        color: wgpu::BlendComponent {
                            src_factor: wgpu::BlendFactor::Zero,
                            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                            operation: wgpu::BlendOperation::Add,
                        },
                        alpha: wgpu::BlendComponent {
                            src_factor: wgpu::BlendFactor::Zero,
                            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                            operation: wgpu::BlendOperation::Add,
                        },
                    }),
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
        let dab_instance_capacity = 2048usize;
        let dab_instance_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-dab-instances"),
            size: (dab_instance_capacity * std::mem::size_of::<DabInstance>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        LegacyPocState {
            doc: None,
            viewport_uniform_buf,
            viewport_bgl,
            viewport_pipeline,
            doc_sampler_linear,
            doc_sampler_nearest,
            dab_uniform_buf,
            dab_bind_group,
            dab_paint_pipeline,
            dab_erase_pipeline,
            dab_instance_buf,
            dab_instance_capacity,
        }
    }

    fn ensure_legacy_poc(&mut self) -> &mut LegacyPocState {
        let device = &self.device;
        let fmt = self.surface_format;
        self.legacy_poc
            .get_or_insert_with(|| Self::init_legacy_poc(device, fmt))
    }

    fn ensure_legacy_doc(&mut self) {
        let w = self.doc_width.max(1);
        let h = self.doc_height.max(1);
        let device = &self.device;
        let queue = &self.queue;
        let fmt = self.surface_format;
        let poc = self
            .legacy_poc
            .get_or_insert_with(|| Self::init_legacy_poc(device, fmt));
        let needs_alloc = poc
            .doc
            .as_ref()
            .is_none_or(|d| d.width != w || d.height != h);
        if needs_alloc {
            let (tex, view) = Self::create_doc_texture(device, w, h);
            let bg = Self::create_viewport_bind_group(
                device,
                &poc.viewport_bgl,
                &poc.viewport_uniform_buf,
                &view,
                &poc.doc_sampler_linear,
                &poc.doc_sampler_nearest,
            );
            let mut encoder =
                device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-clear-legacy-canvas"),
                });
            {
                let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-clear-legacy-canvas-pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &view,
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
            }
            queue.submit(Some(encoder.finish()));
            poc.doc = Some(LegacyDocSurface {
                _texture: tex,
                view,
                viewport_bind_group: bg,
                width: w,
                height: h,
            });
        }
    }

    pub fn clear_canvas(&mut self) {
        let Some(ref legacy) = self.legacy_poc.as_ref().and_then(|p| p.doc.as_ref()) else {
            return;
        };
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-clear-canvas"),
            });
        {
            let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-clear-canvas-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &legacy.view,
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
        }
        self.queue.submit(Some(encoder.finish()));
    }

    fn ensure_dab_capacity(&mut self, needed: usize) {
        let device = self.device.clone();
        let poc = self.ensure_legacy_poc();
        if needed <= poc.dab_instance_capacity {
            return;
        }
        let next_cap = needed.next_power_of_two().max(2048);
        poc.dab_instance_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-dab-instances"),
            size: (next_cap * std::mem::size_of::<DabInstance>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        poc.dab_instance_capacity = next_cap;
    }

    /// Phase 3 primary viewport render path: composites the full multi-layer Rust `Document`
    /// natively on DX12 in `Rgba16Float` via [`WgpuCompositor`] (28 blend modes, clipping chains,
    /// folders, comic frames, masks, screentones, expression color, adjustments, layer styles,
    /// 3-slice stack caching, WYSIWYG live strokes + dirty-rect scissor updates, onion skin,
    /// CMYK soft proof, value check, and pixel grid) + native GPU brush cursor ring overlay.
    #[allow(clippy::too_many_arguments)]
    pub fn render_document_frame(
        &mut self,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        viewport: &ViewportRect,
        camera: &CameraState,
        pending_dabs: &[DabInstance],
        dabs_are_eraser: bool,
        stroke_active: bool,
        cursor_cfg: &CursorConfig,
        cursor_local_phys: Option<(f32, f32)>,
        cursor_suppressed: bool,
    ) -> RenderOutcome {
        self.render_document_frame_with_brush(
            doc,
            scratch,
            display,
            viewport,
            camera,
            pending_dabs,
            dabs_are_eraser,
            stroke_active,
            &[],
            None,
            cursor_cfg,
            cursor_local_phys,
            cursor_suppressed,
        )
    }

    /// Acquires the swapchain surface texture (blocking on DXGI waitable latency object = 1 / VSync)
    /// BEFORE the caller performs its final non-blocking drain of pending nav/tablet rings, cutting
    /// up to 1 full scanout period (8–16.6 ms) of input-to-photon latency!
    pub fn acquire_frame_target(&mut self, viewport: &ViewportRect) -> Result<AcquiredFrame, RenderOutcome> {
        if self.device_error_flag.load(Ordering::Acquire) {
            return Err(RenderOutcome::DeviceLost);
        }
        if viewport.width_px == 0 || viewport.height_px == 0 {
            return Err(RenderOutcome::Skipped);
        }

        self.resize_surface(viewport.width_px, viewport.height_px);
        if self.device_error_flag.load(Ordering::Acquire) {
            return Err(RenderOutcome::DeviceLost);
        }
        let (vp_w, vp_h) = self.swapchain_size();
        if vp_w == 0 || vp_h == 0 {
            return Err(RenderOutcome::Skipped);
        }

        match &mut self.output {
            OutputTarget::Surface {
                surface,
                configured,
                #[cfg(not(target_os = "linux"))]
                pending_reconfigure,
                ..
            } => {
                if !*configured {
                    return Err(RenderOutcome::Skipped);
                }
                match surface.get_current_texture() {
                    wgpu::CurrentSurfaceTexture::Success(tex) => Ok(AcquiredFrame::Surface(tex)),
                    wgpu::CurrentSurfaceTexture::Suboptimal(tex) => {
                        // Present `tex` cleanly this frame.
                        // On Windows DX12, schedule a swapchain reconfigure for the next frame.
                        // On Linux Wayland (notably KDE KWin with fractional scaling / wp_viewport
                        // on NVIDIA), Vulkan can report `VK_SUBOPTIMAL_KHR` on every frame even
                        // when dimensions match; rebuilding the swapchain on every frame stalls
                        // the GPU pipeline and causes visible frame-drop hitches. Genuine size
                        // changes are already handled by `resize_surface`, and invalid swapchains
                        // return `Outdated`.
                        #[cfg(not(target_os = "linux"))]
                        {
                            *pending_reconfigure = true;
                        }
                        Ok(AcquiredFrame::Surface(tex))
                    }
                    wgpu::CurrentSurfaceTexture::Timeout
                    | wgpu::CurrentSurfaceTexture::Occluded => Err(RenderOutcome::Skipped),
                    wgpu::CurrentSurfaceTexture::Outdated => Err(RenderOutcome::NeedsReconfigure),
                    wgpu::CurrentSurfaceTexture::Lost => {
                        self.mark_device_error("Swapchain get_current_texture returned Lost");
                        Err(RenderOutcome::DeviceLost)
                    }
                    wgpu::CurrentSurfaceTexture::Validation => {
                        self.mark_device_error("Swapchain get_current_texture returned Validation");
                        Err(RenderOutcome::DeviceLost)
                    }
                }
            }
            OutputTarget::Headless { .. } => Ok(AcquiredFrame::Headless),
            #[cfg(target_os = "linux")]
            OutputTarget::External(_) => Ok(AcquiredFrame::Headless),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_document_frame_with_brush(
        &mut self,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        viewport: &ViewportRect,
        camera: &CameraState,
        pending_dabs: &[DabInstance],
        dabs_are_eraser: bool,
        stroke_active: bool,
        predicted_dabs: &[GpuBrushDab],
        dirty_doc_bounds: Option<DocBounds>,
        cursor_cfg: &CursorConfig,
        cursor_local_phys: Option<(f32, f32)>,
        cursor_suppressed: bool,
    ) -> RenderOutcome {
        let acquired = match self.acquire_frame_target(viewport) {
            Ok(frame) => frame,
            Err(outcome) => return outcome,
        };
        self.render_document_frame_into_acquired(
            acquired,
            doc,
            scratch,
            display,
            viewport,
            camera,
            pending_dabs,
            dabs_are_eraser,
            stroke_active,
            false,
            predicted_dabs,
            dirty_doc_bounds,
            cursor_cfg,
            cursor_local_phys,
            cursor_suppressed,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_document_frame_into_acquired(
        &mut self,
        acquired: AcquiredFrame,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        viewport: &ViewportRect,
        camera: &CameraState,
        pending_dabs: &[DabInstance],
        dabs_are_eraser: bool,
        stroke_active: bool,
        is_mask_stroke: bool,
        predicted_dabs: &[GpuBrushDab],
        dirty_doc_bounds: Option<DocBounds>,
        cursor_cfg: &CursorConfig,
        cursor_local_phys: Option<(f32, f32)>,
        cursor_suppressed: bool,
    ) -> RenderOutcome {
        if self.device_error_flag.load(Ordering::Acquire) {
            return RenderOutcome::DeviceLost;
        }
        self.doc_width = doc.dimensions.width.max(1);
        self.doc_height = doc.dimensions.height.max(1);

        let (vp_w, vp_h) = self.swapchain_size();
        if vp_w == 0 || vp_h == 0 {
            return RenderOutcome::Skipped;
        }

        let acquired_surface_tex = match acquired {
            AcquiredFrame::Surface(tex) => Some(tex),
            AcquiredFrame::Headless => None,
        };

        #[cfg(target_os = "linux")]
        let capture_offscreen = self.viewport_capture_offscreen(acquired_surface_tex.is_some(), vp_w, vp_h);
        let surface_view_owned;
        let target_view: &wgpu::TextureView = match (&acquired_surface_tex, &self.output) {
            (Some(tex), _) => {
                surface_view_owned = tex
                    .texture
                    .create_view(&wgpu::TextureViewDescriptor::default());
                &surface_view_owned
            }
            (None, OutputTarget::Headless { view, .. }) => view,
            #[cfg(target_os = "linux")]
            (None, OutputTarget::External(ext)) => &ext.view,
            _ => return RenderOutcome::Skipped,
        };
        #[cfg(target_os = "linux")]
        let target_view: &wgpu::TextureView = match &capture_offscreen {
            Some((_, view)) => view,
            None => target_view,
        };

        let dpr = viewport.safe_dpr();

        // Combine selection projection, compositor passes, marching ants, and GPU brush cursor
        // into ONE CommandEncoder + ONE queue.submit per frame (total <= 2 submits on live strokes)!
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-viewport-frame-encoder"),
            });
        crate::gpu_timing::ensure_installed(&self.device, &self.queue);
        crate::gpu_timing::begin(&mut encoder);

        // Project sparse R8Unorm selection mask (plus any live Select Pen / Select Eraser
        // stroke tiles) into viewport space so live brush strokes clip accurately to the active
        // selection AND animated GPU Marching Ants appear in real time while dragging!
        let live_sel_stroke = if self.brush_engine.is_active()
            && self.brush_engine.is_selection_brush_stroke()
        {
            let (pool_id, page_views, coord_to_slot) =
                self.brush_engine.active_stroke_atlas_with_id();
            Some(crate::selection::LiveSelectionStroke {
                pool_id,
                page_views,
                coord_to_slot,
                doc_width: doc.dimensions.width.max(1),
                doc_height: doc.dimensions.height.max(1),
                erase: self.brush_engine.is_selection_brush_erase(),
            })
        } else {
            None
        };
        self.selection_overlay
            .encode_viewport_mask_with_live_stroke(
                &self.device,
                &self.queue,
                &mut encoder,
                doc.selection.as_ref(),
                live_sel_stroke.as_ref(),
                camera,
                vp_w,
                vp_h,
                dpr,
            );

        let sel_vp_view_and_id =
            if self.selection_overlay.is_active() && !self.brush_engine.is_selection_brush_stroke()
            {
                Some((
                    self.selection_overlay.viewport_mask_view(),
                    self.selection_overlay.vp_mask_view_id(),
                ))
            } else {
                None
            };

        let gpu_overlay = if self.brush_engine.is_active() {
            Some(LiveGpuStrokeOverlay {
                brush_engine: &mut self.brush_engine,
                predicted_dabs,
                dirty_doc_bounds,
                live_impasto: None,
                selection_vp_mask: sel_vp_view_and_id.map(|(v, _)| v),
                selection_vp_mask_id: sel_vp_view_and_id.map(|(_, id)| id).unwrap_or(0),
                is_mask_stroke,
            })
        } else {
            None
        };

        let liq_ref = if self.liquify_engine.is_active() {
            Some(&self.liquify_engine)
        } else {
            None
        };

        // Route active Transform, Tool Preview, and Multiplayer Remote Drafts through
        // `WgpuCompositor`'s in-stack `Rgba16Float` pass so upper layers, blend modes, clipping
        // masks, adjustment layers, Value Check, CMYK soft proof, pixel grid, and Bayer dithering
        // apply accurately!
        let in_stack_overlays = InStackOverlays {
            transform_engine: if self.transform_engine.is_active() {
                Some(&mut self.transform_engine)
            } else {
                None
            },
            tool_preview: if self.tool_preview.is_active() {
                Some(&self.tool_preview)
            } else {
                None
            },
            // Always handed over: the compositor also needs to see a draft disappear
            // (revision change) to refresh its stack caches.
            remote_drafts: Some(&mut self.remote_drafts),
            in_flight_vector_stroke: self.in_flight_vector_stroke.as_ref(),
        };

        let t_encode = Instant::now();
        self.compositor.encode_viewport_frame_with_overlays(
            &self.device,
            &self.queue,
            &mut encoder,
            &mut self.tile_pool,
            doc,
            scratch,
            display,
            camera,
            vp_w,
            vp_h,
            dpr,
            pending_dabs,
            dabs_are_eraser,
            stroke_active,
            gpu_overlay,
            liq_ref,
            in_stack_overlays,
            target_view,
        );
        self.last_composite_encode_ns = t_encode.elapsed().as_nanos().min(u64::MAX as u128) as u64;

        // Phase 6: Floating selection pixels + animated display-resolution GPU Marching Ants
        if self.selection_overlay.has_visible_ants() {
            let ants_time = self.ants_start_instant.elapsed().as_secs_f32();
            self.selection_overlay.encode_floating_and_ants(
                &self.device,
                &self.queue,
                &mut encoder,
                doc.selection.as_ref(),
                camera,
                vp_w,
                vp_h,
                dpr,
                ants_time,
                target_view,
            );
        }

        // Native GPU brush cursor ring overlay (zero React latency, 240 Hz)
        let show_cursor = cursor_cfg.visible && !cursor_suppressed && cursor_local_phys.is_some();
        if show_cursor {
            let center = cursor_local_phys.unwrap_or((-1000.0, -1000.0));
            let cursor_bind_group = self.prepare_cursor_uniforms(
                cursor_cfg,
                camera,
                [vp_w as f32, vp_h as f32],
                center,
                dpr,
                true,
            );

            {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-cursor-overlay-pass"),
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
                pass.set_pipeline(&self.cursor_pipeline);
                pass.set_bind_group(0, cursor_bind_group, &[]);
                pass.draw(0..6, 0..1);
            }
        }

        // Submit the entire frame (selection + compositor + transform/tool/collab overlays + ants + cursor) in ONE submit!
        crate::gpu_timing::end(&mut encoder, "frame (all passes)");
        crate::gpu_timing::resolve(&mut encoder);
        #[cfg(target_os = "linux")]
        let capture = match self.pending_viewport_capture.take() {
            Some(reply) => self.encode_viewport_capture(
                &mut encoder,
                reply,
                acquired_surface_tex.as_ref().map(|f| &f.texture),
                capture_offscreen.as_ref().map(|(t, _)| t),
            ),
            None => None,
        };
        self.queue.submit(Some(encoder.finish()));
        #[cfg(target_os = "linux")]
        let acquired_surface_tex =
            self.discard_frame_rendered_offscreen(acquired_surface_tex, capture_offscreen.is_some());

        if let Some(frame) = acquired_surface_tex {
            self.stage_wayland_destination();
            self.queue.present(frame);
            self.commit_after_present_if_needed();
        } else {
            self.finish_offscreen_frame();
        }
        #[cfg(target_os = "linux")]
        if let Some(copy) = capture {
            self.finish_viewport_capture(copy);
        }
        crate::gpu_timing::collect(&self.device);

        let _ = (&self.instance, &self.adapter);
        RenderOutcome::Presented
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_frame(
        &mut self,
        viewport: &ViewportRect,
        camera: &CameraState,
        show_checkerboard: bool,
        matte_color: [f32; 4],
        pending_dabs: &[DabInstance],
        dabs_are_eraser: bool,
        cursor_cfg: &CursorConfig,
        cursor_local_phys: Option<(f32, f32)>,
        cursor_suppressed: bool,
    ) -> RenderOutcome {
        let acquired = match self.acquire_frame_target(viewport) {
            Ok(frame) => frame,
            Err(outcome) => return outcome,
        };
        self.render_frame_into_acquired(
            acquired,
            viewport,
            camera,
            show_checkerboard,
            matte_color,
            pending_dabs,
            dabs_are_eraser,
            cursor_cfg,
            cursor_local_phys,
            cursor_suppressed,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_frame_into_acquired(
        &mut self,
        acquired: AcquiredFrame,
        viewport: &ViewportRect,
        camera: &CameraState,
        show_checkerboard: bool,
        matte_color: [f32; 4],
        pending_dabs: &[DabInstance],
        dabs_are_eraser: bool,
        cursor_cfg: &CursorConfig,
        cursor_local_phys: Option<(f32, f32)>,
        cursor_suppressed: bool,
    ) -> RenderOutcome {
        if self.device_error_flag.load(Ordering::Acquire) {
            return RenderOutcome::DeviceLost;
        }
        let (vp_w, vp_h) = self.swapchain_size();
        if vp_w == 0 || vp_h == 0 {
            return RenderOutcome::Skipped;
        }

        // Lazily initialize legacy PoC pipelines & fallback doc texture only when this path runs
        self.ensure_legacy_doc();

        // Upload pending brush dab instances if any
        if !pending_dabs.is_empty() {
            self.ensure_dab_capacity(pending_dabs.len());
            let poc = self.legacy_poc.as_ref().expect("legacy_poc ensured");
            let dab_uniforms = DabUniforms {
                doc_size: [self.doc_width as f32, self.doc_height as f32],
                _pad: [0.0, 0.0],
            };
            self.queue
                .write_buffer(&poc.dab_uniform_buf, 0, bytemuck::bytes_of(&dab_uniforms));
            self.queue
                .write_buffer(&poc.dab_instance_buf, 0, bytemuck::cast_slice(pending_dabs));
        }

        // Upload viewport uniforms (exact match to formatArtboardTransform)
        let vp_uniforms = ViewportUniforms {
            viewport_size_phys: [vp_w as f32, vp_h as f32],
            doc_size: [self.doc_width as f32, self.doc_height as f32],
            pan_css: [camera.pan_x, camera.pan_y],
            zoom: camera.zoom.max(0.01),
            rotation_rad: camera.rotation.to_radians(),
            flip: [
                if camera.flip_x { -1.0 } else { 1.0 },
                if camera.flip_y { -1.0 } else { 1.0 },
            ],
            dpr: viewport.safe_dpr(),
            show_checkerboard: u32::from(show_checkerboard),
            matte_color,
        };
        {
            let poc = self.legacy_poc.as_ref().expect("legacy_poc ensured");
            self.queue.write_buffer(
                &poc.viewport_uniform_buf,
                0,
                bytemuck::bytes_of(&vp_uniforms),
            );
        }

        // Upload GPU brush cursor ring uniforms
        let dpr = viewport.safe_dpr();
        let show_cursor = cursor_cfg.visible && !cursor_suppressed && cursor_local_phys.is_some();
        let center = cursor_local_phys.unwrap_or((-1000.0, -1000.0));
        let cursor_bind_group = self
            .prepare_cursor_uniforms(
                cursor_cfg,
                camera,
                [vp_w as f32, vp_h as f32],
                center,
                dpr,
                show_cursor,
            )
            .clone();

        let acquired_surface_tex = match acquired {
            AcquiredFrame::Surface(tex) => Some(tex),
            AcquiredFrame::Headless => None,
        };

        let surface_view_owned;
        let target_view: &wgpu::TextureView = match (&acquired_surface_tex, &self.output) {
            (Some(tex), _) => {
                surface_view_owned = tex
                    .texture
                    .create_view(&wgpu::TextureViewDescriptor::default());
                &surface_view_owned
            }
            (None, OutputTarget::Headless { view, .. }) => view,
            #[cfg(target_os = "linux")]
            (None, OutputTarget::External(ext)) => &ext.view,
            _ => return RenderOutcome::Skipped,
        };
        #[cfg(target_os = "linux")]
        let capture_offscreen = self.viewport_capture_offscreen(acquired_surface_tex.is_some(), vp_w, vp_h);
        #[cfg(target_os = "linux")]
        let target_view: &wgpu::TextureView = match &capture_offscreen {
            Some((_, view)) => view,
            None => target_view,
        };

        let poc = self.legacy_poc.as_ref().expect("legacy_poc ensured");
        let legacy = poc.doc.as_ref().expect("legacy_doc ensured");

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-frame-encoder"),
            });

        // Pass 1: Stamp new brush dabs into the GPU document canvas texture
        if !pending_dabs.is_empty() {
            let mut dab_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-dab-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &legacy.view,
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
            dab_pass.set_pipeline(if dabs_are_eraser {
                &poc.dab_erase_pipeline
            } else {
                &poc.dab_paint_pipeline
            });
            dab_pass.set_bind_group(0, &poc.dab_bind_group, &[]);
            dab_pass.set_vertex_buffer(0, poc.dab_instance_buf.slice(..));
            dab_pass.draw(0..6, 0..(pending_dabs.len() as u32));
        }

        // Pass 2: Composite matte + artboard shadow/border + checkerboard + doc texture + GPU cursor
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-viewport-composite-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: matte_color[0] as f64,
                            g: matte_color[1] as f64,
                            b: matte_color[2] as f64,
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

            pass.set_pipeline(&poc.viewport_pipeline);
            pass.set_bind_group(0, &legacy.viewport_bind_group, &[]);
            pass.draw(0..3, 0..1);

            if show_cursor {
                pass.set_pipeline(&self.cursor_pipeline);
                pass.set_bind_group(0, &cursor_bind_group, &[]);
                pass.draw(0..6, 0..1);
            }
        }

        #[cfg(target_os = "linux")]
        let capture = match self.pending_viewport_capture.take() {
            Some(reply) => self.encode_viewport_capture(
                &mut encoder,
                reply,
                acquired_surface_tex.as_ref().map(|f| &f.texture),
                capture_offscreen.as_ref().map(|(t, _)| t),
            ),
            None => None,
        };
        self.queue.submit(Some(encoder.finish()));
        #[cfg(target_os = "linux")]
        let acquired_surface_tex =
            self.discard_frame_rendered_offscreen(acquired_surface_tex, capture_offscreen.is_some());

        if let Some(frame) = acquired_surface_tex {
            self.stage_wayland_destination();
            self.queue.present(frame);
            self.commit_after_present_if_needed();
        } else {
            self.finish_offscreen_frame();
        }
        #[cfg(target_os = "linux")]
        if let Some(copy) = capture {
            self.finish_viewport_capture(copy);
        }

        // Keep references alive through instance/adapter fields
        let _ = (&self.instance, &self.adapter);

        RenderOutcome::Presented
    }
}

#[cfg(test)]
mod startup_resilience_tests {
    use super::*;

    #[test]
    fn test_dx12_cold_startup_is_fast_and_parallel() {
        let _guard = crate::lock_dx12_test();
        let t0 = Instant::now();
        let renderer = GpuRenderer::new_with_options_uncached(
            SurfaceTarget::Headless {
                width: 128,
                height: 128,
            },
            1024,
            1024,
            128 * 1024 * 1024,
            GpuInitPreferences::default(),
        )
        .expect("DX12 renderer should initialize cleanly");
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "[startup_resilience_tests] Cold DX12 init on '{}' ({}): {:.1} ms",
            renderer.adapter_name(),
            renderer.composition_mode_label(),
            elapsed_ms
        );
        assert!(
            elapsed_ms < 10_000.0,
            "Cold DX12 init should complete well under 10s (was {elapsed_ms:.1} ms)"
        );
    }

    #[test]
    fn test_dx12_warp_software_fallback_renders_cleanly() {
        let _guard = crate::lock_dx12_test();
        let t0 = Instant::now();
        let mut renderer = GpuRenderer::new_with_options(
            SurfaceTarget::Headless {
                width: 128,
                height: 128,
            },
            256,
            256,
            64 * 1024 * 1024,
            GpuInitPreferences {
                power_preference: GpuPowerPreference::LowPower,
                force_software_adapter: true,
                force_cpu_renderer: false,
            },
        )
        .expect("WARP software DX12 adapter should initialize cleanly");
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "[startup_resilience_tests] WARP init on '{}' ({}): {:.1} ms",
            renderer.adapter_name(),
            renderer.composition_mode_label(),
            elapsed_ms
        );
        #[cfg(target_os = "windows")]
        assert!(
            renderer
                .adapter_name()
                .to_ascii_lowercase()
                .contains("basic render")
                || renderer.composition_mode_label().contains("WARP"),
            "Expected Microsoft Basic Render Driver (WARP), got '{}' ({})",
            renderer.adapter_name(),
            renderer.composition_mode_label()
        );
        // macOS: Metal has no software adapter, so the forced software mode starts on the GPU.
        #[cfg(target_os = "macos")]
        assert!(
            !renderer.is_software_adapter(),
            "Expected the Metal GPU, got '{}' ({})",
            renderer.adapter_name(),
            renderer.composition_mode_label()
        );
        // Linux: Mesa lavapipe, the software Vulkan driver (adapter name "llvmpipe ...").
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        assert!(
            renderer.is_software_adapter(),
            "Expected a software Vulkan adapter (lavapipe), got '{}' ({})",
            renderer.adapter_name(),
            renderer.composition_mode_label()
        );
        let doc = Document::new_blank(
            "warp-doc",
            "WARP Test",
            CanvasDimensions {
                width: 256,
                height: 256,
                dpi: 72,
            },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
            20,
        );
        let scratch = crate::memory::InMemoryScratchBackend::new();
        let cam = CameraState {
            pan_x: 64.0,
            pan_y: 64.0,
            zoom: 0.4,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let vp = ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 128,
            height_px: 128,
            dpr: 1.0,
        };
        let outcome = renderer.render_document_frame(
            &doc,
            Some(&scratch),
            &CompositorDisplayConfig::default(),
            &vp,
            &cam,
            &[],
            false,
            false,
            &CursorConfig::default(),
            None,
            true,
        );
        assert!(matches!(outcome, RenderOutcome::Presented));
        let (_w, _h, rgba) = renderer
            .readback_headless_rgba8()
            .expect("WARP headless readback");
        let center = (64 * 128 + 64) * 4;
        assert!(
            rgba[center] > 240 && rgba[center + 1] > 240 && rgba[center + 2] > 240,
            "Expected white canvas at center on WARP, got {:?}",
            &rgba[center..center + 4]
        );
    }

    #[test]
    fn test_adapter_priority_ranking_modes() {
        let hp = GpuInitPreferences {
            power_preference: GpuPowerPreference::HighPerformance,
            force_software_adapter: false,
            force_cpu_renderer: false,
        };
        assert!(
            GpuRenderer::adapter_priority_rank(wgpu::DeviceType::DiscreteGpu, hp)
                < GpuRenderer::adapter_priority_rank(wgpu::DeviceType::IntegratedGpu, hp)
        );
        assert!(
            GpuRenderer::adapter_priority_rank(wgpu::DeviceType::IntegratedGpu, hp)
                < GpuRenderer::adapter_priority_rank(wgpu::DeviceType::Cpu, hp)
        );

        let lp = GpuInitPreferences {
            power_preference: GpuPowerPreference::LowPower,
            force_software_adapter: false,
            force_cpu_renderer: false,
        };
        assert!(
            GpuRenderer::adapter_priority_rank(wgpu::DeviceType::IntegratedGpu, lp)
                < GpuRenderer::adapter_priority_rank(wgpu::DeviceType::DiscreteGpu, lp)
        );

        let sw = GpuInitPreferences {
            power_preference: GpuPowerPreference::HighPerformance,
            force_software_adapter: true,
            force_cpu_renderer: false,
        };
        assert_eq!(
            GpuRenderer::adapter_priority_rank(wgpu::DeviceType::Cpu, sw),
            0
        );
    }

    #[test]
    fn test_dx12_prewarm_and_vram_resize_renders_white() {
        let _guard = crate::lock_dx12_test();
        let mut renderer = GpuRenderer::new_with_options_uncached(
            SurfaceTarget::Headless {
                width: 1280,
                height: 800,
            },
            1920,
            1080,
            512 * 1024 * 1024,
            GpuInitPreferences::default(),
        )
        .expect("DX12 init");
        let prewarm_running = Arc::new(AtomicBool::new(true));
        renderer.spawn_background_prewarm(Arc::clone(&prewarm_running));

        let doc = Document::new_blank_with_texture(
            "repro-doc",
            "Untitled",
            CanvasDimensions {
                width: 1920,
                height: 1080,
                dpi: 300,
            },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
            None,
            50,
        );
        let scratch = crate::memory::InMemoryScratchBackend::new();
        let cam = CameraState {
            pan_x: 640.0,
            pan_y: 400.0,
            zoom: 0.377,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let vp = ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 1280,
            height_px: 800,
            dpr: 1.0,
        };
        let out1 = renderer.render_document_frame(
            &doc,
            Some(&scratch),
            &CompositorDisplayConfig::default(),
            &vp,
            &cam,
            &[],
            false,
            false,
            &CursorConfig::default(),
            None,
            true,
        );
        assert!(matches!(out1, RenderOutcome::Presented));
        let (_w, _h, rgba1) = renderer.readback_headless_rgba8().expect("readback 1");
        let c = (400 * 1280 + 640) * 4;
        eprintln!(
            "[repro] before resize center={:?}, fatal={}, val_errs={}",
            &rgba1[c..c + 4],
            renderer.device_error_flag.load(Ordering::Acquire),
            renderer.validation_error_count()
        );
        assert!(
            rgba1[c] > 240 && rgba1[c + 1] > 240 && rgba1[c + 2] > 240,
            "Expected white before resize, got {:?}",
            &rgba1[c..c + 4]
        );

        renderer.set_vram_budget(1024 * 1024 * 1024);
        let out2 = renderer.render_document_frame(
            &doc,
            Some(&scratch),
            &CompositorDisplayConfig::default(),
            &vp,
            &cam,
            &[],
            false,
            false,
            &CursorConfig::default(),
            None,
            true,
        );
        assert!(matches!(out2, RenderOutcome::Presented));
        let (_w, _h, rgba2) = renderer.readback_headless_rgba8().expect("readback 2");
        eprintln!(
            "[repro] after 1024MB resize center={:?}, fatal={}, val_errs={}",
            &rgba2[c..c + 4],
            renderer.device_error_flag.load(Ordering::Acquire),
            renderer.validation_error_count()
        );
        assert!(
            rgba2[c] > 240 && rgba2[c + 1] > 240 && rgba2[c + 2] > 240,
            "Expected white after 1024MB resize, got {:?}",
            &rgba2[c..c + 4]
        );
        std::thread::sleep(std::time::Duration::from_millis(2500));
        eprintln!(
            "[repro] post-prewarm fatal={}, val_errs={}",
            renderer.device_error_flag.load(Ordering::Acquire),
            renderer.validation_error_count()
        );
        prewarm_running.store(false, Ordering::SeqCst);
        assert!(!renderer.device_error_flag.load(Ordering::Acquire));
        assert_eq!(renderer.validation_error_count(), 0);
    }
}
