//! [NJN] Seam #2 — renderer subsystems extracted from `renderer.rs`.
//!
//! Vector GPU render pass, layer quads, neighbor ghosts, and world-layout /
//! multi-page helpers. Declared as a child of `crate::compositor::renderer`
//! via `#[path]` so these impl blocks can reach `WgpuCompositor`'s private
//! fields without widening their visibility. Upstream `renderer.rs` keeps
//! only the 1-3 line `// [NJN]` seam calls (init, render pass, resize/cleanup).

use super::*;
use crate::compositor::shaders::{
    build_layer_quad_normal_shader_wgsl, build_layer_quad_shader_wgsl, NEIGHBOR_GHOST_WGSL,
};
use crate::document::{
    Document, LayerNodeMeta, LayerQuadSlot, LayerType, NeighborPageSlot, NeighborSlotTexture,
};
use crate::gpu_texture::EngineTextures;
use crate::types::CameraState;
use std::borrow::Cow;
use std::collections::HashMap;

// ---- Phase 2 debug logging ----
// Phase 2 debug: log to browser console on wasm32, stderr elsewhere.
#[cfg(target_arch = "wasm32")]
pub(super) fn vec_log(msg: &str) {
    web_sys::console::log_1(&msg.into());
}
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn vec_log(msg: &str) {
    eprintln!("{}", msg);
}
// ---- Layer-quad GPU texture cache ----
impl LayerQuadGpuCache {
    pub(super) fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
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

    pub(super) fn sync_slot(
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

    pub(super) fn views_for(&self, doc_id: &str, layer_id: &str) -> (&wgpu::TextureView, &wgpu::TextureView) {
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

    pub(super) fn invalidate_document(&mut self, doc_id: &str) {
        self.textures.retain(|(d, _, _), entry| {
            if d == doc_id {
                self.total_bytes = self.total_bytes.saturating_sub(entry.bytes);
                false
            } else {
                true
            }
        });
    }

    pub(super) fn clear(&mut self) {
        self.textures.clear();
        self.total_bytes = 0;
    }

    pub(super) fn allocated_vram_bytes(&self) -> u64 {
        self.total_bytes
    }
}
// ---- Neighbor ghost page cache ----
impl NeighborGhostGpuCache {
    pub(super) fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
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

    pub(super) fn sync_slot(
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

    pub(super) fn view_for(&self, doc_id: &str, page_id: &str) -> &wgpu::TextureView {
        self.textures
            .get(&(doc_id.to_string(), page_id.to_string()))
            .map(|e| &e.view)
            .unwrap_or(&self.fallback_view)
    }

    pub(super) fn invalidate_document(&mut self, doc_id: &str) {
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
impl CompositorPipelines {
    pub(super) fn build_layer_quad_pipeline(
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

    pub(super) fn get_layer_quad_normal(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_quad_normal.get_or_init(|| {
            self.build_layer_quad_pipeline(
                device,
                "ink-comp-layer-quad-normal",
                build_layer_quad_normal_shader_wgsl(),
                wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING,
            )
        })
    }

    pub(super) fn get_layer_quad_blend(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
        self.layer_quad_blend.get_or_init(|| {
            self.build_layer_quad_pipeline(
                device,
                "ink-comp-layer-quad-blend",
                build_layer_quad_shader_wgsl(),
                wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING,
            )
        })
    }

    pub(super) fn get_layer_quad_atop(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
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
    pub(super) fn get_neighbor_ghost(&self, device: &wgpu::Device) -> &wgpu::RenderPipeline {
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
}
impl WgpuCompositor {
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

            let sig = crate::compositor::vector_gpu::compute_vector_layer_render_sig(
                vp_w,
                vp_h,
                camera,
                dpr,
                layer.grid.layer_version,
                layer.meta.vector_strokes.as_ref().map(|s| s.layer_brush_rev).unwrap_or(0),
                doc.preview_gen,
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
                .get_or_insert_with(crate::compositor::vector_gpu::VelloVectorPass::new);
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
}

/// Hashes the Continuous-Scroll ghost state (slot geometry + backdrop + opacity + texture
/// versions) so adding, removing, moving, or re-texturing a neighbor page forces a
/// single-pass recomposite. Empty slots hash to a stable constant => zero overhead in
/// single-page mode (the sig is compared, never used for anything else).
pub(super) fn compute_neighbor_ghosts_sig(doc: &Document) -> u64 {
    compute_ghosts_sig(&doc.neighbor_slots, |pid| doc.neighbor_slot_texture(pid))
}
pub(super) fn compute_ghosts_sig<'a>(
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
pub(super) fn empty_ghosts_sig() -> u64 {
    compute_ghosts_sig(&[], |_| None)
}

/// Renders a decoupled `LayerType::PdfLinked` quad (`base` full-page + optional `lod`
/// viewport sub-rect) in exact document space, bypassing `SparseLayerGrid` and `GpuTilePool`.
#[allow(clippy::too_many_arguments)]
pub(super) fn render_layer_quad(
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
pub(super) fn render_neighbor_ghosts(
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

/// Phase 2: Draw a Vector Layer's pre-rendered GPU texture as a screen-aligned
/// quad. The texture is already in screen space (camera transform applied in
/// the offscreen pass), so this is a simple 1:1 blit — no camera transform
/// duplication. Inherits blend modes, opacity, clipping masks, and folder
/// hierarchy from the existing compositing pipeline.
#[allow(clippy::too_many_arguments)]
pub(super) fn render_vector_layer_texture(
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
