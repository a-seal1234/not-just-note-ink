//! GPU vector layer rendering powered by `vello_gpu` (sparse-strip wgpu backend).
//!
//! Renders vector strokes into per-`(doc_id, layer_id)` premultiplied `Rgba8Unorm` textures
//! matching `compositor/shaders/blit.rs` (`src_premul`). Encodes directly onto the caller's
//! `&mut wgpu::CommandEncoder` with zero extra `queue.submit()` calls.
//!
//! Because each `vello_gpu::Renderer` owns single-frame shared GPU staging/alpha/strip buffers
//! that must not be overwritten before `queue.submit()`, [`VelloVectorPass`] maintains a small
//! reusable pool of `(Renderer, Resources)` slots — one slot per vector layer rendered within
//! the same `CommandEncoder`. Static layers whose `(vp_w, vp_h, camera_sig, layer_version,
//! in_flight_sig)` signature is unchanged skip re-rendering entirely (0 GPU work per frame).

use crate::gpu_texture::EngineTextures;
use crate::types::CameraState;
use crate::vector::{
    doc_to_phys_affine, emit_vector_layer, to_kurbo_fill, to_kurbo_stroke, InFlightVectorStroke,
    VectorFillRule, VectorLayerState, VectorRenderSink, VectorStrokeParams,
};
use kurbo::{Affine, BezPath};
use std::collections::HashMap;
use vello_gpu::color::{AlphaColor, Srgb};
use vello_gpu::{
    AtlasConfig, ClearSettings, LayersConfig, MemorySettings, RenderOptions, RenderSettings,
    RenderTarget, RenderTargetConfig, Renderer, Resources, Scene, TargetInit, TextureBindings,
};

/// Per-`(doc_id, layer_id)` transient premultiplied `Rgba8Unorm` vector layer texture cache.
pub struct VectorTextureCache {
    textures: HashMap<(String, String), VectorLayerTexture>,
    viewport_w: u32,
    viewport_h: u32,
}

struct VectorLayerTexture {
    _texture: wgpu::Texture,
    view: wgpu::TextureView,
    sig: u64,
}

impl Default for VectorTextureCache {
    fn default() -> Self {
        Self::new()
    }
}

impl VectorTextureCache {
    pub fn new() -> Self {
        Self {
            textures: HashMap::new(),
            viewport_w: 0,
            viewport_h: 0,
        }
    }

    /// Ensures a premultiplied `Rgba8Unorm` texture exists for `(doc_id, layer_id)` at `(vp_w, vp_h)`.
    /// Recreates all cached textures if the viewport size changed.
    pub fn ensure_texture(
        &mut self,
        device: &wgpu::Device,
        doc_id: &str,
        layer_id: &str,
        vp_w: u32,
        vp_h: u32,
    ) {
        let w = vp_w.max(1);
        let h = vp_h.max(1);
        if self.viewport_w != w || self.viewport_h != h {
            self.textures.clear();
            self.viewport_w = w;
            self.viewport_h = h;
        }

        let key = (doc_id.to_string(), layer_id.to_string());
        self.textures.entry(key).or_insert_with(|| {
            let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
                label: Some("ink-vector-layer-texture"),
                size: wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            VectorLayerTexture {
                _texture: texture,
                view,
                sig: 0,
            }
        });
    }

    #[inline]
    pub fn get_view(&self, doc_id: &str, layer_id: &str) -> Option<&wgpu::TextureView> {
        self.textures
            .get(&(doc_id.to_string(), layer_id.to_string()))
            .map(|t| &t.view)
    }

    #[inline]
    pub fn get_sig(&self, doc_id: &str, layer_id: &str) -> Option<u64> {
        self.textures
            .get(&(doc_id.to_string(), layer_id.to_string()))
            .map(|t| t.sig)
    }

    #[inline]
    pub fn set_sig(&mut self, doc_id: &str, layer_id: &str, sig: u64) {
        if let Some(entry) = self
            .textures
            .get_mut(&(doc_id.to_string(), layer_id.to_string()))
        {
            entry.sig = sig;
        }
    }

    /// Evicts a single layer's cached texture (e.g. when cleared/erased empty or deleted).
    pub fn evict_layer(&mut self, doc_id: &str, layer_id: &str) {
        self.textures
            .remove(&(doc_id.to_string(), layer_id.to_string()));
    }

    /// Evicts all cached textures belonging to `doc_id` (fixes cross-document bleed/leaks).
    pub fn evict_document(&mut self, doc_id: &str) {
        self.textures.retain(|(d, _), _| d != doc_id);
    }

    /// Retains only layers in `keep_layer_ids` for `doc_id` (prunes deleted layers).
    pub fn retain_doc_layers(&mut self, doc_id: &str, mut keep: impl FnMut(&str) -> bool) {
        self.textures.retain(|(d, l), _| d != doc_id || keep(l));
    }

    /// Clears all cached textures (e.g. on closing all documents / Home screen).
    pub fn clear(&mut self) {
        self.textures.clear();
        self.viewport_w = 0;
        self.viewport_h = 0;
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.textures.is_empty()
    }
}

/// Thin [`VectorRenderSink`] adapter over `vello_gpu::Scene`.
struct VelloGpuSink<'a> {
    scene: &'a mut Scene,
}

impl VectorRenderSink for VelloGpuSink<'_> {
    fn fill_path(&mut self, path: &BezPath, fill_rule: VectorFillRule, rgba: [f32; 4]) {
        self.scene.set_transform(Affine::IDENTITY);
        self.scene.set_fill_rule(to_kurbo_fill(fill_rule));
        self.scene.set_paint(AlphaColor::<Srgb>::new(rgba));
        self.scene.fill_path(path);
    }

    fn stroke_path(&mut self, path: &BezPath, style: &VectorStrokeParams, rgba: [f32; 4]) {
        self.scene.set_transform(Affine::IDENTITY);
        self.scene.set_stroke(to_kurbo_stroke(style));
        self.scene.set_paint(AlphaColor::<Srgb>::new(rgba));
        self.scene.stroke_path(path);
    }
}

struct RendererSlot {
    renderer: Renderer,
    resources: Resources,
    config_w: u16,
    config_h: u16,
}

/// Lazy-initialized `vello_gpu` vector pass supporting multiple dirty layers inside a single
/// `wgpu::CommandEncoder` without overwriting shared GPU staging/strip buffers.
pub struct VelloVectorPass {
    slots: Vec<RendererSlot>,
    next_slot: usize,
    empty_bindings: TextureBindings,
}

impl Default for VelloVectorPass {
    fn default() -> Self {
        Self::new()
    }
}

impl VelloVectorPass {
    pub fn new() -> Self {
        Self {
            slots: Vec::new(),
            next_slot: 0,
            empty_bindings: TextureBindings::new(),
        }
    }

    /// Resets the per-encoder slot cursor. Call once before rendering vector layers for a new
    /// `wgpu::CommandEncoder` (viewport frame, export chunk, or thumbnail).
    #[inline]
    pub fn begin_encoder(&mut self) {
        self.next_slot = 0;
    }

    #[inline(never)]
    fn acquire_slot_index(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        w: u16,
        h: u16,
    ) -> usize {
        let idx = self.next_slot;
        self.next_slot += 1;
        if idx >= self.slots.len() {
            let config = RenderTargetConfig {
                format: wgpu::TextureFormat::Rgba8Unorm,
                width: w.max(1),
                height: h.max(1),
            };
            // Vector layers contain pure paths (no glyphs/images), so disable eager glyph atlas allocation.
            let settings = RenderSettings::default().with_memory_settings(MemorySettings {
                glyph_atlas_config: AtlasConfig {
                    initial_atlas_count: 0,
                    ..AtlasConfig::default()
                },
                layers_config: LayersConfig::default(),
            });
            let (renderer, resources) = Renderer::new_with(device, queue, &config, settings);
            self.slots.push(RendererSlot {
                renderer,
                resources,
                config_w: config.width,
                config_h: config.height,
            });
        } else {
            let slot = &mut self.slots[idx];
            if slot.config_w < w || slot.config_h < h {
                slot.config_w = slot.config_w.max(w);
                slot.config_h = slot.config_h.max(h);
            }
        }
        idx
    }

    /// Renders a single vector layer into `target_view` (premultiplied `Rgba8Unorm`) on `encoder`.
    /// Clears to transparent before drawing. Uses `f64` camera math & AABB culling via
    /// [`emit_vector_layer`] so `vello_gpu` always receives viewport-range coordinates.
    #[allow(clippy::too_many_arguments)]
    pub fn render_layer(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        target_view: &wgpu::TextureView,
        state: &VectorLayerState,
        in_flight: Option<&InFlightVectorStroke>,
        camera: &CameraState,
        doc_w: f64,
        doc_h: f64,
        dpr: f64,
        vp_w: u32,
        vp_h: u32,
    ) {
        let w = vp_w.clamp(1, u16::MAX as u32) as u16;
        let h = vp_h.clamp(1, u16::MAX as u32) as u16;

        let mut scene = Scene::new(w, h);
        let cam_affine = doc_to_phys_affine(camera, doc_w, doc_h, dpr);
        let mut sink = VelloGpuSink { scene: &mut scene };
        emit_vector_layer(state, in_flight, cam_affine, w as f64, h as f64, &mut sink);

        let slot_idx = self.acquire_slot_index(device, queue, w, h);
        let mut options = RenderOptions::default();
        options.target_init = TargetInit::Clear(ClearSettings::Viewport {
            color: AlphaColor::TRANSPARENT,
        });
        options.offset = (0, 0);

        let target = RenderTarget {
            view: target_view,
            depth_view: None,
        };
        let slot = &mut self.slots[slot_idx];
        if let Err(err) = slot.renderer.render(
            &scene,
            &mut slot.resources,
            encoder,
            target,
            &self.empty_bindings,
            options,
        ) {
            #[cfg(target_arch = "wasm32")]
            web_sys::console::warn_1(&format!("[vello_gpu] vector render error: {err:?}").into());
            #[cfg(not(target_arch = "wasm32"))]
            eprintln!("[vello_gpu] vector render error: {err:?}");
        }
    }
}

/// Computes a deterministic signature for a vector layer's rendered texture so unchanged
/// layers skip re-rendering on subsequent frames.
pub fn compute_vector_layer_render_sig(
    vp_w: u32,
    vp_h: u32,
    camera: &CameraState,
    dpr: f64,
    layer_version: u64,
    layer_brush_rev: u64,
    preview_gen: u64,
    in_flight: Option<&InFlightVectorStroke>,
) -> u64 {
    use std::hash::{Hash, Hasher};
    // Simple FNV-1a hasher (matches renderer.rs).
    struct Fnv(u64);
    impl Hasher for Fnv {
        fn finish(&self) -> u64 {
            self.0
        }
        fn write(&mut self, bytes: &[u8]) {
            for &b in bytes {
                self.0 ^= u64::from(b);
                self.0 = self.0.wrapping_mul(0x0000_0100_0000_01B3);
            }
        }
    }
    let mut h = Fnv(0xcbf2_9ce4_8422_2325);
    vp_w.hash(&mut h);
    vp_h.hash(&mut h);
    camera.pan_x.to_bits().hash(&mut h);
    camera.pan_y.to_bits().hash(&mut h);
    camera.zoom.to_bits().hash(&mut h);
    camera.rotation.to_bits().hash(&mut h);
    camera.flip_x.hash(&mut h);
    camera.flip_y.hash(&mut h);
    dpr.to_bits().hash(&mut h);
    layer_version.hash(&mut h);
    layer_brush_rev.hash(&mut h);
    preview_gen.hash(&mut h);
    if let Some(active) = in_flight {
        1u8.hash(&mut h);
        active.temp_id.hash(&mut h);
        active.knots.len().hash(&mut h);
        if let Some(last) = active.knots.last() {
            last.x.to_bits().hash(&mut h);
            last.y.to_bits().hash(&mut h);
            last.width.to_bits().hash(&mut h);
        }
    } else {
        0u8.hash(&mut h);
    }
    h.finish()
}
