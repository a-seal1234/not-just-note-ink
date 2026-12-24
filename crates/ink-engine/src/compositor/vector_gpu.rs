//! Phase 2: GPU vector mesh offscreen render pass.
//!
//! Renders triangulated vector stroke outlines to a viewport-sized texture
//! using a flat-color fill shader. The resulting texture is drawn in the
//! Vector Layer's z-order slot (same compositing path as `PdfLinked`),
//! inheriting blend modes, opacity, clipping masks, and folder hierarchy.
//!
//! Vertex precision: the CPU pre-transforms document-space vertices to
//! screen space using f64 camera math (`(worldPos - camOrigin) * zoom`),
//! then casts to f32 for the GPU vertex buffer. This avoids jitter at
//! extreme zoom (25,600%) where f32 world-space precision is insufficient.

use std::collections::HashMap;
use wgpu::util::DeviceExt;

/// Per-layer transient vector texture cache.
/// Textures are viewport-sized RGBA8, recreated on viewport resize.
pub struct VectorTextureCache {
    textures: HashMap<String, VectorLayerTexture>,
    viewport_w: u32,
    viewport_h: u32,
}

struct VectorLayerTexture {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
}

impl VectorTextureCache {
    pub fn new() -> Self {
        Self {
            textures: HashMap::new(),
            viewport_w: 0,
            viewport_h: 0,
        }
    }

    /// Ensure a texture exists for the given layer at the current viewport size.
    /// Recreates if the viewport changed.
    pub fn ensure_texture(
        &mut self,
        device: &wgpu::Device,
        layer_id: &str,
        vp_w: u32,
        vp_h: u32,
    ) {
        if self.viewport_w != vp_w || self.viewport_h != vp_h {
            // Viewport changed — invalidate all textures
            self.textures.clear();
            self.viewport_w = vp_w;
            self.viewport_h = vp_h;
        }

        self.textures
            .entry(layer_id.to_string())
            .or_insert_with(|| {
                let texture = device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("ink-vector-layer-texture"),
                    size: wgpu::Extent3d {
                        width: vp_w.max(1),
                        height: vp_h.max(1),
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1, // MSAA disabled for WebGPU compatibility
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::RENDER_ATTACHMENT
                        | wgpu::TextureUsages::COPY_SRC,
                    view_formats: &[],
                });
                let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
                VectorLayerTexture { texture, view }
            });
    }

    /// Get the texture view for a layer (None if not cached).
    pub fn get_view(&self, layer_id: &str) -> Option<&wgpu::TextureView> {
        self.textures.get(layer_id).map(|t| &t.view)
    }

    /// Clear all cached textures (e.g., on document close).
    pub fn clear(&mut self) {
        self.textures.clear();
    }
}

/// Uniform data for the vector mesh fill shader.
#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
pub struct VectorMeshUniforms {
    /// Fill color [r, g, b, a] (0–1 range).
    pub color: [f32; 4],
}

/// GPU resources for the vector mesh offscreen render pass.
pub struct VectorMeshPipeline {
    pub pipeline: wgpu::RenderPipeline,
    pub bind_group_layout: wgpu::BindGroupLayout,
    pub uniform_buffer: wgpu::Buffer,
    pub vertex_buffer: wgpu::Buffer,
    pub index_buffer: wgpu::Buffer,
    pub vertex_capacity: usize,
    pub index_capacity: usize,
}

impl VectorMeshPipeline {
    pub fn new(device: &wgpu::Device) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-vector-mesh-shader"),
            source: wgpu::ShaderSource::Wgsl(
                crate::compositor::shaders::vector_mesh::build_vector_mesh_shader_wgsl().into(),
            ),
        });

        let bind_group_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-vector-mesh-bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });

        let uniform_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-vector-mesh-uniform"),
            size: std::mem::size_of::<VectorMeshUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let initial_vertex_cap = 1024 * std::mem::size_of::<[f32; 2]>();
        let initial_index_cap = 1024 * std::mem::size_of::<u32>();

        let vertex_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-vector-mesh-vertices"),
            size: initial_vertex_cap as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let index_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-vector-mesh-indices"),
            size: initial_index_cap as u64,
            usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-vector-mesh-pipeline-layout"),
            bind_group_layouts: &[Some(&bind_group_layout)],
            immediate_size: 0,
        });

        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-vector-mesh-pipeline"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[wgpu::VertexAttribute {
                        format: wgpu::VertexFormat::Float32x2,
                        offset: 0,
                        shader_location: 0,
                    }],
                })],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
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

        Self {
            pipeline,
            bind_group_layout,
            uniform_buffer,
            vertex_buffer,
            index_buffer,
            vertex_capacity: initial_vertex_cap,
            index_capacity: initial_index_cap,
        }
    }

    /// Upload mesh data and render to the given texture view.
    pub fn render_to_texture(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        target_view: &wgpu::TextureView,
        vertices: &[[f32; 2]],
        indices: &[u32],
        color: &[f32; 4],
        vp_w: u32,
        vp_h: u32,
    ) {
        if vertices.is_empty() || indices.is_empty() {
            // Just clear the texture to transparent
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-vector-mesh-clear"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target_view,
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
            drop(pass);
            return;
        }

        // Resize buffers if needed
        let vertex_bytes = vertices.len() * std::mem::size_of::<[f32; 2]>();
        let index_bytes = indices.len() * std::mem::size_of::<u32>();
        if vertex_bytes > self.vertex_capacity {
            self.vertex_buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-vector-mesh-vertices"),
                size: (vertex_bytes * 2) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.vertex_capacity = vertex_bytes * 2;
        }
        if index_bytes > self.index_capacity {
            self.index_buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-vector-mesh-indices"),
                size: (index_bytes * 2) as u64,
                usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.index_capacity = index_bytes * 2;
        }

        // Upload data
        let vertex_bytes_slice: &[u8] = bytemuck::cast_slice(vertices);
        queue.write_buffer(&self.vertex_buffer, 0, vertex_bytes_slice);
        let index_bytes_slice: &[u8] = bytemuck::cast_slice(indices);
        queue.write_buffer(&self.index_buffer, 0, index_bytes_slice);

        // Upload uniform
        let uniforms = VectorMeshUniforms { color: *color };
        queue.write_buffer(&self.uniform_buffer, 0, bytemuck::bytes_of(&uniforms));

        // Create bind group
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-vector-mesh-bg"),
            layout: &self.bind_group_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: self.uniform_buffer.as_entire_binding(),
            }],
        });

        // Render pass
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-vector-mesh-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target_view,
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

        pass.set_viewport(0.0, 0.0, vp_w as f32, vp_h as f32, 0.0, 1.0);
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &bind_group, &[]);
        pass.set_vertex_buffer(0, self.vertex_buffer.slice(..));
        pass.set_index_buffer(self.index_buffer.slice(..), wgpu::IndexFormat::Uint32);
        pass.draw_indexed(0..indices.len() as u32, 0, 0..1);
    }
}