//! Sparse GPU `Rgba16Float` Color + `R16Float` Impasto Heightfield + Lazy Ground-Layer Tile Pools.
//!
//! Eliminates 100% of CPU `readPixels` stalls during active strokes:
//! - Touched `256×256` active-layer tiles are copied from `GpuTilePool` directly on GPU into
//!   sparse `color_pool` (`Rgba16Float`) and `height_pool` (`R16Float`) arrays.
//! - When `mixGroundColor == true`, visible layers below the active layer are composited
//!   on-demand per touched tile coordinate directly on GPU into `ground_pool` (`Rgba16Float`)
//!   at exact 1:1 document resolution — zero CPU readback, independent of zoom/pan/rotation!
//! - Compute shaders write safely into reusable `256×256` `rgba16float` + `r32float` scratch
//!   storage textures (100% DX12/WGSL portable without optional format extensions), then copy
//!   color -> `color_pool[slot]` and hardware-blit `r32float -> R16Float` into `height_pool[slot]`.
//! - On stroke finish (`commit_to_layer`), writes updated tiles straight into `GpuTilePool`
//!   and produces `(color_tiles, impasto_height_tiles)` for CoW `SparseLayerGrid` + Undo/Redo.

use crate::gpu_texture::EngineTextures;
use crate::compositor::layer_tree::{
    build_layer_tree, folder_is_true_pass_through, group_tree_nodes_for_compositing,
    layer_has_active_mask, LayerTreeNode,
};
use crate::compositor::shaders::{blend_mode_to_code, BLEND_MODES_WGSL};
use crate::document::{BlendMode, Document, LayerNode, LayerType};
use crate::memory::{GpuTileKey, GpuTilePool, ScratchBackend};
use crate::tiles::{allocate_tile_version, TileCoord, BYTES_32BIT, BYTES_R16F, TILE_SIZE};
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::collections::HashMap;
use std::num::NonZeroU64;
use std::sync::{Arc, OnceLock};
#[cfg(target_arch = "wasm32")]
use std::sync::{Mutex, atomic::{AtomicBool, Ordering}};

const NP_UNIFORM_STRIDE: u64 = 256;

/// Fullscreen 1-triangle hardware blit converting `R32Float` compute scratch -> `R16Float` height slice.
/// Supports both single-tile (`instance_index = 0`) and 4×4 batched `1024×1024` scratch (`instance_index = 0..16`).
const R32F_TO_R16F_BLIT_WGSL: &str = r#"
@group(0) @binding(0) var src_h: texture_2d<f32>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) @interpolate(flat) tile_offset: vec2<i32>,
};

@vertex
fn vs_main(
    @builtin(vertex_index) vid: u32,
    @builtin(instance_index) inst: u32,
) -> VsOut {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(3.0, -1.0),
        vec2<f32>(-1.0, 3.0),
    );
    var out: VsOut;
    out.pos = vec4<f32>(pos[vid], 0.0, 1.0);
    out.tile_offset = vec2<i32>(i32((inst & 3u) * 256u), i32((inst >> 2u) * 256u));
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let h = textureLoad(src_h, vec2<i32>(in.pos.xy) + in.tile_offset, 0).r;
    return vec4<f32>(max(h, 0.0), 0.0, 0.0, 1.0);
}
"#;

/// Builds the GPU compute shader compositing one lower visible layer tile (`src_slot` in
/// `GpuTilePool`) or an isolated group texture (`src_slot < 0` -> `src_group_tex`) onto a
/// `256×256` `Rgba16Float` ground accumulation tile (exact 1:1 document space for `mixGroundColor`),
/// honoring all 28 blend modes, effective folder opacity, sparse layer masks, and clipping masks!
fn build_ground_composite_wgsl() -> String {
    format!(
        r#"
struct GroundLayerUniforms {{
    src_slot: i32,
    opacity: f32,
    is_first: u32,
    blend_mode: u32,
    mask_slot: i32,
    mask_default: f32,
    source_atop: u32,
    _pad: u32,
}};

@group(0) @binding(0) var<uniform> u: GroundLayerUniforms;
@group(0) @binding(1) var pool_atlas: texture_2d_array<f32>;
@group(0) @binding(2) var mask_atlas: texture_2d_array<f32>;
@group(0) @binding(3) var src_group_tex: texture_2d<f32>;
@group(0) @binding(4) var prev_ground: texture_2d<f32>;
@group(0) @binding(5) var dst_ground: texture_storage_2d<rgba16float, write>;

{BLEND_MODES_WGSL}

@compute @workgroup_size(16, 16, 1)
fn cs_composite_ground(@builtin(global_invocation_id) gid: vec3<u32>) {{
    if (gid.x >= 256u || gid.y >= 256u) {{
        return;
    }}
    let p = vec2<i32>(i32(gid.x), i32(gid.y));
    var dst = vec4<f32>(0.0);
    if (u.is_first == 0u) {{
        dst = textureLoad(prev_ground, p, 0);
    }}

    var src_raw = vec4<f32>(0.0);
    if (u.src_slot >= 0) {{
        src_raw = textureLoad(pool_atlas, p, u.src_slot, 0);
    }} else {{
        src_raw = textureLoad(src_group_tex, p, 0);
    }}

    var mask_v = u.mask_default;
    if (u.mask_slot >= 0) {{
        mask_v = textureLoad(mask_atlas, p, u.mask_slot, 0).r;
    }}
    let sa = clamp(src_raw.a * u.opacity * clamp(mask_v, 0.0, 1.0), 0.0, 1.0);
    if (sa > 1e-5) {{
        // Both GpuTilePool and ground_tex store straight sRGB RGBA16F.
        let cs = clamp(src_raw.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
        let da = clamp(dst.a, 0.0, 1.0);
        let cb = clamp(dst.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
        var blended_cs = cs;
        if (u.blend_mode != 0u && u.blend_mode != 12u && da > 1e-5) {{
            blended_cs = evaluate_blend_mode(cb, cs, u.blend_mode);
        }}

        if (u.source_atop != 0u) {{
            // Clipped layer (source-atop): strictly preserve base alpha `da`, blend RGB inside it.
            if (da > 1e-5) {{
                let rgb = mix(cb, blended_cs, sa);
                dst = vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), da);
            }}
        }} else {{
            let out_a = sa + da * (1.0 - sa);
            if (out_a > 1e-5) {{
                let cs_eff = mix(cs, blended_cs, da);
                let rgb = (cs_eff * sa + cb * da * (1.0 - sa)) / out_a;
                dst = vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), out_a);
            }}
        }}
    }}
    textureStore(dst_ground, p, dst);
}}
"#
    )
}

/// GPU compute shader packing straight `Rgba16Float` tiles directly into 4×4 Bayer-dithered
/// packed `u32` RGBA8 (256 KB/tile instead of 512 KB/tile) batched up to 16 tiles (`4×4`) per
/// dispatch (pure 2D `gid.xy`, zero `gid.z`), removing 100% of CPU conversion work!
const NP_PACK_RGBA8_WGSL: &str = r#"
struct NpPackUniforms {
    src_slot: i32,
    out_tile_idx: u32,
    _pad0: u32,
    _pad1: u32,
};

struct NpPackBatch {
    jobs: array<NpPackUniforms, 16>,
};

@group(0) @binding(0) var<uniform> batch: NpPackBatch;
@group(0) @binding(1) var src_color_atlas: texture_2d_array<f32>;
@group(0) @binding(2) var<storage, read_write> out_rgba8_buf: array<u32>;

const BAYER_4X4: array<f32, 16> = array<f32, 16>(
    -0.46875,  0.03125, -0.34375,  0.15625,
     0.28125, -0.21875,  0.40625, -0.09375,
    -0.28125,  0.21875, -0.40625,  0.09375,
     0.46875, -0.03125,  0.34375, -0.15625,
);

fn quantize_dither(v_in: f32, dither: f32) -> u32 {
    let v = clamp(v_in, 0.0, 1.0);
    if (v <= 0.0) {
        return 0u;
    }
    if (v >= 1.0) {
        return 255u;
    }
    return u32(floor(clamp(v * 255.0 + dither, 0.0, 255.0) + 0.5));
}

@compute @workgroup_size(16, 16, 1)
fn cs_pack_rgba8(@builtin(global_invocation_id) gid: vec3<u32>) {
    let tile_col = gid.x >> 8u;
    let tile_row = gid.y >> 8u;
    if (tile_col >= 4u || tile_row >= 4u) {
        return;
    }
    let u = batch.jobs[tile_row * 4u + tile_col];
    if (u.src_slot < 0) {
        return;
    }
    let local_x = gid.x & 255u;
    let local_y = gid.y & 255u;
    let xy = vec2<i32>(i32(local_x), i32(local_y));
    let c = textureLoad(src_color_atlas, xy, u.src_slot, 0);
    let dither = BAYER_4X4[(local_y & 3u) * 4u + (local_x & 3u)];
    let r = quantize_dither(c.r, dither);
    let g = quantize_dither(c.g, dither);
    let b = quantize_dither(c.b, dither);
    let a = quantize_dither(c.a, dither);
    let flat = u.out_tile_idx * 65536u + local_y * 256u + local_x;
    out_rgba8_buf[flat] = r | (g << 8u) | (b << 16u) | (a << 24u);
}
"#;

const NP_PACK_BATCH_TILES: usize = 16;
const NP_PACK_BATCH_BYTES: u64 =
    (NP_PACK_BATCH_TILES * std::mem::size_of::<NpPackUniforms>()) as u64;
const _: () = assert!(NP_PACK_BATCH_BYTES == NP_UNIFORM_STRIDE);

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct NpPackUniforms {
    src_slot: i32,
    out_tile_idx: u32,
    _pad0: u32,
    _pad1: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct GroundLayerUniforms {
    src_slot: i32,
    opacity: f32,
    is_first: u32,
    blend_mode: u32,
    mask_slot: i32,
    mask_default: f32,
    source_atop: u32,
    _pad: u32,
}

#[derive(Clone, Copy)]
enum GroundStepOp {
    /// Composite a tile from `pool_atlas` directly onto the main ground scratch (`A <-> B`).
    LayerToMain { uniform_idx: usize },
    /// Composite a tile from `pool_atlas` onto the isolated group scratch (`C <-> D`).
    LayerToGroup { uniform_idx: usize },
    /// Composite the active isolated group scratch (`C` or `D`) onto the main ground scratch (`A <-> B`).
    FlushGroupToMain { uniform_idx: usize },
}

/// Prepared GPU tile-initialization plan encoded into the caller's single `CommandEncoder`.
pub struct InitTilesPlan {
    tile_inits: Vec<TileInitOp>,
    ground_inits: Vec<GroundInitOp>,
    pinned_color_slots: Vec<u32>,
    pinned_mask_slots: Vec<u32>,
    pinned_impasto_slots: Vec<u32>,
}

struct TileInitOp {
    dst_slot: u32,
    color_src_slot: Option<u32>,
    height_src_slot: Option<u32>,
}

struct GroundInitOp {
    dst_slot: u32,
    steps: Vec<GroundStepOp>,
    has_main_write: bool,
}

/// Output of committing an active GPU natural-paint / impasto stroke back to CPU CoW tiles.
pub struct CommittedNaturalPaintBatch {
    /// `(coord, rgba8_256kb, gpu_slot_version)` ready for `SparseLayerGrid::apply_gpu_committed_tiles`.
    pub color_tiles: Vec<(TileCoord, Vec<u8>, u64)>,
    /// `(coord, r16f_128kb, gpu_slot_version)` ready for `SparseLayerGrid::apply_gpu_committed_impasto_tiles`.
    pub impasto_tiles: Vec<(TileCoord, Vec<u8>, u64)>,
}

/// WASM (TASK-214 perf): bounded free-list pool of reusable `MAP_READ` staging
/// buffers for the NaturalPaint async commit path. Mirrors the sparse-stroke
/// `WasmStagingPool`: acquire/release by size bucket, bounded per bucket, with
/// `created`/`reused` instrumentation counters.
#[cfg(target_arch = "wasm32")]
struct NpStagingPool {
    free: Vec<Vec<wgpu::Buffer>>,
    created: u64,
    reused: u64,
}

#[cfg(target_arch = "wasm32")]
impl NpStagingPool {
    const MAX_PER_BUCKET: usize = 4;
    const NUM_BUCKETS: usize = crate::brush::sparse_stroke::STAGING_BUCKET_MAX + 1;

    fn new() -> Self {
        Self {
            free: vec![Vec::new(); Self::NUM_BUCKETS],
            created: 0,
            reused: 0,
        }
    }

    /// Acquire a staging buffer of at least `size` bytes (recycled or fresh).
    fn acquire(&mut self, device: &wgpu::Device, size: u64, label: &str) -> (wgpu::Buffer, usize) {
        let bucket = crate::brush::sparse_stroke::staging_bucket_for_size(size);
        if let Some(buf) = self.free[bucket].pop() {
            self.reused += 1;
            return (buf, bucket);
        }
        self.created += 1;
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: 1u64 << bucket,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        (buf, bucket)
    }

    /// Return a staging buffer to the pool after `unmap()` (destroys on overflow).
    fn release(&mut self, buf: wgpu::Buffer, bucket: usize) {
        if self.free[bucket].len() < Self::MAX_PER_BUCKET {
            self.free[bucket].push(buf);
        } else {
            buf.destroy();
        }
    }
}

/// WASM (TASK-208 follow-up): one submitted NaturalPaint commit chunk awaiting its
/// non-blocking `map_async` readback — mirrors the sparse-stroke `PendingWasmChunk`:
/// the callback flips an `AtomicBool` and records the result in a `Mutex`, so polling
/// never consumes and a chunk stays queued until its maps resolve. Each chunk owns
/// pooled staging buffers (TASK-214 perf), so consecutive commits never contend.
#[cfg(target_arch = "wasm32")]
struct AsyncCommitChunk {
    color_read_bytes: u64,
    height_read_bytes: u64,
    coords: Vec<TileCoord>,
    color_versions: Vec<u64>,
    height_versions: Vec<u64>,
    dst_color_slots: Vec<u32>,
    dst_height_slots: Vec<u32>,
    color_staging: wgpu::Buffer,
    /// Size bucket of the color staging buffer (for pool release).
    color_staging_bucket: usize,
    height_staging: Option<wgpu::Buffer>,
    /// Size bucket of the height staging buffer (for pool release).
    height_staging_bucket: usize,
    ready_c: Arc<AtomicBool>,
    result_c: Arc<Mutex<Option<Result<(), wgpu::BufferAsyncError>>>>,
    ready_h: Option<Arc<AtomicBool>>,
    result_h: Option<Arc<Mutex<Option<Result<(), wgpu::BufferAsyncError>>>>>,
}

/// WASM (TASK-208 follow-up): one in-flight NaturalPaint pen-up commit. Mirrors the
/// sparse-stroke `PendingWasmChunk`/`WasmCommitGroup` bookkeeping: chunks are submitted
/// as their readbacks resolve (one in flight at a time), and the whole commit completes
/// once every chunk drained.
#[cfg(target_arch = "wasm32")]
struct PendingNaturalPaintCommit {
    seq: u64,
    in_flight: Vec<AsyncCommitChunk>,
    remaining: std::collections::VecDeque<Vec<(TileCoord, u32)>>,
    commit_impasto: bool,
    doc_id: String,
    layer_id: String,
    color_tiles: Vec<(TileCoord, Vec<u8>, u64)>,
    impasto_tiles: Vec<(TileCoord, Vec<u8>, u64)>,
}

/// Result of [`NaturalPaintTilePools::begin_natural_paint_commit`].
pub enum NaturalPaintCommitBegin {
    /// Commit completed synchronously (empty commit, or the native blocking path).
    Immediate(CommittedNaturalPaintBatch),
    /// Commit submitted; tiles arrive via `drain_natural_paint_commits` (wasm32 async).
    Submitted(u64),
}

/// Lazy `Rgba16Float` `256×256` `Texture2DArray` pool used for ColorMixing opacity-capping & wet-edge.
pub struct LazyRgba16fArray {
    pub tex: wgpu::Texture,
    pub array_view: wgpu::TextureView,
    pub slice_views: Vec<wgpu::TextureView>,
}

/// Sparse GPU `256×256` working tile pools for a live Natural Paint / Color Mixing / Impasto stroke.
pub struct NaturalPaintTilePools {
    /// Active stroke updated layer color (`Rgba16Float`, straight sRGB matching `GpuTilePool`).
    pub color_tex: wgpu::Texture,
    pub color_array_view: wgpu::TextureView,
    pub color_slice_views: Vec<wgpu::TextureView>,

    /// Active stroke updated impasto 3D heightfield (`R16Float`, 128 KB/slot).
    pub height_tex: wgpu::Texture,
    pub height_array_view: wgpu::TextureView,
    pub height_slice_views: Vec<wgpu::TextureView>,

    /// Lazy 1:1 document-space ground below active layer (`Rgba16Float`, allocated on-demand ONLY
    /// when `mixGroundColor` is true; holds a 1×1×1 dummy texture when inactive).
    pub ground_tex: wgpu::Texture,
    pub ground_array_view: wgpu::TextureView,
    ground_slice_views: Vec<wgpu::TextureView>,
    ground_allocated: bool,

    /// Lazy ColorMixing pre-stroke base snapshot & resolved opacity/wet-edge display pools
    /// (allocated on-demand ONLY when needed and freed on pen-up / idle).
    pub cmix_base: Option<LazyRgba16fArray>,
    pub cmix_display: Option<LazyRgba16fArray>,
    pub cmix_cov: Option<LazyRgba16fArray>,
    pub use_cmix_display: bool,
    pub use_cmix_cov: bool,

    /// Reusable `256×256` compute storage scratch textures (avoiding read/write aliasing hazards).
    /// `cmix_cov_scratch_tex` and `ground_scratch_*` are strictly lazy (1×1 dummy / `None` until needed).
    pub color_scratch_tex: wgpu::Texture,
    pub color_scratch_view: wgpu::TextureView,
    color_scratch_is_1024: bool,
    pub cmix_cov_scratch_tex: wgpu::Texture,
    pub cmix_cov_scratch_view: wgpu::TextureView,
    cmix_cov_scratch_allocated: bool,
    cmix_cov_scratch_is_1024: bool,
    _dummy_rgba16f_array_tex: wgpu::Texture,
    pub dummy_rgba16f_array_view: wgpu::TextureView,
    pub height_scratch_r32f_tex: wgpu::Texture,
    pub height_scratch_r32f_view: wgpu::TextureView,
    height_scratch_is_1024: bool,
    ground_scratch_main: Option<((wgpu::Texture, wgpu::TextureView), (wgpu::Texture, wgpu::TextureView))>,
    ground_scratch_group: Option<((wgpu::Texture, wgpu::TextureView), (wgpu::Texture, wgpu::TextureView))>,
    _dummy_rgba16f_2d_tex: wgpu::Texture,
    dummy_rgba16f_2d_view: wgpu::TextureView,

    /// Hardware `R32Float -> R16Float` blit pipeline + ground layer composite + GPU RGBA8 pack pipeline
    /// (compiled lazily on first use or post-startup background prewarm — zero cold startup cost!).
    r32_to_r16_bgl: wgpu::BindGroupLayout,
    r32_to_r16_bg: wgpu::BindGroup,
    r32_to_r16_pipe: Arc<OnceLock<wgpu::RenderPipeline>>,
    ground_bgl: wgpu::BindGroupLayout,
    ground_pipe: Arc<OnceLock<wgpu::ComputePipeline>>,
    ground_uniform_buf: wgpu::Buffer,
    ground_uniform_cap: usize,
    pack_bgl: wgpu::BindGroupLayout,
    pack_pipe: Arc<OnceLock<wgpu::ComputePipeline>>,
    pack_uniform_buf: wgpu::Buffer,
    pack_uniform_cap: usize,
    pack_uniform_gen: u64,
    pack_uniform_staging: Vec<u8>,
    cached_pack_bg: Option<((u64, u64, u64, bool), wgpu::BindGroup)>,

    // GPU packed RGBA8 storage + double-buffered reusable commit readback staging buffers
    commit_rgba8_storage: Option<wgpu::Buffer>,
    commit_rgba8_storage_gen: u64,
    commit_color_staging: [Option<wgpu::Buffer>; 2],
    commit_color_staging_cap: usize,
    commit_height_staging: [Option<wgpu::Buffer>; 2],
    commit_height_staging_cap: usize,
    commit_rb_idx: usize,
    /// WASM (TASK-208 follow-up): deferred NaturalPaint commits awaiting async readback.
    #[cfg(target_arch = "wasm32")]
    pending_np_commits: std::collections::VecDeque<PendingNaturalPaintCommit>,
    /// WASM (TASK-214 perf): bounded free-list pool of reusable staging buffers
    /// for the async commit path (replaces per-chunk create/destroy).
    #[cfg(target_arch = "wasm32")]
    np_staging_pool: NpStagingPool,
    np_commit_seq: u64,

    capacity: u32,
    pub atlas_gen: u64,
    /// Map of touched `TileCoord -> slot index` for the active stroke.
    pub coord_to_slot: HashMap<TileCoord, u32>,
    /// Tracks which slots already had their ground-below tiles composited.
    pub ground_populated: HashMap<TileCoord, bool>,
    /// Whether impasto height tiles were written during this stroke.
    pub impasto_dirty: bool,
    /// Number of zero-readback GPU tile copies executed (telemetry / unit test verification).
    pub gpu_pickup_tile_inits: u64,
}

impl NaturalPaintTilePools {
    pub fn new(device: &wgpu::Device, initial_capacity: u32) -> Self {
        let cap = initial_capacity.clamp(8, 256);
        let (color_tex, color_array_view, color_slice_views) =
            Self::create_rgba16f_array(device, "ink-np-color-pool", cap);
        let (height_tex, height_array_view, height_slice_views) =
            Self::create_r16f_array(device, "ink-np-height-pool", cap);
        // Strictly lazy ground pool: 1×1×1 placeholder until a stroke enables `mixGroundColor`.
        let (ground_tex, ground_array_view) =
            Self::create_dummy_rgba16f_array(device, "ink-np-ground-dummy");
        let ground_slice_views = Vec::new();

        let (color_scratch_tex, color_scratch_view) =
            Self::create_rgba16f_scratch_sized(device, "ink-np-color-scratch", TILE_SIZE as u32);
        // Strictly lazy coverage scratch: 1×1 placeholder until `configure_cmix_post_pools(..., true)`.
        let (cmix_cov_scratch_tex, cmix_cov_scratch_view) =
            Self::create_rgba16f_scratch_sized(device, "ink-np-cmix-cov-scratch-dummy", 1);
        let (dummy_rgba16f_array_tex, dummy_rgba16f_array_view) =
            Self::create_dummy_rgba16f_array(device, "ink-np-dummy-rgba16f-array");
        let dummy_rgba16f_2d_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-np-dummy-rgba16f-2d"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let dummy_rgba16f_2d_view =
            dummy_rgba16f_2d_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let height_scratch_r32f_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-np-height-scratch-r32f"),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R32Float,
            usage: wgpu::TextureUsages::STORAGE_BINDING
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let height_scratch_r32f_view =
            height_scratch_r32f_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let r32_to_r16_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-r32-to-r16-bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let ground_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-ground-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: NonZeroU64::new(
                            std::mem::size_of::<GroundLayerUniforms>() as u64,
                        ),
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 5,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: wgpu::TextureFormat::Rgba16Float,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
            ],
        });
        let pack_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-np-pack-rgba8-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: NonZeroU64::new(NP_PACK_BATCH_BYTES),
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let r32_to_r16_pipe = Arc::new(OnceLock::new());
        let ground_pipe = Arc::new(OnceLock::new());
        let pack_pipe = Arc::new(OnceLock::new());

        let r32_to_r16_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-np-r32-to-r16-bg"),
            layout: &r32_to_r16_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&height_scratch_r32f_view),
            }],
        });

        let ground_uniform_cap = 64usize;
        let ground_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-ground-uniforms-dyn"),
            size: ground_uniform_cap as u64 * NP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let pack_uniform_cap = 64usize;
        let pack_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-pack-uniforms-dyn"),
            size: pack_uniform_cap as u64 * NP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        Self {
            color_tex,
            color_array_view,
            color_slice_views,
            height_tex,
            height_array_view,
            height_slice_views,
            ground_tex,
            ground_array_view,
            ground_slice_views,
            ground_allocated: false,
            cmix_base: None,
            cmix_display: None,
            cmix_cov: None,
            use_cmix_display: false,
            use_cmix_cov: false,
            color_scratch_tex,
            color_scratch_view,
            color_scratch_is_1024: false,
            cmix_cov_scratch_tex,
            cmix_cov_scratch_view,
            cmix_cov_scratch_allocated: false,
            cmix_cov_scratch_is_1024: false,
            _dummy_rgba16f_array_tex: dummy_rgba16f_array_tex,
            dummy_rgba16f_array_view,
            height_scratch_r32f_tex,
            height_scratch_r32f_view,
            height_scratch_is_1024: false,
            ground_scratch_main: None,
            ground_scratch_group: None,
            _dummy_rgba16f_2d_tex: dummy_rgba16f_2d_tex,
            dummy_rgba16f_2d_view,
            r32_to_r16_bgl,
            r32_to_r16_bg,
            r32_to_r16_pipe,
            ground_bgl,
            ground_pipe,
            ground_uniform_buf,
            ground_uniform_cap,
            pack_bgl,
            pack_pipe,
            pack_uniform_buf,
            pack_uniform_cap,
            pack_uniform_gen: 1,
            pack_uniform_staging: Vec::with_capacity(64 * NP_UNIFORM_STRIDE as usize),
            cached_pack_bg: None,
            commit_rgba8_storage: None,
            commit_rgba8_storage_gen: 1,
            commit_color_staging: [None, None],
            commit_color_staging_cap: 0,
            commit_height_staging: [None, None],
            commit_height_staging_cap: 0,
            commit_rb_idx: 0,
            #[cfg(target_arch = "wasm32")]
            pending_np_commits: std::collections::VecDeque::new(),
            #[cfg(target_arch = "wasm32")]
            np_staging_pool: NpStagingPool::new(),
            np_commit_seq: 0,
            capacity: cap,
            atlas_gen: 1,
            coord_to_slot: HashMap::new(),
            ground_populated: HashMap::new(),
            impasto_dirty: false,
            gpu_pickup_tile_inits: 0,
        }
    }

    fn create_rgba16f_scratch_sized(
        device: &wgpu::Device,
        label: &str,
        dim: u32,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let t = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: dim,
                height: dim,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::STORAGE_BINDING
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let v = t.create_view(&wgpu::TextureViewDescriptor::default());
        (t, v)
    }

    fn create_dummy_rgba16f_array(
        device: &wgpu::Device,
        label: &str,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(1),
            ..Default::default()
        });
        (tex, view)
    }

    fn ensure_ground_pool(&mut self, device: &wgpu::Device) {
        if !self.ground_allocated {
            let (gt, gv, gs) =
                Self::create_rgba16f_array(device, "ink-np-ground-pool", self.capacity);
            self.ground_tex = gt;
            self.ground_array_view = gv;
            self.ground_slice_views = gs;
            self.ground_allocated = true;
            self.atlas_gen = self.atlas_gen.saturating_add(1);
        }
    }

    fn ensure_ground_scratch_main(&mut self, device: &wgpu::Device) {
        if self.ground_scratch_main.is_none() {
            let a = Self::create_rgba16f_scratch_sized(
                device,
                "ink-np-ground-scratch-a",
                TILE_SIZE as u32,
            );
            let b = Self::create_rgba16f_scratch_sized(
                device,
                "ink-np-ground-scratch-b",
                TILE_SIZE as u32,
            );
            self.ground_scratch_main = Some((a, b));
        }
    }

    fn ensure_ground_scratch_group(&mut self, device: &wgpu::Device) {
        if self.ground_scratch_group.is_none() {
            let c = Self::create_rgba16f_scratch_sized(
                device,
                "ink-np-ground-scratch-c",
                TILE_SIZE as u32,
            );
            let d = Self::create_rgba16f_scratch_sized(
                device,
                "ink-np-ground-scratch-d",
                TILE_SIZE as u32,
            );
            self.ground_scratch_group = Some((c, d));
        }
    }

    fn release_ground_resources(&mut self, device: &wgpu::Device) -> bool {
        let mut released = false;
        if self.ground_allocated {
            let (dt, dv) = Self::create_dummy_rgba16f_array(device, "ink-np-ground-dummy");
            let old = std::mem::replace(&mut self.ground_tex, dt);
            old.destroy();
            self.ground_array_view = dv;
            self.ground_slice_views = Vec::new();
            self.ground_allocated = false;
            released = true;
        }
        if let Some(((a, _), (b, _))) = self.ground_scratch_main.take() {
            a.destroy();
            b.destroy();
            released = true;
        }
        if let Some(((a, _), (b, _))) = self.ground_scratch_group.take() {
            a.destroy();
            b.destroy();
            released = true;
        }
        released
    }

    fn create_r32f_scratch_sized(
        device: &wgpu::Device,
        label: &str,
        dim: u32,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let t = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: dim,
                height: dim,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R32Float,
            usage: wgpu::TextureUsages::STORAGE_BINDING
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let v = t.create_view(&wgpu::TextureViewDescriptor::default());
        (t, v)
    }

    /// Lazily expands `color_scratch_tex` to `1024×1024` (`4×4 = 16` tiles) for multi-tile batched
    /// ColorMixing / Bristle compute dispatches (shrunk back to `256×256` on deep idle).
    pub fn ensure_color_scratch_1024(&mut self, device: &wgpu::Device) {
        if self.color_scratch_is_1024 {
            return;
        }
        let (t, v) = Self::create_rgba16f_scratch_sized(
            device,
            "ink-np-color-scratch-1024",
            (TILE_SIZE * 4) as u32,
        );
        let old = std::mem::replace(&mut self.color_scratch_tex, t);
        old.destroy();
        self.color_scratch_view = v;
        self.color_scratch_is_1024 = true;
        self.atlas_gen = self.atlas_gen.saturating_add(1);
    }

    /// Lazily expands `height_scratch_r32f_tex` to `1024×1024` (`4×4 = 16` tiles) for multi-tile
    /// batched Bristle/Impasto compute dispatches (shrunk back to `256×256` on deep idle).
    pub fn ensure_height_scratch_1024(&mut self, device: &wgpu::Device) {
        if self.height_scratch_is_1024 {
            return;
        }
        let (t, v) = Self::create_r32f_scratch_sized(
            device,
            "ink-np-height-scratch-r32f-1024",
            (TILE_SIZE * 4) as u32,
        );
        let old = std::mem::replace(&mut self.height_scratch_r32f_tex, t);
        old.destroy();
        self.height_scratch_r32f_view = v;
        self.r32_to_r16_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-np-r32-to-r16-bg"),
            layout: &self.r32_to_r16_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&self.height_scratch_r32f_view),
            }],
        });
        self.height_scratch_is_1024 = true;
        self.atlas_gen = self.atlas_gen.saturating_add(1);
    }

    /// Lazily expands `cmix_cov_scratch_tex` to `1024×1024` (`4×4 = 16` tiles) when coverage
    /// tracking is active during multi-tile batched dispatches.
    pub fn ensure_cmix_cov_scratch_1024(&mut self, device: &wgpu::Device) {
        if self.cmix_cov_scratch_allocated && self.cmix_cov_scratch_is_1024 {
            return;
        }
        let (t, v) = Self::create_rgba16f_scratch_sized(
            device,
            "ink-np-cmix-cov-scratch-1024",
            (TILE_SIZE * 4) as u32,
        );
        let old = std::mem::replace(&mut self.cmix_cov_scratch_tex, t);
        old.destroy();
        self.cmix_cov_scratch_view = v;
        self.cmix_cov_scratch_allocated = true;
        self.cmix_cov_scratch_is_1024 = true;
        self.atlas_gen = self.atlas_gen.saturating_add(1);
    }

    fn ensure_cmix_cov_scratch(&mut self, device: &wgpu::Device) -> bool {
        if !self.cmix_cov_scratch_allocated {
            let (t, v) = Self::create_rgba16f_scratch_sized(
                device,
                "ink-np-cmix-cov-scratch",
                TILE_SIZE as u32,
            );
            let old = std::mem::replace(&mut self.cmix_cov_scratch_tex, t);
            old.destroy();
            self.cmix_cov_scratch_view = v;
            self.cmix_cov_scratch_allocated = true;
            self.cmix_cov_scratch_is_1024 = false;
            true
        } else {
            false
        }
    }

    fn release_cmix_cov_scratch(&mut self, device: &wgpu::Device) -> bool {
        if self.cmix_cov_scratch_allocated {
            let (t, v) =
                Self::create_rgba16f_scratch_sized(device, "ink-np-cmix-cov-scratch-dummy", 1);
            let old = std::mem::replace(&mut self.cmix_cov_scratch_tex, t);
            old.destroy();
            self.cmix_cov_scratch_view = v;
            self.cmix_cov_scratch_allocated = false;
            self.cmix_cov_scratch_is_1024 = false;
            true
        } else {
            false
        }
    }

    /// Whether the lazy `ground_tex` pool is currently allocated at full tile resolution.
    #[inline]
    pub fn is_ground_allocated(&self) -> bool {
        self.ground_allocated
    }

    fn create_rgba16f_array(
        device: &wgpu::Device,
        label: &str,
        capacity: u32,
    ) -> (wgpu::Texture, wgpu::TextureView, Vec<wgpu::TextureView>) {
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: capacity,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let arr_view = tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        let slices = (0..capacity)
            .map(|i| {
                tex.create_view(&wgpu::TextureViewDescriptor {
                    dimension: Some(wgpu::TextureViewDimension::D2),
                    base_array_layer: i,
                    array_layer_count: Some(1),
                    ..Default::default()
                })
            })
            .collect();
        (tex, arr_view, slices)
    }

    fn create_r16f_array(
        device: &wgpu::Device,
        label: &str,
        capacity: u32,
    ) -> (wgpu::Texture, wgpu::TextureView, Vec<wgpu::TextureView>) {
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: capacity,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let arr_view = tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        let slices = (0..capacity)
            .map(|i| {
                tex.create_view(&wgpu::TextureViewDescriptor {
                    dimension: Some(wgpu::TextureViewDimension::D2),
                    base_array_layer: i,
                    array_layer_count: Some(1),
                    ..Default::default()
                })
            })
            .collect();
        (tex, arr_view, slices)
    }

    /// Current tile-slot capacity of the working `color`/`height`/`ground` pools.
    #[inline]
    pub fn capacity(&self) -> u32 {
        self.capacity
    }

    /// Total GPU VRAM bytes currently allocated by this `NaturalPaintTilePools` instance
    /// (working texture arrays, lazy ground/ColorMixing arrays, scratch textures, and commit staging buffers).
    pub fn allocated_vram_bytes(&self) -> u64 {
        let tile_rgba16f = (TILE_SIZE * TILE_SIZE * 8) as u64; // 512 KB
        let tile_r16f = (TILE_SIZE * TILE_SIZE * 2) as u64; // 128 KB
        let tile_r32f = (TILE_SIZE * TILE_SIZE * 4) as u64; // 256 KB
        let cap = self.capacity as u64;
        // Core pools: color (Rgba16Float) + height (R16Float)
        let mut bytes = cap * (tile_rgba16f + tile_r16f);
        if self.ground_allocated {
            bytes += cap * tile_rgba16f;
        }
        if self.cmix_base.is_some() {
            bytes += cap * tile_rgba16f;
        }
        if self.cmix_display.is_some() {
            bytes += cap * tile_rgba16f;
        }
        if self.cmix_cov.is_some() {
            bytes += cap * tile_rgba16f;
        }
        // Core scratch textures (color_scratch + height_scratch) + lazily-allocated scratches
        bytes += if self.color_scratch_is_1024 {
            16 * tile_rgba16f
        } else {
            tile_rgba16f
        };
        bytes += if self.height_scratch_is_1024 {
            16 * tile_r32f
        } else {
            tile_r32f
        };
        if self.cmix_cov_scratch_allocated {
            bytes += if self.cmix_cov_scratch_is_1024 {
                16 * tile_rgba16f
            } else {
                tile_rgba16f
            };
        }
        if self.ground_scratch_main.is_some() {
            bytes += 2 * tile_rgba16f;
        }
        if self.ground_scratch_group.is_some() {
            bytes += 2 * tile_rgba16f;
        }
        // Commit storage & double-buffered readback staging buffers
        if let Some(ref b) = self.commit_rgba8_storage {
            bytes += b.size();
        }
        for b in self.commit_color_staging.iter().flatten() {
            bytes += b.size();
        }
        for b in self.commit_height_staging.iter().flatten() {
            bytes += b.size();
        }
        bytes += (self.ground_uniform_cap + self.pack_uniform_cap) as u64 * NP_UNIFORM_STRIDE;
        bytes
    }

    pub(crate) fn compile_r32_to_r16_pipe(
        device: &wgpu::Device,
        r32_to_r16_bgl: &wgpu::BindGroupLayout,
    ) -> wgpu::RenderPipeline {
        let _stall = crate::shader_stall::compiling("r32_to_r16_pipe");
        let r32_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-np-r32-to-r16-wgsl"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(R32F_TO_R16F_BLIT_WGSL)),
        });
        let r32_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-np-r32-to-r16-pl"),
            bind_group_layouts: &[Some(r32_to_r16_bgl)],
            immediate_size: 0,
        });
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-np-r32-to-r16-pipe"),
            layout: Some(&r32_pl),
            vertex: wgpu::VertexState {
                module: &r32_shader,
                entry_point: Some("vs_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &r32_shader,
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
    }

    pub(crate) fn compile_ground_pipe(
        device: &wgpu::Device,
        ground_bgl: &wgpu::BindGroupLayout,
    ) -> wgpu::ComputePipeline {
        let _stall = crate::shader_stall::compiling("ground_pipe");
        let ground_wgsl = build_ground_composite_wgsl();
        let ground_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-np-ground-wgsl"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(ground_wgsl)),
        });
        let ground_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-np-ground-pl"),
            bind_group_layouts: &[Some(ground_bgl)],
            immediate_size: 0,
        });
        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-np-ground-pipe"),
            layout: Some(&ground_pl),
            module: &ground_shader,
            entry_point: Some("cs_composite_ground"),
            compilation_options: Default::default(),
            cache: None,
        })
    }

    pub(crate) fn compile_pack_pipe(
        device: &wgpu::Device,
        pack_bgl: &wgpu::BindGroupLayout,
    ) -> wgpu::ComputePipeline {
        let _stall = crate::shader_stall::compiling("pack_pipe");
        let pack_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-np-pack-rgba8-wgsl"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(NP_PACK_RGBA8_WGSL)),
        });
        let pack_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-np-pack-rgba8-pl"),
            bind_group_layouts: &[Some(pack_bgl)],
            immediate_size: 0,
        });
        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-np-pack-rgba8-pipe"),
            layout: Some(&pack_pl),
            module: &pack_shader,
            entry_point: Some("cs_pack_rgba8"),
            compilation_options: Default::default(),
            cache: None,
        })
    }

    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    pub(crate) fn with_shared_pipelines(
        mut self,
        device: &wgpu::Device,
        r32: (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::RenderPipeline>>),
        ground: (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::ComputePipeline>>),
        pack: (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::ComputePipeline>>),
    ) -> Self {
        self.r32_to_r16_bgl = r32.0;
        self.r32_to_r16_pipe = r32.1;
        self.r32_to_r16_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-np-r32-to-r16-bg"),
            layout: &self.r32_to_r16_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&self.height_scratch_r32f_view),
            }],
        });
        self.ground_bgl = ground.0;
        self.ground_pipe = ground.1;
        self.pack_bgl = pack.0;
        self.pack_pipe = pack.1;
        self.cached_pack_bg = None;
        self
    }

    #[allow(clippy::type_complexity)]
    pub(crate) fn prewarm_handles(
        &self,
    ) -> (
        (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::RenderPipeline>>),
        (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::ComputePipeline>>),
        (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::ComputePipeline>>),
    ) {
        (
            (self.r32_to_r16_bgl.clone(), Arc::clone(&self.r32_to_r16_pipe)),
            (self.ground_bgl.clone(), Arc::clone(&self.ground_pipe)),
            (self.pack_bgl.clone(), Arc::clone(&self.pack_pipe)),
        )
    }

    /// Shrinks oversized idle NaturalPaint working texture pools & commit readback buffers back to
    /// baseline capacity and frees lazy `ground` / `cmix_base` / `cmix_display` / `cmix_cov` pools
    /// so VRAM is reclaimed immediately on pen-up and on idle trims (`force_baseline = true`).
    /// Safe no-op while a stroke is active (`!self.coord_to_slot.is_empty()`).
    pub fn shrink_if_oversized(&mut self, device: &wgpu::Device, force_baseline: bool) -> bool {
        if !self.coord_to_slot.is_empty() {
            return false;
        }
        const FORCE_BASELINE_CAP: u32 = 8;
        const PEN_UP_BASELINE_CAP: u32 = 16;
        const IDLE_SHRINK_THRESHOLD: u32 = 16;
        let mut shrunk = false;

        let target_cap = if force_baseline {
            FORCE_BASELINE_CAP
        } else {
            PEN_UP_BASELINE_CAP
        };
        let should_shrink_arrays = (force_baseline && self.capacity > FORCE_BASELINE_CAP)
            || self.capacity > IDLE_SHRINK_THRESHOLD;
        if should_shrink_arrays {
            let (new_color, new_color_v, new_color_slices) =
                Self::create_rgba16f_array(device, "ink-np-color-pool", target_cap);
            let (new_height, new_height_v, new_height_slices) =
                Self::create_r16f_array(device, "ink-np-height-pool", target_cap);
            let old_color = std::mem::replace(&mut self.color_tex, new_color);
            let old_height = std::mem::replace(&mut self.height_tex, new_height);
            old_color.destroy();
            old_height.destroy();
            self.color_array_view = new_color_v;
            self.color_slice_views = new_color_slices;
            self.height_array_view = new_height_v;
            self.height_slice_views = new_height_slices;
            self.capacity = target_cap;
            shrunk = true;
        }

        // Always release lazy ground pool & ground scratch textures on pen-up / idle
        if self.release_ground_resources(device) {
            shrunk = true;
        }

        // Always release lazy ColorMixing auxiliary pools (`cmix_base`, `cmix_display`, `cmix_cov`)
        // and `cmix_cov_scratch` on pen-up / idle (lazily recreated with fresh bind groups on next stroke)
        if self.cmix_base.is_some()
            || self.cmix_display.is_some()
            || self.cmix_cov.is_some()
            || self.cmix_cov_scratch_allocated
        {
            if let Some(old) = self.cmix_base.take() {
                old.tex.destroy();
            }
            if let Some(old) = self.cmix_display.take() {
                old.tex.destroy();
            }
            if let Some(old) = self.cmix_cov.take() {
                old.tex.destroy();
            }
            self.use_cmix_display = false;
            self.use_cmix_cov = false;
            self.release_cmix_cov_scratch(device);
            shrunk = true;
        }

        // Release oversized commit storage + staging buffers (recreated lazily on next commit)
        if force_baseline || self.commit_color_staging_cap > 32 {
            if self.commit_rgba8_storage.is_some() || self.commit_color_staging[0].is_some() {
                if let Some(b) = self.commit_rgba8_storage.take() {
                    b.destroy();
                }
                for b in &mut self.commit_color_staging {
                    if let Some(buf) = b.take() {
                        buf.destroy();
                    }
                }
                self.commit_color_staging_cap = 0;
                self.commit_rgba8_storage_gen = self.commit_rgba8_storage_gen.saturating_add(1);
                self.cached_pack_bg = None;
                shrunk = true;
            }
        }
        if force_baseline || self.commit_height_staging_cap > 32 {
            if self.commit_height_staging[0].is_some() {
                for b in &mut self.commit_height_staging {
                    if let Some(buf) = b.take() {
                        buf.destroy();
                    }
                }
                self.commit_height_staging_cap = 0;
                shrunk = true;
            }
        }
        if force_baseline {
            if self.color_scratch_is_1024 {
                let (t, v) = Self::create_rgba16f_scratch_sized(
                    device,
                    "ink-np-color-scratch",
                    TILE_SIZE as u32,
                );
                let old = std::mem::replace(&mut self.color_scratch_tex, t);
                old.destroy();
                self.color_scratch_view = v;
                self.color_scratch_is_1024 = false;
                shrunk = true;
            }
            if self.height_scratch_is_1024 {
                let (t, v) = Self::create_r32f_scratch_sized(
                    device,
                    "ink-np-height-scratch-r32f",
                    TILE_SIZE as u32,
                );
                let old = std::mem::replace(&mut self.height_scratch_r32f_tex, t);
                old.destroy();
                self.height_scratch_r32f_view = v;
                self.r32_to_r16_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("ink-np-r32-to-r16-bg"),
                    layout: &self.r32_to_r16_bgl,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(
                            &self.height_scratch_r32f_view,
                        ),
                    }],
                });
                self.height_scratch_is_1024 = false;
                shrunk = true;
            }
        }
        if force_baseline && self.ground_uniform_cap > 64 {
            self.ground_uniform_cap = 64;
            let old = std::mem::replace(
                &mut self.ground_uniform_buf,
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-np-ground-uniforms-dyn"),
                    size: self.ground_uniform_cap as u64 * NP_UNIFORM_STRIDE,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            old.destroy();
            shrunk = true;
        }
        if force_baseline && self.pack_uniform_cap > 64 {
            self.pack_uniform_cap = 64;
            let old = std::mem::replace(
                &mut self.pack_uniform_buf,
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-np-pack-uniforms-dyn"),
                    size: self.pack_uniform_cap as u64 * NP_UNIFORM_STRIDE,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            old.destroy();
            self.pack_uniform_gen = self.pack_uniform_gen.saturating_add(1);
            self.cached_pack_bg = None;
            shrunk = true;
        }

        if shrunk {
            self.atlas_gen = self.atlas_gen.saturating_add(1);
            self.cached_pack_bg = None;
        }
        shrunk
    }

    /// Resets touched tile mappings at the beginning of a new stroke (0 VRAM reallocations!).
    pub fn reset_for_stroke(&mut self) {
        self.coord_to_slot.clear();
        self.ground_populated.clear();
        self.impasto_dirty = false;
        if self.use_cmix_display || self.use_cmix_cov {
            self.use_cmix_display = false;
            self.use_cmix_cov = false;
            self.atlas_gen = self.atlas_gen.saturating_add(1);
        }
    }

    /// Configures lazy ColorMixing post-processing pools (`cmix_base`, `cmix_display`, `cmix_cov`)
    /// for the active stroke. Allocates ZERO VRAM when both `need_display` and `need_cov` are false!
    pub fn configure_cmix_post_pools(
        &mut self,
        device: &wgpu::Device,
        need_display: bool,
        need_cov: bool,
    ) {
        let mut bumped = false;
        if need_display && (self.cmix_base.is_none() || self.cmix_display.is_none()) {
            let (bt, bv, bs) =
                Self::create_rgba16f_array(device, "ink-np-cmix-base-pool", self.capacity);
            let (dt, dv, ds) =
                Self::create_rgba16f_array(device, "ink-np-cmix-display-pool", self.capacity);
            self.cmix_base = Some(LazyRgba16fArray {
                tex: bt,
                array_view: bv,
                slice_views: bs,
            });
            self.cmix_display = Some(LazyRgba16fArray {
                tex: dt,
                array_view: dv,
                slice_views: ds,
            });
            bumped = true;
        }
        if need_cov {
            if self.cmix_cov.is_none() {
                let (ct, cv, cs) =
                    Self::create_rgba16f_array(device, "ink-np-cmix-cov-pool", self.capacity);
                self.cmix_cov = Some(LazyRgba16fArray {
                    tex: ct,
                    array_view: cv,
                    slice_views: cs,
                });
                bumped = true;
            }
            if self.ensure_cmix_cov_scratch(device) {
                bumped = true;
            }
        }
        if self.use_cmix_display != need_display || self.use_cmix_cov != need_cov {
            self.use_cmix_display = need_display;
            self.use_cmix_cov = need_cov;
            bumped = true;
        }
        if bumped {
            self.atlas_gen = self.atlas_gen.saturating_add(1);
        }
    }

    /// Returns the color atlas view that should be projected live into the viewport (display pool
    /// when opacity-capping or wet-edge post-resolve is active, raw `color_array_view` otherwise).
    #[inline]
    pub fn active_display_color_view(&self) -> &wgpu::TextureView {
        if self.use_cmix_display {
            if let Some(ref disp) = self.cmix_display {
                return &disp.array_view;
            }
        }
        &self.color_array_view
    }

    /// Returns the coverage pool view (or a 1×1 dummy view when wet-edge coverage tracking is off).
    #[inline]
    pub fn cmix_cov_array_view(&self) -> &wgpu::TextureView {
        if self.use_cmix_cov {
            if let Some(ref cov) = self.cmix_cov {
                return &cov.array_view;
            }
        }
        &self.dummy_rgba16f_array_view
    }

    /// Ensures the pool has room for at least `needed` slots (grows cleanly on GPU if needed).
    fn grow_if_needed(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        needed: u32,
    ) {
        if needed <= self.capacity {
            return;
        }
        let max_layers = device.limits().max_texture_array_layers.max(64);
        let new_cap = if needed <= 64 {
            needed.next_power_of_two().max(16)
        } else if needed <= 256 {
            needed.div_ceil(32).saturating_mul(32)
        } else {
            needed.div_ceil(64).saturating_mul(64)
        }
        .min(max_layers);
        if new_cap <= self.capacity {
            return;
        }
        let old_cap = self.capacity;
        let (new_color, new_color_v, new_color_slices) =
            Self::create_rgba16f_array(device, "ink-np-color-pool", new_cap);
        let (new_height, new_height_v, new_height_slices) =
            Self::create_r16f_array(device, "ink-np-height-pool", new_cap);
        let new_ground = if self.ground_allocated {
            Some(Self::create_rgba16f_array(
                device,
                "ink-np-ground-pool",
                new_cap,
            ))
        } else {
            None
        };
        let new_cmix_base = if self.cmix_base.is_some() {
            let (t, v, s) = Self::create_rgba16f_array(device, "ink-np-cmix-base-pool", new_cap);
            Some(LazyRgba16fArray {
                tex: t,
                array_view: v,
                slice_views: s,
            })
        } else {
            None
        };
        let new_cmix_display = if self.cmix_display.is_some() {
            let (t, v, s) = Self::create_rgba16f_array(device, "ink-np-cmix-display-pool", new_cap);
            Some(LazyRgba16fArray {
                tex: t,
                array_view: v,
                slice_views: s,
            })
        } else {
            None
        };
        let new_cmix_cov = if self.cmix_cov.is_some() {
            let (t, v, s) = Self::create_rgba16f_array(device, "ink-np-cmix-cov-pool", new_cap);
            Some(LazyRgba16fArray {
                tex: t,
                array_view: v,
                slice_views: s,
            })
        } else {
            None
        };

        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-np-pool-grow"),
        });
        if !self.coord_to_slot.is_empty() {
            let count = old_cap.min(self.coord_to_slot.len() as u32);
            let ext = wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: count,
            };
            encoder.copy_texture_to_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.color_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyTextureInfo {
                    texture: &new_color,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                ext,
            );
            encoder.copy_texture_to_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.height_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyTextureInfo {
                    texture: &new_height,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                ext,
            );
            if let Some((ref new_g_tex, _, _)) = new_ground {
                encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &self.ground_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: new_g_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    ext,
                );
            }
            if let (Some(old_b), Some(new_b)) = (self.cmix_base.as_ref(), new_cmix_base.as_ref()) {
                encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &old_b.tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: &new_b.tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    ext,
                );
            }
            if let (Some(old_d), Some(new_d)) =
                (self.cmix_display.as_ref(), new_cmix_display.as_ref())
            {
                encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &old_d.tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: &new_d.tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    ext,
                );
            }
            if let (Some(old_c), Some(new_c)) = (self.cmix_cov.as_ref(), new_cmix_cov.as_ref()) {
                encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &old_c.tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: &new_c.tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    ext,
                );
            }
        }
        let copy_sub = if !self.coord_to_slot.is_empty() {
            Some(queue.submit(Some(encoder.finish())))
        } else {
            None
        };

        let old_color = std::mem::replace(&mut self.color_tex, new_color);
        self.color_array_view = new_color_v;
        self.color_slice_views = new_color_slices;
        let old_height = std::mem::replace(&mut self.height_tex, new_height);
        self.height_array_view = new_height_v;
        self.height_slice_views = new_height_slices;
        let old_ground = if let Some((gt, gv, gs)) = new_ground {
            let old = std::mem::replace(&mut self.ground_tex, gt);
            self.ground_array_view = gv;
            self.ground_slice_views = gs;
            Some(old)
        } else {
            None
        };
        let old_cmix_base = std::mem::replace(&mut self.cmix_base, new_cmix_base);
        let old_cmix_display = std::mem::replace(&mut self.cmix_display, new_cmix_display);
        let old_cmix_cov = std::mem::replace(&mut self.cmix_cov, new_cmix_cov);
        self.capacity = new_cap;
        self.atlas_gen = self.atlas_gen.saturating_add(1);

        if let Some(sub_idx) = copy_sub {
            let _ = device.poll(wgpu::PollType::Wait {
                submission_index: Some(sub_idx),
                timeout: Some(std::time::Duration::from_millis(500)),
            });
        }
        old_color.destroy();
        old_height.destroy();
        if let Some(g) = old_ground {
            g.destroy();
        }
        if let Some(b) = old_cmix_base {
            b.tex.destroy();
        }
        if let Some(d) = old_cmix_display {
            d.tex.destroy();
        }
        if let Some(c) = old_cmix_cov {
            c.tex.destroy();
        }
        drop((old_color, old_height));
        let _ = device.poll(wgpu::PollType::Poll);
    }

    fn ensure_ground_uniform_capacity(&mut self, device: &wgpu::Device, needed: usize) {
        if needed <= self.ground_uniform_cap {
            return;
        }
        let new_cap = needed.next_power_of_two().max(64);
        self.ground_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-ground-uniforms-dyn"),
            size: new_cap as u64 * NP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.ground_uniform_cap = new_cap;
    }

    /// Prepares batched GPU initialization for all `coords` (allocating slots, uploading missing
    /// source tiles to `GpuTilePool`, pinning source slots, and uploading all `GroundLayerUniforms`
    /// in ONE `queue.write_buffer`). Call [`Self::encode_init_tiles_plan`] inside the single
    /// dispatch `CommandEncoder` and [`Self::unpin_init_plan`] after `queue.submit`!
    #[allow(clippy::too_many_arguments)]
    pub fn prepare_init_tiles_batch(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        coords: &[TileCoord],
        mix_ground_color: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> InitTilesPlan {
        let mut new_count = 0u32;
        for &coord in coords {
            if !self.coord_to_slot.contains_key(&coord) {
                new_count += 1;
            }
        }
        if new_count > 0 {
            let needed = self.coord_to_slot.len() as u32 + new_count;
            self.grow_if_needed(device, queue, needed);
        }

        if mix_ground_color {
            self.ensure_ground_pool(device);
        }

        let tree = if mix_ground_color {
            Some(build_layer_tree(&doc.layers))
        } else {
            None
        };

        let mut tile_inits = Vec::new();
        let mut ground_inits = Vec::new();
        let mut ground_uniforms: Vec<GroundLayerUniforms> = Vec::new();
        let mut pinned_color_slots = Vec::new();
        let mut pinned_mask_slots = Vec::new();
        let mut pinned_impasto_slots = Vec::new();
        let mut has_any_impasto_copy = false;

        if new_count >= 2 {
            let doc_key = tile_pool.intern_doc(&doc.id);
            let active_layer_key = tile_pool.intern_layer(&active_layer.meta.id);
            let pre_items: Vec<(GpuTileKey, &crate::tiles::TileData)> = coords
                .iter()
                .filter(|c| !self.coord_to_slot.contains_key(c))
                .filter_map(|&coord| {
                    active_layer.grid.get_tile(coord).map(|tile| {
                        (
                            GpuTileKey {
                                doc_id: doc_key,
                                layer_id: active_layer_key,
                                lod: 0,
                                coord,
                            },
                            tile.as_ref(),
                        )
                    })
                })
                .collect();
            tile_pool.preupload_missing_tiles_batch(device, queue, &pre_items, scratch);
        }

        let mut warned_capacity = false;
        for &coord in coords {
            let (slot, newly_alloc) = if let Some(&existing) = self.coord_to_slot.get(&coord) {
                (existing, false)
            } else {
                let next_idx = self.coord_to_slot.len() as u32;
                if next_idx >= self.capacity {
                    if !warned_capacity {
                        eprintln!(
                            "[ink-engine] NaturalPaintTilePools reached max_texture_array_layers ({}); skipping overflow tiles to prevent slot aliasing",
                            self.capacity
                        );
                        warned_capacity = true;
                    }
                    continue;
                }
                self.coord_to_slot.insert(coord, next_idx);
                self.gpu_pickup_tile_inits += 1;
                (next_idx, true)
            };

            if newly_alloc {
                let doc_key = tile_pool.intern_doc(&doc.id);
                let active_layer_key = tile_pool.intern_layer(&active_layer.meta.id);
                let color_src_slot = active_layer.grid.get_tile(coord).and_then(|tile| {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: active_layer_key,
                        lod: 0,
                        coord,
                    };
                    tile_pool
                        .ensure_tile_uploaded_growable(device, queue, key, tile, scratch)
                        .ok()
                });
                if let Some(s) = color_src_slot {
                    tile_pool.pin_slot(s);
                    pinned_color_slots.push(s);
                }

                let height_src_slot = active_layer.grid.get_impasto_tile(coord).and_then(|tile| {
                    let key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: active_layer_key,
                        lod: 0,
                        coord,
                    };
                    tile_pool
                        .ensure_impasto_uploaded(device, queue, key, tile, scratch)
                        .ok()
                });
                if let Some(s) = height_src_slot {
                    tile_pool.pin_impasto_slot(s);
                    pinned_impasto_slots.push(s);
                    has_any_impasto_copy = true;
                }

                tile_inits.push(TileInitOp {
                    dst_slot: slot,
                    color_src_slot,
                    height_src_slot,
                });
            }

            if mix_ground_color && !self.ground_populated.get(&coord).copied().unwrap_or(false) {
                let mut steps = Vec::new();
                let mut has_main_write = false;
                if let Some(ref roots) = tree {
                    let doc_key = tile_pool.intern_doc(&doc.id);
                    let mut gctx = GroundCollectCtx {
                        device,
                        queue,
                        tile_pool,
                        doc,
                        doc_key,
                        coord,
                        active_id: active_layer.meta.id.as_str(),
                        scratch,
                        uniforms: &mut ground_uniforms,
                        steps: &mut steps,
                        pinned_color_slots: &mut pinned_color_slots,
                        pinned_mask_slots: &mut pinned_mask_slots,
                        main_written: false,
                        group_written: false,
                    };
                    gctx.collect_siblings(roots, false, 1.0);
                    has_main_write = gctx.main_written;
                }
                ground_inits.push(GroundInitOp {
                    dst_slot: slot,
                    steps,
                    has_main_write,
                });
                self.ground_populated.insert(coord, true);
            }
        }

        if has_any_impasto_copy {
            let _ = tile_pool.ensure_impasto_atlas_texture(device);
        }

        if ground_inits.iter().any(|g| !g.steps.is_empty()) {
            self.ensure_ground_scratch_main(device);
            if ground_inits.iter().any(|g| {
                g.steps.iter().any(|s| {
                    matches!(
                        s,
                        GroundStepOp::LayerToGroup { .. } | GroundStepOp::FlushGroupToMain { .. }
                    )
                })
            }) {
                self.ensure_ground_scratch_group(device);
            }
        }

        if !ground_uniforms.is_empty() {
            self.ensure_ground_uniform_capacity(device, ground_uniforms.len());
            let stride = NP_UNIFORM_STRIDE as usize;
            let mut ubytes = vec![0u8; ground_uniforms.len() * stride];
            for (i, u) in ground_uniforms.iter().enumerate() {
                let src = bytemuck::bytes_of(u);
                ubytes[i * stride..i * stride + src.len()].copy_from_slice(src);
            }
            queue.write_buffer(&self.ground_uniform_buf, 0, &ubytes);
        }

        InitTilesPlan {
            tile_inits,
            ground_inits,
            pinned_color_slots,
            pinned_mask_slots,
            pinned_impasto_slots,
        }
    }

    /// Encodes all tile initializations and ground layer composites from `plan` directly into the
    /// caller's single `CommandEncoder` (zero extra `queue.submit`!).
    pub fn encode_init_tiles_plan(
        &self,
        device: &wgpu::Device,
        tile_pool: &mut GpuTilePool,
        encoder: &mut wgpu::CommandEncoder,
        plan: &InitTilesPlan,
    ) {
        for op in &plan.tile_inits {
            if let Some(src_slot) = op.color_src_slot {
                // RGBA8 atlas -> Rgba16Float working tile (format-converting pass).
                tile_pool.encode_copy_slot_to_rgba16f(
                    device,
                    encoder,
                    src_slot,
                    &self.color_slice_views[op.dst_slot as usize],
                );
            } else {
                let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-np-clear-color-slot"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &self.color_slice_views[op.dst_slot as usize],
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

            if self.use_cmix_display {
                if let (Some(ref base), Some(ref disp)) =
                    (self.cmix_base.as_ref(), self.cmix_display.as_ref())
                {
                    if let Some(src_slot) = op.color_src_slot {
                        for dst_view in [
                            &base.slice_views[op.dst_slot as usize],
                            &disp.slice_views[op.dst_slot as usize],
                        ] {
                            tile_pool.encode_copy_slot_to_rgba16f(
                                device, encoder, src_slot, dst_view,
                            );
                        }
                    } else {
                        for slice_view in [
                            &base.slice_views[op.dst_slot as usize],
                            &disp.slice_views[op.dst_slot as usize],
                        ] {
                            let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                                label: Some("ink-np-clear-cmix-post-slot"),
                                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                                    view: slice_view,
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
                    }
                }
            }

            if self.use_cmix_cov {
                if let Some(ref cov) = self.cmix_cov {
                    let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: Some("ink-np-clear-cmix-cov-slot"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view: &cov.slice_views[op.dst_slot as usize],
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
            }

            if let Some(h_slot) = op.height_src_slot {
                let imp_tex = tile_pool.ensure_impasto_atlas_texture(device);
                encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: imp_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: h_slot,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: &self.height_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: op.dst_slot,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::Extent3d {
                        width: TILE_SIZE as u32,
                        height: TILE_SIZE as u32,
                        depth_or_array_layers: 1,
                    },
                );
            } else {
                let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-np-clear-height-slot"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &self.height_slice_views[op.dst_slot as usize],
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
        }

        if plan.ground_inits.is_empty() {
            return;
        }

        let needs_compute = plan.ground_inits.iter().any(|g| !g.steps.is_empty());
        let needs_group = plan.ground_inits.iter().any(|g| {
            g.steps.iter().any(|s| {
                matches!(
                    s,
                    GroundStepOp::LayerToGroup { .. } | GroundStepOp::FlushGroupToMain { .. }
                )
            })
        });

        let mk_bg = |src_group_view: &wgpu::TextureView,
                     read_view: &wgpu::TextureView,
                     write_view: &wgpu::TextureView| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-np-ground-bg"),
                layout: &self.ground_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.ground_uniform_buf,
                            offset: 0,
                            size: NonZeroU64::new(
                                std::mem::size_of::<GroundLayerUniforms>() as u64,
                            ),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(tile_pool.atlas_view()),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(tile_pool.mask_atlas_view()),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: wgpu::BindingResource::TextureView(src_group_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 4,
                        resource: wgpu::BindingResource::TextureView(read_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 5,
                        resource: wgpu::BindingResource::TextureView(write_view),
                    },
                ],
            })
        };

        let (bg_main_b_to_a, bg_main_a_to_b) = if needs_compute {
            let ((_, ref a_view), (_, ref b_view)) = self
                .ground_scratch_main
                .as_ref()
                .expect("ground_scratch_main allocated in prepare_init_tiles_batch");
            (
                Some(mk_bg(&self.dummy_rgba16f_2d_view, b_view, a_view)),
                Some(mk_bg(&self.dummy_rgba16f_2d_view, a_view, b_view)),
            )
        } else {
            (None, None)
        };
        let (
            bg_grp_d_to_c,
            bg_grp_c_to_d,
            bg_flush_c_b_to_a,
            bg_flush_c_a_to_b,
            bg_flush_d_b_to_a,
            bg_flush_d_a_to_b,
        ) = if needs_group {
            let ((_, ref a_view), (_, ref b_view)) = self
                .ground_scratch_main
                .as_ref()
                .expect("ground_scratch_main allocated in prepare_init_tiles_batch");
            let ((_, ref c_view), (_, ref d_view)) = self
                .ground_scratch_group
                .as_ref()
                .expect("ground_scratch_group allocated in prepare_init_tiles_batch");
            (
                Some(mk_bg(&self.dummy_rgba16f_2d_view, d_view, c_view)),
                Some(mk_bg(&self.dummy_rgba16f_2d_view, c_view, d_view)),
                Some(mk_bg(c_view, b_view, a_view)),
                Some(mk_bg(c_view, a_view, b_view)),
                Some(mk_bg(d_view, b_view, a_view)),
                Some(mk_bg(d_view, a_view, b_view)),
            )
        } else {
            (None, None, None, None, None, None)
        };

        for gop in &plan.ground_inits {
            if !gop.has_main_write || gop.steps.is_empty() {
                let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-np-ground-clear-pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &self.ground_slice_views[gop.dst_slot as usize],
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
                continue;
            }

            let mut main_ping = false;
            let mut group_ping = false;
            for &step in &gop.steps {
                let (bg, uniform_idx) = match step {
                    GroundStepOp::LayerToMain { uniform_idx } => {
                        let bg = if !main_ping {
                            bg_main_b_to_a.as_ref().expect("bg_main_b_to_a")
                        } else {
                            bg_main_a_to_b.as_ref().expect("bg_main_a_to_b")
                        };
                        main_ping = !main_ping;
                        (bg, uniform_idx)
                    }
                    GroundStepOp::LayerToGroup { uniform_idx } => {
                        let bg = if !group_ping {
                            bg_grp_d_to_c.as_ref().expect("bg_grp_d_to_c")
                        } else {
                            bg_grp_c_to_d.as_ref().expect("bg_grp_c_to_d")
                        };
                        group_ping = !group_ping;
                        (bg, uniform_idx)
                    }
                    GroundStepOp::FlushGroupToMain { uniform_idx } => {
                        let bg = match (group_ping, main_ping) {
                            (true, false) => {
                                bg_flush_c_b_to_a.as_ref().expect("bg_flush_c_b_to_a")
                            }
                            (true, true) => {
                                bg_flush_c_a_to_b.as_ref().expect("bg_flush_c_a_to_b")
                            }
                            (false, false) => {
                                bg_flush_d_b_to_a.as_ref().expect("bg_flush_d_b_to_a")
                            }
                            (false, true) => {
                                bg_flush_d_a_to_b.as_ref().expect("bg_flush_d_a_to_b")
                            }
                        };
                        main_ping = !main_ping;
                        (bg, uniform_idx)
                    }
                };
                let dyn_off = (uniform_idx as u32) * (NP_UNIFORM_STRIDE as u32);
                let ground_pipe = self
                    .ground_pipe
                    .get_or_init(|| Self::compile_ground_pipe(device, &self.ground_bgl));
                let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("ink-np-ground-comp-pass"),
                    timestamp_writes: None,
                });
                cpass.set_pipeline(ground_pipe);
                cpass.set_bind_group(0, bg, &[dyn_off]);
                cpass.dispatch_workgroups(16, 16, 1);
            }

            let ((ref a_tex, _), (ref b_tex, _)) = self
                .ground_scratch_main
                .as_ref()
                .expect("ground_scratch_main allocated in prepare_init_tiles_batch");
            let final_tex = if main_ping { a_tex } else { b_tex };
            encoder.copy_texture_to_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: final_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyTextureInfo {
                    texture: &self.ground_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d {
                        x: 0,
                        y: 0,
                        z: gop.dst_slot,
                    },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::Extent3d {
                    width: TILE_SIZE as u32,
                    height: TILE_SIZE as u32,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    /// Unpins all source `GpuTilePool` slots pinned during [`Self::prepare_init_tiles_batch`].
    pub fn unpin_init_plan(&self, tile_pool: &mut GpuTilePool, plan: InitTilesPlan) {
        for s in plan.pinned_color_slots {
            tile_pool.unpin_slot(s);
        }
        for s in plan.pinned_mask_slots {
            tile_pool.unpin_mask_slot(s);
        }
        for s in plan.pinned_impasto_slots {
            tile_pool.unpin_impasto_slot(s);
        }
    }

    /// Ensures `coord` has an allocated slot in `color_pool` & `height_pool`, initializing it
    /// purely on GPU from the active layer's resident `GpuTilePool` tiles (ZERO CPU `readPixels`!).
    /// If `mix_ground_color` is true, also composites visible lower layers into `ground_pool[slot]` on GPU.
    #[allow(clippy::too_many_arguments)]
    pub fn ensure_tile_initialized(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        coord: TileCoord,
        mix_ground_color: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Option<u32> {
        let plan = self.prepare_init_tiles_batch(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            &[coord],
            mix_ground_color,
            scratch,
        );
        if !plan.tile_inits.is_empty() || !plan.ground_inits.is_empty() {
            let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-np-init-tile-enc"),
            });
            self.encode_init_tiles_plan(device, tile_pool, &mut encoder, &plan);
            queue.submit(Some(encoder.finish()));
        }
        self.unpin_init_plan(tile_pool, plan);
        self.coord_to_slot.get(&coord).copied()
    }

    /// Copies ONLY the tight dab sub-rectangle `(x, y, width, height)` from `color_scratch_tex`
    /// back to `color_tex[slot]` instead of the full 512 KB `256×256` tile!
    pub fn flush_color_scratch_subrect_to_slot(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        slot: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) {
        if width == 0 || height == 0 {
            return;
        }
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_scratch_tex,
                mip_level: 0,
                origin: wgpu::Origin3d { x, y, z: 0 },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_tex,
                mip_level: 0,
                origin: wgpu::Origin3d { x, y, z: slot },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
    }

    /// Copies ONLY the tight dab sub-rectangle `(x, y, width, height)` from `cmix_cov_scratch_tex`
    /// back to `cmix_cov[slot]` when wet-edge coverage accumulation is active.
    pub fn flush_cov_scratch_subrect_to_slot(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        slot: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) {
        if width == 0 || height == 0 || !self.cmix_cov_scratch_allocated {
            return;
        }
        if let Some(ref cov) = self.cmix_cov {
            encoder.copy_texture_to_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.cmix_cov_scratch_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d { x, y, z: 0 },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyTextureInfo {
                    texture: &cov.tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d { x, y, z: slot },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    /// Copies ONLY the tight dab sub-rectangle `(x, y, width, height)` from cell `tile_k` (`0..16`)
    /// of `color_scratch_tex` (`1024×1024`) back to `color_tex[slot]`.
    #[allow(clippy::too_many_arguments)]
    pub fn flush_color_scratch_cell_subrect_to_slot(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        tile_k: u32,
        slot: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) {
        if width == 0 || height == 0 {
            return;
        }
        let sx = (tile_k & 3) * TILE_SIZE as u32 + x;
        let sy = (tile_k >> 2) * TILE_SIZE as u32 + y;
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_scratch_tex,
                mip_level: 0,
                origin: wgpu::Origin3d { x: sx, y: sy, z: 0 },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_tex,
                mip_level: 0,
                origin: wgpu::Origin3d { x, y, z: slot },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
    }

    /// Copies ONLY the tight dab sub-rectangle `(x, y, width, height)` from cell `tile_k` (`0..16`)
    /// of `cmix_cov_scratch_tex` (`1024×1024`) back to `cmix_cov[slot]`.
    #[allow(clippy::too_many_arguments)]
    pub fn flush_cov_scratch_cell_subrect_to_slot(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        tile_k: u32,
        slot: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    ) {
        if width == 0 || height == 0 || !self.cmix_cov_scratch_allocated {
            return;
        }
        let sx = (tile_k & 3) * TILE_SIZE as u32 + x;
        let sy = (tile_k >> 2) * TILE_SIZE as u32 + y;
        if let Some(ref cov) = self.cmix_cov {
            encoder.copy_texture_to_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.cmix_cov_scratch_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d { x: sx, y: sy, z: 0 },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyTextureInfo {
                    texture: &cov.tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d { x, y, z: slot },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    /// Copies the tight sub-rectangle `(x, y, width, height)` from cell `tile_k` (`0..16`) of
    /// `color_scratch_tex` -> `color_tex[slot]` and optionally blits cell `tile_k` of
    /// `height_scratch_r32f_tex` -> `height_tex[slot]`!
    #[allow(clippy::too_many_arguments)]
    pub fn flush_scratch_cell_subrect_to_slot(
        &self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        tile_k: u32,
        slot: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
        write_height: bool,
    ) {
        if width == 0 || height == 0 {
            return;
        }
        self.flush_color_scratch_cell_subrect_to_slot(encoder, tile_k, slot, x, y, width, height);

        if write_height {
            let r32_pipe = self
                .r32_to_r16_pipe
                .get_or_init(|| Self::compile_r32_to_r16_pipe(device, &self.r32_to_r16_bgl));
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-np-r32-to-r16-cell-subrect-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.height_slice_views[slot as usize],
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
            pass.set_scissor_rect(x, y, width, height);
            pass.set_pipeline(r32_pipe);
            pass.set_bind_group(0, &self.r32_to_r16_bg, &[]);
            pass.draw(0..3, tile_k..(tile_k + 1));
        }
    }

    /// Copies full resolved `color_scratch_tex` -> `cmix_display[slot]` after opacity/wet-edge resolve.
    pub fn flush_color_scratch_to_display_slot(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        slot: u32,
    ) {
        if let Some(ref disp) = self.cmix_display {
            encoder.copy_texture_to_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.color_scratch_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyTextureInfo {
                    texture: &disp.tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d {
                        x: 0,
                        y: 0,
                        z: slot,
                    },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::Extent3d {
                    width: TILE_SIZE as u32,
                    height: TILE_SIZE as u32,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    /// Copies ONLY the tight touched sub-rectangle `(x, y, width, height)` from `color_scratch_tex`
    /// -> `color_tex[slot]` and hardware-blits strictly that scissored sub-rect from
    /// `height_scratch_r32f_tex` -> `height_tex[slot]` (`LoadOp::Load` preserves untouched pixels!).
    #[allow(clippy::too_many_arguments)]
    pub fn flush_scratch_subrect_to_slot(
        &self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        slot: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
        write_height: bool,
    ) {
        if width == 0 || height == 0 {
            return;
        }
        self.flush_color_scratch_subrect_to_slot(encoder, slot, x, y, width, height);

        if write_height {
            let r32_pipe = self
                .r32_to_r16_pipe
                .get_or_init(|| Self::compile_r32_to_r16_pipe(device, &self.r32_to_r16_bgl));
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-np-r32-to-r16-subrect-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.height_slice_views[slot as usize],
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
            pass.set_scissor_rect(x, y, width, height);
            pass.set_pipeline(r32_pipe);
            pass.set_bind_group(0, &self.r32_to_r16_bg, &[]);
            pass.draw(0..3, 0..1);
        }
    }

    /// Copies `color_scratch_tex` -> `color_tex[slot]` and hardware-blits `height_scratch_r32f_tex`
    /// -> `height_tex[slot]` (`R16Float`) inside the supplied command encoder!
    pub fn flush_scratch_to_slot(
        &self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        slot: u32,
        write_height: bool,
    ) {
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_scratch_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_tex,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: slot,
                },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
        );

        if write_height {
            let r32_pipe = self
                .r32_to_r16_pipe
                .get_or_init(|| Self::compile_r32_to_r16_pipe(device, &self.r32_to_r16_bgl));
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-np-r32-to-r16-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.height_slice_views[slot as usize],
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
            pass.set_pipeline(r32_pipe);
            pass.set_bind_group(0, &self.r32_to_r16_bg, &[]);
            pass.draw(0..3, 0..1);
        }
    }

    fn ensure_commit_staging_buffers(
        &mut self,
        device: &wgpu::Device,
        needed_tiles: usize,
        need_height: bool,
        // Native double-buffered readback staging (`commit_*_staging[0..2]`). The wasm32
        // async commit state machine passes `false`: it owns FRESH staging per chunk, so
        // the reusable pair would be pure VRAM waste on memory-constrained tablets.
        alloc_staging_pair: bool,
    ) {
        let needed_pack_batches = needed_tiles.div_ceil(NP_PACK_BATCH_TILES);
        if needed_pack_batches > self.pack_uniform_cap {
            let new_cap = needed_pack_batches.next_power_of_two().max(64);
            let old = std::mem::replace(
                &mut self.pack_uniform_buf,
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-np-pack-uniforms-dyn"),
                    size: new_cap as u64 * NP_PACK_BATCH_BYTES,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            old.destroy();
            self.pack_uniform_cap = new_cap;
            self.pack_uniform_gen = self.pack_uniform_gen.saturating_add(1);
        }
        if needed_tiles > self.commit_color_staging_cap
            || (alloc_staging_pair && self.commit_color_staging[0].is_none())
            || self.commit_rgba8_storage.is_none()
        {
            let cap = needed_tiles.next_power_of_two().max(16);
            // Packed RGBA8 (256 KB/tile — HALF the bandwidth of raw Rgba16Float!)
            let bytes = (cap * BYTES_32BIT) as u64;
            if let Some(old) = self.commit_rgba8_storage.replace(device.create_buffer(
                &wgpu::BufferDescriptor {
                    label: Some("ink-np-commit-rgba8-storage"),
                    size: bytes,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                },
            )) {
                old.destroy();
            }
            self.commit_rgba8_storage_gen = self.commit_rgba8_storage_gen.saturating_add(1);
            if alloc_staging_pair {
                for i in 0..2 {
                    if let Some(old) = self.commit_color_staging[i].replace(device.create_buffer(
                        &wgpu::BufferDescriptor {
                            label: Some("ink-np-commit-rgba8-staging"),
                            size: bytes,
                            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                            mapped_at_creation: false,
                        },
                    )) {
                        old.destroy();
                    }
                }
            }
            // Tracks the RGBA8 storage capacity in both modes (async mode never allocates
            // the reusable pair, but still grows the shared storage monotonically).
            self.commit_color_staging_cap = cap;
        }
        if alloc_staging_pair
            && need_height
            && (needed_tiles > self.commit_height_staging_cap
                || self.commit_height_staging[0].is_none())
        {
            let cap = needed_tiles.next_power_of_two().max(16);
            let bytes = (cap * BYTES_R16F) as u64;
            for i in 0..2 {
                if let Some(old) = self.commit_height_staging[i].replace(device.create_buffer(
                    &wgpu::BufferDescriptor {
                        label: Some("ink-np-commit-height-staging"),
                        size: bytes,
                        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                        mapped_at_creation: false,
                    },
                )) {
                    old.destroy();
                }
            }
            self.commit_height_staging_cap = cap;
        }
    }

    /// Commits all touched color & impasto heightfield tiles into `GpuTilePool` directly on GPU,
    /// packs `Rgba16Float -> Bayer-dithered RGBA8` on GPU (cutting readback bandwidth in half and
    /// removing 100% of CPU conversion work!), and pipelines double-buffered staging readbacks
    /// using submission-targeted waits for CPU CoW storage + Undo/Redo!
    pub fn commit_to_layer_pool(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc_id: &str,
        layer_id: &str,
    ) -> Result<CommittedNaturalPaintBatch, String> {
        if self.coord_to_slot.is_empty() {
            return Ok(CommittedNaturalPaintBatch {
                color_tiles: Vec::new(),
                impasto_tiles: Vec::new(),
            });
        }

        let mut coords_slots: Vec<(TileCoord, u32)> =
            self.coord_to_slot.iter().map(|(&c, &s)| (c, s)).collect();
        coords_slots.sort_by_key(|(c, _)| (c.ty, c.tx));
        let n = coords_slots.len();
        let commit_impasto = self.impasto_dirty;

        let pool_capacity = if commit_impasto {
            (tile_pool.capacity() as usize).min(tile_pool.impasto_capacity() as usize)
        } else {
            tile_pool.capacity() as usize
        };
        // Pool-pinning rule + hard cap so `commit_rgba8_storage` (bound whole) stays within
        // `max_storage_buffer_binding_size` and the MAP_READ staging stays small.
        let chunk_size =
            crate::gpu_sync::commit_chunk_tiles(device, pool_capacity, n, BYTES_32BIT);

        let max_req = n.min(chunk_size);
        self.ensure_commit_staging_buffers(device, max_req, commit_impasto, true);

        let use_disp = self.use_cmix_display && self.cmix_display.is_some();
        self.ensure_pack_bind_group(device, use_disp);

        struct InFlightCommitChunk {
            rb_idx: usize,
            sub_idx: wgpu::SubmissionIndex,
            color_read_bytes: u64,
            height_read_bytes: u64,
            rx_c: std::sync::mpsc::Receiver<Result<(), wgpu::BufferAsyncError>>,
            rx_h: Option<std::sync::mpsc::Receiver<Result<(), wgpu::BufferAsyncError>>>,
            coords: Vec<TileCoord>,
            color_versions: Vec<u64>,
            height_versions: Vec<u64>,
            dst_color_slots: Vec<u32>,
            dst_height_slots: Vec<u32>,
        }

        let mut color_tiles = Vec::with_capacity(n);
        let mut impasto_tiles = Vec::new();

        let submit_chunk = |pools: &mut NaturalPaintTilePools,
                            tile_pool: &mut GpuTilePool,
                            chunk: &[(TileCoord, u32)]|
         -> InFlightCommitChunk {
            let cn = chunk.len();
            let rb_idx = pools.commit_rb_idx;
            pools.commit_rb_idx ^= 1;

            let color_read_bytes = (cn * BYTES_32BIT) as u64;
            let height_read_bytes = (cn * BYTES_R16F) as u64;

            let mut coords = Vec::with_capacity(cn);
            let mut color_versions = Vec::with_capacity(cn);
            let mut height_versions = Vec::with_capacity(cn);
            let mut dst_color_slots = Vec::with_capacity(cn);
            let mut dst_height_slots = Vec::with_capacity(cn);

            // Acquire & pin destination slots so committed tiles are IMMEDIATELY resident in GpuTilePool!
            let doc_key = tile_pool.intern_doc(doc_id);
            let layer_key = tile_pool.intern_layer(layer_id);
            for &(coord, _) in chunk {
                coords.push(coord);
                let c_ver = allocate_tile_version();
                let c_key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                let c_slot = tile_pool.acquire_slot_growable(device, queue, c_key, c_ver);
                tile_pool.pin_slot(c_slot);
                dst_color_slots.push(c_slot);
                color_versions.push(c_ver);

                if commit_impasto {
                    let h_ver = allocate_tile_version();
                    let h_key = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: 0,
                        coord,
                    };
                    let h_slot =
                        tile_pool.acquire_impasto_slot_growable(device, queue, h_key, h_ver);
                    tile_pool.pin_impasto_slot(h_slot);
                    dst_height_slots.push(h_slot);
                    height_versions.push(h_ver);
                }
            }

            // Upload batched (16 tiles/dispatch) dynamic uniforms for GPU Bayer-dithered RGBA8 packing
            let pack_elem_sz = std::mem::size_of::<NpPackUniforms>();
            let inactive_pu = NpPackUniforms {
                src_slot: -1,
                out_tile_idx: 0,
                _pad0: 0,
                _pad1: 0,
            };
            let inactive_bytes = bytemuck::bytes_of(&inactive_pu);
            let num_pack_batches = cn.div_ceil(NP_PACK_BATCH_TILES);
            pools.pack_uniform_staging.clear();
            pools
                .pack_uniform_staging
                .resize(num_pack_batches * NP_PACK_BATCH_BYTES as usize, 0u8);
            for (b_idx, p_chunk) in chunk.chunks(NP_PACK_BATCH_TILES).enumerate() {
                let base = b_idx * NP_PACK_BATCH_BYTES as usize;
                for (k, &(_coord, src_slot)) in p_chunk.iter().enumerate() {
                    let pu = NpPackUniforms {
                        src_slot: src_slot as i32,
                        out_tile_idx: (b_idx * NP_PACK_BATCH_TILES + k) as u32,
                        _pad0: 0,
                        _pad1: 0,
                    };
                    let off = base + k * pack_elem_sz;
                    pools.pack_uniform_staging[off..off + pack_elem_sz]
                        .copy_from_slice(bytemuck::bytes_of(&pu));
                }
                for k in p_chunk.len()..NP_PACK_BATCH_TILES {
                    let off = base + k * pack_elem_sz;
                    pools.pack_uniform_staging[off..off + pack_elem_sz]
                        .copy_from_slice(inactive_bytes);
                }
            }
            queue.write_buffer(&pools.pack_uniform_buf, 0, &pools.pack_uniform_staging);

            let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-np-commit-pack-enc"),
            });

            let pack_bg = &pools.cached_pack_bg.as_ref().expect("pack_bg cached").1;
            let rgba8_storage = pools
                .commit_rgba8_storage
                .as_ref()
                .expect("commit_rgba8_storage");
            let color_staging = pools.commit_color_staging[rb_idx]
                .as_ref()
                .expect("commit_color_staging allocated");

            // 1. Single batched compute pass (16 tiles per dispatch, pure 2D) for GPU Bayer-dithered RGBA8 pack
            {
                let pack_pipe = pools
                    .pack_pipe
                    .get_or_init(|| Self::compile_pack_pipe(device, &pools.pack_bgl));
                let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("ink-np-pack-rgba8-batch-pass"),
                    timestamp_writes: None,
                });
                cpass.set_pipeline(pack_pipe);
                for (b_idx, p_chunk) in chunk.chunks(NP_PACK_BATCH_TILES).enumerate() {
                    let dyn_off = (b_idx as u32) * (NP_PACK_BATCH_BYTES as u32);
                    let cols = p_chunk.len().min(4) as u32;
                    let rows = p_chunk.len().div_ceil(4) as u32;
                    cpass.set_bind_group(0, pack_bg, &[dyn_off]);
                    cpass.dispatch_workgroups(cols * 16, rows * 16, 1);
                }
            }

            // 2. The `Rgba8Unorm` atlas gets exactly the dithered bytes the CPU tile gets
            //    (immediately resident for the next frame, bit-identical after any eviction).
            for (i, &dst_slot) in dst_color_slots.iter().enumerate().take(chunk.len()) {
                encoder.copy_buffer_to_texture(
                    wgpu::TexelCopyBufferInfo {
                        buffer: rgba8_storage,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: (i * crate::memory::gpu_pool::ATLAS_SLOT_BYTES) as u64,
                            bytes_per_row: Some(crate::memory::gpu_pool::ATLAS_ROW_BYTES),
                            rows_per_image: Some(TILE_SIZE as u32),
                        },
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: tile_pool.atlas_texture(),
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: dst_slot,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::Extent3d {
                        width: TILE_SIZE as u32,
                        height: TILE_SIZE as u32,
                        depth_or_array_layers: 1,
                    },
                );
            }

            // 3. Single packed buffer copy (256 KB/tile instead of 512 KB/tile!)
            encoder.copy_buffer_to_buffer(
                rgba8_storage,
                0,
                color_staging,
                0,
                color_read_bytes,
            );

            let height_staging = if commit_impasto {
                pools.commit_height_staging[rb_idx].as_ref()
            } else {
                None
            };
            if let Some(h_staging) = height_staging {
                let imp_tex = tile_pool.ensure_impasto_atlas_texture(device);
                for (i, &(_coord, src_slot)) in chunk.iter().enumerate() {
                    encoder.copy_texture_to_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture: &pools.height_tex,
                            mip_level: 0,
                            origin: wgpu::Origin3d {
                                x: 0,
                                y: 0,
                                z: src_slot,
                            },
                            aspect: wgpu::TextureAspect::All,
                        },
                        wgpu::TexelCopyTextureInfo {
                            texture: imp_tex,
                            mip_level: 0,
                            origin: wgpu::Origin3d {
                                x: 0,
                                y: 0,
                                z: dst_height_slots[i],
                            },
                            aspect: wgpu::TextureAspect::All,
                        },
                        wgpu::Extent3d {
                            width: TILE_SIZE as u32,
                            height: TILE_SIZE as u32,
                            depth_or_array_layers: 1,
                        },
                    );
                    encoder.copy_texture_to_buffer(
                        wgpu::TexelCopyTextureInfo {
                            texture: &pools.height_tex,
                            mip_level: 0,
                            origin: wgpu::Origin3d {
                                x: 0,
                                y: 0,
                                z: src_slot,
                            },
                            aspect: wgpu::TextureAspect::All,
                        },
                        wgpu::TexelCopyBufferInfo {
                            buffer: h_staging,
                            layout: wgpu::TexelCopyBufferLayout {
                                offset: (i * BYTES_R16F) as u64,
                                bytes_per_row: Some((TILE_SIZE * 2) as u32), // 512 (multiple of 256!)
                                rows_per_image: Some(TILE_SIZE as u32),
                            },
                        },
                        wgpu::Extent3d {
                            width: TILE_SIZE as u32,
                            height: TILE_SIZE as u32,
                            depth_or_array_layers: 1,
                        },
                    );
                }
            }

            let sub_idx = queue.submit(Some(encoder.finish()));

            // Kick off async mapping immediately so GPU work overlaps with next chunk!
            let c_slice = color_staging.slice(0..color_read_bytes);
            let (tx_c, rx_c) = std::sync::mpsc::channel();
            c_slice.map_async(wgpu::MapMode::Read, move |res| {
                let _ = tx_c.send(res);
            });

            let rx_h = height_staging.map(|hs| {
                let h_slice = hs.slice(0..height_read_bytes);
                let (tx_h, rx_h) = std::sync::mpsc::channel();
                h_slice.map_async(wgpu::MapMode::Read, move |res| {
                    let _ = tx_h.send(res);
                });
                rx_h
            });

            InFlightCommitChunk {
                rb_idx,
                sub_idx,
                color_read_bytes,
                height_read_bytes,
                rx_c,
                rx_h,
                coords,
                color_versions,
                height_versions,
                dst_color_slots,
                dst_height_slots,
            }
        };

        let drain_chunk = |pools: &NaturalPaintTilePools,
                           tile_pool: &mut GpuTilePool,
                           fl: InFlightCommitChunk,
                           color_tiles: &mut Vec<(TileCoord, Vec<u8>, u64)>,
                           impasto_tiles: &mut Vec<(TileCoord, Vec<u8>, u64)>|
         -> Result<(), String> {
            let unpin_chunk = |pool: &mut GpuTilePool| {
                for &s in &fl.dst_color_slots {
                    pool.unpin_slot(s);
                }
                for &s in &fl.dst_height_slots {
                    pool.unpin_impasto_slot(s);
                }
            };

            let unmap_height_if_pending = || {
                if fl.rx_h.is_some() {
                    if let Some(hs) = pools.commit_height_staging[fl.rb_idx].as_ref() {
                        hs.unmap();
                    }
                }
            };

            let color_staging = pools.commit_color_staging[fl.rb_idx]
                .as_ref()
                .expect("commit_color_staging allocated");
            let c_recv = crate::gpu_sync::wait_for_buffer_map(
                device,
                color_staging,
                Some(fl.sub_idx.clone()),
                &fl.rx_c,
                "NaturalPaint color commit",
            );
            if let Err(err) = c_recv {
                unmap_height_if_pending();
                unpin_chunk(tile_pool);
                return Err(err);
            }

            let c_slice = color_staging.slice(0..fl.color_read_bytes);
            let c_mapped = match c_slice.get_mapped_range() {
                Ok(m) => m,
                Err(e) => {
                    color_staging.unmap();
                    unmap_height_if_pending();
                    unpin_chunk(tile_pool);
                    return Err(format!("NaturalPaint color get_mapped_range failed: {e}"));
                }
            };
            // Direct memcpy of GPU-packed Bayer-dithered RGBA8 (ZERO CPU f16 conversion!)
            for (i, &coord) in fl.coords.iter().enumerate() {
                let rgba8 = c_mapped[i * BYTES_32BIT..(i + 1) * BYTES_32BIT].to_vec();
                color_tiles.push((coord, rgba8, fl.color_versions[i]));
            }
            drop(c_mapped);
            color_staging.unmap();

            if let Some(rx_h) = fl.rx_h {
                let hs = pools.commit_height_staging[fl.rb_idx]
                    .as_ref()
                    .expect("commit_height_staging allocated");
                let h_recv = crate::gpu_sync::wait_for_buffer_map(
                    device,
                    hs,
                    Some(fl.sub_idx),
                    &rx_h,
                    "NaturalPaint impasto commit",
                );
                if let Err(err) = h_recv {
                    unpin_chunk(tile_pool);
                    return Err(err);
                }
                let h_mapped = match hs.slice(0..fl.height_read_bytes).get_mapped_range() {
                    Ok(m) => m,
                    Err(e) => {
                        hs.unmap();
                        unpin_chunk(tile_pool);
                        return Err(format!("NaturalPaint impasto get_mapped_range failed: {e}"));
                    }
                };
                for (i, &coord) in fl.coords.iter().enumerate() {
                    let raw_r16f = h_mapped[i * BYTES_R16F..(i + 1) * BYTES_R16F].to_vec();
                    impasto_tiles.push((coord, raw_r16f, fl.height_versions[i]));
                }
                drop(h_mapped);
                hs.unmap();
            }

            unpin_chunk(tile_pool);
            Ok(())
        };

        let mut prev_in_flight: Option<InFlightCommitChunk> = None;
        for chunk in coords_slots.chunks(chunk_size) {
            let cur = submit_chunk(self, tile_pool, chunk);
            if let Some(prev) = prev_in_flight.take() {
                if let Err(err) =
                    drain_chunk(self, tile_pool, prev, &mut color_tiles, &mut impasto_tiles)
                {
                    let _ = drain_chunk(self, tile_pool, cur, &mut color_tiles, &mut impasto_tiles);
                    // Earlier chunks already wrote uncommitted tiles into `tile_pool`; invalidate
                    // this layer so VRAM re-uploads cleanly from CPU and never desyncs!
                    tile_pool.invalidate_layer(doc_id, layer_id);
                    self.reset_for_stroke();
                    return Err(err);
                }
            }
            prev_in_flight = Some(cur);
        }
        if let Some(last) = prev_in_flight {
            if let Err(err) =
                drain_chunk(self, tile_pool, last, &mut color_tiles, &mut impasto_tiles)
            {
                tile_pool.invalidate_layer(doc_id, layer_id);
                self.reset_for_stroke();
                return Err(err);
            }
        }

        self.reset_for_stroke();
        Ok(CommittedNaturalPaintBatch {
            color_tiles,
            impasto_tiles,
        })
    }

    /// Ensures the cached RGBA8 pack bind group matches the current pool generations.
    /// Shared by the synchronous native commit and the wasm32 async commit state machine.
    fn ensure_pack_bind_group(&mut self, device: &wgpu::Device, use_disp: bool) {
        let pack_key = (
            self.atlas_gen,
            self.pack_uniform_gen,
            self.commit_rgba8_storage_gen,
            use_disp,
        );
        if self
            .cached_pack_bg
            .as_ref()
            .map(|(k, _)| *k != pack_key)
            .unwrap_or(true)
        {
            let src_view = if use_disp {
                &self.cmix_display.as_ref().expect("cmix_display").array_view
            } else {
                &self.color_array_view
            };
            let storage = self
                .commit_rgba8_storage
                .as_ref()
                .expect("commit_rgba8_storage allocated");
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-np-pack-rgba8-bg"),
                layout: &self.pack_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.pack_uniform_buf,
                            offset: 0,
                            size: NonZeroU64::new(NP_PACK_BATCH_BYTES),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(src_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: storage.as_entire_binding(),
                    },
                ],
            });
            self.cached_pack_bg = Some((pack_key, bg));
        }
    }

    /// Begins a NaturalPaint pen-up commit.
    ///
    /// Native: identical to [`Self::commit_to_layer_pool`] (blocking pipelined readback).
    /// WASM (wasm32, TASK-208 follow-up): submits the first chunk's GPU work plus
    /// non-blocking `map_async` readback and queues the commit;
    /// [`Self::drain_natural_paint_commits`] completes it on later frames. Never blocks —
    /// the old `gpu_sync` wait panicked on wasm32 because `map_async` callbacks can only
    /// fire between Rust executions, so the 2 s `recv_timeout` always expired and the
    /// fail-fast guard fired.
    pub fn begin_natural_paint_commit(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc_id: &str,
        layer_id: &str,
    ) -> Result<NaturalPaintCommitBegin, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            Ok(NaturalPaintCommitBegin::Immediate(
                self.commit_to_layer_pool(device, queue, tile_pool, doc_id, layer_id)?,
            ))
        }
        #[cfg(target_arch = "wasm32")]
        {
            if self.coord_to_slot.is_empty() {
                return Ok(NaturalPaintCommitBegin::Immediate(
                    CommittedNaturalPaintBatch {
                        color_tiles: Vec::new(),
                        impasto_tiles: Vec::new(),
                    },
                ));
            }
            let mut coords_slots: Vec<(TileCoord, u32)> = self
                .coord_to_slot
                .iter()
                .map(|(&c, &s)| (c, s))
                .collect();
            coords_slots.sort_by_key(|(c, _)| (c.ty, c.tx));
            let n = coords_slots.len();
            let commit_impasto = self.impasto_dirty;
            // Snapshot BEFORE `reset_for_stroke` clears the cmix display flags — the pack
            // source view must match what the synchronous commit would have used.
            let use_disp = self.use_cmix_display && self.cmix_display.is_some();
            let pool_capacity = if commit_impasto {
                (tile_pool.capacity() as usize).min(tile_pool.impasto_capacity() as usize)
            } else {
                tile_pool.capacity() as usize
            };
            let chunk_size =
                crate::gpu_sync::commit_chunk_tiles(device, pool_capacity, n, BYTES_32BIT);
            // Snapshot stroke state, then reset: the next stroke's dabs accumulate a fresh
            // `coord_to_slot` while this commit's readback is still in flight.
            self.reset_for_stroke();
            self.ensure_commit_staging_buffers(device, n.min(chunk_size), commit_impasto, false);
            self.ensure_pack_bind_group(device, use_disp);
            let mut remaining: std::collections::VecDeque<Vec<(TileCoord, u32)>> =
                std::collections::VecDeque::new();
            for chunk in coords_slots.chunks(chunk_size) {
                remaining.push_back(chunk.to_vec());
            }
            self.np_commit_seq = self.np_commit_seq.saturating_add(1);
            let seq = self.np_commit_seq;
            let mut pending = PendingNaturalPaintCommit {
                seq,
                in_flight: Vec::new(),
                remaining,
                commit_impasto,
                doc_id: doc_id.to_string(),
                layer_id: layer_id.to_string(),
                color_tiles: Vec::with_capacity(n),
                impasto_tiles: Vec::new(),
            };
            self.submit_next_np_chunk(device, queue, tile_pool, &mut pending);
            self.pending_np_commits.push_back(pending);
            Ok(NaturalPaintCommitBegin::Submitted(seq))
        }
    }

    /// WASM (TASK-208 follow-up): submits the next queued chunk of a pending NaturalPaint
    /// commit with FRESH staging buffers + non-blocking `map_async` readback.
    #[cfg(target_arch = "wasm32")]
    fn submit_next_np_chunk(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        pending: &mut PendingNaturalPaintCommit,
    ) {
        let Some(chunk) = pending.remaining.pop_front() else {
            return;
        };
        let fl = self.submit_np_chunk_async(
            device,
            queue,
            tile_pool,
            &chunk,
            pending.commit_impasto,
            &pending.doc_id,
            &pending.layer_id,
        );
        pending.in_flight.push(fl);
    }

    /// WASM (TASK-208 follow-up): submits one NaturalPaint commit chunk with fresh staging
    /// + non-blocking `map_async` readback (TASK-207 `PendingWasmChunk` pattern). Mirrors
    /// the synchronous submit logic by design — the native path keeps its double-buffered
    /// `commit_*_staging[rb_idx]` flow untouched.
    #[cfg(target_arch = "wasm32")]
    fn submit_np_chunk_async(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        chunk: &[(TileCoord, u32)],
        commit_impasto: bool,
        doc_id: &str,
        layer_id: &str,
    ) -> AsyncCommitChunk {
        let cn = chunk.len();
        let color_read_bytes = (cn * BYTES_32BIT) as u64;
        let height_read_bytes = (cn * BYTES_R16F) as u64;

        let mut coords = Vec::with_capacity(cn);
        let mut color_versions = Vec::with_capacity(cn);
        let mut height_versions = Vec::with_capacity(cn);
        let mut dst_color_slots = Vec::with_capacity(cn);
        let mut dst_height_slots = Vec::with_capacity(cn);

        // Acquire & pin destination slots so committed tiles are IMMEDIATELY resident in GpuTilePool!
        let doc_key = tile_pool.intern_doc(doc_id);
        let layer_key = tile_pool.intern_layer(layer_id);
        for &(coord, _) in chunk {
            coords.push(coord);
            let c_ver = allocate_tile_version();
            let c_key = GpuTileKey {
                doc_id: doc_key,
                layer_id: layer_key,
                lod: 0,
                coord,
            };
            let c_slot = tile_pool.acquire_slot_growable(device, queue, c_key, c_ver);
            tile_pool.pin_slot(c_slot);
            dst_color_slots.push(c_slot);
            color_versions.push(c_ver);

            if commit_impasto {
                let h_ver = allocate_tile_version();
                let h_key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                let h_slot =
                    tile_pool.acquire_impasto_slot_growable(device, queue, h_key, h_ver);
                tile_pool.pin_impasto_slot(h_slot);
                dst_height_slots.push(h_slot);
                height_versions.push(h_ver);
            }
        }

        // Upload batched (16 tiles/dispatch) dynamic uniforms for GPU Bayer-dithered RGBA8 packing
        let pack_elem_sz = std::mem::size_of::<NpPackUniforms>();
        let inactive_pu = NpPackUniforms {
            src_slot: -1,
            out_tile_idx: 0,
            _pad0: 0,
            _pad1: 0,
        };
        let inactive_bytes = bytemuck::bytes_of(&inactive_pu);
        let num_pack_batches = cn.div_ceil(NP_PACK_BATCH_TILES);
        self.pack_uniform_staging.clear();
        self.pack_uniform_staging
            .resize(num_pack_batches * NP_PACK_BATCH_BYTES as usize, 0u8);
        for (b_idx, p_chunk) in chunk.chunks(NP_PACK_BATCH_TILES).enumerate() {
            let base = b_idx * NP_PACK_BATCH_BYTES as usize;
            for (k, &(_coord, src_slot)) in p_chunk.iter().enumerate() {
                let pu = NpPackUniforms {
                    src_slot: src_slot as i32,
                    out_tile_idx: (b_idx * NP_PACK_BATCH_TILES + k) as u32,
                    _pad0: 0,
                    _pad1: 0,
                };
                let off = base + k * pack_elem_sz;
                self.pack_uniform_staging[off..off + pack_elem_sz]
                    .copy_from_slice(bytemuck::bytes_of(&pu));
            }
            for k in p_chunk.len()..NP_PACK_BATCH_TILES {
                let off = base + k * pack_elem_sz;
                self.pack_uniform_staging[off..off + pack_elem_sz]
                    .copy_from_slice(inactive_bytes);
            }
        }
        queue.write_buffer(&self.pack_uniform_buf, 0, &self.pack_uniform_staging);

        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-np-async-commit-enc"),
        });

        let pack_bg = &self.cached_pack_bg.as_ref().expect("pack_bg cached").1;
        let rgba8_storage = self
            .commit_rgba8_storage
            .as_ref()
            .expect("commit_rgba8_storage");

        // Pooled staging per chunk (TASK-207/214 perf): consecutive commits never
        // contend; buffers are recycled from the size-bucket free list.
        let (color_staging, color_staging_bucket) = self
            .np_staging_pool
            .acquire(device, color_read_bytes, "ink-np-async-color-staging");
        let (height_staging, height_staging_bucket) = if commit_impasto {
            let (buf, bucket) = self
                .np_staging_pool
                .acquire(device, height_read_bytes, "ink-np-async-height-staging");
            (Some(buf), bucket)
        } else {
            (None, 0)
        };

        // 1. Single batched compute pass (16 tiles per dispatch, pure 2D) for GPU Bayer-dithered RGBA8 pack
        {
            let pack_pipe = self
                .pack_pipe
                .get_or_init(|| Self::compile_pack_pipe(device, &self.pack_bgl));
            let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("ink-np-async-pack-rgba8-batch-pass"),
                timestamp_writes: None,
            });
            cpass.set_pipeline(pack_pipe);
            for (b_idx, p_chunk) in chunk.chunks(NP_PACK_BATCH_TILES).enumerate() {
                let dyn_off = (b_idx as u32) * (NP_PACK_BATCH_BYTES as u32);
                let cols = p_chunk.len().min(4) as u32;
                let rows = p_chunk.len().div_ceil(4) as u32;
                cpass.set_bind_group(0, pack_bg, &[dyn_off]);
                cpass.dispatch_workgroups(cols * 16, rows * 16, 1);
            }
        }

        // 2. The `Rgba8Unorm` atlas gets exactly the dithered bytes the CPU tile gets
        //    (immediately resident for the next frame, bit-identical after any eviction).
        for (i, &dst_slot) in dst_color_slots.iter().enumerate().take(chunk.len()) {
            encoder.copy_buffer_to_texture(
                wgpu::TexelCopyBufferInfo {
                    buffer: rgba8_storage,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: (i * crate::memory::gpu_pool::ATLAS_SLOT_BYTES) as u64,
                        bytes_per_row: Some(crate::memory::gpu_pool::ATLAS_ROW_BYTES),
                        rows_per_image: Some(TILE_SIZE as u32),
                    },
                },
                wgpu::TexelCopyTextureInfo {
                    texture: tile_pool.atlas_texture(),
                    mip_level: 0,
                    origin: wgpu::Origin3d {
                        x: 0,
                        y: 0,
                        z: dst_slot,
                    },
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::Extent3d {
                    width: TILE_SIZE as u32,
                    height: TILE_SIZE as u32,
                    depth_or_array_layers: 1,
                },
            );
        }

        // 3. Single packed buffer copy into this chunk's fresh color staging
        encoder.copy_buffer_to_buffer(
            rgba8_storage,
            0,
            &color_staging,
            0,
            color_read_bytes,
        );

        // 4. Impasto heightfield: atlas copy + this chunk's fresh staging copy
        if let Some(h_staging) = height_staging.as_ref() {
            let imp_tex = tile_pool.ensure_impasto_atlas_texture(device);
            for (i, &(_coord, src_slot)) in chunk.iter().enumerate() {
                encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &self.height_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: src_slot,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: imp_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: dst_height_slots[i],
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::Extent3d {
                        width: TILE_SIZE as u32,
                        height: TILE_SIZE as u32,
                        depth_or_array_layers: 1,
                    },
                );
                encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        texture: &self.height_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: src_slot,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer: h_staging,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: (i * BYTES_R16F) as u64,
                            bytes_per_row: Some((TILE_SIZE * 2) as u32), // 512 (multiple of 256!)
                            rows_per_image: Some(TILE_SIZE as u32),
                        },
                    },
                    wgpu::Extent3d {
                        width: TILE_SIZE as u32,
                        height: TILE_SIZE as u32,
                        depth_or_array_layers: 1,
                    },
                );
            }
        }

        queue.submit(Some(encoder.finish()));

        // Kick off async mapping immediately (TASK-207 pattern): the callbacks flip flags
        // and record results; polling in `drain_one_np_commit` never consumes them.
        let ready_c = Arc::new(AtomicBool::new(false));
        let result_c = Arc::new(Mutex::new(None));
        let c_slice = color_staging.slice(0..color_read_bytes);
        {
            let (rc, rs) = (ready_c.clone(), result_c.clone());
            c_slice.map_async(wgpu::MapMode::Read, move |res| {
                *rs.lock().unwrap() = Some(res);
                rc.store(true, Ordering::SeqCst);
            });
        }
        let (ready_h, result_h) = if height_staging.is_some() {
            let rh = Arc::new(AtomicBool::new(false));
            let rres = Arc::new(Mutex::new(None));
            let hs = height_staging.as_ref().expect("height staging allocated");
            let h_slice = hs.slice(0..height_read_bytes);
            {
                let (rh2, rres2) = (rh.clone(), rres.clone());
                h_slice.map_async(wgpu::MapMode::Read, move |res| {
                    *rres2.lock().unwrap() = Some(res);
                    rh2.store(true, Ordering::SeqCst);
                });
            }
            (Some(rh), Some(rres))
        } else {
            (None, None)
        };

        AsyncCommitChunk {
            color_read_bytes,
            height_read_bytes,
            coords,
            color_versions,
            height_versions,
            dst_color_slots,
            dst_height_slots,
            color_staging,
            color_staging_bucket,
            height_staging,
            height_staging_bucket,
            ready_c,
            result_c,
            ready_h,
            result_h,
        }
    }

    /// WASM (TASK-208 follow-up): drain deferred NaturalPaint commits whose `map_async`
    /// readbacks have resolved. Returns `(seq, result)` for commits completed this call,
    /// in submission order. Never blocks: unresolved chunks simply stay queued.
    #[cfg(target_arch = "wasm32")]
    pub fn drain_natural_paint_commits(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
    ) -> Vec<(u64, Result<CommittedNaturalPaintBatch, String>)> {
        let mut completed = Vec::new();
        let mut idx = 0;
        while idx < self.pending_np_commits.len() {
            // Take the commit out so `drain_one_np_commit` can borrow `self` mutably.
            let Some(mut pending) = self.pending_np_commits.remove(idx) else {
                idx += 1;
                continue;
            };
            match self.drain_one_np_commit(device, queue, tile_pool, &mut pending) {
                Some(done) => completed.push(done),
                None => {
                    self.pending_np_commits.insert(idx, pending);
                    idx += 1;
                }
            }
        }
        completed
    }

    /// WASM (TASK-208 follow-up): advances one pending NaturalPaint commit. `Some` = the
    /// commit completed (Ok batch / Err readback failure); `None` = still in flight.
    #[cfg(target_arch = "wasm32")]
    fn drain_one_np_commit(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        pending: &mut PendingNaturalPaintCommit,
    ) -> Option<(u64, Result<CommittedNaturalPaintBatch, String>)> {
        loop {
            // Peek the front chunk's map state. The flags are callback-set and polling
            // never consumes them, so a chunk whose color resolved but height is still
            // pending simply stays queued and gets re-checked next frame.
            let (color_err, height_err) = {
                let Some(fl) = pending.in_flight.first() else {
                    break;
                };
                if !fl.ready_c.load(Ordering::Acquire) {
                    break; // color map still in flight
                }
                let color_err = fl
                    .result_c
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(|r| r.as_ref().err())
                    .map(|e| e.to_string());
                let height_err = match (fl.ready_h.as_ref(), fl.result_h.as_ref()) {
                    (Some(rh), Some(rres)) => {
                        if !rh.load(Ordering::Acquire) {
                            break; // height map still in flight
                        }
                        rres.lock()
                            .unwrap()
                            .as_ref()
                            .and_then(|r| r.as_ref().err())
                            .map(|e| e.to_string())
                    }
                    _ => None, // no height stream for this chunk
                };
                (color_err, height_err)
            };
            // Both maps resolved — take the chunk out and process it.
            let mut fl = pending.in_flight.remove(0);
            if let Some(detail) = color_err.or(height_err) {
                // Mirror the native drain error cleanup.
                if let Some(hs) = fl.height_staging.as_ref() {
                    hs.unmap();
                }
                for &s in &fl.dst_color_slots {
                    tile_pool.unpin_slot(s);
                }
                for &s in &fl.dst_height_slots {
                    tile_pool.unpin_impasto_slot(s);
                }
                tile_pool.invalidate_layer(&pending.doc_id, &pending.layer_id);
                return Some((
                    pending.seq,
                    Err(format!(
                        "NaturalPaint commit readback failed (seq {}): {detail}",
                        pending.seq
                    )),
                ));
            }
            if let Err(err) = self.read_async_chunk(
                tile_pool,
                &mut fl,
                &mut pending.color_tiles,
                &mut pending.impasto_tiles,
            ) {
                tile_pool.invalidate_layer(&pending.doc_id, &pending.layer_id);
                return Some((pending.seq, Err(err)));
            }
            // TASK-214 perf: return the (now unmapped) staging buffers to the
            // pool instead of leaking them; bounded free-list destroys overflow.
            self.np_staging_pool
                .release(fl.color_staging, fl.color_staging_bucket);
            if let Some(hs) = fl.height_staging {
                self.np_staging_pool.release(hs, fl.height_staging_bucket);
            }
        }
        // All chunks drained?
        if pending.in_flight.is_empty() && pending.remaining.is_empty() {
            return Some((
                pending.seq,
                Ok(CommittedNaturalPaintBatch {
                    color_tiles: std::mem::take(&mut pending.color_tiles),
                    impasto_tiles: std::mem::take(&mut pending.impasto_tiles),
                }),
            ));
        }
        // Slot free → submit the next chunk.
        if pending.in_flight.is_empty() && !pending.remaining.is_empty() {
            self.submit_next_np_chunk(device, queue, tile_pool, pending);
        }
        None
    }

    /// WASM (TASK-208 follow-up): reads a fully-resolved async chunk's mapped staging into
    /// CPU tiles (non-blocking — the maps already resolved; no `gpu_sync` wait).
    #[cfg(target_arch = "wasm32")]
    fn read_async_chunk(
        &self,
        tile_pool: &mut GpuTilePool,
        fl: &mut AsyncCommitChunk,
        color_tiles: &mut Vec<(TileCoord, Vec<u8>, u64)>,
        impasto_tiles: &mut Vec<(TileCoord, Vec<u8>, u64)>,
    ) -> Result<(), String> {
        let unpin = |pool: &mut GpuTilePool| {
            for &s in &fl.dst_color_slots {
                pool.unpin_slot(s);
            }
            for &s in &fl.dst_height_slots {
                pool.unpin_impasto_slot(s);
            }
        };
        let c_mapped = match fl
            .color_staging
            .slice(0..fl.color_read_bytes)
            .get_mapped_range()
        {
            Ok(m) => m,
            Err(e) => {
                fl.color_staging.unmap();
                unpin(tile_pool);
                return Err(format!("NaturalPaint color get_mapped_range failed: {e}"));
            }
        };
        // Direct memcpy of GPU-packed Bayer-dithered RGBA8 (ZERO CPU f16 conversion!)
        for (i, &coord) in fl.coords.iter().enumerate() {
            let rgba8 = c_mapped[i * BYTES_32BIT..(i + 1) * BYTES_32BIT].to_vec();
            color_tiles.push((coord, rgba8, fl.color_versions[i]));
        }
        drop(c_mapped);
        fl.color_staging.unmap();
        if fl.height_staging.is_some() {
            let hs = fl
                .height_staging
                .as_ref()
                .expect("async impasto chunk owns height staging");
            let h_mapped = match hs
                .slice(0..fl.height_read_bytes)
                .get_mapped_range()
            {
                Ok(m) => m,
                Err(e) => {
                    hs.unmap();
                    unpin(tile_pool);
                    return Err(format!("NaturalPaint impasto get_mapped_range failed: {e}"));
                }
            };
            for (i, &coord) in fl.coords.iter().enumerate() {
                let raw_r16f = h_mapped[i * BYTES_R16F..(i + 1) * BYTES_R16F].to_vec();
                impasto_tiles.push((coord, raw_r16f, fl.height_versions[i]));
            }
            drop(h_mapped);
            hs.unmap();
        }
        unpin(tile_pool);
        Ok(())
    }

    /// WASM (TASK-208 follow-up): true while deferred NaturalPaint commits await readback.
    #[cfg(target_arch = "wasm32")]
    pub fn wasm_np_commits_pending(&self) -> bool {
        !self.pending_np_commits.is_empty()
    }
}

struct GroundCollectCtx<'a> {
    device: &'a wgpu::Device,
    queue: &'a wgpu::Queue,
    tile_pool: &'a mut GpuTilePool,
    doc: &'a Document,
    doc_key: u32,
    coord: TileCoord,
    active_id: &'a str,
    scratch: Option<&'a dyn ScratchBackend>,
    uniforms: &'a mut Vec<GroundLayerUniforms>,
    steps: &'a mut Vec<GroundStepOp>,
    pinned_color_slots: &'a mut Vec<u32>,
    pinned_mask_slots: &'a mut Vec<u32>,
    main_written: bool,
    group_written: bool,
}

impl<'a> GroundCollectCtx<'a> {
    fn subtree_contains(node: &LayerTreeNode, layers: &[LayerNode], target_id: &str) -> bool {
        if let Some(l) = layers.get(node.layer_index) {
            if l.meta.id == target_id {
                return true;
            }
        }
        node.children
            .iter()
            .any(|c| Self::subtree_contains(c, layers, target_id))
    }

    fn resolve_mask(&mut self, layer: &LayerNode) -> Option<(i32, f32)> {
        if !layer_has_active_mask(layer) {
            return Some((-1, 1.0));
        }
        let mask_default = layer.grid.mask_default_value as f32 / 255.0;
        if let Some(mask_tile) = layer.grid.mask_tiles.get(&self.coord) {
            let layer_key = self.tile_pool.intern_layer(&layer.meta.id);
            let mkey = GpuTileKey {
                doc_id: self.doc_key,
                layer_id: layer_key,
                lod: 0,
                coord: self.coord,
            };
            if let Ok(mslot) = self.tile_pool.ensure_mask_uploaded(
                self.device,
                self.queue,
                mkey,
                mask_tile,
                self.scratch,
            ) {
                self.tile_pool.pin_mask_slot(mslot);
                self.pinned_mask_slots.push(mslot);
                return Some((mslot as i32, mask_default));
            }
        }
        if mask_default <= 0.001 {
            None
        } else {
            Some((-1, mask_default))
        }
    }

    fn emit_raster(
        &mut self,
        layer: &LayerNode,
        to_group: bool,
        blend: BlendMode,
        opacity: f32,
        source_atop: bool,
    ) {
        if !layer.meta.layer_type.has_tiles() || opacity <= 0.001 {
            return;
        }
        let is_first = if to_group {
            !self.group_written
        } else {
            !self.main_written
        };
        if source_atop && is_first {
            return;
        }
        let Some(tile) = layer.grid.get_tile(self.coord) else {
            return;
        };
        let Some((mask_slot, mask_default)) = self.resolve_mask(layer) else {
            return;
        };
        let layer_key = self.tile_pool.intern_layer(&layer.meta.id);
        let key = GpuTileKey {
            doc_id: self.doc_key,
            layer_id: layer_key,
            lod: 0,
            coord: self.coord,
        };
        let Ok(src_slot) = self.tile_pool.ensure_tile_uploaded_growable(
            self.device,
            self.queue,
            key,
            tile,
            self.scratch,
        ) else {
            return;
        };
        self.tile_pool.pin_slot(src_slot);
        self.pinned_color_slots.push(src_slot);

        let uniform_idx = self.uniforms.len();
        self.uniforms.push(GroundLayerUniforms {
            src_slot: src_slot as i32,
            opacity: opacity.clamp(0.0, 1.0),
            is_first: u32::from(is_first),
            blend_mode: blend_mode_to_code(blend),
            mask_slot,
            mask_default,
            source_atop: u32::from(source_atop),
            _pad: 0,
        });
        if to_group {
            self.steps.push(GroundStepOp::LayerToGroup { uniform_idx });
            self.group_written = true;
        } else {
            self.steps.push(GroundStepOp::LayerToMain { uniform_idx });
            self.main_written = true;
        }
    }

    fn emit_flush_group(&mut self, blend: BlendMode, opacity: f32, mask: (i32, f32)) {
        if !self.group_written || opacity <= 0.001 {
            self.group_written = false;
            return;
        }
        let is_first = !self.main_written;
        let uniform_idx = self.uniforms.len();
        self.uniforms.push(GroundLayerUniforms {
            src_slot: -1,
            opacity: opacity.clamp(0.0, 1.0),
            is_first: u32::from(is_first),
            blend_mode: blend_mode_to_code(blend),
            mask_slot: mask.0,
            mask_default: mask.1,
            source_atop: 0,
            _pad: 0,
        });
        self.steps
            .push(GroundStepOp::FlushGroupToMain { uniform_idx });
        self.main_written = true;
        self.group_written = false;
    }

    fn emit_clipped_subtree(&mut self, node: &LayerTreeNode, inherited_opacity: f32) -> bool {
        let Some(layer) = self.doc.layers.get(node.layer_index) else {
            return false;
        };
        if layer.meta.id == self.active_id {
            return true;
        }
        if !layer.meta.visible || layer.meta.opacity <= 0.001 {
            return Self::subtree_contains(node, &self.doc.layers, self.active_id);
        }
        if layer.meta.layer_type.is_folder_like() {
            for child in node.children.iter().rev() {
                if self.emit_clipped_subtree(child, inherited_opacity * layer.meta.opacity) {
                    return true;
                }
            }
            return false;
        }
        self.emit_raster(
            layer,
            true,
            layer.meta.blend_mode,
            layer.meta.opacity * inherited_opacity,
            true,
        );
        false
    }

    fn collect_siblings(
        &mut self,
        nodes_top_to_bottom: &[LayerTreeNode],
        to_group: bool,
        inherited_opacity: f32,
    ) -> bool {
        let siblings_b2t: Vec<LayerTreeNode> =
            nodes_top_to_bottom.iter().rev().cloned().collect();
        let groups = group_tree_nodes_for_compositing(siblings_b2t, &self.doc.layers);

        for group in &groups {
            let Some(base_layer) = self.doc.layers.get(group.base_node.layer_index) else {
                continue;
            };
            if base_layer.meta.id == self.active_id {
                return true;
            }
            let base_has_active =
                Self::subtree_contains(&group.base_node, &self.doc.layers, self.active_id);
            let clipped_has_active = group
                .clipped_nodes
                .iter()
                .any(|cn| Self::subtree_contains(cn, &self.doc.layers, self.active_id));

            if !base_layer.meta.visible || base_layer.meta.opacity <= 0.001 {
                if base_has_active || clipped_has_active {
                    return true;
                }
                continue;
            }

            if base_layer.meta.layer_type.is_folder_like() && base_has_active {
                self.collect_siblings(
                    &group.base_node.children,
                    to_group,
                    inherited_opacity * base_layer.meta.opacity,
                );
                return true;
            }

            let has_active_clipped = clipped_has_active
                || group.clipped_nodes.iter().any(|cn| {
                    self.doc.layers.get(cn.layer_index).is_some_and(|l| {
                        l.meta.visible && l.meta.opacity > 0.001
                    })
                });

            if !has_active_clipped {
                if base_layer.meta.layer_type == LayerType::Folder
                    && folder_is_true_pass_through(base_layer)
                {
                    if self.collect_siblings(
                        &group.base_node.children,
                        to_group,
                        inherited_opacity * base_layer.meta.opacity,
                    ) {
                        return true;
                    }
                } else if base_layer.meta.layer_type.is_folder_like() {
                    if !to_group {
                        if let Some(fmask) = self.resolve_mask(base_layer) {
                            self.group_written = false;
                            self.collect_siblings(&group.base_node.children, true, 1.0);
                            let fblend = if base_layer.meta.blend_mode == BlendMode::PassThrough {
                                BlendMode::Normal
                            } else {
                                base_layer.meta.blend_mode
                            };
                            self.emit_flush_group(
                                fblend,
                                base_layer.meta.opacity * inherited_opacity,
                                fmask,
                            );
                        }
                    } else {
                        self.collect_siblings(
                            &group.base_node.children,
                            true,
                            inherited_opacity * base_layer.meta.opacity,
                        );
                    }
                } else {
                    self.emit_raster(
                        base_layer,
                        to_group,
                        base_layer.meta.blend_mode,
                        base_layer.meta.opacity * inherited_opacity,
                        false,
                    );
                }
                continue;
            }

            // Clipping-mask group (`base_node` + visible `clipped_nodes`)
            if !to_group {
                self.group_written = false;
                let base_blend = if base_layer.meta.layer_type.is_folder_like()
                    && base_layer.meta.blend_mode == BlendMode::PassThrough
                {
                    BlendMode::Normal
                } else {
                    base_layer.meta.blend_mode
                };
                if base_layer.meta.layer_type.is_folder_like() {
                    if let Some(fmask) = self.resolve_mask(base_layer) {
                        self.collect_siblings(&group.base_node.children, true, 1.0);
                        let mut hit_active = false;
                        for cn in &group.clipped_nodes {
                            if self.emit_clipped_subtree(cn, inherited_opacity) {
                                hit_active = true;
                                break;
                            }
                        }
                        self.emit_flush_group(
                            base_blend,
                            base_layer.meta.opacity * inherited_opacity,
                            fmask,
                        );
                        if hit_active {
                            return true;
                        }
                    } else if clipped_has_active {
                        return true;
                    }
                } else {
                    self.emit_raster(
                        base_layer,
                        true,
                        BlendMode::Normal,
                        base_layer.meta.opacity * inherited_opacity,
                        false,
                    );
                    let mut hit_active = false;
                    for cn in &group.clipped_nodes {
                        if self.emit_clipped_subtree(cn, inherited_opacity) {
                            hit_active = true;
                            break;
                        }
                    }
                    self.emit_flush_group(base_blend, 1.0, (-1, 1.0));
                    if hit_active {
                        return true;
                    }
                }
            } else {
                // Inside an isolated folder group: emit base then clipped siblings onto `Group`
                if base_layer.meta.layer_type.is_folder_like() {
                    self.collect_siblings(
                        &group.base_node.children,
                        true,
                        inherited_opacity * base_layer.meta.opacity,
                    );
                } else {
                    self.emit_raster(
                        base_layer,
                        true,
                        base_layer.meta.blend_mode,
                        base_layer.meta.opacity * inherited_opacity,
                        false,
                    );
                }
                for cn in &group.clipped_nodes {
                    if self.emit_clipped_subtree(cn, inherited_opacity) {
                        return true;
                    }
                }
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headless_device_queue() -> Option<(wgpu::Device, wgpu::Queue)> {
        let instance = wgpu::Instance::default();
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::LowPower,
            force_fallback_adapter: false,
            compatible_surface: None,
            ..Default::default()
        }))
        .ok()?;
        pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default())).ok()
    }

    #[test]
    fn test_phase1_impasto_lazy_ground_cmix_and_pen_up_shrink() {
        let _guard = crate::lock_dx12_test();
        let Some((device, _queue)) = headless_device_queue() else {
            return;
        };

        let mut pools = NaturalPaintTilePools::new(&device, 8);
        assert_eq!(pools.capacity(), 8);
        assert!(!pools.is_ground_allocated());
        assert!(pools.cmix_base.is_none());
        assert!(pools.cmix_display.is_none());
        assert!(pools.cmix_cov.is_none());
        let base_vram = pools.allocated_vram_bytes();

        // Configure cmix_base + cmix_display + cmix_cov (active stroke)
        let gen0 = pools.atlas_gen;
        pools.configure_cmix_post_pools(&device, true, true);
        assert!(pools.cmix_base.is_some());
        assert!(pools.cmix_display.is_some());
        assert!(pools.cmix_cov.is_some());
        assert!(pools.atlas_gen > gen0);
        assert!(pools.allocated_vram_bytes() > base_vram);

        // Pen-up (force_baseline = false) MUST ALWAYS free cmix_base, cmix_display, cmix_cov even at cap <= 16!
        let gen1 = pools.atlas_gen;
        assert!(pools.shrink_if_oversized(&device, false));
        assert!(pools.cmix_base.is_none());
        assert!(pools.cmix_display.is_none());
        assert!(pools.cmix_cov.is_none());
        assert!(!pools.use_cmix_display);
        assert!(!pools.use_cmix_cov);
        assert!(pools.atlas_gen > gen1);
        assert_eq!(pools.allocated_vram_bytes(), base_vram);

        // Repeated pen-up shrink at baseline must be a no-op (zero thrashing).
        assert!(!pools.shrink_if_oversized(&device, false));

        // Next stroke cleanly reallocates cmix pools with bumped atlas_gen.
        let gen2 = pools.atlas_gen;
        pools.configure_cmix_post_pools(&device, true, true);
        assert!(pools.cmix_base.is_some());
        assert!(pools.cmix_display.is_some());
        assert!(pools.cmix_cov.is_some());
        assert!(pools.atlas_gen > gen2);

        // Oversized pool (> IDLE_SHRINK_THRESHOLD = 16) shrinks to 16 on pen-up and 8 on idle trim.
        let mut big = NaturalPaintTilePools::new(&device, 64);
        assert_eq!(big.capacity(), 64);
        assert!(!big.is_ground_allocated());
        assert!(big.shrink_if_oversized(&device, false));
        assert_eq!(big.capacity(), 16);
        assert!(!big.shrink_if_oversized(&device, false));
        assert!(big.shrink_if_oversized(&device, true));
        assert_eq!(big.capacity(), 8);
        assert!(!big.shrink_if_oversized(&device, true));
    }
}
