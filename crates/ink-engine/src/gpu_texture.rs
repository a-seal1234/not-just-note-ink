//! Texture creation for every engine texture.
//!
//! wgpu creates D3D12 resources with `D3D12_HEAP_FLAG_CREATE_NOT_ZEROED` and clears them itself
//! before first use. Intel's D3D12 driver (reproduced on Iris Xe, 31.0.101.4502) does not survive
//! that: it stores all-zero blocks as "clear colour" and never writes that colour when it is zero,
//! because it expects the memory behind it to be zero already. When the memory was recycled from a
//! freed texture, every transparent texel then reads back as a constant left over from the old
//! contents: a faint 256×256 tint around strokes, which the next stroke bakes into the layer.
//! Neither clearing again nor copying zeros helps; only zeroed memory does.
//!
//! [`EngineTextures::create_engine_texture`] therefore allocates zeroed memory on Intel D3D12
//! devices and is plain `create_texture` everywhere else.

pub(crate) trait EngineTextures {
    /// Drop-in replacement for [`wgpu::Device::create_texture`] (see the module docs).
    fn create_engine_texture(&self, desc: &wgpu::TextureDescriptor<'_>) -> wgpu::Texture;
}

impl EngineTextures for wgpu::Device {
    fn create_engine_texture(&self, desc: &wgpu::TextureDescriptor<'_>) -> wgpu::Texture {
        #[cfg(target_os = "windows")]
        if let Some(texture) = intel_d3d12::create_zeroed_texture(self, desc) {
            return texture;
        }
        self.create_texture(desc)
    }
}

#[cfg(target_os = "windows")]
mod intel_d3d12 {
    use windows::Win32::Graphics::Direct3D12::*;
    use windows::Win32::Graphics::Dxgi::Common::*;

    const PCI_VENDOR_INTEL: u32 = 0x8086;

    /// `None` when the workaround does not apply or the allocation failed: the caller then goes
    /// through wgpu, which also reports invalid descriptors and out-of-memory as usual.
    pub(super) fn create_zeroed_texture(
        device: &wgpu::Device,
        desc: &wgpu::TextureDescriptor<'_>,
    ) -> Option<wgpu::Texture> {
        let info = device.adapter_info();
        if info.backend != wgpu::Backend::Dx12 || info.vendor != PCI_VENDOR_INTEL {
            return None;
        }
        let format = dxgi_format(desc.format)?;
        if !is_plain_2d(desc, &device.limits()) {
            return None;
        }

        let mut flags = D3D12_RESOURCE_FLAG_NONE;
        if desc.usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) {
            flags |= D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
        }
        if desc.usage.contains(wgpu::TextureUsages::STORAGE_BINDING) {
            flags |= D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS;
        }
        let raw_desc = D3D12_RESOURCE_DESC {
            Dimension: D3D12_RESOURCE_DIMENSION_TEXTURE2D,
            Alignment: 0,
            Width: u64::from(desc.size.width),
            Height: desc.size.height,
            DepthOrArraySize: desc.size.depth_or_array_layers as u16,
            MipLevels: desc.mip_level_count as u16,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Layout: D3D12_TEXTURE_LAYOUT_UNKNOWN,
            Flags: flags,
        };
        let heap = D3D12_HEAP_PROPERTIES {
            Type: D3D12_HEAP_TYPE_DEFAULT,
            ..Default::default()
        };

        let mut resource: Option<ID3D12Resource> = None;
        {
            // SAFETY: the raw device is only used for this call while the hal guard is alive, and
            // both descriptors outlive it.
            let hal = unsafe { device.as_hal::<wgpu::hal::api::Dx12>() }?;
            unsafe {
                // `D3D12_HEAP_FLAG_NONE` (instead of wgpu's `CREATE_NOT_ZEROED`) is the fix.
                hal.raw_device().CreateCommittedResource(
                    &heap,
                    D3D12_HEAP_FLAG_NONE,
                    &raw_desc,
                    D3D12_RESOURCE_STATE_COMMON,
                    None,
                    &mut resource,
                )
            }
            .ok()?;
        }

        // SAFETY: the resource was just created on this device from the same descriptor, its
        // contents are zeroed, and it is still in the COMMON state (`UNINITIALIZED` for wgpu).
        unsafe {
            let hal_texture = wgpu::hal::dx12::Device::texture_from_raw(
                resource?,
                desc.format,
                desc.dimension,
                desc.size,
                desc.mip_level_count,
                desc.sample_count,
            );
            Some(device.create_texture_from_hal::<wgpu::hal::api::Dx12>(
                hal_texture,
                desc,
                wgpu::TextureUses::UNINITIALIZED,
            ))
        }
    }

    /// wgpu does not validate imported textures, so anything unusual is left to it.
    fn is_plain_2d(desc: &wgpu::TextureDescriptor<'_>, limits: &wgpu::Limits) -> bool {
        let known_usages = wgpu::TextureUsages::COPY_SRC
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::STORAGE_BINDING
            | wgpu::TextureUsages::RENDER_ATTACHMENT;
        let size = desc.size;
        let max_mips = 32 - size.width.max(size.height).leading_zeros();
        desc.dimension == wgpu::TextureDimension::D2
            && desc.sample_count == 1
            && desc.view_formats.is_empty()
            && !desc.usage.is_empty()
            && known_usages.contains(desc.usage)
            && (1..=limits.max_texture_dimension_2d).contains(&size.width)
            && (1..=limits.max_texture_dimension_2d).contains(&size.height)
            && (1..=limits.max_texture_array_layers).contains(&size.depth_or_array_layers)
            && (1..=max_mips).contains(&desc.mip_level_count)
    }

    fn dxgi_format(format: wgpu::TextureFormat) -> Option<DXGI_FORMAT> {
        use wgpu::TextureFormat as F;
        Some(match format {
            F::R8Unorm => DXGI_FORMAT_R8_UNORM,
            F::R16Float => DXGI_FORMAT_R16_FLOAT,
            F::R32Float => DXGI_FORMAT_R32_FLOAT,
            F::Rg16Float => DXGI_FORMAT_R16G16_FLOAT,
            F::Rgba8Unorm => DXGI_FORMAT_R8G8B8A8_UNORM,
            F::Rgba8UnormSrgb => DXGI_FORMAT_R8G8B8A8_UNORM_SRGB,
            F::Bgra8Unorm => DXGI_FORMAT_B8G8R8A8_UNORM,
            F::Bgra8UnormSrgb => DXGI_FORMAT_B8G8R8A8_UNORM_SRGB,
            F::Rgba16Float => DXGI_FORMAT_R16G16B16A16_FLOAT,
            _ => return None,
        })
    }
}

/// GPU memory this process currently uses on the device's adapter (local + shared segments).
#[cfg(all(test, target_os = "windows"))]
pub(crate) fn process_gpu_memory(device: &wgpu::Device) -> Option<u64> {
    use windows::Win32::Graphics::Dxgi::*;
    let _ = device.poll(wgpu::PollType::wait_indefinitely());
    // SAFETY: plain COM queries on a live device; the output struct outlives each call.
    unsafe {
        let luid = device
            .as_hal::<wgpu::hal::api::Dx12>()?
            .raw_device()
            .GetAdapterLuid();
        let factory: IDXGIFactory4 = CreateDXGIFactory1().ok()?;
        let adapter: IDXGIAdapter3 = factory.EnumAdapterByLuid(luid).ok()?;
        let mut total = 0;
        for segment in [DXGI_MEMORY_SEGMENT_GROUP_LOCAL, DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL] {
            let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
            adapter.QueryVideoMemoryInfo(0, segment, &mut info).ok()?;
            total += info.CurrentUsage;
        }
        Some(total)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wgpu::TextureFormat::{Bgra8Unorm, R16Float, R8Unorm, Rgba16Float, Rgba8Unorm};

    const LAYERS: u32 = 32;
    const COUNT_NONZERO_WGSL: &str = r#"
@group(0) @binding(0) var tex: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> nonzero: atomic<u32>;
@compute @workgroup_size(16, 16, 1)
fn cs(@builtin(global_invocation_id) gid: vec3<u32>) {
    let c = textureLoad(tex, vec2<i32>(gid.xy), i32(gid.z), 0);
    // Formats without alpha load it as exactly 1.
    if (any(c.rgb != vec3<f32>(0.0)) || (c.a != 0.0 && c.a != 1.0)) {
        atomicAdd(&nonzero, 1u);
    }
}
"#;

    struct Probe {
        device: wgpu::Device,
        queue: wgpu::Queue,
        pipeline: wgpu::ComputePipeline,
    }

    impl Probe {
        fn new() -> Option<Self> {
            let instance = wgpu::Instance::default();
            let adapter = pollster::block_on(instance.request_adapter(&Default::default())).ok()?;
            let (device, queue) =
                pollster::block_on(adapter.request_device(&Default::default())).ok()?;
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: None,
                source: wgpu::ShaderSource::Wgsl(COUNT_NONZERO_WGSL.into()),
            });
            let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: None,
                layout: None,
                module: &module,
                entry_point: Some("cs"),
                compilation_options: Default::default(),
                cache: None,
            });
            Some(Self {
                device,
                queue,
                pipeline,
            })
        }

        fn desc(format: wgpu::TextureFormat) -> wgpu::TextureDescriptor<'static> {
            wgpu::TextureDescriptor {
                label: Some("texture-zero-probe"),
                size: wgpu::Extent3d {
                    width: 256,
                    height: 256,
                    depth_or_array_layers: LAYERS,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::COPY_DST
                    | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            }
        }

        /// Fills a texture with noise and frees it, so the driver hands its memory to the next one.
        fn leave_dirty_memory_behind(&self, format: wgpu::TextureFormat) {
            let texture = self.device.create_texture(&Self::desc(format));
            let bpp = format.block_copy_size(None).unwrap();
            let noise: Vec<u8> = (0..65_536 * bpp)
                .map(|n| (n.wrapping_mul(2_654_435_761) >> 13) as u8 & 0x3b)
                .collect();
            for z in 0..LAYERS {
                self.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d { x: 0, y: 0, z },
                        aspect: wgpu::TextureAspect::All,
                    },
                    &noise,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(256 * bpp),
                        rows_per_image: Some(256),
                    },
                    wgpu::Extent3d {
                        width: 256,
                        height: 256,
                        depth_or_array_layers: 1,
                    },
                );
            }
            self.queue.submit([]);
            crate::gpu_sync::wait_idle(&self.device).unwrap();
            texture.destroy();
            drop(texture);
            let _ = self.device.poll(wgpu::PollType::Poll);
        }

        fn clear_transparent(&self, texture: &wgpu::Texture) {
            let mut encoder = self.device.create_command_encoder(&Default::default());
            for layer in 0..LAYERS {
                let view = texture.create_view(&wgpu::TextureViewDescriptor {
                    dimension: Some(wgpu::TextureViewDimension::D2),
                    base_array_layer: layer,
                    array_layer_count: Some(1),
                    ..Default::default()
                });
                encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    ..Default::default()
                });
            }
            self.queue.submit(Some(encoder.finish()));
        }

        fn count_nonzero(&self, texture: &wgpu::Texture) -> u32 {
            let buffer = |usage| {
                self.device.create_buffer(&wgpu::BufferDescriptor {
                    label: None,
                    size: 4,
                    usage,
                    mapped_at_creation: false,
                })
            };
            let out = buffer(wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC);
            let readback = buffer(wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST);
            let view = texture.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2Array),
                ..Default::default()
            });
            let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.pipeline.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: out.as_entire_binding(),
                    },
                ],
            });
            let mut encoder = self.device.create_command_encoder(&Default::default());
            {
                let mut pass = encoder.begin_compute_pass(&Default::default());
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &bind_group, &[]);
                pass.dispatch_workgroups(16, 16, LAYERS);
            }
            encoder.copy_buffer_to_buffer(&out, 0, &readback, 0, 4);
            let submission = self.queue.submit(Some(encoder.finish()));
            let (tx, rx) = std::sync::mpsc::channel();
            readback.slice(..).map_async(wgpu::MapMode::Read, move |r| {
                let _ = tx.send(r);
            });
            crate::gpu_sync::wait_for_buffer_map(
                &self.device,
                &readback,
                Some(submission),
                &rx,
                "zero probe",
            )
            .unwrap();
            let mapped = readback.slice(..).get_mapped_range().unwrap();
            bytemuck::pod_read_unaligned(&mapped[..4])
        }
    }

    /// Transparent texels must read back as zero no matter what lived in that memory before.
    #[test]
    fn transparent_textures_stay_transparent_after_memory_reuse() {
        let _guard = crate::lock_dx12_test();
        let Some(probe) = Probe::new() else {
            eprintln!("Skipping texture zero test (no adapter available)");
            return;
        };
        let mut plain_wgpu_failures = 0;
        for format in [Rgba16Float, Rgba8Unorm, Bgra8Unorm, R8Unorm, R16Float] {
            for dirty in [Rgba16Float, Rgba8Unorm, R8Unorm] {
                for clear in [false, true] {
                    probe.leave_dirty_memory_behind(dirty);
                    let texture = probe.device.create_engine_texture(&Probe::desc(format));
                    if clear {
                        probe.clear_transparent(&texture);
                    }
                    assert_eq!(
                        probe.count_nonzero(&texture),
                        0,
                        "{format:?} after {dirty:?} (clear={clear}) shows stale memory"
                    );
                }
                // Control: tells whether this GPU has the driver bug at all.
                probe.leave_dirty_memory_behind(dirty);
                let plain = probe.device.create_texture(&Probe::desc(format));
                probe.clear_transparent(&plain);
                plain_wgpu_failures += u32::from(probe.count_nonzero(&plain) > 0);
            }
        }
        println!("plain wgpu textures with stale contents on this GPU: {plain_wgpu_failures}/15");
    }

    /// Dropping an engine texture must give its memory back.
    #[cfg(target_os = "windows")]
    #[test]
    fn dropped_textures_release_their_memory() {
        let _guard = crate::lock_dx12_test();
        let Some(probe) = Probe::new() else { return };
        if probe.device.adapter_info().device_type == wgpu::DeviceType::Cpu {
            // WARP does not report texture memory.
            return;
        }
        let Some(before) = process_gpu_memory(&probe.device) else {
            return;
        };
        let mut peak = before;
        // 64 × 16 MiB: a leak would show up as a full extra gigabyte.
        for _ in 0..64 {
            let texture = probe.device.create_engine_texture(&Probe::desc(Rgba16Float));
            probe.clear_transparent(&texture);
            peak = peak.max(process_gpu_memory(&probe.device).unwrap());
        }
        let after = process_gpu_memory(&probe.device).unwrap();
        let mib = |b: u64| b / (1 << 20);
        println!("GPU memory: {} → peak {} → {} MiB", mib(before), mib(peak), mib(after));
        assert!(peak >= before + (16 << 20), "the query does not see our textures");
        assert!(after < before + (128 << 20), "leaked {} MiB", mib(after - before));
    }

    /// Every engine texture has to go through [`EngineTextures::create_engine_texture`].
    #[test]
    fn engine_code_never_calls_wgpu_create_texture_directly() {
        fn visit(dir: &std::path::Path, offenders: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    visit(&path, offenders);
                    continue;
                }
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                if !name.ends_with(".rs") || name.ends_with("tests.rs") || name == "gpu_texture.rs" {
                    continue;
                }
                let source = std::fs::read_to_string(&path).unwrap();
                for (i, line) in source.lines().enumerate() {
                    if line.contains(".create_texture(") {
                        offenders.push(format!("{}:{}", path.display(), i + 1));
                    }
                }
            }
        }
        let mut offenders = Vec::new();
        visit(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut offenders,
        );
        assert!(
            offenders.is_empty(),
            "use create_engine_texture instead of create_texture in: {offenders:#?}"
        );
    }
}
