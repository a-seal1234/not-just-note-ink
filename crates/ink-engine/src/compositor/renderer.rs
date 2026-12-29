//! Complete Native `wgpu` + WGSL Layer Compositor (`WgpuCompositor`).
//!
//! Executes the full InkStudio layer pipeline on DX12 in `Rgba16Float` precision:
//! - Instanced frustum-culled tile rendering with automatic LOD 0..=3 compute mipmaps
//! - All 28 blend modes, clipping chains, pass-through & isolated folders, comic frame folders
//! - Non-destructive 8-bit layer masks, CSP expression color, two-tone tint, 1-bit screentones
//! - Non-destructive adjustment layers (`curves`, `levels`, `gradient-map`, `color-balance`)
//! - Non-destructive layer styles (`stroke`, `dropShadow`, `outerGlow`) with LRU surface cache
//! - 3-slice baked stack caching (`below_active_cache`, `active_unit_surface`, `above_active_cache`)
//!   with WYSIWYG in-stack live stroke compositing & dirty-rect scissor updates
//! - Viewport display passes (onion skin, CMYK soft proof + gamut warning, value check, pixel grid)
//! - Headless document-space GPU flattening (`render_document_flattened`) & layer thumbnails

// Phase 2 debug: log to browser console on wasm32, stderr elsewhere.
#[cfg(target_arch = "wasm32")]
fn vec_log(msg: &str) {
    web_sys::console::log_1(&msg.into());
}
#[cfg(not(target_arch = "wasm32"))]
fn vec_log(msg: &str) {
    eprintln!("{}", msg);
}

use super::frame_geometry::{build_frame_border_triangles, triangulate_polygon};
use super::layer_tree::{
    build_layer_tree, flatten_layer_tree_to_units, folder_is_true_pass_through,
    group_tree_nodes_for_compositing, is_node_visible, layer_has_active_mask, AboveSliceStrategy,
    CompositingUnit, LayerTreeNode, TreeNodeRenderGroup,
};
use super::lut::{parse_adjustment_data, AdjustmentLutCache, ParsedAdjustment};
use super::shaders::{
    blend_mode_needs_backdrop, blend_mode_to_code, build_adjustment_shader_wgsl,
    build_blit_normal_shader_wgsl, build_blit_shader_wgsl, build_layer_quad_normal_shader_wgsl,
    build_layer_quad_shader_wgsl, build_layer_tile_normal_shader_wgsl,
    build_layer_tile_shader_wgsl, build_live_stroke_merge_wgsl, FRAME_POLY_SHADER_WGSL,
    IMPASTO_HEIGHT_PROJECT_WGSL, IMPASTO_LIGHTING_WGSL, LAYER_STYLES_COMPOSITE_WGSL,
    LIVE_DAB_VIEWPORT_WGSL, NEIGHBOR_GHOST_WGSL, SEPARABLE_ALPHA_BLUR_WGSL,
    SPARSE_MASK_PROJECT_WGSL, sparse_stroke_project_wgsl, STROKE_SDF_HORIZ_WGSL,
    STROKE_SDF_VERT_WGSL, VIEWPORT_PRESENT_WGSL,
};
use super::stack_cache::{
    calculate_doc_bounds_of_css_rect, calculate_visible_doc_bounds, doc_bounds_to_scissor,
    hash_camera_and_viewport, hash_compositing_unit, hash_compositing_unit_settings,
    hash_doc_layer_quads, select_lod_for_zoom, tile_intersects_viewport, DocBounds, Fnv1a64,
    LayerStackCacheTracker, ScissorRect, StackCacheStats,
};
use super::targets::{
    CompositorTargets, DocMaskCache, DocMaskSig, StyledLayerCache, SurfaceRgba16F, SurfaceRgba8,
};
use super::{
    hex_to_rgb_f32, parse_layer_styles, CompositorDisplayConfig, FlattenOptions, OnionSkinFrame,
    ParsedLayerStyles, SoftProofConfig,
};
use crate::gpu_texture::EngineTextures;
use crate::brush::{
    procedural_tips::{cached_builtin_paper_mip_pyramid_r8, canonical_paper_id},
    CspBrushCombineMode, GpuBrushDab, GpuBrushEngine,
};
use crate::document::{
    BlendMode, CanvasColorMode, CanvasDimensions, CanvasTextureConfig, Document, ExpressionColor,
    ImpastoLayerLight, LayerNode, LayerNodeMeta, LayerQuadBuffer, LayerQuadSlot, LayerType,
    NeighborPageSlot, NeighborSlotTexture, ToneDensityType,
};
use crate::memory::{
    binarize_solid_rgba16f, ensure_grid_lod_tile_recursive_with_mono, layer_mono_mipmap_threshold,
    regenerate_grid_lods_batched_with_mono, GpuTileKey, GpuTilePool, ScratchBackend,
};
use crate::stroke::DabInstance;
use crate::tiles::{TileCoord, TILE_SIZE};
use crate::types::CameraState;
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::num::NonZeroU64;
use std::sync::{Arc, OnceLock};

const CLEAR_SURFACE_WGSL: &str = r#"
@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    let x = f32((vid << 1u) & 2u);
    let y = f32(vid & 2u);
    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
}
"#;

// ============================================================================
// GPU Pod Uniform & Vertex Structs (16-byte aligned, matching WGSL byte-for-byte)
// ============================================================================

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LayerTileUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    layer_opacity: f32,
    flags0: [u32; 4],
    expr_flags: [u32; 4],
    tone_flags: [u32; 4],
    tone_params: [f32; 4],
    layer_color_and_mono: [f32; 4],
    layer_sub_color: [f32; 4],
    /// `[offset_x, offset_y, texel_px, texture_mix]`
    tone_ext: [f32; 4],
    /// `[map_mode, invert_texture, reflect_opacity, _]`
    tone_ext_flags: [u32; 4],
    /// Posterization steps as a 4x4 matrix (rows 11-14 of the WGSL struct).
    tone_post: [f32; 16],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub(crate) struct TileInstanceGpu {
    pub(crate) tile_origin_doc: [f32; 2],
    pub(crate) tile_size_doc: [f32; 2],
    pub(crate) atlas_slice: i32,
    pub(crate) mask_slice: i32,
    pub(crate) mask_default: f32,
    pub(crate) _pad: f32,
    pub(crate) neighbors_cardinal: [i32; 4],      // (L, R, T, B); -1 = empty, -2 = clamp-to-self
    pub(crate) neighbors_diag: [i32; 4],          // (TL, TR, BL, BR)
    pub(crate) mask_neighbors_cardinal: [i32; 4], // (L, R, T, B); -1 = mask_default, -2 = clamp-to-self
    pub(crate) mask_neighbors_diag: [i32; 4],     // (TL, TR, BL, BR)
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LayerQuadUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    opacity: f32,
    draw_rect: [f32; 4],
    base_rect: [f32; 4],
    lod_rect: [f32; 4],
    flags: [u32; 4],
    flags2: [u32; 4],
}

/// Continuous-Scroll neighbor ghost page uniforms. Field order mirrors
/// `NeighborGhostUniforms` in `shaders/neighbor_ghost.rs` byte-for-byte (96 bytes).
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct NeighborGhostUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    opacity: f32,
    world_rect: [f32; 4],
    backdrop_rgba: [f32; 4],
    flags: [u32; 4],
}

struct GpuLayerQuadTexture {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    width: u32,
    height: u32,
    version: u64,
    bytes: u64,
}

/// Transient per-layer RGBA8 GPU texture cache for decoupled `PdfLinked` quads.
/// Completely independent from `SparseLayerGrid` and the `Rgba16Float` `GpuTilePool`.
struct LayerQuadGpuCache {
    textures: HashMap<(String, String, LayerQuadSlot), GpuLayerQuadTexture>,
    fallback_view: wgpu::TextureView,
    total_bytes: u64,
}

impl LayerQuadGpuCache {
    fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-comp-layer-quad-fallback"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[0u8, 0, 0, 0],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let fallback_view = tex.create_view(&wgpu::TextureViewDescriptor::default());
        Self {
            textures: HashMap::new(),
            fallback_view,
            total_bytes: 0,
        }
    }

    fn sync_slot(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        doc_id: &str,
        layer_id: &str,
        slot: LayerQuadSlot,
        buf: Option<&LayerQuadBuffer>,
    ) {
        let key = (doc_id.to_string(), layer_id.to_string(), slot);
        let Some(buf) = buf else {
            if let Some(removed) = self.textures.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
            return;
        };

        let needs_upload = match self.textures.get(&key) {
            Some(existing) if existing.version == buf.version => false,
            _ => true,
        };
        if !needs_upload {
            return;
        }

        let same_dims = self
            .textures
            .get(&key)
            .is_some_and(|e| e.width == buf.width && e.height == buf.height);

        if !same_dims {
            if let Some(removed) = self.textures.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
            let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
                label: Some(match slot {
                    LayerQuadSlot::Base => "ink-comp-pdf-quad-base",
                    LayerQuadSlot::Lod => "ink-comp-pdf-quad-lod",
                }),
                size: wgpu::Extent3d {
                    width: buf.width.max(1),
                    height: buf.height.max(1),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            let bytes = (buf.width as u64) * (buf.height as u64) * 4;
            self.total_bytes = self.total_bytes.saturating_add(bytes);
            self.textures.insert(
                key.clone(),
                GpuLayerQuadTexture {
                    texture,
                    view,
                    width: buf.width,
                    height: buf.height,
                    version: 0,
                    bytes,
                },
            );
        }

        if let Some(entry) = self.textures.get_mut(&key) {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &entry.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &buf.rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(buf.width * 4),
                    rows_per_image: Some(buf.height),
                },
                wgpu::Extent3d {
                    width: buf.width,
                    height: buf.height,
                    depth_or_array_layers: 1,
                },
            );
            entry.version = buf.version;
        }
    }

    fn views_for(&self, doc_id: &str, layer_id: &str) -> (&wgpu::TextureView, &wgpu::TextureView) {
        let base_key = (doc_id.to_string(), layer_id.to_string(), LayerQuadSlot::Base);
        let lod_key = (doc_id.to_string(), layer_id.to_string(), LayerQuadSlot::Lod);
        let base_view = self
            .textures
            .get(&base_key)
            .map(|e| &e.view)
            .unwrap_or(&self.fallback_view);
        let lod_view = self
            .textures
            .get(&lod_key)
            .map(|e| &e.view)
            .unwrap_or(&self.fallback_view);
        (base_view, lod_view)
    }

    fn invalidate_document(&mut self, doc_id: &str) {
        self.textures.retain(|(d, _, _), entry| {
            if d == doc_id {
                self.total_bytes = self.total_bytes.saturating_sub(entry.bytes);
                false
            } else {
                true
            }
        });
    }

    fn clear(&mut self) {
        self.textures.clear();
        self.total_bytes = 0;
    }

    fn allocated_vram_bytes(&self) -> u64 {
        self.total_bytes
    }
}

/// Transient per-page RGBA8 GPU texture cache for Continuous-Scroll neighbor ghost pages.
/// Mirrors [`LayerQuadGpuCache`] (version-skip upload + `Rgba8Unorm` recreation on dimension
/// change) but keyed by `(doc_id, page_id)` instead of layer slots. Completely independent
/// from `SparseLayerGrid` and the `Rgba16Float` `GpuTilePool`.
struct NeighborGhostGpuCache {
    textures: HashMap<(String, String), GpuLayerQuadTexture>,
    fallback_view: wgpu::TextureView,
    total_bytes: u64,
}

impl NeighborGhostGpuCache {
    fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-comp-neighbor-ghost-fallback"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[0u8, 0, 0, 0],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let fallback_view = tex.create_view(&wgpu::TextureViewDescriptor::default());
        Self {
            textures: HashMap::new(),
            fallback_view,
            total_bytes: 0,
        }
    }

    fn sync_slot(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        doc_id: &str,
        page_id: &str,
        buf: Option<&NeighborSlotTexture>,
    ) {
        let key = (doc_id.to_string(), page_id.to_string());
        let Some(buf) = buf else {
            if let Some(removed) = self.textures.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
            return;
        };

        let needs_upload = match self.textures.get(&key) {
            Some(existing) if existing.version == buf.version => false,
            _ => true,
        };
        if !needs_upload {
            return;
        }

        let same_dims = self
            .textures
            .get(&key)
            .is_some_and(|e| e.width == buf.width && e.height == buf.height);

        if !same_dims {
            if let Some(removed) = self.textures.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
            let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
                label: Some("ink-comp-neighbor-ghost-tex"),
                size: wgpu::Extent3d {
                    width: buf.width.max(1),
                    height: buf.height.max(1),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            let bytes = (buf.width as u64) * (buf.height as u64) * 4;
            self.total_bytes = self.total_bytes.saturating_add(bytes);
            self.textures.insert(
                key.clone(),
                GpuLayerQuadTexture {
                    texture,
                    view,
                    width: buf.width,
                    height: buf.height,
                    version: 0,
                    bytes,
                },
            );
        }

        if let Some(entry) = self.textures.get_mut(&key) {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &entry.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &buf.rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(buf.width * 4),
                    rows_per_image: Some(buf.height),
                },
                wgpu::Extent3d {
                    width: buf.width,
                    height: buf.height,
                    depth_or_array_layers: 1,
                },
            );
            entry.version = buf.version;
        }
    }

    fn view_for(&self, doc_id: &str, page_id: &str) -> &wgpu::TextureView {
        self.textures
            .get(&(doc_id.to_string(), page_id.to_string()))
            .map(|e| &e.view)
            .unwrap_or(&self.fallback_view)
    }

    fn invalidate_document(&mut self, doc_id: &str) {
        self.textures.retain(|(d, _), entry| {
            if d == doc_id {
                self.total_bytes = self.total_bytes.saturating_sub(entry.bytes);
                false
            } else {
                true
            }
        });
    }
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct BlitUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    opacity: f32,
    flags: [u32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct AdjustmentUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    opacity: f32,
    flags: [u32; 4],
    cb_shadows: [f32; 4],
    cb_midtones: [f32; 4],
    cb_highlights: [f32; 4],
    blend_flags: [u32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct BlurUniforms {
    viewport_size_phys: [f32; 2],
    direction: [f32; 2],
    /// `[radius_px, zoom, rotation_rad, dpr]`
    params: [f32; 4],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    flip: [f32; 2],
    _pad: [f32; 2],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LayerStylesUniforms {
    viewport_size_phys: [f32; 2],
    shadow_offset_px: [f32; 2],
    params0: [f32; 4],
    params1: [f32; 4],
    flags: [u32; 4],
    stroke_color: [f32; 4],
    glow_color: [f32; 4],
    shadow_color: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct FramePolyUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    _pad: f32,
    color: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct FramePolyVertex {
    doc_pos: [f32; 2],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ViewportPresentUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    canvas_shadow: f32,
    matte_color: [f32; 4],
    gamut_warning_color: [f32; 4],
    flags0: [u32; 4],
    flags1: [u32; 4],
    canvas_tex_params: [f32; 4],
    scene_info: [f32; 4],
    /// `[ghosts_active, _pad, _pad, _pad]` — Continuous-Scroll neighbor ghost exemption.
    ghost_flags: [u32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LiveDabUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    _pad: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct SparseTileInst {
    tile_origin_doc: [f32; 2],
    slot_f: f32,
    /// For sparse masks: `mask_default` (`0.0..=1.0`); for sparse strokes: the Monochrome
    /// threshold (`0.0..=1.0`) used when the projector binarizes direct-replace tiles.
    aux_f: f32,
    neighbors_cardinal: [i32; 4], // (L, R, T, B)
    neighbors_diag: [i32; 4],     // (TL, TR, BL, BR)
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ImpastoTileInst {
    tile_origin_doc: [f32; 2],
    tile_span: f32,
    slot_center: i32,
    neighbors_cardinal: [i32; 4], // (L, R, T, B)
    neighbors_diag: [i32; 4],     // (TL, TR, BL, BR)
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ImpastoLightUniforms {
    viewport_size_phys: [f32; 2],
    inv_viewport_size: [f32; 2],
    light_dir: [f32; 4],
    params0: [f32; 4],
    params1: [f32; 4],
}

/// Group-1 uniforms of the fused live-stroke pass (`fs_fused` in `live_dab.rs`).
/// `modes = [layer_blend_code, above_blend_code, flags, 0]` with flags bit0 = has below
/// slice, bit1 = has above slice; `params.x` = unit opacity (pass-through inheritance).
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LiveFusedCompositeUniforms {
    modes: [u32; 4],
    params: [f32; 4],
}

/// What the fused live pass composites around the merged active layer, all in one draw:
/// `BelowCache` underneath, then the merged layer, then the baked `AboveCache` on top.
#[derive(Debug, Clone, Copy)]
struct LiveFusedComposite {
    layer_blend: BlendMode,
    unit_opacity: f32,
    has_below: bool,
    above_blend: Option<BlendMode>,
}

/// A just-committed GPU stroke whose live preview is still on screen: the next non-live frame
/// only re-composites the stroke's area (plus the last predicted-dab head) instead of the
/// whole viewport, because outside it FinalScene already matches the committed layer.
#[derive(Debug, Clone)]
struct PendingStrokeCommit {
    doc_id: String,
    layer_id: String,
    camera_sig: u64,
    doc_rect: DocBounds,
    predicted_scissor: Option<ScissorRect>,
    unit_settings_sig: Option<u64>,
}

/// Fused live pass is on by default; `INK_LIVE_FUSED=0` falls back to the 4-pass path (A/B).
fn live_fused_enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var("INK_LIVE_FUSED").map_or(true, |v| v.trim() != "0"))
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LiveStrokeMergeUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    layer_opacity: f32,
    flags0: [u32; 4],
    expr_flags: [u32; 4],
    tone_flags: [u32; 4],
    tone_params: [f32; 4],
    layer_color_and_mono: [f32; 4],
    layer_sub_color: [f32; 4],
    brush_params: [f32; 4],
    tone_ext: [f32; 4],
    tone_ext_flags: [u32; 4],
    pigment: [f32; 4],
    tone_post: [f32; 16],
}

// ============================================================================
// Surface addressing & per-frame staging arenas (zero per-pass buffer allocs)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum SurfaceId {
    FinalScene,
    BackdropScratch,
    BelowCache,
    AboveCache,
    ActiveUnit,
    ActiveBase,
    LiveStroke,
    Folder(usize),
    ClipMask(usize),
    FrameMask(usize),
    StyleSrc,
    StyleBlurTmp,
    StyleShadowBlur,
    StyleGlowBlur,
    StyleStrokeDilateTmp,
    StyleStrokeDilate,
    StyleCompositeOut,
    ImpastoColorScratch,
    ImpastoLitScratch,
    RemoteDraftLayer,
}

fn get_surface(targets: &CompositorTargets, id: SurfaceId) -> &SurfaceRgba16F {
    match id {
        SurfaceId::FinalScene => &targets.final_scene,
        SurfaceId::BackdropScratch => targets
            .backdrop_scratch
            .as_ref()
            .expect("backdrop_scratch ensured"),
        SurfaceId::BelowCache => targets
            .below_active_cache
            .as_ref()
            .expect("below_active_cache ensured"),
        SurfaceId::AboveCache => targets
            .above_active_cache
            .as_ref()
            .expect("above_active_cache ensured"),
        SurfaceId::ActiveUnit => targets
            .active_unit_surface
            .as_ref()
            .expect("active_unit_surface ensured"),
        SurfaceId::ActiveBase => targets
            .active_layer_base_surface
            .as_ref()
            .expect("active_layer_base_surface ensured"),
        SurfaceId::LiveStroke => targets
            .live_stroke_surface
            .as_ref()
            .expect("live_stroke_surface ensured"),
        SurfaceId::Folder(d) => &targets.folder_stack[d],
        SurfaceId::ClipMask(d) => &targets.clip_mask_stack[d],
        SurfaceId::FrameMask(d) => &targets.frame_mask_stack[d],
        SurfaceId::StyleSrc => targets.style_src.as_ref().expect("style_src ensured"),
        SurfaceId::StyleBlurTmp => targets
            .style_blur_tmp
            .as_ref()
            .expect("style_blur_tmp ensured"),
        SurfaceId::StyleShadowBlur => targets
            .style_shadow_blur
            .as_ref()
            .expect("style_shadow_blur ensured"),
        SurfaceId::StyleGlowBlur => targets
            .style_glow_blur
            .as_ref()
            .expect("style_glow_blur ensured"),
        SurfaceId::StyleStrokeDilateTmp => targets
            .style_stroke_dilate_tmp
            .as_ref()
            .expect("style_stroke_dilate_tmp ensured"),
        SurfaceId::StyleStrokeDilate => targets
            .style_stroke_dilate
            .as_ref()
            .expect("style_stroke_dilate ensured"),
        SurfaceId::StyleCompositeOut => targets
            .style_composite_out
            .as_ref()
            .expect("style_composite_out ensured"),
        SurfaceId::ImpastoColorScratch => targets
            .impasto_color_scratch
            .as_ref()
            .expect("impasto_color_scratch ensured"),
        SurfaceId::ImpastoLitScratch => targets
            .impasto_lit_scratch
            .as_ref()
            .expect("impasto_lit_scratch ensured"),
        SurfaceId::RemoteDraftLayer => targets
            .remote_draft_layer_surface
            .as_ref()
            .expect("remote_draft_layer_surface ensured"),
    }
}

pub(crate) struct FrameArenas {
    uniform_buf: wgpu::Buffer,
    uniform_capacity: usize,
    uniform_align: usize,
    uniform_staging: Vec<u8>,

    tile_inst_buf: wgpu::Buffer,
    tile_inst_capacity: usize,
    tile_inst_staging: Vec<u8>,

    poly_vert_buf: wgpu::Buffer,
    poly_vert_capacity: usize,
    poly_vert_staging: Vec<u8>,

    dab_inst_buf: wgpu::Buffer,
    dab_inst_capacity: usize,
    dab_inst_staging: Vec<u8>,

    flush_count: u64,

    // Reusable per-frame CPU scratch buffers & O(1) LOD parent occupancy/solid cache
    // (eliminates per-frame Vec/HashMap/HashSet churn and 64x LOD tile probes at 120-240 Hz!)
    scratch_needed_layers: Vec<bool>,
    scratch_visible_entries: Vec<(TileCoord, i32, i32)>,
    scratch_visible_slots: HashMap<TileCoord, i32>,
    lod_summary_cache: HashMap<(u32, u32, u8), CachedLodLayerSummary>,
}

/// Memoized per-layer LOD 1..=MAX_TILE_LOD parent occupancy & uniform solid-color map, computed
/// in a single O(N_tiles) pass and reused across all frames while `layer_version` is unchanged.
struct CachedLodLayerSummary {
    layer_version: u64,
    doc_w: u32,
    doc_h: u32,
    mono_thresh: Option<u8>,
    /// Every populated parent coord -> `Some(rgba16f)` if every in-bounds LOD-0 child shares
    /// that uniform solid color (binarized when `mono_thresh` is `Some`), or `None` if mixed/non-solid.
    parents: HashMap<TileCoord, Option<[u16; 4]>>,
}

impl FrameArenas {
    #[allow(clippy::too_many_arguments)]
    fn get_or_build_lod_summary(
        &mut self,
        doc_key: u32,
        layer_key: u32,
        layer: &LayerNode,
        lod: u8,
        doc_w: u32,
        doc_h: u32,
        mono_thresh: Option<u8>,
    ) -> &CachedLodLayerSummary {
        let key = (doc_key, layer_key, lod);
        let ver = layer.grid.layer_version;
        let hit = self.lod_summary_cache.get(&key).is_some_and(|e| {
            e.layer_version == ver
                && e.doc_w == doc_w
                && e.doc_h == doc_h
                && e.mono_thresh == mono_thresh
        });
        if !hit {
            let scale = 1i32 << lod;
            let doc_tiles_x = doc_w.max(1).div_ceil(TILE_SIZE as u32) as i32;
            let doc_tiles_y = doc_h.max(1).div_ceil(TILE_SIZE as u32) as i32;
            // (in_bounds_tile_count, uniform_solid_state):
            // None => mixed/non-solid, Some(c) => all in-bounds tiles seen so far have solid `c`
            let mut accum: HashMap<TileCoord, (u32, Option<[u16; 4]>)> = HashMap::new();
            for (&coord, tile) in &layer.grid.tiles {
                let pcoord = TileCoord::new(coord.tx.div_euclid(scale), coord.ty.div_euclid(scale));
                let in_bounds = coord.tx >= 0
                    && coord.ty >= 0
                    && coord.tx < doc_tiles_x
                    && coord.ty < doc_tiles_y;
                if !in_bounds {
                    accum.entry(pcoord).or_insert((0, None));
                    continue;
                }
                let solid = tile.solid_rgba16f().map(|s| match mono_thresh {
                    Some(thresh) => binarize_solid_rgba16f(s, thresh),
                    None => s,
                });
                accum
                    .entry(pcoord)
                    .and_modify(|(cnt, state)| {
                        *cnt += 1;
                        match (*state, solid) {
                            (Some(prev), Some(cur)) if prev == cur => {}
                            _ => *state = None,
                        }
                    })
                    .or_insert((1, solid));
            }
            let mut parents = HashMap::with_capacity(accum.len());
            for (pcoord, (cnt, state)) in accum {
                let start_tx = (pcoord.tx * scale).max(0);
                let start_ty = (pcoord.ty * scale).max(0);
                let end_tx = (pcoord.tx * scale + scale).min(doc_tiles_x);
                let end_ty = (pcoord.ty * scale + scale).min(doc_tiles_y);
                let expected = if end_tx > start_tx && end_ty > start_ty {
                    ((end_tx - start_tx) * (end_ty - start_ty)) as u32
                } else {
                    0
                };
                let uniform = if expected > 0 && cnt == expected {
                    state
                } else {
                    None
                };
                parents.insert(pcoord, uniform);
            }
            if self.lod_summary_cache.len() > 512 {
                self.lod_summary_cache.clear();
            }
            self.lod_summary_cache.insert(
                key,
                CachedLodLayerSummary {
                    layer_version: ver,
                    doc_w,
                    doc_h,
                    mono_thresh,
                    parents,
                },
            );
        }
        self.lod_summary_cache
            .get(&key)
            .expect("lod summary cached")
    }
    fn new(device: &wgpu::Device) -> Self {
        Self::new_with_capacities(
            device,
            4 * 1024 * 1024, // 4 MB = 16,384 passes per frame
            4 * 1024 * 1024, // 4 MB = 131,072 tile instances
            1024 * 1024,     // 1 MB = 131,072 vertices
            1024 * 1024,     // 1 MB = 32,768 dabs
        )
    }

    pub(crate) fn new_with_capacities(
        device: &wgpu::Device,
        uniform_capacity: usize,
        tile_inst_capacity: usize,
        poly_vert_capacity: usize,
        dab_inst_capacity: usize,
    ) -> Self {
        let uniform_align = (device.limits().min_uniform_buffer_offset_alignment as usize).max(256);
        let uniform_capacity = uniform_capacity.max(uniform_align);
        let tile_inst_capacity = tile_inst_capacity.max(64);
        let poly_vert_capacity = poly_vert_capacity.max(64);
        let dab_inst_capacity = dab_inst_capacity.max(64);

        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-comp-uniform-arena"),
            size: uniform_capacity as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let tile_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-comp-tile-inst-arena"),
            size: tile_inst_capacity as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let poly_vert_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-comp-poly-vert-arena"),
            size: poly_vert_capacity as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let dab_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-comp-dab-inst-arena"),
            size: dab_inst_capacity as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        Self {
            uniform_buf,
            uniform_capacity,
            uniform_align,
            uniform_staging: Vec::with_capacity(uniform_capacity.min(64 * 1024)),
            tile_inst_buf,
            tile_inst_capacity,
            tile_inst_staging: Vec::with_capacity(tile_inst_capacity.min(64 * 1024)),
            poly_vert_buf,
            poly_vert_capacity,
            poly_vert_staging: Vec::with_capacity(poly_vert_capacity.min(16 * 1024)),
            dab_inst_buf,
            dab_inst_capacity,
            dab_inst_staging: Vec::with_capacity(dab_inst_capacity.min(16 * 1024)),
            flush_count: 0,
            scratch_needed_layers: Vec::with_capacity(64),
            scratch_visible_entries: Vec::with_capacity(128),
            scratch_visible_slots: HashMap::with_capacity(128),
            lod_summary_cache: HashMap::with_capacity(64),
        }
    }

    #[inline]
    fn allocated_vram_bytes(&self) -> u64 {
        (self.uniform_capacity as u64)
            .saturating_add(self.tile_inst_capacity as u64)
            .saturating_add(self.poly_vert_capacity as u64)
            .saturating_add(self.dab_inst_capacity as u64)
    }

    /// Shrinks staging arenas back to baseline sizes on idle if an unusually dense frame grew
    /// them past baseline, also trimming oversized CPU staging Vec capacities.
    /// Returns `true` if `uniform_buf` was replaced (requiring `bg_cache.clear()`).
    fn shrink_to_baseline_if_oversized(&mut self, device: &wgpu::Device) -> bool {
        const BASE_UNIFORM: usize = 4 * 1024 * 1024;
        const BASE_TILE_INST: usize = 4 * 1024 * 1024;
        const BASE_POLY_VERT: usize = 1024 * 1024;
        const BASE_DAB_INST: usize = 1024 * 1024;

        let mut replaced_uniform = false;
        if self.uniform_capacity > BASE_UNIFORM {
            self.uniform_capacity = BASE_UNIFORM;
            self.uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-comp-uniform-arena"),
                size: self.uniform_capacity as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            replaced_uniform = true;
        }
        if self.tile_inst_capacity > BASE_TILE_INST {
            self.tile_inst_capacity = BASE_TILE_INST;
            self.tile_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-comp-tile-inst-arena"),
                size: self.tile_inst_capacity as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        if self.poly_vert_capacity > BASE_POLY_VERT {
            self.poly_vert_capacity = BASE_POLY_VERT;
            self.poly_vert_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-comp-poly-vert-arena"),
                size: self.poly_vert_capacity as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        if self.dab_inst_capacity > BASE_DAB_INST {
            self.dab_inst_capacity = BASE_DAB_INST;
            self.dab_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-comp-dab-inst-arena"),
                size: self.dab_inst_capacity as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        self.uniform_staging.clear();
        if self.uniform_staging.capacity() > 256 * 1024 {
            self.uniform_staging.shrink_to(64 * 1024);
        }
        self.tile_inst_staging.clear();
        if self.tile_inst_staging.capacity() > 256 * 1024 {
            self.tile_inst_staging.shrink_to(64 * 1024);
        }
        self.poly_vert_staging.clear();
        if self.poly_vert_staging.capacity() > 128 * 1024 {
            self.poly_vert_staging.shrink_to(16 * 1024);
        }
        self.dab_inst_staging.clear();
        if self.dab_inst_staging.capacity() > 128 * 1024 {
            self.dab_inst_staging.shrink_to(16 * 1024);
        }
        replaced_uniform
    }

    #[inline]
    fn aligned_uniform_size(&self, raw_bytes: usize) -> usize {
        if raw_bytes == 0 {
            0
        } else {
            raw_bytes.div_ceil(self.uniform_align) * self.uniform_align
        }
    }

    /// Atomically guarantees room for a paired draw's uniform AND geometry/instance payloads
    /// BEFORE pushing either, so a mid-frame flush can NEVER split a draw's uniform offset
    /// from its vertex/instance slice.
    pub(crate) fn ensure_capacity(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        uniform_bytes: usize,
        tile_inst_bytes: usize,
        poly_vert_bytes: usize,
        dab_inst_bytes: usize,
    ) {
        let u_slot = self.aligned_uniform_size(uniform_bytes);
        let need_flush = (u_slot > 0 && self.uniform_staging.len() + u_slot > self.uniform_capacity)
            || (tile_inst_bytes > 0
                && (tile_inst_bytes > self.tile_inst_capacity
                    || self.tile_inst_staging.len() + tile_inst_bytes > self.tile_inst_capacity))
            || (poly_vert_bytes > 0
                && (poly_vert_bytes > self.poly_vert_capacity
                    || self.poly_vert_staging.len() + poly_vert_bytes > self.poly_vert_capacity))
            || (dab_inst_bytes > 0
                && (dab_inst_bytes > self.dab_inst_capacity
                    || self.dab_inst_staging.len() + dab_inst_bytes > self.dab_inst_capacity));

        if need_flush {
            let old = std::mem::replace(
                encoder,
                device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-compositor-encoder-tmp"),
                }),
            );
            *encoder = self.flush_and_submit(device, queue, old);
        }

        if tile_inst_bytes > self.tile_inst_capacity {
            self.tile_inst_capacity = tile_inst_bytes.next_power_of_two();
            self.tile_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-comp-tile-inst-arena"),
                size: self.tile_inst_capacity as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        if poly_vert_bytes > self.poly_vert_capacity {
            self.poly_vert_capacity = poly_vert_bytes.next_power_of_two();
            self.poly_vert_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-comp-poly-vert-arena"),
                size: self.poly_vert_capacity as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        if dab_inst_bytes > self.dab_inst_capacity {
            self.dab_inst_capacity = dab_inst_bytes.next_power_of_two();
            self.dab_inst_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-comp-dab-inst-arena"),
                size: self.dab_inst_capacity as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
    }

    #[cfg(test)]
    pub(crate) fn flush_count(&self) -> u64 {
        self.flush_count
    }

    #[cfg(test)]
    pub(crate) fn uniform_staging_slice(&self) -> &[u8] {
        &self.uniform_staging
    }

    fn clear(&mut self) {
        self.uniform_staging.clear();
        self.tile_inst_staging.clear();
        self.poly_vert_staging.clear();
        self.dab_inst_staging.clear();
    }

    fn upload_staging_buffers(&mut self, queue: &wgpu::Queue) {
        if !self.uniform_staging.is_empty() {
            queue.write_buffer(&self.uniform_buf, 0, &self.uniform_staging);
        }
        if !self.tile_inst_staging.is_empty() {
            queue.write_buffer(&self.tile_inst_buf, 0, &self.tile_inst_staging);
        }
        if !self.poly_vert_staging.is_empty() {
            queue.write_buffer(&self.poly_vert_buf, 0, &self.poly_vert_staging);
        }
        if !self.dab_inst_staging.is_empty() {
            queue.write_buffer(&self.dab_inst_buf, 0, &self.dab_inst_staging);
        }
        self.clear();
    }

    fn flush_and_submit(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: wgpu::CommandEncoder,
    ) -> wgpu::CommandEncoder {
        self.flush_count = self.flush_count.saturating_add(1);
        self.upload_staging_buffers(queue);
        queue.submit(Some(encoder.finish()));
        device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-compositor-encoder"),
        })
    }

    fn finish_and_submit(&mut self, queue: &wgpu::Queue, encoder: wgpu::CommandEncoder) {
        self.upload_staging_buffers(queue);
        queue.submit(Some(encoder.finish()));
    }

    pub(crate) fn push_uniform<T: Pod>(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        val: &T,
    ) -> u32 {
        let bytes = bytemuck::bytes_of(val);
        let slot_size = self.aligned_uniform_size(bytes.len());
        self.ensure_capacity(device, queue, encoder, bytes.len(), 0, 0, 0);
        let offset = self.uniform_staging.len();
        self.uniform_staging.extend_from_slice(bytes);
        self.uniform_staging.resize(offset + slot_size, 0);
        offset as u32
    }

    pub(crate) fn push_tile_instances(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        instances: &[TileInstanceGpu],
    ) -> (u64, u64) {
        let bytes = bytemuck::cast_slice(instances);
        self.ensure_capacity(device, queue, encoder, 0, bytes.len(), 0, 0);
        let start = self.tile_inst_staging.len() as u64;
        self.tile_inst_staging.extend_from_slice(bytes);
        let end = self.tile_inst_staging.len() as u64;
        (start, end)
    }

    fn push_sparse_stroke_tiles(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        instances: &[SparseTileInst],
    ) -> (u64, u64) {
        let bytes = bytemuck::cast_slice(instances);
        self.ensure_capacity(device, queue, encoder, 0, bytes.len(), 0, 0);
        let start = self.tile_inst_staging.len() as u64;
        self.tile_inst_staging.extend_from_slice(bytes);
        let end = self.tile_inst_staging.len() as u64;
        (start, end)
    }

    fn push_impasto_tiles(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        instances: &[ImpastoTileInst],
    ) -> (u64, u64) {
        let bytes = bytemuck::cast_slice(instances);
        self.ensure_capacity(device, queue, encoder, 0, bytes.len(), 0, 0);
        let start = self.tile_inst_staging.len() as u64;
        self.tile_inst_staging.extend_from_slice(bytes);
        let end = self.tile_inst_staging.len() as u64;
        (start, end)
    }

    fn push_poly_vertices(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        verts: &[FramePolyVertex],
    ) -> (u64, u64) {
        let bytes = bytemuck::cast_slice(verts);
        self.ensure_capacity(device, queue, encoder, 0, 0, bytes.len(), 0);
        let start = self.poly_vert_staging.len() as u64;
        self.poly_vert_staging.extend_from_slice(bytes);
        let end = self.poly_vert_staging.len() as u64;
        (start, end)
    }

    fn push_dab_instances(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        dabs: &[DabInstance],
    ) -> (u64, u64) {
        let bytes = bytemuck::cast_slice(dabs);
        self.ensure_capacity(device, queue, encoder, 0, 0, 0, bytes.len());
        let start = self.dab_inst_staging.len() as u64;
        self.dab_inst_staging.extend_from_slice(bytes);
        let end = self.dab_inst_staging.len() as u64;
        (start, end)
    }
}

// ============================================================================
// Compiled wgpu RenderPipelines & BindGroupLayouts
// ============================================================================

const SOURCE_ATOP_BLEND: wgpu::BlendState = wgpu::BlendState {
    color: wgpu::BlendComponent {
        src_factor: wgpu::BlendFactor::DstAlpha,
        dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
        operation: wgpu::BlendOperation::Add,
    },
    alpha: wgpu::BlendComponent {
        src_factor: wgpu::BlendFactor::Zero,
        dst_factor: wgpu::BlendFactor::One,
        operation: wgpu::BlendOperation::Add,
    },
};

pub(crate) struct CompositorPipelines {
    linear_sampler: wgpu::Sampler,
    repeat_linear_sampler: wgpu::Sampler,

    clear_rect: wgpu::RenderPipeline,
    clear_rect_r16f: OnceLock<wgpu::RenderPipeline>,

    layer_tile_bgl: wgpu::BindGroupLayout,
    layer_tile_normal: wgpu::RenderPipeline,
    layer_tile_blend: OnceLock<wgpu::RenderPipeline>,
    layer_tile_atop: OnceLock<wgpu::RenderPipeline>,

    blit_bgl: wgpu::BindGroupLayout,
    blit_normal: wgpu::RenderPipeline,
    blit_blend: OnceLock<wgpu::RenderPipeline>,
    blit_atop: OnceLock<wgpu::RenderPipeline>,

    layer_quad_bgl: wgpu::BindGroupLayout,
    layer_quad_normal: OnceLock<wgpu::RenderPipeline>,
    layer_quad_blend: OnceLock<wgpu::RenderPipeline>,
    layer_quad_atop: OnceLock<wgpu::RenderPipeline>,

    /// Continuous-Scroll neighbor ghost pages (pipeline created lazily on first ghost slot).
    neighbor_ghost_bgl: wgpu::BindGroupLayout,
    neighbor_ghost: OnceLock<wgpu::RenderPipeline>,

    adjustment_bgl: wgpu::BindGroupLayout,
    adjustment: OnceLock<wgpu::RenderPipeline>,

    blur_bgl: wgpu::BindGroupLayout,
    separable_blur: OnceLock<wgpu::RenderPipeline>,
    stroke_sdf_horiz: OnceLock<wgpu::RenderPipeline>,
    stroke_sdf_vert: OnceLock<wgpu::RenderPipeline>,

    layer_styles_bgl: wgpu::BindGroupLayout,
    layer_styles: OnceLock<wgpu::RenderPipeline>,

    frame_poly_bgl: wgpu::BindGroupLayout,
    frame_poly: OnceLock<wgpu::RenderPipeline>,

    live_dab_bgl: wgpu::BindGroupLayout,
    live_dab_paint: OnceLock<wgpu::RenderPipeline>,

    sparse_stroke_bgl: wgpu::BindGroupLayout,
    sparse_stroke_project: OnceLock<wgpu::RenderPipeline>,

    sparse_mask_bgl: wgpu::BindGroupLayout,
    sparse_mask_project: OnceLock<wgpu::RenderPipeline>,

    live_merge_bgl: wgpu::BindGroupLayout,
    live_stroke_merge: OnceLock<wgpu::RenderPipeline>,
    /// Group-1 layout of the fused live-stroke pass (uniform + below + above slices).
    live_fused_bgl: wgpu::BindGroupLayout,
    live_stroke_fused: OnceLock<wgpu::RenderPipeline>,

    impasto_proj_bgl: wgpu::BindGroupLayout,
    impasto_height_project: OnceLock<wgpu::RenderPipeline>,
    impasto_light_bgl: wgpu::BindGroupLayout,
    impasto_lighting: OnceLock<wgpu::RenderPipeline>,

    present_bgl: wgpu::BindGroupLayout,
    present_surface: wgpu::RenderPipeline,
    present_rgba8: OnceLock<wgpu::RenderPipeline>,

    /// Color format of every compositor surface these pipelines render into.
    target_format: wgpu::TextureFormat,
    /// Swapchain format of `present_surface`.
    surface_format: wgpu::TextureFormat,
}

impl CompositorPipelines {
    pub(crate) fn new(device: &wgpu::Device, surface_format: wgpu::TextureFormat) -> Self {
        Self::new_with_target_format(device, surface_format, wgpu::TextureFormat::Rgba16Float)
    }

    /// Color format of the compositor surfaces these pipelines target.
    pub(crate) fn target_format(&self) -> wgpu::TextureFormat {
        self.target_format
    }

    pub(crate) fn surface_format(&self) -> wgpu::TextureFormat {
        self.surface_format
    }

    pub(crate) fn new_with_target_format(
        device: &wgpu::Device,
        surface_format: wgpu::TextureFormat,
        target_format: wgpu::TextureFormat,
    ) -> Self {
        let linear_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-comp-linear-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let repeat_linear_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-comp-repeat-linear-sampler"),
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });

        // Create lightweight BindGroupLayouts for deferred pipelines up front (zero shader compile!).
        let adjustment_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-adjustment-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::FRAGMENT,
                    std::mem::size_of::<AdjustmentUniforms>(),
                ),
                tex_2d_entry(1, false),
                tex_2d_entry(2, true),
                tex_2d_entry(3, true),
                tex_2d_entry(4, false),
                sampler_entry(5),
            ],
        });
        let blur_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-blur-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::FRAGMENT,
                    std::mem::size_of::<BlurUniforms>(),
                ),
                tex_2d_entry(1, true),
                sampler_entry(2),
            ],
        });
        let layer_styles_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-styles-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::FRAGMENT,
                    std::mem::size_of::<LayerStylesUniforms>(),
                ),
                tex_2d_entry(1, true),
                tex_2d_entry(2, true),
                tex_2d_entry(3, true),
                sampler_entry(4),
                tex_2d_entry(5, false),
            ],
        });
        let frame_poly_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-frame-poly-bgl"),
            entries: &[dyn_uniform_entry(
                0,
                wgpu::ShaderStages::VERTEX_FRAGMENT,
                std::mem::size_of::<FramePolyUniforms>(),
            )],
        });
        let live_dab_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-live-dab-bgl"),
            entries: &[dyn_uniform_entry(
                0,
                wgpu::ShaderStages::VERTEX_FRAGMENT,
                std::mem::size_of::<LiveDabUniforms>(),
            )],
        });
        let sparse_stroke_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-sparse-stroke-bgl"),
            entries: &crate::brush::stroke_pages::with_extra_page_layouts(
                vec![
                    dyn_uniform_entry(
                        0,
                        wgpu::ShaderStages::VERTEX_FRAGMENT,
                        std::mem::size_of::<LiveDabUniforms>(),
                    ),
                    tex_array_entry(1, true),
                    sampler_entry(2),
                ],
                &[(1, 16)],
            ),
        });
        let sparse_mask_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-sparse-mask-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::VERTEX_FRAGMENT,
                    std::mem::size_of::<LiveDabUniforms>(),
                ),
                tex_array_entry(1, false),
            ],
        });
        let live_merge_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-live-merge-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::VERTEX_FRAGMENT,
                    std::mem::size_of::<LiveStrokeMergeUniforms>(),
                ),
                tex_2d_entry(1, false),
                tex_2d_entry(2, false),
                tex_2d_entry(3, true),
                sampler_entry(4),
                tex_2d_entry(5, false),
                tex_2d_entry(6, false),
                tex_2d_entry(7, false),
            ],
        });
        let live_fused_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-live-fused-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::FRAGMENT,
                    std::mem::size_of::<LiveFusedCompositeUniforms>(),
                ),
                tex_2d_entry(1, false),
                tex_2d_entry(2, false),
            ],
        });
        let impasto_proj_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-impasto-proj-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::VERTEX_FRAGMENT,
                    std::mem::size_of::<LiveDabUniforms>(),
                ),
                tex_array_entry(1, false),
                tex_array_entry(2, false),
            ],
        });
        let impasto_light_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-impasto-light-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::FRAGMENT,
                    std::mem::size_of::<ImpastoLightUniforms>(),
                ),
                tex_2d_entry(1, false),
                tex_2d_entry(2, true),
                sampler_entry(3),
            ],
        });

        // Compile ONLY the 4 tiny first-frame presentation shaders strictly sequentially on a
        // single thread so `ID3D12Device::Create*PipelineState` is never called concurrently
        // across threads (avoiding AMD `amdxc64.dll` / NVIDIA `nvwgf2umx.dll` + overlay crashes).
        // (`layer_tile_normal` + `blit_normal` handle Normal-blend layers/blits with zero 28-blend
        // shader bloat; full 28-blend-mode/screentone/atop and secondary shaders compile lazily on
        // first use or off-thread during post-startup background prewarm.)

        // 1. Clear Rect (scissored transparent clear)
        let clear_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-comp-clear-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(CLEAR_SURFACE_WGSL)),
        });
        let clear_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-comp-clear-pl"),
            bind_group_layouts: &[],
            immediate_size: 0,
        });
        let clear_rect = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-comp-clear-pipeline"),
            layout: Some(&clear_pl),
            vertex: wgpu::VertexState {
                module: &clear_shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &clear_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: target_format,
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

        // 2. Instanced Layer Tile Pipeline
        let layer_tile_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-layer-tile-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::VERTEX_FRAGMENT,
                    std::mem::size_of::<LayerTileUniforms>(),
                ),
                tex_array_entry(1, false),
                tex_array_entry(2, false),
                tex_2d_entry(3, false),
                tex_2d_entry(4, false),
                tex_2d_entry(5, true),
                sampler_entry(6),
                tex_2d_entry(7, false),
                tex_2d_entry(8, false),
            ],
        });
        let layer_tile_normal_wgsl = build_layer_tile_normal_shader_wgsl();
        let layer_tile_normal_shader =
            device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-layer-tile-normal-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(layer_tile_normal_wgsl)),
            });
        let layer_tile_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-comp-layer-tile-pl"),
            bind_group_layouts: &[Some(&layer_tile_bgl)],
            immediate_size: 0,
        });
        let tile_instance_layout = Self::tile_instance_vertex_layout();
        let layer_tile_normal =
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-layer-tile-normal-pipeline"),
                layout: Some(&layer_tile_pl),
                vertex: wgpu::VertexState {
                    module: &layer_tile_normal_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(tile_instance_layout)],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &layer_tile_normal_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: target_format,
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

        // 3. Fullscreen Blit / Folder / Cache Composite Pipelines
        let blit_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-blit-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::FRAGMENT,
                    std::mem::size_of::<BlitUniforms>(),
                ),
                tex_2d_entry(1, false),
                tex_2d_entry(2, false),
                tex_2d_entry(3, false),
                tex_2d_entry(4, true),
                sampler_entry(5),
            ],
        });
        let blit_normal_wgsl = build_blit_normal_shader_wgsl();
        let blit_normal_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-comp-blit-normal-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(blit_normal_wgsl)),
        });
        let blit_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-comp-blit-pl"),
            bind_group_layouts: &[Some(&blit_bgl)],
            immediate_size: 0,
        });
        let blit_normal = make_fullscreen_pipeline(
            device,
            "ink-comp-blit-normal",
            &blit_pl,
            &blit_normal_shader,
            target_format,
            Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
        );

        // 3b. Decoupled `PdfLinked` Quad Bind Group Layout (pipelines created lazily on first PDF)
        let layer_quad_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-layer-quad-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::VERTEX_FRAGMENT,
                    std::mem::size_of::<LayerQuadUniforms>(),
                ),
                tex_2d_entry(1, true),
                tex_2d_entry(2, true),
                tex_2d_entry(3, false),
                tex_2d_entry(4, false),
                sampler_entry(5),
            ],
        });

        // 3c. Continuous-Scroll neighbor ghost Bind Group Layout (pipeline created lazily
        // on the first ghost slot; zero cost when no notebook neighbors are projected).
        let neighbor_ghost_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-neighbor-ghost-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::VERTEX_FRAGMENT,
                    std::mem::size_of::<NeighborGhostUniforms>(),
                ),
                tex_2d_entry(1, true),
                sampler_entry(2),
            ],
        });

        // 10. Viewport Presentation Pipeline (swapchain surface)
        let present_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-comp-present-bgl"),
            entries: &[
                dyn_uniform_entry(
                    0,
                    wgpu::ShaderStages::FRAGMENT,
                    std::mem::size_of::<ViewportPresentUniforms>(),
                ),
                tex_2d_entry(1, true),
                tex_2d_entry(2, true),
                sampler_entry(3),
                sampler_entry(4),
            ],
        });
        let present_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-comp-present-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(VIEWPORT_PRESENT_WGSL)),
        });
        let present_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-comp-present-pl"),
            bind_group_layouts: &[Some(&present_bgl)],
            immediate_size: 0,
        });
        let present_surface = make_fullscreen_pipeline(
            device,
            "ink-comp-present-surface",
            &present_pl,
            &present_shader,
            surface_format,
            None,
        );

        Self {
            linear_sampler,
            repeat_linear_sampler,
            clear_rect,
            clear_rect_r16f: OnceLock::new(),
            layer_tile_bgl,
            layer_tile_normal,
            layer_tile_blend: OnceLock::new(),
            layer_tile_atop: OnceLock::new(),
            blit_bgl,
            blit_normal,
            blit_blend: OnceLock::new(),
            blit_atop: OnceLock::new(),
            layer_quad_bgl,
            layer_quad_normal: OnceLock::new(),
            layer_quad_blend: OnceLock::new(),
            layer_quad_atop: OnceLock::new(),
            neighbor_ghost_bgl,
            neighbor_ghost: OnceLock::new(),
            adjustment_bgl,
            adjustment: OnceLock::new(),
            blur_bgl,
            separable_blur: OnceLock::new(),
            stroke_sdf_horiz: OnceLock::new(),
            stroke_sdf_vert: OnceLock::new(),
            layer_styles_bgl,
            layer_styles: OnceLock::new(),
            frame_poly_bgl,
            frame_poly: OnceLock::new(),
            live_dab_bgl,
            live_dab_paint: OnceLock::new(),
            sparse_stroke_bgl,
            sparse_stroke_project: OnceLock::new(),
            sparse_mask_bgl,
            sparse_mask_project: OnceLock::new(),
            live_merge_bgl,
            live_stroke_merge: OnceLock::new(),
            live_fused_bgl,
            live_stroke_fused: OnceLock::new(),
            impasto_proj_bgl,
            impasto_height_project: OnceLock::new(),
            impasto_light_bgl,
            impasto_lighting: OnceLock::new(),
            present_bgl,
            present_surface,
            present_rgba8: OnceLock::new(),
            target_format,
            surface_format,
        }
    }

    fn tile_instance_vertex_layout() -> wgpu::VertexBufferLayout<'static> {
        const ATTRS: &[wgpu::VertexAttribute] = &[
            wgpu::VertexAttribute {
                offset: 0,
                shader_location: 0,
                format: wgpu::VertexFormat::Float32x2,
            },
            wgpu::VertexAttribute {
                offset: 8,
                shader_location: 1,
                format: wgpu::VertexFormat::Float32x2,
            },
            wgpu::VertexAttribute {
                offset: 16,
                shader_location: 2,
                format: wgpu::VertexFormat::Sint32,
            },
            wgpu::VertexAttribute {
                offset: 20,
                shader_location: 3,
                format: wgpu::VertexFormat::Sint32,
            },
            wgpu::VertexAttribute {
                offset: 24,
                shader_location: 4,
                format: wgpu::VertexFormat::Float32,
            },
            wgpu::VertexAttribute {
                offset: 28,
                shader_location: 5,
                format: wgpu::VertexFormat::Float32,
            },
            wgpu::VertexAttribute {
                offset: 32,
                shader_location: 6,
                format: wgpu::VertexFormat::Sint32x4,
            },
            wgpu::VertexAttribute {
                offset: 48,
                shader_location: 7,
                format: wgpu::VertexFormat::Sint32x4,
            },
            wgpu::VertexAttribute {
                offset: 64,
                shader_location: 8,
                format: wgpu::VertexFormat::Sint32x4,
            },
            wgpu::VertexAttribute {
                offset: 80,
                shader_location: 9,
                format: wgpu::VertexFormat::Sint32x4,
            },
        ];
        wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<TileInstanceGpu>() as wgpu::BufferAddress,
            step_mode: wgpu::VertexStepMode::Instance,
            attributes: ATTRS,
        }
    }

    fn get_layer_tile_blend(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_tile_blend.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("layer_tile_blend");
            let layer_tile_wgsl = build_layer_tile_shader_wgsl();
            let layer_tile_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-layer-tile-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(layer_tile_wgsl)),
            });
            let layer_tile_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-layer-tile-pl"),
                bind_group_layouts: &[Some(&self.layer_tile_bgl)],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-layer-tile-pipeline"),
                layout: Some(&layer_tile_pl),
                vertex: wgpu::VertexState {
                    module: &layer_tile_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(Self::tile_instance_vertex_layout())],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &layer_tile_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: self.target_format,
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
        })
    }

    fn get_layer_tile_atop(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_tile_atop.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("layer_tile_atop");
            let layer_tile_wgsl = build_layer_tile_shader_wgsl();
            let layer_tile_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-layer-tile-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(layer_tile_wgsl)),
            });
            let layer_tile_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-layer-tile-pl"),
                bind_group_layouts: &[Some(&self.layer_tile_bgl)],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-layer-tile-atop-pipeline"),
                layout: Some(&layer_tile_pl),
                vertex: wgpu::VertexState {
                    module: &layer_tile_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(Self::tile_instance_vertex_layout())],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &layer_tile_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: self.target_format,
                        blend: Some(SOURCE_ATOP_BLEND),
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
        })
    }

    fn get_blit_blend(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.blit_blend.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("blit_blend");
            let blit_wgsl = build_blit_shader_wgsl();
            let blit_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-blit-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(blit_wgsl)),
            });
            let blit_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-blit-pl"),
                bind_group_layouts: &[Some(&self.blit_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-blit-blend",
                &blit_pl,
                &blit_shader,
                self.target_format,
                Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
            )
        })
    }

    fn get_blit_atop(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.blit_atop.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("blit_atop");
            let blit_wgsl = build_blit_shader_wgsl();
            let blit_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-blit-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(blit_wgsl)),
            });
            let blit_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-blit-pl"),
                bind_group_layouts: &[Some(&self.blit_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-blit-atop",
                &blit_pl,
                &blit_shader,
                self.target_format,
                Some(SOURCE_ATOP_BLEND),
            )
        })
    }

    fn build_layer_quad_pipeline(
        &self,
        device: &wgpu::Device,
        label: &str,
        wgsl: String,
        blend: wgpu::BlendState,
    ) -> wgpu::RenderPipeline {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(label),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(wgsl)),
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-comp-layer-quad-pl"),
            bind_group_layouts: &[Some(&self.layer_quad_bgl)],
            immediate_size: 0,
        });
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: self.target_format,
                    blend: Some(blend),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        })
    }

    fn get_layer_quad_normal(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_quad_normal.get_or_init(|| {
            self.build_layer_quad_pipeline(
                device,
                "ink-comp-layer-quad-normal",
                build_layer_quad_normal_shader_wgsl(),
                wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING,
            )
        })
    }

    fn get_layer_quad_blend(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_quad_blend.get_or_init(|| {
            self.build_layer_quad_pipeline(
                device,
                "ink-comp-layer-quad-blend",
                build_layer_quad_shader_wgsl(),
                wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING,
            )
        })
    }

    fn get_layer_quad_atop(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_quad_atop.get_or_init(|| {
            self.build_layer_quad_pipeline(
                device,
                "ink-comp-layer-quad-atop",
                build_layer_quad_shader_wgsl(),
                SOURCE_ATOP_BLEND,
            )
        })
    }

    /// Continuous-Scroll neighbor ghost pipeline (lazy: only built when ghost slots exist).
    fn get_neighbor_ghost(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.neighbor_ghost.get_or_init(|| {
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-neighbor-ghost-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(NEIGHBOR_GHOST_WGSL)),
            });
            let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-neighbor-ghost-pl"),
                bind_group_layouts: &[Some(&self.neighbor_ghost_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-neighbor-ghost",
                &pl,
                &shader,
                self.target_format,
                // Write mode (no blending): the ghost pass runs on EVERY frame right
                // before present (single-pass, stack-cache, and both fast paths), so
                // its quads must deterministically REPLACE whatever FinalScene holds
                // under them. Blending would double-composite translucent previews on
                // redraw; with an opaque paper backdrop src-over is pixel-identical to
                // writing, and the present shader composites the premultiplied result
                // over the pasteboard matte outside the doc rect.
                None,
            )
        })
    }

    fn get_clear_rect_r16f(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.clear_rect_r16f.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("clear_rect_r16f");
            let clear_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-clear-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(CLEAR_SURFACE_WGSL)),
            });
            let clear_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-clear-pl"),
                bind_group_layouts: &[],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-clear-r16f-pipeline"),
                layout: Some(&clear_pl),
                vertex: wgpu::VertexState {
                    module: &clear_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &clear_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::R16Float,
                        blend: Some(wgpu::BlendState::REPLACE),
                        write_mask: wgpu::ColorWrites::RED,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        })
    }

    fn get_adjustment(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.adjustment.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("adjustment");
            let adjustment_wgsl = build_adjustment_shader_wgsl();
            let adjustment_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-adjustment-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(adjustment_wgsl)),
            });
            let adjustment_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-adjustment-pl"),
                bind_group_layouts: &[Some(&self.adjustment_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-adjustment",
                &adjustment_pl,
                &adjustment_shader,
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    fn get_separable_blur(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.separable_blur.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("separable_blur");
            let blur_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-blur-pl"),
                bind_group_layouts: &[Some(&self.blur_bgl)],
                immediate_size: 0,
            });
            let blur_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-blur-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(SEPARABLE_ALPHA_BLUR_WGSL)),
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-separable-blur",
                &blur_pl,
                &blur_shader,
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    fn get_stroke_sdf_horiz(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.stroke_sdf_horiz.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("stroke_sdf_horiz");
            let blur_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-blur-pl"),
                bind_group_layouts: &[Some(&self.blur_bgl)],
                immediate_size: 0,
            });
            let stroke_sdf_h_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-stroke-sdf-h-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(STROKE_SDF_HORIZ_WGSL)),
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-stroke-sdf-horiz",
                &blur_pl,
                &stroke_sdf_h_shader,
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    fn get_stroke_sdf_vert(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.stroke_sdf_vert.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("stroke_sdf_vert");
            let blur_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-blur-pl"),
                bind_group_layouts: &[Some(&self.blur_bgl)],
                immediate_size: 0,
            });
            let stroke_sdf_v_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-stroke-sdf-v-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(STROKE_SDF_VERT_WGSL)),
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-stroke-sdf-vert",
                &blur_pl,
                &stroke_sdf_v_shader,
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    fn get_layer_styles(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_styles.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("layer_styles");
            let styles_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-styles-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(LAYER_STYLES_COMPOSITE_WGSL)),
            });
            let styles_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-styles-pl"),
                bind_group_layouts: &[Some(&self.layer_styles_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-layer-styles",
                &styles_pl,
                &styles_shader,
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    fn get_frame_poly(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.frame_poly.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("frame_poly");
            let frame_poly_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-frame-poly-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(FRAME_POLY_SHADER_WGSL)),
            });
            let frame_poly_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-frame-poly-pl"),
                bind_group_layouts: &[Some(&self.frame_poly_bgl)],
                immediate_size: 0,
            });
            let poly_vert_layout = wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<FramePolyVertex>() as wgpu::BufferAddress,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: &[wgpu::VertexAttribute {
                    offset: 0,
                    shader_location: 0,
                    format: wgpu::VertexFormat::Float32x2,
                }],
            };
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-frame-poly"),
                layout: Some(&frame_poly_pl),
                vertex: wgpu::VertexState {
                    module: &frame_poly_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(poly_vert_layout)],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &frame_poly_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: self.target_format,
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
        })
    }

    fn get_live_dab_paint(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.live_dab_paint.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("live_dab_paint");
            let live_dab_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-live-dab-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(LIVE_DAB_VIEWPORT_WGSL)),
            });
            let live_dab_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-live-dab-pl"),
                bind_group_layouts: &[Some(&self.live_dab_bgl)],
                immediate_size: 0,
            });
            let dab_inst_layout = wgpu::VertexBufferLayout {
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
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-live-dab-paint"),
                layout: Some(&live_dab_pl),
                vertex: wgpu::VertexState {
                    module: &live_dab_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(dab_inst_layout)],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &live_dab_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: self.target_format,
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
        })
    }

    fn get_sparse_stroke_project(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.sparse_stroke_project.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("sparse_stroke_project");
            let sparse_stroke_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-sparse-stroke-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(sparse_stroke_project_wgsl())),
            });
            let sparse_stroke_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-sparse-stroke-pl"),
                bind_group_layouts: &[Some(&self.sparse_stroke_bgl)],
                immediate_size: 0,
            });
            let sparse_tile_layout = wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<SparseTileInst>() as wgpu::BufferAddress,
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
                        format: wgpu::VertexFormat::Sint32x4,
                    },
                    wgpu::VertexAttribute {
                        offset: 32,
                        shader_location: 4,
                        format: wgpu::VertexFormat::Sint32x4,
                    },
                ],
            };
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-sparse-stroke-project"),
                layout: Some(&sparse_stroke_pl),
                vertex: wgpu::VertexState {
                    module: &sparse_stroke_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(sparse_tile_layout)],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &sparse_stroke_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: self.target_format,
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
            })
        })
    }

    fn get_sparse_mask_project(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.sparse_mask_project.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("sparse_mask_project");
            let sparse_mask_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-sparse-mask-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(SPARSE_MASK_PROJECT_WGSL)),
            });
            let sparse_mask_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-sparse-mask-pl"),
                bind_group_layouts: &[Some(&self.sparse_mask_bgl)],
                immediate_size: 0,
            });
            let sparse_mask_tile_layout = wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<SparseTileInst>() as wgpu::BufferAddress,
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
                        format: wgpu::VertexFormat::Sint32x4,
                    },
                    wgpu::VertexAttribute {
                        offset: 32,
                        shader_location: 4,
                        format: wgpu::VertexFormat::Sint32x4,
                    },
                ],
            };
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-sparse-mask-project"),
                layout: Some(&sparse_mask_pl),
                vertex: wgpu::VertexState {
                    module: &sparse_mask_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(sparse_mask_tile_layout)],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &sparse_mask_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::R8Unorm,
                        blend: Some(wgpu::BlendState::REPLACE),
                        write_mask: wgpu::ColorWrites::RED,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        })
    }

    fn get_live_stroke_merge(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.live_stroke_merge.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("live_stroke_merge");
            let live_merge_wgsl = build_live_stroke_merge_wgsl();
            let live_merge_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-live-merge-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(live_merge_wgsl)),
            });
            let live_merge_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-live-merge-pl"),
                bind_group_layouts: &[Some(&self.live_merge_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-live-stroke-merge",
                &live_merge_pl,
                &live_merge_shader,
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    /// Live-stroke merge that also composites below/above slices and writes FinalScene in
    /// one full-screen draw (replaces merge -> ActiveUnit, below copy, unit blit, above blit).
    fn get_live_stroke_fused(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.live_stroke_fused.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("live_stroke_fused");
            let wgsl = build_live_stroke_merge_wgsl();
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-live-fused-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Owned(wgsl)),
            });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-live-fused-pl"),
                bind_group_layouts: &[Some(&self.live_merge_bgl), Some(&self.live_fused_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline_entry(
                device,
                "ink-comp-live-stroke-fused",
                &layout,
                &shader,
                "fs_fused",
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    fn get_impasto_height_project(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.impasto_height_project.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("impasto_height_project");
            let impasto_proj_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-impasto-proj-pl"),
                bind_group_layouts: &[Some(&self.impasto_proj_bgl)],
                immediate_size: 0,
            });
            let impasto_proj_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-impasto-proj-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(IMPASTO_HEIGHT_PROJECT_WGSL)),
            });
            let impasto_tile_layout = wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<ImpastoTileInst>() as wgpu::BufferAddress,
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
                        format: wgpu::VertexFormat::Sint32,
                    },
                    wgpu::VertexAttribute {
                        offset: 16,
                        shader_location: 3,
                        format: wgpu::VertexFormat::Sint32x4,
                    },
                    wgpu::VertexAttribute {
                        offset: 32,
                        shader_location: 4,
                        format: wgpu::VertexFormat::Sint32x4,
                    },
                ],
            };
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("ink-comp-impasto-height-project"),
                layout: Some(&impasto_proj_pl),
                vertex: wgpu::VertexState {
                    module: &impasto_proj_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(impasto_tile_layout)],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &impasto_proj_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::R16Float,
                        blend: Some(wgpu::BlendState::REPLACE),
                        write_mask: wgpu::ColorWrites::RED,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        })
    }

    fn get_impasto_lighting(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.impasto_lighting.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("impasto_lighting");
            let impasto_light_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-impasto-light-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(IMPASTO_LIGHTING_WGSL)),
            });
            let impasto_light_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-impasto-light-pl"),
                bind_group_layouts: &[Some(&self.impasto_light_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline(
                device,
                "ink-comp-impasto-lighting",
                &impasto_light_pl,
                &impasto_light_shader,
                self.target_format,
                Some(wgpu::BlendState::REPLACE),
            )
        })
    }

    fn get_present_rgba8(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.present_rgba8.get_or_init(|| {
            let _stall = crate::shader_stall::compiling("present_rgba8");
            let present_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("ink-comp-present-shader"),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(VIEWPORT_PRESENT_WGSL)),
            });
            let present_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("ink-comp-present-pl"),
                bind_group_layouts: &[Some(&self.present_bgl)],
                immediate_size: 0,
            });
            make_fullscreen_pipeline_entry(
                device,
                "ink-comp-present-rgba8",
                &present_pl,
                &present_shader,
                "fs_export_rgba8",
                wgpu::TextureFormat::Rgba8Unorm,
                None,
            )
        })
    }

    /// Compiles only the two compositor pipelines EVERY live brush stroke uses (sparse stroke
    /// projection + fused live pass), so background prewarm can make the first stroke after
    /// launch freeze-free before spending seconds (tens of seconds on WARP) on the rest.
    pub(crate) fn prewarm_live_stroke_pipelines(
        &self,
        device: &wgpu::Device,
        should_continue: &(dyn Fn() -> bool + Sync),
    ) -> bool {
        let steps: [&dyn Fn(); 2] = [
            &|| { let _ = self.get_sparse_stroke_project(device); },
            &|| {
                if live_fused_enabled() {
                    let _ = self.get_live_stroke_fused(device);
                } else {
                    let _ = self.get_live_stroke_merge(device);
                }
            },
        ];
        for step in steps {
            if !should_continue() {
                return false;
            }
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)).is_err() {
                eprintln!("[ink-engine] Compositor shader prewarm step panicked (continuing)");
                return false;
            }
        }
        true
    }

    pub(crate) fn prewarm_interactive_pipelines(
        &self,
        device: &wgpu::Device,
        should_continue: &(dyn Fn() -> bool + Sync),
    ) {
        // Compile sequentially on the caller's 8 MB low-priority prewarm thread instead of fanning
        // out across global 2 MB Rayon threads (prevents AMD `amdxc64.dll` / FXC stack overflows
        // and concurrent driver PSO compilation crashes during cold launch).
        //
        // Every pipeline a document can need belongs here: one that is missing is compiled on the
        // render thread by the first frame that uses it, and the canvas freezes meanwhile
        // (`crate::shader_stall` reports it).
        let steps: [&dyn Fn(); 16] = [
            // Opening a document with blend modes needs this one first.
            &|| { let _ = self.get_layer_tile_blend(device); },
            &|| { let _ = self.get_live_stroke_merge(device); },
            &|| { let _ = self.get_sparse_mask_project(device); },
            &|| { let _ = self.get_layer_tile_atop(device); },
            &|| { let _ = self.get_present_rgba8(device); },
            &|| { let _ = self.get_blit_blend(device); },
            &|| { let _ = self.get_blit_atop(device); },
            &|| { let _ = self.get_clear_rect_r16f(device); },
            &|| { let _ = self.get_impasto_height_project(device); },
            &|| { let _ = self.get_impasto_lighting(device); },
            &|| { let _ = self.get_adjustment(device); },
            &|| { let _ = self.get_frame_poly(device); },
            &|| { let _ = self.get_layer_styles(device); },
            &|| { let _ = self.get_separable_blur(device); },
            &|| { let _ = self.get_stroke_sdf_horiz(device); },
            &|| { let _ = self.get_stroke_sdf_vert(device); },
        ];
        for step in steps {
            if !should_continue() {
                break;
            }
            if let Err(_) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)) {
                eprintln!("[ink-engine] Compositor shader prewarm step panicked (continuing)");
                break;
            }
        }
    }
}

fn dyn_uniform_entry(
    binding: u32,
    visibility: wgpu::ShaderStages,
    size_bytes: usize,
) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: true,
            min_binding_size: NonZeroU64::new(size_bytes as u64),
        },
        count: None,
    }
}

fn tex_2d_entry(binding: u32, filterable: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn tex_array_entry(binding: u32, filterable: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable },
            view_dimension: wgpu::TextureViewDimension::D2Array,
            multisampled: false,
        },
        count: None,
    }
}

fn sampler_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
        count: None,
    }
}

fn make_fullscreen_pipeline(
    device: &wgpu::Device,
    label: &str,
    layout: &wgpu::PipelineLayout,
    shader: &wgpu::ShaderModule,
    format: wgpu::TextureFormat,
    blend: Option<wgpu::BlendState>,
) -> wgpu::RenderPipeline {
    make_fullscreen_pipeline_entry(device, label, layout, shader, "fs_main", format, blend)
}

fn make_fullscreen_pipeline_entry(
    device: &wgpu::Device,
    label: &str,
    layout: &wgpu::PipelineLayout,
    shader: &wgpu::ShaderModule,
    fs_entry: &str,
    format: wgpu::TextureFormat,
    blend: Option<wgpu::BlendState>,
) -> wgpu::RenderPipeline {
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(label),
        layout: Some(layout),
        vertex: wgpu::VertexState {
            module: shader,
            entry_point: Some("vs_main"),
            buffers: &[],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: shader,
            entry_point: Some(fs_entry),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend,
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

// ============================================================================
// Frame Context & Live Stroke Tracking
// ============================================================================

/// Optional Phase 5 active impasto heightfield overlay (`R16Float` sparse tile array)
/// composited live during an active natural-paint impasto stroke.
pub struct LiveImpastoOverlay<'a> {
    pub height_atlas_view: &'a wgpu::TextureView,
    pub height_tile_map: &'a HashMap<TileCoord, u32>,
    pub light: ImpastoLayerLight,
}

/// Phase 4/5 live GPU brush stroke overlay composited in-stack at `activeLayerId`
/// from sparse GPU stroke tiles + ephemeral predicted tip dabs (zero 8K FBO!).
pub struct LiveGpuStrokeOverlay<'a> {
    pub brush_engine: &'a mut GpuBrushEngine,
    pub predicted_dabs: &'a [GpuBrushDab],
    /// Optional dirty document-space bounds for tight scissor updates.
    pub dirty_doc_bounds: Option<DocBounds>,
    /// Optional live `R16Float` impasto heightfield overlay for real-time relief lighting.
    pub live_impasto: Option<LiveImpastoOverlay<'a>>,
    /// Optional viewport-projected `R8Unorm` selection mask view for real-time stroke clipping.
    pub selection_vp_mask: Option<&'a wgpu::TextureView>,
    /// Monotonic view ID for `selection_vp_mask` (`0` when `None` or uncached) enabling zero-alloc BG caching.
    pub selection_vp_mask_id: u64,
    /// True when actively editing the active layer's 8-bit layer mask (modulates mask alpha live).
    pub is_mask_stroke: bool,
}

/// Optional interactive overlays rendered **in-stack** inside `WgpuCompositor`'s `Rgba16Float`
/// compositing pass (Transform/Warp preview, Gradient/Shape/Filter/Tonal tool preview, and
/// Multiplayer remote collaborator live drafts).
///
/// Routing these overlays through the `Rgba16Float` stack ensures upper layers, blend modes,
/// clipping masks, adjustment layers, Value Check, CMYK Soft Proof, Pixel Grid, and Bayer
/// dithering apply identically to live previews and committed artwork!
#[derive(Default)]
pub struct InStackOverlays<'a> {
    pub transform_engine: Option<&'a mut crate::tools::GpuTransformEngine>,
    pub tool_preview: Option<&'a crate::tools::GpuToolPreviewOverlay>,
    pub remote_drafts: Option<&'a mut crate::collab::RemotePeerDraftManager>,
    pub in_flight_vector_stroke: Option<&'a crate::vector::InFlightVectorStroke>,
}

impl<'a> InStackOverlays<'a> {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.transform_engine.as_ref().is_some_and(|t| t.is_active())
            || self.tool_preview.is_some_and(|p| p.is_active())
            || self
                .remote_drafts
                .as_ref()
                .is_some_and(|r| r.has_active_drafts())
    }
}

struct InStackOverlayState<'a> {
    overlays: InStackOverlays<'a>,
    transform_hidden_ids: HashSet<String>,
    /// Filled when a transformed layer has a tone, layer colour or expression colour: every
    /// transformed layer is then previewed on its own, through the layer's effects.
    transform_effect_ids: HashSet<String>,
    transform_drawn: bool,
    tool_preview_drawn: bool,
}

impl<'a> InStackOverlayState<'a> {
    fn new(overlays: InStackOverlays<'a>) -> Self {
        let transform_hidden_ids = overlays
            .transform_engine
            .as_ref()
            .filter(|t| t.is_active())
            .map(|t| t.hidden_layer_ids())
            .unwrap_or_default();
        Self {
            overlays,
            transform_hidden_ids,
            transform_effect_ids: HashSet::new(),
            transform_drawn: false,
            tool_preview_drawn: false,
        }
    }

    fn find_transform_effects(&mut self, doc: &Document, color_mode: CanvasColorMode) {
        let Some(tf) = self.overlays.transform_engine.as_ref() else {
            return;
        };
        let has_effects = |id: &str| {
            doc.layer(id).is_some_and(|l| {
                l.meta.tone_enabled.unwrap_or(false)
                    || l.meta.layer_color_enabled.unwrap_or(false)
                    || resolve_expression_params(l, color_mode).0 != 0
            })
        };
        if tf.session_layer_ids().any(has_effects) {
            self.transform_effect_ids = tf.session_layer_ids().map(str::to_string).collect();
        }
    }
}

#[derive(Debug, Default)]
struct LiveStrokeSession {
    active_key: Option<(String, String, u64, u64)>, // (doc_id, layer_id, camera_sig, layer_version)
    has_live_dabs: bool,
    is_eraser: bool,
    last_predicted_scissor: Option<ScissorRect>,
    /// Set when a fused live frame wrote FinalScene directly and skipped ActiveUnit, so a
    /// later non-fused frame must re-merge ActiveUnit over the full viewport first.
    active_unit_stale: bool,
    /// Active-unit render-settings signature (pixel content excluded) of the last live frame.
    unit_settings_sig: Option<u64>,
    /// Which 256 px viewport cells of ActiveBase hold the active layer (lazy pen-down init).
    base_cells: Vec<bool>,
    base_cols: u32,
    base_rows: u32,
}

/// Cell size of the lazy ActiveBase validity grid.
const LIVE_BASE_CELL: u32 = 256;

impl LiveStrokeSession {
    fn reset_base_cells(&mut self, vp_w: u32, vp_h: u32, valid: bool) {
        self.base_cols = vp_w.div_ceil(LIVE_BASE_CELL).max(1);
        self.base_rows = vp_h.div_ceil(LIVE_BASE_CELL).max(1);
        self.base_cells.clear();
        self.base_cells
            .resize((self.base_cols * self.base_rows) as usize, valid);
    }

    /// Marks every cell touching `sc` valid and returns the not-yet-valid ones as horizontal runs
    /// (viewport rects clamped to `vp_w`×`vp_h`) that still need the active layer rendered.
    fn take_invalid_base_runs(&mut self, sc: ScissorRect, vp_w: u32, vp_h: u32) -> Vec<ScissorRect> {
        let mut runs = Vec::new();
        if sc.is_empty() || self.base_cells.is_empty() {
            return runs;
        }
        let c0 = (sc.x / LIVE_BASE_CELL).min(self.base_cols - 1);
        let c1 = ((sc.x + sc.width - 1) / LIVE_BASE_CELL).min(self.base_cols - 1);
        let r0 = (sc.y / LIVE_BASE_CELL).min(self.base_rows - 1);
        let r1 = ((sc.y + sc.height - 1) / LIVE_BASE_CELL).min(self.base_rows - 1);
        for r in r0..=r1 {
            let mut c = c0;
            while c <= c1 {
                let idx = (r * self.base_cols + c) as usize;
                if self.base_cells[idx] {
                    c += 1;
                    continue;
                }
                let start = c;
                while c <= c1 && !self.base_cells[(r * self.base_cols + c) as usize] {
                    self.base_cells[(r * self.base_cols + c) as usize] = true;
                    c += 1;
                }
                let x = start * LIVE_BASE_CELL;
                let y = r * LIVE_BASE_CELL;
                let w = (c * LIVE_BASE_CELL).min(vp_w).saturating_sub(x);
                let h = ((r + 1) * LIVE_BASE_CELL).min(vp_h).saturating_sub(y);
                if w > 0 && h > 0 {
                    runs.push(ScissorRect { x, y, width: w, height: h });
                }
            }
        }
        runs
    }
}

/// Computes the internal offscreen compositor resolution `(comp_w, comp_h, comp_dpr)` for a
/// physical swapchain `(out_w, out_h, out_dpr)` and `render_scale` in `[0.5..=1.0]`.
#[inline]
fn effective_compositor_dims(
    out_w: u32,
    out_h: u32,
    out_dpr: f32,
    render_scale: f32,
) -> (u32, u32, f32, f32) {
    let out_w = out_w.max(1);
    let out_h = out_h.max(1);
    let safe_dpr = if out_dpr.is_finite() && out_dpr > 0.05 {
        out_dpr
    } else {
        1.0
    };
    let scale = if render_scale.is_finite() {
        render_scale.clamp(0.5, 1.0)
    } else {
        1.0
    };
    if (scale - 1.0).abs() < 0.001 {
        return (out_w, out_h, safe_dpr, 1.0);
    }
    let comp_w = ((out_w as f32 * scale).round() as u32).clamp(1, out_w);
    let actual_scale = comp_w as f32 / out_w as f32;
    let comp_h = (((out_h as f32 * actual_scale) - 1e-4).round() as u32).clamp(1, out_h);
    let comp_dpr = (safe_dpr * actual_scale).max(0.05);
    (comp_w, comp_h, comp_dpr, scale)
}

#[derive(Clone, Copy)]
struct FrameRenderView {
    viewport_w: u32,
    viewport_h: u32,
    dpr: f32,
    output_w: u32,
    output_h: u32,
    output_dpr: f32,
    dimensions: CanvasDimensions,
    color_mode: CanvasColorMode,
    camera: CameraState,
    rot_rad: f32,
    flip: [f32; 2],
    frustum: DocBounds,
    lod: u8,
    camera_sig: u64,
    force_nearest: bool,
}

impl FrameRenderView {
    fn new(
        doc: &Document,
        camera: CameraState,
        viewport_w: u32,
        viewport_h: u32,
        dpr: f32,
        force_lod_zero: bool,
        force_nearest: bool,
    ) -> Self {
        Self::new_scaled(
            doc,
            camera,
            viewport_w,
            viewport_h,
            dpr,
            viewport_w,
            viewport_h,
            dpr,
            force_lod_zero,
            force_nearest,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn new_scaled(
        doc: &Document,
        camera: CameraState,
        viewport_w: u32,
        viewport_h: u32,
        dpr: f32,
        output_w: u32,
        output_h: u32,
        output_dpr: f32,
        force_lod_zero: bool,
        force_nearest: bool,
    ) -> Self {
        let safe_dpr = dpr.max(0.05);
        let safe_out_dpr = output_dpr.max(0.05);
        let frustum = calculate_visible_doc_bounds(
            viewport_w as f32 / safe_dpr,
            viewport_h as f32 / safe_dpr,
            &camera,
            doc.dimensions.width,
            doc.dimensions.height,
        );
        let lod = if force_lod_zero {
            0
        } else {
            select_lod_for_zoom(camera.zoom * safe_dpr)
        };
        let mut h = Fnv1a64::new();
        hash_camera_and_viewport(
            &mut h,
            &doc.id,
            viewport_w,
            viewport_h,
            safe_dpr,
            doc.dimensions,
            &camera,
            doc.color_mode,
        );
        Self {
            viewport_w,
            viewport_h,
            dpr: safe_dpr,
            output_w: output_w.max(1),
            output_h: output_h.max(1),
            output_dpr: safe_out_dpr,
            dimensions: doc.dimensions,
            color_mode: doc.color_mode,
            camera,
            rot_rad: camera.rotation.to_radians(),
            flip: [
                if camera.flip_x { -1.0 } else { 1.0 },
                if camera.flip_y { -1.0 } else { 1.0 },
            ],
            frustum,
            lod,
            camera_sig: h.finish(),
            force_nearest,
        }
    }

    /// Exact 2D SAT screen-axis visibility test for tile `(tx, ty)` of size `span`
    /// (optionally expanded by `extra_tiles` in each direction for ±1 neighbor tiles).
    /// Assumes the doc-space `self.frustum` AABB check already passed.
    #[inline]
    fn is_tile_visible(&self, tx: i32, ty: i32, span: i32, extra_tiles: i32) -> bool {
        let rot_mod = self.camera.rotation.rem_euclid(90.0);
        if rot_mod < 1e-3 || (90.0 - rot_mod) < 1e-3 {
            return true;
        }
        let scale = (span / TILE_SIZE as i32).max(1) as f32;
        let pad_css = 4.0 + self.camera.zoom * scale;
        let expand = extra_tiles * span;
        let x0 = (tx * span - expand) as f32;
        let y0 = (ty * span - expand) as f32;
        let box_span = (span + 2 * expand) as f32;
        tile_intersects_viewport(
            x0,
            y0,
            box_span,
            self.dimensions.width,
            self.dimensions.height,
            self.viewport_w as f32 / self.dpr,
            self.viewport_h as f32 / self.dpr,
            &self.camera,
            pad_css,
        )
    }
}

struct GpuCanvasTexture {
    id: u64,
    _texture: wgpu::Texture,
    view: wgpu::TextureView,
    vram_bytes: u64,
}

/// Lazily-populated GPU cache for seamless mipmapped canvas/paper surface overlay textures.
struct CanvasTextureGpuCache {
    fallback: GpuCanvasTexture,
    entries: HashMap<String, (GpuCanvasTexture, u64)>,
    next_id: u64,
    lru_clock: u64,
}

impl CanvasTextureGpuCache {
    const MAX_ENTRIES: usize = 6;

    fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
        let fallback = Self::upload_mips_r8(device, queue, 0, &[(1, 1, vec![255u8])]);
        Self {
            fallback,
            entries: HashMap::new(),
            next_id: 1,
            lru_clock: 1,
        }
    }

    fn upload_mips_r8(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        id: u64,
        mips: &[(u32, u32, Vec<u8>)],
    ) -> GpuCanvasTexture {
        let (width, height, _) = mips[0];
        let mip_count = mips.len() as u32;
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-canvas-surface-tex-r8"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: mip_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let mut total_bytes = 0u64;
        for (mip, (cur_w, cur_h, cur)) in mips.iter().enumerate() {
            total_bytes = total_bytes.saturating_add((*cur_w as u64) * (*cur_h as u64));
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: mip as u32,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                cur,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(*cur_w),
                    rows_per_image: Some(*cur_h),
                },
                wgpu::Extent3d {
                    width: *cur_w,
                    height: *cur_h,
                    depth_or_array_layers: 1,
                },
            );
        }
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        GpuCanvasTexture {
            id,
            _texture: texture,
            view,
            vram_bytes: total_bytes,
        }
    }

    fn resolve(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        cfg: Option<&CanvasTextureConfig>,
    ) -> (u64, &wgpu::TextureView, [f32; 4]) {
        let Some(cfg) = cfg else {
            return (self.fallback.id, &self.fallback.view, [0.0, 1.0, 0.0, 0.0]);
        };
        let strength = cfg.strength.clamp(0.0, 1.0);
        let scale = cfg.scale.clamp(0.25, 4.0);
        let raw_key = cfg.texture_id.trim();
        if strength <= 0.0005 || raw_key.is_empty() || raw_key.eq_ignore_ascii_case("none") {
            return (self.fallback.id, &self.fallback.view, [0.0, 1.0, 0.0, 0.0]);
        }
        let Some(key) = canonical_paper_id(raw_key) else {
            return (self.fallback.id, &self.fallback.view, [0.0, 1.0, 0.0, 0.0]);
        };

        if self.entries.contains_key(key) {
            self.lru_clock = self.lru_clock.wrapping_add(1);
            let tick = self.lru_clock;
            let entry = self.entries.get_mut(key).unwrap();
            entry.1 = tick;
            return (entry.0.id, &entry.0.view, [strength, scale, 0.0, 0.0]);
        }

        let Some(mips) = cached_builtin_paper_mip_pyramid_r8(key) else {
            return (self.fallback.id, &self.fallback.view, [0.0, 1.0, 0.0, 0.0]);
        };

        while self.entries.len() >= Self::MAX_ENTRIES {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (_, tick))| *tick)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }

        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.lru_clock = self.lru_clock.wrapping_add(1);
        let tick = self.lru_clock;
        let gpu = Self::upload_mips_r8(device, queue, id, &mips);
        self.entries.insert(key.to_string(), (gpu, tick));
        let entry = self.entries.get(key).unwrap();
        (entry.0.id, &entry.0.view, [strength, scale, 0.0, 0.0])
    }

    fn clear(&mut self) -> bool {
        let had = !self.entries.is_empty();
        self.entries.clear();
        had
    }

    fn allocated_vram_bytes(&self) -> u64 {
        self.entries
            .values()
            .fold(self.fallback.vram_bytes, |acc, (g, _)| {
                acc.saturating_add(g.vram_bytes)
            })
    }
}

/// GPU-resident equalized screentone threshold maps (`R8Unorm`, see `tone_maps`), keyed by map
/// key (`cell:heart`, `noise:30`, `paper:linen-canvas`, `user:<hash>`, …).
pub(crate) struct ToneMapGpuCache {
    fallback: (u64, wgpu::TextureView),
    entries: HashMap<String, (u64, wgpu::Texture, wgpu::TextureView, u64)>,
    evicted_ids: Vec<u64>,
    next_id: u64,
    lru_clock: u64,
}

impl ToneMapGpuCache {
    const MAX_ENTRIES: usize = 24;

    fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
        let (_tex, view) = Self::upload(device, queue, 1, 1, &[128]);
        Self {
            fallback: (1, view),
            entries: HashMap::new(),
            evicted_ids: Vec::new(),
            next_id: 2,
            lru_clock: 1,
        }
    }

    #[inline]
    fn fallback_id(&self) -> u64 {
        self.fallback.0
    }

    /// Drops all cached GPU screentone threshold textures (keeping the 1×1 fallback and
    /// monotonic `next_id` intact so re-uploads never collide with stale bind groups).
    /// Returns `true` if at least one cached texture was released.
    fn clear(&mut self) -> bool {
        let had_entries = !self.entries.is_empty();
        self.entries.clear();
        self.evicted_ids.clear();
        had_entries
    }

    fn drain_evicted_ids(&mut self) -> std::vec::Drain<'_, u64> {
        self.evicted_ids.drain(..)
    }

    fn upload(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        width: u32,
        height: u32,
        data: &[u8],
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-tone-threshold-map"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            data,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(width),
                rows_per_image: Some(height),
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        (texture, view)
    }

    /// Resolves a map key to `(id, view)`; unknown / missing keys return the neutral fallback.
    fn resolve(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: Option<&str>,
    ) -> (u64, wgpu::TextureView) {
        let Some(key) = key else {
            return self.fallback.clone();
        };
        self.lru_clock = self.lru_clock.wrapping_add(1);
        let tick = self.lru_clock;
        if let Some(entry) = self.entries.get_mut(key) {
            entry.3 = tick;
            return (entry.0, entry.2.clone());
        }
        let Some(map) = super::tone_maps::tone_map(key) else {
            return self.fallback.clone();
        };
        while self.entries.len() >= Self::MAX_ENTRIES {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.3)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.evicted_ids.push(removed.0);
            }
        }
        let (tex, view) = Self::upload(device, queue, map.width, map.height, &map.data);
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(2);
        self.entries
            .insert(key.to_string(), (id, tex, view.clone(), tick));
        (id, view)
    }

    fn allocated_vram_bytes(&self) -> u64 {
        self.entries.values().fold(0u64, |acc, e| {
            let s = e.1.size();
            acc.saturating_add(s.width as u64 * s.height as u64)
        })
    }
}

/// Borrowed tone threshold map views (+ cache ids) bound at bindings 7/8 of the tile shader.
struct ToneViews<'a> {
    cell: &'a wgpu::TextureView,
    tex: &'a wgpu::TextureView,
    ids: (u64, u64),
}

/// Resolved GPU bindings + uniform rows of a layer's screentone.
struct LayerToneGpu {
    ext: [f32; 4],
    ext_flags: [u32; 4],
    analytic_code: u32,
    cell: (u64, wgpu::TextureView),
    tex: (u64, wgpu::TextureView),
}

fn resolve_layer_tone_gpu(
    cache: &mut ToneMapGpuCache,
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    meta: &LayerNodeMeta,
) -> LayerToneGpu {
    let tone_on = meta.tone_enabled.unwrap_or(false);
    let r = super::tone_maps::resolve_layer_tone(meta);
    let (cell, tex) = if tone_on {
        (
            cache.resolve(device, queue, r.cell_key.as_deref()),
            cache.resolve(device, queue, r.texture_key.as_deref()),
        )
    } else {
        (cache.fallback.clone(), cache.fallback.clone())
    };
    LayerToneGpu {
        ext: [r.offset[0], r.offset[1], r.texel_px, r.mix],
        ext_flags: [
            if tone_on { r.mode } else { 0 },
            u32::from(r.invert),
            u32::from(r.reflect_opacity),
            0,
        ],
        analytic_code: r.analytic_code,
        cell,
        tex,
    }
}

/// Small bounded LRU map for cached `wgpu::BindGroup`s. Keeps hot per-frame entries resident
/// without thrashing while strictly capping how many `TextureView` `Arc`s can ever be retained.
struct BoundedLruMap<K, V> {
    entries: HashMap<K, (V, u64)>,
    clock: u64,
    max_entries: usize,
}

impl<K: Copy + Eq + Hash, V> BoundedLruMap<K, V> {
    fn new(max_entries: usize) -> Self {
        Self {
            entries: HashMap::new(),
            clock: 0,
            max_entries: max_entries.max(1),
        }
    }

    fn get_or_insert_with(&mut self, key: K, make: impl FnOnce() -> V) -> &V {
        self.get_or_insert_with_hit(key, make).0
    }

    fn get_or_insert_with_hit(&mut self, key: K, make: impl FnOnce() -> V) -> (&V, bool) {
        self.clock = self.clock.wrapping_add(1);
        let tick = self.clock;
        if self.entries.contains_key(&key) {
            let entry = self.entries.get_mut(&key).expect("key present");
            entry.1 = tick;
            return (&entry.0, true);
        }
        while self.entries.len() >= self.max_entries {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (_, t))| *t)
                .map(|(k, _)| *k)
            {
                self.entries.remove(&oldest_key);
            } else {
                break;
            }
        }
        self.entries.insert(key, (make(), tick));
        (&self.entries.get(&key).expect("entry inserted").0, false)
    }

    fn retain(&mut self, mut keep: impl FnMut(&K) -> bool) {
        self.entries.retain(|k, _| keep(k));
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.clock = 0;
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Per-viewport cached `wgpu::BindGroup`s that depend only on `CompositorTargets` views
/// and fixed `FrameArenas::uniform_buf`. Invalidated automatically on viewport resize/reallocation
/// and whenever referenced cached textures (`StyledLayerCache`, `DocMaskCache`, `ToneMapGpuCache`)
/// are evicted or cleared.
struct ViewportBindGroupCache {
    present_bg: Option<(u64, wgpu::BindGroup)>,
    /// Cached `live_stroke_merge` bind groups keyed by `(mask_view_id, sel_vp_view_id, tone_cell_id, tone_tex_id)`.
    live_merge_bgs: BoundedLruMap<(u64, u64, u64, u64), wgpu::BindGroup>,
    last_sel_vp_view_id: u64,
    live_merge_bg_hits: u64,
    live_merge_bg_misses: u64,
    live_dab_bg: Option<wgpu::BindGroup>,
    frame_poly_bg: Option<wgpu::BindGroup>,
    blit_bgs: BoundedLruMap<(SurfaceId, bool, Option<SurfaceId>, u64), wgpu::BindGroup>,
    blit_view_bgs: BoundedLruMap<(u64, bool, Option<SurfaceId>, u64), wgpu::BindGroup>,
    adjustment_bgs: BoundedLruMap<(u64, u64, Option<SurfaceId>), wgpu::BindGroup>,
    layer_styles_bgs: HashMap<(SurfaceId, bool, bool, bool), wgpu::BindGroup>,
    sparse_stroke_bg: Option<((u8, u64), wgpu::BindGroup)>,
    sparse_mask_bg: Option<(u64, wgpu::BindGroup)>,
    impasto_proj_bg: Option<((u64, u64), wgpu::BindGroup)>,
    layer_tile_atlas_id: u64,
    layer_tile_bgs: BoundedLruMap<(bool, Option<SurfaceId>, u64, u64, u64), wgpu::BindGroup>,
    blur_bgs: HashMap<SurfaceId, wgpu::BindGroup>,
    impasto_light_bgs: HashMap<SurfaceId, wgpu::BindGroup>,
}

impl Default for ViewportBindGroupCache {
    fn default() -> Self {
        Self {
            present_bg: None,
            live_merge_bgs: BoundedLruMap::new(Self::MAX_LIVE_MERGE_BGS),
            last_sel_vp_view_id: 0,
            live_merge_bg_hits: 0,
            live_merge_bg_misses: 0,
            live_dab_bg: None,
            frame_poly_bg: None,
            blit_bgs: BoundedLruMap::new(Self::MAX_BLIT_BGS),
            blit_view_bgs: BoundedLruMap::new(Self::MAX_BLIT_VIEW_BGS),
            adjustment_bgs: BoundedLruMap::new(Self::MAX_ADJUSTMENT_BGS),
            layer_styles_bgs: HashMap::new(),
            sparse_stroke_bg: None,
            sparse_mask_bg: None,
            impasto_proj_bg: None,
            layer_tile_atlas_id: 0,
            layer_tile_bgs: BoundedLruMap::new(Self::MAX_LAYER_TILE_BGS),
            blur_bgs: HashMap::new(),
            impasto_light_bgs: HashMap::new(),
        }
    }
}

impl ViewportBindGroupCache {
    const MAX_LIVE_MERGE_BGS: usize = 16;
    const MAX_BLIT_BGS: usize = 64;
    const MAX_BLIT_VIEW_BGS: usize = 64;
    const MAX_ADJUSTMENT_BGS: usize = 64;
    const MAX_LAYER_TILE_BGS: usize = 128;

    fn clear(&mut self) {
        self.present_bg = None;
        self.live_merge_bgs.clear();
        self.last_sel_vp_view_id = 0;
        self.live_dab_bg = None;
        self.frame_poly_bg = None;
        self.blit_bgs.clear();
        self.blit_view_bgs.clear();
        self.adjustment_bgs.clear();
        self.layer_styles_bgs.clear();
        self.sparse_stroke_bg = None;
        self.sparse_mask_bg = None;
        self.impasto_proj_bg = None;
        self.layer_tile_atlas_id = 0;
        self.layer_tile_bgs.clear();
        self.blur_bgs.clear();
        self.impasto_light_bgs.clear();
    }

    fn invalidate_styled_view_id(&mut self, view_id: u64) {
        if view_id == 0 {
            return;
        }
        self.blit_view_bgs.retain(|k| k.0 != view_id);
    }

    fn invalidate_lut_view_id(&mut self, lut_view_id: u64) {
        if lut_view_id == 0 {
            return;
        }
        self.adjustment_bgs.retain(|k| k.0 != lut_view_id);
    }

    /// Drops cached blit bind groups that sample or clip with `surface` (it was re-created).
    fn invalidate_surface(&mut self, surface: SurfaceId) {
        self.blit_bgs.retain(|k| k.0 != surface && k.2 != Some(surface));
    }

    fn invalidate_doc_mask_view_id(&mut self, view_id: u64) {
        if view_id == 0 {
            return;
        }
        self.blit_bgs.retain(|k| k.3 != view_id);
        self.blit_view_bgs.retain(|k| k.3 != view_id);
        self.adjustment_bgs.retain(|k| k.1 != view_id);
        self.layer_tile_bgs.retain(|k| k.2 != view_id);
        self.live_merge_bgs.retain(|k| k.0 != view_id);
    }

    fn invalidate_tone_map_id(&mut self, tone_id: u64) {
        if tone_id == 0 {
            return;
        }
        self.layer_tile_bgs
            .retain(|k| k.3 != tone_id && k.4 != tone_id);
        self.live_merge_bgs
            .retain(|k| k.2 != tone_id && k.3 != tone_id);
    }

    fn invalidate_non_fallback_tone_maps(&mut self, fallback_id: u64) {
        self.layer_tile_bgs
            .retain(|k| k.3 == fallback_id && k.4 == fallback_id);
        self.live_merge_bgs
            .retain(|k| k.2 == fallback_id && k.3 == fallback_id);
    }

    fn sync_selection_vp_view_id(&mut self, current_sel_view_id: u64) {
        if self.last_sel_vp_view_id != current_sel_view_id {
            let prev = self.last_sel_vp_view_id;
            if prev != 0 {
                self.live_merge_bgs.retain(|k| k.1 != prev);
            }
            self.last_sel_vp_view_id = current_sel_view_id;
        }
    }
}

/// Complete native `wgpu` + WGSL Layer Compositor.
pub struct WgpuCompositor {
    pipelines: Arc<CompositorPipelines>,
    arenas: FrameArenas,
    targets: CompositorTargets,
    bg_cache: ViewportBindGroupCache,

    lut_cache: AdjustmentLutCache,
    doc_mask_cache: DocMaskCache,
    export_doc_mask_cache: DocMaskCache,
    styled_cache: StyledLayerCache,
    canvas_tex_cache: CanvasTextureGpuCache,
    tone_map_cache: ToneMapGpuCache,
    quad_cache: LayerQuadGpuCache,
    /// Per-`(doc_id, layer_id)` premultiplied `Rgba8Unorm` vector layer texture cache.
    vector_texture_cache: super::vector_gpu::VectorTextureCache,
    /// Lazy `vello_gpu` sparse-strip vector rendering pass (multiple layers per encoder).
    vello_vector_pass: Option<super::vector_gpu::VelloVectorPass>,
    /// Continuous-Scroll neighbor ghost page GPU textures (keyed by `(doc_id, page_id)`).
    ghost_cache: NeighborGhostGpuCache,
    stack_tracker: LayerStackCacheTracker,

    live_stroke: LiveStrokeSession,
    /// Test/A-B override for the fused live pass (`None` = env default).
    live_fused_override: Option<bool>,
    /// Live frames that took the fused pass (diagnostics + tests).
    pub(crate) live_fused_frames: u64,
    /// Rgba16Float pipelines for exports/thumbnails when the viewport runs 8-bit targets.
    export_pipelines: OnceLock<Arc<CompositorPipelines>>,
    pending_stroke_commit: Option<PendingStrokeCommit>,
    /// Post-commit frames that re-composited only the stroke area (diagnostics + tests).
    pub(crate) scissored_commit_frames: u64,
    last_rendered_doc_id: Option<String>,
    last_render_scale: f32,
    camera_navigating: bool,
    last_camera_sig: Option<u64>,
    last_final_scene_sig: Option<u64>,
    /// `RemotePeerDraftManager::revision` seen by the last viewport frame + the layers that
    /// showed drafts then (a draft change invalidates the below/above stack caches).
    last_remote_drafts_rev: u64,
    last_remote_draft_layers: Vec<String>,
    last_composite_scissor: Option<ScissorRect>,
    /// Signature of the last frame's Continuous-Scroll ghost state (slots + texture versions).
    /// A change forces the single-pass path so ghosts are redrawn into `FinalScene`.
    last_ghosts_sig: Option<u64>,
}

impl WgpuCompositor {
    /// Records that the live GPU stroke on `layer_id` was committed into `doc_rect` (doc px), so
    /// the following frame can re-composite just that area. Only valid right after live frames of
    /// the same document, layer and camera; anything else falls back to a full composite.
    pub fn note_committed_stroke(&mut self, doc_id: &str, layer_id: &str, doc_rect: DocBounds) {
        self.pending_stroke_commit = match self.live_stroke.active_key.as_ref() {
            Some((d, l, cam, _)) if d == doc_id && l == layer_id && !doc_rect.is_empty() => {
                Some(PendingStrokeCommit {
                    doc_id: doc_id.to_string(),
                    layer_id: layer_id.to_string(),
                    camera_sig: *cam,
                    doc_rect,
                    predicted_scissor: self.live_stroke.last_predicted_scissor,
                    unit_settings_sig: self.live_stroke.unit_settings_sig,
                })
            }
            _ => None,
        };
    }

    /// Forces the fused live-stroke pass on or off (`None` restores the env default).
    #[cfg(test)]
    pub(crate) fn set_live_fused_override(&mut self, on: Option<bool>) {
        self.live_fused_override = on;
    }

    pub fn new(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        surface_format: wgpu::TextureFormat,
        width: u32,
        height: u32,
    ) -> Self {
        let pipelines = Arc::new(CompositorPipelines::new(device, surface_format));
        Self::new_with_pipelines(device, queue, pipelines, width, height)
    }

    /// Fresh compositor of the same viewport size and swapchain format but `target_format`
    /// surfaces (test hook behind `GpuRenderer::force_compositor_target_format`).
    #[cfg(test)]
    pub(crate) fn rebuilt_with_target_format(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        target_format: wgpu::TextureFormat,
    ) -> Self {
        Self::new_with_target_format(
            device,
            queue,
            self.pipelines.surface_format(),
            target_format,
            self.targets.width,
            self.targets.height,
        )
    }

    /// Viewport compositor whose surfaces use `target_format` (`Rgba8Unorm` on weak GPUs / 4K,
    /// see [`super::target_policy`]). Exports and thumbnails still composite in `Rgba16Float`.
    pub fn new_with_target_format(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        surface_format: wgpu::TextureFormat,
        target_format: wgpu::TextureFormat,
        width: u32,
        height: u32,
    ) -> Self {
        let pipelines = Arc::new(CompositorPipelines::new_with_target_format(
            device,
            surface_format,
            target_format,
        ));
        Self::new_with_pipelines(device, queue, pipelines, width, height)
    }

    pub(crate) fn new_with_pipelines(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        pipelines: Arc<CompositorPipelines>,
        width: u32,
        height: u32,
    ) -> Self {
        let arenas = FrameArenas::new(device);
        let targets = CompositorTargets::new_with_format(
            device,
            queue,
            width.max(1),
            height.max(1),
            pipelines.target_format(),
        );
        let mut styled_cache = StyledLayerCache::new(8);
        styled_cache.format = pipelines.target_format();
        Self {
            pipelines,
            arenas,
            targets,
            bg_cache: ViewportBindGroupCache::default(),
            lut_cache: AdjustmentLutCache::new(),
            doc_mask_cache: DocMaskCache::new(),
            export_doc_mask_cache: DocMaskCache::new(),
            styled_cache,
            canvas_tex_cache: CanvasTextureGpuCache::new(device, queue),
            tone_map_cache: ToneMapGpuCache::new(device, queue),
            quad_cache: LayerQuadGpuCache::new(device, queue),
            vector_texture_cache: super::vector_gpu::VectorTextureCache::new(),
            vello_vector_pass: None,
            ghost_cache: NeighborGhostGpuCache::new(device, queue),
            stack_tracker: LayerStackCacheTracker::new(),
            live_stroke: LiveStrokeSession::default(),
            live_fused_override: None,
            live_fused_frames: 0,
            export_pipelines: OnceLock::new(),
            pending_stroke_commit: None,
            scissored_commit_frames: 0,
            last_rendered_doc_id: None,
            last_render_scale: 1.0,
            camera_navigating: false,
            last_camera_sig: None,
            last_final_scene_sig: None,
            last_remote_drafts_rev: 0,
            last_remote_draft_layers: Vec::new(),
            last_composite_scissor: None,
            // Empty-slot sig (not None): the first frame of a slot-less document must NOT
            // be forced onto the single-pass path by a spurious "ghosts changed".
            last_ghosts_sig: Some(empty_ghosts_sig()),
        }
    }

    pub(crate) fn pipelines_arc(&self) -> Arc<CompositorPipelines> {
        Arc::clone(&self.pipelines)
    }

    /// Color format of this compositor's viewport surfaces (`Rgba16Float` or `Rgba8Unorm`).
    pub fn target_format(&self) -> wgpu::TextureFormat {
        self.pipelines.target_format()
    }

    /// Pipelines for export/thumbnail targets, which always stay `Rgba16Float`.
    fn export_pipelines_arc(&self, device: &wgpu::Device) -> Arc<CompositorPipelines> {
        if self.pipelines.target_format() == wgpu::TextureFormat::Rgba16Float {
            return Arc::clone(&self.pipelines);
        }
        Arc::clone(self.export_pipelines.get_or_init(|| {
            Arc::new(CompositorPipelines::new_with_target_format(
                device,
                self.pipelines.surface_format(),
                wgpu::TextureFormat::Rgba16Float,
            ))
        }))
    }

    pub fn resize(&mut self, device: &wgpu::Device, width: u32, height: u32) {
        let (logical_changed, reallocated) = self.targets.ensure_size_detailed(device, width, height);
        if logical_changed || reallocated {
            // Clear bind groups and viewport-sized caches on ANY logical resize (even within slack)
            // because `styled_cache` & `doc_mask_cache` depend on exact viewport dimensions; stale
            // BindGroups would otherwise retain dropped ID3D12Resources!
            self.bg_cache.clear();
            self.stack_tracker.invalidate_all();
            self.styled_cache.clear();
            self.doc_mask_cache.clear();
            self.live_stroke.active_key = None;
            self.live_stroke.has_live_dabs = false;
            self.live_stroke.last_predicted_scissor = None;
            self.last_final_scene_sig = None;
            // FinalScene was reallocated (cleared) => ghost pixels are gone too.
            self.last_ghosts_sig = None;
        }
    }

    /// Shrinks oversized slack-allocated viewport targets & staging arenas, trims unused
    /// nested/transient stacks (live-stroke, layer-styles, impasto), and clears idle GPU caches
    /// (`styled_cache`, `doc_mask_cache`, `canvas_tex_cache`, `tone_map_cache`, and matching `bg_cache`).
    pub fn trim_on_idle(&mut self, device: &wgpu::Device) {
        let trimmed_size = self.targets.trim_to_logical_size(device);
        let trimmed_stacks = self.targets.trim_unused_stacks(0, 0, 0, true, true, true);
        let shrank_uniform_arena = self.arenas.shrink_to_baseline_if_oversized(device);
        let evicted_styled = self.styled_cache.clear_tracked();
        let evicted_masks = self.doc_mask_cache.clear_tracked();
        let cleared_canvas_tex = self.canvas_tex_cache.clear();
        let cleared_tone_maps = self.tone_map_cache.clear();

        if trimmed_size || trimmed_stacks || shrank_uniform_arena {
            self.bg_cache.clear();
            self.live_stroke.active_key = None;
            self.live_stroke.has_live_dabs = false;
            self.live_stroke.last_predicted_scissor = None;
            if trimmed_size {
                self.stack_tracker.invalidate_all();
                self.last_final_scene_sig = None;
                self.last_ghosts_sig = None;
            }
        } else {
            for view_id in evicted_styled {
                self.bg_cache.invalidate_styled_view_id(view_id);
            }
            for view_id in evicted_masks {
                self.bg_cache.invalidate_doc_mask_view_id(view_id);
            }
            if cleared_canvas_tex {
                self.bg_cache.present_bg = None;
            }
            if cleared_tone_maps {
                self.bg_cache
                    .invalidate_non_fallback_tone_maps(self.tone_map_cache.fallback_id());
            }
        }
    }

    /// Drops cached live-stroke & impasto projection `BindGroup`s so freed stroke/impasto pool
    /// textures are not retained in VRAM via `TextureView` `Arc`s after pen-up / pool shrink.
    pub fn invalidate_live_stroke_bind_groups(&mut self) {
        self.bg_cache.sparse_stroke_bg = None;
        self.bg_cache.sparse_mask_bg = None;
        self.bg_cache.impasto_proj_bg = None;
    }

    /// Drops cached live-merge `BindGroup`s referencing viewport selection mask views so freed
    /// `GpuSelectionOverlay` textures release VRAM immediately when selection is cleared.
    pub fn invalidate_selection_bind_groups(&mut self) {
        self.bg_cache.live_merge_bgs.clear();
        self.bg_cache.last_sel_vp_view_id = 0;
    }

    /// Releases every optional compositor target/cache when no document is open (e.g. Home screen).
    pub fn release_all_optional_surfaces(&mut self) {
        self.targets.release_all_optional_surfaces();
        self.styled_cache.clear();
        self.doc_mask_cache.clear();
        self.export_doc_mask_cache.clear();
        self.canvas_tex_cache.clear();
        self.tone_map_cache.clear();
        self.vector_texture_cache.clear();
        self.vello_vector_pass = None;
        self.lut_cache.clear();
        self.arenas.lod_summary_cache.clear();
        self.bg_cache.clear();
        self.stack_tracker.invalidate_all();
        self.live_stroke.active_key = None;
        self.live_stroke.has_live_dabs = false;
        self.live_stroke.last_predicted_scissor = None;
        self.last_final_scene_sig = None;
        self.last_ghosts_sig = None;
        self.last_rendered_doc_id = None;
    }

    /// Frees all compositor GPU caches owned by `doc_id` (viewport layer masks, styled-layer
    /// surfaces, and bind groups referencing them). If `doc_id` was the last rendered viewport
    /// document, also releases all optional compositor targets/stacks so closing a tab returns
    /// its VRAM immediately.
    pub fn invalidate_document(&mut self, doc_id: &str) {
        let evicted_masks = self.doc_mask_cache.invalidate_document_tracked(doc_id);
        self.export_doc_mask_cache.invalidate_document(doc_id);
        let evicted_styled = self.styled_cache.invalidate_document_tracked(doc_id);
        self.quad_cache.invalidate_document(doc_id);
        self.ghost_cache.invalidate_document(doc_id);
        self.vector_texture_cache.evict_document(doc_id);
        for view_id in evicted_masks {
            self.bg_cache.invalidate_doc_mask_view_id(view_id);
        }
        for view_id in evicted_styled {
            self.bg_cache.invalidate_styled_view_id(view_id);
        }
        if self
            .live_stroke
            .active_key
            .as_ref()
            .is_some_and(|(d, ..)| d == doc_id)
        {
            self.clear_live_stroke();
        }
        if self.last_rendered_doc_id.as_deref() == Some(doc_id) {
            self.last_rendered_doc_id = None;
            self.stack_tracker.invalidate_all();
            self.last_final_scene_sig = None;
            self.last_ghosts_sig = None;
            self.clear_live_stroke();
            self.lut_cache.clear();
            self.arenas.lod_summary_cache.clear();
            self.targets.release_all_optional_surfaces();
            self.tone_map_cache.clear();
            self.bg_cache.clear();
        }
    }

    /// Invalidates cached vector scene state for a layer (actual rendering now reads directly
    /// from `Document`'s `VectorLayerState` via `vello_gpu` in [`Self::render_vector_layers`]).
    pub fn update_vector_mesh(
        &mut self,
        _layer_id: &str,
        _vertices: Vec<f64>,
        _indices: Vec<u32>,
        _color: [f32; 4],
        _opacity: f32,
    ) {
        self.last_final_scene_sig = None;
    }

    /// Evicts a layer's cached vector texture across documents (or for a specific document via
    /// [`Self::clear_vector_layer`]).
    pub fn clear_vector_mesh(&mut self, layer_id: &str) {
        if let Some(doc_id) = self.last_rendered_doc_id.clone() {
            self.vector_texture_cache.evict_layer(&doc_id, layer_id);
        }
        self.last_final_scene_sig = None;
    }

    /// Evicts a specific `(doc_id, layer_id)` cached vector texture and invalidates final scene sig.
    pub fn clear_vector_layer(&mut self, doc_id: &str, layer_id: &str) {
        self.vector_texture_cache.evict_layer(doc_id, layer_id);
        self.last_final_scene_sig = None;
    }

    /// Renders all visible `LayerType::Vector` layers in `doc` via `vello_gpu` into
    /// per-`(doc_id, layer_id)` premultiplied `Rgba8Unorm` textures on `encoder`.
    /// Static layers whose `(vp_w, vp_h, camera_sig, layer_version, in_flight_sig)` signature
    /// matches their cached texture are skipped (0 GPU work per frame).
    #[allow(clippy::too_many_arguments)]
    pub fn render_vector_layers(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        doc: &Document,
        in_flight: Option<&crate::vector::InFlightVectorStroke>,
        vp_w: u32,
        vp_h: u32,
        camera: &crate::types::CameraState,
        dpr: f64,
    ) {
        // Prune cached textures for deleted layers of this document.
        self.vector_texture_cache.retain_doc_layers(&doc.id, |lid| {
            doc.layers
                .iter()
                .any(|l| l.meta.id == lid && l.meta.layer_type == LayerType::Vector)
        });

        let doc_w = doc.dimensions.width.max(1) as f64;
        let doc_h = doc.dimensions.height.max(1) as f64;
        let mut began_encoder = false;

        for layer in &doc.layers {
            if layer.meta.layer_type != LayerType::Vector {
                continue;
            }
            if !doc.is_layer_effectively_visible(&layer.meta.id) {
                continue;
            }
            let active_in_flight = in_flight
                .filter(|s| s.doc_id == doc.id && s.layer_id == layer.meta.id);
            let vstate = layer.meta.vector_strokes.as_ref();
            if !crate::vector::has_drawable_vector_geometry(vstate, active_in_flight) {
                // Ensure cleared / erased-empty layers never leave ghost textures behind.
                self.vector_texture_cache.evict_layer(&doc.id, &layer.meta.id);
                continue;
            }

            let sig = super::vector_gpu::compute_vector_layer_render_sig(
                vp_w,
                vp_h,
                camera,
                dpr,
                layer.grid.layer_version,
                active_in_flight,
            );
            let cache_hit = self
                .vector_texture_cache
                .get_sig(&doc.id, &layer.meta.id)
                == Some(sig);
            self.vector_texture_cache
                .ensure_texture(device, &doc.id, &layer.meta.id, vp_w, vp_h);
            // `ensure_texture` may clear the cache on viewport resize — re-check hit.
            if cache_hit
                && self
                    .vector_texture_cache
                    .get_sig(&doc.id, &layer.meta.id)
                    == Some(sig)
            {
                continue;
            }
            let Some(target_view) = self
                .vector_texture_cache
                .get_view(&doc.id, &layer.meta.id)
            else {
                continue;
            };

            let pass = self
                .vello_vector_pass
                .get_or_insert_with(super::vector_gpu::VelloVectorPass::new);
            if !began_encoder {
                pass.begin_encoder();
                began_encoder = true;
            }
            let empty_state = crate::vector::VectorLayerState::default();
            let state_ref = vstate.unwrap_or(&empty_state);
            pass.render_layer(
                device,
                queue,
                encoder,
                target_view,
                state_ref,
                active_in_flight,
                camera,
                doc_w,
                doc_h,
                dpr,
                vp_w,
                vp_h,
            );
            self.vector_texture_cache
                .set_sig(&doc.id, &layer.meta.id, sig);
        }
    }

    /// Get the cached vector texture view for `(doc_id, layer_id)`.
    pub fn get_vector_texture_view(&self, doc_id: &str, layer_id: &str) -> Option<&wgpu::TextureView> {
        self.vector_texture_cache.get_view(doc_id, layer_id)
    }

    /// Check if `(doc_id, layer_id)` has a cached vector texture.
    pub fn has_vector_texture(&self, doc_id: &str, layer_id: &str) -> bool {
        self.vector_texture_cache.get_view(doc_id, layer_id).is_some()
    }

    pub fn targets_allocated_vram_bytes(&self) -> u64 {
        self.targets.allocated_vram_bytes()
    }

    /// Total estimated VRAM bytes occupied across all compositor viewport targets, styled-layer
    /// cache, viewport mask caches, and any active export chunk targets.
    pub fn total_compositor_vram_bytes(&self) -> u64 {
        self.targets
            .allocated_vram_bytes()
            .saturating_add(self.arenas.allocated_vram_bytes())
            .saturating_add(self.styled_cache.allocated_vram_bytes())
            .saturating_add(self.doc_mask_cache.allocated_vram_bytes())
            .saturating_add(self.export_doc_mask_cache.allocated_vram_bytes())
            .saturating_add(self.canvas_tex_cache.allocated_vram_bytes())
            .saturating_add(self.tone_map_cache.allocated_vram_bytes())
            .saturating_add(self.quad_cache.allocated_vram_bytes())
    }

    pub fn live_merge_bg_cache_stats(&self) -> (u64, u64) {
        (self.bg_cache.live_merge_bg_hits, self.bg_cache.live_merge_bg_misses)
    }

    pub fn tree_cache_stats(&self) -> (u64, u64) {
        self.stack_tracker.tree_cache_stats()
    }

    pub fn targets_allocated_surface_count(&self) -> usize {
        self.targets.allocated_surface_count()
    }

    /// Export/flatten render targets are allocated per call (`local_export_targets` /
    /// `CompositorTargets::new_exact`) and dropped before returning, so the compositor never
    /// retains export VRAM between calls; only the export mask cache can outlive a call.
    pub fn has_export_targets(&self) -> bool {
        self.export_doc_mask_cache.allocated_vram_bytes() > 0
    }

    pub fn invalidate_all_caches(&mut self) {
        self.bg_cache.clear();
        self.arenas.lod_summary_cache.clear();
        self.stack_tracker.invalidate_all();
        self.styled_cache.clear();
        self.doc_mask_cache.clear();
        self.export_doc_mask_cache.clear();
        self.canvas_tex_cache.clear();
        self.lut_cache.clear();
        self.quad_cache.clear();
        self.live_stroke.active_key = None;
        self.live_stroke.has_live_dabs = false;
        self.live_stroke.last_predicted_scissor = None;
        self.last_final_scene_sig = None;
    }

    pub fn invalidate_final_scene_cache(&mut self) {
        self.last_final_scene_sig = None;
    }

    pub fn clear_live_stroke(&mut self) {
        self.live_stroke.active_key = None;
        self.live_stroke.has_live_dabs = false;
        self.live_stroke.is_eraser = false;
        self.live_stroke.last_predicted_scissor = None;
        self.last_final_scene_sig = None;
    }

    pub fn set_camera_navigating(&mut self, active: bool) {
        self.camera_navigating = active;
    }

    pub fn stack_cache_stats(&self) -> StackCacheStats {
        self.stack_tracker.stats
    }

    pub fn styled_cache_stats(&self) -> (u64, u64) {
        (self.styled_cache.hits, self.styled_cache.rebuilds)
    }

    pub fn last_composite_scissor(&self) -> Option<ScissorRect> {
        self.last_composite_scissor
    }

    pub fn doc_mask_rebuilds(&self) -> u64 {
        self.doc_mask_cache.rebuilds
    }

    // ========================================================================
    // Main Real-Time Viewport Render Entry Point (3-Slice Cache + Dirty Scissor)
    // ========================================================================

    #[allow(clippy::too_many_arguments)]
    pub fn render_viewport_frame(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        camera: &CameraState,
        viewport_w: u32,
        viewport_h: u32,
        dpr: f32,
        pending_dabs: &[DabInstance],
        live_is_eraser: bool,
        stroke_active: bool,
        output_view: &wgpu::TextureView,
    ) {
        self.render_viewport_frame_with_brush(
            device,
            queue,
            tile_pool,
            doc,
            scratch,
            display,
            camera,
            viewport_w,
            viewport_h,
            dpr,
            pending_dabs,
            live_is_eraser,
            stroke_active,
            None,
            output_view,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_viewport_frame_with_brush(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        camera: &CameraState,
        viewport_w: u32,
        viewport_h: u32,
        dpr: f32,
        pending_dabs: &[DabInstance],
        live_is_eraser: bool,
        stroke_active: bool,
        gpu_stroke_overlay: Option<LiveGpuStrokeOverlay<'_>>,
        output_view: &wgpu::TextureView,
    ) {
        self.render_viewport_frame_full(
            device,
            queue,
            tile_pool,
            doc,
            scratch,
            display,
            camera,
            viewport_w,
            viewport_h,
            dpr,
            pending_dabs,
            live_is_eraser,
            stroke_active,
            gpu_stroke_overlay,
            None,
            output_view,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_viewport_frame_full(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        camera: &CameraState,
        viewport_w: u32,
        viewport_h: u32,
        dpr: f32,
        pending_dabs: &[DabInstance],
        live_is_eraser: bool,
        stroke_active: bool,
        gpu_stroke_overlay: Option<LiveGpuStrokeOverlay<'_>>,
        liquify_engine: Option<&crate::tools::GpuLiquifyEngine>,
        output_view: &wgpu::TextureView,
    ) {
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-compositor-viewport-encoder"),
        });
        self.encode_viewport_frame_full(
            device,
            queue,
            &mut encoder,
            tile_pool,
            doc,
            scratch,
            display,
            camera,
            viewport_w,
            viewport_h,
            dpr,
            pending_dabs,
            live_is_eraser,
            stroke_active,
            gpu_stroke_overlay,
            liquify_engine,
            output_view,
        );
        queue.submit(Some(encoder.finish()));
    }

    /// Encodes the full viewport compositor frame into a caller-supplied `CommandEncoder`
    /// and uploads staged arena buffers to `queue` WITHOUT submitting, allowing the caller
    /// (`GpuRenderer`) to combine selection projection, compositing, marching ants, and
    /// cursor overlay into ONE `queue.submit` per frame!
    #[allow(clippy::too_many_arguments)]
    pub fn encode_viewport_frame_full(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        camera: &CameraState,
        viewport_w: u32,
        viewport_h: u32,
        dpr: f32,
        pending_dabs: &[DabInstance],
        live_is_eraser: bool,
        stroke_active: bool,
        gpu_stroke_overlay: Option<LiveGpuStrokeOverlay<'_>>,
        liquify_engine: Option<&crate::tools::GpuLiquifyEngine>,
        output_view: &wgpu::TextureView,
    ) {
        self.encode_viewport_frame_with_overlays(
            device,
            queue,
            encoder,
            tile_pool,
            doc,
            scratch,
            display,
            camera,
            viewport_w,
            viewport_h,
            dpr,
            pending_dabs,
            live_is_eraser,
            stroke_active,
            gpu_stroke_overlay,
            liquify_engine,
            InStackOverlays::default(),
            output_view,
        );
    }

    /// Encodes the full viewport compositor frame including optional in-stack `Rgba16Float`
    /// Transform, Tool Preview, and Multiplayer Remote Draft overlays.
    #[allow(clippy::too_many_arguments)]
    pub fn encode_viewport_frame_with_overlays(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        display: &CompositorDisplayConfig,
        camera: &CameraState,
        viewport_w: u32,
        viewport_h: u32,
        dpr: f32,
        pending_dabs: &[DabInstance],
        live_is_eraser: bool,
        stroke_active: bool,
        mut gpu_stroke_overlay: Option<LiveGpuStrokeOverlay<'_>>,
        liquify_engine: Option<&crate::tools::GpuLiquifyEngine>,
        in_stack_overlays: InStackOverlays<'_>,
        output_view: &wgpu::TextureView,
    ) {
        // A post-commit hint is only valid for the very next frame, whichever path it takes.
        let pending_commit = self.pending_stroke_commit.take();
        let out_w = viewport_w.max(1);
        let out_h = viewport_h.max(1);
        let out_dpr = if dpr.is_finite() && dpr > 0.05 { dpr } else { 1.0 };
        let (vp_w, vp_h, comp_dpr, clamped_scale) =
            effective_compositor_dims(out_w, out_h, out_dpr, display.render_scale);
        let scale_reduced = clamped_scale + 0.001 < self.last_render_scale;
        self.last_render_scale = clamped_scale;
        self.resize(device, vp_w, vp_h);
        if scale_reduced && self.targets.trim_to_logical_size_with_margin(device, 0) {
            self.bg_cache.clear();
            self.stack_tracker.invalidate_all();
            self.last_final_scene_sig = None;
            self.clear_live_stroke();
        }
        if self.last_rendered_doc_id.as_deref() != Some(doc.id.as_str()) {
            self.last_rendered_doc_id = Some(doc.id.clone());
        }
        tile_pool.begin_frame();
        tile_pool.unpin_all_pinned();
        self.styled_cache.begin_frame();

        // Render visible Vector Layers via `vello_gpu` into per-(doc_id, layer_id) textures.
        self.render_vector_layers(
            device,
            queue,
            encoder,
            doc,
            in_stack_overlays.in_flight_vector_stroke,
            vp_w,
            vp_h,
            camera,
            comp_dpr as f64,
        );

        let vector_in_flight_active = in_stack_overlays
            .in_flight_vector_stroke
            .is_some_and(|s| s.doc_id == doc.id && s.style.tool != crate::vector::VectorTool::Eraser && !s.knots.is_empty());
        let liquify_active = liquify_engine.is_some_and(|l| l.is_active());
        let transform_or_tool_active = in_stack_overlays
            .transform_engine
            .as_ref()
            .is_some_and(|t| t.is_active())
            || in_stack_overlays.tool_preview.is_some_and(|p| p.is_active());
        let mut in_stack_overlays = in_stack_overlays;
        let draft_mgr = in_stack_overlays.remote_drafts.take();
        let mut in_stack_state = InStackOverlayState::new(in_stack_overlays);
        let view = FrameRenderView::new_scaled(
            doc,
            *camera,
            vp_w,
            vp_h,
            comp_dpr,
            out_w,
            out_h,
            out_dpr,
            liquify_active,
            false,
        );
        in_stack_state.find_transform_effects(doc, view.color_mode);
        let full_scissor = ScissorRect::full(vp_w, vp_h);

        // Collaborators' live strokes: upload this frame's projection, then hand the manager to
        // every pass as a shared reference (drafts are drawn at their own layer's position).
        let all_drafts: Option<&crate::collab::RemotePeerDraftManager> = draft_mgr.map(|rd| {
            rd.prepare_frame(
                device,
                queue,
                &crate::collab::DraftProjection {
                    viewport_w: view.viewport_w,
                    viewport_h: view.viewport_h,
                    doc_w: view.dimensions.width,
                    doc_h: view.dimensions.height,
                    pan_x: view.camera.pan_x,
                    pan_y: view.camera.pan_y,
                    zoom: view.camera.zoom,
                    rotation_rad: view.rot_rad,
                    flip: view.flip,
                    dpr: view.dpr,
                },
            );
            &*rd
        });
        let remote_drafts_active = all_drafts.is_some_and(|r| r.has_active_drafts());
        let frame_drafts = if remote_drafts_active { all_drafts } else { None };
        if let Some(rd) = all_drafts {
            if rd.revision() != self.last_remote_drafts_rev {
                let now_layers = if remote_drafts_active {
                    rd.draft_layer_ids()
                } else {
                    Vec::new()
                };
                // While drafts are live the active unit is recomposited every frame (full
                // scissor); cached slices only need a refresh when a draft sits on another
                // layer, or once when the last draft disappears.
                let active_id = doc.active_layer_id.as_deref();
                let only_active = remote_drafts_active
                    && now_layers
                        .iter()
                        .chain(self.last_remote_draft_layers.iter())
                        .all(|id| Some(id.as_str()) == active_id);
                if !only_active {
                    self.stack_tracker.invalidate_below();
                    self.stack_tracker.invalidate_above();
                }
                self.last_final_scene_sig = None;
                self.last_remote_drafts_rev = rd.revision();
                self.last_remote_draft_layers = now_layers;
            }
        }
        if !remote_drafts_active && self.targets.release_remote_draft_layer() {
            // Blit bind groups are cached per SurfaceId: drop the ones that still point at the
            // freed texture, or the next draft would be blitted from the previous stroke's pixels.
            self.bg_cache.invalidate_surface(SurfaceId::RemoteDraftLayer);
        }

        let gpu_overlay_active = gpu_stroke_overlay
            .as_ref()
            .is_some_and(|ov| ov.brush_engine.is_active());
        let is_live_stroke = stroke_active || gpu_overlay_active || !pending_dabs.is_empty();
        if !is_live_stroke {
            self.live_stroke.active_key = None;
            self.live_stroke.has_live_dabs = false;
            self.live_stroke.last_predicted_scissor = None;
        }

        let is_camera_moving = (self.camera_navigating
            || self
                .last_camera_sig
                .is_some_and(|prev| prev != view.camera_sig))
            && !is_live_stroke;
        self.last_camera_sig = Some(view.camera_sig);

        // Continuous Scroll: hash the neighbor ghost state; a change forces the single-pass
        // path so ghosts are redrawn into FinalScene (the stack path only touches the
        // active-doc region and would leave stale/missing ghost pixels).
        let ghosts_sig = compute_neighbor_ghosts_sig(doc);
        let ghosts_changed = self.last_ghosts_sig != Some(ghosts_sig);
        self.last_ghosts_sig = Some(ghosts_sig);
        let ghosts_active = !doc.neighbor_slots.is_empty();

        // Transform & Tool Previews take the single-pass in-stack path (like Liquify) so
        // BelowCache/AboveCache never ghost stale replaced layers; Remote Drafts also render
        // in-stack inside BOTH the cached 3-slice path (supporting concurrent local live strokes!)
        // and the single-pass path.
        let use_stack_cache = display.layer_stack_caching
            && !is_camera_moving
            && !liquify_active
            && !transform_or_tool_active
            && !ghosts_changed;

        if use_stack_cache {
            // Evaluate 3-slice stack cache FIRST so untouched below/above cache layers are never
            // scanned, uploaded, or pinned, and pure hover / marching-ants frames skip compositing!
            let eval = self
                .stack_tracker
                .evaluate_cached(doc, display, vp_w, vp_h, view.dpr, camera);
            let partition = &eval.partition;

            // Fast Path A: Pure hover cursor move or marching-ants tick with unchanged FinalScene
            let final_scene_sig = if !is_live_stroke && !remote_drafts_active && !vector_in_flight_active {
                Some(compute_final_scene_sig(&eval, doc, display))
            } else {
                None
            };

            if let Some(sig) = final_scene_sig {
                if !eval.below_dirty
                    && !eval.above_dirty
                    && self.last_final_scene_sig == Some(sig)
                {
                    self.stack_tracker.stats.cache_hits += 1;
                    self.stack_tracker.stats.final_scene_hits += 1;
                    self.last_composite_scissor = Some(ScissorRect::full(0, 0));
                    // Continuous Scroll: ghosts are redrawn (write mode = deterministic)
                    // before EVERY present so the fast paths never skip them.
                    render_neighbor_ghosts(
                        device,
                        queue,
                        encoder,
                        &self.pipelines,
                        &mut self.arenas,
                        &self.targets,
                        &view,
                        doc,
                        &mut self.ghost_cache,
                    );
                    let (ct_id, ct_view, ct_params) =
                        self.canvas_tex_cache.resolve(device, queue, doc.canvas_texture.as_ref());
                    present_scene_to_view(
                        device,
                        queue,
                        &self.pipelines,
                        &mut self.arenas,
                        &self.targets,
                        Some(&mut self.bg_cache),
                        encoder,
                        output_view,
                        &view,
                        display.show_checkerboard,
                        display.matte_color,
                        &display.soft_proof,
                        display.value_check_enabled,
                        display.show_pixel_grid,
                        display.show_canvas_shadow,
                        false,
                        false,
                        false,
                        ghosts_active,
                        ct_id,
                        ct_view,
                        ct_params,
                    );
                    self.arenas.upload_staging_buffers(queue);
                    tile_pool.end_frame_in_flight();
                    return;
                }
            }

            // Pre-evaluate live-stroke init & dirty scissor so zero-change live-stroke frames
            // (e.g. stabilizer hold with no sealed segments & no predicted dabs) skip ALL work!
            let active_layer_opt = doc
                .active_layer_id
                .as_deref()
                .and_then(|id| doc.layers.iter().find(|l| l.meta.id == id))
                .filter(|l| l.meta.layer_type.has_tiles());

            let mut precomputed_gpu_update_scissor: Option<ScissorRect> = None;
            let mut precomputed_pred_scissor: Option<ScissorRect> = None;
            let mut skip_live_stroke_frame = false;
            // Pen-down without a full ActiveBase render: FinalScene provably shows this exact state
            // (its signature matches), so only the cells the stroke touches need the active layer.
            let mut lazy_live_init = false;

            if is_live_stroke {
                if let Some(active_layer) = active_layer_opt {
                    let desired_key = (
                        doc.id.as_str(),
                        active_layer.meta.id.as_str(),
                        view.camera_sig,
                        active_layer.grid.layer_version,
                    );
                    let needs_init = match self.live_stroke.active_key.as_ref() {
                        Some((d, l, cs, lv)) => {
                            (d.as_str(), l.as_str(), *cs, *lv) != desired_key
                        }
                        None => true,
                    };

                    if let Some(overlay) =
                        gpu_stroke_overlay.as_ref().filter(|ov| ov.brush_engine.is_active())
                    {
                        let scale = view.camera.zoom * view.dpr;
                        let styles = parse_layer_styles(active_layer.meta.styles.as_ref());
                        let style_pad = (styles.max_margin_doc_px() * scale).ceil() as i32;
                        let has_live_impasto = overlay
                            .live_impasto
                            .as_ref()
                            .map(|li| li.light)
                            .or_else(|| {
                                overlay
                                    .brush_engine
                                    .active_impasto_overlay_with_id()
                                    .map(|(_, _, _, l)| l)
                            })
                            .or_else(|| {
                                if active_layer.grid.has_impasto() {
                                    Some(active_layer.meta.impasto_light.unwrap_or_default())
                                } else {
                                    None
                                }
                            })
                            .is_some_and(|l| l.enabled && l.depth > 0.001 && l.relief_contrast > 0.001);
                        let max_vp_pad = view.viewport_w.max(view.viewport_h) as i32;
                        // Scale impasto raymarch (13 doc-px + Sobel/bilinear) and watercolor wet-edge
                        // radius cleanly with `zoom * dpr` so neither clips into a square scissor!
                        let imp_pad_px = if has_live_impasto {
                            ((13.0 * scale).ceil() as i32 + 4).clamp(16, max_vp_pad)
                        } else {
                            0
                        };
                        let ab = overlay.brush_engine.active_brush();
                        let wet_pad_px = if ab.wet_edge > 0.001 {
                            ((ab.wet_edge_radius.clamp(3.0, 32.0) * scale).ceil() as i32 + 4)
                                .clamp(8, max_vp_pad)
                        } else {
                            0
                        };
                        let base_pad = 8i32.max(imp_pad_px).max(wet_pad_px);

                        let cur_pred_scissor = if !overlay.predicted_dabs.is_empty() {
                            gpu_dabs_dirty_scissor(overlay.predicted_dabs, &view, base_pad + style_pad)
                        } else {
                            None
                        };
                        let dirty_doc_scissor = overlay.dirty_doc_bounds.and_then(|b| {
                            doc_bounds_to_scissor(
                                b,
                                &view.camera,
                                view.dimensions.width,
                                view.dimensions.height,
                                view.viewport_w,
                                view.viewport_h,
                                view.dpr,
                                base_pad + style_pad,
                            )
                        });
                        let clamped_pred =
                            cur_pred_scissor.map(|s| s.clamp(view.viewport_w, view.viewport_h));
                        precomputed_pred_scissor = clamped_pred;

                        lazy_live_init = needs_init
                            && !eval.below_dirty
                            && !eval.above_dirty
                            && !remote_drafts_active
                            && !has_live_impasto
                            && !styles.has_active()
                            && self.live_fused_override.unwrap_or_else(live_fused_enabled)
                            && self.last_final_scene_sig.is_some()
                            && self.last_final_scene_sig
                                == Some(compute_final_scene_sig(&eval, doc, display));
                        if (needs_init && !lazy_live_init) || eval.below_dirty || eval.above_dirty {
                            precomputed_gpu_update_scissor = Some(full_scissor);
                        } else {
                            let mut acc: Option<ScissorRect> = dirty_doc_scissor;
                            if let Some(prev_p) = self.live_stroke.last_predicted_scissor {
                                acc = Some(match acc {
                                    Some(a) => a.union(prev_p),
                                    None => prev_p,
                                });
                            }
                            if let Some(cur_p) = cur_pred_scissor {
                                acc = Some(match acc {
                                    Some(a) => a.union(cur_p),
                                    None => cur_p,
                                });
                            }
                            match acc {
                                Some(sc) => {
                                    let clamped = sc.clamp(view.viewport_w, view.viewport_h);
                                    if clamped.is_empty() {
                                        skip_live_stroke_frame = true;
                                    } else {
                                        precomputed_gpu_update_scissor = Some(clamped);
                                    }
                                }
                                None => {
                                    // Zero stroke pixels changed (e.g. stabilizer hold): DO NOT fall back to full_scissor!
                                    skip_live_stroke_frame = true;
                                }
                            }
                        }
                    } else if !needs_init
                        && !eval.below_dirty
                        && !eval.above_dirty
                        && pending_dabs.is_empty()
                        && self.live_stroke.has_live_dabs
                    {
                        skip_live_stroke_frame = true;
                    }
                }
            }

            if skip_live_stroke_frame && !remote_drafts_active {
                self.live_stroke.last_predicted_scissor = precomputed_pred_scissor;
                self.stack_tracker.stats.cache_hits += 1;
                self.stack_tracker.stats.live_stroke_zero_skips += 1;
                self.last_composite_scissor = Some(ScissorRect::full(0, 0));
                // Continuous Scroll: ghosts are redrawn (write mode = deterministic)
                // before EVERY present so no fast path ever skips them.
                render_neighbor_ghosts(
                    device,
                    queue,
                    encoder,
                    &self.pipelines,
                    &mut self.arenas,
                    &self.targets,
                    &view,
                    doc,
                    &mut self.ghost_cache,
                );
                let (ct_id, ct_view, ct_params) =
                    self.canvas_tex_cache.resolve(device, queue, doc.canvas_texture.as_ref());
                present_scene_to_view(
                    device,
                    queue,
                    &self.pipelines,
                    &mut self.arenas,
                    &self.targets,
                    Some(&mut self.bg_cache),
                    encoder,
                    output_view,
                    &view,
                    display.show_checkerboard,
                    display.matte_color,
                    &display.soft_proof,
                    display.value_check_enabled,
                    display.show_pixel_grid,
                    display.show_canvas_shadow,
                    false,
                    false,
                    false,
                    ghosts_active,
                    ct_id,
                    ct_view,
                    ct_params,
                );
                self.arenas.upload_staging_buffers(queue);
                tile_pool.end_frame_in_flight();
                return;
            }

            // Prepare GPU resources ONLY for layers that will actually be rendered this frame!
            let active_is_bg = partition
                .active_unit
                .as_ref()
                .is_some_and(|u| unit_is_background_layer(u, doc));
            let onion_after_active_bg = !display.onion_skin_frames.is_empty() && active_is_bg;
            let onion_in_below_cache =
                !display.onion_skin_frames.is_empty() && !onion_after_active_bg;

            let mut needed_layers = std::mem::take(&mut self.arenas.scratch_needed_layers);
            needed_layers.clear();
            needed_layers.resize(doc.layers.len(), false);
            if eval.below_dirty {
                for unit in &partition.below_units {
                    mark_unit_layers(unit, &mut needed_layers);
                }
            }
            if (eval.below_dirty && onion_in_below_cache) || onion_after_active_bg {
                for (idx, layer) in doc.layers.iter().enumerate() {
                    if layer.meta.layer_type.has_tiles()
                        && doc.is_layer_effectively_visible(&layer.meta.id)
                        && display
                            .onion_skin_frames
                            .iter()
                            .any(|f| f.layer_id == layer.meta.id)
                    {
                        needed_layers[idx] = true;
                    }
                }
            }
            if eval.above_dirty {
                for unit in &partition.above_cached_units {
                    mark_unit_layers(unit, &mut needed_layers);
                }
            }
            if let Some(active_unit) = &partition.active_unit {
                mark_unit_layers(active_unit, &mut needed_layers);
            }
            for dyn_unit in &partition.above_dynamic_units {
                mark_unit_layers(dyn_unit, &mut needed_layers);
            }

            crate::gpu_timing::begin(encoder);
            prepare_document_gpu_resources(
                device,
                queue,
                &self.pipelines,
                &mut self.arenas,
                Some(&mut self.bg_cache),
                encoder,
                tile_pool,
                &mut self.lut_cache,
                &mut self.doc_mask_cache,
                doc,
                scratch,
                &display.cel_visibility_overrides,
                &display.onion_skin_frames,
                Some(&needed_layers),
                false,
                &view,
            );
            crate::gpu_timing::end(encoder, "prep: tile uploads + LOD");
            self.arenas.scratch_needed_layers = needed_layers;
            // Start in-flight protection AFTER resource prep so temporary LOD 0..2 mipmap
            // scratch tiles are never locked against eviction across layers during this frame.
            tile_pool.begin_frame_in_flight();

            crate::gpu_timing::begin(encoder);
            // Step 1: Rebuild above_active_cache if dirty (lazily allocated ONLY when above units exist!)
            if eval.above_dirty && !partition.above_cached_units.is_empty() {
                self.targets.ensure_above_cache(device);
                clear_surface(
                    &self.pipelines,
                    &self.targets,
                    encoder,
                    SurfaceId::AboveCache,
                    full_scissor,
                );
                let override_blend = partition.above_strategy == AboveSliceStrategy::BakedSingleBlend;
                for unit in &partition.above_cached_units {
                    let mut ctx = PassCtx {
                        device,
                        queue,
                        pipelines: &self.pipelines,
                        arenas: &mut self.arenas,
                        targets: &mut self.targets,
                        bg_cache: Some(&mut self.bg_cache),
                        tile_pool,
                        lut_cache: &self.lut_cache,
                        doc_mask_cache: &self.doc_mask_cache,
                        styled_cache: &mut self.styled_cache,
                        tone_maps: &mut self.tone_map_cache,
                quad_cache: &mut self.quad_cache,
                        vector_texture_cache: &self.vector_texture_cache,
                        doc,
                        scratch,
                        cel_overrides: &display.cel_visibility_overrides,
                        view: &view,
                        live_stroke_layer_id: None,
                        allow_style_cache: true,
                        liquify_engine: None,
                        in_stack_overlays: None,
                        remote_drafts: frame_drafts,
                        suppress_layer_mask: false,
                    };
                    render_compositing_unit(
                        &mut ctx,
                        encoder,
                        unit,
                        SurfaceId::AboveCache,
                        None,
                        false,
                        0,
                        0,
                        0,
                        override_blend,
                        full_scissor,
                    );
                }
                self.stack_tracker.stats.above_rebuilds += 1;
            }

            // Step 2: Rebuild below_active_cache if dirty (lazily allocated ONLY when below units or onion skins exist!)
            let has_below_content = !partition.below_units.is_empty() || onion_in_below_cache;
            if eval.below_dirty && has_below_content {
                self.targets.ensure_below_cache(device);
                clear_surface(
                    &self.pipelines,
                    &self.targets,
                    encoder,
                    SurfaceId::BelowCache,
                    full_scissor,
                );
                {
                    let mut ctx = PassCtx {
                        device,
                        queue,
                        pipelines: &self.pipelines,
                        arenas: &mut self.arenas,
                        targets: &mut self.targets,
                        bg_cache: Some(&mut self.bg_cache),
                        tile_pool,
                        lut_cache: &self.lut_cache,
                        doc_mask_cache: &self.doc_mask_cache,
                        styled_cache: &mut self.styled_cache,
                        tone_maps: &mut self.tone_map_cache,
                quad_cache: &mut self.quad_cache,
                        vector_texture_cache: &self.vector_texture_cache,
                        doc,
                        scratch,
                        cel_overrides: &display.cel_visibility_overrides,
                        view: &view,
                        live_stroke_layer_id: None,
                        allow_style_cache: true,
                        liquify_engine: None,
                        in_stack_overlays: None,
                        remote_drafts: frame_drafts,
                        suppress_layer_mask: false,
                    };
                    let onion_split_idx =
                        if onion_in_below_cache && partition.active_unit.is_none() {
                            Some(compute_onion_skin_insertion_index(
                                &partition.below_units,
                                doc,
                                &display.onion_skin_frames,
                            ))
                        } else {
                            None
                        };
                    let mut onion_drawn = !onion_in_below_cache;
                    for (i, unit) in partition.below_units.iter().enumerate() {
                        if !onion_drawn && onion_split_idx == Some(i) {
                            render_onion_skins(
                                &mut ctx,
                                encoder,
                                &display.onion_skin_frames,
                                SurfaceId::BelowCache,
                                full_scissor,
                            );
                            onion_drawn = true;
                        }
                        render_compositing_unit(
                            &mut ctx,
                            encoder,
                            unit,
                            SurfaceId::BelowCache,
                            None,
                            false,
                            0,
                            0,
                            0,
                            false,
                            full_scissor,
                        );
                    }
                    // Render onion skin ghosts ON TOP of paper/background layers (underneath active cel)
                    if !onion_drawn {
                        render_onion_skins(
                            &mut ctx,
                            encoder,
                            &display.onion_skin_frames,
                            SurfaceId::BelowCache,
                            full_scissor,
                        );
                    }
                }
                self.stack_tracker.stats.below_rebuilds += 1;
            }

            crate::gpu_timing::end(encoder, "cache: below/above rebuild");
            if !eval.below_dirty && !eval.above_dirty {
                self.stack_tracker.stats.cache_hits += 1;
            }

            // Step 3: Live WYSIWYG stroke update + tight dirty-rect scissor computation
            let mut use_live_layer_id: Option<&str> = None;
            let mut composite_scissor = full_scissor;
            let mut live_fused_done = false;

            if is_live_stroke {
                if let Some(active_layer) = active_layer_opt {
                    self.targets.ensure_active_base(device);
                    self.targets.ensure_live_stroke(device);
                    self.targets.ensure_active_unit(device);
                    let active_has_styles =
                        parse_layer_styles(active_layer.meta.styles.as_ref()).has_active();

                    let desired_key = (
                        doc.id.clone(),
                        active_layer.meta.id.clone(),
                        view.camera_sig,
                        active_layer.grid.layer_version,
                    );
                    let needs_init = self.live_stroke.active_key.as_ref() != Some(&desired_key);

                    if needs_init && lazy_live_init {
                        self.live_stroke.reset_base_cells(view.viewport_w, view.viewport_h, false);
                        self.live_stroke.active_key = Some(desired_key.clone());
                        self.live_stroke.has_live_dabs = false;
                        self.live_stroke.is_eraser = live_is_eraser;
                    } else if needs_init {
                        crate::gpu_timing::begin(encoder);
                        // First dab (or camera/layer changed): capture active layer raw base tiles once
                        clear_surface(
                            &self.pipelines,
                            &self.targets,
                            encoder,
                            SurfaceId::ActiveBase,
                            full_scissor,
                        );
                        clear_surface(
                            &self.pipelines,
                            &self.targets,
                            encoder,
                            SurfaceId::LiveStroke,
                            full_scissor,
                        );
                        {
                            let mut ctx = PassCtx {
                                device,
                                queue,
                                pipelines: &self.pipelines,
                                arenas: &mut self.arenas,
                                targets: &mut self.targets,
                                bg_cache: Some(&mut self.bg_cache),
                                tile_pool,
                                lut_cache: &self.lut_cache,
                                doc_mask_cache: &self.doc_mask_cache,
                                styled_cache: &mut self.styled_cache,
                                tone_maps: &mut self.tone_map_cache,
                quad_cache: &mut self.quad_cache,
                                vector_texture_cache: &self.vector_texture_cache,
                                doc,
                                scratch,
                                cel_overrides: &display.cel_visibility_overrides,
                                view: &view,
                                live_stroke_layer_id: None,
                                allow_style_cache: false,
                                liquify_engine: None,
                                in_stack_overlays: None,
                                remote_drafts: frame_drafts,
                                suppress_layer_mask: false,
                            };
                            render_layer_raw_tiles(
                                &mut ctx,
                                encoder,
                                active_layer,
                                SurfaceId::ActiveBase,
                                full_scissor,
                            );
                        }
                        self.live_stroke.reset_base_cells(view.viewport_w, view.viewport_h, true);
                        self.live_stroke.active_key = Some(desired_key);
                        self.live_stroke.has_live_dabs = false;
                        self.live_stroke.is_eraser = live_is_eraser;
                        crate::gpu_timing::end(encoder, "live: init ActiveBase");
                    }

                    if let Some(overlay) = gpu_stroke_overlay.as_mut().filter(|ov| ov.brush_engine.is_active()) {
                        let scale = view.camera.zoom * view.dpr;
                        let max_vp_pad = view.viewport_w.max(view.viewport_h);
                        let has_impasto_shadow = overlay.live_impasto.is_some()
                            || overlay.brush_engine.active_impasto_overlay_with_id().is_some()
                            || active_layer.grid.has_impasto();
                        let imp_pad = if has_impasto_shadow {
                            (((13.0 * scale).ceil() as u32).saturating_add(4))
                                .clamp(16, max_vp_pad)
                        } else {
                            0
                        };
                        let update_scissor = precomputed_gpu_update_scissor
                            .map(|s| {
                                if imp_pad > 0 {
                                    s.expand(imp_pad, view.viewport_w, view.viewport_h)
                                } else {
                                    s
                                }
                            })
                            .unwrap_or(full_scissor)
                            .clamp(view.viewport_w, view.viewport_h);

                        // Phase 5 Live Impasto 3D Relief Lighting on ActiveUnit (zero cost on flat layers!)
                        let live_imp_light = overlay
                            .live_impasto
                            .as_ref()
                            .map(|li| li.light)
                            .or_else(|| {
                                overlay
                                    .brush_engine
                                    .active_impasto_overlay_with_id()
                                    .map(|(_, _, _, l)| l)
                            })
                            .or_else(|| {
                                if active_layer.grid.has_impasto() {
                                    Some(active_layer.meta.impasto_light.unwrap_or_default())
                                } else {
                                    None
                                }
                            })
                            .filter(|l| l.enabled && l.depth > 0.001 && l.relief_contrast > 0.001);

                        // Fused live pass: when the active unit is just this plain raster layer and
                        // nothing sits between it and the baked above slice, merge + composite run as
                        // ONE full-screen draw straight into FinalScene (no ActiveUnit write, no below
                        // copy, no unit/above blits).
                        let fused_cfg = if self.live_fused_override.unwrap_or_else(live_fused_enabled)
                            && !active_has_styles
                            && live_imp_light.is_none()
                            && !remote_drafts_active
                            && !onion_after_active_bg
                            && partition.above_dynamic_units.is_empty()
                            && is_node_visible(active_layer, &display.cel_visibility_overrides)
                            && active_layer.meta.opacity > 0.001
                        {
                            partition.active_unit.as_ref().and_then(|unit| {
                                let base = doc.layers.get(unit.group.base_node.layer_index)?;
                                let clipped_visible = unit.group.clipped_nodes.iter().any(|cn| {
                                    doc.layers.get(cn.layer_index).is_some_and(|l| {
                                        is_node_visible(l, &display.cel_visibility_overrides)
                                            && l.meta.opacity > 0.001
                                    })
                                });
                                let plain_raster = !matches!(
                                    base.meta.layer_type,
                                    LayerType::Adjustment
                                        | LayerType::Folder
                                        | LayerType::FrameFolder
                                        | LayerType::PdfLinked
                                );
                                (base.meta.id == active_layer.meta.id
                                    && plain_raster
                                    && unit.group.base_node.children.is_empty()
                                    && !clipped_visible)
                                    .then(|| LiveFusedComposite {
                                        layer_blend: active_layer.meta.blend_mode,
                                        unit_opacity: unit.inherited_opacity,
                                        has_below: has_below_content,
                                        above_blend: (!partition.above_cached_units.is_empty()).then(|| {
                                            if partition.above_strategy
                                                == AboveSliceStrategy::BakedSingleBlend
                                            {
                                                partition.above_cache_blend_mode
                                            } else {
                                                BlendMode::Normal
                                            }
                                        }),
                                    })
                            })
                        } else {
                            None
                        };
                        // A previous fused frame left ActiveUnit stale: rebuild it everywhere.
                        let update_scissor = if fused_cfg.is_none()
                            && (self.live_stroke.active_unit_stale || lazy_live_init)
                        {
                            full_scissor
                        } else {
                            update_scissor
                        };
                        // Lazy pen-down init: render the active layer only into ActiveBase cells the
                        // merge is about to read for the first time this stroke.
                        let base_runs = self.live_stroke.take_invalid_base_runs(
                            update_scissor,
                            view.viewport_w,
                            view.viewport_h,
                        );
                        if !base_runs.is_empty() {
                            crate::gpu_timing::begin(encoder);
                            for run in &base_runs {
                                clear_surface(
                                    &self.pipelines,
                                    &self.targets,
                                    encoder,
                                    SurfaceId::ActiveBase,
                                    *run,
                                );
                            }
                            let mut ctx = PassCtx {
                                device,
                                queue,
                                pipelines: &self.pipelines,
                                arenas: &mut self.arenas,
                                targets: &mut self.targets,
                                bg_cache: Some(&mut self.bg_cache),
                                tile_pool,
                                lut_cache: &self.lut_cache,
                                doc_mask_cache: &self.doc_mask_cache,
                                styled_cache: &mut self.styled_cache,
                                tone_maps: &mut self.tone_map_cache,
                quad_cache: &mut self.quad_cache,
                                vector_texture_cache: &self.vector_texture_cache,
                                doc,
                                scratch,
                                cel_overrides: &display.cel_visibility_overrides,
                                view: &view,
                                live_stroke_layer_id: None,
                                allow_style_cache: false,
                                liquify_engine: None,
                                in_stack_overlays: None,
                                remote_drafts: frame_drafts,
                                suppress_layer_mask: false,
                            };
                            for run in &base_runs {
                                render_layer_raw_tiles(
                                    &mut ctx,
                                    encoder,
                                    active_layer,
                                    SurfaceId::ActiveBase,
                                    *run,
                                );
                            }
                            crate::gpu_timing::end(encoder, "live: lazy ActiveBase cells");
                        }
                        if fused_cfg.is_some() && has_below_content {
                            self.targets.ensure_below_cache(device);
                        }
                        let clamped_pred_scissor = precomputed_pred_scissor;
                        self.live_stroke.last_predicted_scissor = clamped_pred_scissor;

                        let is_mask_stroke = overlay.is_mask_stroke;
                        let is_direct_replace =
                            !is_mask_stroke && overlay.brush_engine.is_direct_replace_mode();

                        crate::gpu_timing::begin(encoder);
                        if is_direct_replace {
                            // Phase 5 Natural Paint / Color Mixing: seed LiveStroke with ActiveBase
                            // inside update_scissor, then project complete updated straight RGBA16F
                            // tiles with premultiplication + BlendState::REPLACE!
                            get_surface(&self.targets, SurfaceId::ActiveBase).copy_region_to(
                                encoder,
                                get_surface(&self.targets, SurfaceId::LiveStroke),
                                update_scissor,
                            );
                        } else {
                            // Clear live stroke surface inside update_scissor so stale predicted dabs disappear cleanly
                            clear_surface(
                                &self.pipelines,
                                &self.targets,
                                encoder,
                                SurfaceId::LiveStroke,
                                update_scissor,
                            );
                        }

                        // Project ONLY visible touched sparse GPU stroke tiles into LiveStroke surface
                        let use_nearest_stroke = layer_uses_nearest(active_layer, &view);
                        // Direct-replace tiles carry the layer's own stored pixels, so on a
                        // zoomed-out Monochrome layer they must be binarized BEFORE filtering,
                        // exactly like the untouched tiles from `render_layer_raw_tiles`.
                        let stroke_mono_thresh = {
                            let (expr_mode, mono_thresh, _, _) =
                                resolve_expression_params(active_layer, view.color_mode);
                            (is_direct_replace && expr_mode == 2 && !use_nearest_stroke)
                                .then_some(mono_thresh)
                        };
                        let (stroke_atlas_id, stroke_atlas_views, stroke_tile_map) =
                            overlay.brush_engine.active_stroke_atlas_with_id();
                        project_sparse_stroke_tiles_into_surface(
                            device,
                            queue,
                            &self.pipelines,
                            &mut self.arenas,
                            &self.targets,
                            Some(&mut self.bg_cache),
                            encoder,
                            stroke_atlas_id,
                            &stroke_atlas_views,
                            stroke_tile_map,
                            is_direct_replace,
                            use_nearest_stroke,
                            stroke_mono_thresh,
                            &view,
                            update_scissor,
                        );

                        if !overlay.predicted_dabs.is_empty() && !update_scissor.is_empty() {
                            let pred_scissor = clamped_pred_scissor.unwrap_or(update_scissor);
                            if !pred_scissor.is_empty() {
                                overlay.brush_engine.render_predicted_dabs_into_viewport(
                                    device,
                                    queue,
                                    encoder,
                                    &get_surface(&self.targets, SurfaceId::LiveStroke).view,
                                    overlay.predicted_dabs,
                                    [view.viewport_w as f32, view.viewport_h as f32],
                                    [view.camera.pan_x, view.camera.pan_y],
                                    view.camera.zoom,
                                    view.rot_rad,
                                    view.flip,
                                    view.dpr,
                                    [
                                        pred_scissor.x,
                                        pred_scissor.y,
                                        pred_scissor.width,
                                        pred_scissor.height,
                                    ],
                                );
                            }
                        }

                        crate::gpu_timing::end(encoder, "live: clear + project stroke");
                        crate::gpu_timing::begin(encoder);
                        let ab = overlay.brush_engine.active_brush();
                        let merge_params = LiveMergeParams {
                            combine_mode: if is_mask_stroke {
                                33
                            } else if is_direct_replace {
                                32
                            } else {
                                ab.brush_combine_mode.as_u32()
                            },
                            is_eraser: !is_mask_stroke
                                && !is_direct_replace
                                && (ab.is_effective_eraser() || live_is_eraser),
                            is_bg_eraser: !is_mask_stroke && !is_direct_replace && ab.is_bg_eraser,
                            brush_opacity: if is_direct_replace {
                                1.0
                            } else {
                                ab.opacity.clamp(0.0, 1.0)
                            },
                            bg_color: ab.bg_color,
                            pigment_strength: ab.stroke_pigment_strength(),
                            // Keep ActiveUnit un-attenuated when layer styles are active so Stroke
                            // coverage (alpha >= 0.5) never disappears at layer.meta.opacity <= 0.5!
                            unattenuated_layer_opacity: active_has_styles,
                        };
                        self.live_stroke.has_live_dabs = true;
                        self.live_stroke.is_eraser = merge_params.is_eraser;

                        merge_live_stroke_layer(
                            device,
                            queue,
                            &self.pipelines,
                            &mut self.arenas,
                            &self.targets,
                            Some(&mut self.bg_cache),
                            &self.doc_mask_cache,
                            &mut self.tone_map_cache,
                            &doc.id,
                            encoder,
                            active_layer,
                            merge_params,
                            overlay.selection_vp_mask,
                            overlay.selection_vp_mask_id,
                            &view,
                            update_scissor,
                            fused_cfg,
                        );
                        if fused_cfg.is_some() {
                            live_fused_done = true;
                            self.live_fused_frames = self.live_fused_frames.saturating_add(1);
                            self.live_stroke.active_unit_stale = true;
                            crate::gpu_timing::end(encoder, "live: fused merge + composite");
                        } else {
                            if update_scissor == full_scissor {
                                self.live_stroke.active_unit_stale = false;
                            }
                            crate::gpu_timing::end(encoder, "live: merge -> ActiveUnit");
                        }

                        if let Some(imp_light) = live_imp_light {
                            let engine_imp_overlay =
                                overlay.brush_engine.active_impasto_overlay_with_id();
                            self.targets.ensure_impasto_surfaces(device);
                            let live_height_triple = overlay
                                .live_impasto
                                .as_ref()
                                .map(|li| (0u64, li.height_atlas_view, li.height_tile_map))
                                .or_else(|| engine_imp_overlay.map(|(id, v, m, _)| (id, v, m)));
                            // Scissored impasto height projection (scaled to cover full 13 doc-px raymarch + Sobel!)
                            let height_pad = (((13.0 * view.camera.zoom * view.dpr).ceil() as u32)
                                .saturating_add(4))
                                .clamp(22, view.viewport_w.max(view.viewport_h));
                            let height_scissor =
                                update_scissor.expand(height_pad, view.viewport_w, view.viewport_h);
                            project_impasto_height_tiles(
                                device,
                                queue,
                                &self.pipelines,
                                &mut self.arenas,
                                &self.targets,
                                Some(&mut self.bg_cache),
                                tile_pool,
                                encoder,
                                doc,
                                active_layer,
                                live_height_triple,
                                &view,
                                height_scissor,
                            );
                            // Copy unlit ActiveUnit -> ImpastoColorScratch, then light back -> ActiveUnit
                            get_surface(&self.targets, SurfaceId::ActiveUnit).copy_region_to(
                                encoder,
                                get_surface(&self.targets, SurfaceId::ImpastoColorScratch),
                                update_scissor,
                            );
                            run_impasto_lighting_pass(
                                device,
                                queue,
                                &self.pipelines,
                                &mut self.arenas,
                                &self.targets,
                                Some(&mut self.bg_cache),
                                encoder,
                                SurfaceId::ImpastoColorScratch,
                                SurfaceId::ActiveUnit,
                                imp_light,
                                &view,
                                update_scissor,
                            );
                        }

                        use_live_layer_id = Some(active_layer.meta.id.as_str());
                        if (!needs_init || lazy_live_init) && !eval.below_dirty && !eval.above_dirty {
                            composite_scissor = update_scissor;
                        }
                        self.live_stroke.unit_settings_sig = partition.active_unit.as_ref().map(|u| {
                            let mut h = Fnv1a64::new();
                            hash_compositing_unit_settings(
                                &mut h,
                                u,
                                &doc.layers,
                                &display.cel_visibility_overrides,
                            );
                            h.finish()
                        });
                    } else {
                        // Legacy Phase 3 radial dab preview path (retained for compositor unit tests)
                        let dab_scissor = if !needs_init && !eval.below_dirty && !eval.above_dirty && !pending_dabs.is_empty() {
                            let styles = parse_layer_styles(active_layer.meta.styles.as_ref());
                            let style_pad = (styles.max_margin_doc_px() * view.camera.zoom * view.dpr).ceil() as i32;
                            dabs_dirty_scissor(pending_dabs, &view, 6 + style_pad)
                        } else {
                            Some(full_scissor)
                        };

                        if !pending_dabs.is_empty() {
                            self.live_stroke.has_live_dabs = true;
                            self.live_stroke.is_eraser = live_is_eraser;
                            if let Some(sc) = dab_scissor {
                                stamp_live_dabs_into_surface(
                                    device,
                                    queue,
                                    &self.pipelines,
                                    &mut self.arenas,
                                    &self.targets,
                                    Some(&mut self.bg_cache),
                                    encoder,
                                    pending_dabs,
                                    &view,
                                    sc,
                                );
                            }
                        }

                        if self.live_stroke.has_live_dabs {
                            let merge_scissor = if self.live_stroke.active_unit_stale {
                                full_scissor
                            } else {
                                dab_scissor.unwrap_or(full_scissor)
                            };
                            if merge_scissor == full_scissor {
                                self.live_stroke.active_unit_stale = false;
                            }
                            let merge_params = LiveMergeParams {
                                combine_mode: CspBrushCombineMode::Normal.as_u32(),
                                is_eraser: self.live_stroke.is_eraser,
                                is_bg_eraser: false,
                                brush_opacity: 1.0,
                                bg_color: [1.0, 1.0, 1.0],
                                pigment_strength: 0.0,
                                unattenuated_layer_opacity: active_has_styles,
                            };
                            merge_live_stroke_layer(
                                device,
                                queue,
                                &self.pipelines,
                                &mut self.arenas,
                                &self.targets,
                                Some(&mut self.bg_cache),
                                &self.doc_mask_cache,
                                &mut self.tone_map_cache,
                                &doc.id,
                                encoder,
                                active_layer,
                                merge_params,
                                None,
                                0,
                                &view,
                                merge_scissor,
                                None,
                            );
                            use_live_layer_id = Some(active_layer.meta.id.as_str());
                            if !needs_init && !eval.below_dirty && !eval.above_dirty {
                                composite_scissor = merge_scissor;
                            }
                        }
                    }
                }
            }

            // Post-commit frame: FinalScene still shows the live preview, which matches the committed
            // layer everywhere outside the stroke, so only the stroke area needs the tile re-render.

            if !is_live_stroke && !remote_drafts_active && !eval.below_dirty && !eval.above_dirty {
                if let (Some(pc), Some(active_layer)) = (pending_commit, active_layer_opt) {
                    if pc.doc_id == doc.id
                        && pc.layer_id == active_layer.meta.id
                        && pc.camera_sig == view.camera_sig
                        && pc.unit_settings_sig.is_some()
                        && pc.unit_settings_sig
                            == partition.active_unit.as_ref().map(|u| {
                                let mut h = Fnv1a64::new();
                                hash_compositing_unit_settings(
                                    &mut h,
                                    u,
                                    &doc.layers,
                                    &display.cel_visibility_overrides,
                                );
                                h.finish()
                            })
                    {
                        let scale = view.camera.zoom * view.dpr;
                        let styles = parse_layer_styles(active_layer.meta.styles.as_ref());
                        let style_pad = (styles.max_margin_doc_px() * scale).ceil() as i32;
                        let imp_pad = if active_layer.grid.has_impasto() {
                            (13.0 * scale).ceil() as i32 + 4
                        } else {
                            0
                        };
                        let pad = 8 + style_pad + imp_pad;
                        if let Some(sc) = doc_bounds_to_scissor(
                            pc.doc_rect,
                            &view.camera,
                            view.dimensions.width,
                            view.dimensions.height,
                            view.viewport_w,
                            view.viewport_h,
                            view.dpr,
                            pad,
                        ) {
                            let sc = match pc.predicted_scissor {
                                Some(p) => sc.union(p),
                                None => sc,
                            }
                            .clamp(view.viewport_w, view.viewport_h);
                            if !sc.is_empty() {
                                composite_scissor = sc;
                                self.scissored_commit_frames =
                                    self.scissored_commit_frames.saturating_add(1);
                            }
                        }
                    }
                }
            }

            // Step 4: Composite the 3 slices into FinalScene strictly inside `composite_scissor`!
            if remote_drafts_active {
                composite_scissor = full_scissor;
            }
            self.last_composite_scissor = Some(composite_scissor);
            if !composite_scissor.is_empty() && !live_fused_done {
                crate::gpu_timing::begin(encoder);
                if has_below_content {
                    self.targets.ensure_below_cache(device);
                    get_surface(&self.targets, SurfaceId::BelowCache).copy_region_to(
                        encoder,
                        get_surface(&self.targets, SurfaceId::FinalScene),
                        composite_scissor,
                    );
                } else {
                    clear_surface(
                        &self.pipelines,
                        &self.targets,
                        encoder,
                        SurfaceId::FinalScene,
                        composite_scissor,
                    );
                }
                crate::gpu_timing::end(encoder, "composite: below -> FinalScene");

                {
                    let mut ctx = PassCtx {
                        device,
                        queue,
                        pipelines: &self.pipelines,
                        arenas: &mut self.arenas,
                        targets: &mut self.targets,
                        bg_cache: Some(&mut self.bg_cache),
                        tile_pool,
                        lut_cache: &self.lut_cache,
                        doc_mask_cache: &self.doc_mask_cache,
                        styled_cache: &mut self.styled_cache,
                        tone_maps: &mut self.tone_map_cache,
                quad_cache: &mut self.quad_cache,
                        vector_texture_cache: &self.vector_texture_cache,
                        doc,
                        scratch,
                        cel_overrides: &display.cel_visibility_overrides,
                        view: &view,
                        live_stroke_layer_id: use_live_layer_id,
                        allow_style_cache: use_live_layer_id.is_none(),
                        liquify_engine: None,
                        in_stack_overlays: None,
                        remote_drafts: frame_drafts,
                        suppress_layer_mask: false,
                    };

                    crate::gpu_timing::begin(encoder);
                    if let Some(active_unit) = &partition.active_unit {
                        render_compositing_unit(
                            &mut ctx,
                            encoder,
                            active_unit,
                            SurfaceId::FinalScene,
                            None,
                            false,
                            0,
                            0,
                            0,
                            false,
                            composite_scissor,
                        );
                        if onion_after_active_bg {
                            render_onion_skins(
                                &mut ctx,
                                encoder,
                                &display.onion_skin_frames,
                                SurfaceId::FinalScene,
                                composite_scissor,
                            );
                        }
                    }

                    // Collaborators' live strokes are drawn at their own layer's position inside
                    // `render_raster_layer_tiles` (see `render_raster_layer_with_drafts`).

                    crate::gpu_timing::end(encoder, "composite: active unit");
                    crate::gpu_timing::begin(encoder);
                    for dyn_unit in &partition.above_dynamic_units {
                        render_compositing_unit(
                            &mut ctx,
                            encoder,
                            dyn_unit,
                            SurfaceId::FinalScene,
                            None,
                            false,
                            0,
                            0,
                            0,
                            false,
                            composite_scissor,
                        );
                    }

                    if !partition.above_cached_units.is_empty() {
                        let above_blend = if partition.above_strategy == AboveSliceStrategy::BakedSingleBlend {
                            partition.above_cache_blend_mode
                        } else {
                            BlendMode::Normal
                        };
                        blit_surface_onto(
                            &mut ctx,
                            encoder,
                            SurfaceId::AboveCache,
                            SurfaceId::FinalScene,
                            above_blend,
                            1.0,
                            None,
                            None,
                            false,
                            composite_scissor,
                        );
                    }
                    crate::gpu_timing::end(encoder, "composite: above layers");
                }
            }

            self.stack_tracker.commit(
                eval.below_signature,
                eval.above_signature,
                !partition.above_cached_units.is_empty(),
            );
            if let Some(sig) = final_scene_sig {
                self.last_final_scene_sig = Some(sig);
                self.stack_tracker.stats.final_scene_rebuilds += 1;
            } else {
                self.last_final_scene_sig = None;
            }
        } else {
            self.last_final_scene_sig = None;
            self.last_composite_scissor = Some(full_scissor);
            self.stack_tracker.stats.final_scene_rebuilds += 1;

            prepare_document_gpu_resources(
                device,
                queue,
                &self.pipelines,
                &mut self.arenas,
                Some(&mut self.bg_cache),
                encoder,
                tile_pool,
                &mut self.lut_cache,
                &mut self.doc_mask_cache,
                doc,
                scratch,
                &display.cel_visibility_overrides,
                &display.onion_skin_frames,
                None,
                transform_or_tool_active,
                &view,
            );
            tile_pool.begin_frame_in_flight();

            // Direct single-pass render while camera is moving or stack caching disabled
            clear_surface(
                &self.pipelines,
                &self.targets,
                encoder,
                SurfaceId::FinalScene,
                full_scissor,
            );
            // Continuous Scroll: neighbor ghosts are drawn once per frame immediately
            // before present (Step 5 / both fast paths) so EVERY present path shows them.
            let units = self
                .stack_tracker
                .get_or_build_units(doc, &display.cel_visibility_overrides);
            let mut ctx = PassCtx {
                device,
                queue,
                pipelines: &self.pipelines,
                arenas: &mut self.arenas,
                targets: &mut self.targets,
                bg_cache: Some(&mut self.bg_cache),
                tile_pool,
                lut_cache: &self.lut_cache,
                doc_mask_cache: &self.doc_mask_cache,
                styled_cache: &mut self.styled_cache,
                tone_maps: &mut self.tone_map_cache,
                quad_cache: &mut self.quad_cache,
                vector_texture_cache: &self.vector_texture_cache,
                doc,
                scratch,
                cel_overrides: &display.cel_visibility_overrides,
                view: &view,
                live_stroke_layer_id: None,
                allow_style_cache: !liquify_active && !transform_or_tool_active,
                liquify_engine,
                in_stack_overlays: Some(in_stack_state),
                remote_drafts: frame_drafts,
                suppress_layer_mask: false,
            };
            let active_id_ref = doc.active_layer_id.as_deref();
            let active_unit_idx = active_id_ref.and_then(|aid| {
                units
                    .iter()
                    .position(|u| u.contained_layer_ids.contains(aid))
            });
            let onion_fallback_idx =
                if !display.onion_skin_frames.is_empty() && active_unit_idx.is_none() {
                    Some(compute_onion_skin_insertion_index(
                        &units,
                        doc,
                        &display.onion_skin_frames,
                    ))
                } else {
                    None
                };
            let mut onion_drawn = display.onion_skin_frames.is_empty();
            for (i, unit) in units.iter().enumerate() {
                let is_active_unit = active_unit_idx == Some(i);
                let is_active_bg = is_active_unit && unit_is_background_layer(unit, doc);
                if !onion_drawn
                    && ((is_active_unit && !is_active_bg) || onion_fallback_idx == Some(i))
                {
                    render_onion_skins(
                        &mut ctx,
                        encoder,
                        &display.onion_skin_frames,
                        SurfaceId::FinalScene,
                        full_scissor,
                    );
                    onion_drawn = true;
                }
                render_compositing_unit(
                    &mut ctx,
                    encoder,
                    unit,
                    SurfaceId::FinalScene,
                    None,
                    false,
                    0,
                    0,
                    0,
                    false,
                    full_scissor,
                );
                if !onion_drawn && is_active_bg {
                    render_onion_skins(
                        &mut ctx,
                        encoder,
                        &display.onion_skin_frames,
                        SurfaceId::FinalScene,
                        full_scissor,
                    );
                    onion_drawn = true;
                }
            }
            if !onion_drawn {
                render_onion_skins(
                    &mut ctx,
                    encoder,
                    &display.onion_skin_frames,
                    SurfaceId::FinalScene,
                    full_scissor,
                );
            }
            // Fallback: if any active in-stack overlay targeted a hidden/folder layer and did not
            // match a visible raster node during the walk, still composite it in `Rgba16Float`
            // before `present_scene_to_view` so Value Check / CMYK / Pixel Grid / Dithering apply!
            if let Some(ref mut ov_state) = ctx.in_stack_overlays {
                let final_view = &get_surface(ctx.targets, SurfaceId::FinalScene).view;
                if !ov_state.transform_drawn {
                    if let Some(ref mut tf) = ov_state.overlays.transform_engine {
                        if tf.is_active() {
                            tf.encode_preview(
                                ctx.device,
                                ctx.queue,
                                encoder,
                                &view.camera,
                                vp_w,
                                vp_h,
                                view.dpr,
                                final_view,
                            );
                            ov_state.transform_drawn = true;
                        }
                    }
                }
                if !ov_state.tool_preview_drawn {
                    if let Some(tp) = ov_state.overlays.tool_preview {
                        if tp.is_active() {
                            tp.encode(
                                ctx.queue,
                                encoder,
                                doc.dimensions.width.max(1),
                                doc.dimensions.height.max(1),
                                &view.camera,
                                vp_w,
                                vp_h,
                                view.dpr,
                                final_view,
                            );
                            ov_state.tool_preview_drawn = true;
                        }
                    }
                }
            }
        }

        // Continuous Scroll: draw neighbor page ghosts immediately before present on the
        // shared Step-5 path (covers BOTH the stack-cache composite and the single-pass
        // render). Write-mode quads deterministically replace FinalScene pixels, so this
        // runs on every frame whenever slots exist and is a no-op otherwise.
        render_neighbor_ghosts(
            device,
            queue,
            encoder,
            &self.pipelines,
            &mut self.arenas,
            &self.targets,
            &view,
            doc,
            &mut self.ghost_cache,
        );

        // Step 5: Present FinalScene -> swapchain view with matte, artboard chrome,
        // checkerboard, canvas texture overlay, CMYK soft proof + gamut warning, value check, and pixel grid!
        let (ct_id, ct_view, ct_params) =
            self.canvas_tex_cache.resolve(device, queue, doc.canvas_texture.as_ref());
        crate::gpu_timing::begin(encoder);
        present_scene_to_view(
            device,
            queue,
            &self.pipelines,
            &mut self.arenas,
            &self.targets,
            Some(&mut self.bg_cache),
            encoder,
            output_view,
            &view,
            display.show_checkerboard,
            display.matte_color,
            &display.soft_proof,
            display.value_check_enabled,
            display.show_pixel_grid,
            display.show_canvas_shadow,
            false,
            false,
            false,
            ghosts_active,
            ct_id,
            ct_view,
            ct_params,
        );
        crate::gpu_timing::end(encoder, "present: FinalScene -> output");

        self.arenas.upload_staging_buffers(queue);
        tile_pool.unpin_all_pinned();

        // Prune deleted layer caches cleanly (fast-path returns early above!)
        let valid_ids: HashSet<&str> = doc.layers.iter().map(|l| l.meta.id.as_str()).collect();
        for evicted_lut_id in self.lut_cache.retain_layers_tracked(&valid_ids) {
            self.bg_cache.invalidate_lut_view_id(evicted_lut_id);
        }
        for evicted_id in self.doc_mask_cache.retain_layers_tracked(&doc.id, &valid_ids) {
            self.bg_cache.invalidate_doc_mask_view_id(evicted_id);
        }
        for evicted_id in self.styled_cache.retain_layers_tracked(&doc.id, &valid_ids) {
            self.bg_cache.invalidate_styled_view_id(evicted_id);
        }
    }

    // ========================================================================
    // Headless Document-Space GPU Flattening (Export, Timelapse, Navigator)
    // ========================================================================

    /// Renders the document (or a sub-region / scaled preview) natively on the DX12 GPU
    /// into straight `RGBA8` pixels with 4×4 Bayer dithering.
    ///
    /// Automatically splits massive canvases (>2048px) into overlapping chunks padded by
    /// the document's max layer-style margin so 600 DPI manga & Webtoon exports have zero seams.
    /// Never disturbs the live viewport's 3-slice stack caches!
    pub fn render_document_flattened(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        scratch: Option<&dyn ScratchBackend>,
        options: &FlattenOptions,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        // Exports always composite in Rgba16Float, even when the viewport runs 8-bit.
        let export_pipes = self.export_pipelines_arc(device);
        let doc_w = doc.dimensions.width.max(1);
        let doc_h = doc.dimensions.height.max(1);

        let (src_x, src_y, src_w, src_h) = if let Some(reg) = options.region {
            let x0 = reg.x.clamp(0, doc_w as i32);
            let y0 = reg.y.clamp(0, doc_h as i32);
            let x1 = reg.x.saturating_add(reg.width as i32).clamp(x0, doc_w as i32);
            let y1 = reg.y.saturating_add(reg.height as i32).clamp(y0, doc_h as i32);
            (
                x0 as f32,
                y0 as f32,
                (x1 - x0).max(1) as u32,
                (y1 - y0).max(1) as u32,
            )
        } else {
            (0.0, 0.0, doc_w, doc_h)
        };

        let (out_w, out_h) = if let Some(max_d) = options.max_dim {
            let max_d = max_d.max(1);
            if src_w <= max_d && src_h <= max_d {
                (src_w, src_h)
            } else if src_w >= src_h {
                let h = ((src_h as f64 * max_d as f64) / src_w as f64).round().max(1.0) as u32;
                (max_d, h)
            } else {
                let w = ((src_w as f64 * max_d as f64) / src_h as f64).round().max(1.0) as u32;
                (w, max_d)
            }
        } else {
            (src_w, src_h)
        };

        // Use min(scale_x, scale_y) centered on the source region so extreme aspect ratios
        // (e.g. tall webtoons) never suffer X/Y scale aspect drift or edge clipping!
        let scale = (out_w as f32 / src_w as f32).min(out_h as f32 / src_h as f32);
        let max_style_doc_margin = doc
            .layers
            .iter()
            .filter(|l| is_node_visible(l, &options.cel_visibility_overrides))
            .map(|l| parse_layer_styles(l.meta.styles.as_ref()).max_margin_doc_px())
            .fold(0.0f32, f32::max);
        let has_visible_impasto = doc.layers.iter().any(|l| {
            is_node_visible(l, &options.cel_visibility_overrides)
                && !l.grid.impasto_tiles.is_empty()
                && {
                    let cfg = l.meta.impasto_light.unwrap_or_default();
                    cfg.enabled && cfg.depth > 0.001 && cfg.relief_contrast > 0.001
                }
        });
        // Cover full 13 doc-px impasto directional raymarch + Sobel + bilinear margin across chunk boundaries
        let impasto_doc_margin = if has_visible_impasto { 16.0f32 } else { 0.0f32 };
        let max_doc_margin = max_style_doc_margin.max(impasto_doc_margin);
        let pad_px = (((max_doc_margin * scale).ceil().min(256.0) as u32) + 3) & !3;

        let max_chunk_core = (2048u32.saturating_sub(pad_px * 2) & !3).max(256);
        let mut out_rgba = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
        let transparent_bg = !options.fill_white_background && !options.show_checkerboard;

        let tree = build_layer_tree(&doc.layers);
        let units = flatten_layer_tree_to_units(
            &tree,
            &doc.layers,
            &options.cel_visibility_overrides,
            1.0,
        );

        let src_center_x = src_x + src_w as f32 * 0.5;
        let src_center_y = src_y + src_h as f32 * 0.5;
        let active_id_ref = doc.active_layer_id.as_deref();

        // Scope export GPU targets locally so ALL export VRAM is released immediately on return!
        let mut local_export_targets: Option<CompositorTargets> = None;
        let mut local_readback_surf: Option<SurfaceRgba8> = None;
        let mut local_readback_staging: Option<(wgpu::Buffer, u64)> = None;

        let mut cy = 0u32;
        while cy < out_h {
            let core_h = (out_h - cy).min(max_chunk_core);
            let mut cx = 0u32;
            while cx < out_w {
                let core_w = (out_w - cx).min(max_chunk_core);
                let pad_l = if cx > 0 { pad_px } else { 0 };
                let pad_t = if cy > 0 { pad_px } else { 0 };
                let pad_r = if cx + core_w < out_w { pad_px } else { 0 };
                let pad_b = if cy + core_h < out_h { pad_px } else { 0 };

                let chunk_w = core_w + pad_l + pad_r;
                let chunk_h = core_h + pad_t + pad_b;

                // Exact-sized lazy export targets (leaves live viewport targets untouched and allocates
                // only final_scene + any surfaces actually required by this document!)
                let export_targets = local_export_targets.get_or_insert_with(|| {
                    CompositorTargets::new_exact(device, queue, chunk_w, chunk_h)
                });
                export_targets.ensure_size(device, chunk_w, chunk_h);

                // 4 B/px Rgba8Unorm target: GPU does Rgba16Float -> straight RGBA8 + 4x4 Bayer dithering
                let readback_surf = local_readback_surf.get_or_insert_with(|| {
                    SurfaceRgba8::new(device, "ink-export-readback-rgba8", chunk_w, chunk_h)
                });
                readback_surf.ensure_size(device, "ink-export-readback-rgba8", chunk_w, chunk_h);

                // Centered aspect-preserving orthographic camera mapping source region onto (out_w, out_h)
                let cam = CameraState {
                    pan_x: (out_w as f32 * 0.5)
                        - (cx as f32 - pad_l as f32)
                        - (src_center_x - doc_w as f32 * 0.5) * scale,
                    pan_y: (out_h as f32 * 0.5)
                        - (cy as f32 - pad_t as f32)
                        - (src_center_y - doc_h as f32 * 0.5) * scale,
                    zoom: scale,
                    rotation: 0.0,
                    flip_x: false,
                    flip_y: false,
                };
                let is_1to1 = (scale - 1.0).abs() < 1e-4;
                let view = FrameRenderView::new(doc, cam, chunk_w, chunk_h, 1.0, is_1to1, is_1to1);
                let full_scissor = ScissorRect::full(chunk_w, chunk_h);

                tile_pool.begin_frame();
                tile_pool.unpin_all_pinned();
                let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-compositor-flatten-encoder"),
                });
                prepare_document_gpu_resources(
                    device,
                    queue,
                    &export_pipes,
                    &mut self.arenas,
                    None,
                    &mut encoder,
                    tile_pool,
                    &mut self.lut_cache,
                    &mut self.export_doc_mask_cache,
                    doc,
                    scratch,
                    &options.cel_visibility_overrides,
                    &options.onion_skin_frames,
                    None,
                    false,
                    &view,
                );
                tile_pool.begin_frame_in_flight();
                clear_surface(
                    &export_pipes,
                    export_targets,
                    &mut encoder,
                    SurfaceId::FinalScene,
                    full_scissor,
                );
                // Render visible Vector Layers into a LOCAL chunk-scoped cache (never the viewport cache!)
                let mut chunk_vector_cache = super::vector_gpu::VectorTextureCache::new();
                {
                    let mut began_chunk_vec = false;
                    for layer in &doc.layers {
                        if layer.meta.layer_type != LayerType::Vector {
                            continue;
                        }
                        if !is_node_visible(layer, &options.cel_visibility_overrides) {
                            continue;
                        }
                        let Some(vstate) = layer.meta.vector_strokes.as_ref() else {
                            continue;
                        };
                        if !crate::vector::has_drawable_vector_geometry(Some(vstate), None) {
                            continue;
                        }
                        chunk_vector_cache.ensure_texture(
                            device,
                            &doc.id,
                            &layer.meta.id,
                            chunk_w,
                            chunk_h,
                        );
                        let Some(target_view) =
                            chunk_vector_cache.get_view(&doc.id, &layer.meta.id)
                        else {
                            continue;
                        };
                        let pass = self
                            .vello_vector_pass
                            .get_or_insert_with(super::vector_gpu::VelloVectorPass::new);
                        if !began_chunk_vec {
                            pass.begin_encoder();
                            began_chunk_vec = true;
                        }
                        pass.render_layer(
                            device,
                            queue,
                            &mut encoder,
                            target_view,
                            vstate,
                            None,
                            &cam,
                            doc_w as f64,
                            doc_h as f64,
                            1.0,
                            chunk_w,
                            chunk_h,
                        );
                    }
                }
                {
                    let mut ctx = PassCtx {
                        device,
                        queue,
                        pipelines: &export_pipes,
                        arenas: &mut self.arenas,
                        targets: export_targets,
                        bg_cache: None,
                        tile_pool,
                        lut_cache: &self.lut_cache,
                        doc_mask_cache: &self.export_doc_mask_cache,
                        styled_cache: &mut self.styled_cache,
                        tone_maps: &mut self.tone_map_cache,
                        quad_cache: &mut self.quad_cache,
                        vector_texture_cache: &chunk_vector_cache,
                        doc,
                        scratch,
                        cel_overrides: &options.cel_visibility_overrides,
                        view: &view,
                        live_stroke_layer_id: None,
                        allow_style_cache: false,
                        liquify_engine: None,
                        in_stack_overlays: None,
                        remote_drafts: None,
                        suppress_layer_mask: false,
                    };
                    // Render onion skins ABOVE background/paper layers (right before the active cel),
                    // matching the live viewport stacking order identically!
                    let active_unit_idx = active_id_ref.and_then(|aid| {
                        units
                            .iter()
                            .position(|u| u.contained_layer_ids.contains(aid))
                    });
                    let onion_fallback_idx =
                        if !options.onion_skin_frames.is_empty() && active_unit_idx.is_none() {
                            Some(compute_onion_skin_insertion_index(
                                &units,
                                doc,
                                &options.onion_skin_frames,
                            ))
                        } else {
                            None
                        };
                    let mut onion_drawn = options.onion_skin_frames.is_empty();
                    for (i, unit) in units.iter().enumerate() {
                        let is_active_unit = active_unit_idx == Some(i);
                        let is_active_bg = is_active_unit && unit_is_background_layer(unit, doc);
                        if !onion_drawn
                            && ((is_active_unit && !is_active_bg)
                                || onion_fallback_idx == Some(i))
                        {
                            render_onion_skins(
                                &mut ctx,
                                &mut encoder,
                                &options.onion_skin_frames,
                                SurfaceId::FinalScene,
                                full_scissor,
                            );
                            onion_drawn = true;
                        }
                        render_compositing_unit(
                            &mut ctx,
                            &mut encoder,
                            unit,
                            SurfaceId::FinalScene,
                            None,
                            false,
                            0,
                            0,
                            0,
                            false,
                            full_scissor,
                        );
                        if !onion_drawn && is_active_bg {
                            render_onion_skins(
                                &mut ctx,
                                &mut encoder,
                                &options.onion_skin_frames,
                                SurfaceId::FinalScene,
                                full_scissor,
                            );
                            onion_drawn = true;
                        }
                    }
                    if !onion_drawn {
                        render_onion_skins(
                            &mut ctx,
                            &mut encoder,
                            &options.onion_skin_frames,
                            SurfaceId::FinalScene,
                            full_scissor,
                        );
                    }
                }

                let proof_cfg = if options.apply_soft_proof {
                    options.soft_proof.clone()
                } else {
                    SoftProofConfig::default()
                };
                let (ct_id, ct_view, ct_params) =
                    self.canvas_tex_cache.resolve(device, queue, doc.canvas_texture.as_ref());
                present_scene_to_view(
                    device,
                    queue,
                    &export_pipes,
                    &mut self.arenas,
                    export_targets,
                    None,
                    &mut encoder,
                    &readback_surf.view,
                    &view,
                    options.show_checkerboard && !options.fill_white_background,
                    [1.0, 1.0, 1.0, 1.0],
                    &proof_cfg,
                    options.apply_value_check,
                    false,
                    false,
                    true,
                    transparent_bg,
                    true,
                    false,
                    ct_id,
                    ct_view,
                    ct_params,
                );

                // Copy ONLY the core region in the same command encoder (1 submit per chunk, 4 B/px!).
                let raw_bpr = core_w * 4;
                let aligned_bpr = raw_bpr.div_ceil(256) * 256;
                let staging_size = (aligned_bpr as u64) * (core_h as u64);
                let staging = ensure_readback_staging(
                    device,
                    &mut local_readback_staging,
                    staging_size,
                );
                encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        texture: &readback_surf.texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: pad_l,
                            y: pad_t,
                            z: 0,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer: staging,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(aligned_bpr),
                            rows_per_image: Some(core_h),
                        },
                    },
                    wgpu::Extent3d {
                        width: core_w,
                        height: core_h,
                        depth_or_array_layers: 1,
                    },
                );
                self.arenas.finish_and_submit(queue, encoder);
                tile_pool.unpin_all_pinned();

                map_and_copy_rgba8_rows(
                    device,
                    staging,
                    staging_size,
                    aligned_bpr,
                    raw_bpr,
                    core_w,
                    core_h,
                    &mut out_rgba,
                    out_w,
                    cx,
                    cy,
                )?;

                cx += core_w;
            }
            cy += core_h;
        }

        // Release any temporary export caches immediately so export VRAM never leaks
        self.export_doc_mask_cache.clear();
        for evicted_id in self.tone_map_cache.drain_evicted_ids() {
            self.bg_cache.invalidate_tone_map_id(evicted_id);
        }
        drop(local_export_targets);
        drop(local_readback_surf);
        drop(local_readback_staging);

        Ok((out_w, out_h, out_rgba))
    }

    /// Renders a single layer's GPU-accurate thumbnail (respecting expression color,
    /// screentone, layer color tint, and layer mask) into straight `RGBA8`.
    #[allow(clippy::too_many_arguments)]
    pub fn render_layer_thumbnail_gpu(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        layer_id: &str,
        scratch: Option<&dyn ScratchBackend>,
        max_dim: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        // Thumbnails/exports always composite in Rgba16Float, even when the viewport runs 8-bit.
        let export_pipes = self.export_pipelines_arc(device);
        let layer = doc
            .layers
            .iter()
            .find(|l| l.meta.id == layer_id)
            .ok_or_else(|| format!("Layer '{layer_id}' not found"))?;

        let doc_w = doc.dimensions.width.max(1);
        let doc_h = doc.dimensions.height.max(1);
        let max_d = max_dim.max(8);
        let (out_w, out_h) = if doc_w >= doc_h {
            let h = ((doc_h as f64 * max_d as f64) / doc_w as f64).round().max(1.0) as u32;
            (max_d, h)
        } else {
            let w = ((doc_w as f64 * max_d as f64) / doc_h as f64).round().max(1.0) as u32;
            (w, max_d)
        };
        let scale = (out_w as f32 / doc_w as f32).min(out_h as f32 / doc_h as f32);
        let cam = CameraState {
            pan_x: out_w as f32 * 0.5,
            pan_y: out_h as f32 * 0.5,
            zoom: scale,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let view = FrameRenderView::new(doc, cam, out_w, out_h, 1.0, false, false);
        let full_scissor = ScissorRect::full(out_w, out_h);

        // Minimal local exact-sized targets (only final_scene + 1 Rgba8 readback) dropped immediately on return!
        let mut export_targets = CompositorTargets::new_exact(device, queue, out_w, out_h);
        let readback_surf = SurfaceRgba8::new(device, "ink-thumb-readback-rgba8", out_w, out_h);
        let mut thumb_staging: Option<(wgpu::Buffer, u64)> = None;

        tile_pool.begin_frame();
        tile_pool.unpin_all_pinned();
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-compositor-thumb-encoder"),
        });
        prepare_layer_gpu_resources(
            device,
            queue,
            &export_pipes,
            &mut self.arenas,
            None,
            &mut encoder,
            tile_pool,
            &mut self.export_doc_mask_cache,
            doc,
            layer,
            scratch,
            false,
            &view,
        );
        tile_pool.begin_frame_in_flight();
        clear_surface(
            &export_pipes,
            &export_targets,
            &mut encoder,
            SurfaceId::FinalScene,
            full_scissor,
        );
        // Render vector layer into a LOCAL thumbnail-scoped cache (never the viewport cache!)
        let mut thumb_vector_cache = super::vector_gpu::VectorTextureCache::new();
        if layer.meta.layer_type == LayerType::Vector {
            if let Some(vstate) = layer.meta.vector_strokes.as_ref() {
                if crate::vector::has_drawable_vector_geometry(Some(vstate), None) {
                    thumb_vector_cache.ensure_texture(
                        device,
                        &doc.id,
                        &layer.meta.id,
                        out_w,
                        out_h,
                    );
                    if let Some(target_view) =
                        thumb_vector_cache.get_view(&doc.id, &layer.meta.id)
                    {
                        let pass = self
                            .vello_vector_pass
                            .get_or_insert_with(super::vector_gpu::VelloVectorPass::new);
                        pass.begin_encoder();
                        pass.render_layer(
                            device,
                            queue,
                            &mut encoder,
                            target_view,
                            vstate,
                            None,
                            &cam,
                            doc_w as f64,
                            doc_h as f64,
                            1.0,
                            out_w,
                            out_h,
                        );
                    }
                }
            }
        }
        {
            let empty_overrides = HashMap::new();
            let mut ctx = PassCtx {
                device,
                queue,
                pipelines: &export_pipes,
                arenas: &mut self.arenas,
                targets: &mut export_targets,
                bg_cache: None,
                tile_pool,
                lut_cache: &self.lut_cache,
                doc_mask_cache: &self.export_doc_mask_cache,
                styled_cache: &mut self.styled_cache,
                tone_maps: &mut self.tone_map_cache,
                quad_cache: &mut self.quad_cache,
                vector_texture_cache: &thumb_vector_cache,
                doc,
                scratch,
                cel_overrides: &empty_overrides,
                view: &view,
                live_stroke_layer_id: None,
                allow_style_cache: false,
                liquify_engine: None,
                in_stack_overlays: None,
                remote_drafts: None,
                suppress_layer_mask: false,
            };
            if layer.meta.layer_type == LayerType::PdfLinked {
                render_layer_quad(
                    &mut ctx,
                    &mut encoder,
                    layer,
                    SurfaceId::FinalScene,
                    BlendMode::Normal,
                    1.0,
                    None,
                    false,
                    full_scissor,
                );
            } else if layer.meta.layer_type == LayerType::Vector
                && ctx
                    .vector_texture_cache
                    .get_view(&ctx.doc.id, &layer.meta.id)
                    .is_some()
            {
                render_vector_layer_texture(
                    &mut ctx,
                    &mut encoder,
                    layer,
                    SurfaceId::FinalScene,
                    BlendMode::Normal,
                    1.0,
                    None,
                    false,
                    full_scissor,
                );
            } else {
                render_raster_layer_tiles(
                    &mut ctx,
                    &mut encoder,
                    layer,
                    SurfaceId::FinalScene,
                    BlendMode::Normal,
                    1.0,
                    None,
                    None,
                    false,
                    full_scissor,
                );
            }
        }
        let (ct_id, ct_view, ct_params) = self.canvas_tex_cache.resolve(device, queue, None);
        present_scene_to_view(
            device,
            queue,
            &export_pipes,
            &mut self.arenas,
            &export_targets,
            None,
            &mut encoder,
            &readback_surf.view,
            &view,
            false,
            [0.0, 0.0, 0.0, 0.0],
            &SoftProofConfig::default(),
            false,
            false,
            false,
            true,
            true,
            true,
            false,
            ct_id,
            ct_view,
            ct_params,
        );

        let raw_bpr = out_w * 4;
        let aligned_bpr = raw_bpr.div_ceil(256) * 256;
        let staging_size = (aligned_bpr as u64) * (out_h as u64);
        let staging = ensure_readback_staging(
            device,
            &mut thumb_staging,
            staging_size,
        );
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &readback_surf.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(aligned_bpr),
                    rows_per_image: Some(out_h),
                },
            },
            wgpu::Extent3d {
                width: out_w,
                height: out_h,
                depth_or_array_layers: 1,
            },
        );
        self.arenas.finish_and_submit(queue, encoder);
        tile_pool.unpin_all_pinned();

        let mut out_rgba = vec![0u8; (out_w * out_h * 4) as usize];
        map_and_copy_rgba8_rows(
            device,
            staging,
            staging_size,
            aligned_bpr,
            raw_bpr,
            out_w,
            out_h,
            &mut out_rgba,
            out_w,
            0,
            0,
        )?;
        self.export_doc_mask_cache.clear();
        for evicted_id in self.tone_map_cache.drain_evicted_ids() {
            self.bg_cache.invalidate_tone_map_id(evicted_id);
        }
        Ok((out_w, out_h, out_rgba))
    }
}

// ============================================================================
// Resource Preparation (Cache-Aware Frustum-Culled Tile Upload, LOD Mipmaps,
// GPU Viewport-Resolution Mask Projection, LUTs)
// ============================================================================

fn mark_tree_node_layers(node: &LayerTreeNode, out: &mut [bool]) {
    if let Some(slot) = out.get_mut(node.layer_index) {
        *slot = true;
    }
    for child in &node.children {
        mark_tree_node_layers(child, out);
    }
}

fn mark_unit_layers(unit: &CompositingUnit, out: &mut [bool]) {
    mark_tree_node_layers(&unit.group.base_node, out);
    for cn in &unit.group.clipped_nodes {
        mark_tree_node_layers(cn, out);
    }
}

fn compute_final_scene_sig(
    eval: &super::stack_cache::StackCacheEvaluation,
    doc: &Document,
    display: &CompositorDisplayConfig,
) -> u64 {
    let mut h = Fnv1a64::new();
    0xF1A1_5CEEu32.hash(&mut h);
    eval.below_signature.hash(&mut h);
    eval.above_signature.hash(&mut h);
    h.write_bool(!eval.partition.above_cached_units.is_empty());
    doc.active_layer_id.hash(&mut h);
    h.write_bool(eval.partition.active_unit.is_some());
    if let Some(au) = &eval.partition.active_unit {
        hash_compositing_unit(&mut h, au, &doc.layers, &display.cel_visibility_overrides);
    }
    eval.partition.above_dynamic_units.len().hash(&mut h);
    for du in &eval.partition.above_dynamic_units {
        hash_compositing_unit(&mut h, du, &doc.layers, &display.cel_visibility_overrides);
    }
    hash_doc_layer_quads(&mut h, doc);
    h.finish()
}

/// Hashes the Continuous-Scroll ghost state (slot geometry + backdrop + opacity + texture
/// versions) so adding, removing, moving, or re-texturing a neighbor page forces a
/// single-pass recomposite. Empty slots hash to a stable constant => zero overhead in
/// single-page mode (the sig is compared, never used for anything else).
fn compute_neighbor_ghosts_sig(doc: &Document) -> u64 {
    compute_ghosts_sig(&doc.neighbor_slots, |pid| doc.neighbor_slot_texture(pid))
}

fn compute_ghosts_sig<'a>(
    slots: &[NeighborPageSlot],
    texture_of: impl Fn(&str) -> Option<&'a NeighborSlotTexture>,
) -> u64 {
    let mut h = Fnv1a64::new();
    0x66A0_7D3Bu32.hash(&mut h);
    slots.len().hash(&mut h);
    for slot in slots {
        slot.page_id.hash(&mut h);
        for v in slot.world_rect {
            h.write_f32(v);
        }
        for v in slot.backdrop_rgba {
            h.write_f32(v);
        }
        h.write_f32(slot.opacity);
        match texture_of(&slot.page_id) {
            Some(t) => {
                h.write_bool(true);
                t.version.hash(&mut h);
                t.width.hash(&mut h);
                t.height.hash(&mut h);
            }
            None => h.write_bool(false),
        }
    }
    h.finish()
}

/// Signature of an empty slot list. `last_ghosts_sig` initializes to this so the FIRST
/// frame of a slot-less document does not spuriously report "ghosts changed" (which would
/// force the single-pass path and break stack-cache rebuild/hit accounting).
fn empty_ghosts_sig() -> u64 {
    compute_ghosts_sig(&[], |_| None)
}

/// Uploads visible sparse `R8Unorm` mask tiles into `tile_pool.mask_atlas` and projects them
/// directly on GPU into a razor-sharp viewport-resolution `R8Unorm` texture inside `doc_mask_cache`
/// ONLY when `DocMaskSig` (keyed on `grid.mask_version`, NEVER `layer_version`!) changes.
#[allow(clippy::too_many_arguments)]
fn ensure_gpu_viewport_mask_projected(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    mut bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    tile_pool: &mut GpuTilePool,
    doc_mask_cache: &mut DocMaskCache,
    doc: &Document,
    layer: &LayerNode,
    scratch: Option<&dyn ScratchBackend>,
    view: &FrameRenderView,
) {
    let mask_nearest = layer_uses_nearest(layer, view);
    let sig = DocMaskSig::for_layer(
        layer,
        doc.dimensions.width,
        doc.dimensions.height,
        view.viewport_w,
        view.viewport_h,
        view.camera_sig,
        mask_nearest,
    );
    if !doc_mask_cache.needs_update(&doc.id, &layer.meta.id, sig) {
        return;
    }

    let doc_key = tile_pool.intern_doc(&doc.id);
    let layer_key = tile_pool.intern_layer(&layer.meta.id);
    let mut insts: Vec<SparseTileInst> = Vec::new();
    let mask_default_f = layer.grid.mask_default_value as f32 / 255.0;

    if !layer.grid.mask_tiles.is_empty() && !view.frustum.is_empty() {
        let min_tx = view.frustum.min_x.div_euclid(TILE_SIZE as i32);
        let max_tx = (view.frustum.max_x - 1).div_euclid(TILE_SIZE as i32);
        let min_ty = view.frustum.min_y.div_euclid(TILE_SIZE as i32);
        let max_ty = (view.frustum.max_y - 1).div_euclid(TILE_SIZE as i32);
        let max_doc_tx = (doc.dimensions.width.max(1) as i32 - 1).div_euclid(TILE_SIZE as i32);
        let max_doc_ty = (doc.dimensions.height.max(1) as i32 - 1).div_euclid(TILE_SIZE as i32);

        let mut uploaded_slots: HashMap<TileCoord, i32> =
            HashMap::with_capacity(layer.grid.mask_tiles.len().min(96));
        for (&coord, mask_tile) in &layer.grid.mask_tiles {
            if coord.tx < min_tx - 1
                || coord.tx > max_tx + 1
                || coord.ty < min_ty - 1
                || coord.ty > max_ty + 1
                || !view.is_tile_visible(coord.tx, coord.ty, TILE_SIZE as i32, 1)
            {
                continue;
            }
            let mkey = GpuTileKey {
                doc_id: doc_key,
                layer_id: layer_key,
                lod: 0,
                coord,
            };
            if let Ok(mslot) =
                tile_pool.ensure_mask_uploaded(device, queue, mkey, mask_tile, scratch)
            {
                tile_pool.pin_mask_slot(mslot);
                uploaded_slots.insert(coord, mslot as i32);
            }
        }

        let lookup_mask_neighbor = |tx: i32, ty: i32| -> i32 {
            if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
                return -2;
            }
            let nc = TileCoord::new(tx, ty);
            if let Some(&s) = uploaded_slots.get(&nc) {
                return s;
            }
            if layer.grid.mask_tiles.contains_key(&nc) {
                -2
            } else {
                -1
            }
        };

        insts.reserve(uploaded_slots.len());
        for (&coord, &mslot) in &uploaded_slots {
            if coord.tx < min_tx
                || coord.tx > max_tx
                || coord.ty < min_ty
                || coord.ty > max_ty
                || !view.is_tile_visible(coord.tx, coord.ty, TILE_SIZE as i32, 0)
            {
                continue;
            }
            insts.push(SparseTileInst {
                tile_origin_doc: [
                    (coord.tx * TILE_SIZE as i32) as f32,
                    (coord.ty * TILE_SIZE as i32) as f32,
                ],
                slot_f: mslot as f32,
                aux_f: mask_default_f,
                neighbors_cardinal: [
                    lookup_mask_neighbor(coord.tx - 1, coord.ty),
                    lookup_mask_neighbor(coord.tx + 1, coord.ty),
                    lookup_mask_neighbor(coord.tx, coord.ty - 1),
                    lookup_mask_neighbor(coord.tx, coord.ty + 1),
                ],
                neighbors_diag: [
                    lookup_mask_neighbor(coord.tx - 1, coord.ty - 1),
                    lookup_mask_neighbor(coord.tx + 1, coord.ty - 1),
                    lookup_mask_neighbor(coord.tx - 1, coord.ty + 1),
                    lookup_mask_neighbor(coord.tx + 1, coord.ty + 1),
                ],
            });
        }
    }

    let (target_view, evicted_mask_view_ids) =
        doc_mask_cache.prepare_render_target_tracked(device, &doc.id, &layer.meta.id, sig);
    if let Some(cache) = bg_cache.as_deref_mut() {
        for evicted_id in evicted_mask_view_ids {
            cache.invalidate_doc_mask_view_id(evicted_id);
        }
    }
    let clear_val = layer.grid.mask_default_value as f64 / 255.0;

    if insts.is_empty() {
        // Uniform reveal-all or hide-all mask: pure hardware clear, zero draw calls!
        let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-comp-mask-clear-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target_view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color {
                        r: clear_val,
                        g: 0.0,
                        b: 0.0,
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
        return;
    }

    let uniforms = LiveDabUniforms {
        viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
        doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
        pan_css: [view.camera.pan_x, view.camera.pan_y],
        zoom: view.camera.zoom,
        rotation_rad: view.rot_rad,
        flip: view.flip,
        dpr: view.dpr,
        _pad: if mask_nearest { 1.0 } else { 0.0 },
    };
    arenas.ensure_capacity(
        device,
        queue,
        encoder,
        std::mem::size_of::<LiveDabUniforms>(),
        std::mem::size_of_val(insts.as_slice()),
        0,
        0,
    );
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);
    let (i_start, i_end) = arenas.push_sparse_stroke_tiles(device, queue, encoder, &insts);

    let atlas_id = tile_pool.atlas_id();
    let mask_atlas_view = tile_pool.mask_atlas_view();
    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-sparse-mask-bg"),
            layout: &pipelines.sparse_mask_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<LiveDabUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(mask_atlas_view),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache.as_deref_mut() {
        let needs_new = cache
            .sparse_mask_bg
            .as_ref()
            .map(|(id, _)| *id != atlas_id)
            .unwrap_or(true);
        if needs_new {
            cache.sparse_mask_bg = Some((atlas_id, make_bg()));
        }
        &cache.sparse_mask_bg.as_ref().expect("sparse_mask_bg cached").1
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-mask-project-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: target_view,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations {
                load: wgpu::LoadOp::Clear(wgpu::Color {
                    r: clear_val,
                    g: 0.0,
                    b: 0.0,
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
    pass.set_pipeline(pipelines.get_sparse_mask_project(device));
    pass.set_bind_group(0, bg, &[u_off]);
    pass.set_vertex_buffer(0, arenas.tile_inst_buf.slice(i_start..i_end));
    pass.draw(0..6, 0..insts.len() as u32);
}

#[allow(clippy::too_many_arguments)]
fn prepare_document_gpu_resources(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    mut bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    tile_pool: &mut GpuTilePool,
    lut_cache: &mut AdjustmentLutCache,
    doc_mask_cache: &mut DocMaskCache,
    doc: &Document,
    scratch: Option<&dyn ScratchBackend>,
    cel_overrides: &HashMap<String, bool>,
    onion_frames: &[OnionSkinFrame],
    needed_layers: Option<&[bool]>,
    force_project_masks: bool,
    view: &FrameRenderView,
) {
    let onion_ids: HashSet<&str> = onion_frames.iter().map(|f| f.layer_id.as_str()).collect();
    for (idx, layer) in doc.layers.iter().enumerate() {
        if let Some(mask) = needed_layers {
            if !mask.get(idx).copied().unwrap_or(false) {
                continue;
            }
        }
        let visible = is_node_visible(layer, cel_overrides)
            || (onion_ids.contains(layer.meta.id.as_str())
                && layer.meta.layer_type.has_tiles()
                && doc.is_layer_effectively_visible(&layer.meta.id));
        if !visible {
            continue;
        }

        if layer.meta.layer_type == LayerType::Adjustment {
            if let Some(adj_val) = &layer.meta.adjustment_data {
                if let Some(parsed) = parse_adjustment_data(adj_val) {
                    let mut h = Fnv1a64::new();
                    h.write_json_opt(Some(adj_val));
                    lut_cache.get_or_update(device, queue, &layer.meta.id, h.finish(), &parsed);
                }
            }
            if layer_has_active_mask(layer) {
                ensure_gpu_viewport_mask_projected(
                    device,
                    queue,
                    pipelines,
                    arenas,
                    bg_cache.as_deref_mut(),
                    encoder,
                    tile_pool,
                    doc_mask_cache,
                    doc,
                    layer,
                    scratch,
                    view,
                );
            }
            continue;
        }

        if layer.meta.layer_type.is_folder_like() {
            if layer_has_active_mask(layer) {
                ensure_gpu_viewport_mask_projected(
                    device,
                    queue,
                    pipelines,
                    arenas,
                    bg_cache.as_deref_mut(),
                    encoder,
                    tile_pool,
                    doc_mask_cache,
                    doc,
                    layer,
                    scratch,
                    view,
                );
            }
            continue;
        }

        prepare_layer_gpu_resources(
            device,
            queue,
            pipelines,
            arenas,
            bg_cache.as_deref_mut(),
            encoder,
            tile_pool,
            doc_mask_cache,
            doc,
            layer,
            scratch,
            force_project_masks,
            view,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn prepare_layer_gpu_resources(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    tile_pool: &mut GpuTilePool,
    doc_mask_cache: &mut DocMaskCache,
    doc: &Document,
    layer: &LayerNode,
    scratch: Option<&dyn ScratchBackend>,
    force_project_masks: bool,
    view: &FrameRenderView,
) {
    let has_mask = layer_has_active_mask(layer);
    // Active layer during live stroke, masked layers at LOD > 0, OR any visible masked layer
    // during Transform / Tool Preview needs the viewport-resolution GPU mask projected.
    let is_active = doc.active_layer_id.as_deref() == Some(layer.meta.id.as_str());
    if has_mask && (view.lod > 0 || is_active || force_project_masks) {
        ensure_gpu_viewport_mask_projected(
            device,
            queue,
            pipelines,
            arenas,
            bg_cache,
            encoder,
            tile_pool,
            doc_mask_cache,
            doc,
            layer,
            scratch,
            view,
        );
    }

    if layer.grid.tiles.is_empty() || view.frustum.is_empty() {
        return;
    }

    let doc_key = tile_pool.intern_doc(&doc.id);
    let layer_key = tile_pool.intern_layer(&layer.meta.id);

    let scale = 1i32 << view.lod;
    let span = TILE_SIZE as i32 * scale;
    let min_tx = view.frustum.min_x.div_euclid(span);
    let max_tx = (view.frustum.max_x - 1).div_euclid(span);
    let min_ty = view.frustum.min_y.div_euclid(span);
    let max_ty = (view.frustum.max_y - 1).div_euclid(span);

    if view.lod == 0 {
        let frustum_tiles = (max_tx - min_tx + 1).max(0) as u64
            * (max_ty - min_ty + 1).max(0) as u64;
        let use_grid_probe = frustum_tiles <= layer.grid.tiles.len() as u64;

        let mut missing_coords: Vec<TileCoord> = Vec::new();
        let mut missing_non_solid = 0u32;

        if use_grid_probe {
            for ty in min_ty..=max_ty {
                for tx in min_tx..=max_tx {
                    if !view.is_tile_visible(tx, ty, span, 0) {
                        continue;
                    }
                    let coord = TileCoord::new(tx, ty);
                    let Some(tile) = layer.grid.tiles.get(&coord) else {
                        continue;
                    };
                    if let Some(solid_16f) = tile.solid_rgba16f() {
                        if let Some(slot) = tile_pool.get_solid_color_slot(solid_16f) {
                            tile_pool.pin_slot(slot);
                        } else {
                            missing_coords.push(coord);
                        }
                    } else {
                        let key = GpuTileKey {
                            doc_id: doc_key,
                            layer_id: layer_key,
                            lod: 0,
                            coord,
                        };
                        if let Some(slot) = tile_pool.get_slot_if_version(&key, tile.version) {
                            tile_pool.pin_slot(slot);
                        } else {
                            missing_coords.push(coord);
                            missing_non_solid = missing_non_solid.saturating_add(1);
                        }
                    }
                }
            }
        } else {
            for (&coord, tile) in &layer.grid.tiles {
                if coord.tx < min_tx
                    || coord.tx > max_tx
                    || coord.ty < min_ty
                    || coord.ty > max_ty
                    || !view.is_tile_visible(coord.tx, coord.ty, span, 0)
                {
                    continue;
                }
                if let Some(solid_16f) = tile.solid_rgba16f() {
                    if let Some(slot) = tile_pool.get_solid_color_slot(solid_16f) {
                        tile_pool.pin_slot(slot);
                    } else {
                        missing_coords.push(coord);
                    }
                } else {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: 0,
                        coord,
                    };
                    if let Some(slot) = tile_pool.get_slot_if_version(&key, tile.version) {
                        tile_pool.pin_slot(slot);
                    } else {
                        missing_coords.push(coord);
                        missing_non_solid = missing_non_solid.saturating_add(1);
                    }
                }
            }
        }

        if missing_non_solid > 0 {
            let needed = tile_pool
                .stats()
                .slots_used
                .saturating_add(missing_non_solid);
            tile_pool.reserve_color_capacity(device, queue, needed);
        }

        if missing_non_solid >= 4 {
            // Batch-upload missing non-solid tiles through the reusable double-buffered staging
            // ring instead of issuing dozens of transient `queue.write_texture` allocations!
            let mut staged_slots: Vec<(u32, std::borrow::Cow<'_, [u8]>)> =
                Vec::with_capacity(missing_non_solid as usize);
            for coord in missing_coords {
                let Some(tile) = layer.grid.tiles.get(&coord) else {
                    continue;
                };
                if let Some(solid_16f) = tile.solid_rgba16f() {
                    let slot = tile_pool.ensure_solid_color_slot_growable(device, queue, solid_16f);
                    tile_pool.pin_slot(slot);
                    continue;
                }
                // Raw RGBA8 tiles upload straight from their CPU buffer (no 256 KB copy each).
                if let Some(rgba8) = crate::memory::gpu_pool::tile_rgba8_cow(tile, scratch) {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: 0,
                        coord,
                    };
                    let slot = tile_pool.acquire_slot_growable(device, queue, key, tile.version);
                    tile_pool.pin_slot(slot);
                    staged_slots.push((slot, rgba8));
                }
            }
            if !staged_slots.is_empty() {
                let refs: Vec<(u32, &[u8])> = staged_slots
                    .iter()
                    .map(|(slot, bytes)| (*slot, bytes.as_ref()))
                    .collect();
                tile_pool.upload_rgba8_batch(device, queue, &refs);
            }
        } else {
            for coord in missing_coords {
                let Some(tile) = layer.grid.tiles.get(&coord) else {
                    continue;
                };
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                if let Ok(slot) =
                    tile_pool.ensure_tile_uploaded_growable(device, queue, key, tile, scratch)
                {
                    tile_pool.pin_slot(slot);
                }
            }
        }
        // Upload visible ±1 sparse mask tiles so cross-tile bilinear mask sampling is 100% seamless!
        if has_mask && !layer.grid.mask_tiles.is_empty() {
            for (&coord, mask_tile) in &layer.grid.mask_tiles {
                if coord.tx < min_tx - 1
                    || coord.tx > max_tx + 1
                    || coord.ty < min_ty - 1
                    || coord.ty > max_ty + 1
                    || !view.is_tile_visible(coord.tx, coord.ty, span, 1)
                {
                    continue;
                }
                let mkey = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                if let Ok(mslot) =
                    tile_pool.ensure_mask_uploaded(device, queue, mkey, mask_tile, scratch)
                {
                    tile_pool.pin_mask_slot(mslot);
                }
            }
        }
    } else {
        // Reuse cached single-pass O(N_tiles) LOD summary instead of rescanning tiles & probing 64x!
        let mono_thresh = layer_mono_mipmap_threshold(layer, view.color_mode);
        let summary = arenas.get_or_build_lod_summary(
            doc_key,
            layer_key,
            layer,
            view.lod,
            doc.dimensions.width,
            doc.dimensions.height,
            mono_thresh,
        );
        let mut visible_non_solid: Vec<TileCoord> = Vec::new();
        let mut visible_solids: Vec<[u16; 4]> = Vec::new();
        for (&pcoord, &solid_opt) in &summary.parents {
            if pcoord.tx < min_tx
                || pcoord.tx > max_tx
                || pcoord.ty < min_ty
                || pcoord.ty > max_ty
                || !view.is_tile_visible(pcoord.tx, pcoord.ty, span, 0)
            {
                continue;
            }
            if let Some(solid_16f) = solid_opt {
                visible_solids.push(solid_16f);
            } else {
                visible_non_solid.push(pcoord);
            }
        }
        for solid_16f in visible_solids {
            let slot = tile_pool.ensure_solid_color_slot_growable(device, queue, solid_16f);
            tile_pool.pin_slot(slot);
        }
        // Pre-generate all missing LOD tiles for this layer in ONE batched compute submit
        if (1..=crate::tiles::MAX_TILE_LOD).contains(&view.lod) && !visible_non_solid.is_empty() {
            let mut batch_lods: [Vec<TileCoord>; crate::tiles::LOD_LEVELS] =
                crate::tiles::per_lod();
            batch_lods[(view.lod - 1) as usize] = visible_non_solid.clone();
            regenerate_grid_lods_batched_with_mono(
                device,
                queue,
                tile_pool,
                &doc.id,
                &layer.meta.id,
                &layer.grid,
                doc.dimensions.width,
                doc.dimensions.height,
                &batch_lods,
                false,
                mono_thresh,
                scratch,
            );
        }
        for pcoord in visible_non_solid {
            let key = GpuTileKey {
                doc_id: doc_key,
                layer_id: layer_key,
                lod: view.lod,
                coord: pcoord,
            };
            if let Some(slot) = tile_pool.get_slot(&key).or_else(|| {
                ensure_lod_tile_recursive(
                    device,
                    queue,
                    tile_pool,
                    &doc.id,
                    layer,
                    doc.dimensions.width,
                    doc.dimensions.height,
                    view.lod,
                    pcoord,
                    mono_thresh,
                    scratch,
                )
            }) {
                tile_pool.pin_slot(slot);
            }
        }
    }

    // Lazily upload visible LOD 0 R16Float impasto heightfield tiles only for layers that have impasto!
    if !layer.grid.impasto_tiles.is_empty() {
        let imp_min_tx = view.frustum.min_x.div_euclid(TILE_SIZE as i32) - 1;
        let imp_max_tx = (view.frustum.max_x - 1).div_euclid(TILE_SIZE as i32) + 1;
        let imp_min_ty = view.frustum.min_y.div_euclid(TILE_SIZE as i32) - 1;
        let imp_max_ty = (view.frustum.max_y - 1).div_euclid(TILE_SIZE as i32) + 1;
        for (&coord, imp_tile) in &layer.grid.impasto_tiles {
            if coord.tx < imp_min_tx
                || coord.tx > imp_max_tx
                || coord.ty < imp_min_ty
                || coord.ty > imp_max_ty
                || !view.is_tile_visible(coord.tx, coord.ty, TILE_SIZE as i32, 1)
            {
                continue;
            }
            let key = GpuTileKey {
                doc_id: doc_key,
                layer_id: layer_key,
                lod: 0,
                coord,
            };
            if let Ok(islot) = tile_pool.ensure_impasto_uploaded(device, queue, key, imp_tile, scratch) {
                tile_pool.pin_impasto_slot(islot);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn ensure_lod_tile_recursive(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tile_pool: &mut GpuTilePool,
    doc_id: &str,
    layer: &LayerNode,
    doc_w: u32,
    doc_h: u32,
    lod: u8,
    coord: TileCoord,
    mono_thresh: Option<u8>,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<u32> {
    ensure_grid_lod_tile_recursive_with_mono(
        device,
        queue,
        tile_pool,
        doc_id,
        &layer.meta.id,
        &layer.grid,
        doc_w,
        doc_h,
        lod,
        coord,
        mono_thresh,
        scratch,
    )
}

// ============================================================================
// Recursive Pass Rendering Context & Functions
// ============================================================================

struct PassCtx<'a> {
    device: &'a wgpu::Device,
    queue: &'a wgpu::Queue,
    pipelines: &'a CompositorPipelines,
    arenas: &'a mut FrameArenas,
    targets: &'a mut CompositorTargets,
    bg_cache: Option<&'a mut ViewportBindGroupCache>,
    tile_pool: &'a mut GpuTilePool,
    lut_cache: &'a AdjustmentLutCache,
    doc_mask_cache: &'a DocMaskCache,
    styled_cache: &'a mut StyledLayerCache,
    tone_maps: &'a mut ToneMapGpuCache,
    quad_cache: &'a mut LayerQuadGpuCache,
    /// Phase 2: Vector layer texture cache (viewport-sized, per-layer).
    vector_texture_cache: &'a super::vector_gpu::VectorTextureCache,
    doc: &'a Document,
    scratch: Option<&'a dyn ScratchBackend>,
    cel_overrides: &'a HashMap<String, bool>,
    view: &'a FrameRenderView,
    live_stroke_layer_id: Option<&'a str>,
    allow_style_cache: bool,
    liquify_engine: Option<&'a crate::tools::GpuLiquifyEngine>,
    in_stack_overlays: Option<InStackOverlayState<'a>>,
    /// Collaborators' live strokes, drawn at their layer's position (viewport frames only).
    remote_drafts: Option<&'a crate::collab::RemotePeerDraftManager>,
    /// Set while a layer is rendered into its remote-draft intermediate: the layer mask is
    /// applied by the final blit instead (so it also masks the drafts).
    suppress_layer_mask: bool,
}

fn clear_surface(
    pipelines: &CompositorPipelines,
    targets: &CompositorTargets,
    encoder: &mut wgpu::CommandEncoder,
    dst: SurfaceId,
    scissor: ScissorRect,
) {
    if scissor.is_empty() {
        return;
    }
    let surf = get_surface(targets, dst);
    let is_full = scissor.x == 0
        && scissor.y == 0
        && scissor.width >= targets.width
        && scissor.height >= targets.height;
    if is_full {
        let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-comp-clear-full"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &surf.view,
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
    } else {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-comp-clear-scissor"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &surf.view,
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
        pass.set_viewport(0.0, 0.0, targets.width as f32, targets.height as f32, 0.0, 1.0);
        pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
        pass.set_pipeline(&pipelines.clear_rect);
        pass.draw(0..3, 0..1);
    }
}

#[inline]
fn is_background_layer_meta(meta: &crate::document::LayerNodeMeta) -> bool {
    Document::is_background_layer_id(&meta.id)
        || meta.id.starts_with("bg-")
        || meta.name.eq_ignore_ascii_case("background")
}

#[inline]
fn unit_is_background_layer(unit: &CompositingUnit, doc: &Document) -> bool {
    doc.layers
        .get(unit.group.base_node.layer_index)
        .is_some_and(|l| is_background_layer_meta(&l.meta))
}

/// Computes the bottom-to-top insertion index in `units` where onion skin ghosts should draw
/// when there is no visible non-background active unit (e.g., empty animation frame or hidden cel):
/// strictly above background/paper layers and below foreground/adjustment overlays above the cels.
fn compute_onion_skin_insertion_index(
    units: &[CompositingUnit],
    doc: &Document,
    onion_frames: &[OnionSkinFrame],
) -> usize {
    if units.is_empty() {
        return 0;
    }
    let mut anchor_doc_idx: Option<usize> = doc
        .active_layer_id
        .as_deref()
        .and_then(|aid| doc.layer_index(aid))
        .filter(|&idx| {
            doc.layers
                .get(idx)
                .is_some_and(|l| !is_background_layer_meta(&l.meta))
        });

    for f in onion_frames {
        if let Some(idx) = doc.layer_index(&f.layer_id) {
            if doc
                .layers
                .get(idx)
                .is_some_and(|l| !is_background_layer_meta(&l.meta))
            {
                anchor_doc_idx = Some(match anchor_doc_idx {
                    Some(prev) => prev.max(idx),
                    None => idx,
                });
            }
        }
    }

    let mut insert_at = 0usize;
    for (i, unit) in units.iter().enumerate() {
        if unit_is_background_layer(unit, doc) {
            insert_at = i + 1;
            continue;
        }
        if let Some(anchor) = anchor_doc_idx {
            if unit.group.base_node.layer_index > anchor {
                insert_at = i + 1;
            }
        } else {
            insert_at = i + 1;
        }
    }
    insert_at
}

fn render_onion_skins(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    onion_frames: &[OnionSkinFrame],
    dst: SurfaceId,
    scissor: ScissorRect,
) {
    for onion in onion_frames {
        if onion.opacity <= 0.001 {
            continue;
        }
        let Some(target_layer) = ctx.doc.layers.iter().find(|l| l.meta.id == onion.layer_id) else {
            continue;
        };
        if !target_layer.meta.layer_type.has_tiles()
            || !ctx.doc.is_layer_effectively_visible(&target_layer.meta.id)
        {
            continue;
        }
        let eff_opacity = (onion.opacity * ctx.doc.effective_opacity(&target_layer.meta.id))
            .clamp(0.0, 1.0);
        if eff_opacity <= 0.001 {
            continue;
        }
        // Keep dark ink strictly mapped to `onion.tint` while tinting light/colored/white strokes
        // into a soft pastel tint instead of washing them out to invisible white on white paper.
        let sub_rgb = [
            onion.tint[0] * 0.5 + 0.5,
            onion.tint[1] * 0.5 + 0.5,
            onion.tint[2] * 0.5 + 0.5,
        ];
        render_raster_layer_tiles(
            ctx,
            encoder,
            target_layer,
            dst,
            BlendMode::Normal,
            eff_opacity,
            Some((onion.tint, sub_rgb)),
            None,
            false,
            scissor,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn render_compositing_unit(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    unit: &CompositingUnit,
    dst: SurfaceId,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    folder_depth: usize,
    clip_depth: usize,
    frame_depth: usize,
    override_root_blend_normal: bool,
    scissor: ScissorRect,
) {
    render_group(
        ctx,
        encoder,
        &unit.group,
        unit.inherited_opacity,
        dst,
        outer_clip,
        source_atop,
        folder_depth,
        clip_depth,
        frame_depth,
        override_root_blend_normal,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn render_group(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    group: &TreeNodeRenderGroup,
    inherited_opacity: f32,
    dst: SurfaceId,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    folder_depth: usize,
    clip_depth: usize,
    frame_depth: usize,
    override_root_blend_normal: bool,
    scissor: ScissorRect,
) {
    let Some(base_layer) = ctx.doc.layers.get(group.base_node.layer_index) else {
        return;
    };
    if !is_node_visible(base_layer, ctx.cel_overrides) || base_layer.meta.opacity <= 0.001 {
        return;
    }

    let visible_clipped: Vec<&LayerTreeNode> = group
        .clipped_nodes
        .iter()
        .filter(|cn| {
            ctx.doc.layers.get(cn.layer_index).is_some_and(|l| {
                is_node_visible(l, ctx.cel_overrides) && l.meta.opacity > 0.001
            })
        })
        .collect();

    if visible_clipped.is_empty() {
        render_tree_node(
            ctx,
            encoder,
            &group.base_node,
            inherited_opacity,
            dst,
            outer_clip,
            source_atop,
            folder_depth,
            clip_depth,
            frame_depth,
            override_root_blend_normal,
            scissor,
        );
        return;
    }

    // Isolated Clipping-Mask Group (`source-atop`):
    // 1. Render base node into `ClipMask(clip_depth)` with Normal blend & `outer_clip`
    //    so `clip_surf` holds the exact continuous-alpha silhouette & color of the base layer.
    ctx.targets.ensure_clip_depth(ctx.device, clip_depth);
    let clip_surf = SurfaceId::ClipMask(clip_depth);
    clear_surface(ctx.pipelines, ctx.targets, encoder, clip_surf, scissor);

    render_tree_node(
        ctx,
        encoder,
        &group.base_node,
        inherited_opacity,
        clip_surf,
        outer_clip,
        false,
        folder_depth,
        clip_depth + 1,
        frame_depth,
        true, // bake base with Normal onto transparent clip_surf
        scissor,
    );

    // 2. Composite every clipped sibling directly onto `clip_surf` using hardware `source-atop`
    //    blending (`Color: DstAlpha / OneMinusSrcAlpha`, `Alpha: Zero / One`) so `base.alpha` is
    //    preserved strictly with ZERO alpha bloat (`0.5 -> 0.5`) and ZERO color bleed!
    for cn in visible_clipped {
        render_tree_node(
            ctx,
            encoder,
            cn,
            inherited_opacity,
            clip_surf,
            None,
            true,
            folder_depth,
            clip_depth + 1,
            frame_depth,
            false,
            scissor,
        );
    }

    // 3. Composite the finished clipped group onto `dst` ONCE using `base`'s true blend mode!
    let base_blend = if override_root_blend_normal
        || (base_layer.meta.layer_type.is_folder_like()
            && base_layer.meta.blend_mode == BlendMode::PassThrough)
    {
        BlendMode::Normal
    } else {
        base_layer.meta.blend_mode
    };
    blit_surface_onto(
        ctx,
        encoder,
        clip_surf,
        dst,
        base_blend,
        1.0,
        None,
        None, // outer_clip already baked into clip_surf!
        source_atop,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn render_tree_node(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    node: &LayerTreeNode,
    inherited_opacity: f32,
    dst: SurfaceId,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    folder_depth: usize,
    clip_depth: usize,
    frame_depth: usize,
    override_blend_normal: bool,
    scissor: ScissorRect,
) {
    let Some(layer) = ctx.doc.layers.get(node.layer_index) else {
        return;
    };
    if !is_node_visible(layer, ctx.cel_overrides) || layer.meta.opacity <= 0.001 {
        return;
    }

    match layer.meta.layer_type {
        LayerType::Adjustment => {
            render_adjustment_layer(
                ctx,
                encoder,
                layer,
                inherited_opacity,
                dst,
                outer_clip,
                scissor,
            );
        }
        LayerType::Folder => {
            render_folder_node(
                ctx,
                encoder,
                node,
                layer,
                inherited_opacity,
                dst,
                outer_clip,
                source_atop,
                folder_depth,
                clip_depth,
                frame_depth,
                override_blend_normal,
                scissor,
            );
        }
        LayerType::FrameFolder => {
            render_frame_folder_node(
                ctx,
                encoder,
                node,
                layer,
                inherited_opacity,
                dst,
                outer_clip,
                source_atop,
                folder_depth,
                clip_depth,
                frame_depth,
                override_blend_normal,
                scissor,
            );
        }
        LayerType::PdfLinked => {
            let eff_opacity = (layer.meta.opacity * inherited_opacity).clamp(0.0, 1.0);
            let blend = if override_blend_normal {
                BlendMode::Normal
            } else {
                layer.meta.blend_mode
            };
            render_layer_quad(
                ctx,
                encoder,
                layer,
                dst,
                blend,
                eff_opacity,
                outer_clip,
                source_atop,
                scissor,
            );
        }
        _ => {
            let eff_opacity = (layer.meta.opacity * inherited_opacity).clamp(0.0, 1.0);
            let blend = if override_blend_normal {
                BlendMode::Normal
            } else {
                layer.meta.blend_mode
            };

            let styles = parse_layer_styles(layer.meta.styles.as_ref());
            let is_live = ctx.live_stroke_layer_id == Some(layer.meta.id.as_str());

            if styles.has_active() {
                render_styled_layer(
                    ctx,
                    encoder,
                    layer,
                    &styles,
                    eff_opacity,
                    blend,
                    dst,
                    outer_clip,
                    source_atop,
                    is_live,
                    scissor,
                );
            } else if is_live
                && ctx
                    .remote_drafts
                    .is_some_and(|rd| rd.layer_has_drafts(&layer.meta.id))
            {
                // A collaborator draws on the layer the local user is stroking: copy the merged
                // ActiveUnit, put the drafts on top, then blit it like the plain live path.
                let rd = ctx.remote_drafts.unwrap();
                ctx.targets.ensure_remote_draft_layer(ctx.device);
                get_surface(ctx.targets, SurfaceId::ActiveUnit).copy_region_to(
                    encoder,
                    get_surface(ctx.targets, SurfaceId::RemoteDraftLayer),
                    scissor,
                );
                rd.encode_layer_drafts(
                    encoder,
                    &layer.meta.id,
                    &get_surface(ctx.targets, SurfaceId::RemoteDraftLayer).view,
                    ctx.view.viewport_w,
                    ctx.view.viewport_h,
                    (scissor.x, scissor.y, scissor.width, scissor.height),
                    layer.meta.alpha_locked.unwrap_or(false),
                );
                blit_surface_onto(
                    ctx,
                    encoder,
                    SurfaceId::RemoteDraftLayer,
                    dst,
                    blend,
                    inherited_opacity.clamp(0.0, 1.0),
                    None,
                    outer_clip,
                    source_atop,
                    scissor,
                );
            } else if is_live {
                // ActiveUnit already contains ActiveBase + LiveStroke merged with expression/tone/tint/mask/opacity!
                // Apply inherited_opacity if inside a pass-through folder.
                blit_surface_onto(
                    ctx,
                    encoder,
                    SurfaceId::ActiveUnit,
                    dst,
                    blend,
                    inherited_opacity.clamp(0.0, 1.0),
                    None,
                    outer_clip,
                    source_atop,
                    scissor,
                );
            } else if layer.meta.layer_type == LayerType::Vector
                && ctx
                    .vector_texture_cache
                    .get_view(&ctx.doc.id, &layer.meta.id)
                    .is_some()
            {
                vec_log(&format!("[compositing] Vector branch hit for layer {}", layer.meta.id));
                // Vector Layer rendered via `vello_gpu` — draw in z-order slot.
                render_vector_layer_texture(
                    ctx,
                    encoder,
                    layer,
                    dst,
                    blend,
                    eff_opacity,
                    outer_clip,
                    source_atop,
                    scissor,
                );
            } else {
                vec_log(&format!("[compositing] Raster branch for layer {} (type={:?})", layer.meta.id, layer.meta.layer_type));
                render_raster_layer_tiles(
                    ctx,
                    encoder,
                    layer,
                    dst,
                    blend,
                    eff_opacity,
                    None,
                    outer_clip,
                    source_atop,
                    scissor,
                );
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render_folder_node(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    node: &LayerTreeNode,
    layer: &LayerNode,
    inherited_opacity: f32,
    dst: SurfaceId,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    folder_depth: usize,
    clip_depth: usize,
    frame_depth: usize,
    override_blend_normal: bool,
    scissor: ScissorRect,
) {
    let has_mask = layer_has_active_mask(layer);
    let styles = parse_layer_styles(layer.meta.styles.as_ref());
    // Isolate PassThrough folders whenever masked, styled, opacity < 1.0, or root blend overridden!
    let is_pass_through = folder_is_true_pass_through(layer) && !override_blend_normal && !source_atop;

    // Children in `node.children` are top-to-bottom; reverse to bottom-to-top for compositing
    let children_b2t: Vec<LayerTreeNode> = node.children.iter().rev().cloned().collect();
    let child_groups = group_tree_nodes_for_compositing(children_b2t, &ctx.doc.layers);

    if is_pass_through {
        let next_opacity = (inherited_opacity * layer.meta.opacity).clamp(0.0, 1.0);
        for grp in &child_groups {
            render_group(
                ctx,
                encoder,
                grp,
                next_opacity,
                dst,
                outer_clip,
                false,
                folder_depth,
                clip_depth,
                frame_depth,
                false,
                scissor,
            );
        }
        return;
    }

    // Isolated Folder: render children onto `Folder(folder_depth)`, then composite onto `dst`
    ctx.targets.ensure_folder_depth(ctx.device, folder_depth);
    let folder_surf = SurfaceId::Folder(folder_depth);
    clear_surface(ctx.pipelines, ctx.targets, encoder, folder_surf, scissor);

    for grp in &child_groups {
        render_group(
            ctx,
            encoder,
            grp,
            1.0,
            folder_surf,
            None,
            false,
            folder_depth + 1,
            clip_depth,
            frame_depth,
            false,
            scissor,
        );
    }

    let folder_blend = if override_blend_normal || layer.meta.blend_mode == BlendMode::PassThrough {
        BlendMode::Normal
    } else {
        layer.meta.blend_mode
    };
    let eff_opacity = (layer.meta.opacity * inherited_opacity).clamp(0.0, 1.0);
    let mask_id = if has_mask {
        Some(layer.meta.id.as_str())
    } else {
        None
    };

    if styles.has_active() {
        apply_styles_to_surface_and_blit(
            ctx,
            encoder,
            folder_surf,
            &styles,
            eff_opacity,
            folder_blend,
            dst,
            mask_id,
            outer_clip,
            source_atop,
            scissor,
        );
    } else {
        blit_surface_onto(
            ctx,
            encoder,
            folder_surf,
            dst,
            folder_blend,
            eff_opacity,
            mask_id,
            outer_clip,
            source_atop,
            scissor,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn render_frame_folder_node(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    node: &LayerTreeNode,
    layer: &LayerNode,
    inherited_opacity: f32,
    dst: SurfaceId,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    folder_depth: usize,
    clip_depth: usize,
    frame_depth: usize,
    override_blend_normal: bool,
    scissor: ScissorRect,
) {
    let frames = layer.meta.comic_frames.as_deref().unwrap_or(&[]);
    let has_mask = layer_has_active_mask(layer);
    let styles = parse_layer_styles(layer.meta.styles.as_ref());
    let eff_opacity = (layer.meta.opacity * inherited_opacity).clamp(0.0, 1.0);
    // Isolate `Normal` FrameFolders (and any non-PassThrough blend mode, mask, style, <1 opacity, or outer clip)
    // matching `Folder` isolation and `layer_tree::is_unit_normal_associative`!
    let is_isolated = override_blend_normal
        || has_mask
        || styles.has_active()
        || layer.meta.blend_mode != BlendMode::PassThrough
        || eff_opacity < 0.999
        || outer_clip.is_some()
        || source_atop;

    let render_target = if is_isolated {
        ctx.targets.ensure_folder_depth(ctx.device, folder_depth);
        let f_surf = SurfaceId::Folder(folder_depth);
        clear_surface(ctx.pipelines, ctx.targets, encoder, f_surf, scissor);
        f_surf
    } else {
        dst
    };

    // 1. Build comic frame polygon clip mask if any frame has `clip_children == true`
    let mut clip_verts: Vec<FramePolyVertex> = Vec::new();
    for frame in frames {
        if frame.clip_children && frame.polygon.len() >= 3 {
            for pt in triangulate_polygon(&frame.polygon) {
                clip_verts.push(FramePolyVertex { doc_pos: pt });
            }
        }
    }

    let child_clip = if !clip_verts.is_empty() {
        ctx.targets.ensure_frame_depth(ctx.device, frame_depth);
        let mask_surf = SurfaceId::FrameMask(frame_depth);
        clear_surface(ctx.pipelines, ctx.targets, encoder, mask_surf, scissor);
        draw_frame_polygons(
            ctx,
            encoder,
            mask_surf,
            &clip_verts,
            [1.0, 1.0, 1.0, 1.0],
            scissor,
        );
        Some(mask_surf)
    } else {
        None
    };

    // 2. Optional comic panel background fills (behind children)
    for frame in frames {
        if frame.fill_background.unwrap_or(true) && frame.polygon.len() >= 3 {
            let fill_rgb = frame
                .fill_color
                .as_deref()
                .map(|hex| hex_to_rgb_f32(hex, [1.0, 1.0, 1.0]))
                .unwrap_or([1.0, 1.0, 1.0]);
            let verts: Vec<FramePolyVertex> = triangulate_polygon(&frame.polygon)
                .into_iter()
                .map(|doc_pos| FramePolyVertex { doc_pos })
                .collect();
            if !verts.is_empty() {
                draw_frame_polygons(
                    ctx,
                    encoder,
                    render_target,
                    &verts,
                    [fill_rgb[0], fill_rgb[1], fill_rgb[2], 1.0],
                    scissor,
                );
            }
        }
    }

    // 3. Render children bottom-to-top clipped to comic frame polygons
    let children_b2t: Vec<LayerTreeNode> = node.children.iter().rev().cloned().collect();
    let child_groups = group_tree_nodes_for_compositing(children_b2t, &ctx.doc.layers);
    for grp in &child_groups {
        render_group(
            ctx,
            encoder,
            grp,
            1.0,
            render_target,
            child_clip,
            false,
            folder_depth + usize::from(is_isolated),
            clip_depth,
            frame_depth + 1,
            false,
            scissor,
        );
    }

    // 4. Crisp mitered comic frame borders ON TOP of clipped children. Polygons are rasterized
    // without anti-aliasing, so a border thinner than one viewport pixel can miss every pixel
    // center: draw it one pixel wide and carry its real coverage in the alpha instead.
    let min_border_doc = 1.0 / (ctx.view.camera.zoom * ctx.view.dpr).max(1e-6);
    for frame in frames {
        if frame.border_width > 0.0 && frame.polygon.len() >= 3 {
            let stroke_rgb = frame
                .stroke_color
                .as_deref()
                .map(|hex| hex_to_rgb_f32(hex, [0.0, 0.0, 0.0]))
                .unwrap_or([0.0, 0.0, 0.0]);
            let draw_width = frame.border_width.max(min_border_doc);
            let coverage = frame.border_width / draw_width;
            let verts: Vec<FramePolyVertex> =
                build_frame_border_triangles(&frame.polygon, draw_width, 4.0)
                    .into_iter()
                    .map(|doc_pos| FramePolyVertex { doc_pos })
                    .collect();
            if !verts.is_empty() {
                draw_frame_polygons(
                    ctx,
                    encoder,
                    render_target,
                    &verts,
                    [stroke_rgb[0], stroke_rgb[1], stroke_rgb[2], coverage],
                    scissor,
                );
            }
        }
    }

    // 5. If isolated, composite `Folder(folder_depth)` onto `dst`
    if is_isolated {
        let blend = if override_blend_normal || layer.meta.blend_mode == BlendMode::PassThrough {
            BlendMode::Normal
        } else {
            layer.meta.blend_mode
        };
        let mask_id = if has_mask {
            Some(layer.meta.id.as_str())
        } else {
            None
        };
        if styles.has_active() {
            apply_styles_to_surface_and_blit(
                ctx,
                encoder,
                render_target,
                &styles,
                eff_opacity,
                blend,
                dst,
                mask_id,
                outer_clip,
                source_atop,
                scissor,
            );
        } else {
            blit_surface_onto(
                ctx,
                encoder,
                render_target,
                dst,
                blend,
                eff_opacity,
                mask_id,
                outer_clip,
                source_atop,
                scissor,
            );
        }
    }
}

fn draw_frame_polygons(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    dst: SurfaceId,
    verts: &[FramePolyVertex],
    color: [f32; 4],
    scissor: ScissorRect,
) {
    if verts.is_empty() || scissor.is_empty() {
        return;
    }
    let uniforms = FramePolyUniforms {
        viewport_size_phys: [ctx.view.viewport_w as f32, ctx.view.viewport_h as f32],
        doc_size: [ctx.view.dimensions.width as f32, ctx.view.dimensions.height as f32],
        pan_css: [ctx.view.camera.pan_x, ctx.view.camera.pan_y],
        zoom: ctx.view.camera.zoom,
        rotation_rad: ctx.view.rot_rad,
        flip: ctx.view.flip,
        dpr: ctx.view.dpr,
        _pad: 0.0,
        color,
    };
    ctx.arenas.ensure_capacity(
        ctx.device,
        ctx.queue,
        encoder,
        std::mem::size_of::<FramePolyUniforms>(),
        0,
        std::mem::size_of_val(verts),
        0,
    );
    let u_off = ctx.arenas.push_uniform(ctx.device, ctx.queue, encoder, &uniforms);
    let (v_start, v_end) = ctx.arenas.push_poly_vertices(ctx.device, ctx.queue, encoder, verts);

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = ctx.bg_cache.as_deref_mut() {
        cache.frame_poly_bg.get_or_insert_with(|| {
            ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-comp-frame-poly-bg"),
                layout: &ctx.pipelines.frame_poly_bgl,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &ctx.arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<FramePolyUniforms>() as u64),
                    }),
                }],
            })
        })
    } else {
        owned_bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-frame-poly-bg"),
            layout: &ctx.pipelines.frame_poly_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &ctx.arenas.uniform_buf,
                    offset: 0,
                    size: NonZeroU64::new(std::mem::size_of::<FramePolyUniforms>() as u64),
                }),
            }],
        });
        &owned_bg
    };

    let dst_surf = get_surface(ctx.targets, dst);
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-frame-poly-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &dst_surf.view,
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
    pass.set_viewport(0.0, 0.0, ctx.view.viewport_w as f32, ctx.view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    pass.set_pipeline(ctx.pipelines.get_frame_poly(ctx.device));
    pass.set_bind_group(0, bg, &[u_off]);
    pass.set_vertex_buffer(0, ctx.arenas.poly_vert_buf.slice(v_start..v_end));
    pass.draw(0..verts.len() as u32, 0..1);
}

#[allow(clippy::too_many_arguments)]
fn render_adjustment_layer(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    inherited_opacity: f32,
    dst: SurfaceId,
    outer_clip: Option<SurfaceId>,
    scissor: ScissorRect,
) {
    if scissor.is_empty() {
        return;
    }
    let Some(adj_val) = &layer.meta.adjustment_data else {
        return;
    };
    let Some(parsed) = parse_adjustment_data(adj_val) else {
        return;
    };

    // Lazily ensure backdrop scratch and snapshot backdrop strictly inside `scissor`!
    ctx.targets.ensure_backdrop_scratch(ctx.device);
    get_surface(ctx.targets, dst).copy_region_to(
        encoder,
        get_surface(ctx.targets, SurfaceId::BackdropScratch),
        scissor,
    );

    let (adj_mode, cb_shadows, cb_midtones, cb_highlights, preserve_lum) = match &parsed {
        ParsedAdjustment::ColorBalance {
            shadows,
            midtones,
            highlights,
            preserve_luminosity,
        } => (
            2u32,
            [shadows[0], shadows[1], shadows[2], 0.0],
            [midtones[0], midtones[1], midtones[2], 0.0],
            [highlights[0], highlights[1], highlights[2], 0.0],
            u32::from(*preserve_luminosity),
        ),
        ParsedAdjustment::GradientMap { .. } => (1u32, [0.0; 4], [0.0; 4], [0.0; 4], 0u32),
        _ => (0u32, [0.0; 4], [0.0; 4], [0.0; 4], 0u32),
    };

    let has_mask = layer_has_active_mask(layer);
    let (mask_view, mask_view_id) = if has_mask {
        ctx.doc_mask_cache
            .get_cached_view_with_id(&ctx.doc.id, &layer.meta.id)
            .unwrap_or((&ctx.targets.dummy_white_r8_view, 0))
    } else {
        (&ctx.targets.dummy_white_r8_view, 0)
    };

    let (lut_view, lut_view_id) = ctx
        .lut_cache
        .get_view_with_id(&layer.meta.id)
        .unwrap_or((&ctx.targets.dummy_lut_rgba8_view, 0));

    let clip_view = outer_clip
        .map(|id| &get_surface(ctx.targets, id).view)
        .unwrap_or(&ctx.targets.dummy_white_rgba16f_view);

    let uniforms = AdjustmentUniforms {
        viewport_size_phys: [ctx.view.viewport_w as f32, ctx.view.viewport_h as f32],
        doc_size: [ctx.view.dimensions.width as f32, ctx.view.dimensions.height as f32],
        pan_css: [ctx.view.camera.pan_x, ctx.view.camera.pan_y],
        zoom: ctx.view.camera.zoom,
        rotation_rad: ctx.view.rot_rad,
        flip: ctx.view.flip,
        dpr: ctx.view.dpr,
        opacity: (layer.meta.opacity * inherited_opacity).clamp(0.0, 1.0),
        flags: [
            adj_mode,
            u32::from(has_mask),
            u32::from(outer_clip.is_some()),
            preserve_lum,
        ],
        cb_shadows,
        cb_midtones,
        cb_highlights,
        blend_flags: [blend_mode_to_code(layer.meta.blend_mode), 0, 0, 0],
    };
    let u_off = ctx.arenas.push_uniform(ctx.device, ctx.queue, encoder, &uniforms);

    let backdrop_view = &get_surface(ctx.targets, SurfaceId::BackdropScratch).view;
    let make_bg = || {
        ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-adjustment-bg"),
            layout: &ctx.pipelines.adjustment_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &ctx.arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<AdjustmentUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(backdrop_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(lut_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(mask_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::TextureView(clip_view),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::Sampler(&ctx.pipelines.linear_sampler),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = ctx.bg_cache.as_deref_mut() {
        cache
            .adjustment_bgs
            .get_or_insert_with((lut_view_id, mask_view_id, outer_clip), make_bg)
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    let dst_surf = get_surface(ctx.targets, dst);
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-adjustment-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &dst_surf.view,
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
    pass.set_viewport(0.0, 0.0, ctx.view.viewport_w as f32, ctx.view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    pass.set_pipeline(ctx.pipelines.get_adjustment(ctx.device));
    pass.set_bind_group(0, bg, &[u_off]);
    pass.draw(0..3, 0..1);
}

#[allow(clippy::too_many_arguments)]
fn render_styled_layer(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    styles: &ParsedLayerStyles,
    eff_opacity: f32,
    blend: BlendMode,
    dst: SurfaceId,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    is_live: bool,
    scissor: ScissorRect,
) {
    if scissor.is_empty() {
        return;
    }

    let is_full = scissor.x == 0
        && scissor.y == 0
        && scissor.width >= ctx.view.viewport_w
        && scissor.height >= ctx.view.viewport_h;

    // Check LRU StyledLayerCache when full viewport & not actively streaming a live stroke
    // (a collaborator's live stroke on this layer changes it every chunk: no caching).
    let has_drafts = ctx
        .remote_drafts
        .is_some_and(|rd| rd.layer_has_drafts(&layer.meta.id));
    if ctx.allow_style_cache && !is_live && !has_drafts && is_full {
        let style_sig = compute_styled_layer_sig(layer, ctx.view);
        if let Some((cached, cached_view_id)) = ctx.styled_cache.get_hit(
            &ctx.doc.id,
            &layer.meta.id,
            style_sig,
            ctx.view.viewport_w,
            ctx.view.viewport_h,
        ) {
            let cached_view = &cached.view;
            blit_view_onto(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                Some(cached_view_id),
                ctx.doc_mask_cache,
                &ctx.doc.id,
                encoder,
                cached_view,
                dst,
                blend,
                eff_opacity,
                None,
                outer_clip,
                source_atop,
                ctx.view,
                scissor,
            );
            return;
        }

        // Cache miss -> render raw styled layer at opacity 1.0 into StyleSrc, run blurs + stroke SDF into cached slot!
        ctx.targets.ensure_style_src(ctx.device);
        clear_surface(ctx.pipelines, ctx.targets, encoder, SurfaceId::StyleSrc, scissor);
        render_raster_layer_tiles(
            ctx,
            encoder,
            layer,
            SurfaceId::StyleSrc,
            BlendMode::Normal,
            1.0,
            None,
            None,
            false,
            scissor,
        );
        run_style_prepasses(ctx, encoder, SurfaceId::StyleSrc, styles, scissor);

        let (slot_surf, slot_view_id, evicted_view_ids) = ctx.styled_cache.allocate_slot_tracked(
            ctx.device,
            &ctx.doc.id,
            &layer.meta.id,
            style_sig,
            ctx.view.viewport_w,
            ctx.view.viewport_h,
        );
        if let Some(cache) = ctx.bg_cache.as_deref_mut() {
            for evicted_id in evicted_view_ids {
                cache.invalidate_styled_view_id(evicted_id);
            }
        }
        run_layer_styles_composite(
            ctx.device,
            ctx.queue,
            ctx.pipelines,
            ctx.arenas,
            ctx.targets,
            ctx.bg_cache.as_deref_mut(),
            encoder,
            SurfaceId::StyleSrc,
            &slot_surf.view,
            styles,
            1.0,
            ctx.view,
            scissor,
        );
        blit_view_onto(
            ctx.device,
            ctx.queue,
            ctx.pipelines,
            ctx.arenas,
            ctx.targets,
            ctx.bg_cache.as_deref_mut(),
            Some(slot_view_id),
            ctx.doc_mask_cache,
            &ctx.doc.id,
            encoder,
            &slot_surf.view,
            dst,
            blend,
            eff_opacity,
            None,
            outer_clip,
            source_atop,
            ctx.view,
            scissor,
        );
        return;
    }

    // Live stroke or partial-scissor styled path (bypass LRU cache).
    // Note: when `is_live`, ActiveUnit was intentionally merged with `unattenuated_layer_opacity = true`
    // (`layer_opacity = 1.0`) so stroke coverage (alpha >= 0.5) never disappears when `layer.meta.opacity <= 0.5`!
    let src_id = if is_live {
        SurfaceId::ActiveUnit
    } else {
        let style_src_pad = ((styles.max_margin_doc_px() * ctx.view.camera.zoom * ctx.view.dpr)
            .ceil() as u32)
            .saturating_add(4);
        let src_scissor = scissor.expand(style_src_pad, ctx.view.viewport_w, ctx.view.viewport_h);
        ctx.targets.ensure_style_src(ctx.device);
        clear_surface(ctx.pipelines, ctx.targets, encoder, SurfaceId::StyleSrc, src_scissor);
        render_raster_layer_tiles(
            ctx,
            encoder,
            layer,
            SurfaceId::StyleSrc,
            BlendMode::Normal,
            1.0,
            None,
            None,
            false,
            src_scissor,
        );
        SurfaceId::StyleSrc
    };
    apply_styles_to_surface_and_blit(
        ctx,
        encoder,
        src_id,
        styles,
        eff_opacity,
        blend,
        dst,
        None,
        outer_clip,
        source_atop,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn apply_styles_to_surface_and_blit(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    src: SurfaceId,
    styles: &ParsedLayerStyles,
    eff_opacity: f32,
    blend: BlendMode,
    dst: SurfaceId,
    mask_layer_id: Option<&str>,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    run_style_prepasses(ctx, encoder, src, styles, scissor);
    // Write styled result into dedicated `StyleCompositeOut` (never aliasing `StyleBlurTmp`!)
    ctx.targets.ensure_style_composite_out(ctx.device);
    run_layer_styles_composite(
        ctx.device,
        ctx.queue,
        ctx.pipelines,
        ctx.arenas,
        ctx.targets,
        ctx.bg_cache.as_deref_mut(),
        encoder,
        src,
        &get_surface(ctx.targets, SurfaceId::StyleCompositeOut).view,
        styles,
        1.0,
        ctx.view,
        scissor,
    );
    blit_surface_onto(
        ctx,
        encoder,
        SurfaceId::StyleCompositeOut,
        dst,
        blend,
        eff_opacity,
        mask_layer_id,
        outer_clip,
        source_atop,
        scissor,
    );
}

/// Runs all required separable blur (Drop Shadow / Outer Glow) and 2-pass exact Euclidean
/// Stroke SDF prepasses for `styles`, expanding horizontal/vertical scissors for both
/// blur/SDF radius AND drop-shadow offset so partial live-stroke updates never read stale pixels.
fn run_style_prepasses(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    src: SurfaceId,
    styles: &ParsedLayerStyles,
    scissor: ScissorRect,
) {
    let scale = ctx.view.camera.zoom * ctx.view.dpr;
    let vp_w = ctx.view.viewport_w;
    let vp_h = ctx.view.viewport_h;
    if let Some(sh) = styles.drop_shadow {
        let rad_px = (sh.blur * scale).min(128.0);
        // Unified screen-space threshold (`> 0.25`) matching `run_layer_styles_composite` & WGSL!
        if sh.enabled && sh.opacity > 0.001 && rad_px > 0.25 {
            ctx.targets.ensure_style_blur_tmp(ctx.device);
            ctx.targets.ensure_style_shadow_blur(ctx.device);
            // Compute rotated/flipped screen-space shadow offset so we blur the source region
            // sampled at `(px - shadow_offset_px)` inside `LAYER_STYLES_COMPOSITE_WGSL`.
            let fx = sh.offset_x * ctx.view.flip[0];
            let fy = sh.offset_y * ctx.view.flip[1];
            let cos_r = ctx.view.rot_rad.cos();
            let sin_r = ctx.view.rot_rad.sin();
            let off_x = ((fx * cos_r - fy * sin_r) * scale).round() as i32;
            let off_y = ((fx * sin_r + fy * cos_r) * scale).round() as i32;
            let shifted_src = scissor.shift(-off_x, -off_y, vp_w, vp_h);
            let vert_scissor = scissor.union(shifted_src).expand(2, vp_w, vp_h);
            let horiz_scissor = vert_scissor.expand(rad_px.ceil() as u32 + 2, vp_w, vp_h);
            run_separable_filter_pass(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.pipelines.get_separable_blur(ctx.device),
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                encoder,
                src,
                SurfaceId::StyleBlurTmp,
                [1.0, 0.0],
                rad_px,
                ctx.view,
                horiz_scissor,
            );
            run_separable_filter_pass(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.pipelines.get_separable_blur(ctx.device),
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                encoder,
                SurfaceId::StyleBlurTmp,
                SurfaceId::StyleShadowBlur,
                [0.0, 1.0],
                rad_px,
                ctx.view,
                vert_scissor,
            );
        }
    }
    if let Some(gl) = styles.outer_glow {
        let rad_px = (gl.blur * scale).min(128.0);
        if gl.enabled && gl.opacity > 0.001 && rad_px > 0.0 {
            ctx.targets.ensure_style_blur_tmp(ctx.device);
            ctx.targets.ensure_style_glow_blur(ctx.device);
            let horiz_scissor = scissor.expand(rad_px.ceil() as u32 + 2, vp_w, vp_h);
            run_separable_filter_pass(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.pipelines.get_separable_blur(ctx.device),
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                encoder,
                src,
                SurfaceId::StyleBlurTmp,
                [1.0, 0.0],
                rad_px,
                ctx.view,
                horiz_scissor,
            );
            run_separable_filter_pass(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.pipelines.get_separable_blur(ctx.device),
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                encoder,
                SurfaceId::StyleBlurTmp,
                SurfaceId::StyleGlowBlur,
                [0.0, 1.0],
                rad_px,
                ctx.view,
                scissor,
            );
        }
    }
    if let Some(st) = styles.stroke {
        if st.enabled && st.size > 0.0 && st.opacity > 0.001 {
            let stroke_px = (st.size * scale).min(256.0);
            let sdf_rad = if st.position == super::StrokePosition::Center {
                (stroke_px * 0.5).max(0.5)
            } else {
                stroke_px.max(0.5)
            };
            ctx.targets.ensure_style_stroke_surfaces(ctx.device);
            let horiz_scissor = scissor.expand(sdf_rad.ceil() as u32 + 2, vp_w, vp_h);
            run_separable_filter_pass(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.pipelines.get_stroke_sdf_horiz(ctx.device),
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                encoder,
                src,
                SurfaceId::StyleStrokeDilateTmp,
                [1.0, 0.0],
                sdf_rad,
                ctx.view,
                horiz_scissor,
            );
            run_separable_filter_pass(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.pipelines.get_stroke_sdf_vert(ctx.device),
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                encoder,
                SurfaceId::StyleStrokeDilateTmp,
                SurfaceId::StyleStrokeDilate,
                [0.0, 1.0],
                sdf_rad,
                ctx.view,
                scissor,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_separable_filter_pass(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    pipeline: &wgpu::RenderPipeline,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    src: SurfaceId,
    dst: SurfaceId,
    direction: [f32; 2],
    radius_px: f32,
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    if scissor.is_empty() {
        return;
    }
    let uniforms = BlurUniforms {
        viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
        direction,
        params: [radius_px, view.camera.zoom, view.rot_rad, view.dpr],
        doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
        pan_css: [view.camera.pan_x, view.camera.pan_y],
        flip: view.flip,
        _pad: [0.0; 2],
    };
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        cache.blur_bgs.entry(src).or_insert_with(|| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-comp-blur-bg"),
                layout: &pipelines.blur_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &arenas.uniform_buf,
                            offset: 0,
                            size: NonZeroU64::new(std::mem::size_of::<BlurUniforms>() as u64),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&get_surface(targets, src).view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                    },
                ],
            })
        })
    } else {
        owned_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-blur-bg"),
            layout: &pipelines.blur_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<BlurUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&get_surface(targets, src).view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
            ],
        });
        &owned_bg
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-blur-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &get_surface(targets, dst).view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, bg, &[u_off]);
    pass.draw(0..3, 0..1);
}

#[allow(clippy::too_many_arguments)]
fn run_layer_styles_composite(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    src_id: SurfaceId,
    dst_view: &wgpu::TextureView,
    styles: &ParsedLayerStyles,
    layer_opacity: f32,
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    let scale = view.camera.zoom * view.dpr;
    let stroke_active = styles
        .stroke
        .filter(|s| s.enabled && s.size > 0.0 && s.opacity > 0.001);
    let glow_active = styles
        .outer_glow
        .filter(|g| g.enabled && g.blur > 0.0 && g.opacity > 0.001);
    let shadow_active = styles
        .drop_shadow
        .filter(|s| s.enabled && s.opacity > 0.001);

    // Transform shadow document-space offset through camera flip & rotation into screen-phys pixels
    let shadow_offset_px = if let Some(sh) = shadow_active {
        let fx = sh.offset_x * view.flip[0];
        let fy = sh.offset_y * view.flip[1];
        let cos_r = view.rot_rad.cos();
        let sin_r = view.rot_rad.sin();
        [
            (fx * cos_r - fy * sin_r) * scale,
            (fx * sin_r + fy * cos_r) * scale,
        ]
    } else {
        [0.0, 0.0]
    };

    let shadow_blur_px = shadow_active.map(|s| (s.blur * scale).min(128.0)).unwrap_or(0.0);
    let glow_blur_px = glow_active.map(|g| (g.blur * scale).min(128.0)).unwrap_or(0.0);
    let use_shadow_blur = shadow_active.is_some() && shadow_blur_px > 0.25;
    let use_glow_blur = glow_active.is_some() && glow_blur_px > 0.0;
    let use_stroke_sdf = stroke_active.is_some();

    let uniforms = LayerStylesUniforms {
        viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
        shadow_offset_px,
        params0: [
            layer_opacity,
            stroke_active.map(|s| (s.size * scale).min(256.0)).unwrap_or(0.0),
            glow_blur_px,
            glow_active.map(|g| g.spread).unwrap_or(0.0),
        ],
        params1: [
            shadow_blur_px,
            shadow_active.map(|s| s.spread).unwrap_or(0.0),
            0.0,
            0.0,
        ],
        flags: [
            u32::from(use_stroke_sdf),
            stroke_active.map(|s| s.position as u32).unwrap_or(0),
            u32::from(use_glow_blur),
            u32::from(shadow_active.is_some()),
        ],
        stroke_color: stroke_active
            .map(|s| [s.color[0], s.color[1], s.color[2], s.opacity])
            .unwrap_or([0.0; 4]),
        glow_color: glow_active
            .map(|g| [g.color[0], g.color[1], g.color[2], g.opacity])
            .unwrap_or([0.0; 4]),
        shadow_color: shadow_active
            .map(|s| [s.color[0], s.color[1], s.color[2], s.opacity])
            .unwrap_or([0.0; 4]),
    };
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);

    let layer_view = &get_surface(targets, src_id).view;
    let shadow_tex_view = if use_shadow_blur {
        &get_surface(targets, SurfaceId::StyleShadowBlur).view
    } else {
        layer_view
    };
    let glow_tex_view = if use_glow_blur {
        &get_surface(targets, SurfaceId::StyleGlowBlur).view
    } else {
        &targets.dummy_transparent_rgba16f_view
    };
    let stroke_sdf_view = if use_stroke_sdf {
        &get_surface(targets, SurfaceId::StyleStrokeDilate).view
    } else {
        &targets.dummy_transparent_rgba16f_view
    };

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-styles-bg"),
            layout: &pipelines.layer_styles_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<LayerStylesUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(layer_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(shadow_tex_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(glow_tex_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(stroke_sdf_view),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        cache
            .layer_styles_bgs
            .entry((src_id, use_shadow_blur, use_glow_blur, use_stroke_sdf))
            .or_insert_with(make_bg)
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    // Clear target region first since LAYER_STYLES_COMPOSITE_WGSL discards transparent pixels
    let is_full = scissor.x == 0
        && scissor.y == 0
        && scissor.width >= view.viewport_w
        && scissor.height >= view.viewport_h;
    let load_op = if is_full {
        wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
    } else {
        wgpu::LoadOp::Load
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-styles-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: dst_view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    if !is_full {
        pass.set_pipeline(&pipelines.clear_rect);
        pass.draw(0..3, 0..1);
    }
    pass.set_pipeline(pipelines.get_layer_styles(device));
    pass.set_bind_group(0, bg, &[u_off]);
    pass.draw(0..3, 0..1);
}

fn compute_styled_layer_sig(layer: &LayerNode, view: &FrameRenderView) -> u64 {
    let mut h = Fnv1a64::new();
    let m = &layer.meta;
    m.id.hash(&mut h);
    layer.grid.layer_version.hash(&mut h);
    view.camera_sig.hash(&mut h);
    h.write_bool(layer_has_active_mask(layer));
    layer.grid.mask_version.hash(&mut h);
    m.mask_version.unwrap_or(0).hash(&mut h);
    layer.grid.mask_default_value.hash(&mut h);
    layer.grid.mask_tiles.len().hash(&mut h);
    h.write_json_opt(m.styles.as_ref());
    h.write_bool(m.tone_enabled.unwrap_or(false));
    h.write_f32(m.tone_frequency.unwrap_or(60.0));
    h.write_f32(m.tone_angle.unwrap_or(45.0));
    h.write_f32(m.tone_density.unwrap_or(40.0));
    m.tone_dot_shape.map(|s| s as u8).unwrap_or(0).hash(&mut h);
    m.tone_density_type.map(|d| d as u8).unwrap_or(0).hash(&mut h);
    h.write_bool(m.is_tone_layer.unwrap_or(false));
    super::tone_maps::hash_tone_extras(m, &mut h);
    h.write_bool(m.layer_color_enabled.unwrap_or(false));
    m.layer_color.hash(&mut h);
    m.layer_sub_color.hash(&mut h);
    m.expression_color.map(|e| e as u8).unwrap_or(0).hash(&mut h);
    m.mono_threshold.unwrap_or(128).hash(&mut h);
    h.write_bool(m.mono_express_black.unwrap_or(true));
    h.write_bool(m.mono_express_white.unwrap_or(true));
    // Impasto lighting parameters (affect styled source appearance!)
    h.write_bool(!layer.grid.impasto_tiles.is_empty());
    if let Some(imp) = m.impasto_light {
        h.write_bool(imp.enabled);
        h.write_f32(imp.depth);
        h.write_f32(imp.gloss);
        h.write_f32(imp.relief_contrast);
        h.write_f32(imp.light_azimuth);
        h.write_f32(imp.light_elevation);
    }
    h.finish()
}

// ============================================================================
// Instanced Tile Rendering (Raster / Vector / Frame / Text Layers)
// ============================================================================

/// Unified nearest-neighbor filter criterion shared identically across committed direct tiles,
/// active-layer raw base tiles, sparse masks, and live sparse stroke projection so strokes NEVER
/// snap from blurry to crisp on pen-up.
///
/// Below 100% zoom (or when physical scale `zoom * dpr < 1.0`), monochrome and screentone layers
/// use smooth pre-binarized area-averaged filtering instead of point sampling so thin 1-bit ink
/// lines and tonal boundaries do not pixelate, break, or shimmer when zoomed out. At >= 100% zoom
/// (and 1:1 exports via `force_nearest`), monochrome/screentone stay crisp 1-bit nearest-neighbor.
#[inline]
fn layer_uses_nearest(layer: &LayerNode, view: &FrameRenderView) -> bool {
    let (expr_mode, _, _, _) = resolve_expression_params(layer, view.color_mode);
    let tone_enabled = layer.meta.tone_enabled.unwrap_or(false);
    let crisp_1bit_zoom =
        view.camera.zoom >= 0.99 && (view.camera.zoom * view.dpr) >= 0.99;
    view.force_nearest
        || view.camera.zoom >= 4.0
        || (crisp_1bit_zoom && (expr_mode == 2 || tone_enabled))
}

/// Renders a layer's RAW tiles into `ActiveBase` with NO expression/tone/tint/mask/opacity
/// so `LIVE_STROKE_MERGE_WGSL` can combine raw base + live stroke BEFORE applying layer effects.
fn render_layer_raw_tiles(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    scissor: ScissorRect,
) {
    if scissor.is_empty() || layer.grid.tiles.is_empty() {
        return;
    }
    let (instances, missing_coords) = collect_visible_tile_instances(
        ctx.doc,
        layer,
        ctx.tile_pool,
        ctx.arenas,
        ctx.view,
        false,
    );
    if instances.is_empty() && missing_coords.is_empty() {
        return;
    }

    let (expr_mode, mono_thresh, _, _) = resolve_expression_params(layer, ctx.view.color_mode);
    let use_nearest_bool = layer_uses_nearest(layer, ctx.view);
    let use_nearest = u32::from(use_nearest_bool);
    // When zoomed out on a monochrome layer, pre-binarize source texels into black/white/transparent
    // BEFORE bilinear/supersampled filtering (keeping both black & white so `LIVE_STROKE_MERGE_WGSL`
    // can merge live ink smoothly and then apply `mono_express_black` / `mono_express_white`).
    let raw_expr_mode = if expr_mode == 2 && !use_nearest_bool { 2 } else { 0 };
    let is_lod0 = if ctx.view.lod == 0 { 1.0 } else { 0.0 };
    let uniforms = LayerTileUniforms {
        viewport_size_phys: [ctx.view.viewport_w as f32, ctx.view.viewport_h as f32],
        doc_size: [ctx.view.dimensions.width as f32, ctx.view.dimensions.height as f32],
        pan_css: [ctx.view.camera.pan_x, ctx.view.camera.pan_y],
        zoom: ctx.view.camera.zoom,
        rotation_rad: ctx.view.rot_rad,
        flip: ctx.view.flip,
        dpr: ctx.view.dpr,
        layer_opacity: 1.0,
        flags0: [0, 0, 0, 0],
        expr_flags: [raw_expr_mode, 1, 1, 0],
        tone_flags: [0, 0, 1, use_nearest],
        tone_params: [60.0, 0.0, ctx.view.dimensions.dpi.max(72) as f32, 0.4],
        layer_color_and_mono: [0.0, 0.0, 0.0, mono_thresh],
        layer_sub_color: [1.0, 1.0, 1.0, is_lod0],
        tone_ext: [0.0, 0.0, 1.0, 0.0],
        tone_ext_flags: [0, 0, 1, 0],
        tone_post: [0.0; 16],
    };
    let (fb_id, fb_view) = ctx.tone_maps.fallback.clone();
    let tone_views = ToneViews {
        cell: &fb_view,
        tex: &fb_view,
        ids: (fb_id, fb_id),
    };

    if !instances.is_empty() {
        draw_layer_tile_instances(
            ctx.device,
            ctx.queue,
            ctx.pipelines,
            ctx.arenas,
            ctx.targets,
            ctx.bg_cache.as_deref_mut(),
            ctx.tile_pool,
            encoder,
            &uniforms,
            &instances,
            dst,
            &ctx.targets.dummy_transparent_rgba16f_view,
            &ctx.targets.dummy_white_rgba16f_view,
            &ctx.targets.dummy_white_r8_view,
            &tone_views,
            Some((false, None, 0)),
            false,
            scissor,
        );
    }

    if !missing_coords.is_empty() {
        render_missing_tile_chunks(
            ctx,
            encoder,
            layer,
            missing_coords,
            &uniforms,
            &tone_views,
            dst,
            false,
            None,
            0,
            false,
            false,
            scissor,
        );
    }
}

/// Renders a decoupled `LayerType::PdfLinked` quad (`base` full-page + optional `lod`
/// viewport sub-rect) in exact document space, bypassing `SparseLayerGrid` and `GpuTilePool`.
#[allow(clippy::too_many_arguments)]
fn render_layer_quad(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    blend: BlendMode,
    eff_opacity: f32,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    if scissor.is_empty() || eff_opacity <= 0.001 {
        return;
    }
    let Some(quads) = ctx.doc.layer_quad(&layer.meta.id) else {
        return;
    };
    if quads.is_empty() {
        return;
    }

    let base_buf = quads.base.as_ref();
    let lod_buf = quads.lod.as_ref();

    ctx.quad_cache.sync_slot(
        ctx.device,
        ctx.queue,
        &ctx.doc.id,
        &layer.meta.id,
        LayerQuadSlot::Base,
        base_buf,
    );
    ctx.quad_cache.sync_slot(
        ctx.device,
        ctx.queue,
        &ctx.doc.id,
        &layer.meta.id,
        LayerQuadSlot::Lod,
        lod_buf,
    );

    let base_rect = base_buf.map(|b| b.doc_rect).unwrap_or([0.0; 4]);
    let lod_rect = lod_buf.map(|b| b.doc_rect).unwrap_or([0.0; 4]);
    let draw_rect = match (base_buf, lod_buf) {
        (Some(b), Some(l)) => {
            let min_x = b.doc_rect[0].min(l.doc_rect[0]);
            let min_y = b.doc_rect[1].min(l.doc_rect[1]);
            let max_x = (b.doc_rect[0] + b.doc_rect[2]).max(l.doc_rect[0] + l.doc_rect[2]);
            let max_y = (b.doc_rect[1] + b.doc_rect[3]).max(l.doc_rect[1] + l.doc_rect[3]);
            [min_x, min_y, (max_x - min_x).max(0.0), (max_y - min_y).max(0.0)]
        }
        (Some(b), None) => b.doc_rect,
        (None, Some(l)) => l.doc_rect,
        (None, None) => return,
    };
    if draw_rect[2] <= 0.0 || draw_rect[3] <= 0.0 {
        return;
    }

    let needs_backdrop = !source_atop && blend_mode_needs_backdrop(blend);
    if needs_backdrop {
        ctx.targets.ensure_backdrop_scratch(ctx.device);
        get_surface(ctx.targets, dst).copy_region_to(
            encoder,
            get_surface(ctx.targets, SurfaceId::BackdropScratch),
            scissor,
        );
    }

    let clip_mode = if source_atop {
        2u32
    } else {
        u32::from(outer_clip.is_some())
    };
    let uniforms = LayerQuadUniforms {
        viewport_size_phys: [ctx.view.viewport_w as f32, ctx.view.viewport_h as f32],
        doc_size: [ctx.view.dimensions.width as f32, ctx.view.dimensions.height as f32],
        pan_css: [ctx.view.camera.pan_x, ctx.view.camera.pan_y],
        zoom: ctx.view.camera.zoom,
        rotation_rad: ctx.view.rot_rad,
        flip: ctx.view.flip,
        dpr: ctx.view.dpr,
        opacity: eff_opacity.clamp(0.0, 1.0),
        draw_rect,
        base_rect,
        lod_rect,
        flags: [
            u32::from(base_buf.is_some()),
            u32::from(lod_buf.is_some()),
            blend_mode_to_code(blend),
            u32::from(needs_backdrop),
        ],
        flags2: [clip_mode, 0, 0, 0],
    };
    let u_off = ctx.arenas.push_uniform(ctx.device, ctx.queue, encoder, &uniforms);

    let (base_view, lod_view) = ctx.quad_cache.views_for(&ctx.doc.id, &layer.meta.id);
    let backdrop_view = if needs_backdrop {
        &get_surface(ctx.targets, SurfaceId::BackdropScratch).view
    } else {
        &ctx.targets.dummy_transparent_rgba16f_view
    };
    let clip_view = match outer_clip {
        Some(sid) if !source_atop => &get_surface(ctx.targets, sid).view,
        _ => &ctx.targets.dummy_white_rgba16f_view,
    };
    let bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("ink-comp-layer-quad-bg"),
        layout: &ctx.pipelines.layer_quad_bgl,
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &ctx.arenas.uniform_buf,
                    offset: 0,
                    size: NonZeroU64::new(std::mem::size_of::<LayerQuadUniforms>() as u64),
                }),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::TextureView(base_view),
            },
            wgpu::BindGroupEntry {
                binding: 2,
                resource: wgpu::BindingResource::TextureView(lod_view),
            },
            wgpu::BindGroupEntry {
                binding: 3,
                resource: wgpu::BindingResource::TextureView(backdrop_view),
            },
            wgpu::BindGroupEntry {
                binding: 4,
                resource: wgpu::BindingResource::TextureView(clip_view),
            },
            wgpu::BindGroupEntry {
                binding: 5,
                resource: wgpu::BindingResource::Sampler(&ctx.pipelines.linear_sampler),
            },
        ],
    });

    let pipeline = if source_atop {
        ctx.pipelines.get_layer_quad_atop(ctx.device)
    } else if blend == BlendMode::Normal || !needs_backdrop {
        ctx.pipelines.get_layer_quad_normal(ctx.device)
    } else {
        ctx.pipelines.get_layer_quad_blend(ctx.device)
    };

    let dst_view = &get_surface(ctx.targets, dst).view;
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-layer-quad-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: dst_view,
            resolve_target: None,
            depth_slice: None,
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
    // Match logical viewport dimensions on slack-allocated compositor targets so NDC
    // locks 1:1 to `layer_tile.rs` and ink strokes after any resize.
    pass.set_viewport(0.0, 0.0, ctx.view.viewport_w as f32, ctx.view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, &bg, &[u_off]);
    pass.draw(0..6, 0..1);
}

/// Draws all Continuous-Scroll neighbor ghost slots into `FinalScene` BELOW the active
/// compositing units. Each slot is one 6-vertex quad projected with the exact `layer_quad`
/// camera math, so ghosts lock 1:1 to live tiles at any World-Space offset (including rects
/// fully outside the active document). Slots whose projected AABB misses the viewport are
/// culled; with zero slots this is a single `is_empty()` guard => zero overhead.
#[allow(clippy::too_many_arguments)]
fn render_neighbor_ghosts(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    encoder: &mut wgpu::CommandEncoder,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    view: &FrameRenderView,
    doc: &Document,
    ghost_cache: &mut NeighborGhostGpuCache,
) {
    if doc.neighbor_slots.is_empty() {
        return;
    }

    // Sync GPU textures for every slot first (version-skip; uploads only on change).
    for slot in &doc.neighbor_slots {
        ghost_cache.sync_slot(
            device,
            queue,
            &doc.id,
            &slot.page_id,
            doc.neighbor_slot_texture(&slot.page_id),
        );
    }

    let vp_w_phys = view.viewport_w as f32;
    let vp_h_phys = view.viewport_h as f32;
    let doc_cx = view.dimensions.width as f32 * 0.5;
    let doc_cy = view.dimensions.height as f32 * 0.5;
    let cos_r = view.rot_rad.cos();
    let sin_r = view.rot_rad.sin();

    // Phase 1: cull + push all uniforms BEFORE opening the pass — `push_uniform` may
    // reallocate the staging buffer, and bind groups must reference the final buffer.
    let mut draws: Vec<(u32, String)> = Vec::new();
    for slot in &doc.neighbor_slots {
        if slot.opacity <= 0.001 {
            continue;
        }
        // Project the 4 World-rect corners with the exact layer_quad camera math.
        let mut min_x = f32::MAX;
        let mut min_y = f32::MAX;
        let mut max_x = f32::MIN;
        let mut max_y = f32::MIN;
        for &(cx, cy) in &[(0.0f32, 0.0f32), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)] {
            let doc_x = slot.world_rect[0] + cx * slot.world_rect[2];
            let doc_y = slot.world_rect[1] + cy * slot.world_rect[3];
            let centered_x = (doc_x - doc_cx) * view.flip[0];
            let centered_y = (doc_y - doc_cy) * view.flip[1];
            let rot_x = centered_x * cos_r - centered_y * sin_r;
            let rot_y = centered_x * sin_r + centered_y * cos_r;
            let sx = (view.camera.pan_x + rot_x * view.camera.zoom) * view.dpr;
            let sy = (view.camera.pan_y + rot_y * view.camera.zoom) * view.dpr;
            min_x = min_x.min(sx);
            min_y = min_y.min(sy);
            max_x = max_x.max(sx);
            max_y = max_y.max(sy);
        }
        if max_x < 0.0 || min_x > vp_w_phys || max_y < 0.0 || min_y > vp_h_phys {
            continue;
        }
        let has_texture = doc.neighbor_slot_texture(&slot.page_id).is_some();
        let uniforms = NeighborGhostUniforms {
            viewport_size_phys: [vp_w_phys, vp_h_phys],
            doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
            pan_css: [view.camera.pan_x, view.camera.pan_y],
            zoom: view.camera.zoom,
            rotation_rad: view.rot_rad,
            flip: view.flip,
            dpr: view.dpr,
            opacity: slot.opacity.clamp(0.0, 1.0),
            world_rect: slot.world_rect,
            backdrop_rgba: slot.backdrop_rgba,
            flags: [u32::from(has_texture), 0, 0, 0],
        };
        let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);
        draws.push((u_off, slot.page_id.clone()));
    }
    if draws.is_empty() {
        return;
    }

    // Phase 2: one batched pass; bind groups reference the (now stable) uniform buffer.
    let dst_view = &get_surface(targets, SurfaceId::FinalScene).view;
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-neighbor-ghost-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: dst_view,
            resolve_target: None,
            depth_slice: None,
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
    pass.set_viewport(0.0, 0.0, vp_w_phys, vp_h_phys, 0.0, 1.0);
    pass.set_pipeline(pipelines.get_neighbor_ghost(device));
    for (u_off, page_id) in &draws {
        let tex_view = ghost_cache.view_for(&doc.id, page_id);
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-neighbor-ghost-bg"),
            layout: &pipelines.neighbor_ghost_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<NeighborGhostUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(tex_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
            ],
        });
        pass.set_bind_group(0, &bg, &[*u_off]);
        pass.draw(0..6, 0..1);
    }
    drop(pass);
}

#[allow(clippy::too_many_arguments)]
fn render_raster_layer_tiles(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    blend: BlendMode,
    eff_opacity: f32,
    tint_override: Option<([f32; 3], [f32; 3])>,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    if eff_opacity <= 0.001 || scissor.is_empty() {
        return;
    }

    // In-stack Rgba16Float Transform / Tool Preview handling:
    // Renders replaced or additive previews at the target layer's exact Z-position with full
    // blend-mode, clipping-mask, layer-mask, adjustment, Value Check, CMYK & pixel-grid accuracy!
    if tint_override.is_none() {
        let mask_layer_id = if layer_has_active_mask(layer)
            && ctx
                .doc_mask_cache
                .get_cached_view(&ctx.doc.id, &layer.meta.id)
                .is_some()
        {
            Some(layer.meta.id.as_str())
        } else {
            None
        };

        if ctx
            .in_stack_overlays
            .as_ref()
            .is_some_and(|ov| ov.transform_effect_ids.contains(&layer.meta.id))
        {
            render_transform_preview_with_effects(
                ctx, encoder, layer, dst, blend, eff_opacity, outer_clip, source_atop, scissor,
            );
            return;
        }

        let is_transform_hidden = ctx.in_stack_overlays.as_ref().is_some_and(|ov| {
            ov.transform_hidden_ids
                .iter()
                .any(|id| id == &layer.meta.id)
        });
        if is_transform_hidden {
            let should_draw = ctx
                .in_stack_overlays
                .as_ref()
                .is_some_and(|ov| !ov.transform_drawn && ov.overlays.transform_engine.as_ref().is_some_and(|t| t.is_active()));
            if should_draw {
                ctx.targets.ensure_active_unit(ctx.device);
                clear_surface(
                    ctx.pipelines,
                    ctx.targets,
                    encoder,
                    SurfaceId::ActiveUnit,
                    scissor,
                );
                if let Some(ref mut ov) = ctx.in_stack_overlays {
                    if let Some(ref mut tf) = ov.overlays.transform_engine {
                        let aux_view = &get_surface(ctx.targets, SurfaceId::ActiveUnit).view;
                        tf.encode_preview(
                            ctx.device,
                            ctx.queue,
                            encoder,
                            &ctx.view.camera,
                            ctx.view.viewport_w,
                            ctx.view.viewport_h,
                            ctx.view.dpr,
                            aux_view,
                        );
                        ov.transform_drawn = true;
                    }
                }
                let hidden: Vec<String> = ctx
                    .in_stack_overlays
                    .iter()
                    .flat_map(|ov| ov.transform_hidden_ids.iter().cloned())
                    .collect();
                for id in &hidden {
                    draw_drafts_over_preview(ctx, encoder, id, scissor);
                }
                // `transform_engine` already multiplies layer.meta.opacity into its mesh alpha,
                // so only pass enclosing pass-through folder opacity here!
                let folder_op = (eff_opacity / layer.meta.opacity.max(0.001)).clamp(0.0, 1.0);
                blit_surface_onto(
                    ctx,
                    encoder,
                    SurfaceId::ActiveUnit,
                    dst,
                    blend,
                    folder_op,
                    mask_layer_id,
                    outer_clip,
                    source_atop,
                    scissor,
                );
            }
            return;
        }

        let is_tool_replaced = ctx.in_stack_overlays.as_ref().is_some_and(|ov| {
            ov.overlays.tool_preview.is_some_and(|tp| {
                tp.is_active()
                    && tp.replaced_layer_id.as_deref() == Some(layer.meta.id.as_str())
            })
        });
        if is_tool_replaced {
            let should_draw = ctx
                .in_stack_overlays
                .as_ref()
                .is_some_and(|ov| !ov.tool_preview_drawn);
            if should_draw {
                ctx.targets.ensure_active_unit(ctx.device);
                clear_surface(
                    ctx.pipelines,
                    ctx.targets,
                    encoder,
                    SurfaceId::ActiveUnit,
                    scissor,
                );
                if let Some(ref mut ov) = ctx.in_stack_overlays {
                    if let Some(tp) = ov.overlays.tool_preview {
                        let aux_view = &get_surface(ctx.targets, SurfaceId::ActiveUnit).view;
                        tp.encode(
                            ctx.queue,
                            encoder,
                            ctx.doc.dimensions.width.max(1),
                            ctx.doc.dimensions.height.max(1),
                            &ctx.view.camera,
                            ctx.view.viewport_w,
                            ctx.view.viewport_h,
                            ctx.view.dpr,
                            aux_view,
                        );
                        ov.tool_preview_drawn = true;
                    }
                }
                let folder_op = (eff_opacity / layer.meta.opacity.max(0.001)).clamp(0.0, 1.0);
                blit_surface_onto(
                    ctx,
                    encoder,
                    SurfaceId::ActiveUnit,
                    dst,
                    blend,
                    folder_op,
                    mask_layer_id,
                    outer_clip,
                    source_atop,
                    scissor,
                );
            }
            return;
        }

        let is_additive_tool_target = ctx.in_stack_overlays.as_ref().is_some_and(|ov| {
            !ov.tool_preview_drawn
                && ov
                    .overlays
                    .tool_preview
                    .is_some_and(|tp| tp.is_active() && tp.replaced_layer_id.is_none())
                && ctx.doc.active_layer_id.as_deref() == Some(layer.meta.id.as_str())
        });
        if is_additive_tool_target {
            if !layer.grid.tiles.is_empty() {
                render_raster_layer_tiles_inner(
                    ctx,
                    encoder,
                    layer,
                    dst,
                    blend,
                    eff_opacity,
                    tint_override,
                    outer_clip,
                    source_atop,
                    scissor,
                );
            }
            ctx.targets.ensure_active_unit(ctx.device);
            clear_surface(
                ctx.pipelines,
                ctx.targets,
                encoder,
                SurfaceId::ActiveUnit,
                scissor,
            );
            if let Some(ref mut ov) = ctx.in_stack_overlays {
                if let Some(tp) = ov.overlays.tool_preview {
                    let aux_view = &get_surface(ctx.targets, SurfaceId::ActiveUnit).view;
                    tp.encode(
                        ctx.queue,
                        encoder,
                        ctx.doc.dimensions.width.max(1),
                        ctx.doc.dimensions.height.max(1),
                        &ctx.view.camera,
                        ctx.view.viewport_w,
                        ctx.view.viewport_h,
                        ctx.view.dpr,
                        aux_view,
                    );
                    ov.tool_preview_drawn = true;
                }
            }
            blit_surface_onto(
                ctx,
                encoder,
                SurfaceId::ActiveUnit,
                dst,
                blend,
                eff_opacity,
                mask_layer_id,
                outer_clip,
                source_atop,
                scissor,
            );
            return;
        }
    }

    if tint_override.is_none()
        && ctx
            .remote_drafts
            .is_some_and(|rd| rd.layer_has_drafts(&layer.meta.id))
    {
        render_raster_layer_with_drafts(
            ctx,
            encoder,
            layer,
            dst,
            blend,
            eff_opacity,
            outer_clip,
            source_atop,
            scissor,
        );
        return;
    }

    if layer.grid.tiles.is_empty() {
        return;
    }

    render_raster_layer_tiles_inner(
        ctx,
        encoder,
        layer,
        dst,
        blend,
        eff_opacity,
        tint_override,
        outer_clip,
        source_atop,
        scissor,
    );
}

/// Draws collaborators' finished drafts over a transformed layer's preview, so remote strokes
/// stay visible while the tool holds the layer.
fn draw_drafts_over_preview(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer_id: &str,
    scissor: ScissorRect,
) {
    let Some(rd) = ctx.remote_drafts.filter(|rd| rd.layer_has_drafts(layer_id)) else {
        return;
    };
    let Some(meta) = ctx.doc.layer(layer_id).map(|l| &l.meta) else {
        return;
    };
    let (opacity, alpha_locked) = (meta.opacity, meta.alpha_locked.unwrap_or(false));
    let is_opaque = opacity > 0.999;
    let target = if is_opaque {
        SurfaceId::ActiveUnit
    } else {
        ctx.targets.ensure_remote_draft_layer(ctx.device);
        clear_surface(ctx.pipelines, ctx.targets, encoder, SurfaceId::RemoteDraftLayer, scissor);
        SurfaceId::RemoteDraftLayer
    };
    rd.encode_layer_drafts(
        encoder,
        layer_id,
        &get_surface(ctx.targets, target).view,
        ctx.view.viewport_w,
        ctx.view.viewport_h,
        (scissor.x, scissor.y, scissor.width, scissor.height),
        alpha_locked && is_opaque,
    );
    if !is_opaque {
        blit_surface_onto(
            ctx,
            encoder,
            SurfaceId::RemoteDraftLayer,
            SurfaceId::ActiveUnit,
            BlendMode::Normal,
            opacity,
            None,
            None,
            false,
            scissor,
        );
    }
}

/// A raster layer that shows collaborators' live strokes: its pixels are rendered (normal,
/// opacity 1) into `RemoteDraftLayer`, the drafts are composited on top in creation order
/// (source-over / source-atop when alpha-locked / destination-out for erasers), and the result
/// is blitted with the layer's blend mode, opacity, mask, clipping and source-atop — exactly
/// where the layer sits in the stack, so upper layers still cover the drafts.
#[allow(clippy::too_many_arguments)]
fn render_raster_layer_with_drafts(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    blend: BlendMode,
    eff_opacity: f32,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    let Some(rd) = ctx.remote_drafts else {
        return;
    };
    // The layer mask can be applied by the blit only when its viewport projection is cached;
    // otherwise it stays on the layer tiles (drafts unmasked).
    let mask_on_blit = layer_has_active_mask(layer)
        && ctx
            .doc_mask_cache
            .get_cached_view(&ctx.doc.id, &layer.meta.id)
            .is_some();
    ctx.targets.ensure_remote_draft_layer(ctx.device);
    clear_surface(
        ctx.pipelines,
        ctx.targets,
        encoder,
        SurfaceId::RemoteDraftLayer,
        scissor,
    );
    if !layer.grid.tiles.is_empty() {
        let prev = ctx.suppress_layer_mask;
        ctx.suppress_layer_mask = mask_on_blit;
        render_raster_layer_tiles_inner(
            ctx,
            encoder,
            layer,
            SurfaceId::RemoteDraftLayer,
            BlendMode::Normal,
            1.0,
            None,
            None,
            false,
            scissor,
        );
        ctx.suppress_layer_mask = prev;
    }
    rd.encode_layer_drafts(
        encoder,
        &layer.meta.id,
        &get_surface(ctx.targets, SurfaceId::RemoteDraftLayer).view,
        ctx.view.viewport_w,
        ctx.view.viewport_h,
        (scissor.x, scissor.y, scissor.width, scissor.height),
        layer.meta.alpha_locked.unwrap_or(false),
    );
    blit_surface_onto(
        ctx,
        encoder,
        SurfaceId::RemoteDraftLayer,
        dst,
        blend,
        eff_opacity,
        if mask_on_blit {
            Some(layer.meta.id.as_str())
        } else {
            None
        },
        outer_clip,
        source_atop,
        scissor,
    );
}

/// Renders a transformed layer that has tone, layer colour or expression colour: the layer
/// is first drawn raw into `ActiveBase`, then the transform preview (with effects) is encoded
/// on top via `encode_preview_layers`, remote drafts are composited, and the result is merged
/// with the live stroke pipeline before blitting to the destination.
#[allow(clippy::too_many_arguments)]
fn render_transform_preview_with_effects(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    blend: BlendMode,
    eff_opacity: f32,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    ctx.targets.ensure_active_base(ctx.device);
    ctx.targets.ensure_live_stroke(ctx.device);
    ctx.targets.ensure_active_unit(ctx.device);
    for surface in [SurfaceId::ActiveBase, SurfaceId::LiveStroke, SurfaceId::ActiveUnit] {
        clear_surface(ctx.pipelines, ctx.targets, encoder, surface, scissor);
    }

    let kept_in_place = ctx
        .in_stack_overlays
        .as_ref()
        .is_some_and(|ov| !ov.transform_hidden_ids.contains(&layer.meta.id));
    if kept_in_place {
        render_layer_raw_tiles(ctx, encoder, layer, SurfaceId::ActiveBase, scissor);
    }
    if let Some(ov) = ctx.in_stack_overlays.as_mut() {
        if let Some(tf) = ov.overlays.transform_engine.as_mut() {
            tf.encode_preview_layers(
                ctx.device,
                ctx.queue,
                encoder,
                &ctx.view.camera,
                ctx.view.viewport_w,
                ctx.view.viewport_h,
                ctx.view.dpr,
                &get_surface(ctx.targets, SurfaceId::ActiveBase).view,
                Some(&layer.meta.id),
            );
            ov.transform_drawn = true;
        }
    }
    if let Some(rd) = ctx.remote_drafts {
        rd.encode_layer_drafts(
            encoder,
            &layer.meta.id,
            &get_surface(ctx.targets, SurfaceId::ActiveBase).view,
            ctx.view.viewport_w,
            ctx.view.viewport_h,
            (scissor.x, scissor.y, scissor.width, scissor.height),
            layer.meta.alpha_locked.unwrap_or(false),
        );
    }

    merge_live_stroke_layer(
        ctx.device,
        ctx.queue,
        ctx.pipelines,
        ctx.arenas,
        ctx.targets,
        ctx.bg_cache.as_deref_mut(),
        ctx.doc_mask_cache,
        ctx.tone_maps,
        &ctx.doc.id,
        encoder,
        layer,
        LiveMergeParams {
            combine_mode: 0,
            is_eraser: false,
            is_bg_eraser: false,
            brush_opacity: 0.0,
            bg_color: [0.0; 3],
            pigment_strength: 0.0,
            unattenuated_layer_opacity: false,
        },
        None,
        0,
        ctx.view,
        scissor,
        None,
    );
    // The merge already applied the layer's own opacity, so only folder opacity is left.
    let folder_op = (eff_opacity / layer.meta.opacity.max(0.001)).clamp(0.0, 1.0);
    blit_surface_onto(
        ctx,
        encoder,
        SurfaceId::ActiveUnit,
        dst,
        blend,
        folder_op,
        None,
        outer_clip,
        source_atop,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn render_raster_layer_tiles_inner(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    blend: BlendMode,
    eff_opacity: f32,
    tint_override: Option<([f32; 3], [f32; 3])>,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {

    // Phase 5 Persistent Impasto Relief Lighting Pass (runs ONLY on layers with R16F height tiles!)
    let impasto_light = if tint_override.is_none() && !layer.grid.impasto_tiles.is_empty() {
        let cfg = layer.meta.impasto_light.unwrap_or_default();
        if cfg.enabled && cfg.depth > 0.001 && cfg.relief_contrast > 0.001 {
            Some(cfg)
        } else {
            None
        }
    } else {
        None
    };

    if let Some(imp_light) = impasto_light {
        ctx.targets.ensure_impasto_surfaces(ctx.device);
        clear_surface(
            ctx.pipelines,
            ctx.targets,
            encoder,
            SurfaceId::ImpastoColorScratch,
            scissor,
        );
        render_raster_layer_tiles_direct(
            ctx,
            encoder,
            layer,
            SurfaceId::ImpastoColorScratch,
            BlendMode::Normal,
            1.0,
            None,
            None,
            false,
            scissor,
        );
        let height_pad = (((13.0 * ctx.view.camera.zoom * ctx.view.dpr).ceil() as u32)
            .saturating_add(4))
            .clamp(22, ctx.view.viewport_w.max(ctx.view.viewport_h));
        let height_scissor = scissor.expand(height_pad, ctx.view.viewport_w, ctx.view.viewport_h);
        project_impasto_height_tiles(
            ctx.device,
            ctx.queue,
            ctx.pipelines,
            ctx.arenas,
            ctx.targets,
            ctx.bg_cache.as_deref_mut(),
            ctx.tile_pool,
            encoder,
            ctx.doc,
            layer,
            None,
            ctx.view,
            height_scissor,
        );
        run_impasto_lighting_pass(
            ctx.device,
            ctx.queue,
            ctx.pipelines,
            ctx.arenas,
            ctx.targets,
            ctx.bg_cache.as_deref_mut(),
            encoder,
            SurfaceId::ImpastoColorScratch,
            SurfaceId::ImpastoLitScratch,
            imp_light,
            ctx.view,
            scissor,
        );
        blit_surface_onto(
            ctx,
            encoder,
            SurfaceId::ImpastoLitScratch,
            dst,
            blend,
            eff_opacity,
            None,
            outer_clip,
            source_atop,
            scissor,
        );
        return;
    }

    render_raster_layer_tiles_direct(
        ctx,
        encoder,
        layer,
        dst,
        blend,
        eff_opacity,
        tint_override,
        outer_clip,
        source_atop,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn render_raster_layer_tiles_direct(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    blend: BlendMode,
    eff_opacity: f32,
    tint_override: Option<([f32; 3], [f32; 3])>,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    if eff_opacity <= 0.001 || scissor.is_empty() || layer.grid.tiles.is_empty() {
        return;
    }

    let has_mask = layer_has_active_mask(layer) && !ctx.suppress_layer_mask;
    let use_sparse_mask = has_mask && ctx.view.lod == 0;
    let mask_mode = if !has_mask {
        0u32
    } else if use_sparse_mask {
        1u32
    } else {
        2u32
    };

    let liquify_override = ctx
        .liquify_engine
        .and_then(|liq| liq.layer_override(&layer.meta.id));

    let (instances, missing_coords) = collect_visible_tile_instances(
        ctx.doc,
        layer,
        ctx.tile_pool,
        ctx.arenas,
        ctx.view,
        use_sparse_mask,
    );
    if instances.is_empty() && missing_coords.is_empty() && liquify_override.is_none() {
        return;
    }

    let needs_backdrop = blend_mode_needs_backdrop(blend);
    if needs_backdrop {
        ctx.targets.ensure_backdrop_scratch(ctx.device);
        get_surface(ctx.targets, dst).copy_region_to(
            encoder,
            get_surface(ctx.targets, SurfaceId::BackdropScratch),
            scissor,
        );
    }

    let (expr_mode, mono_thresh, mono_black, mono_white) =
        resolve_expression_params(layer, ctx.view.color_mode);
    let (tint_enabled, main_rgb, sub_rgb) = if let Some((m, s)) = tint_override {
        (true, m, s)
    } else if layer.meta.layer_color_enabled.unwrap_or(false) {
        (
            true,
            layer
                .meta
                .layer_color
                .as_deref()
                .map(|hex| hex_to_rgb_f32(hex, [0.29, 0.56, 0.89]))
                .unwrap_or([0.29, 0.56, 0.89]),
            layer
                .meta
                .layer_sub_color
                .as_deref()
                .map(|hex| hex_to_rgb_f32(hex, [1.0, 1.0, 1.0]))
                .unwrap_or([1.0, 1.0, 1.0]),
        )
    } else {
        (false, [0.0; 3], [1.0; 3])
    };

    let tone_enabled = layer.meta.tone_enabled.unwrap_or(false);
    let tone_gpu = resolve_layer_tone_gpu(ctx.tone_maps, ctx.device, ctx.queue, &layer.meta);
    if let Some(cache) = ctx.bg_cache.as_deref_mut() {
        for evicted_id in ctx.tone_maps.drain_evicted_ids() {
            cache.invalidate_tone_map_id(evicted_id);
        }
    }
    let tone_shape = tone_gpu.analytic_code;
    let tone_density_type = match layer.meta.tone_density_type.unwrap_or(ToneDensityType::Image) {
        ToneDensityType::Specified => 0u32,
        ToneDensityType::Image => 1u32,
    };
    let use_nearest = u32::from(layer_uses_nearest(layer, ctx.view));
    let is_lod0 = if ctx.view.lod == 0 { 1.0 } else { 0.0 };

    let tone_angle_deg = layer.meta.tone_angle.unwrap_or(45.0);
    let (tone_side_x, tone_side_y) = super::tone_maps::rational_basis(
        ctx.view.dimensions.dpi.max(72) as f32,
        layer.meta.tone_frequency.unwrap_or(60.0),
        tone_angle_deg,
    );

    let clip_mode = if source_atop {
        2u32
    } else {
        u32::from(outer_clip.is_some())
    };

    let uniforms = LayerTileUniforms {
        viewport_size_phys: [ctx.view.viewport_w as f32, ctx.view.viewport_h as f32],
        doc_size: [ctx.view.dimensions.width as f32, ctx.view.dimensions.height as f32],
        pan_css: [ctx.view.camera.pan_x, ctx.view.camera.pan_y],
        zoom: ctx.view.camera.zoom,
        rotation_rad: ctx.view.rot_rad,
        flip: ctx.view.flip,
        dpr: ctx.view.dpr,
        layer_opacity: eff_opacity,
        flags0: [
            blend_mode_to_code(blend),
            u32::from(needs_backdrop),
            clip_mode,
            mask_mode,
        ],
        expr_flags: [
            expr_mode,
            u32::from(mono_black),
            u32::from(mono_white),
            u32::from(tint_enabled),
        ],
        tone_flags: [
            u32::from(tone_enabled),
            tone_shape,
            tone_density_type,
            use_nearest,
        ],
        tone_params: [
            tone_side_x as f32,
            tone_side_y as f32,
            tone_angle_deg.to_radians(),
            (layer.meta.tone_density.unwrap_or(40.0) / 100.0).clamp(0.0, 1.0),
        ],
        layer_color_and_mono: [main_rgb[0], main_rgb[1], main_rgb[2], mono_thresh],
        layer_sub_color: [sub_rgb[0], sub_rgb[1], sub_rgb[2], is_lod0],
        tone_ext: tone_gpu.ext,
        tone_ext_flags: tone_gpu.ext_flags,
        tone_post: super::tone_maps::pack_posterize(layer.meta.tone_posterize.as_deref()),
    };
    let tone_views = ToneViews {
        cell: &tone_gpu.cell.1,
        tex: &tone_gpu.tex.1,
        ids: (tone_gpu.cell.0, tone_gpu.tex.0),
    };

    let backdrop_view = if needs_backdrop {
        &get_surface(ctx.targets, SurfaceId::BackdropScratch).view
    } else {
        &ctx.targets.dummy_transparent_rgba16f_view
    };
    let clip_view = outer_clip
        .map(|id| &get_surface(ctx.targets, id).view)
        .unwrap_or(&ctx.targets.dummy_white_rgba16f_view);
    let (doc_mask_view, doc_mask_view_id) = if mask_mode == 2 {
        ctx.doc_mask_cache
            .get_cached_view_with_id(&ctx.doc.id, &layer.meta.id)
            .unwrap_or((&ctx.targets.dummy_white_r8_view, 0))
    } else {
        (&ctx.targets.dummy_white_r8_view, 0)
    };

    let tile_bg_cache_key = Some((needs_backdrop, outer_clip, doc_mask_view_id));

    if let Some((warped_view, warped_map)) = liquify_override {
        // Draw untouched base tiles from GpuTilePool (excluding tiles overridden by live Liquify)
        let base_instances: Vec<TileInstanceGpu> = instances
            .into_iter()
            .filter(|inst| {
                let tx = (inst.tile_origin_doc[0] / TILE_SIZE as f32).round() as i32;
                let ty = (inst.tile_origin_doc[1] / TILE_SIZE as f32).round() as i32;
                !warped_map.contains_key(&TileCoord::new(tx, ty))
            })
            .collect();
        if !base_instances.is_empty() {
            draw_layer_tile_instances_with_atlas(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.arenas,
                ctx.targets,
                ctx.bg_cache.as_deref_mut(),
                tile_bg_cache_key.map(|(nb, oc, mid)| (ctx.tile_pool.atlas_id(), nb, oc, mid)),
                ctx.tile_pool.atlas_view(),
                ctx.tile_pool.mask_atlas_view(),
                encoder,
                &uniforms,
                &base_instances,
                dst,
                backdrop_view,
                clip_view,
                doc_mask_view,
                &tone_views,
                source_atop,
                scissor,
            );
        }
        if !missing_coords.is_empty() {
            let base_missing: Vec<TileCoord> = missing_coords
                .into_iter()
                .filter(|c| !warped_map.contains_key(c))
                .collect();
            if !base_missing.is_empty() {
                render_missing_tile_chunks(
                    ctx,
                    encoder,
                    layer,
                    base_missing,
                    &uniforms,
                    &tone_views,
                    dst,
                    needs_backdrop,
                    outer_clip,
                    mask_mode,
                    use_sparse_mask,
                    source_atop,
                    scissor,
                );
            }
        }

        let backdrop_view = if needs_backdrop {
            &get_surface(ctx.targets, SurfaceId::BackdropScratch).view
        } else {
            &ctx.targets.dummy_transparent_rgba16f_view
        };
        let clip_view = outer_clip
            .map(|id| &get_surface(ctx.targets, id).view)
            .unwrap_or(&ctx.targets.dummy_white_rgba16f_view);
        let (doc_mask_view, _) = if mask_mode == 2 {
            ctx.doc_mask_cache
                .get_cached_view_with_id(&ctx.doc.id, &layer.meta.id)
                .unwrap_or((&ctx.targets.dummy_white_r8_view, 0))
        } else {
            (&ctx.targets.dummy_white_r8_view, 0)
        };

        // Draw live warped RG16F-displaced tiles directly in-stack with full blend modes/masks/clipping!
        let mask_default = layer.grid.mask_default_value as f32 / 255.0;
        let doc_key = ctx.tile_pool.intern_doc(&ctx.doc.id);
        let layer_key = ctx.tile_pool.intern_layer(&layer.meta.id);
        let warped_instances: Vec<TileInstanceGpu> = warped_map
            .iter()
            .map(|(&coord, &slot)| {
                let mask_slice = if use_sparse_mask {
                    ctx.tile_pool
                        .get_mask_slot(&GpuTileKey {
                            doc_id: doc_key,
                            layer_id: layer_key,
                            lod: 0,
                            coord,
                        })
                        .map(|s| s as i32)
                        .unwrap_or(-1)
                } else {
                    -1
                };
                let lookup_warped = |dx: i32, dy: i32| -> i32 {
                    warped_map
                        .get(&TileCoord::new(coord.tx + dx, coord.ty + dy))
                        .map(|&s| s as i32)
                        .unwrap_or(-2)
                };
                TileInstanceGpu {
                    tile_origin_doc: [
                        (coord.tx * TILE_SIZE as i32) as f32,
                        (coord.ty * TILE_SIZE as i32) as f32,
                    ],
                    tile_size_doc: [TILE_SIZE as f32, TILE_SIZE as f32],
                    atlas_slice: slot as i32,
                    mask_slice,
                    mask_default,
                    _pad: 0.0,
                    neighbors_cardinal: [
                        lookup_warped(-1, 0),
                        lookup_warped(1, 0),
                        lookup_warped(0, -1),
                        lookup_warped(0, 1),
                    ],
                    neighbors_diag: [
                        lookup_warped(-1, -1),
                        lookup_warped(1, -1),
                        lookup_warped(-1, 1),
                        lookup_warped(1, 1),
                    ],
                    mask_neighbors_cardinal: [-2; 4],
                    mask_neighbors_diag: [-2; 4],
                }
            })
            .collect();
        if !warped_instances.is_empty() {
            draw_layer_tile_instances_with_atlas(
                ctx.device,
                ctx.queue,
                ctx.pipelines,
                ctx.arenas,
                ctx.targets,
                None,
                None,
                warped_view,
                ctx.tile_pool.mask_atlas_view(),
                encoder,
                &uniforms,
                &warped_instances,
                dst,
                backdrop_view,
                clip_view,
                doc_mask_view,
                &tone_views,
                source_atop,
                scissor,
            );
        }
        return;
    }

    if !instances.is_empty() {
        draw_layer_tile_instances(
            ctx.device,
            ctx.queue,
            ctx.pipelines,
            ctx.arenas,
            ctx.targets,
            ctx.bg_cache.as_deref_mut(),
            ctx.tile_pool,
            encoder,
            &uniforms,
            &instances,
            dst,
            backdrop_view,
            clip_view,
            doc_mask_view,
            &tone_views,
            tile_bg_cache_key,
            source_atop,
            scissor,
        );
    }

    if !missing_coords.is_empty() {
        render_missing_tile_chunks(
            ctx,
            encoder,
            layer,
            missing_coords,
            &uniforms,
            &tone_views,
            dst,
            needs_backdrop,
            outer_clip,
            mask_mode,
            use_sparse_mask,
            source_atop,
            scissor,
        );
    }
}

/// Zero-drop chunked fallback renderer for visible tiles that were evicted or could not stay
/// resident simultaneously in `GpuTilePool` (e.g., an extreme multi-layer rotated frame or a
/// low-VRAM / constrained tile pool).
///
/// Only invoked when `missing_coords` is non-empty, so normal frames pay zero overhead.
/// Before overwriting any atlas slot, submits the current `encoder` via
/// `FrameArenas::flush_and_submit` so all previously encoded draw calls finish reading
/// their old slots first, then uploads & draws each spatial chunk cleanly into `dst`.
#[allow(clippy::too_many_arguments)]
fn render_missing_tile_chunks(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    mut missing_coords: Vec<TileCoord>,
    uniforms: &LayerTileUniforms,
    tone_views: &ToneViews<'_>,
    dst: SurfaceId,
    needs_backdrop: bool,
    outer_clip: Option<SurfaceId>,
    mask_mode: u32,
    use_sparse_mask: bool,
    source_atop: bool,
    scissor: ScissorRect,
) {
    if missing_coords.is_empty() || scissor.is_empty() {
        return;
    }

    // Sort in row-major order so spatially adjacent tiles share a chunk and keep
    // seamless cross-tile bilinear neighbors resident whenever possible.
    missing_coords.sort_unstable_by_key(|c| (c.ty, c.tx));

    let doc_key = ctx.tile_pool.intern_doc(&ctx.doc.id);
    let layer_key = ctx.tile_pool.intern_layer(&layer.meta.id);
    let scale = 1i32 << ctx.view.lod;
    let span = TILE_SIZE as i32 * scale;
    let max_doc_tx = (ctx.doc.dimensions.width.max(1) as i32 - 1).div_euclid(span);
    let max_doc_ty = (ctx.doc.dimensions.height.max(1) as i32 - 1).div_euclid(span);
    let mask_default = layer.grid.mask_default_value as f32 / 255.0;

    let mut offset = 0usize;
    while offset < missing_coords.len() {
        // 1. Submit all previously encoded draws BEFORE overwriting any pool slots!
        let old = std::mem::replace(
            encoder,
            ctx.device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-compositor-encoder-chunk"),
                }),
        );
        *encoder = ctx.arenas.flush_and_submit(ctx.device, ctx.queue, old);
        ctx.tile_pool.unpin_all_pinned();

        let color_cap = ctx.tile_pool.capacity() as usize;
        let chunk_cap = if ctx.view.lod == 0 {
            let mut cap = color_cap.saturating_sub(2).max(1);
            if use_sparse_mask {
                cap = cap.min((ctx.tile_pool.mask_capacity() as usize).saturating_sub(2).max(1));
            }
            cap
        } else {
            // Leave headroom for recursive LOD child generation so chunk slots never evict each other.
            (color_cap / 2).max(1)
        };
        let end = (offset + chunk_cap).min(missing_coords.len());
        let chunk = &missing_coords[offset..end];
        offset = end;

        // 2. Upload & pin all tiles (and sparse mask tiles) needed for this chunk.
        let mut chunk_slots: HashMap<TileCoord, i32> = HashMap::with_capacity(chunk.len());
        let mut chunk_entries: Vec<(TileCoord, i32, i32)> = Vec::with_capacity(chunk.len());

        if ctx.view.lod == 0 {
            for &coord in chunk {
                let Some(tile) = layer.grid.tiles.get(&coord) else {
                    continue;
                };
                let atlas_slice = if let Some(solid_16f) = tile.solid_rgba16f() {
                    let s = ctx
                        .tile_pool
                        .ensure_solid_color_slot_growable(ctx.device, ctx.queue, solid_16f);
                    ctx.tile_pool.pin_slot(s);
                    s as i32
                } else {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: 0,
                        coord,
                    };
                    let Ok(s) = ctx.tile_pool.ensure_tile_uploaded_growable(
                        ctx.device,
                        ctx.queue,
                        key,
                        tile,
                        ctx.scratch,
                    ) else {
                        continue;
                    };
                    ctx.tile_pool.pin_slot(s);
                    s as i32
                };

                let mask_slice = if use_sparse_mask {
                    if let Some(mask_tile) = layer.grid.mask_tiles.get(&coord) {
                        let mkey = GpuTileKey {
                            doc_id: doc_key,
                            layer_id: layer_key,
                            lod: 0,
                            coord,
                        };
                        match ctx.tile_pool.ensure_mask_uploaded(
                            ctx.device,
                            ctx.queue,
                            mkey,
                            mask_tile,
                            ctx.scratch,
                        ) {
                            Ok(ms) => {
                                ctx.tile_pool.pin_mask_slot(ms);
                                ms as i32
                            }
                            Err(_) => {
                                if mask_default <= 0.001 {
                                    continue;
                                }
                                -1
                            }
                        }
                    } else if mask_default <= 0.001 {
                        continue;
                    } else {
                        -1
                    }
                } else {
                    -1
                };

                chunk_slots.insert(coord, atlas_slice);
                chunk_entries.push((coord, atlas_slice, mask_slice));
            }
        } else {
            let mono_thresh = layer_mono_mipmap_threshold(layer, ctx.view.color_mode);
            let chunk_solids: Vec<(TileCoord, Option<[u16; 4]>)> = {
                let summary = ctx.arenas.get_or_build_lod_summary(
                    doc_key,
                    layer_key,
                    layer,
                    ctx.view.lod,
                    ctx.doc.dimensions.width,
                    ctx.doc.dimensions.height,
                    mono_thresh,
                );
                chunk
                    .iter()
                    .filter_map(|&pcoord| summary.parents.get(&pcoord).map(|&s| (pcoord, s)))
                    .collect()
            };
            for (pcoord, solid_opt) in chunk_solids {
                let atlas_slice = if let Some(solid_16f) = solid_opt {
                    let s = ctx
                        .tile_pool
                        .ensure_solid_color_slot_growable(ctx.device, ctx.queue, solid_16f);
                    ctx.tile_pool.pin_slot(s);
                    s as i32
                } else {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: ctx.view.lod,
                        coord: pcoord,
                    };
                    let Some(s) = ctx.tile_pool.get_slot(&key).or_else(|| {
                        ensure_lod_tile_recursive(
                            ctx.device,
                            ctx.queue,
                            ctx.tile_pool,
                            &ctx.doc.id,
                            layer,
                            ctx.doc.dimensions.width,
                            ctx.doc.dimensions.height,
                            ctx.view.lod,
                            pcoord,
                            mono_thresh,
                            ctx.scratch,
                        )
                    }) else {
                        continue;
                    };
                    ctx.tile_pool.pin_slot(s);
                    s as i32
                };
                chunk_slots.insert(pcoord, atlas_slice);
                chunk_entries.push((pcoord, atlas_slice, -1));
            }
        }

        if chunk_entries.is_empty() {
            continue;
        }

        // 3. Protect this chunk's slots as in-flight for the newly created encoder, then build & draw.
        ctx.tile_pool.begin_frame_in_flight();
        for &(_, atlas_slice, _) in &chunk_entries {
            if atlas_slice >= 0 {
                ctx.tile_pool.pin_slot(atlas_slice as u32);
            }
        }

        let mut chunk_instances = Vec::with_capacity(chunk_entries.len());
        if ctx.view.lod == 0 {
            let lookup_neighbor = |pool: &mut GpuTilePool, tx: i32, ty: i32| -> i32 {
                if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
                    return -2;
                }
                let nc = TileCoord::new(tx, ty);
                if let Some(&s) = chunk_slots.get(&nc) {
                    return s;
                }
                match layer.grid.tiles.get(&nc) {
                    None => -1,
                    Some(tile) => {
                        if let Some(solid_16f) = tile.solid_rgba16f() {
                            pool.get_solid_color_slot(solid_16f)
                                .map(|s| s as i32)
                                .unwrap_or(-2)
                        } else {
                            pool.get_slot(&GpuTileKey {
                                doc_id: doc_key,
                                layer_id: layer_key,
                                lod: 0,
                                coord: nc,
                            })
                            .map(|s| s as i32)
                            .unwrap_or(-2)
                        }
                    }
                }
            };
            let lookup_mask_neighbor = |pool: &mut GpuTilePool, tx: i32, ty: i32| -> i32 {
                if !use_sparse_mask {
                    return -1;
                }
                if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
                    return -2;
                }
                let nc = TileCoord::new(tx, ty);
                if !layer.grid.mask_tiles.contains_key(&nc) {
                    return -1;
                }
                pool.get_mask_slot(&GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord: nc,
                })
                .map(|s| s as i32)
                .unwrap_or(-2)
            };

            for &(coord, atlas_slice, mask_slice) in &chunk_entries {
                chunk_instances.push(TileInstanceGpu {
                    tile_origin_doc: [(coord.tx * span) as f32, (coord.ty * span) as f32],
                    tile_size_doc: [span as f32, span as f32],
                    atlas_slice,
                    mask_slice,
                    mask_default,
                    _pad: 0.0,
                    neighbors_cardinal: [
                        lookup_neighbor(ctx.tile_pool, coord.tx - 1, coord.ty),
                        lookup_neighbor(ctx.tile_pool, coord.tx + 1, coord.ty),
                        lookup_neighbor(ctx.tile_pool, coord.tx, coord.ty - 1),
                        lookup_neighbor(ctx.tile_pool, coord.tx, coord.ty + 1),
                    ],
                    neighbors_diag: [
                        lookup_neighbor(ctx.tile_pool, coord.tx - 1, coord.ty - 1),
                        lookup_neighbor(ctx.tile_pool, coord.tx + 1, coord.ty - 1),
                        lookup_neighbor(ctx.tile_pool, coord.tx - 1, coord.ty + 1),
                        lookup_neighbor(ctx.tile_pool, coord.tx + 1, coord.ty + 1),
                    ],
                    mask_neighbors_cardinal: [
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx - 1, coord.ty),
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx + 1, coord.ty),
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx, coord.ty - 1),
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx, coord.ty + 1),
                    ],
                    mask_neighbors_diag: [
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx - 1, coord.ty - 1),
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx + 1, coord.ty - 1),
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx - 1, coord.ty + 1),
                        lookup_mask_neighbor(ctx.tile_pool, coord.tx + 1, coord.ty + 1),
                    ],
                });
            }
        } else {
            let mono_thresh = layer_mono_mipmap_threshold(layer, ctx.view.color_mode);
            let summary = ctx.arenas.get_or_build_lod_summary(
                doc_key,
                layer_key,
                layer,
                ctx.view.lod,
                ctx.doc.dimensions.width,
                ctx.doc.dimensions.height,
                mono_thresh,
            );
            let mut lookup_neighbor = |tx: i32, ty: i32| -> i32 {
                if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
                    return -2;
                }
                let nc = TileCoord::new(tx, ty);
                if let Some(&s) = chunk_slots.get(&nc) {
                    return s;
                }
                let Some(&solid_opt) = summary.parents.get(&nc) else {
                    return -1;
                };
                if let Some(solid_16f) = solid_opt {
                    ctx.tile_pool
                        .get_solid_color_slot(solid_16f)
                        .map(|s| s as i32)
                        .unwrap_or(-2)
                } else {
                    ctx.tile_pool
                        .get_slot(&GpuTileKey {
                            doc_id: doc_key,
                            layer_id: layer_key,
                            lod: ctx.view.lod,
                            coord: nc,
                        })
                        .map(|s| s as i32)
                        .unwrap_or(-2)
                }
            };
            for &(pcoord, atlas_slice, _) in &chunk_entries {
                chunk_instances.push(TileInstanceGpu {
                    tile_origin_doc: [(pcoord.tx * span) as f32, (pcoord.ty * span) as f32],
                    tile_size_doc: [span as f32, span as f32],
                    atlas_slice,
                    mask_slice: -1,
                    mask_default: 1.0,
                    _pad: 0.0,
                    neighbors_cardinal: [
                        lookup_neighbor(pcoord.tx - 1, pcoord.ty),
                        lookup_neighbor(pcoord.tx + 1, pcoord.ty),
                        lookup_neighbor(pcoord.tx, pcoord.ty - 1),
                        lookup_neighbor(pcoord.tx, pcoord.ty + 1),
                    ],
                    neighbors_diag: [
                        lookup_neighbor(pcoord.tx - 1, pcoord.ty - 1),
                        lookup_neighbor(pcoord.tx + 1, pcoord.ty - 1),
                        lookup_neighbor(pcoord.tx - 1, pcoord.ty + 1),
                        lookup_neighbor(pcoord.tx + 1, pcoord.ty + 1),
                    ],
                    mask_neighbors_cardinal: [-1; 4],
                    mask_neighbors_diag: [-1; 4],
                });
            }
        }

        let backdrop_view = if needs_backdrop {
            &get_surface(ctx.targets, SurfaceId::BackdropScratch).view
        } else {
            &ctx.targets.dummy_transparent_rgba16f_view
        };
        let clip_view = outer_clip
            .map(|id| &get_surface(ctx.targets, id).view)
            .unwrap_or(&ctx.targets.dummy_white_rgba16f_view);
        let (doc_mask_view, doc_mask_view_id) = if mask_mode == 2 {
            ctx.doc_mask_cache
                .get_cached_view_with_id(&ctx.doc.id, &layer.meta.id)
                .unwrap_or((&ctx.targets.dummy_white_r8_view, 0))
        } else {
            (&ctx.targets.dummy_white_r8_view, 0)
        };
        let tile_bg_cache_key = Some((needs_backdrop, outer_clip, doc_mask_view_id));

        draw_layer_tile_instances(
            ctx.device,
            ctx.queue,
            ctx.pipelines,
            ctx.arenas,
            ctx.targets,
            ctx.bg_cache.as_deref_mut(),
            ctx.tile_pool,
            encoder,
            uniforms,
            &chunk_instances,
            dst,
            backdrop_view,
            clip_view,
            doc_mask_view,
            &tone_views,
            tile_bg_cache_key,
            source_atop,
            scissor,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_layer_tile_instances(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    tile_pool: &GpuTilePool,
    encoder: &mut wgpu::CommandEncoder,
    uniforms: &LayerTileUniforms,
    instances: &[TileInstanceGpu],
    dst: SurfaceId,
    backdrop_view: &wgpu::TextureView,
    clip_view: &wgpu::TextureView,
    doc_mask_view: &wgpu::TextureView,
    tone_views: &ToneViews<'_>,
    cache_key: Option<(bool, Option<SurfaceId>, u64)>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    draw_layer_tile_instances_with_atlas(
        device,
        queue,
        pipelines,
        arenas,
        targets,
        bg_cache,
        cache_key.map(|(nb, oc, mid)| (tile_pool.atlas_id(), nb, oc, mid)),
        tile_pool.atlas_view(),
        tile_pool.mask_atlas_view(),
        encoder,
        uniforms,
        instances,
        dst,
        backdrop_view,
        clip_view,
        doc_mask_view,
        tone_views,
        source_atop,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn draw_layer_tile_instances_with_atlas(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    cache_key: Option<(u64, bool, Option<SurfaceId>, u64)>,
    atlas_view: &wgpu::TextureView,
    mask_atlas_view: &wgpu::TextureView,
    encoder: &mut wgpu::CommandEncoder,
    uniforms: &LayerTileUniforms,
    instances: &[TileInstanceGpu],
    dst: SurfaceId,
    backdrop_view: &wgpu::TextureView,
    clip_view: &wgpu::TextureView,
    doc_mask_view: &wgpu::TextureView,
    tone_views: &ToneViews<'_>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    arenas.ensure_capacity(
        device,
        queue,
        encoder,
        std::mem::size_of::<LayerTileUniforms>(),
        std::mem::size_of_val(instances),
        0,
        0,
    );
    let u_off = arenas.push_uniform(device, queue, encoder, uniforms);
    let (i_start, i_end) = arenas.push_tile_instances(device, queue, encoder, instances);

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-layer-tile-bg"),
            layout: &pipelines.layer_tile_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<LayerTileUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(atlas_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(mask_atlas_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(backdrop_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::TextureView(clip_view),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(doc_mask_view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(tone_views.cell),
                },
                wgpu::BindGroupEntry {
                    binding: 8,
                    resource: wgpu::BindingResource::TextureView(tone_views.tex),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup =
        if let (Some(cache), Some((atlas_id, nb, oc, mid))) = (bg_cache, cache_key) {
            if cache.layer_tile_atlas_id != atlas_id {
                cache.layer_tile_bgs.clear();
                cache.layer_tile_atlas_id = atlas_id;
            }
            cache
                .layer_tile_bgs
                .get_or_insert_with((nb, oc, mid, tone_views.ids.0, tone_views.ids.1), make_bg)
        } else {
            owned_bg = make_bg();
            &owned_bg
        };

    let dst_surf = get_surface(targets, dst);
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-layer-tile-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &dst_surf.view,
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
    pass.set_viewport(
        0.0,
        0.0,
        uniforms.viewport_size_phys[0],
        uniforms.viewport_size_phys[1],
        0.0,
        1.0,
    );
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    let needs_full_shader = uniforms.tone_flags[0] != 0
        || (uniforms.flags0[1] != 0 && uniforms.flags0[0] != 0 && uniforms.flags0[0] != 12);
    let layer_tile_pipe = if source_atop {
        pipelines.get_layer_tile_atop(device)
    } else if needs_full_shader {
        pipelines.get_layer_tile_blend(device)
    } else {
        &pipelines.layer_tile_normal
    };
    pass.set_pipeline(layer_tile_pipe);
    pass.set_bind_group(0, bg, &[u_off]);
    pass.set_vertex_buffer(0, arenas.tile_inst_buf.slice(i_start..i_end));
    pass.draw(0..6, 0..instances.len() as u32);
}

fn collect_visible_tile_instances(
    doc: &Document,
    layer: &LayerNode,
    tile_pool: &mut GpuTilePool,
    arenas: &mut FrameArenas,
    view: &FrameRenderView,
    use_sparse_mask: bool,
) -> (Vec<TileInstanceGpu>, Vec<TileCoord>) {
    if layer.grid.tiles.is_empty() || view.frustum.is_empty() {
        return (Vec::new(), Vec::new());
    }

    let scale = 1i32 << view.lod;
    let span = TILE_SIZE as i32 * scale;
    let min_tx = view.frustum.min_x.div_euclid(span);
    let max_tx = (view.frustum.max_x - 1).div_euclid(span);
    let min_ty = view.frustum.min_y.div_euclid(span);
    let max_ty = (view.frustum.max_y - 1).div_euclid(span);

    let mut instances = Vec::new();
    let mut missing_coords = Vec::new();
    let doc_key = tile_pool.intern_doc(&doc.id);
    let layer_key = tile_pool.intern_layer(&layer.meta.id);

    let max_doc_tx = (doc.dimensions.width.max(1) as i32 - 1).div_euclid(span);
    let max_doc_ty = (doc.dimensions.height.max(1) as i32 - 1).div_euclid(span);

    let mut visible_slots = std::mem::take(&mut arenas.scratch_visible_slots);
    visible_slots.clear();

    if view.lod == 0 {
        let mask_default = layer.grid.mask_default_value as f32 / 255.0;
        let mut visible_entries = std::mem::take(&mut arenas.scratch_visible_entries);
        visible_entries.clear();
        let frustum_tiles = (max_tx - min_tx + 1).max(0) as u64
            * (max_ty - min_ty + 1).max(0) as u64;
        let use_grid_probe = frustum_tiles <= layer.grid.tiles.len() as u64;
        let mut handle_tile = |coord: TileCoord, tile: &crate::tiles::TileData| {
            let atlas_slice = if let Some(solid_16f) = tile.solid_rgba16f() {
                let Some(s) = tile_pool.get_solid_color_slot(solid_16f) else {
                    missing_coords.push(coord);
                    return;
                };
                s as i32
            } else {
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                let Some(s) = tile_pool.get_slot(&key) else {
                    missing_coords.push(coord);
                    return;
                };
                s as i32
            };
            let mask_slice = if use_sparse_mask {
                let mkey = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                match tile_pool.get_mask_slot(&mkey) {
                    Some(ms) => ms as i32,
                    None => {
                        if layer.grid.mask_tiles.contains_key(&coord) {
                            missing_coords.push(coord);
                            return;
                        }
                        if mask_default <= 0.001 {
                            return;
                        }
                        -1
                    }
                }
            } else {
                -1
            };
            visible_slots.insert(coord, atlas_slice);
            visible_entries.push((coord, atlas_slice, mask_slice));
        };
        if use_grid_probe {
            for ty in min_ty..=max_ty {
                for tx in min_tx..=max_tx {
                    if !view.is_tile_visible(tx, ty, span, 0) {
                        continue;
                    }
                    let coord = TileCoord::new(tx, ty);
                    if let Some(tile) = layer.grid.tiles.get(&coord) {
                        handle_tile(coord, tile);
                    }
                }
            }
        } else {
            for (&coord, tile) in &layer.grid.tiles {
                if coord.tx < min_tx
                    || coord.tx > max_tx
                    || coord.ty < min_ty
                    || coord.ty > max_ty
                    || !view.is_tile_visible(coord.tx, coord.ty, span, 0)
                {
                    continue;
                }
                handle_tile(coord, tile);
            }
        }

        let lookup_neighbor = |pool: &mut GpuTilePool, tx: i32, ty: i32| -> i32 {
            if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
                return -2;
            }
            let nc = TileCoord::new(tx, ty);
            if let Some(&s) = visible_slots.get(&nc) {
                return s;
            }
            match layer.grid.tiles.get(&nc) {
                None => -1,
                Some(tile) => {
                    if let Some(solid_16f) = tile.solid_rgba16f() {
                        pool.get_solid_color_slot(solid_16f)
                            .map(|s| s as i32)
                            .unwrap_or(-2)
                    } else {
                        pool.get_slot(&GpuTileKey {
                            doc_id: doc_key,
                            layer_id: layer_key,
                            lod: 0,
                            coord: nc,
                        })
                        .map(|s| s as i32)
                        .unwrap_or(-2)
                    }
                }
            }
        };

        let lookup_mask_neighbor = |pool: &mut GpuTilePool, tx: i32, ty: i32| -> i32 {
            if !use_sparse_mask {
                return -1;
            }
            if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
                return -2;
            }
            let nc = TileCoord::new(tx, ty);
            if !layer.grid.mask_tiles.contains_key(&nc) {
                return -1;
            }
            pool.get_mask_slot(&GpuTileKey {
                doc_id: doc_key,
                layer_id: layer_key,
                lod: 0,
                coord: nc,
            })
            .map(|s| s as i32)
            .unwrap_or(-2)
        };

        instances.reserve(visible_entries.len());
        for &(coord, atlas_slice, mask_slice) in &visible_entries {
            instances.push(TileInstanceGpu {
                tile_origin_doc: [(coord.tx * span) as f32, (coord.ty * span) as f32],
                tile_size_doc: [span as f32, span as f32],
                atlas_slice,
                mask_slice,
                mask_default,
                _pad: 0.0,
                neighbors_cardinal: [
                    lookup_neighbor(tile_pool, coord.tx - 1, coord.ty),
                    lookup_neighbor(tile_pool, coord.tx + 1, coord.ty),
                    lookup_neighbor(tile_pool, coord.tx, coord.ty - 1),
                    lookup_neighbor(tile_pool, coord.tx, coord.ty + 1),
                ],
                neighbors_diag: [
                    lookup_neighbor(tile_pool, coord.tx - 1, coord.ty - 1),
                    lookup_neighbor(tile_pool, coord.tx + 1, coord.ty - 1),
                    lookup_neighbor(tile_pool, coord.tx - 1, coord.ty + 1),
                    lookup_neighbor(tile_pool, coord.tx + 1, coord.ty + 1),
                ],
                mask_neighbors_cardinal: [
                    lookup_mask_neighbor(tile_pool, coord.tx - 1, coord.ty),
                    lookup_mask_neighbor(tile_pool, coord.tx + 1, coord.ty),
                    lookup_mask_neighbor(tile_pool, coord.tx, coord.ty - 1),
                    lookup_mask_neighbor(tile_pool, coord.tx, coord.ty + 1),
                ],
                mask_neighbors_diag: [
                    lookup_mask_neighbor(tile_pool, coord.tx - 1, coord.ty - 1),
                    lookup_mask_neighbor(tile_pool, coord.tx + 1, coord.ty - 1),
                    lookup_mask_neighbor(tile_pool, coord.tx - 1, coord.ty + 1),
                    lookup_mask_neighbor(tile_pool, coord.tx + 1, coord.ty + 1),
                ],
            });
        }
        arenas.scratch_visible_entries = visible_entries;
    } else {
        // O(1) lookup via cached LOD parent summary (zero tile scans & zero 64x neighbor probes!)
        let mono_thresh = layer_mono_mipmap_threshold(layer, view.color_mode);
        let summary = arenas.get_or_build_lod_summary(
            doc_key,
            layer_key,
            layer,
            view.lod,
            doc.dimensions.width,
            doc.dimensions.height,
            mono_thresh,
        );
        for (&pcoord, &solid_opt) in &summary.parents {
            if pcoord.tx < min_tx
                || pcoord.tx > max_tx
                || pcoord.ty < min_ty
                || pcoord.ty > max_ty
                || !view.is_tile_visible(pcoord.tx, pcoord.ty, span, 0)
            {
                continue;
            }
            let atlas_slice = if let Some(solid_16f) = solid_opt {
                let Some(s) = tile_pool.get_solid_color_slot(solid_16f) else {
                    missing_coords.push(pcoord);
                    continue;
                };
                s as i32
            } else {
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: view.lod,
                    coord: pcoord,
                };
                let Some(s) = tile_pool.get_slot(&key) else {
                    missing_coords.push(pcoord);
                    continue;
                };
                s as i32
            };
            visible_slots.insert(pcoord, atlas_slice);
        }

        let mut lookup_neighbor = |tx: i32, ty: i32| -> i32 {
            if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
                return -2;
            }
            let nc = TileCoord::new(tx, ty);
            if let Some(&s) = visible_slots.get(&nc) {
                return s;
            }
            let Some(&solid_opt) = summary.parents.get(&nc) else {
                return -1;
            };
            if let Some(solid_16f) = solid_opt {
                tile_pool
                    .get_solid_color_slot(solid_16f)
                    .map(|s| s as i32)
                    .unwrap_or(-2)
            } else {
                tile_pool
                    .get_slot(&GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: view.lod,
                        coord: nc,
                    })
                    .map(|s| s as i32)
                    .unwrap_or(-2)
            }
        };

        instances.reserve(visible_slots.len());
        for (&pcoord, &atlas_slice) in &visible_slots {
            instances.push(TileInstanceGpu {
                tile_origin_doc: [(pcoord.tx * span) as f32, (pcoord.ty * span) as f32],
                tile_size_doc: [span as f32, span as f32],
                atlas_slice,
                mask_slice: -1,
                mask_default: 1.0,
                _pad: 0.0,
                neighbors_cardinal: [
                    lookup_neighbor(pcoord.tx - 1, pcoord.ty),
                    lookup_neighbor(pcoord.tx + 1, pcoord.ty),
                    lookup_neighbor(pcoord.tx, pcoord.ty - 1),
                    lookup_neighbor(pcoord.tx, pcoord.ty + 1),
                ],
                neighbors_diag: [
                    lookup_neighbor(pcoord.tx - 1, pcoord.ty - 1),
                    lookup_neighbor(pcoord.tx + 1, pcoord.ty - 1),
                    lookup_neighbor(pcoord.tx - 1, pcoord.ty + 1),
                    lookup_neighbor(pcoord.tx + 1, pcoord.ty + 1),
                ],
                mask_neighbors_cardinal: [-1; 4],
                mask_neighbors_diag: [-1; 4],
            });
        }
    }

    arenas.scratch_visible_slots = visible_slots;
    (instances, missing_coords)
}

fn resolve_expression_params(layer: &LayerNode, doc_color_mode: CanvasColorMode) -> (u32, f32, bool, bool) {
    let expr = layer.meta.expression_color.unwrap_or(match doc_color_mode {
        CanvasColorMode::Monochrome => ExpressionColor::Monochrome,
        CanvasColorMode::Grayscale => ExpressionColor::Gray,
        CanvasColorMode::Color => ExpressionColor::Color,
    });
    let mode = match expr {
        ExpressionColor::Color => 0u32,
        ExpressionColor::Gray => 1u32,
        ExpressionColor::Monochrome => 2u32,
    };
    let thresh = layer.meta.mono_threshold.unwrap_or(128) as f32 / 255.0;
    let black = layer.meta.mono_express_black.unwrap_or(true);
    let white = layer.meta.mono_express_white.unwrap_or(true);
    (mode, thresh, black, white)
}

// ============================================================================
// Phase 2: Vector Layer GPU Texture Draw (screen-aligned 1:1 blit)
// ============================================================================

/// Phase 2: Draw a Vector Layer's pre-rendered GPU texture as a screen-aligned
/// quad. The texture is already in screen space (camera transform applied in
/// the offscreen pass), so this is a simple 1:1 blit — no camera transform
/// duplication. Inherits blend modes, opacity, clipping masks, and folder
/// hierarchy from the existing compositing pipeline.
#[allow(clippy::too_many_arguments)]
fn render_vector_layer_texture(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    dst: SurfaceId,
    blend: BlendMode,
    eff_opacity: f32,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    vec_log(&format!("[render_vector_layer_texture] called for layer {}", layer.meta.id));
    if eff_opacity < 0.0 || scissor.is_empty() {
        vec_log(&format!("[render_vector_layer_texture] skipped: opacity={} scissor={}", eff_opacity, scissor.is_empty()));
        return;
    }
    let Some(src_view) = ctx
        .vector_texture_cache
        .get_view(&ctx.doc.id, &layer.meta.id)
    else {
        return;
    };
    let needs_backdrop = blend_mode_needs_backdrop(blend);
    if needs_backdrop {
        ctx.targets.ensure_backdrop_scratch(ctx.device);
        get_surface(ctx.targets, dst).copy_region_to(
            encoder,
            get_surface(ctx.targets, SurfaceId::BackdropScratch),
            scissor,
        );
    }
    blit_view_onto_inner(
        ctx.device,
        ctx.queue,
        ctx.pipelines,
        ctx.arenas,
        ctx.targets,
        ctx.bg_cache.as_deref_mut(),
        None, // no src_surface_id (raw texture view)
        None, // no src_view_id
        ctx.doc_mask_cache,
        &ctx.doc.id,
        encoder,
        src_view,
        dst,
        blend,
        needs_backdrop,
        eff_opacity,
        None, // no mask_layer_id (vector layers don't have masks yet)
        outer_clip,
        source_atop,
        ctx.view,
        scissor,
    );
}

// ============================================================================
// Fullscreen Surface Blit (Folders, Stack Caches, Styled Layers, Live Unit)
// ============================================================================

#[allow(clippy::too_many_arguments)]
fn blit_surface_onto(
    ctx: &mut PassCtx<'_>,
    encoder: &mut wgpu::CommandEncoder,
    src: SurfaceId,
    dst: SurfaceId,
    blend: BlendMode,
    opacity: f32,
    mask_layer_id: Option<&str>,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    scissor: ScissorRect,
) {
    if opacity <= 0.001 || scissor.is_empty() {
        return;
    }
    let needs_backdrop = blend_mode_needs_backdrop(blend);
    if needs_backdrop {
        ctx.targets.ensure_backdrop_scratch(ctx.device);
        get_surface(ctx.targets, dst).copy_region_to(
            encoder,
            get_surface(ctx.targets, SurfaceId::BackdropScratch),
            scissor,
        );
    }
    let src_view = &get_surface(ctx.targets, src).view;
    blit_view_onto_inner(
        ctx.device,
        ctx.queue,
        ctx.pipelines,
        ctx.arenas,
        ctx.targets,
        ctx.bg_cache.as_deref_mut(),
        Some(src),
        None,
        ctx.doc_mask_cache,
        &ctx.doc.id,
        encoder,
        src_view,
        dst,
        blend,
        needs_backdrop,
        opacity,
        mask_layer_id,
        outer_clip,
        source_atop,
        ctx.view,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn blit_view_onto(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &mut CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    src_view_id: Option<u64>,
    doc_mask_cache: &DocMaskCache,
    doc_id: &str,
    encoder: &mut wgpu::CommandEncoder,
    src_view: &wgpu::TextureView,
    dst: SurfaceId,
    blend: BlendMode,
    opacity: f32,
    mask_layer_id: Option<&str>,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    if opacity <= 0.001 || scissor.is_empty() {
        return;
    }
    let needs_backdrop = blend_mode_needs_backdrop(blend);
    if needs_backdrop {
        targets.ensure_backdrop_scratch(device);
        get_surface(targets, dst).copy_region_to(
            encoder,
            get_surface(targets, SurfaceId::BackdropScratch),
            scissor,
        );
    }
    blit_view_onto_inner(
        device,
        queue,
        pipelines,
        arenas,
        targets,
        bg_cache,
        None,
        src_view_id,
        doc_mask_cache,
        doc_id,
        encoder,
        src_view,
        dst,
        blend,
        needs_backdrop,
        opacity,
        mask_layer_id,
        outer_clip,
        source_atop,
        view,
        scissor,
    );
}

#[allow(clippy::too_many_arguments)]
fn blit_view_onto_inner(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    src_surface_id: Option<SurfaceId>,
    src_view_id: Option<u64>,
    doc_mask_cache: &DocMaskCache,
    doc_id: &str,
    encoder: &mut wgpu::CommandEncoder,
    src_view: &wgpu::TextureView,
    dst: SurfaceId,
    blend: BlendMode,
    needs_backdrop: bool,
    opacity: f32,
    mask_layer_id: Option<&str>,
    outer_clip: Option<SurfaceId>,
    source_atop: bool,
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    let has_mask = mask_layer_id.is_some();
    let (doc_mask_view, mask_view_id) = mask_layer_id
        .and_then(|id| doc_mask_cache.get_cached_view_with_id(doc_id, id))
        .unwrap_or((&targets.dummy_white_r8_view, 0));
    let backdrop_view = if needs_backdrop {
        &get_surface(targets, SurfaceId::BackdropScratch).view
    } else {
        &targets.dummy_transparent_rgba16f_view
    };
    let clip_view = outer_clip
        .map(|id| &get_surface(targets, id).view)
        .unwrap_or(&targets.dummy_white_rgba16f_view);

    let clip_mode = if source_atop {
        2u32
    } else {
        u32::from(outer_clip.is_some())
    };

    let uniforms = BlitUniforms {
        viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
        doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
        pan_css: [view.camera.pan_x, view.camera.pan_y],
        zoom: view.camera.zoom,
        rotation_rad: view.rot_rad,
        flip: view.flip,
        dpr: view.dpr,
        opacity: opacity.clamp(0.0, 1.0),
        flags: [
            blend_mode_to_code(blend),
            u32::from(needs_backdrop),
            u32::from(has_mask),
            clip_mode,
        ],
    };
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-blit-bg"),
            layout: &pipelines.blit_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<BlitUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(src_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(backdrop_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(clip_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::TextureView(doc_mask_view),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        if let Some(src_id) = src_surface_id {
            cache
                .blit_bgs
                .get_or_insert_with((src_id, needs_backdrop, outer_clip, mask_view_id), make_bg)
        } else if let Some(vid) = src_view_id {
            cache
                .blit_view_bgs
                .get_or_insert_with((vid, needs_backdrop, outer_clip, mask_view_id), make_bg)
        } else {
            owned_bg = make_bg();
            &owned_bg
        }
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    let dst_surf = get_surface(targets, dst);
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-blit-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &dst_surf.view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    let needs_full_blit =
        uniforms.flags[1] != 0 && uniforms.flags[0] != 0 && uniforms.flags[0] != 12;
    let blit_pipe = if source_atop {
        pipelines.get_blit_atop(device)
    } else if needs_full_blit {
        pipelines.get_blit_blend(device)
    } else {
        &pipelines.blit_normal
    };
    pass.set_pipeline(blit_pipe);
    pass.set_bind_group(0, bg, &[u_off]);
    pass.draw(0..3, 0..1);
}

// ============================================================================
// Live Stroke Dab Stamping & In-Stack Merge (Dirty-Rect Scissored)
// ============================================================================

fn dabs_dirty_scissor(
    dabs: &[DabInstance],
    view: &FrameRenderView,
    pad_px: i32,
) -> Option<ScissorRect> {
    if dabs.is_empty() {
        return None;
    }
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for d in dabs {
        let r = d.radius_doc.max(0.5) + 3.0;
        min_x = min_x.min(d.center_doc[0] - r);
        min_y = min_y.min(d.center_doc[1] - r);
        max_x = max_x.max(d.center_doc[0] + r);
        max_y = max_y.max(d.center_doc[1] + r);
    }
    let bounds = DocBounds {
        min_x: (min_x.floor() as i32).clamp(0, view.dimensions.width as i32),
        min_y: (min_y.floor() as i32).clamp(0, view.dimensions.height as i32),
        max_x: (max_x.ceil() as i32).clamp(0, view.dimensions.width as i32),
        max_y: (max_y.ceil() as i32).clamp(0, view.dimensions.height as i32),
    };
    doc_bounds_to_scissor(
        bounds,
        &view.camera,
        view.dimensions.width,
        view.dimensions.height,
        view.viewport_w,
        view.viewport_h,
        view.dpr,
        pad_px,
    )
}

#[derive(Debug, Clone, Copy)]
struct LiveMergeParams {
    combine_mode: u32,
    is_eraser: bool,
    is_bg_eraser: bool,
    brush_opacity: f32,
    bg_color: [f32; 3],
    pigment_strength: f32,
    unattenuated_layer_opacity: bool,
}

fn gpu_dabs_dirty_scissor(
    dabs: &[GpuBrushDab],
    view: &FrameRenderView,
    pad_phys_px: i32,
) -> Option<ScissorRect> {
    if dabs.is_empty() {
        return None;
    }
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for d in dabs {
        let (x0, y0, x1, y1) = d.doc_bounds();
        min_x = min_x.min(x0);
        min_y = min_y.min(y0);
        max_x = max_x.max(x1);
        max_y = max_y.max(y1);
    }
    if !min_x.is_finite() || !min_y.is_finite() {
        return None;
    }
    doc_bounds_to_scissor(
        DocBounds {
            min_x: min_x.floor() as i32,
            min_y: min_y.floor() as i32,
            max_x: max_x.ceil() as i32,
            max_y: max_y.ceil() as i32,
        },
        &view.camera,
        view.dimensions.width,
        view.dimensions.height,
        view.viewport_w,
        view.viewport_h,
        view.dpr,
        pad_phys_px,
    )
}

/// Inclusive tile range `(min_tx, min_ty, max_tx, max_ty)` of stroke tiles that can produce
/// fragments inside `scissor`: the scissor mapped back to document space (2 px margin for
/// rounding), intersected with the camera frustum (±1 tile, as before).
fn sparse_stroke_cull_tile_range(view: &FrameRenderView, scissor: ScissorRect) -> (i32, i32, i32, i32) {
    let ts = TILE_SIZE as i32;
    let f_min_tx = view.frustum.min_x.div_euclid(ts) - 1;
    let f_min_ty = view.frustum.min_y.div_euclid(ts) - 1;
    let f_max_tx = view.frustum.max_x.div_euclid(ts) + 1;
    let f_max_ty = view.frustum.max_y.div_euclid(ts) + 1;
    let dpr = view.dpr.max(0.05);
    let sb = calculate_doc_bounds_of_css_rect(
        [
            scissor.x as f32 / dpr,
            scissor.y as f32 / dpr,
            (scissor.x + scissor.width) as f32 / dpr,
            (scissor.y + scissor.height) as f32 / dpr,
        ],
        &view.camera,
        view.dimensions.width,
        view.dimensions.height,
    );
    let s_min_tx = (sb.min_x - 2).div_euclid(ts);
    let s_min_ty = (sb.min_y - 2).div_euclid(ts);
    let s_max_tx = (sb.max_x + 2).div_euclid(ts);
    let s_max_ty = (sb.max_y + 2).div_euclid(ts);
    (
        f_min_tx.max(s_min_tx),
        f_min_ty.max(s_min_ty),
        f_max_tx.min(s_max_tx),
        f_max_ty.min(s_max_ty),
    )
}

/// `flags_f` bits of `SPARSE_STROKE_PROJECT_WGSL`.
pub(crate) fn sparse_stroke_project_flags(
    premultiply_straight: bool,
    use_nearest: bool,
    binarize_mono: bool,
    single_page: bool,
) -> u32 {
    let bits = u32::from(premultiply_straight)
        | (u32::from(use_nearest) << 1)
        | (u32::from(binarize_mono) << 2)
        | (u32::from(single_page) << 3);
    bits
}

#[allow(clippy::too_many_arguments)]
fn project_sparse_stroke_tiles_into_surface(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    stroke_atlas_id: (u8, u64),
    stroke_atlas_views: &[&wgpu::TextureView; crate::brush::stroke_pages::STROKE_POOL_PAGES],
    tile_slots: &HashMap<TileCoord, u32>,
    premultiply_straight: bool,
    use_nearest: bool,
    mono_binarize_thresh: Option<f32>,
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    if tile_slots.is_empty() || scissor.is_empty() {
        return;
    }
    // Only tiles whose quad can reach the scissored (dirty) part of the viewport are drawn: a
    // 1000 px brush on a 20K canvas touches hundreds of stroke tiles, but each frame only
    // updates the few around the newest dabs.
    let (min_tx, min_ty, max_tx, max_ty) =
        sparse_stroke_cull_tile_range(view, scissor);
    let max_doc_tx = (view.dimensions.width.max(1) as i32 - 1).div_euclid(TILE_SIZE as i32);
    let max_doc_ty = (view.dimensions.height.max(1) as i32 - 1).div_euclid(TILE_SIZE as i32);

    // For normal stroke tiles, absent adjacent tiles are genuinely empty (`-1` -> transparent 0).
    // For direct-replace tiles (Natural Paint / Color Mixing), untouched adjacent tiles still
    // contain base-layer paint on `LiveStroke`, so clamp missing neighbors cleanly (`-2`).
    let missing_neighbor_code = if premultiply_straight { -2 } else { -1 };
    let lookup_stroke_neighbor = |tx: i32, ty: i32| -> i32 {
        if tx < 0 || ty < 0 || tx > max_doc_tx || ty > max_doc_ty {
            return -2;
        }
        tile_slots
            .get(&TileCoord::new(tx, ty))
            .map(|&s| s as i32)
            .unwrap_or(missing_neighbor_code)
    };

    let mut insts: Vec<SparseTileInst> = Vec::with_capacity(tile_slots.len());
    for (&coord, &slot) in tile_slots {
        if coord.tx < min_tx || coord.tx > max_tx || coord.ty < min_ty || coord.ty > max_ty {
            continue;
        }
        insts.push(SparseTileInst {
            tile_origin_doc: [
                (coord.tx * TILE_SIZE as i32) as f32,
                (coord.ty * TILE_SIZE as i32) as f32,
            ],
            slot_f: slot as f32,
            aux_f: mono_binarize_thresh.unwrap_or(0.0),
            neighbors_cardinal: [
                lookup_stroke_neighbor(coord.tx - 1, coord.ty),
                lookup_stroke_neighbor(coord.tx + 1, coord.ty),
                lookup_stroke_neighbor(coord.tx, coord.ty - 1),
                lookup_stroke_neighbor(coord.tx, coord.ty + 1),
            ],
            neighbors_diag: [
                lookup_stroke_neighbor(coord.tx - 1, coord.ty - 1),
                lookup_stroke_neighbor(coord.tx + 1, coord.ty - 1),
                lookup_stroke_neighbor(coord.tx - 1, coord.ty + 1),
                lookup_stroke_neighbor(coord.tx + 1, coord.ty + 1),
            ],
        });
    }
    if insts.is_empty() {
        return;
    }

    let flags_bits = sparse_stroke_project_flags(
        premultiply_straight,
        use_nearest,
        mono_binarize_thresh.is_some(),
        crate::brush::sparse_stroke::is_single_page_stroke_atlas(stroke_atlas_id.0),
    );
    let uniforms = LiveDabUniforms {
        viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
        doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
        pan_css: [view.camera.pan_x, view.camera.pan_y],
        zoom: view.camera.zoom,
        rotation_rad: view.rot_rad,
        flip: view.flip,
        dpr: view.dpr,
        _pad: flags_bits as f32,
    };
    arenas.ensure_capacity(
        device,
        queue,
        encoder,
        std::mem::size_of::<LiveDabUniforms>(),
        std::mem::size_of_val(insts.as_slice()),
        0,
        0,
    );
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);
    let (v_start, v_end) = arenas.push_sparse_stroke_tiles(device, queue, encoder, &insts);

    let sampler = &pipelines.linear_sampler;
    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-sparse-stroke-bg"),
            layout: &pipelines.sparse_stroke_bgl,
            entries: &crate::brush::stroke_pages::with_extra_page_views(
                vec![
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &arenas.uniform_buf,
                            offset: 0,
                            size: NonZeroU64::new(std::mem::size_of::<LiveDabUniforms>() as u64),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(stroke_atlas_views[0]),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Sampler(sampler),
                    },
                ],
                1,
                16,
                stroke_atlas_views,
            ),
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        let hit = cache
            .sparse_stroke_bg
            .as_ref()
            .is_some_and(|(k, _)| *k == stroke_atlas_id);
        if !hit {
            cache.sparse_stroke_bg = Some((stroke_atlas_id, make_bg()));
        }
        &cache.sparse_stroke_bg.as_ref().unwrap().1
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-sparse-stroke-project-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &get_surface(targets, SurfaceId::LiveStroke).view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    pass.set_pipeline(pipelines.get_sparse_stroke_project(device));
    pass.set_bind_group(0, bg, &[u_off]);
    pass.set_vertex_buffer(0, arenas.tile_inst_buf.slice(v_start..v_end));
    pass.draw(0..6, 0..insts.len() as u32);
}

#[allow(clippy::too_many_arguments)]
fn stamp_live_dabs_into_surface(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    dabs: &[DabInstance],
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    if dabs.is_empty() || scissor.is_empty() {
        return;
    }
    let uniforms = LiveDabUniforms {
        viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
        doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
        pan_css: [view.camera.pan_x, view.camera.pan_y],
        zoom: view.camera.zoom,
        rotation_rad: view.rot_rad,
        flip: view.flip,
        dpr: view.dpr,
        _pad: 0.0,
    };
    arenas.ensure_capacity(
        device,
        queue,
        encoder,
        std::mem::size_of::<LiveDabUniforms>(),
        0,
        0,
        std::mem::size_of_val(dabs),
    );
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);
    let (d_start, d_end) = arenas.push_dab_instances(device, queue, encoder, dabs);

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-live-dab-bg"),
            layout: &pipelines.live_dab_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &arenas.uniform_buf,
                    offset: 0,
                    size: NonZeroU64::new(std::mem::size_of::<LiveDabUniforms>() as u64),
                }),
            }],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        cache.live_dab_bg.get_or_insert_with(make_bg)
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-live-dab-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &get_surface(targets, SurfaceId::LiveStroke).view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    pass.set_pipeline(pipelines.get_live_dab_paint(device));
    pass.set_bind_group(0, bg, &[u_off]);
    pass.set_vertex_buffer(0, arenas.dab_inst_buf.slice(d_start..d_end));
    pass.draw(0..6, 0..dabs.len() as u32);
}

#[allow(clippy::too_many_arguments)]
fn merge_live_stroke_layer(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    doc_mask_cache: &DocMaskCache,
    tone_maps: &mut ToneMapGpuCache,
    doc_id: &str,
    encoder: &mut wgpu::CommandEncoder,
    layer: &LayerNode,
    merge: LiveMergeParams,
    selection_vp_mask: Option<&wgpu::TextureView>,
    selection_vp_mask_id: u64,
    view: &FrameRenderView,
    scissor: ScissorRect,
    fused: Option<LiveFusedComposite>,
) {
    if scissor.is_empty() {
        return;
    }
    let has_mask = layer_has_active_mask(layer);
    let (mask_view, mask_view_id) = if has_mask {
        doc_mask_cache
            .get_cached_view_with_id(doc_id, &layer.meta.id)
            .unwrap_or((&targets.dummy_white_r8_view, 0))
    } else {
        (&targets.dummy_white_r8_view, 0)
    };

    let (expr_mode, mono_thresh, mono_black, mono_white) =
        resolve_expression_params(layer, view.color_mode);
    let tint_enabled = layer.meta.layer_color_enabled.unwrap_or(false);
    let main_rgb = layer
        .meta
        .layer_color
        .as_deref()
        .map(|hex| hex_to_rgb_f32(hex, [0.29, 0.56, 0.89]))
        .unwrap_or([0.29, 0.56, 0.89]);
    let sub_rgb = layer
        .meta
        .layer_sub_color
        .as_deref()
        .map(|hex| hex_to_rgb_f32(hex, [1.0, 1.0, 1.0]))
        .unwrap_or([1.0, 1.0, 1.0]);

    let tone_enabled = layer.meta.tone_enabled.unwrap_or(false);
    let tone_gpu = resolve_layer_tone_gpu(tone_maps, device, queue, &layer.meta);
    let tone_shape = tone_gpu.analytic_code;
    let tone_density_type = match layer.meta.tone_density_type.unwrap_or(ToneDensityType::Image) {
        ToneDensityType::Specified => 0u32,
        ToneDensityType::Image => 1u32,
    };

    let tone_angle_deg = layer.meta.tone_angle.unwrap_or(45.0);
    let (tone_side_x, tone_side_y) = super::tone_maps::rational_basis(
        view.dimensions.dpi.max(72) as f32,
        layer.meta.tone_frequency.unwrap_or(60.0),
        tone_angle_deg,
    );

    let effective_layer_opacity = if merge.unattenuated_layer_opacity {
        1.0
    } else {
        layer.meta.opacity.clamp(0.0, 1.0)
    };

    let uniforms = LiveStrokeMergeUniforms {
        viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
        doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
        pan_css: [view.camera.pan_x, view.camera.pan_y],
        zoom: view.camera.zoom,
        rotation_rad: view.rot_rad,
        flip: view.flip,
        dpr: view.dpr,
        layer_opacity: effective_layer_opacity,
        flags0: [
            u32::from(merge.is_eraser),
            u32::from(layer.meta.alpha_locked.unwrap_or(false)),
            u32::from(has_mask),
            merge.combine_mode,
        ],
        expr_flags: [
            expr_mode,
            u32::from(mono_black),
            u32::from(mono_white),
            u32::from(tint_enabled),
        ],
        tone_flags: [
            u32::from(tone_enabled),
            tone_shape,
            tone_density_type,
            u32::from(merge.is_bg_eraser),
        ],
        tone_params: [
            tone_side_x as f32,
            tone_side_y as f32,
            tone_angle_deg.to_radians(),
            (layer.meta.tone_density.unwrap_or(40.0) / 100.0).clamp(0.0, 1.0),
        ],
        layer_color_and_mono: [main_rgb[0], main_rgb[1], main_rgb[2], mono_thresh],
        layer_sub_color: [
            sub_rgb[0],
            sub_rgb[1],
            sub_rgb[2],
            if selection_vp_mask.is_some() {
                (view.output_dpr / view.dpr).max(1.0)
            } else {
                0.0
            },
        ],
        brush_params: [
            merge.bg_color[0],
            merge.bg_color[1],
            merge.bg_color[2],
            merge.brush_opacity,
        ],
        tone_ext: tone_gpu.ext,
        tone_ext_flags: tone_gpu.ext_flags,
        // Same as the commit: 1-bit layers have no colours to mix.
        pigment: [if expr_mode == 2 { 0.0 } else { merge.pigment_strength }, 0.0, 0.0, 0.0],
        tone_post: super::tone_maps::pack_posterize(layer.meta.tone_posterize.as_deref()),
    };
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);

    let sel_vp_view = selection_vp_mask.unwrap_or(&targets.dummy_white_r8_view);
    let sel_cache_id = if selection_vp_mask.is_some() {
        selection_vp_mask_id
    } else {
        0
    };
    let can_cache = selection_vp_mask.is_none() || sel_cache_id != 0;

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-live-merge-bg"),
            layout: &pipelines.live_merge_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<LiveStrokeMergeUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&get_surface(targets, SurfaceId::ActiveBase).view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&get_surface(targets, SurfaceId::LiveStroke).view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(mask_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(sel_vp_view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::TextureView(&tone_gpu.cell.1),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(&tone_gpu.tex.1),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        for evicted_id in tone_maps.drain_evicted_ids() {
            cache.invalidate_tone_map_id(evicted_id);
        }
        cache.sync_selection_vp_view_id(sel_cache_id);
        if can_cache {
            let cache_key = (mask_view_id, sel_cache_id, tone_gpu.cell.0, tone_gpu.tex.0);
            let (bg, was_hit) = cache.live_merge_bgs.get_or_insert_with_hit(cache_key, make_bg);
            if was_hit {
                cache.live_merge_bg_hits = cache.live_merge_bg_hits.saturating_add(1);
            } else {
                cache.live_merge_bg_misses = cache.live_merge_bg_misses.saturating_add(1);
            }
            bg
        } else {
            cache.live_merge_bg_misses = cache.live_merge_bg_misses.saturating_add(1);
            owned_bg = make_bg();
            &owned_bg
        }
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    // Fused mode: also bind the below/above slices and write FinalScene directly.
    let fused_bind = fused.map(|f| {
        let mut flags = 0u32;
        if f.has_below {
            flags |= 1;
        }
        if f.above_blend.is_some() {
            flags |= 2;
        }
        let fu = LiveFusedCompositeUniforms {
            modes: [
                blend_mode_to_code(f.layer_blend),
                blend_mode_to_code(f.above_blend.unwrap_or(BlendMode::Normal)),
                flags,
                0,
            ],
            params: [f.unit_opacity.clamp(0.0, 1.0), 0.0, 0.0, 0.0],
        };
        let f_off = arenas.push_uniform(device, queue, encoder, &fu);
        let dummy = &targets.dummy_transparent_rgba16f_view;
        let below_view = if f.has_below {
            &get_surface(targets, SurfaceId::BelowCache).view
        } else {
            dummy
        };
        let above_view = if f.above_blend.is_some() {
            &get_surface(targets, SurfaceId::AboveCache).view
        } else {
            dummy
        };
        let bg1 = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-live-fused-bg"),
            layout: &pipelines.live_fused_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(
                            std::mem::size_of::<LiveFusedCompositeUniforms>() as u64,
                        ),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(below_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(above_view),
                },
            ],
        });
        (bg1, f_off)
    });
    let dst_surface = if fused_bind.is_some() {
        SurfaceId::FinalScene
    } else {
        SurfaceId::ActiveUnit
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some(if fused_bind.is_some() {
            "ink-comp-live-fused-pass"
        } else {
            "ink-comp-live-merge-pass"
        }),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &get_surface(targets, dst_surface).view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    if let Some((bg1, f_off)) = fused_bind.as_ref() {
        pass.set_pipeline(pipelines.get_live_stroke_fused(device));
        pass.set_bind_group(0, bg, &[u_off]);
        pass.set_bind_group(1, bg1, &[*f_off]);
    } else {
        pass.set_pipeline(pipelines.get_live_stroke_merge(device));
        pass.set_bind_group(0, bg, &[u_off]);
    }
    pass.draw(0..3, 0..1);
}

// ============================================================================
// Phase 5 Live Impasto Heightfield Projection & Relief Lighting Passes
// ============================================================================

/// Computes the screen-space directional light vector from `(azimuth_deg, elevation_deg)`
/// transformed through the active camera flip and rotation so lighting stays locked to artwork.
fn compute_impasto_screen_light_dir(light: ImpastoLayerLight, view: &FrameRenderView) -> [f32; 4] {
    let az = light.light_azimuth.to_radians();
    let el = light.light_elevation.clamp(5.0, 88.0).to_radians();
    let cos_el = el.cos();
    let doc_lx = az.cos() * cos_el * view.flip[0];
    let doc_ly = az.sin() * cos_el * view.flip[1];
    let c = view.rot_rad.cos();
    let s = view.rot_rad.sin();
    let scr_lx = doc_lx * c - doc_ly * s;
    let scr_ly = doc_lx * s + doc_ly * c;
    let scr_lz = el.sin();
    let len = (scr_lx * scr_lx + scr_ly * scr_ly + scr_lz * scr_lz).sqrt().max(1e-5);
    [scr_lx / len, scr_ly / len, scr_lz / len, 0.0]
}

#[allow(clippy::too_many_arguments)]
fn project_impasto_height_tiles(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    mut bg_cache: Option<&mut ViewportBindGroupCache>,
    tile_pool: &mut GpuTilePool,
    encoder: &mut wgpu::CommandEncoder,
    doc: &Document,
    layer: &LayerNode,
    live_height_overlay: Option<(u64, &wgpu::TextureView, &HashMap<TileCoord, u32>)>,
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    let proj_scissor = scissor.clamp(view.viewport_w, view.viewport_h);
    if proj_scissor.is_empty() {
        return;
    }
    let Some(height_surf) = targets.impasto_height.as_ref() else {
        return;
    };

    let min_tx = view.frustum.min_x.div_euclid(TILE_SIZE as i32) - 1;
    let min_ty = view.frustum.min_y.div_euclid(TILE_SIZE as i32) - 1;
    let max_tx = view.frustum.max_x.div_euclid(TILE_SIZE as i32) + 1;
    let max_ty = view.frustum.max_y.div_euclid(TILE_SIZE as i32) + 1;

    // Build unified encoded slot map (+(slot+1) = base atlas, -(slot+1) = live atlas, 0 = empty)
    // across a 1-tile expanded neighborhood so 256×256 tile edges sample seamlessly across neighbors!
    let doc_key = tile_pool.intern_doc(&doc.id);
    let layer_key = tile_pool.intern_layer(&layer.meta.id);
    let mut encoded_map: HashMap<TileCoord, i32> = HashMap::with_capacity(
        layer.grid.impasto_tiles.len()
            + live_height_overlay.map(|(_, _, m)| m.len()).unwrap_or(0),
    );

    for &coord in layer.grid.impasto_tiles.keys() {
        if coord.tx < min_tx - 1
            || coord.tx > max_tx + 1
            || coord.ty < min_ty - 1
            || coord.ty > max_ty + 1
        {
            continue;
        }
        let key = GpuTileKey {
            doc_id: doc_key,
            layer_id: layer_key,
            lod: 0,
            coord,
        };
        if let Some(slot) = tile_pool.get_impasto_slot(&key) {
            encoded_map.insert(coord, (slot as i32) + 1);
        }
    }

    if let Some((_, _, live_map)) = live_height_overlay {
        for (&coord, &slot) in live_map {
            if coord.tx < min_tx - 1
                || coord.tx > max_tx + 1
                || coord.ty < min_ty - 1
                || coord.ty > max_ty + 1
            {
                continue;
            }
            encoded_map.insert(coord, -((slot as i32) + 1));
        }
    }

    let mut insts: Vec<ImpastoTileInst> = Vec::with_capacity(encoded_map.len());
    for (&coord, &slot_c) in &encoded_map {
        if coord.tx < min_tx || coord.tx > max_tx || coord.ty < min_ty || coord.ty > max_ty {
            continue;
        }
        let lookup = |dx: i32, dy: i32| -> i32 {
            encoded_map
                .get(&TileCoord::new(coord.tx + dx, coord.ty + dy))
                .copied()
                .unwrap_or(0)
        };
        insts.push(ImpastoTileInst {
            tile_origin_doc: [
                (coord.tx * TILE_SIZE as i32) as f32,
                (coord.ty * TILE_SIZE as i32) as f32,
            ],
            tile_span: TILE_SIZE as f32,
            slot_center: slot_c,
            neighbors_cardinal: [
                lookup(-1, 0), // L
                lookup(1, 0),  // R
                lookup(0, -1), // T
                lookup(0, 1),  // B
            ],
            neighbors_diag: [
                lookup(-1, -1), // TL
                lookup(1, -1),  // TR
                lookup(-1, 1),  // BL
                lookup(1, 1),   // BR
            ],
        });
    }

    let draw_payload = if !insts.is_empty() {
        let uniforms = LiveDabUniforms {
            viewport_size_phys: [view.viewport_w as f32, view.viewport_h as f32],
            doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
            pan_css: [view.camera.pan_x, view.camera.pan_y],
            zoom: view.camera.zoom,
            rotation_rad: view.rot_rad,
            flip: view.flip,
            dpr: view.dpr,
            _pad: 0.0,
        };
        arenas.ensure_capacity(
            device,
            queue,
            encoder,
            std::mem::size_of::<LiveDabUniforms>(),
            std::mem::size_of_val(insts.as_slice()),
            0,
            0,
        );
        let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);
        let range = arenas.push_impasto_tiles(device, queue, encoder, &insts);
        Some((u_off, range))
    } else {
        None
    };

    let base_atlas_id = tile_pool.impasto_atlas_id();
    let base_view = tile_pool.impasto_atlas_view();
    let (live_atlas_id, live_view, can_cache) = match live_height_overlay {
        Some((id, v, _)) => (id, v, id != 0),
        None => (0, base_view, true),
    };

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-impasto-proj-bg"),
            layout: &pipelines.impasto_proj_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<LiveDabUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(base_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(live_view),
                },
            ],
        })
    };

    let owned_bg;
    let bg_opt: Option<&wgpu::BindGroup> = if draw_payload.is_some() {
        if can_cache {
            if let Some(cache) = bg_cache.as_deref_mut() {
                let key = (base_atlas_id, live_atlas_id);
                let needs_new = cache
                    .impasto_proj_bg
                    .as_ref()
                    .map(|(k, _)| *k != key)
                    .unwrap_or(true);
                if needs_new {
                    cache.impasto_proj_bg = Some((key, make_bg()));
                }
                Some(&cache.impasto_proj_bg.as_ref().expect("impasto_proj_bg cached").1)
            } else {
                owned_bg = make_bg();
                Some(&owned_bg)
            }
        } else {
            owned_bg = make_bg();
            Some(&owned_bg)
        }
    } else {
        None
    };

    // Scissored LoadOp::Load + clear_rect_r16f + scissored tile projection (ZERO full-viewport clear!)
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-impasto-height-project-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &height_surf.view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(
        proj_scissor.x,
        proj_scissor.y,
        proj_scissor.width,
        proj_scissor.height,
    );
    pass.set_pipeline(pipelines.get_clear_rect_r16f(device));
    pass.draw(0..3, 0..1);

    if let (Some((u_off, (start, end))), Some(bg)) = (draw_payload, bg_opt) {
        pass.set_pipeline(pipelines.get_impasto_height_project(device));
        pass.set_bind_group(0, bg, &[u_off]);
        pass.set_vertex_buffer(0, arenas.tile_inst_buf.slice(start..end));
        pass.draw(0..6, 0..insts.len() as u32);
    }
}

#[allow(clippy::too_many_arguments)]
fn run_impasto_lighting_pass(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    color_src: SurfaceId,
    color_dst: SurfaceId,
    light: ImpastoLayerLight,
    view: &FrameRenderView,
    scissor: ScissorRect,
) {
    if scissor.is_empty() {
        return;
    }
    let Some(height_surf) = targets.impasto_height.as_ref() else {
        return;
    };

    let vw = view.viewport_w.max(1) as f32;
    let vh = view.viewport_h.max(1) as f32;
    let zoom_scale = (view.camera.zoom * view.dpr).clamp(0.25, 32.0);
    let step_px = zoom_scale.clamp(1.0, 2.0);
    let uniforms = ImpastoLightUniforms {
        viewport_size_phys: [vw, vh],
        inv_viewport_size: [1.0 / vw, 1.0 / vh],
        light_dir: compute_impasto_screen_light_dir(light, view),
        params0: [
            light.depth.clamp(0.0, 2.5),
            light.gloss.clamp(0.0, 1.5),
            light.relief_contrast.clamp(0.0, 3.0),
            zoom_scale,
        ],
        params1: [
            0.42, // micro-AO strength
            0.34, // directional cast shadow strength
            step_px,
            if light.enabled { 1.0 } else { 0.0 },
        ],
    };
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-impasto-light-bg"),
            layout: &pipelines.impasto_light_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<ImpastoLightUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&get_surface(targets, color_src).view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&height_surf.view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        cache.impasto_light_bgs.entry(color_src).or_insert_with(make_bg)
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-impasto-lighting-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &get_surface(targets, color_dst).view,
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
    pass.set_viewport(0.0, 0.0, view.viewport_w as f32, view.viewport_h as f32, 0.0, 1.0);
    pass.set_scissor_rect(scissor.x, scissor.y, scissor.width, scissor.height);
    pass.set_pipeline(pipelines.get_impasto_lighting(device));
    pass.set_bind_group(0, bg, &[u_off]);
    pass.draw(0..3, 0..1);
}

// ============================================================================
// Viewport Presentation Pass & Headless Rgba16Float -> Dithered RGBA8 Readback
// ============================================================================

#[allow(clippy::too_many_arguments)]
fn present_scene_to_view(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipelines: &CompositorPipelines,
    arenas: &mut FrameArenas,
    targets: &CompositorTargets,
    bg_cache: Option<&mut ViewportBindGroupCache>,
    encoder: &mut wgpu::CommandEncoder,
    output_view: &wgpu::TextureView,
    view: &FrameRenderView,
    show_checkerboard: bool,
    matte_color: [f32; 4],
    soft_proof: &SoftProofConfig,
    value_check: bool,
    show_pixel_grid: bool,
    show_canvas_shadow: bool,
    hide_artboard_chrome: bool,
    transparent_bg: bool,
    target_is_export_rgba8: bool,
    // Continuous-Scroll: neighbor ghost pages are active (exempts their rects from the
    // pasteboard matte in the present shader's outside-doc branch).
    ghosts_active: bool,
    canvas_tex_id: u64,
    canvas_tex_view: &wgpu::TextureView,
    canvas_tex_params: [f32; 4],
) {
    let gw_rgb = hex_to_rgb_f32(&soft_proof.gamut_warning_color, [0.5, 0.5, 0.5]);
    let scene_scale = (view.dpr / view.output_dpr).clamp(0.25, 1.0);
    let uniforms = ViewportPresentUniforms {
        viewport_size_phys: [view.output_w as f32, view.output_h as f32],
        doc_size: [view.dimensions.width as f32, view.dimensions.height as f32],
        pan_css: [view.camera.pan_x, view.camera.pan_y],
        zoom: view.camera.zoom,
        rotation_rad: view.rot_rad,
        flip: view.flip,
        dpr: view.output_dpr,
        canvas_shadow: if show_canvas_shadow { 1.0 } else { 0.0 },
        matte_color,
        gamut_warning_color: [gw_rgb[0], gw_rgb[1], gw_rgb[2], 1.0],
        flags0: [
            u32::from(show_checkerboard),
            u32::from(soft_proof.enabled),
            u32::from(soft_proof.gamut_warning),
            soft_proof.standard.to_shader_code(),
        ],
        flags1: [
            u32::from(value_check),
            u32::from(show_pixel_grid),
            u32::from(hide_artboard_chrome),
            u32::from(transparent_bg),
        ],
        canvas_tex_params,
        scene_info: [
            targets.width as f32,
            targets.height as f32,
            scene_scale,
            0.0,
        ],
        ghost_flags: [u32::from(ghosts_active), 0, 0, 0],
    };
    let u_off = arenas.push_uniform(device, queue, encoder, &uniforms);

    let make_bg = || {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-comp-present-bg"),
            layout: &pipelines.present_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &arenas.uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<ViewportPresentUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&targets.final_scene.view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(canvas_tex_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::Sampler(&pipelines.repeat_linear_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::Sampler(&pipelines.linear_sampler),
                },
            ],
        })
    };

    let owned_bg;
    let bg: &wgpu::BindGroup = if let Some(cache) = bg_cache {
        let needs_rebuild = cache
            .present_bg
            .as_ref()
            .is_none_or(|(cached_id, _)| *cached_id != canvas_tex_id);
        if needs_rebuild {
            cache.present_bg = Some((canvas_tex_id, make_bg()));
        }
        &cache.present_bg.as_ref().unwrap().1
    } else {
        owned_bg = make_bg();
        &owned_bg
    };

    let pipeline = if target_is_export_rgba8 {
        pipelines.get_present_rgba8(device)
    } else {
        &pipelines.present_surface
    };

    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("ink-comp-present-pass"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: output_view,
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
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, bg, &[u_off]);
    pass.draw(0..3, 0..1);
}

/// Ensures a persistent reusable `MAP_READ` staging buffer of at least `required_bytes`.
fn ensure_readback_staging<'a>(
    device: &wgpu::Device,
    slot: &'a mut Option<(wgpu::Buffer, u64)>,
    required_bytes: u64,
) -> &'a wgpu::Buffer {
    let min_size = required_bytes.max(256);
    let needs_alloc = slot.as_ref().is_none_or(|(_, cap)| *cap < min_size);
    if needs_alloc {
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-comp-readback-staging-rgba8"),
            size: min_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        *slot = Some((buf, min_size));
    }
    &slot.as_ref().expect("staging buffer ensured").0
}

/// Maps the reused GPU RGBA8 staging buffer and copies straight `RGBA8` rows into `out_rgba`
/// (zero CPU f16 decoding or unpremultiplication!).
#[allow(clippy::too_many_arguments)]
fn map_and_copy_rgba8_rows(
    device: &wgpu::Device,
    staging: &wgpu::Buffer,
    staging_size: u64,
    aligned_bpr: u32,
    raw_bpr: u32,
    core_w: u32,
    core_h: u32,
    out_rgba: &mut [u8],
    out_w: u32,
    dst_x: u32,
    dst_y: u32,
) -> Result<(), String> {
    let slice = staging.slice(0..staging_size);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    crate::gpu_sync::wait_for_buffer_map(device, staging, None, &rx, "Compositor readback")?;

    let mapped = slice
        .get_mapped_range()
        .map_err(|e| format!("Compositor readback get_mapped_range failed: {e}"))?;

    let row_bytes = raw_bpr as usize;
    let src_stride = aligned_bpr as usize;
    if dst_x == 0 && core_w == out_w && src_stride == row_bytes {
        let dst_start = (dst_y as usize) * row_bytes;
        let total_bytes = (core_h as usize) * row_bytes;
        out_rgba[dst_start..dst_start + total_bytes].copy_from_slice(&mapped[..total_bytes]);
    } else {
        let out_stride = (out_w as usize) * 4;
        let dst_x_bytes = (dst_x as usize) * 4;
        for y in 0..core_h as usize {
            let src_off = y * src_stride;
            let dst_off = ((dst_y as usize) + y) * out_stride + dst_x_bytes;
            out_rgba[dst_off..dst_off + row_bytes]
                .copy_from_slice(&mapped[src_off..src_off + row_bytes]);
        }
    }
    drop(mapped);
    staging.unmap();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta, ToneDotShape};
    use crate::gpu::GpuRenderer;
    use crate::tiles::RectI32;
    use crate::types::{CameraState, CursorConfig, SurfaceTarget, ViewportRect};

    #[test]
    fn bounded_lru_map_evicts_oldest_and_supports_retain() {
        let mut map: BoundedLruMap<u64, &'static str> = BoundedLruMap::new(3);
        let (v1, hit1) = map.get_or_insert_with_hit(1, || "one");
        assert_eq!((*v1, hit1), ("one", false));
        let (_, hit2) = map.get_or_insert_with_hit(2, || "two");
        assert!(!hit2);
        let (_, hit3) = map.get_or_insert_with_hit(3, || "three");
        assert!(!hit3);
        assert_eq!(map.len(), 3);

        // Promote key 1 so key 2 becomes LRU.
        let (v1_again, hit1_again) = map.get_or_insert_with_hit(1, || "unused");
        assert_eq!((*v1_again, hit1_again), ("one", true));

        // Insert key 4 -> evicts key 2, keeping keys 1, 3, 4.
        let (_, hit4) = map.get_or_insert_with_hit(4, || "four");
        assert!(!hit4);
        assert_eq!(map.len(), 3);
        assert!(!map.entries.contains_key(&2));
        assert!(map.entries.contains_key(&1));
        assert!(map.entries.contains_key(&3));
        assert!(map.entries.contains_key(&4));

        map.retain(|k| *k != 3);
        assert_eq!(map.len(), 2);
        assert!(!map.entries.contains_key(&3));

        map.clear();
        assert_eq!(map.len(), 0);
    }

    #[test]
    fn phase1_resize_idle_trim_and_invalidate_document_reallocate_safely() {
        let _dx12_guard = crate::lock_dx12_test();
        let Ok(mut renderer) = GpuRenderer::new_with_vram(
            SurfaceTarget::Headless {
                width: 320,
                height: 320,
            },
            320,
            320,
            64 * 1024 * 1024,
        ) else {
            return;
        };

        let make_rich_doc = |id: &str| {
            let mut doc = Document::new_blank(
                id,
                id,
                CanvasDimensions {
                    width: 256,
                    height: 256,
                    dpi: 300,
                },
                CanvasColorMode::Color,
                "#ffffff",
                60.0,
                8,
            );
            // Styled + masked + screentone layer to populate styled_cache, doc_mask_cache,
            // tone_map_cache, style_* surfaces, and bg_cache entries.
            let mut meta = LayerNodeMeta::new_raster("styled-layer", "Styled");
            meta.styles = Some(serde_json::json!({
                "stroke": { "enabled": true, "size": 4, "position": "outside", "color": "#ff0000", "opacity": 1.0 },
                "dropShadow": { "enabled": true, "blur": 6, "offsetX": 3, "offsetY": 3, "color": "#000000", "opacity": 0.5 }
            }));
            meta.has_mask = true;
            meta.mask_enabled = Some(true);
            meta.tone_enabled = Some(true);
            meta.tone_dot_shape = Some(ToneDotShape::Heart);
            doc.add_layer(meta, Some(0), true, false);
            if let Some(layer) = doc.layers.iter_mut().find(|l| l.meta.id == "styled-layer") {
                let mut rgba = vec![0u8; 64 * 64 * 4];
                for px in rgba.chunks_exact_mut(4) {
                    px.copy_from_slice(&[200, 100, 60, 255]);
                }
                let _ = layer
                    .grid
                    .write_rgba8_rect(&rgba, RectI32::new(64, 64, 64, 64), 128, None);
                layer.grid.mask_default_value = 255;
                let mask_bytes = vec![180u8; 32 * 32];
                let _ = layer
                    .grid
                    .write_mask8_rect(&mask_bytes, RectI32::new(64, 64, 32, 32), None);
            }
            doc
        };

        let doc_a = make_rich_doc("doc-phase1-a");
        let doc_b = make_rich_doc("doc-phase1-b");
        let display = CompositorDisplayConfig::default();
        let cam = CameraState {
            pan_x: 160.0,
            pan_y: 160.0,
            zoom: 0.4, // LOD > 0 ensures doc_mask_cache projection runs
            ..CameraState::default()
        };
        let vp = ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 320,
            height_px: 320,
            dpr: 1.0,
        };
        let dab = DabInstance {
            center_doc: [128.0, 128.0],
            radius_doc: 12.0,
            hardness: 0.8,
            color_rgba: [0.1, 0.2, 0.9, 1.0],
        };
        let cursor = CursorConfig::default();

        // 1. Render doc_a (normal + live stroke) to populate styled/mask/tone/live/style targets.
        let _ = renderer.render_document_frame(
            &doc_a, None, &display, &vp, &cam, &[], false, false, &cursor, None, false,
        );
        let _ = renderer.render_document_frame(
            &doc_a, None, &display, &vp, &cam, &[dab], false, true, &cursor, None, true,
        );
        assert!(renderer.compositor().styled_cache.allocated_vram_bytes() > 0);
        assert!(renderer.compositor().tone_map_cache.allocated_vram_bytes() > 0);
        assert!(renderer.compositor().doc_mask_cache.allocated_vram_bytes() > 0);
        assert!(renderer.compositor().bg_cache.blit_view_bgs.len() > 0);

        // 2. Logical resize within 128px slack (320 -> 300): reallocated == false, YET bg_cache
        //    and styled_cache MUST be cleared so evicted styled/mask textures are never retained!
        let dev = renderer.device().clone();
        renderer.compositor_mut().resize(&dev, 300, 300);
        assert_eq!(renderer.compositor().styled_cache.allocated_vram_bytes(), 0);
        assert_eq!(renderer.compositor().bg_cache.blit_view_bgs.len(), 0);
        assert_eq!(renderer.compositor().bg_cache.blit_bgs.len(), 0);
        assert_eq!(renderer.compositor().bg_cache.layer_tile_bgs.len(), 0);

        // 3. Re-render doc_a at 320x320, then invoke `trim_on_idle`: must release live-stroke,
        //    layer-style, impasto, nested stacks, styled_cache, and tone_map_cache!
        let _ = renderer.render_document_frame(
            &doc_a, None, &display, &vp, &cam, &[], false, false, &cursor, None, false,
        );
        let _ = renderer.render_document_frame(
            &doc_a, None, &display, &vp, &cam, &[dab], false, true, &cursor, None, true,
        );
        renderer.compositor_mut().trim_on_idle(&dev);
        assert_eq!(renderer.compositor().styled_cache.allocated_vram_bytes(), 0);
        assert_eq!(renderer.compositor().tone_map_cache.allocated_vram_bytes(), 0);
        assert!(renderer.compositor().targets.live_stroke_surface.is_none());
        assert!(renderer.compositor().targets.active_layer_base_surface.is_none());
        assert!(renderer.compositor().targets.active_unit_surface.is_none());
        assert!(renderer.compositor().targets.style_src.is_none());
        assert!(renderer.compositor().targets.style_composite_out.is_none());
        assert!(renderer.compositor().targets.impasto_height.is_none());

        // Subsequent normal + live-stroke render after idle trim MUST lazily reallocate cleanly!
        let _ = renderer.render_document_frame(
            &doc_a, None, &display, &vp, &cam, &[], false, false, &cursor, None, false,
        );
        let _ = renderer.render_document_frame(
            &doc_a, None, &display, &vp, &cam, &[dab], false, true, &cursor, None, true,
        );

        // 4. Render doc_b, then invalidate background doc_a (doc_b stays cached), then invalidate
        //    active doc_b (frees all optional targets & caches -> back to 1 surface!).
        let _ = renderer.render_document_frame(
            &doc_b, None, &display, &vp, &cam, &[], false, false, &cursor, None, false,
        );
        renderer.compositor_mut().invalidate_document(&doc_a.id);
        assert!(renderer
            .compositor()
            .doc_mask_cache
            .get_cached_view(&doc_a.id, "styled-layer")
            .is_none());
        assert!(renderer
            .compositor()
            .doc_mask_cache
            .get_cached_view(&doc_b.id, "styled-layer")
            .is_some());

        renderer.compositor_mut().invalidate_document(&doc_b.id);
        assert_eq!(renderer.compositor().doc_mask_cache.allocated_vram_bytes(), 0);
        assert_eq!(renderer.compositor().styled_cache.allocated_vram_bytes(), 0);
        assert_eq!(renderer.compositor().tone_map_cache.allocated_vram_bytes(), 0);
        assert_eq!(renderer.compositor().targets_allocated_surface_count(), 1);

        // Re-render doc_a cleanly after full active-document invalidation.
        let _ = renderer.render_document_frame(
            &doc_a, None, &display, &vp, &cam, &[], false, false, &cursor, None, false,
        );
        assert!(renderer.compositor().styled_cache.allocated_vram_bytes() > 0);

        // 5. Lowering render_scale from 1.0 -> 0.5 shrinks compositor targets immediately while
        //    presenting cleanly to the full physical swapchain without validation errors.
        let vram_full = renderer.compositor().targets_allocated_vram_bytes();
        let mut scaled_display = display.clone();
        scaled_display.render_scale = 0.5;
        let _ = renderer.render_document_frame(
            &doc_a,
            None,
            &scaled_display,
            &vp,
            &cam,
            &[],
            false,
            false,
            &cursor,
            None,
            false,
        );
        assert_eq!(renderer.compositor().targets.width, 160);
        assert_eq!(renderer.compositor().targets.height, 160);
        assert!(
            renderer.compositor().targets_allocated_vram_bytes() < vram_full,
            "expected render_scale=0.5 to reduce target VRAM below {vram_full}"
        );
    }
}
