//! Sparse GPU Stroke Tile Pool & Instanced DX12 Brush Renderer (`sparse_stroke.rs`).
//!
//! Never allocates a full-canvas (e.g. 8K) FBO: allocates only `256×256` `Rgba16Float`
//! tile slices touched by the active stroke, batches dab instances into a single GPU upload,
//! runs Dual Brush / Per-Stroke Paper Grain / 2-Pass Seamless Watercolor Wet Edge strictly
//! over dirty tiles, and commits finished tiles directly into `GpuTilePool` in <1 ms!

use super::config::{
    CspBlendTipsMode, CspBrushCombineMode, DualBrushCompositeMode, NativeBrushConfig,
};
#[cfg(target_arch = "wasm32")]
use web_time::Instant;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;
use super::dynamics::GpuBrushDab;
use super::shaders::{
    build_brush_dab_wgsl, build_stroke_dab_compute_wgsl, build_stroke_post_tile_wgsl,
    build_tile_commit_compute_wgsl, build_wet_edge_tile_wgsl,
};
use super::stroke_pages;
use super::tip_cache::{BrushTextureKind, TipTextureCache};
use crate::gpu_texture::EngineTextures;
use crate::document::{Document, ImpastoLayerLight, LayerNode};
use crate::memory::{GpuTileKey, GpuTilePool, ScratchBackend};
use crate::natural_paint::{
    collect_ribbon_touched_tiles, CommittedNaturalPaintBatch, GpuBristleCapsule,
    GpuNaturalPaintEngine, GpuRibbonPipeline, NaturalPaintCommitBegin, RibbonVertex,
};
use crate::tiles::{RectI32, SparseLayerGrid, TileCoord, TILE_SIZE};
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock};

/// Global count of GPU compute dispatches issued by the stamp brush engine (WASM debug counter).
pub static DAB_COMPUTE_DISPATCHES: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

const UNIFORM_STRIDE: u64 = 256;

/// Atlas id (first element of [`GpuBrushEngine::active_stroke_atlas_with_id`]) of the Natural
/// Paint / Color Mixing colour pool. That pool is ONE `Texture2DArray` that can grow past 256
/// layers, so its slots are plain array layers, not paged `page << 8 | layer` slots.
pub const NATURAL_PAINT_STROKE_ATLAS_ID: u8 = 3;

/// `true` when the stroke atlas `atlas_id` is a single unpaged array (see
/// [`NATURAL_PAINT_STROKE_ATLAS_ID`]).
#[inline]
pub fn is_single_page_stroke_atlas(atlas_id: u8) -> bool {
    atlas_id == NATURAL_PAINT_STROKE_ATLAS_ID
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct DabPassUniforms {
    pub tile_origin_doc: [f32; 2],
    pub doc_size: [f32; 2],
    pub viewport_size_phys: [f32; 2],
    pub pan_css: [f32; 2],
    pub zoom: f32,
    pub rotation_rad: f32,
    pub flip: [f32; 2],
    pub dpr: f32,
    pub paper_scale: f32,
    pub paper_rot_rad: f32,
    pub paper_brightness: f32,
    pub paper_contrast: f32,
    pub _pad0: f32,
    pub paper_size: [f32; 2],
    pub paper_offset_norm: [f32; 2],
    pub stroke_rand_offset: [f32; 2],
    pub flags0: [u32; 4],
    pub flags1: [u32; 4],
    pub flags2: [u32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct DabComputeUniforms {
    tile_origin_doc: [f32; 2],
    doc_size: [f32; 2],
    paper_size: [f32; 2],
    paper_offset_norm: [f32; 2],
    stroke_rand_offset: [f32; 2],
    paper_scale: f32,
    paper_rot_rad: f32,
    paper_brightness: f32,
    paper_contrast: f32,
    _pad0: f32,
    _pad1: f32,
    flags0: [u32; 4],
    flags1: [u32; 4],
    flags2: [u32; 4],
    range: [i32; 4],
}

/// `(tile, pool_slot, is_new, dab_start, dab_count)` produced by tile binning.
type TileJob = (TileCoord, u32, bool, u32, u32);

/// One stream (primary or Dual Brush secondary) routed through the compute rasterizer.
struct ComputeStreamReq<'a> {
    is_primary: bool,
    brush: &'a NativeBrushConfig,
    jobs: &'a [TileJob],
    blend_code: u32,
    allow_per_dab_paper: bool,
}

#[inline]
fn tile_sort_key(tx: i32, ty: i32) -> u64 {
    ((ty as u32 as u64) << 32) | (tx as u32 as u64)
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct StrokePostUniforms {
    tile_origin_doc: [f32; 2],
    stroke_origin_doc: [f32; 2],
    paper_size: [f32; 2],
    paper_offset_norm: [f32; 2],
    stroke_rand_offset: [f32; 2],
    paper_scale: f32,
    paper_rot_rad: f32,
    paper_brightness: f32,
    paper_contrast: f32,
    grain_strength: f32,
    avg_pressure: f32,
    stroke_angle_rad: f32,
    _pad0: f32,
    _pad1: f32,
    _pad2: f32,
    dual_paper0: [f32; 4],
    dual_paper1: [f32; 4],
    dual_paper_flags: [u32; 4],
    slots: [i32; 4],
    paper_flags: [u32; 4],
    extra_flags: [u32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct WetEdgeUniforms {
    n0: [i32; 4],
    n1: [i32; 4],
    n2: [i32; 4],
    params: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct TileCommitUniforms {
    slots: [i32; 4],
    flags: [u32; 4],
    extra: [u32; 4],
    params: [f32; 4],
}

const BATCH_TILES_16: usize = 16;
const BATCH_TILES_WET: usize = 4;
const MAX_HW_RENDER_PASSES_PER_ENCODER: usize = 48;
const DAB_COMPUTE_BATCH_BYTES: u64 =
    (BATCH_TILES_16 * std::mem::size_of::<DabComputeUniforms>()) as u64;
const POST_BATCH_BYTES: u64 =
    (BATCH_TILES_16 * std::mem::size_of::<StrokePostUniforms>()) as u64;
const WET_BATCH_BYTES: u64 =
    (BATCH_TILES_WET * std::mem::size_of::<WetEdgeUniforms>()) as u64;
const COMMIT_BATCH_BYTES: u64 =
    (BATCH_TILES_16 * std::mem::size_of::<TileCommitUniforms>()) as u64;

const _: () = assert!(DAB_COMPUTE_BATCH_BYTES % 256 == 0);
const _: () = assert!(POST_BATCH_BYTES % 256 == 0);
const _: () = assert!(WET_BATCH_BYTES % 256 == 0);
const _: () = assert!(COMMIT_BATCH_BYTES % 256 == 0);

/// How long stroke pool pages (and the commit/dab staging buffers) survive without a stroke
/// before [`GpuBrushEngine::shrink_pools_if_oversized`] hands them back.
pub const STROKE_POOL_IDLE_TTL: std::time::Duration = std::time::Duration::from_secs(5);

/// One `Rgba16Float` `Texture2DArray` page of a [`SparseStrokePool`].
struct StrokePage {
    texture: wgpu::Texture,
    array_view: wgpu::TextureView,
    slice_views: Vec<wgpu::TextureView>,
    capacity: u32,
}

/// Sparse paged `256×256` `Rgba16Float` pool for active stroke tiles.
///
/// Pages (32, 64, 128, then 256 layers each, see [`stroke_pages`]) are allocated lazily as the
/// stroke grows; existing slots never move, so growth needs no VRAM copy and no CPU wait. Pages
/// are kept across pen lifts and handed back only after the pool has sat idle (see
/// [`GpuBrushEngine::release_idle_stroke_pages`]) or on a forced trim.
struct SparseStrokePool {
    label: &'static str,
    pages: Vec<StrokePage>,
    max_layers: u32,
    /// Bumped whenever a page is added or released so cached bind groups are rebuilt.
    gen: u64,
    coord_to_slot: HashMap<TileCoord, u32>,
    /// Number of slots handed out in the current stroke (linear index of the next free slot).
    next_slot: u32,
    /// Last time the pool was reset or grew; drives the idle TTL release.
    last_used: Instant,
}

impl SparseStrokePool {
    fn new(device: &wgpu::Device, label: &'static str) -> Self {
        let max_layers = device.limits().max_texture_array_layers.max(1);
        // TASK-212 Part 2 (Step 3): pre-allocate the initial working set (page 0: 32 slots /
        // 16 MiB) at engine init so a small stroke does not trigger a mid-stroke `alloc_page`
        // spike (bulk `create_texture` + per-layer `create_view`). Bigger strokes still grow
        // incrementally via `grow_if_needed` — existing slots never move, so there is no copy
        // or wait; only the next page is allocated.
        let mut pages = Vec::with_capacity(stroke_pages::STROKE_POOL_PAGES);
        pages.push(Self::alloc_page(device, label, stroke_pages::page_capacity(0, max_layers)));
        Self {
            label,
            pages,
            max_layers,
            gen: 1,
            coord_to_slot: HashMap::new(),
            next_slot: 0,
            last_used: Instant::now(),
        }
    }

    fn alloc_page(device: &wgpu::Device, label: &'static str, capacity: u32) -> StrokePage {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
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
                | wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let array_view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some(label),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(capacity),
            ..Default::default()
        });
        let slice_views = (0..capacity)
            .map(|i| {
                texture.create_view(&wgpu::TextureViewDescriptor {
                    label: None,
                    dimension: Some(wgpu::TextureViewDimension::D2),
                    base_array_layer: i,
                    array_layer_count: Some(1),
                    ..Default::default()
                })
            })
            .collect();
        StrokePage {
            texture,
            array_view,
            slice_views,
            capacity,
        }
    }

    /// Slots addressable by the pages allocated so far.
    #[inline]
    fn capacity(&self) -> u32 {
        self.pages.iter().map(|p| p.capacity).sum()
    }

    /// Encoded slot of the `index`-th slot handed out in a stroke.
    fn slot_for_index(&self, mut index: u32) -> Option<u32> {
        for (p, page) in self.pages.iter().enumerate() {
            if index < page.capacity {
                return Some(stroke_pages::encode_slot(p, index));
            }
            index -= page.capacity;
        }
        None
    }

    #[inline]
    fn page(&self, slot: u32) -> &StrokePage {
        &self.pages[stroke_pages::slot_page(slot)]
    }

    /// Single-layer render/copy view of an encoded slot.
    #[inline]
    fn slice_view(&self, slot: u32) -> &wgpu::TextureView {
        &self.page(slot).slice_views[stroke_pages::slot_layer(slot) as usize]
    }

    /// Copy location (page texture + layer) of an encoded slot.
    #[inline]
    fn copy_slot(&self, slot: u32) -> wgpu::TexelCopyTextureInfo<'_> {
        wgpu::TexelCopyTextureInfo {
            texture: &self.page(slot).texture,
            mip_level: 0,
            origin: wgpu::Origin3d {
                x: 0,
                y: 0,
                z: stroke_pages::slot_layer(slot),
            },
            aspect: wgpu::TextureAspect::All,
        }
    }

    /// Array views of every page, `dummy` standing in for pages not allocated yet.
    fn page_views<'a>(
        &'a self,
        dummy: &'a wgpu::TextureView,
    ) -> [&'a wgpu::TextureView; stroke_pages::STROKE_POOL_PAGES] {
        let mut views = [dummy; stroke_pages::STROKE_POOL_PAGES];
        for (v, page) in views.iter_mut().zip(&self.pages) {
            *v = &page.array_view;
        }
        views
    }

    fn reset(&mut self) {
        self.coord_to_slot.clear();
        self.next_slot = 0;
        self.last_used = Instant::now();
    }

    /// Adds pages until `needed_total` slots fit (or every page is allocated). Existing slots stay
    /// where they are, so there is nothing to copy and nothing to wait for.
    fn grow_if_needed(&mut self, device: &wgpu::Device, needed_total: u32) {
        let mut cap = self.capacity();
        while needed_total > cap && self.pages.len() < stroke_pages::STROKE_POOL_PAGES {
            let page_cap = stroke_pages::page_capacity(self.pages.len(), self.max_layers);
            self.pages.push(Self::alloc_page(device, self.label, page_cap));
            cap += page_cap;
            self.gen = self.gen.saturating_add(1);
        }
        self.last_used = Instant::now();
    }

    /// Returns `(slot, is_newly_allocated)`.
    fn get_or_alloc(&mut self, device: &wgpu::Device, coord: TileCoord) -> Option<(u32, bool)> {
        if let Some(&slot) = self.coord_to_slot.get(&coord) {
            return Some((slot, false));
        }
        self.grow_if_needed(device, self.next_slot + 1);
        let slot = self.slot_for_index(self.next_slot)?;
        self.next_slot += 1;
        self.coord_to_slot.insert(coord, slot);
        Some((slot, true))
    }

    #[inline]
    fn get_slot(&self, coord: &TileCoord) -> Option<u32> {
        self.coord_to_slot.get(coord).copied()
    }

    /// Adds the pages `new_coords` more tiles need in one go, before any bind group is built.
    fn reserve_new_tiles(&mut self, device: &wgpu::Device, new_coords: u32) {
        if new_coords > 0 {
            self.grow_if_needed(device, self.next_slot.saturating_add(new_coords));
        }
    }

    /// Drops every page past the first `keep_pages` while no stroke is using the pool.
    fn release_pages(&mut self, keep_pages: usize) -> bool {
        if self.next_slot != 0 || self.pages.len() <= keep_pages {
            return false;
        }
        for page in self.pages.drain(keep_pages..) {
            page.texture.destroy();
        }
        self.coord_to_slot = HashMap::new();
        self.gen = self.gen.saturating_add(1);
        true
    }

    #[inline]
    fn idle_for(&self) -> std::time::Duration {
        self.last_used.elapsed()
    }

    #[inline]
    fn allocated_vram_bytes(&self) -> u64 {
        self.capacity() as u64 * stroke_pages::STROKE_SLOT_BYTES
    }
}

/// Result returned by [`GpuBrushEngine::commit_to_layer_pool`].
pub struct CommittedTileBatch {
    /// Updated RGBA8 tile buffers `(coord, rgba8_bytes, new_version)` ready to store into `SparseLayerGrid`.
    pub tiles: Vec<(TileCoord, Vec<u8>, u64)>,
    /// Union document-space dirty rectangle of committed tiles.
    pub dirty_rect: RectI32,
}

/// Max size-bucket index of the WASM staging pools (`NUM_BUCKETS - 1`; bucket `i`
/// holds `2^i`-byte buffers). Shared by [`WasmStagingPool`] and the NaturalPaint
/// async commit pool (`natural_paint::impasto::NpStagingPool`).
pub(crate) const STAGING_BUCKET_MAX: usize = 31;

/// WASM (TASK-214 perf): size-bucket index for a staging buffer request.
/// Bucket `i` holds buffers of size `2^i`; a request of `size` bytes maps to the
/// smallest bucket whose capacity covers it. Pure function — unit-testable on
/// any target (no GPU/wasm dependency). Shared with the NaturalPaint async
/// commit pool (`natural_paint::impasto`).
///
/// The bucket count is derived from `u64::BITS`, NOT `usize::BITS`: on wasm32
/// `usize` is 32 bits, and subtracting a u64 `leading_zeros` count (up to 64)
/// from it underflows for every realistic chunk size — the wrapped index then
/// panicked `WasmStagingPool::acquire` on every pen-up commit (real-device
/// freeze: "index out of bounds: the len is 32 but the index is 4294967285").
pub(crate) fn staging_bucket_for_size(size: u64) -> usize {
    if size <= 1 {
        return 0;
    }
    // Highest set bit of (size - 1) + 1 == ceil(log2(size)).
    let bucket = u64::BITS - (size - 1).leading_zeros();
    // Clamp into the pool range. Real chunks are bounded far below 2^31
    // (max 16 tiles * 256 KB = 2^22), so this is a panic guard only.
    bucket.min(STAGING_BUCKET_MAX as u32) as usize
}

/// WASM (TASK-214 perf): bounded free-list pool of reusable `MAP_READ` staging
/// buffers. Replaces the per-chunk `device.create_buffer` + `destroy` cycle with
/// acquire/release by size bucket: consecutive commits of similar tile counts
/// recycle buffers instead of allocating/freeing GPU memory every stroke.
///
/// Invariants:
/// - A buffer is only handed out when it sits in the free list (never double-
///   mapped); it is returned immediately after `unmap()` in the drain path.
/// - Each bucket is capped at [`WasmStagingPool::MAX_PER_BUCKET`]; overflow
///   buffers are destroyed (bounded memory, no unbounded growth).
/// - `created` / `reused` are instrumentation counters proving reuse.
#[cfg(target_arch = "wasm32")]
struct WasmStagingPool {
    /// Free buffers indexed by size bucket (bucket `i` holds `2^i`-byte buffers).
    free: Vec<Vec<wgpu::Buffer>>,
    /// Total buffers ever created (instrumentation).
    created: u64,
    /// Total buffers handed out from the free list (instrumentation).
    reused: u64,
}

#[cfg(target_arch = "wasm32")]
impl WasmStagingPool {
    /// Max pooled buffers per size bucket (bounded pool).
    const MAX_PER_BUCKET: usize = 4;
    /// Number of size buckets (0..=31; 2^31 = 2 GiB, far beyond any chunk).
    const NUM_BUCKETS: usize = STAGING_BUCKET_MAX + 1;

    fn new() -> Self {
        Self {
            free: vec![Vec::new(); Self::NUM_BUCKETS],
            created: 0,
            reused: 0,
        }
    }

    /// Acquire a staging buffer of at least `size` bytes. Recycles from the
    /// free list when available; otherwise creates a new `2^bucket`-byte buffer.
    fn acquire(&mut self, device: &wgpu::Device, size: u64) -> (wgpu::Buffer, usize) {
        let bucket = staging_bucket_for_size(size);
        if let Some(buf) = self.free[bucket].pop() {
            self.reused += 1;
            return (buf, bucket);
        }
        self.created += 1;
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-tile-commit-rgba8-wasm-readback"),
            size: 1u64 << bucket,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        (buf, bucket)
    }

    /// Return a staging buffer to the pool after `unmap()`. Destroys it when
    /// the bucket is full (bounded pool).
    fn release(&mut self, buf: wgpu::Buffer, bucket: usize) {
        if self.free[bucket].len() < Self::MAX_PER_BUCKET {
            self.free[bucket].push(buf);
        } else {
            buf.destroy();
        }
    }
}

/// WASM (TASK-207): one submitted commit chunk awaiting its non-blocking `map_async`
/// readback.
///
/// `ready` is set by the `map_async` callback when the JS event loop resolves the promise
/// (which can only happen between Rust executions on the main thread);
/// `EngineCore::poll_pending_wasm_commits` polls these every frame and drains them once
/// ready. Never blocks: no OS thread, no `std::thread::sleep`. Each chunk owns a
/// pooled staging buffer (TASK-214 perf), so consecutive commits (rapid back-to-back
/// strokes) never contend.
#[cfg(target_arch = "wasm32")]
struct PendingWasmChunk {
    commit_id: u64,
    doc_key: u32,
    layer_key: u32,
    staging: wgpu::Buffer,
    /// Size bucket the staging buffer belongs to (for pool release).
    staging_bucket: usize,
    total_readback_bytes: u64,
    ready: Arc<AtomicBool>,
    result: Arc<Mutex<Option<Result<(), wgpu::BufferAsyncError>>>>,
    resolved_jobs: Vec<(TileCoord, i32, u32, u32, u64)>,
    chunk_pins: Vec<u32>,
    compact_solid_tiles: bool,
    tile_bytes: usize,
}

/// WASM (TASK-207): FIFO bookkeeping for the chunks of one pen-up commit; a commit is
/// emitted by [`GpuBrushEngine::drain_ready_wasm_chunks`] only once ALL its chunks have
/// drained, so the engine always receives whole strokes.
#[cfg(target_arch = "wasm32")]
struct WasmCommitGroup {
    commit_id: u64,
    remaining: usize,
    tiles: Vec<(TileCoord, Vec<u8>, u64)>,
    err: Option<String>,
}

struct DabRenderPipelines {
    tile_normal: wgpu::RenderPipeline,
    viewport_normal: wgpu::RenderPipeline,
    viewport_compare: wgpu::RenderPipeline,
    viewport_dst_over: wgpu::RenderPipeline,
}

struct WetEdgePipelines {
    horiz: wgpu::ComputePipeline,
    vert: wgpu::ComputePipeline,
}

#[cfg(test)]
pub(crate) struct SharedBrushPipelines {
    dab_bgl: wgpu::BindGroupLayout,
    dab_pipelines: Arc<OnceLock<DabRenderPipelines>>,
    dab_compute_bgl: wgpu::BindGroupLayout,
    dab_compute_pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    post_bgl: wgpu::BindGroupLayout,
    post_pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    wet_bgl: wgpu::BindGroupLayout,
    wet_pipelines: Arc<OnceLock<WetEdgePipelines>>,
    commit_bgl: wgpu::BindGroupLayout,
    commit_pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    ribbon: (
        wgpu::BindGroupLayout,
        Arc<OnceLock<crate::natural_paint::ribbon::RibbonCompiledPipelines>>,
    ),
    natural_paint: crate::natural_paint::natural_paint::SharedNaturalPaintPipelines,
}

/// Complete DX12 GPU Instanced Brush Engine managing sparse stroke tiles,
/// tips & paper texture cache, dual brush, wet edge, prediction, and sub-ms tile commit.
pub struct GpuBrushEngine {
    pub tip_cache: TipTextureCache,
    tip_sampler: wgpu::Sampler,
    paper_sampler: wgpu::Sampler,

    // Instanced dab rendering pipelines (tile-space & viewport-prediction-space, lazily compiled)
    dab_bgl: wgpu::BindGroupLayout,
    dab_pipelines: Arc<OnceLock<DabRenderPipelines>>,
    /// Format of the compositor `LiveStroke` surface the predicted-dab viewport pipelines target.
    viewport_format: wgpu::TextureFormat,
    dab_compute_bgl: wgpu::BindGroupLayout,
    dab_compute_pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    dab_compute_uniform_buf: wgpu::Buffer,
    dab_compute_uniform_cap: usize,
    dab_instance_buf: wgpu::Buffer,
    dab_instance_cap: usize,
    dab_uniform_buf: wgpu::Buffer,
    dab_uniform_cap: usize,
    dab_uniform_buf_gen: u64,
    cached_dab_bgs: [Option<((u64, u64, u64), wgpu::BindGroup)>; 2],
    dab_bg_next_evict: usize,

    /// Bumped whenever a buffer/texture bound by the compute rasterizer is reallocated.
    dab_compute_res_gen: u64,
    /// Cached compute bind groups `[primary, secondary]` keyed by
    /// `(res_gen, pool_gen, tip_id, paper_id)`.
    cached_dab_compute_bgs: [Option<((u64, u64, u64, u64), wgpu::BindGroup)>; 2],
    // Reusable CPU scratch (zero per-frame heap churn on the hot path)
    bin_pairs_scratch: Vec<(u64, u32)>,
    uniform_bytes_scratch: Vec<u8>,

    // Dummy 256×256 input view bound during Pass 1 of wet-edge blur
    _wet_dummy_tex: wgpu::Texture,
    wet_dummy_view: wgpu::TextureView,

    // Dual brush combine + per-stroke paper grain compute pipeline (lazily compiled)
    post_bgl: wgpu::BindGroupLayout,
    post_pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    post_uniform_buf: wgpu::Buffer,
    post_uniform_cap: usize,
    post_uniform_gen: u64,
    post_scratch_tex: wgpu::Texture,
    post_scratch_view: wgpu::TextureView,
    post_scratch_is_1024: bool,
    post_scratch_gen: u64,
    cached_post_bg: Option<((u64, u64, u64, u64, u64, u64), wgpu::BindGroup)>,

    // 2-pass seamless watercolor wet-edge compute pipelines (lazily compiled)
    wet_bgl: wgpu::BindGroupLayout,
    wet_pipelines: Arc<OnceLock<WetEdgePipelines>>,
    wet_uniform_buf: wgpu::Buffer,
    wet_uniform_cap: usize,
    wet_uniform_gen: u64,
    wet_padded_tex: wgpu::Texture,
    wet_padded_view: wgpu::TextureView,
    wet_padded_allocated: bool,
    wet_padded_gen: u64,
    cached_wet_h_bg: Option<((u64, bool, u64, u64), wgpu::BindGroup)>,
    cached_wet_v_bg: Option<((u64, bool, u64, u64, u64), wgpu::BindGroup)>,

    // Sub-millisecond GPU-to-GPU tile commit compute pipeline (lazily compiled)
    commit_bgl: wgpu::BindGroupLayout,
    commit_pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    commit_uniform_buf: wgpu::Buffer,
    commit_uniform_cap: usize,
    _commit_dummy_sel_tex: wgpu::Texture,
    commit_dummy_sel_view: wgpu::TextureView,
    commit_rgba8_storage_buf: wgpu::Buffer,
    commit_rgba8_readback_bufs: [wgpu::Buffer; 2],
    commit_rb_idx: usize,
    commit_buf_tile_cap: usize,

    // Sparse GPU stroke tile pools (never full-canvas FBOs!)
    primary_pool: SparseStrokePool,
    secondary_pool: SparseStrokePool,
    mid_pool: SparseStrokePool,
    resolved_pool: SparseStrokePool,
    /// 1-layer array bound in place of stroke pool pages that are not allocated.
    _pool_dummy_page_tex: wgpu::Texture,
    pool_dummy_page_view: wgpu::TextureView,

    // Phase 5: Continuous UV-mapped Ribbon Mesh Pipeline + Full Physical Media Compute Engine
    pub ribbon_pipeline: GpuRibbonPipeline,
    pub natural_paint: GpuNaturalPaintEngine,

    // Active stroke state
    active: bool,
    doc_width: u32,
    doc_height: u32,
    mono_1bit: bool,
    active_brush: NativeBrushConfig,
    stroke_rand_offset: [f32; 2],
    frozen_stroke_origin_doc: [f32; 2],
    has_frozen_stroke_origin: bool,
    frozen_stroke_angle_rad: f32,
    has_frozen_stroke_angle: bool,
    last_stroke_angle_rad: f32,
    avg_pressure: f32,
    dirty_post_tiles: HashSet<TileCoord>,
    use_resolved_output: bool,
    /// True while a Select Pen / Select Eraser stroke is active (disables clipping the live stroke preview to the old selection mask).
    is_selection_brush_stroke: bool,
    /// WASM (TASK-207): submitted commit chunks awaiting their non-blocking `map_async`
    /// readback (FIFO). Drained by [`GpuBrushEngine::drain_ready_wasm_chunks`] per frame.
    #[cfg(target_arch = "wasm32")]
    pending_wasm_chunks: VecDeque<PendingWasmChunk>,
    /// WASM (TASK-207): per-commit FIFO bookkeeping; chunks of one commit drain together.
    #[cfg(target_arch = "wasm32")]
    wasm_commit_groups: VecDeque<WasmCommitGroup>,
    /// WASM (TASK-207): monotonic commit id, assigned once per
    /// `commit_to_layer_pool_with_selection` call.
    #[cfg(target_arch = "wasm32")]
    wasm_commit_id_counter: u64,
    /// WASM (TASK-207): id assigned by the most recent commit call (the engine pairs its
    /// deferred Step B/C state with this id when the readback drains).
    #[cfg(target_arch = "wasm32")]
    last_wasm_commit_id: u64,
    /// WASM (TASK-207): true when the most recent commit call actually submitted chunk(s).
    #[cfg(target_arch = "wasm32")]
    wasm_last_commit_submitted: bool,
    /// WASM (TASK-214 perf): bounded free-list pool of reusable `MAP_READ` staging
    /// buffers (replaces per-chunk create/destroy with acquire/release by size bucket).
    #[cfg(target_arch = "wasm32")]
    wasm_staging_pool: WasmStagingPool,
    is_selection_brush_erase: bool,
}

impl GpuBrushEngine {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
        let tip_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-brush-tip-sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        let paper_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-brush-paper-sampler"),
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });

        // Defer all brush shader/pipeline compilations until first stroke or post-startup
        // background prewarm so cold DX12 window presentation completes in <1s!
        let tip_cache = TipTextureCache::new(device, queue);
        let dab_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-brush-dab-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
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
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let dab_compute_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-brush-dab-compute-bgl"),
            entries: &stroke_pages::with_extra_page_layouts(vec![
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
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
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 5,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 6,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 7,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: wgpu::TextureFormat::Rgba16Float,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
            ], &[(2, 16)]),
        });
        let post_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-brush-post-bgl"),
            entries: &stroke_pages::with_extra_page_layouts(vec![
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: None,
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
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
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
                wgpu::BindGroupLayoutEntry {
                    binding: 6,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ], &[(1, 16), (2, 32)]),
        });
        let wet_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-brush-wet-bgl"),
            entries: &stroke_pages::with_extra_page_layouts(vec![
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: None,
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
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: wgpu::TextureFormat::Rgba16Float,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
            ], &[(1, 16)]),
        });
        let commit_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-tile-commit-bgl"),
            entries: &stroke_pages::with_extra_page_layouts(vec![
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: std::num::NonZeroU64::new(COMMIT_BATCH_BYTES),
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
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 5,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ], &[(2, 16)]),
        });
        let ribbon_pipeline = GpuRibbonPipeline::new(device);
        let natural_paint = GpuNaturalPaintEngine::new(device);
        let dab_pipelines = Arc::new(OnceLock::new());
        let dab_compute_pipeline = Arc::new(OnceLock::new());
        let post_pipeline = Arc::new(OnceLock::new());
        let wet_pipelines = Arc::new(OnceLock::new());
        #[cfg(target_arch = "wasm32")]
        {
            // wasm32 is single-threaded and skips the background prewarm thread
            // entirely (see gpu.rs), so every pipeline compiles lazily on the main
            // thread. The wet-edge WGSL is the largest shader set; compiling it
            // inside the first watercolor/wet gesture stalls the main thread for
            // seconds on slow mobile drivers (Adreno) — perceived as a freeze at
            // pointerdown. Pay the one-time cost at engine construction instead.
            let _ = wet_pipelines.get_or_init(|| Self::compile_wet_pipelines(device, &wet_bgl));
        }
        let commit_pipeline = Arc::new(OnceLock::new());

        let dab_compute_uniform_cap = 16usize;
        let dab_compute_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-brush-dab-compute-uniforms"),
            size: dab_compute_uniform_cap as u64 * DAB_COMPUTE_BATCH_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let dab_instance_cap = 4096usize;
        let dab_instance_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-brush-dab-instances"),
            size: (dab_instance_cap * std::mem::size_of::<GpuBrushDab>()) as u64,
            usage: wgpu::BufferUsages::VERTEX
                | wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let dab_uniform_cap = 256usize;
        let dab_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-brush-dab-uniforms"),
            size: dab_uniform_cap as u64 * UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        // 2. Tiny 1×1 dummy view bound to `padded_in` during wet-edge Pass 1
        let wet_dummy_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-brush-wet-dummy-1x1"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let wet_dummy_view = wet_dummy_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let post_uniform_cap = 16usize;
        let post_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-brush-post-uniforms"),
            size: post_uniform_cap as u64 * POST_BATCH_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        // Starts compact at 256×256 (0.5 MiB); lazily expands to 1024×1024 (4×4 = 16 tiles, 8 MiB)
        // on the first multi-tile compute batch and shrinks back to 256×256 on deep idle!
        let post_scratch_tex = Self::alloc_post_scratch(device, false);
        let post_scratch_view =
            post_scratch_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let wet_uniform_cap = 16usize;
        let wet_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-brush-wet-uniforms"),
            size: wet_uniform_cap as u64 * WET_BATCH_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        // Lazily expanded to 1024×320 (4 tiles, 2.5 MiB) only when Wet Edge is actually used.
        let wet_padded_tex = Self::alloc_wet_padded(device, false);
        let wet_padded_view = wet_padded_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let commit_uniform_cap = 16usize;
        let commit_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-tile-commit-uniforms"),
            size: commit_uniform_cap as u64 * COMMIT_BATCH_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let commit_dummy_sel_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-tile-commit-dummy-sel"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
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
                texture: &commit_dummy_sel_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[255u8],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(1),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let commit_dummy_sel_view = commit_dummy_sel_tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(1),
            ..Default::default()
        });

        let commit_buf_tile_cap = 16usize;
        let commit_buf_bytes = (commit_buf_tile_cap * TILE_SIZE * TILE_SIZE * 4) as u64;
        let commit_rgba8_storage_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-tile-commit-rgba8-storage"),
            size: commit_buf_bytes,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let commit_rgba8_readback_bufs = [
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-tile-commit-rgba8-readback-0"),
                size: commit_buf_bytes,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-tile-commit-rgba8-readback-1"),
                size: commit_buf_bytes,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
        ];

        // Lean sparse pools (only allocate tiles touched by active stroke; grow dynamically)
        let primary_pool = SparseStrokePool::new(device, "ink-stroke-primary-pool");
        let secondary_pool = SparseStrokePool::new(device, "ink-stroke-secondary-pool");
        let mid_pool = SparseStrokePool::new(device, "ink-stroke-mid-pool");
        let resolved_pool = SparseStrokePool::new(device, "ink-stroke-resolved-pool");
        let (pool_dummy_page_tex, pool_dummy_page_view) = stroke_pages::create_dummy_page(device);

        Self {
            tip_cache,
            tip_sampler,
            paper_sampler,
            dab_bgl,
            dab_pipelines,
            viewport_format: wgpu::TextureFormat::Rgba16Float,
            dab_compute_bgl,
            dab_compute_pipeline,
            dab_compute_uniform_buf,
            dab_compute_uniform_cap,
            dab_instance_buf,
            dab_instance_cap,
            dab_uniform_buf,
            dab_uniform_cap,
            dab_uniform_buf_gen: 1,
            cached_dab_bgs: [None, None],
            dab_bg_next_evict: 0,
            dab_compute_res_gen: 1,
            cached_dab_compute_bgs: [None, None],
            bin_pairs_scratch: Vec::new(),
            uniform_bytes_scratch: Vec::new(),
            _wet_dummy_tex: wet_dummy_tex,
            wet_dummy_view,
            post_bgl,
            post_pipeline,
            post_uniform_buf,
            post_uniform_cap,
            post_uniform_gen: 1,
            post_scratch_tex,
            post_scratch_view,
            post_scratch_is_1024: false,
            post_scratch_gen: 1,
            cached_post_bg: None,
            wet_bgl,
            wet_pipelines,
            wet_uniform_buf,
            wet_uniform_cap,
            wet_uniform_gen: 1,
            wet_padded_tex,
            wet_padded_view,
            wet_padded_allocated: false,
            wet_padded_gen: 1,
            cached_wet_h_bg: None,
            cached_wet_v_bg: None,
            commit_bgl,
            commit_pipeline,
            commit_uniform_buf,
            commit_uniform_cap,
            _commit_dummy_sel_tex: commit_dummy_sel_tex,
            commit_dummy_sel_view,
            commit_rgba8_storage_buf,
            commit_rgba8_readback_bufs,
            commit_rb_idx: 0,
            commit_buf_tile_cap,
            primary_pool,
            secondary_pool,
            mid_pool,
            resolved_pool,
            _pool_dummy_page_tex: pool_dummy_page_tex,
            pool_dummy_page_view,
            ribbon_pipeline,
            natural_paint,
            active: false,
            doc_width: 1,
            doc_height: 1,
            mono_1bit: false,
            active_brush: NativeBrushConfig::default(),
            stroke_rand_offset: [0.0, 0.0],
            frozen_stroke_origin_doc: [0.0, 0.0],
            has_frozen_stroke_origin: false,
            frozen_stroke_angle_rad: 0.0,
            has_frozen_stroke_angle: false,
            last_stroke_angle_rad: 0.0,
            avg_pressure: 0.5,
            dirty_post_tiles: HashSet::new(),
            use_resolved_output: false,
            is_selection_brush_stroke: false,
            #[cfg(target_arch = "wasm32")]
            pending_wasm_chunks: VecDeque::new(),
            #[cfg(target_arch = "wasm32")]
            wasm_commit_groups: VecDeque::new(),
            #[cfg(target_arch = "wasm32")]
            wasm_commit_id_counter: 1,
            #[cfg(target_arch = "wasm32")]
            last_wasm_commit_id: 0,
            #[cfg(target_arch = "wasm32")]
            wasm_last_commit_submitted: false,
            #[cfg(target_arch = "wasm32")]
            wasm_staging_pool: WasmStagingPool::new(),
            is_selection_brush_erase: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn export_shared_pipelines(&self) -> SharedBrushPipelines {
        SharedBrushPipelines {
            dab_bgl: self.dab_bgl.clone(),
            dab_pipelines: Arc::clone(&self.dab_pipelines),
            dab_compute_bgl: self.dab_compute_bgl.clone(),
            dab_compute_pipeline: Arc::clone(&self.dab_compute_pipeline),
            post_bgl: self.post_bgl.clone(),
            post_pipeline: Arc::clone(&self.post_pipeline),
            wet_bgl: self.wet_bgl.clone(),
            wet_pipelines: Arc::clone(&self.wet_pipelines),
            commit_bgl: self.commit_bgl.clone(),
            commit_pipeline: Arc::clone(&self.commit_pipeline),
            ribbon: self.ribbon_pipeline.prewarm_handles(),
            natural_paint: self.natural_paint.export_shared_pipelines(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_shared_pipelines(
        mut self,
        device: &wgpu::Device,
        shared: &SharedBrushPipelines,
    ) -> Self {
        self.dab_bgl = shared.dab_bgl.clone();
        self.dab_pipelines = Arc::clone(&shared.dab_pipelines);
        self.dab_compute_bgl = shared.dab_compute_bgl.clone();
        self.dab_compute_pipeline = Arc::clone(&shared.dab_compute_pipeline);
        self.post_bgl = shared.post_bgl.clone();
        self.post_pipeline = Arc::clone(&shared.post_pipeline);
        self.wet_bgl = shared.wet_bgl.clone();
        self.wet_pipelines = Arc::clone(&shared.wet_pipelines);
        self.commit_bgl = shared.commit_bgl.clone();
        self.commit_pipeline = Arc::clone(&shared.commit_pipeline);
        self.cached_dab_bgs = [None, None];
        self.cached_dab_compute_bgs = [None, None];
        self.ribbon_pipeline = self
            .ribbon_pipeline
            .with_shared_pipelines(shared.ribbon.0.clone(), Arc::clone(&shared.ribbon.1));
        self.natural_paint = self
            .natural_paint
            .with_shared_pipelines(device, &shared.natural_paint);
        self
    }

    /// Matches the predicted-dab viewport pipelines to the compositor's `LiveStroke` format
    /// (`Rgba8Unorm` when the viewport compositor runs 8-bit targets). Call before first use.
    pub fn set_viewport_format(&mut self, format: wgpu::TextureFormat) {
        if self.viewport_format != format {
            self.viewport_format = format;
            self.dab_pipelines = Arc::new(OnceLock::new());
        }
    }

    fn compile_dab_pipelines(
        device: &wgpu::Device,
        dab_bgl: &wgpu::BindGroupLayout,
        viewport_format: wgpu::TextureFormat,
    ) -> DabRenderPipelines {
        let _stall = crate::shader_stall::compiling("dab_pipelines");
        let dab_shader_src = build_brush_dab_wgsl();
        let dab_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-brush-dab-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(dab_shader_src)),
        });
        let dab_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-brush-dab-pl"),
            bind_group_layouts: &[Some(dab_bgl)],
            immediate_size: 0,
        });
        let compare_blend = wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Max,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Max,
            },
        };
        let dst_over_blend = wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::OneMinusDstAlpha,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::OneMinusDstAlpha,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
        };
        let make_dab_pipeline = |label: &str, vs: &str, blend: wgpu::BlendState| {
            // Tile pipelines write the 16F stroke pool; viewport ones write the compositor LiveStroke.
            let target_format = if vs == "vs_viewport" {
                viewport_format
            } else {
                wgpu::TextureFormat::Rgba16Float
            };
            let instance_attrs = [
                wgpu::VertexAttribute {
                    offset: 0,
                    shader_location: 0,
                    format: wgpu::VertexFormat::Float32x4,
                },
                wgpu::VertexAttribute {
                    offset: 16,
                    shader_location: 1,
                    format: wgpu::VertexFormat::Float32x4,
                },
                wgpu::VertexAttribute {
                    offset: 32,
                    shader_location: 2,
                    format: wgpu::VertexFormat::Float32x4,
                },
                wgpu::VertexAttribute {
                    offset: 48,
                    shader_location: 3,
                    format: wgpu::VertexFormat::Float32x4,
                },
                wgpu::VertexAttribute {
                    offset: 64,
                    shader_location: 4,
                    format: wgpu::VertexFormat::Float32x4,
                },
            ];
            let instance_layout = wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<GpuBrushDab>() as u64,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: &instance_attrs,
            };
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&dab_pl),
                vertex: wgpu::VertexState {
                    module: &dab_shader,
                    entry_point: Some(vs),
                    buffers: &[Some(instance_layout)],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &dab_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: target_format,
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
        DabRenderPipelines {
            tile_normal: make_dab_pipeline(
                "ink-brush-dab-tile-normal",
                "vs_tile",
                wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING,
            ),
            viewport_normal: make_dab_pipeline(
                "ink-brush-dab-viewport-normal",
                "vs_viewport",
                wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING,
            ),
            viewport_compare: make_dab_pipeline(
                "ink-brush-dab-viewport-compare",
                "vs_viewport",
                compare_blend,
            ),
            viewport_dst_over: make_dab_pipeline(
                "ink-brush-dab-viewport-dst-over",
                "vs_viewport",
                dst_over_blend,
            ),
        }
    }

    fn compile_dab_compute_pipeline(
        device: &wgpu::Device,
        dab_compute_bgl: &wgpu::BindGroupLayout,
    ) -> wgpu::ComputePipeline {
        let _stall = crate::shader_stall::compiling("dab_compute_pipeline");
        let dab_compute_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-brush-dab-compute-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(build_stroke_dab_compute_wgsl())),
        });
        let dab_compute_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-brush-dab-compute-pl"),
            bind_group_layouts: &[Some(dab_compute_bgl)],
            immediate_size: 0,
        });
        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-brush-dab-compute-pipeline"),
            layout: Some(&dab_compute_pl),
            module: &dab_compute_shader,
            entry_point: Some("cs_stamp"),
            compilation_options: Default::default(),
            cache: None,
        })
    }

    fn compile_post_pipeline(
        device: &wgpu::Device,
        post_bgl: &wgpu::BindGroupLayout,
    ) -> wgpu::ComputePipeline {
        let _stall = crate::shader_stall::compiling("post_pipeline");
        let post_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-brush-post-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(build_stroke_post_tile_wgsl())),
        });
        let post_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-brush-post-pl"),
            bind_group_layouts: &[Some(post_bgl)],
            immediate_size: 0,
        });
        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-brush-post-pipeline"),
            layout: Some(&post_pl),
            module: &post_shader,
            entry_point: Some("cs_main"),
            compilation_options: Default::default(),
            cache: None,
        })
    }

    fn compile_wet_pipelines(
        device: &wgpu::Device,
        wet_bgl: &wgpu::BindGroupLayout,
    ) -> WetEdgePipelines {
        let _stall = crate::shader_stall::compiling("wet_pipelines");
        let wet_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-brush-wet-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(build_wet_edge_tile_wgsl())),
        });
        let wet_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-brush-wet-pl"),
            bind_group_layouts: &[Some(wet_bgl)],
            immediate_size: 0,
        });
        let horiz = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-brush-wet-horiz"),
            layout: Some(&wet_pl),
            module: &wet_shader,
            entry_point: Some("cs_wet_horiz"),
            compilation_options: Default::default(),
            cache: None,
        });
        let vert = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-brush-wet-vert"),
            layout: Some(&wet_pl),
            module: &wet_shader,
            entry_point: Some("cs_wet_vert"),
            compilation_options: Default::default(),
            cache: None,
        });
        WetEdgePipelines { horiz, vert }
    }

    fn compile_commit_pipeline(
        device: &wgpu::Device,
        commit_bgl: &wgpu::BindGroupLayout,
    ) -> wgpu::ComputePipeline {
        let _stall = crate::shader_stall::compiling("commit_pipeline");
        let commit_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-tile-commit-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Owned(build_tile_commit_compute_wgsl())),
        });
        let commit_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-tile-commit-pl"),
            bind_group_layouts: &[Some(commit_bgl)],
            immediate_size: 0,
        });
        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-tile-commit-pipeline"),
            layout: Some(&commit_pl),
            module: &commit_shader,
            entry_point: Some("cs_commit"),
            compilation_options: Default::default(),
            cache: None,
        })
    }

    /// Builds a self-contained prewarm task covering Brush, Ribbon, Paper Texture, and Natural Paint
    /// pipelines so `GpuRenderer::spawn_background_prewarm` can run it sequentially on a dedicated
    /// low-priority 8 MB-stack thread without starving global Rayon file I/O threads or risking
    /// 2 MB-stack overflows / concurrent FXC+AMD driver PSO compilation crashes.
    ///
    /// Returns `(first_stroke, rest)`: `first_stroke` compiles only what EVERY plain brush stroke
    /// needs (dab stamping, pen-up commit, default paper) so the prewarm thread can run it right
    /// after the live-stroke compositor pipelines and before the slow, rarely needed ones (on WARP
    /// software rendering the full set takes ~40 s, and a stroke that arrives first would
    /// otherwise compile these on the render thread and freeze).
    pub(crate) fn build_prewarm_task(
        &self,
        device: wgpu::Device,
        should_continue: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> (
        Box<dyn FnOnce() + Send + 'static>,
        Box<dyn FnOnce() + Send + 'static>,
    ) {
        let dab_cell = Arc::clone(&self.dab_pipelines);
        let dab_bgl = self.dab_bgl.clone();
        let dab_viewport_format = self.viewport_format;
        let dab_compute_cell = Arc::clone(&self.dab_compute_pipeline);
        let dab_compute_bgl = self.dab_compute_bgl.clone();
        let post_cell = Arc::clone(&self.post_pipeline);
        let post_bgl = self.post_bgl.clone();
        let wet_cell = Arc::clone(&self.wet_pipelines);
        let wet_bgl = self.wet_bgl.clone();
        let commit_cell = Arc::clone(&self.commit_pipeline);
        let commit_bgl = self.commit_bgl.clone();
        let (ribbon_bgl, ribbon_cell) = self.ribbon_pipeline.prewarm_handles();
        let np_task = self
            .natural_paint
            .build_prewarm_task(device.clone(), Arc::clone(&should_continue));

        // Runs labeled steps in order; returns `false` (stop all further brush prewarm, as before
        // the split) on shutdown/device loss or when a step panics.
        fn run_prewarm_steps(
            steps: Vec<(&'static str, Box<dyn FnOnce()>)>,
            should_continue: &(dyn Fn() -> bool + Send + Sync),
        ) -> bool {
            for (label, step) in steps {
                if !should_continue() {
                    return false;
                }
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)).is_err() {
                    eprintln!("[ink-engine] Brush shader prewarm '{label}' panicked (skipping)");
                    return false;
                }
            }
            true
        }
        let first_stroke_ok = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let first_stroke: Box<dyn FnOnce() + Send + 'static> = Box::new({
            let device = device.clone();
            let should_continue = Arc::clone(&should_continue);
            let first_stroke_ok = Arc::clone(&first_stroke_ok);
            move || {
                // Interactive dab stamping + pen-up commit: needed by every stroke.
                // (No `queue.write_texture` here so background prewarm never contends on
                // `wgpu-core::PendingWrites` with the render thread!)
                let steps: Vec<(&'static str, Box<dyn FnOnce()>)> = vec![
                    (
                        "dab_pipelines",
                        Box::new({
                            let device = device.clone();
                            move || {
                                let _ = dab_cell
                                    .get_or_init(|| Self::compile_dab_pipelines(&device, &dab_bgl, dab_viewport_format));
                            }
                        }),
                    ),
                    (
                        "dab_compute",
                        Box::new({
                            let device = device.clone();
                            move || {
                                let _ = dab_compute_cell.get_or_init(|| {
                                    Self::compile_dab_compute_pipeline(&device, &dab_compute_bgl)
                                });
                            }
                        }),
                    ),
                    (
                        "commit_pipeline",
                        Box::new({
                            let device = device.clone();
                            move || {
                                let _ = commit_cell.get_or_init(|| {
                                    Self::compile_commit_pipeline(&device, &commit_bgl)
                                });
                            }
                        }),
                    ),
                ];
                if run_prewarm_steps(steps, should_continue.as_ref()) {
                    first_stroke_ok.store(true, std::sync::atomic::Ordering::Release);
                }
            }
        });

        let rest: Box<dyn FnOnce() + Send + 'static> = Box::new(move || {
            if !first_stroke_ok.load(std::sync::atomic::Ordering::Acquire) {
                return;
            }
            let steps: Vec<(&'static str, Box<dyn FnOnce()>)> = vec![
                (
                    "post_pipeline",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = post_cell
                                .get_or_init(|| Self::compile_post_pipeline(&device, &post_bgl));
                        }
                    }),
                ),
                (
                    "wet_pipelines",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = wet_cell
                                .get_or_init(|| Self::compile_wet_pipelines(&device, &wet_bgl));
                        }
                    }),
                ),
                (
                    "ribbon_pipelines",
                    Box::new({
                        let device = device.clone();
                        move || {
                            let _ = ribbon_cell.get_or_init(|| {
                                GpuRibbonPipeline::compile_pipelines(&device, &ribbon_bgl)
                            });
                        }
                    }),
                ),
            ];
            if !run_prewarm_steps(steps, should_continue.as_ref()) {
                return;
            }
            if should_continue() {
                if let Some(np) = np_task {
                    np();
                }
            }
        });

        (first_stroke, rest)
    }

    #[inline]
    pub fn set_selection_brush_stroke(&mut self, active: bool) {
        self.is_selection_brush_stroke = active;
        if !active {
            self.is_selection_brush_erase = false;
        }
    }

    #[inline]
    pub fn set_selection_brush_stroke_mode(&mut self, active: bool, erase: bool) {
        self.is_selection_brush_stroke = active;
        self.is_selection_brush_erase = active && erase;
    }

    #[inline]
    pub fn is_selection_brush_stroke(&self) -> bool {
        self.is_selection_brush_stroke
    }

    #[inline]
    pub fn is_selection_brush_erase(&self) -> bool {
        self.is_selection_brush_stroke && self.is_selection_brush_erase
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upload_texture_rgba8(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        hash: String,
        kind: BrushTextureKind,
        width: u32,
        height: u32,
        rgba8: Vec<u8>,
    ) -> Result<(), String> {
        self.tip_cache
            .upload_rgba8(device, queue, hash, kind, width, height, rgba8)
    }

    pub fn upload_texture_png(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        hash: String,
        kind: BrushTextureKind,
        png_bytes: &[u8],
    ) -> Result<(u32, u32), String> {
        self.tip_cache
            .upload_png(device, queue, hash, kind, png_bytes)
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.active || self.natural_paint.is_active()
    }

    /// True when the active stroke is executing in Phase 5 direct-layer-replacement mode
    /// (Natural Paint / Color Mixing compute shaders whose tiles already hold Base + Mixed Stroke).
    #[inline]
    pub fn is_direct_replace_mode(&self) -> bool {
        self.natural_paint.is_active()
    }

    #[inline]
    pub fn active_brush(&self) -> &NativeBrushConfig {
        &self.active_brush
    }

    /// Returns the tile coordinates currently touched by the active stroke so callers can
    /// snapshot ONLY those `Arc<TileData>` entries under a brief read lock before GPU commit!
    pub fn touched_tile_coords(&self) -> Vec<TileCoord> {
        if self.natural_paint.is_active() {
            self.natural_paint.pools.coord_to_slot.keys().copied().collect()
        } else if self.use_resolved_output {
            let mut set: HashSet<TileCoord> = self.resolved_pool.coord_to_slot.keys().copied().collect();
            set.extend(self.primary_pool.coord_to_slot.keys().copied());
            set.extend(self.dirty_post_tiles.iter().copied());
            set.into_iter().collect()
        } else {
            self.primary_pool.coord_to_slot.keys().copied().collect()
        }
    }

    #[inline]
    pub fn touched_tile_count(&self) -> usize {
        if self.natural_paint.is_active() {
            self.natural_paint.pools.coord_to_slot.len()
        } else if self.use_resolved_output {
            self.resolved_pool.coord_to_slot.len()
        } else {
            self.primary_pool.coord_to_slot.len()
        }
    }

    /// Exposes the active sparse stroke tile pages & `(TileCoord -> encoded slot)` map for
    /// `WgpuCompositor` in-stack WYSIWYG preview!
    pub fn active_stroke_atlas(
        &self,
    ) -> (
        [&wgpu::TextureView; stroke_pages::STROKE_POOL_PAGES],
        &HashMap<TileCoord, u32>,
    ) {
        let (_, views, map) = self.active_stroke_atlas_with_id();
        (views, map)
    }

    /// Exposes `((pool_kind, pool_gen), page_views, coord_to_slot)` so `WgpuCompositor` can
    /// safely cache its `sparse_stroke_bg` bind group with zero per-frame allocation! Slots are
    /// encoded `page << STROKE_PAGE_SHIFT | layer`; Natural Paint's single atlas is page 0.
    pub fn active_stroke_atlas_with_id(
        &self,
    ) -> (
        (u8, u64),
        [&wgpu::TextureView; stroke_pages::STROKE_POOL_PAGES],
        &HashMap<TileCoord, u32>,
    ) {
        if self.natural_paint.is_active() {
            let (v, m) = self.natural_paint.active_color_atlas();
            (
                (NATURAL_PAINT_STROKE_ATLAS_ID, self.natural_paint.pools.atlas_gen),
                stroke_pages::single_page_views(v, &self.pool_dummy_page_view),
                m,
            )
        } else if self.use_resolved_output {
            (
                (2, self.resolved_pool.gen),
                self.resolved_pool.page_views(&self.pool_dummy_page_view),
                &self.resolved_pool.coord_to_slot,
            )
        } else {
            (
                (1, self.primary_pool.gen),
                self.primary_pool.page_views(&self.pool_dummy_page_view),
                &self.primary_pool.coord_to_slot,
            )
        }
    }

    /// Exposes the active live `R16Float` impasto heightfield overlay during an active impasto stroke.
    pub fn active_impasto_overlay(
        &self,
    ) -> Option<(&wgpu::TextureView, &HashMap<TileCoord, u32>, ImpastoLayerLight)> {
        self.active_impasto_overlay_with_id()
            .map(|(_, view, map, light)| (view, map, light))
    }

    /// Exposes `(atlas_gen, height_view, tile_map, light)` so `WgpuCompositor` can cache
    /// its impasto height projection bind group with zero per-frame allocation!
    pub fn active_impasto_overlay_with_id(
        &self,
    ) -> Option<(u64, &wgpu::TextureView, &HashMap<TileCoord, u32>, ImpastoLayerLight)> {
        if !self.natural_paint.has_live_impasto() {
            return None;
        }
        let light = self.active_brush.impasto_layer_light()?;
        let (view, map) = self.natural_paint.active_impasto_atlas();
        Some((self.natural_paint.pools.atlas_gen.max(1), view, map, light))
    }

    /// Resolves `(tip_w, tip_h, sub_tip_count)` for continuous ribbon aspect-preserving UV tiling.
    pub fn resolve_tip_dims(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        brush: &NativeBrushConfig,
    ) -> (u32, u32, usize) {
        let (is_tex, tip_arr) = self.tip_cache.resolve_tip_set(
            device,
            queue,
            brush.tip_key.as_deref(),
            &brush.sub_tip_keys,
        );
        if is_tex {
            (tip_arr.width.max(1), tip_arr.height.max(1), (tip_arr.layer_count as usize).max(1))
        } else {
            (64, 64, 1)
        }
    }

    fn pin_active_brush_tips(&mut self, brush: &NativeBrushConfig) {
        let mut keys: Vec<String> = Vec::new();
        if let Some(ref k) = brush.tip_key {
            if !k.is_empty() {
                keys.push(k.clone());
            }
        }
        for k in &brush.sub_tip_keys {
            if !k.is_empty() {
                keys.push(k.clone());
            }
        }
        if brush.is_dual_brush_active() {
            if let Some(ref dual) = brush.dual_brush_config {
                if let Some(ref k) = dual.tip_key {
                    if !k.is_empty() {
                        keys.push(k.clone());
                    }
                }
                for k in &dual.sub_tip_keys {
                    if !k.is_empty() {
                        keys.push(k.clone());
                    }
                }
            }
        }
        self.tip_cache.set_active_stroke_tips(keys);
    }

    /// Begins a Phase 5 GPU Natural Paint / Multi-Bristle / Color-Mixing stroke session.
    #[allow(clippy::too_many_arguments)]
    pub fn begin_natural_paint_stroke(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        doc_id: &str,
        layer_id: &str,
        doc_width: u32,
        doc_height: u32,
        brush: NativeBrushConfig,
    ) {
        self.clear_stroke();
        self.doc_width = doc_width.max(1);
        self.doc_height = doc_height.max(1);
        self.pin_active_brush_tips(&brush);
        self.active_brush = brush.clone();
        self.active = true;
        self.natural_paint
            .begin_stroke(device, queue, doc_id, layer_id, &brush);
    }

    /// Dispatches multi-bristle capsules on GPU (zero-readback pickup + raster + impasto R16F).
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn dispatch_natural_paint_capsules(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        capsules: &[GpuBristleCapsule],
        scratch: Option<&dyn ScratchBackend>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        if !self.natural_paint.is_active() || capsules.is_empty() {
            return (Vec::new(), None);
        }
        let prev_coords: HashSet<TileCoord> = self
            .natural_paint
            .pools
            .coord_to_slot
            .keys()
            .copied()
            .collect();
        let brush = self.active_brush.clone();
        let (is_tex, tip_arr, surf_tex, dual_surf_tex, fallback_tip, default_paper) =
            self.tip_cache.resolve_natural_paint_assets(
                device,
                queue,
                brush.tip_key.as_deref(),
                &brush.sub_tip_keys,
                brush.paper_texture_key.as_deref(),
                brush.surface_texture_id.as_deref(),
                brush.dual_surface_texture_id.as_deref(),
            );
        let bounds = self.natural_paint.dispatch_bristle_capsules(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            &brush,
            capsules,
            Some(surf_tex),
            dual_surf_tex,
            if is_tex { Some(tip_arr) } else { None },
            default_paper,
            fallback_tip,
            scratch,
            None,
        );
        let newly_touched: Vec<TileCoord> = self
            .natural_paint
            .pools
            .coord_to_slot
            .keys()
            .copied()
            .filter(|c| !prev_coords.contains(c))
            .collect();
        (newly_touched, bounds)
    }

    /// Dispatches multi-bristle Natural Paint capsules honoring an active [`GpuSelectionOverlay`].
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn dispatch_natural_paint_capsules_with_selection(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        capsules: &[GpuBristleCapsule],
        scratch: Option<&dyn ScratchBackend>,
        selection: Option<&crate::selection::GpuSelectionOverlay>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        if !self.natural_paint.is_active() || capsules.is_empty() {
            return (Vec::new(), None);
        }
        let prev_coords: HashSet<TileCoord> = self
            .natural_paint
            .pools
            .coord_to_slot
            .keys()
            .copied()
            .collect();
        let brush = self.active_brush.clone();
        let (is_tex, tip_arr, surf_tex, dual_surf_tex, fallback_tip, default_paper) =
            self.tip_cache.resolve_natural_paint_assets(
                device,
                queue,
                brush.tip_key.as_deref(),
                &brush.sub_tip_keys,
                brush.paper_texture_key.as_deref(),
                brush.surface_texture_id.as_deref(),
                brush.dual_surface_texture_id.as_deref(),
            );
        let bounds = self.natural_paint.dispatch_bristle_capsules(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            &brush,
            capsules,
            Some(surf_tex),
            dual_surf_tex,
            if is_tex { Some(tip_arr) } else { None },
            default_paper,
            fallback_tip,
            scratch,
            selection,
        );
        let newly_touched: Vec<TileCoord> = self
            .natural_paint
            .pools
            .coord_to_slot
            .keys()
            .copied()
            .filter(|c| !prev_coords.contains(c))
            .collect();
        (newly_touched, bounds)
    }

    /// Sets the per-stroke random paper grain offset for `GrainMappingMode::RandomPerStroke`
    /// on Natural Paint & Color Mixing strokes.
    #[inline]
    pub fn set_natural_paint_stroke_rand_offset(&mut self, offset: [f32; 2]) {
        self.stroke_rand_offset = offset;
        self.natural_paint.set_stroke_rand_offset(offset);
    }

    /// Dispatches standard CSP `colorMixing` dabs on GPU (zero-readback 16×16 SpatialTipMixer).
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn dispatch_color_mixing_dabs(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        dabs: &[GpuBrushDab],
        scratch: Option<&dyn ScratchBackend>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        self.dispatch_color_mixing_dabs_with_dual_and_selection(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            dabs,
            &[],
            scratch,
            None,
        )
    }

    /// Dispatches standard CSP `colorMixing` dabs honoring an active [`GpuSelectionOverlay`].
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn dispatch_color_mixing_dabs_with_selection(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        dabs: &[GpuBrushDab],
        scratch: Option<&dyn ScratchBackend>,
        selection: Option<&crate::selection::GpuSelectionOverlay>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        self.dispatch_color_mixing_dabs_with_dual_and_selection(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            dabs,
            &[],
            scratch,
            selection,
        )
    }

    /// Dispatches standard CSP `colorMixing` dabs with optional Dual Brush secondary dabs and
    /// active [`GpuSelectionOverlay`]!
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn dispatch_color_mixing_dabs_with_dual_and_selection(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
        doc: &Document,
        active_layer: &LayerNode,
        dabs: &[GpuBrushDab],
        secondary_dabs: &[GpuBrushDab],
        scratch: Option<&dyn ScratchBackend>,
        selection: Option<&crate::selection::GpuSelectionOverlay>,
    ) -> (Vec<TileCoord>, Option<(f32, f32, f32, f32)>) {
        if !self.natural_paint.is_active() || dabs.is_empty() {
            return (Vec::new(), None);
        }
        let brush = self.active_brush.clone();

        // Stamp Dual Brush secondary mask dabs into `secondary_pool` via hardware instanced quads!
        if !secondary_dabs.is_empty() {
            if let Some(sec_brush) = brush.build_secondary_brush_config() {
                let _ = self.stamp_stream_into_pool(
                    device,
                    queue,
                    false,
                    &sec_brush,
                    secondary_dabs,
                    true,
                );
            }
        }
        let dual_secondary = if brush.is_dual_brush_active() && self.secondary_pool.next_slot > 0 {
            let mode = brush
                .dual_brush_config
                .as_ref()
                .map(|d| (d.combine_mode, d.blend_color))
                .unwrap_or_default();
            Some((
                self.secondary_pool.page_views(&self.pool_dummy_page_view),
                self.secondary_pool.gen,
                &self.secondary_pool.coord_to_slot,
                mode,
            ))
        } else {
            None
        };

        let prev_coords: HashSet<TileCoord> = self
            .natural_paint
            .pools
            .coord_to_slot
            .keys()
            .copied()
            .collect();
        let (is_tex, tip_arr, paper_tex, fallback_tip, default_paper) =
            self.tip_cache.resolve_tip_and_paper_with_fallbacks(
                device,
                queue,
                brush.tip_key.as_deref(),
                &brush.sub_tip_keys,
                brush.paper_texture_key.as_deref(),
                brush.surface_texture_id.as_deref(),
            );
        let bounds = self.natural_paint.dispatch_color_mixing_dabs(
            device,
            queue,
            tile_pool,
            doc,
            active_layer,
            &brush,
            dabs,
            if is_tex { Some(tip_arr) } else { None },
            Some(paper_tex),
            fallback_tip,
            default_paper,
            scratch,
            selection,
            dual_secondary,
        );
        let newly_touched: Vec<TileCoord> = self
            .natural_paint
            .pools
            .coord_to_slot
            .keys()
            .copied()
            .filter(|c| !prev_coords.contains(c))
            .collect();
        (newly_touched, bounds)
    }

    /// Commits an active GPU Natural Paint / Color Mixing stroke to `GpuTilePool` and returns
    /// CoW-ready color & `R16Float` impasto heightfield tiles!
    pub fn commit_natural_paint_to_layer(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
    ) -> Result<CommittedNaturalPaintBatch, String> {
        let res = self
            .natural_paint
            .commit_stroke(device, queue, tile_pool);
        self.active = false;
        self.tip_cache.clear_active_stroke_tips();
        res
    }

    /// TASK-208 follow-up: begins a NaturalPaint pen-up commit (native: blocking; wasm32:
    /// async readback state machine — completed by [`Self::drain_natural_paint_commits`]).
    pub fn commit_natural_paint_to_layer_async(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
    ) -> Result<NaturalPaintCommitBegin, String> {
        let res = self
            .natural_paint
            .commit_stroke_async(device, queue, tile_pool);
        self.active = false;
        self.tip_cache.clear_active_stroke_tips();
        res
    }

    /// WASM (TASK-208 follow-up): drains deferred NaturalPaint commits.
    #[cfg(target_arch = "wasm32")]
    pub fn drain_natural_paint_commits(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tile_pool: &mut GpuTilePool,
    ) -> Vec<(u64, Result<CommittedNaturalPaintBatch, String>)> {
        self.natural_paint
            .drain_natural_paint_commits(device, queue, tile_pool)
    }

    /// WASM (TASK-208 follow-up): true while deferred NaturalPaint commits await readback.
    #[cfg(target_arch = "wasm32")]
    pub fn wasm_np_commits_pending(&self) -> bool {
        self.natural_paint.wasm_np_commits_pending()
    }

    /// Cleans one preset's or all presets' persistent dirty GPU brush reservoirs (`autoClean: false`).
    pub fn clean_dirty_brush(&mut self, preset_key: Option<&str>) {
        self.natural_paint.clean_dirty_brush(preset_key);
    }

    /// Renders continuous UV-mapped [`RibbonVertex`] triangles directly into sparse `primary_pool`
    /// (and optional `secondary_pool` for Dual Brush ribbons!) and refreshes resolved post-passes.
    pub fn stamp_ribbon_vertices(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        primary_verts: &[RibbonVertex],
        secondary_verts: &[RibbonVertex],
        clear_existing: bool,
    ) -> Vec<TileCoord> {
        if !self.active || (primary_verts.is_empty() && secondary_verts.is_empty()) {
            return Vec::new();
        }
        if clear_existing {
            self.primary_pool.reset();
            self.secondary_pool.reset();
            self.mid_pool.reset();
            self.resolved_pool.reset();
            self.dirty_post_tiles.clear();
        }
        let mut newly_touched = Vec::new();
        let use_max = self.active_brush.blend_tips_mode == CspBlendTipsMode::Compare;

        if !primary_verts.is_empty() {
            if !self.has_frozen_stroke_origin {
                self.frozen_stroke_origin_doc = primary_verts[0].doc_pos;
                self.has_frozen_stroke_origin = true;
            }
            let brush = self.active_brush.clone();
            let touched =
                collect_ribbon_touched_tiles(primary_verts, self.doc_width, self.doc_height);
            let (is_tex, tip_arr, paper_tex, fallback_tip, default_paper) =
                self.tip_cache.resolve_tip_and_paper_with_fallbacks(
                    device,
                    queue,
                    brush.tip_key.as_deref(),
                    &brush.sub_tip_keys,
                    brush.paper_texture_key.as_deref(),
                    brush.surface_texture_id.as_deref(),
                );
            let tip_opt = if is_tex { Some(tip_arr) } else { None };
            let paper_opt = if brush.paper_texture_apply_each_plot
                && brush.effective_grain_strength() > 0.001
            {
                Some(paper_tex)
            } else {
                None
            };

            let mut allocs: Vec<(TileCoord, u32, bool)> = Vec::with_capacity(touched.len());
            for coord in touched {
                if let Some((slot, is_new)) = self.primary_pool.get_or_alloc(device, coord) {
                    if is_new {
                        newly_touched.push(coord);
                    }
                    if self.use_resolved_output {
                        self.dirty_post_tiles.insert(coord);
                    }
                    allocs.push((coord, slot, is_new || clear_existing));
                }
            }
            if !allocs.is_empty() {
                let targets: Vec<(TileCoord, &wgpu::TextureView, bool)> = allocs
                    .iter()
                    .map(|&(coord, slot, clear_first)| {
                        (coord, self.primary_pool.slice_view(slot), clear_first)
                    })
                    .collect();
                self.ribbon_pipeline.render_into_tiles_batch(
                    device,
                    queue,
                    &targets,
                    primary_verts,
                    &brush,
                    tip_opt,
                    fallback_tip,
                    paper_opt,
                    default_paper,
                    use_max,
                );
            }
        }

        if !secondary_verts.is_empty() {
            if let Some(sec_brush) = self.active_brush.build_secondary_brush_config() {
                let touched = collect_ribbon_touched_tiles(
                    secondary_verts,
                    self.doc_width,
                    self.doc_height,
                );
                let (is_tex, tip_arr, _, fallback_tip, default_paper) =
                    self.tip_cache.resolve_tip_and_paper_with_fallbacks(
                        device,
                        queue,
                        sec_brush.tip_key.as_deref(),
                        &sec_brush.sub_tip_keys,
                        None,
                        None,
                    );
                let tip_opt = if is_tex { Some(tip_arr) } else { None };
                let mut allocs: Vec<(TileCoord, u32, bool)> = Vec::with_capacity(touched.len());
                for coord in touched {
                    if let Some((slot, is_new)) =
                        self.secondary_pool.get_or_alloc(device, coord)
                    {
                        if self.use_resolved_output {
                            self.dirty_post_tiles.insert(coord);
                        }
                        allocs.push((coord, slot, is_new || clear_existing));
                    }
                }
                if !allocs.is_empty() {
                    let targets: Vec<(TileCoord, &wgpu::TextureView, bool)> = allocs
                        .iter()
                        .map(|&(coord, slot, clear_first)| {
                            (
                                coord,
                                self.secondary_pool.slice_view(slot),
                                clear_first,
                            )
                        })
                        .collect();
                    self.ribbon_pipeline.render_into_tiles_batch(
                        device,
                        queue,
                        &targets,
                        secondary_verts,
                        &sec_brush,
                        tip_opt,
                        fallback_tip,
                        None,
                        default_paper,
                        false,
                    );
                }
            }
        }

        if self.use_resolved_output && !self.dirty_post_tiles.is_empty() {
            self.refresh_resolved_tiles(device, queue);
        }
        newly_touched
    }

    /// Begins a new sparse GPU stroke session (O(1) pool reset, zero FBO allocation).
    pub fn begin_stroke(
        &mut self,
        doc_width: u32,
        doc_height: u32,
        mono_1bit: bool,
        brush: NativeBrushConfig,
        stroke_rand_offset: [f32; 2],
    ) {
        self.primary_pool.reset();
        self.secondary_pool.reset();
        self.mid_pool.reset();
        self.resolved_pool.reset();
        self.dirty_post_tiles.clear();
        self.doc_width = doc_width.max(1);
        self.doc_height = doc_height.max(1);
        self.mono_1bit = mono_1bit || brush.raster_anti_alias() == 0;
        self.pin_active_brush_tips(&brush);
        self.active_brush = brush;
        self.stroke_rand_offset = stroke_rand_offset;
        self.frozen_stroke_origin_doc = [0.0, 0.0];
        self.has_frozen_stroke_origin = false;
        self.frozen_stroke_angle_rad = 0.0;
        self.has_frozen_stroke_angle = false;
        self.last_stroke_angle_rad = 0.0;
        self.avg_pressure = 0.5;
        self.use_resolved_output = self.needs_post_pass();
        self.active = true;
    }

    /// Does the slow part of a brush's first stroke in advance: tip and paper uploads and the
    /// first page of stroke memory. Only between strokes.
    pub fn prepare_brush(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        brush: &NativeBrushConfig,
    ) {
        if self.active || self.natural_paint.is_active() {
            return;
        }
        let secondary = brush.build_secondary_brush_config();
        // The primary goes last, so it is the most recently used one and idle trimming keeps it.
        for b in secondary.iter().chain(std::iter::once(brush)) {
            let _ = self.tip_cache.resolve_tip_and_paper(
                device,
                queue,
                b.tip_key.as_deref(),
                &b.sub_tip_keys,
                b.paper_texture_key.as_deref(),
                b.surface_texture_id.as_deref(),
            );
        }
        if !brush.is_natural_paint_brush() && !brush.is_color_mixing_stamp_brush() {
            self.primary_pool.reserve_new_tiles(device, 1);
        }
    }

    /// Resets stroke buffers after commit or cancel.
    pub fn clear_stroke(&mut self) {
        self.primary_pool.reset();
        self.secondary_pool.reset();
        self.mid_pool.reset();
        self.resolved_pool.reset();
        self.dirty_post_tiles.clear();
        self.natural_paint.cancel_stroke();
        self.tip_cache.clear_active_stroke_tips();
        self.has_frozen_stroke_origin = false;
        self.has_frozen_stroke_angle = false;
        self.active = false;
        self.use_resolved_output = false;
    }

    #[inline]
    fn needs_post_pass(&self) -> bool {
        let dual = self.active_brush.is_dual_brush_active();
        let stroke_paper = self.active_brush.effective_grain_strength() > 0.001
            && !self.active_brush.paper_texture_apply_each_plot;
        let wet_edge = self.active_brush.wet_edge > 0.01;
        dual || stroke_paper || wet_edge
    }

    /// Stamps batches of primary (and optional dual-brush secondary) [`GpuBrushDab`]s into
    /// the sparse GPU stroke tile pools and runs any Dual Brush / Per-Stroke Paper Grain /
    /// 2-Pass Wet Edge post-passes in **ONE `CommandEncoder` + ONE `queue.submit`**!
    /// Returns the newly touched `TileCoord`s so the caller can lazily capture CoW undo snapshots.
    pub fn stamp_dabs(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        primary_dabs: &[GpuBrushDab],
        secondary_dabs: &[GpuBrushDab],
    ) -> Vec<TileCoord> {
        if !self.active || (primary_dabs.is_empty() && secondary_dabs.is_empty()) {
            return Vec::new();
        }

        if !self.has_frozen_stroke_origin {
            if let Some(first) = primary_dabs.first().or_else(|| secondary_dabs.first()) {
                self.frozen_stroke_origin_doc = [first.pos_size[0], first.pos_size[1]];
                self.has_frozen_stroke_origin = true;
            }
        }
        if !self.has_frozen_stroke_angle {
            if let Some(d) = primary_dabs.iter().find(|d| d.extra[3].abs() > 1e-4) {
                self.frozen_stroke_angle_rad = d.extra[3];
                self.has_frozen_stroke_angle = true;
            }
        }
        if let Some(last) = primary_dabs.last() {
            self.avg_pressure = self.avg_pressure * 0.7 + last.extra[2] * 0.3;
            self.last_stroke_angle_rad = last.extra[3];
        }

        // A huge brush (e.g. 2000 px ≈ 81 tiles per dab) dragged fast can produce thousands of
        // (tile, dab) pairs in one frame. One submit of all of them risks the Windows 2 s GPU
        // watchdog (TDR) and an instance buffer above `max_storage_buffer_binding_size`. Split
        // into consecutive batches in dab order: later batches `Load` the tiles earlier ones
        // wrote, so the result is the same as one big batch.
        let budget = self.stamp_pair_budget(device);
        let primary_ranges = self.split_dabs_by_pair_budget(primary_dabs, budget);
        if primary_ranges.len() <= 1
            && self.dab_tile_pairs_total(primary_dabs) + self.dab_tile_pairs_total(secondary_dabs)
                <= budget
        {
            return self.stamp_dabs_batch(device, queue, primary_dabs, secondary_dabs, true);
        }
        let p_len = primary_dabs.len();
        let s_len = secondary_dabs.len();
        let mut touched = Vec::new();
        let primary_ranges = if p_len == 0 { vec![0..0] } else { primary_ranges };
        for r in primary_ranges {
            // Secondary (dual brush) dabs follow the primary stroke: split them proportionally,
            // then by budget in case the secondary tip is the large one. Never combine primary +
            // secondary into one batch if their sum exceeds `budget` (prevents 2x storage overflow).
            let (s0, s1) = if p_len == 0 {
                (0, s_len)
            } else {
                (s_len * r.start / p_len, s_len * r.end / p_len)
            };
            let p_slice = &primary_dabs[r];
            let sec = &secondary_dabs[s0..s1];
            let p_pairs = self.dab_tile_pairs_total(p_slice);
            let mut sec_ranges = self
                .split_dabs_by_pair_budget(sec, budget)
                .into_iter()
                .peekable();
            let first_sec = if let Some(first_r) = sec_ranges.peek() {
                if p_pairs.saturating_add(self.dab_tile_pairs_total(&sec[first_r.clone()]))
                    <= budget
                {
                    sec_ranges.next().unwrap_or(0..0)
                } else {
                    0..0
                }
            } else {
                0..0
            };
            if !p_slice.is_empty() || !first_sec.is_empty() {
                touched.extend(self.stamp_dabs_batch(
                    device,
                    queue,
                    p_slice,
                    &sec[first_sec],
                    false,
                ));
            }
            for sr in sec_ranges {
                touched.extend(self.stamp_dabs_batch(device, queue, &[], &sec[sr], false));
            }
        }
        // Run post-pass (Dual Combine, Per-Stroke Paper Grain, 2-Pass Wet Edge) ONCE after all
        // split stamp batches complete instead of repeating it on every chunk!
        if self.use_resolved_output && !self.dirty_post_tiles.is_empty() {
            self.refresh_resolved_tiles(device, queue);
        }
        touched
    }

    /// Max (tile, dab) pairs per stamp submit: a GPU-time budget (well under the 2 s TDR even
    /// for 256×256 full-tile dabs on an iGPU) that also keeps the instance buffer within the
    /// device's storage-binding and buffer-size limits.
    fn stamp_pair_budget(&self, device: &wgpu::Device) -> usize {
        const MAX_STAMP_PAIRS_PER_SUBMIT: usize = 8192;
        let limits = device.limits();
        let max_bytes = (limits.max_storage_buffer_binding_size as u64).min(limits.max_buffer_size);
        let by_limits = (max_bytes / std::mem::size_of::<GpuBrushDab>() as u64) as usize;
        MAX_STAMP_PAIRS_PER_SUBMIT.min(by_limits).max(1)
    }

    /// Number of document tiles `dab` overlaps, counted exactly as `bin_and_alloc_stream` bins it.
    fn dab_tile_pairs(&self, dab: &GpuBrushDab) -> usize {
        let max_tx = (self.doc_width.saturating_sub(1) / TILE_SIZE as u32) as i32;
        let max_ty = (self.doc_height.saturating_sub(1) / TILE_SIZE as u32) as i32;
        let (min_x, min_y, max_x, max_y) = dab.doc_bounds();
        let tx0 = (min_x.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
        let ty0 = (min_y.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
        let tx1 = (max_x.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_tx);
        let ty1 = (max_y.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_ty);
        if tx0 > tx1 || ty0 > ty1 {
            return 0;
        }
        ((tx1 - tx0 + 1) as usize) * ((ty1 - ty0 + 1) as usize)
    }

    /// Picks the stamp path with less memory traffic for a Normal-blend batch without per-dab
    /// opacity ceilings (those always take the compute path).
    ///
    /// - Compute (`cs_stamp`): every touched tile is loaded, written to the batch scratch and
    ///   copied back into its pool slot: ~32 bytes per tile pixel, however few dabs cover it.
    /// - Hardware blending: each dab quad read-modify-writes only the pixels it covers:
    ///   ~16 bytes per covered pixel per dab.
    ///
    /// Dense batches (many overlapping dabs per tile, e.g. a fast stroke at low zoom) favour
    /// compute; sparse ones (a 1000 px brush with 80 px spacing adds one or two dabs per frame
    /// at 100 % zoom) cost about half on the hardware path.
    fn compute_stamp_is_cheaper(&self, dabs: &[GpuBrushDab], jobs: usize) -> bool {
        if jobs < 12 {
            return false;
        }
        if let Ok(v) = std::env::var("INK_STAMP_PATH") {
            match v.as_str() {
                "compute" => return true,
                "hw" => return false,
                _ => {}
            }
        }
        let (dw, dh) = (self.doc_width as f32, self.doc_height as f32);
        let covered_px: f64 = dabs
            .iter()
            .map(|d| {
                let (x0, y0, x1, y1) = d.doc_bounds();
                let w = (x1.min(dw) - x0.max(0.0)).max(0.0);
                let h = (y1.min(dh) - y0.max(0.0)).max(0.0);
                f64::from(w) * f64::from(h)
            })
            .sum();
        let tile_px = (TILE_SIZE * TILE_SIZE) as f64;
        let compute_bytes = jobs as f64 * tile_px * 32.0;
        let hw_bytes = covered_px * 16.0;
        compute_bytes < hw_bytes
    }

    fn dab_tile_pairs_total(&self, dabs: &[GpuBrushDab]) -> usize {
        dabs.iter().map(|d| self.dab_tile_pairs(d)).sum()
    }

    /// Splits `dabs` into consecutive ranges of at most `budget` (tile, dab) pairs each
    /// (a single dab larger than the budget gets a range of its own).
    fn split_dabs_by_pair_budget(
        &self,
        dabs: &[GpuBrushDab],
        budget: usize,
    ) -> Vec<std::ops::Range<usize>> {
        let mut ranges = Vec::new();
        let mut start = 0usize;
        let mut acc = 0usize;
        for (i, d) in dabs.iter().enumerate() {
            let c = self.dab_tile_pairs(d);
            if i > start && acc + c > budget {
                ranges.push(start..i);
                start = i;
                acc = 0;
            }
            acc += c;
        }
        if start < dabs.len() {
            ranges.push(start..dabs.len());
        }
        ranges
    }

    /// One stamp submit for a batch already within [`Self::stamp_pair_budget`].
    fn stamp_dabs_batch(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        primary_dabs: &[GpuBrushDab],
        secondary_dabs: &[GpuBrushDab],
        run_post_now: bool,
    ) -> Vec<TileCoord> {
        let primary_brush = self.active_brush.clone();
        let secondary_brush = if !secondary_dabs.is_empty() {
            self.active_brush.build_secondary_brush_config()
        } else {
            None
        };

        let mut flat_instances: Vec<GpuBrushDab> =
            Vec::with_capacity((primary_dabs.len() + secondary_dabs.len()) * 2);
        let mut newly_touched = Vec::new();

        // 1. Bin primary & secondary dabs into overlapping tiles and allocate ALL pool slots BEFORE
        //    creating any BindGroups or our single CommandEncoder!
        let primary_jobs = if !primary_dabs.is_empty() {
            let (jobs, touched) = self.bin_and_alloc_stream(
                device,
                true,
                primary_dabs,
                &mut flat_instances,
            );
            newly_touched.extend(touched);
            jobs
        } else {
            Vec::new()
        };

        let secondary_jobs = if !secondary_dabs.is_empty() && secondary_brush.is_some() {
            let (jobs, touched) = self.bin_and_alloc_stream(
                device,
                false,
                secondary_dabs,
                &mut flat_instances,
            );
            if matches!(
                self.active_brush
                    .dual_brush_config
                    .as_ref()
                    .map(|d| d.combine_mode),
                Some(
                    DualBrushCompositeMode::Screen
                        | DualBrushCompositeMode::Lighten
                        | DualBrushCompositeMode::Normal
                )
            ) {
                newly_touched.extend(touched);
            }
            jobs
        } else {
            Vec::new()
        };

        let total_tile_jobs = primary_jobs.len() + secondary_jobs.len();
        let run_post = run_post_now && self.use_resolved_output && !self.dirty_post_tiles.is_empty();
        if total_tile_jobs == 0 && !run_post {
            return newly_touched;
        }

        // Route through programmable 16-tile batched compute rasterizer whenever:
        // - `blendTipsMode` is `Darken` (frame-rate-independent per-dab Darken!) or `Compare`
        //   (premul-safe Compare preserving `rgb <= a`!), OR
        // - any dab carries a per-dab Opacity ceiling (`abs(extra[0]) < 0.999`, i.e., Opacity
        //   sensor / taper opacity active), OR
        // - the batch covers many tiles (`>= 12`, e.g. huge 500-2000px brushes): 16-tile batched
        //   `cs_stamp` blends all overlapping dabs in registers (10x-15x less UMA DRAM read-modify-
        //   write traffic than HW RenderPass alpha blending) and cuts DX12 pass count by 16x!
        let primary_use_compute = !primary_jobs.is_empty()
            && (primary_brush.blend_tips_mode != CspBlendTipsMode::Normal
                || primary_dabs.iter().any(|d| d.extra[0].abs() < 0.999)
                || self.compute_stamp_is_cheaper(primary_dabs, primary_jobs.len()));
        let secondary_blend = secondary_brush
            .as_ref()
            .map_or(CspBlendTipsMode::Normal, |b| b.blend_tips_mode);
        let secondary_use_compute = !secondary_jobs.is_empty()
            && (secondary_blend != CspBlendTipsMode::Normal
                || secondary_dabs.iter().any(|d| d.extra[0].abs() < 0.999)
                || self.compute_stamp_is_cheaper(secondary_dabs, secondary_jobs.len()));

        let mut prim_bg_slot: Option<usize> = None;
        let mut sec_bg_slot: Option<usize> = None;

        if total_tile_jobs > 0 {
            self.ensure_instance_buf(device, flat_instances.len());
            queue.write_buffer(
                &self.dab_instance_buf,
                0,
                bytemuck::cast_slice(&flat_instances),
            );

            let hw_job_count = (if primary_use_compute { 0 } else { primary_jobs.len() })
                + (if secondary_use_compute { 0 } else { secondary_jobs.len() });

            if hw_job_count > 0 {
                if Self::ensure_uniform_buf(
                    device,
                    &mut self.dab_uniform_buf,
                    &mut self.dab_uniform_cap,
                    total_tile_jobs,
                    "ink-brush-dab-uniforms",
                ) {
                    self.dab_uniform_buf_gen = self.dab_uniform_buf_gen.saturating_add(1);
                    self.cached_dab_bgs = [None, None];
                }
                let mut uniform_bytes = vec![0u8; total_tile_jobs * UNIFORM_STRIDE as usize];
                if !primary_jobs.is_empty() && !primary_use_compute {
                    let (slot, tip_mode, tip_layers, paper_size) =
                        self.resolve_and_cache_dab_bg_protected(device, queue, &primary_brush, None);
                    prim_bg_slot = Some(slot);
                    for (i, (coord, _, _, _, _)) in primary_jobs.iter().enumerate() {
                        let u = self.build_dab_uniforms(
                            &primary_brush,
                            [
                                (coord.tx * TILE_SIZE as i32) as f32,
                                (coord.ty * TILE_SIZE as i32) as f32,
                            ],
                            tip_mode,
                            tip_layers,
                            paper_size,
                            true,
                        );
                        let off = i * UNIFORM_STRIDE as usize;
                        let src = bytemuck::bytes_of(&u);
                        uniform_bytes[off..off + src.len()].copy_from_slice(src);
                    }
                }
                if !secondary_jobs.is_empty() && !secondary_use_compute {
                    if let Some(ref sec_brush) = secondary_brush {
                        let (slot, tip_mode, tip_layers, paper_size) = self
                            .resolve_and_cache_dab_bg_protected(
                                device,
                                queue,
                                sec_brush,
                                prim_bg_slot,
                            );
                        sec_bg_slot = Some(slot);
                        let base_idx = primary_jobs.len();
                        for (j, (coord, _, _, _, _)) in secondary_jobs.iter().enumerate() {
                            let u = self.build_dab_uniforms(
                                sec_brush,
                                [
                                    (coord.tx * TILE_SIZE as i32) as f32,
                                    (coord.ty * TILE_SIZE as i32) as f32,
                                ],
                                tip_mode,
                                tip_layers,
                                paper_size,
                                true,
                            );
                            let off = (base_idx + j) * UNIFORM_STRIDE as usize;
                            let src = bytemuck::bytes_of(&u);
                            uniform_bytes[off..off + src.len()].copy_from_slice(src);
                        }
                    }
                }
                queue.write_buffer(&self.dab_uniform_buf, 0, &uniform_bytes);
            }
        }

        // 3. Encode Primary + Secondary + Dual Combine + Per-Stroke Paper + 2-Pass Wet Edge
        //    into ONE SINGLE CommandEncoder and ONE SINGLE queue.submit!
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-brush-unified-stamp-and-post-encoder"),
        });
        crate::gpu_timing::begin(&mut encoder);

        // Programmable compute rasterizer streams (Opacity ceiling / Darken / Compare):
        // ONE dispatch per stream covering every dirty tile, with per-workgroup dab culling.
        {
            let blend_code = |mode: CspBlendTipsMode| match mode {
                CspBlendTipsMode::Normal => 0u32,
                CspBlendTipsMode::Darken => 1u32,
                CspBlendTipsMode::Compare => 2u32,
            };
            let mut streams: Vec<ComputeStreamReq<'_>> = Vec::with_capacity(2);
            if primary_use_compute {
                streams.push(ComputeStreamReq {
                    is_primary: true,
                    brush: &primary_brush,
                    jobs: &primary_jobs,
                    blend_code: blend_code(primary_brush.blend_tips_mode),
                    allow_per_dab_paper: true,
                });
            }
            if secondary_use_compute {
                if let Some(ref sec_brush) = secondary_brush {
                    streams.push(ComputeStreamReq {
                        is_primary: false,
                        brush: sec_brush,
                        jobs: &secondary_jobs,
                        blend_code: blend_code(sec_brush.blend_tips_mode),
                        allow_per_dab_paper: true,
                    });
                }
            }
            if !streams.is_empty() {
                self.encode_compute_streams(device, queue, &mut encoder, &streams);
            }
        }

        if let Some(p_bg_idx) = prim_bg_slot {
            let dab_pipes = self
                .dab_pipelines
                .get_or_init(|| Self::compile_dab_pipelines(device, &self.dab_bgl, self.viewport_format));
            let p_bg = &self.cached_dab_bgs[p_bg_idx]
                .as_ref()
                .expect("cached primary dab_bg")
                .1;
            let mut rp_in_enc = 0usize;
            for (i, &(_, slot, is_new, start, count)) in primary_jobs.iter().enumerate() {
                if rp_in_enc >= MAX_HW_RENDER_PASSES_PER_ENCODER {
                    queue.submit(Some(encoder.finish()));
                    encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("ink-brush-stamp-dual-encoder-chunk"),
                    });
                    rp_in_enc = 0;
                }
                let dyn_off = (i as u32) * (UNIFORM_STRIDE as u32);
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-brush-tile-stamp"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: self.primary_pool.slice_view(slot),
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: if is_new {
                                wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                            } else {
                                wgpu::LoadOp::Load
                            },
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(&dab_pipes.tile_normal);
                rp.set_bind_group(0, p_bg, &[dyn_off]);
                rp.set_vertex_buffer(0, self.dab_instance_buf.slice(..));
                rp.draw(0..6, start..(start + count));
                rp_in_enc += 1;
            }
            if rp_in_enc > 0 && (sec_bg_slot.is_some() || run_post) && primary_jobs.len() >= MAX_HW_RENDER_PASSES_PER_ENCODER {
                queue.submit(Some(encoder.finish()));
                encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-brush-stamp-dual-encoder-post"),
                });
            }
        }

        if let Some(s_bg_idx) = sec_bg_slot {
            let dab_pipes = self
                .dab_pipelines
                .get_or_init(|| Self::compile_dab_pipelines(device, &self.dab_bgl, self.viewport_format));
            let s_bg = &self.cached_dab_bgs[s_bg_idx]
                .as_ref()
                .expect("cached secondary dab_bg")
                .1;
            let base_idx = primary_jobs.len();
            let mut rp_in_enc = 0usize;
            for (j, &(_, slot, is_new, start, count)) in secondary_jobs.iter().enumerate() {
                if rp_in_enc >= MAX_HW_RENDER_PASSES_PER_ENCODER {
                    queue.submit(Some(encoder.finish()));
                    encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("ink-brush-stamp-sec-encoder-chunk"),
                    });
                    rp_in_enc = 0;
                }
                let dyn_off = ((base_idx + j) as u32) * (UNIFORM_STRIDE as u32);
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-brush-secondary-tile-stamp"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: self.secondary_pool.slice_view(slot),
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: if is_new {
                                wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                            } else {
                                wgpu::LoadOp::Load
                            },
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(&dab_pipes.tile_normal);
                rp.set_bind_group(0, s_bg, &[dyn_off]);
                rp.set_vertex_buffer(0, self.dab_instance_buf.slice(..));
                rp.draw(0..6, start..(start + count));
                rp_in_enc += 1;
            }
            if rp_in_enc > 0 && run_post && secondary_jobs.len() >= MAX_HW_RENDER_PASSES_PER_ENCODER {
                queue.submit(Some(encoder.finish()));
                encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-brush-stamp-post-encoder"),
                });
            }
        }

        // Encode Dual Combine / Per-Stroke Paper Grain / 2-Pass Wet Edge into the SAME CommandEncoder!
        if run_post {
            self.encode_refresh_resolved_tiles(device, queue, &mut encoder);
        }

        crate::gpu_timing::end(&mut encoder, "stamp: brush dabs");
        queue.submit(Some(encoder.finish()));
        newly_touched
    }

    /// Bins `dabs` into the 256×256 tiles they overlap, allocates pool slots, and appends each
    /// tile's dabs (in submission order) to `flat_instances`.
    ///
    /// Allocation-free on the hot path: `(tile_key, dab_index)` pairs live in a reusable buffer
    /// and are sorted, which groups tiles deterministically while keeping per-tile dab order
    /// exact, replacing the previous `HashMap<TileCoord, Vec<GpuBrushDab>>` (one heap `Vec`
    /// per tile per frame, random tile order).
    fn bin_and_alloc_stream(
        &mut self,
        device: &wgpu::Device,
        is_primary: bool,
        dabs: &[GpuBrushDab],
        flat_instances: &mut Vec<GpuBrushDab>,
    ) -> (Vec<TileJob>, Vec<TileCoord>) {
        let max_tx = (self.doc_width.saturating_sub(1) / TILE_SIZE as u32) as i32;
        let max_ty = (self.doc_height.saturating_sub(1) / TILE_SIZE as u32) as i32;

        let mut pairs = std::mem::take(&mut self.bin_pairs_scratch);
        pairs.clear();
        for (i, dab) in dabs.iter().enumerate() {
            let (min_x, min_y, max_x, max_y) = dab.doc_bounds();
            let tx0 = (min_x.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
            let ty0 = (min_y.floor() as i32).div_euclid(TILE_SIZE as i32).max(0);
            let tx1 = (max_x.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_tx);
            let ty1 = (max_y.ceil() as i32).div_euclid(TILE_SIZE as i32).min(max_ty);
            if tx0 > tx1 || ty0 > ty1 {
                continue;
            }
            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    pairs.push((tile_sort_key(tx, ty), i as u32));
                }
            }
        }
        if pairs.is_empty() {
            self.bin_pairs_scratch = pairs;
            return (Vec::new(), Vec::new());
        }
        pairs.sort_unstable();
        flat_instances.reserve(pairs.len());

        {
            let pool = if is_primary {
                &self.primary_pool
            } else {
                &self.secondary_pool
            };
            let mut new_coords = 0u32;
            let mut prev_key = None;
            for &(key, _) in pairs.iter() {
                if prev_key == Some(key) {
                    continue;
                }
                prev_key = Some(key);
                let coord =
                    TileCoord::new((key & 0xFFFF_FFFF) as u32 as i32, (key >> 32) as u32 as i32);
                if pool.get_slot(&coord).is_none() {
                    new_coords += 1;
                }
            }
            if is_primary {
                self.primary_pool.reserve_new_tiles(device, new_coords);
            } else {
                self.secondary_pool.reserve_new_tiles(device, new_coords);
            }
        }

        let mut tile_jobs: Vec<TileJob> = Vec::new();
        let mut newly_touched = Vec::new();
        let mut run_start = 0usize;
        while run_start < pairs.len() {
            let key = pairs[run_start].0;
            let mut run_end = run_start + 1;
            while run_end < pairs.len() && pairs[run_end].0 == key {
                run_end += 1;
            }
            let coord = TileCoord::new((key & 0xFFFF_FFFF) as u32 as i32, (key >> 32) as u32 as i32);
            let alloc = if is_primary {
                self.primary_pool.get_or_alloc(device, coord)
            } else {
                self.secondary_pool.get_or_alloc(device, coord)
            };
            if let Some((slot, is_new)) = alloc {
                if is_new {
                    newly_touched.push(coord);
                }
                self.dirty_post_tiles.insert(coord);
                let start = flat_instances.len() as u32;
                flat_instances.extend(pairs[run_start..run_end].iter().map(|&(_, di)| dabs[di as usize]));
                tile_jobs.push((coord, slot, is_new, start, (run_end - run_start) as u32));
            }
            run_start = run_end;
        }
        self.bin_pairs_scratch = pairs;
        (tile_jobs, newly_touched)
    }

    fn ensure_instance_buf(&mut self, device: &wgpu::Device, needed: usize) {
        if needed <= self.dab_instance_cap {
            return;
        }
        let new_cap = needed.next_power_of_two().max(1024);
        self.dab_instance_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-brush-dab-instances"),
            size: (new_cap * std::mem::size_of::<GpuBrushDab>()) as u64,
            usage: wgpu::BufferUsages::VERTEX
                | wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.dab_instance_cap = new_cap;
        self.dab_compute_res_gen = self.dab_compute_res_gen.wrapping_add(1);
    }

    /// Resolves tip + paper textures and returns the cached compute bind group slot for one
    /// stream, rebuilding it only when a bound resource was reallocated or the tip/paper changed.
    fn ensure_dab_compute_bg(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        is_primary: bool,
        brush: &NativeBrushConfig,
    ) -> (u32, u32, [f32; 2]) {
        let (is_tex, tip_arr, paper) = self.tip_cache.resolve_tip_and_paper(
            device,
            queue,
            brush.tip_key.as_deref(),
            &brush.sub_tip_keys,
            brush.paper_texture_key.as_deref(),
            brush.surface_texture_id.as_deref(),
        );
        let tip_mode = if !is_tex {
            0u32
        } else {
            tip_arr.tip_mode()
        };
        let tip_layers = tip_arr.layer_count;
        let paper_size = [paper.width as f32, paper.height as f32];
        let pool_gen = if is_primary {
            self.primary_pool.gen
        } else {
            self.secondary_pool.gen
        };
        let key = (self.dab_compute_res_gen, pool_gen, tip_arr.id, paper.id);
        let idx = usize::from(!is_primary);
        if matches!(&self.cached_dab_compute_bgs[idx], Some((k, _)) if *k == key) {
            return (tip_mode, tip_layers, paper_size);
        }
        let acc_views = if is_primary {
            self.primary_pool.page_views(&self.pool_dummy_page_view)
        } else {
            self.secondary_pool.page_views(&self.pool_dummy_page_view)
        };
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-brush-dab-compute-bg"),
            layout: &self.dab_compute_bgl,
            entries: &stroke_pages::with_extra_page_views(vec![
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &self.dab_compute_uniform_buf,
                        offset: 0,
                        size: wgpu::BufferSize::new(DAB_COMPUTE_BATCH_BYTES),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: self.dab_instance_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(acc_views[0]),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(&tip_arr.view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::Sampler(&self.tip_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(&paper.view),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::Sampler(&self.paper_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(&self.post_scratch_view),
                },
            ], 2, 16, &acc_views),
        });
        self.cached_dab_compute_bgs[idx] = Some((key, bg));
        (tip_mode, tip_layers, paper_size)
    }

    fn alloc_post_scratch(device: &wgpu::Device, multi_tile_1024: bool) -> wgpu::Texture {
        let dim = if multi_tile_1024 {
            (TILE_SIZE * 4) as u32
        } else {
            TILE_SIZE as u32
        };
        device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some(if multi_tile_1024 {
                "ink-brush-post-scratch-1024"
            } else {
                "ink-brush-post-scratch-256"
            }),
            size: wgpu::Extent3d {
                width: dim,
                height: dim,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::STORAGE_BINDING | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        })
    }

    fn alloc_wet_padded(device: &wgpu::Device, active: bool) -> wgpu::Texture {
        let (w, h) = if active {
            ((TILE_SIZE * BATCH_TILES_WET) as u32, 320u32)
        } else {
            (1u32, 1u32)
        };
        device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some(if active {
                "ink-brush-wet-padded-1024x320"
            } else {
                "ink-brush-wet-padded-dummy"
            }),
            size: wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::STORAGE_BINDING | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        })
    }

    fn ensure_post_scratch_1024(&mut self, device: &wgpu::Device) {
        if self.post_scratch_is_1024 {
            return;
        }
        let new_tex = Self::alloc_post_scratch(device, true);
        let new_view = new_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let old_tex = std::mem::replace(&mut self.post_scratch_tex, new_tex);
        old_tex.destroy();
        self.post_scratch_view = new_view;
        self.post_scratch_is_1024 = true;
        self.post_scratch_gen = self.post_scratch_gen.saturating_add(1);
        self.dab_compute_res_gen = self.dab_compute_res_gen.wrapping_add(1);
        self.cached_dab_compute_bgs = [None, None];
        self.cached_post_bg = None;
        self.cached_wet_v_bg = None;
    }

    fn ensure_wet_padded_tex(&mut self, device: &wgpu::Device) {
        if self.wet_padded_allocated {
            return;
        }
        let new_tex = Self::alloc_wet_padded(device, true);
        let new_view = new_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let old_tex = std::mem::replace(&mut self.wet_padded_tex, new_tex);
        old_tex.destroy();
        self.wet_padded_view = new_view;
        self.wet_padded_allocated = true;
        self.wet_padded_gen = self.wet_padded_gen.saturating_add(1);
        self.cached_wet_h_bg = None;
        self.cached_wet_v_bg = None;
    }

    fn ensure_batch_uniform_buf(
        device: &wgpu::Device,
        buf: &mut wgpu::Buffer,
        cap_batches: &mut usize,
        needed_batches: usize,
        batch_bytes: u64,
        label: &str,
    ) -> bool {
        if needed_batches <= *cap_batches {
            return false;
        }
        let new_cap = needed_batches.next_power_of_two().max(16);
        let old = std::mem::replace(
            buf,
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: new_cap as u64 * batch_bytes,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
        );
        old.destroy();
        *cap_batches = new_cap;
        true
    }

    /// Encodes the programmable compute rasterizer for 1..=2 dab streams into `encoder`.
    ///
    /// Batches up to 16 tiles (`4×4` in `1024×1024` `post_scratch_tex`) per ComputePass using
    /// purely 2D workgroups (zero `wid.z`, avoiding Intel Iris Xe cold shader-cache bugs), cutting
    /// ComputePass + barrier overhead and `ID3D12CommandAllocator` bloat by up to 16×!
    /// Instance data must already be in `dab_instance_buf`.
    fn encode_compute_streams(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        streams: &[ComputeStreamReq<'_>],
    ) {
        let total_batches: usize = streams
            .iter()
            .map(|s| s.jobs.len().div_ceil(BATCH_TILES_16))
            .sum();
        if total_batches == 0 {
            return;
        }
        if streams.iter().any(|s| s.jobs.len() >= 2) {
            self.ensure_post_scratch_1024(device);
        }

        if Self::ensure_batch_uniform_buf(
            device,
            &mut self.dab_compute_uniform_buf,
            &mut self.dab_compute_uniform_cap,
            total_batches,
            DAB_COMPUTE_BATCH_BYTES,
            "ink-brush-dab-compute-uniforms",
        ) {
            self.dab_compute_res_gen = self.dab_compute_res_gen.wrapping_add(1);
        }
        let mut stream_info = [(0u32, 1u32, [1.0f32, 1.0f32]); 2];
        for (si, st) in streams.iter().enumerate().take(2) {
            stream_info[si] = self.ensure_dab_compute_bg(device, queue, st.is_primary, st.brush);
        }

        let elem_sz = std::mem::size_of::<DabComputeUniforms>();
        let mut inactive = DabComputeUniforms::zeroed();
        inactive.range = [-1, 0, -1, 0];
        let inactive_bytes = bytemuck::bytes_of(&inactive);

        let mut ubytes = std::mem::take(&mut self.uniform_bytes_scratch);
        ubytes.clear();
        ubytes.resize(total_batches * DAB_COMPUTE_BATCH_BYTES as usize, 0);
        let mut b_idx = 0usize;
        for (si, st) in streams.iter().enumerate() {
            let (tip_mode, tip_layers, paper_size) = stream_info[si];
            for chunk in st.jobs.chunks(BATCH_TILES_16) {
                let batch_base = b_idx * DAB_COMPUTE_BATCH_BYTES as usize;
                for (k, &(coord, slot, is_new, start, count)) in chunk.iter().enumerate() {
                    let u = self.build_dab_compute_uniforms(
                        st.brush,
                        [
                            (coord.tx * TILE_SIZE as i32) as f32,
                            (coord.ty * TILE_SIZE as i32) as f32,
                        ],
                        tip_mode,
                        tip_layers,
                        paper_size,
                        st.allow_per_dab_paper,
                        st.blend_code,
                        if is_new { -1 } else { slot as i32 },
                        start,
                        count,
                    );
                    let off = batch_base + k * elem_sz;
                    ubytes[off..off + elem_sz].copy_from_slice(bytemuck::bytes_of(&u));
                }
                for k in chunk.len()..BATCH_TILES_16 {
                    let off = batch_base + k * elem_sz;
                    ubytes[off..off + elem_sz].copy_from_slice(inactive_bytes);
                }
                b_idx += 1;
            }
        }
        queue.write_buffer(&self.dab_compute_uniform_buf, 0, &ubytes);
        self.uniform_bytes_scratch = ubytes;

        let pipe = self
            .dab_compute_pipeline
            .get_or_init(|| Self::compile_dab_compute_pipeline(device, &self.dab_compute_bgl));
        let mut b_idx = 0usize;
        for st in streams {
            let bg = &self.cached_dab_compute_bgs[usize::from(!st.is_primary)]
                .as_ref()
                .expect("cached dab compute bind group")
                .1;
            let dst_pool = if st.is_primary {
                &self.primary_pool
            } else {
                &self.secondary_pool
            };
            for chunk in st.jobs.chunks(BATCH_TILES_16) {
                let dyn_off = (b_idx as u32) * (DAB_COMPUTE_BATCH_BYTES as u32);
                let cols = chunk.len().min(4) as u32;
                let rows = chunk.len().div_ceil(4) as u32;
                {
                    let mut cp = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some("ink-brush-dab-compute-batch"),
                        timestamp_writes: None,
                    });
                    cp.set_pipeline(pipe);
                    cp.set_bind_group(0, bg, &[dyn_off]);
                    cp.dispatch_workgroups(
                        cols * (TILE_SIZE / 16) as u32,
                        rows * (TILE_SIZE / 16) as u32,
                        1,
                    );
                    DAB_COMPUTE_DISPATCHES
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                for (k, &(_, slot, _, _, _)) in chunk.iter().enumerate() {
                    let sx = ((k & 3) * TILE_SIZE) as u32;
                    let sy = ((k >> 2) * TILE_SIZE) as u32;
                    encoder.copy_texture_to_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture: &self.post_scratch_tex,
                            mip_level: 0,
                            origin: wgpu::Origin3d { x: sx, y: sy, z: 0 },
                            aspect: wgpu::TextureAspect::All,
                        },
                        dst_pool.copy_slot(slot),
                        wgpu::Extent3d {
                            width: TILE_SIZE as u32,
                            height: TILE_SIZE as u32,
                            depth_or_array_layers: 1,
                        },
                    );
                }
                b_idx += 1;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_dab_compute_uniforms(
        &self,
        brush: &NativeBrushConfig,
        tile_origin_doc: [f32; 2],
        tip_mode: u32,
        tip_layers: u32,
        paper_size: [f32; 2],
        allow_per_dab_paper: bool,
        blend_mode: u32,
        dst_slot: i32,
        dab_start: u32,
        dab_count: u32,
    ) -> DabComputeUniforms {
        let apply_per_dab = allow_per_dab_paper
            && brush.paper_texture_apply_each_plot
            && brush.effective_grain_strength() > 0.001;
        DabComputeUniforms {
            tile_origin_doc,
            doc_size: [self.doc_width as f32, self.doc_height as f32],
            paper_size,
            paper_offset_norm: [
                brush.paper_texture_offset_x / paper_size[0].max(1.0),
                brush.paper_texture_offset_y / paper_size[1].max(1.0),
            ],
            stroke_rand_offset: self.stroke_rand_offset,
            paper_scale: brush.paper_texture_scale.clamp(0.05, 10.0),
            paper_rot_rad: brush.paper_texture_rotate.to_radians(),
            paper_brightness: brush.paper_texture_brightness,
            paper_contrast: brush.paper_texture_contrast,
            _pad0: 0.0,
            _pad1: 0.0,
            flags0: [
                tip_mode,
                u32::from(brush.is_color_tip),
                u32::from(brush.is_dual_tone_tip),
                brush.raster_anti_alias() as u32,
            ],
            flags1: [
                u32::from(apply_per_dab),
                brush.paper_texture_mode.as_u32(),
                brush.grain_mapping_mode.as_u32(),
                u32::from(brush.paper_texture_invert),
            ],
            flags2: [
                u32::from(brush.emphasize_density),
                tip_layers.max(1),
                u32::from(self.mono_1bit),
                blend_mode,
            ],
            range: [dst_slot, dab_start as i32, dab_count as i32, 0],
        }
    }

    fn ensure_uniform_buf(
        device: &wgpu::Device,
        buf: &mut wgpu::Buffer,
        cap: &mut usize,
        needed: usize,
        label: &str,
    ) -> bool {
        if needed <= *cap {
            return false;
        }
        let new_cap = needed.next_power_of_two().max(64);
        *buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: new_cap as u64 * UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM
                | wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        *cap = new_cap;
        true
    }

    /// Resolves tip + paper textures ONCE and looks up (or caches) `dab_bg` keyed by
    /// `(dab_uniform_buf_gen, tip_arr.id, paper.id)` so consecutive stamps & predicted-head draws
    /// incur zero `BindGroup` allocations!
    fn resolve_and_cache_dab_bg(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        brush: &NativeBrushConfig,
    ) -> (usize, u32, u32, [f32; 2]) {
        self.resolve_and_cache_dab_bg_protected(device, queue, brush, None)
    }

    fn resolve_and_cache_dab_bg_protected(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        brush: &NativeBrushConfig,
        protect_slot: Option<usize>,
    ) -> (usize, u32, u32, [f32; 2]) {
        let (is_tex, tip_arr, paper) = self.tip_cache.resolve_tip_and_paper(
            device,
            queue,
            brush.tip_key.as_deref(),
            &brush.sub_tip_keys,
            brush.paper_texture_key.as_deref(),
            brush.surface_texture_id.as_deref(),
        );
        let tip_mode = if !is_tex {
            0u32
        } else {
            tip_arr.tip_mode()
        };
        let key = (self.dab_uniform_buf_gen, tip_arr.id, paper.id);
        let tip_layers = tip_arr.layer_count;
        let paper_size = [paper.width as f32, paper.height as f32];

        for (idx, slot) in self.cached_dab_bgs.iter().enumerate() {
            if let Some((k, _)) = slot {
                if *k == key {
                    return (idx, tip_mode, tip_layers, paper_size);
                }
            }
        }

        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-brush-dab-bg"),
            layout: &self.dab_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &self.dab_uniform_buf,
                        offset: 0,
                        size: wgpu::BufferSize::new(std::mem::size_of::<DabPassUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&tip_arr.view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&self.tip_sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(&paper.view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::Sampler(&self.paper_sampler),
                },
            ],
        });

        let dst_idx = if self.cached_dab_bgs[0].is_none() && protect_slot != Some(0) {
            0
        } else if self.cached_dab_bgs[1].is_none() && protect_slot != Some(1) {
            1
        } else if let Some(p) = protect_slot {
            p ^ 1
        } else {
            let i = self.dab_bg_next_evict;
            self.dab_bg_next_evict ^= 1;
            i
        };
        self.cached_dab_bgs[dst_idx] = Some((key, bg));
        (dst_idx, tip_mode, tip_layers, paper_size)
    }

    fn build_dab_uniforms(
        &self,
        brush: &NativeBrushConfig,
        tile_origin_doc: [f32; 2],
        tip_mode: u32,
        tip_layers: u32,
        paper_size: [f32; 2],
        allow_per_dab_paper: bool,
    ) -> DabPassUniforms {
        let apply_per_dab = allow_per_dab_paper
            && brush.paper_texture_apply_each_plot
            && brush.effective_grain_strength() > 0.001;
        DabPassUniforms {
            tile_origin_doc,
            doc_size: [self.doc_width as f32, self.doc_height as f32],
            viewport_size_phys: [1.0, 1.0],
            pan_css: [0.0, 0.0],
            zoom: 1.0,
            rotation_rad: 0.0,
            flip: [1.0, 1.0],
            dpr: 1.0,
            paper_scale: brush.paper_texture_scale.clamp(0.05, 10.0),
            paper_rot_rad: brush.paper_texture_rotate.to_radians(),
            paper_brightness: brush.paper_texture_brightness,
            paper_contrast: brush.paper_texture_contrast,
            _pad0: 0.0,
            paper_size,
            paper_offset_norm: [
                brush.paper_texture_offset_x / paper_size[0].max(1.0),
                brush.paper_texture_offset_y / paper_size[1].max(1.0),
            ],
            stroke_rand_offset: self.stroke_rand_offset,
            flags0: [
                tip_mode,
                u32::from(brush.is_color_tip),
                u32::from(brush.is_dual_tone_tip),
                brush.raster_anti_alias() as u32,
            ],
            flags1: [
                u32::from(apply_per_dab),
                brush.paper_texture_mode.as_u32(),
                brush.grain_mapping_mode.as_u32(),
                u32::from(brush.paper_texture_invert),
            ],
            flags2: [
                u32::from(brush.emphasize_density),
                tip_layers.max(1),
                u32::from(self.mono_1bit),
                0,
            ],
        }
    }

    fn stamp_stream_into_pool(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        is_primary: bool,
        brush: &NativeBrushConfig,
        dabs: &[GpuBrushDab],
        allow_per_dab_paper: bool,
    ) -> Vec<TileCoord> {
        let budget = self.stamp_pair_budget(device);
        let ranges = self.split_dabs_by_pair_budget(dabs, budget);
        if ranges.len() > 1 {
            let mut touched = Vec::new();
            for r in ranges {
                touched.extend(self.stamp_stream_into_pool(
                    device,
                    queue,
                    is_primary,
                    brush,
                    &dabs[r],
                    allow_per_dab_paper,
                ));
            }
            return touched;
        }
        // 1-2. Bin dabs into overlapping 256×256 tiles, allocate slots, flatten instances
        let mut flat_instances: Vec<GpuBrushDab> = Vec::with_capacity(dabs.len() * 2);
        let (tile_jobs, newly_touched) =
            self.bin_and_alloc_stream(device, is_primary, dabs, &mut flat_instances);
        if tile_jobs.is_empty() {
            return newly_touched;
        }

        // 3. Upload flattened instance buffer & stamp via programmable compute (Darken/Compare/Opacity-cap)
        //    or hardware instanced render pass (uncapped Normal fast-path).
        self.ensure_instance_buf(device, flat_instances.len());
        queue.write_buffer(&self.dab_instance_buf, 0, bytemuck::cast_slice(&flat_instances));

        let use_compute = brush.blend_tips_mode != CspBlendTipsMode::Normal
            || dabs.iter().any(|d| d.extra[0].abs() < 0.999);

        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-brush-stamp-encoder"),
        });

        if use_compute {
            let blend_code = match brush.blend_tips_mode {
                CspBlendTipsMode::Normal => 0u32,
                CspBlendTipsMode::Darken => 1u32,
                CspBlendTipsMode::Compare => 2u32,
            };
            let streams = [ComputeStreamReq {
                is_primary,
                brush,
                jobs: &tile_jobs,
                blend_code,
                allow_per_dab_paper,
            }];
            self.encode_compute_streams(device, queue, &mut encoder, &streams);
        } else {
            if Self::ensure_uniform_buf(
                device,
                &mut self.dab_uniform_buf,
                &mut self.dab_uniform_cap,
                tile_jobs.len(),
                "ink-brush-dab-uniforms",
            ) {
                self.dab_uniform_buf_gen = self.dab_uniform_buf_gen.saturating_add(1);
                self.cached_dab_bgs = [None, None];
            }
            let (dab_bg_slot, tip_mode, tip_layers, paper_size) =
                self.resolve_and_cache_dab_bg(device, queue, brush);

            let mut uniform_bytes = vec![0u8; tile_jobs.len() * UNIFORM_STRIDE as usize];
            for (i, (coord, _, _, _, _)) in tile_jobs.iter().enumerate() {
                let u = self.build_dab_uniforms(
                    brush,
                    [
                        (coord.tx * TILE_SIZE as i32) as f32,
                        (coord.ty * TILE_SIZE as i32) as f32,
                    ],
                    tip_mode,
                    tip_layers,
                    paper_size,
                    allow_per_dab_paper,
                );
                let off = i * UNIFORM_STRIDE as usize;
                let src = bytemuck::bytes_of(&u);
                uniform_bytes[off..off + src.len()].copy_from_slice(src);
            }
            queue.write_buffer(&self.dab_uniform_buf, 0, &uniform_bytes);

            let dab_pipes = self
                .dab_pipelines
                .get_or_init(|| Self::compile_dab_pipelines(device, &self.dab_bgl, self.viewport_format));
            let dab_bg = &self.cached_dab_bgs[dab_bg_slot]
                .as_ref()
                .expect("cached dab_bg")
                .1;
            let mut rp_in_enc = 0usize;
            for (i, &(_, slot, is_new, start, count)) in tile_jobs.iter().enumerate() {
                if rp_in_enc >= MAX_HW_RENDER_PASSES_PER_ENCODER {
                    queue.submit(Some(encoder.finish()));
                    encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("ink-brush-stamp-encoder-chunk"),
                    });
                    rp_in_enc = 0;
                }
                let dyn_off = (i as u32) * (UNIFORM_STRIDE as u32);
                let target_view = if is_primary {
                    self.primary_pool.slice_view(slot)
                } else {
                    self.secondary_pool.slice_view(slot)
                };
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("ink-brush-tile-stamp"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: target_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: if is_new {
                                wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                            } else {
                                wgpu::LoadOp::Load
                            },
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(&dab_pipes.tile_normal);
                rp.set_bind_group(0, dab_bg, &[dyn_off]);
                rp.set_vertex_buffer(0, self.dab_instance_buf.slice(..));
                rp.draw(0..6, start..(start + count));
                rp_in_enc += 1;
            }
        }

        queue.submit(Some(encoder.finish()));
        newly_touched
    }

    /// Runs Dual Brush combine, Per-Stroke Paper Grain (`applyEachPlot == false`), and
    /// 2-Pass Seamless Watercolor Wet Edge strictly on dirty tiles touched since last update.
    fn refresh_resolved_tiles(&mut self, device: &wgpu::Device, queue: &wgpu::Queue) {
        if self.dirty_post_tiles.is_empty() {
            return;
        }
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-brush-post-encoder"),
        });
        self.encode_refresh_resolved_tiles(device, queue, &mut encoder);
        queue.submit(Some(encoder.finish()));
    }

    /// Encodes Dual Brush combine, Per-Stroke Paper Grain, and 2-Pass Seamless Watercolor Wet Edge
    /// directly into the caller's `CommandEncoder` (allowing `stamp_dabs` to issue ONE `queue.submit`!).
    fn encode_refresh_resolved_tiles(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
    ) {
        let dirty: Vec<TileCoord> = self.dirty_post_tiles.drain().collect();
        if dirty.is_empty() {
            return;
        }

        let dual_enabled = self.active_brush.is_dual_brush_active();
        let dual_mode = self
            .active_brush
            .dual_brush_config
            .as_ref()
            .map(|d| d.combine_mode.as_u32() as i32)
            .unwrap_or(0);
        let dual_blends_color = self
            .active_brush
            .dual_brush_config
            .as_ref()
            .is_some_and(|d| d.blend_color);
        let dual_paper = if dual_enabled {
            self.active_brush
                .build_secondary_brush_config()
                .filter(|b| b.effective_grain_strength() > 0.001 && !b.paper_texture_apply_each_plot)
        } else {
            None
        };
        let apply_stroke_paper = self.active_brush.effective_grain_strength() > 0.001
            && !self.active_brush.paper_texture_apply_each_plot;
        let wet_active = self.active_brush.wet_edge > 0.01;
        let need_mid = dual_enabled || apply_stroke_paper;

        // Step A: Dual Combine & Per-Stroke Paper Grain into `mid_pool` (or directly `resolved_pool` if no wet edge)
        if need_mid {
            let post_batches = dirty.len().div_ceil(BATCH_TILES_16);
            if dirty.len() >= 2 {
                self.ensure_post_scratch_1024(device);
            }
            if Self::ensure_batch_uniform_buf(
                device,
                &mut self.post_uniform_buf,
                &mut self.post_uniform_cap,
                post_batches,
                POST_BATCH_BYTES,
                "ink-brush-post-uniforms",
            ) {
                self.post_uniform_gen = self.post_uniform_gen.saturating_add(1);
                self.cached_post_bg = None;
            }

            // Pre-reserve destination pool ONCE to avoid cascading 4→8→16→…→512 reallocations!
            let new_dst_count = {
                let dst_pool = if wet_active {
                    &self.mid_pool
                } else {
                    &self.resolved_pool
                };
                dirty
                    .iter()
                    .filter(|c| dst_pool.get_slot(c).is_none())
                    .count() as u32
            };
            if new_dst_count > 0 {
                if wet_active {
                    self.mid_pool.reserve_new_tiles(device, new_dst_count);
                } else {
                    self.resolved_pool
                        .reserve_new_tiles(device, new_dst_count);
                }
            }

            // Allocate destination slots first so Texture2DArray capacity is finalized before bind group
            let mut post_jobs: Vec<(TileCoord, i32, i32, u32)> = Vec::with_capacity(dirty.len());
            for &coord in &dirty {
                let p_slot = self.primary_pool.get_slot(&coord).map(|s| s as i32).unwrap_or(-1);
                let s_slot = self.secondary_pool.get_slot(&coord).map(|s| s as i32).unwrap_or(-1);
                let dst = if wet_active {
                    self.mid_pool.get_or_alloc(device, coord)
                } else {
                    self.resolved_pool.get_or_alloc(device, coord)
                };
                if let Some((dst_slot, _)) = dst {
                    post_jobs.push((coord, p_slot, s_slot, dst_slot));
                }
            }

            let (paper_size, paper_id) = {
                let p = self.tip_cache.resolve_paper_texture(
                    device,
                    queue,
                    self.active_brush.paper_texture_key.as_deref(),
                    self.active_brush.surface_texture_id.as_deref(),
                );
                ([p.width as f32, p.height as f32], p.id)
            };
            let (dual_paper_size, dual_paper_id) = {
                let key = dual_paper.as_ref().and_then(|b| b.paper_texture_key.as_deref());
                let p = self.tip_cache.resolve_paper_texture(device, queue, key, None);
                ([p.width as f32, p.height as f32], p.id)
            };

            let elem_sz = std::mem::size_of::<StrokePostUniforms>();
            let mut inactive = StrokePostUniforms::zeroed();
            inactive.extra_flags[3] = 1;
            let inactive_bytes = bytemuck::bytes_of(&inactive);

            let num_batches = post_jobs.len().div_ceil(BATCH_TILES_16);
            let mut ubytes = std::mem::take(&mut self.uniform_bytes_scratch);
            ubytes.clear();
            ubytes.resize(num_batches * POST_BATCH_BYTES as usize, 0u8);
            for (b_idx, chunk) in post_jobs.chunks(BATCH_TILES_16).enumerate() {
                let batch_base = b_idx * POST_BATCH_BYTES as usize;
                for (k, &(coord, p_slot, s_slot, _)) in chunk.iter().enumerate() {
                    let u = StrokePostUniforms {
                        tile_origin_doc: [
                            (coord.tx * TILE_SIZE as i32) as f32,
                            (coord.ty * TILE_SIZE as i32) as f32,
                        ],
                        stroke_origin_doc: self.frozen_stroke_origin_doc,
                        paper_size,
                        paper_offset_norm: [
                            self.active_brush.paper_texture_offset_x / paper_size[0].max(1.0),
                            self.active_brush.paper_texture_offset_y / paper_size[1].max(1.0),
                        ],
                        stroke_rand_offset: self.stroke_rand_offset,
                        paper_scale: self.active_brush.paper_texture_scale.clamp(0.05, 10.0),
                        paper_rot_rad: self.active_brush.paper_texture_rotate.to_radians(),
                        paper_brightness: self.active_brush.paper_texture_brightness,
                        paper_contrast: self.active_brush.paper_texture_contrast,
                        grain_strength: self.active_brush.effective_grain_strength(),
                        avg_pressure: self.avg_pressure,
                        stroke_angle_rad: if self.has_frozen_stroke_angle {
                            self.frozen_stroke_angle_rad
                        } else {
                            self.last_stroke_angle_rad
                        },
                        _pad0: 0.0,
                        _pad1: 0.0,
                        _pad2: 0.0,
                        dual_paper0: dual_paper.as_ref().map_or([1.0; 4], |b| {
                            [
                                dual_paper_size[0],
                                dual_paper_size[1],
                                b.paper_texture_scale.clamp(0.05, 10.0),
                                b.paper_texture_rotate.to_radians(),
                            ]
                        }),
                        dual_paper1: dual_paper.as_ref().map_or([0.0; 4], |b| {
                            [
                                b.paper_texture_brightness,
                                b.paper_texture_contrast,
                                b.effective_grain_strength(),
                                0.0,
                            ]
                        }),
                        dual_paper_flags: dual_paper.as_ref().map_or([0; 4], |b| {
                            [
                                1,
                                b.paper_texture_mode.as_u32(),
                                b.grain_mapping_mode.as_u32(),
                                u32::from(b.paper_texture_invert)
                                    | u32::from(b.emphasize_density) << 1,
                            ]
                        }),
                        slots: [p_slot, s_slot, i32::from(dual_enabled), dual_mode],
                        paper_flags: [
                            if apply_stroke_paper && self.active_brush.csp_rules {
                                2
                            } else {
                                u32::from(apply_stroke_paper)
                            },
                            self.active_brush.paper_texture_mode.as_u32(),
                            self.active_brush.grain_mapping_mode.as_u32(),
                            u32::from(self.active_brush.paper_texture_invert),
                        ],
                        extra_flags: [
                            u32::from(self.active_brush.emphasize_density),
                            u32::from(self.mono_1bit),
                            u32::from(dual_blends_color),
                            0,
                        ],
                    };
                    let off = batch_base + k * elem_sz;
                    ubytes[off..off + elem_sz].copy_from_slice(bytemuck::bytes_of(&u));
                }
                for k in chunk.len()..BATCH_TILES_16 {
                    let off = batch_base + k * elem_sz;
                    ubytes[off..off + elem_sz].copy_from_slice(inactive_bytes);
                }
            }
            queue.write_buffer(&self.post_uniform_buf, 0, &ubytes);
            self.uniform_bytes_scratch = ubytes;

            let bg_key = (
                self.post_uniform_gen,
                self.primary_pool.gen,
                self.secondary_pool.gen,
                paper_id,
                dual_paper_id,
                self.post_scratch_gen,
            );
            if !matches!(&self.cached_post_bg, Some((k, _)) if *k == bg_key) {
                let dual_paper_view = self
                    .tip_cache
                    .resolve_paper_texture(
                        device,
                        queue,
                        dual_paper.as_ref().and_then(|b| b.paper_texture_key.as_deref()),
                        None,
                    )
                    .view
                    .clone();
                let paper = self.tip_cache.resolve_paper_texture(
                    device,
                    queue,
                    self.active_brush.paper_texture_key.as_deref(),
                    self.active_brush.surface_texture_id.as_deref(),
                );
                let primary_views = self.primary_pool.page_views(&self.pool_dummy_page_view);
                let secondary_views = self.secondary_pool.page_views(&self.pool_dummy_page_view);
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("ink-brush-post-bg"),
                    layout: &self.post_bgl,
                    entries: &stroke_pages::with_extra_page_views(stroke_pages::with_extra_page_views(vec![
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &self.post_uniform_buf,
                                offset: 0,
                                size: wgpu::BufferSize::new(POST_BATCH_BYTES),
                            }),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::TextureView(primary_views[0]),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::TextureView(secondary_views[0]),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: wgpu::BindingResource::TextureView(&paper.view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 4,
                            resource: wgpu::BindingResource::Sampler(&self.paper_sampler),
                        },
                        wgpu::BindGroupEntry {
                            binding: 5,
                            resource: wgpu::BindingResource::TextureView(&self.post_scratch_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 6,
                            resource: wgpu::BindingResource::TextureView(&dual_paper_view),
                        },
                    ], 1, 16, &primary_views), 2, 32, &secondary_views),
                });
                self.cached_post_bg = Some((bg_key, bg));
            }
            let post_bg = &self.cached_post_bg.as_ref().expect("cached post_bg").1;

            let dst_pool = if wet_active {
                &self.mid_pool
            } else {
                &self.resolved_pool
            };
            let post_pipe = self
                .post_pipeline
                .get_or_init(|| Self::compile_post_pipeline(device, &self.post_bgl));
            for (b_idx, chunk) in post_jobs.chunks(BATCH_TILES_16).enumerate() {
                let dyn_off = (b_idx as u32) * (POST_BATCH_BYTES as u32);
                let cols = chunk.len().min(4) as u32;
                let rows = chunk.len().div_ceil(4) as u32;
                {
                    let mut cp = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some("ink-brush-post-pass-batch"),
                        timestamp_writes: None,
                    });
                    cp.set_pipeline(post_pipe);
                    cp.set_bind_group(0, post_bg, &[dyn_off]);
                    cp.dispatch_workgroups(cols * 16, rows * 16, 1);
                    DAB_COMPUTE_DISPATCHES
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                for (k, &(_, _, _, dst_slot)) in chunk.iter().enumerate() {
                    let sx = ((k & 3) * TILE_SIZE) as u32;
                    let sy = ((k >> 2) * TILE_SIZE) as u32;
                    encoder.copy_texture_to_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture: &self.post_scratch_tex,
                            mip_level: 0,
                            origin: wgpu::Origin3d { x: sx, y: sy, z: 0 },
                            aspect: wgpu::TextureAspect::All,
                        },
                        dst_pool.copy_slot(dst_slot),
                        wgpu::Extent3d {
                            width: TILE_SIZE as u32,
                            height: TILE_SIZE as u32,
                            depth_or_array_layers: 1,
                        },
                    );
                }
            }
        }

        // Step B: 2-Pass Seamless Watercolor Wet Edge over dirty tiles + existing 8-neighbors
        // Batched up to 4 tiles per pass in `1024×320` padded scratch with SLM strip loading!
        if wet_active {
            let mut wet_set: HashSet<TileCoord> = HashSet::with_capacity(dirty.len() * 2);
            for &c in &dirty {
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        let nb = TileCoord::new(c.tx + dx, c.ty + dy);
                        let exists = if need_mid {
                            self.mid_pool.get_slot(&nb).is_some()
                        } else {
                            self.primary_pool.get_slot(&nb).is_some()
                        };
                        if exists {
                            wet_set.insert(nb);
                        }
                    }
                }
            }

            let wet_coords: Vec<TileCoord> = wet_set.into_iter().collect();
            if !wet_coords.is_empty() {
                self.ensure_wet_padded_tex(device);
                if wet_coords.len() >= 2 {
                    self.ensure_post_scratch_1024(device);
                }
                let wet_batches = wet_coords.len().div_ceil(BATCH_TILES_WET);
                if Self::ensure_batch_uniform_buf(
                    device,
                    &mut self.wet_uniform_buf,
                    &mut self.wet_uniform_cap,
                    wet_batches,
                    WET_BATCH_BYTES,
                    "ink-brush-wet-uniforms",
                ) {
                    self.wet_uniform_gen = self.wet_uniform_gen.saturating_add(1);
                    self.cached_wet_h_bg = None;
                    self.cached_wet_v_bg = None;
                }

                let new_wet_count = wet_coords
                    .iter()
                    .filter(|c| self.resolved_pool.get_slot(c).is_none())
                    .count() as u32;
                if new_wet_count > 0 {
                    self.resolved_pool
                        .reserve_new_tiles(device, new_wet_count);
                }

                let mut wet_jobs: Vec<(TileCoord, u32)> = Vec::with_capacity(wet_coords.len());
                for &coord in &wet_coords {
                    if let Some((dst_slot, _)) =
                        self.resolved_pool.get_or_alloc(device, coord)
                    {
                        wet_jobs.push((coord, dst_slot));
                    }
                }

                let radius_px = (self.active_brush.wet_edge_radius.round() as i32).clamp(1, 30);
                let elem_sz = std::mem::size_of::<WetEdgeUniforms>();
                let mut inactive = WetEdgeUniforms::zeroed();
                inactive.n2[2] = 1;
                let inactive_bytes = bytemuck::bytes_of(&inactive);

                let num_batches = wet_jobs.len().div_ceil(BATCH_TILES_WET);
                let mut ubytes = std::mem::take(&mut self.uniform_bytes_scratch);
                ubytes.clear();
                ubytes.resize(num_batches * WET_BATCH_BYTES as usize, 0u8);
                for (b_idx, chunk) in wet_jobs.chunks(BATCH_TILES_WET).enumerate() {
                    let batch_base = b_idx * WET_BATCH_BYTES as usize;
                    for (k, &(coord, _)) in chunk.iter().enumerate() {
                        let mut nb = [-1i32; 9];
                        for oy in -1..=1 {
                            for ox in -1..=1 {
                                let nc = TileCoord::new(coord.tx + ox, coord.ty + oy);
                                let s = if need_mid {
                                    self.mid_pool.get_slot(&nc)
                                } else {
                                    self.primary_pool.get_slot(&nc)
                                };
                                nb[((oy + 1) * 3 + (ox + 1)) as usize] =
                                    s.map(|v| v as i32).unwrap_or(-1);
                            }
                        }
                        let u = WetEdgeUniforms {
                            n0: [nb[0], nb[1], nb[2], nb[3]],
                            n1: [nb[4], nb[5], nb[6], nb[7]],
                            n2: [nb[8], radius_px, 0, 0],
                            params: [
                                self.active_brush.wet_edge.clamp(0.0, 1.0),
                                radius_px as f32,
                                self.active_brush.wet_edge_alpha_power.clamp(0.0, 4.0),
                                self.active_brush.wet_edge_value_power.clamp(0.0, 4.0),
                            ],
                        };
                        let off = batch_base + k * elem_sz;
                        ubytes[off..off + elem_sz].copy_from_slice(bytemuck::bytes_of(&u));
                    }
                    for k in chunk.len()..BATCH_TILES_WET {
                        let off = batch_base + k * elem_sz;
                        ubytes[off..off + elem_sz].copy_from_slice(inactive_bytes);
                    }
                }
                queue.write_buffer(&self.wet_uniform_buf, 0, &ubytes);
                self.uniform_bytes_scratch = ubytes;

                let (src_pool_views, src_pool_gen) = if need_mid {
                    (self.mid_pool.page_views(&self.pool_dummy_page_view), self.mid_pool.gen)
                } else {
                    (self.primary_pool.page_views(&self.pool_dummy_page_view), self.primary_pool.gen)
                };

                let h_key = (self.wet_uniform_gen, need_mid, src_pool_gen, self.wet_padded_gen);
                if !matches!(&self.cached_wet_h_bg, Some((k, _)) if *k == h_key) {
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("ink-brush-wet-h-bg"),
                        layout: &self.wet_bgl,
                        entries: &stroke_pages::with_extra_page_views(vec![
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &self.wet_uniform_buf,
                                    offset: 0,
                                    size: wgpu::BufferSize::new(WET_BATCH_BYTES),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::TextureView(src_pool_views[0]),
                            },
                            wgpu::BindGroupEntry {
                                binding: 2,
                                resource: wgpu::BindingResource::TextureView(&self.wet_dummy_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 3,
                                resource: wgpu::BindingResource::TextureView(&self.wet_padded_view),
                            },
                        ], 1, 16, &src_pool_views),
                    });
                    self.cached_wet_h_bg = Some((h_key, bg));
                }

                let v_key = (
                    self.wet_uniform_gen,
                    need_mid,
                    src_pool_gen,
                    self.wet_padded_gen,
                    self.post_scratch_gen,
                );
                if !matches!(&self.cached_wet_v_bg, Some((k, _)) if *k == v_key) {
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("ink-brush-wet-v-bg"),
                        layout: &self.wet_bgl,
                        entries: &stroke_pages::with_extra_page_views(vec![
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &self.wet_uniform_buf,
                                    offset: 0,
                                    size: wgpu::BufferSize::new(WET_BATCH_BYTES),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::TextureView(src_pool_views[0]),
                            },
                            wgpu::BindGroupEntry {
                                binding: 2,
                                resource: wgpu::BindingResource::TextureView(&self.wet_padded_view),
                            },
                            wgpu::BindGroupEntry {
                                binding: 3,
                                resource: wgpu::BindingResource::TextureView(
                                    &self.post_scratch_view,
                                ),
                            },
                        ], 1, 16, &src_pool_views),
                    });
                    self.cached_wet_v_bg = Some((v_key, bg));
                }

                let wet_h_bg = &self.cached_wet_h_bg.as_ref().expect("cached wet_h_bg").1;
                let wet_v_bg = &self.cached_wet_v_bg.as_ref().expect("cached wet_v_bg").1;
                let wet_pipes = self
                    .wet_pipelines
                    .get_or_init(|| Self::compile_wet_pipelines(device, &self.wet_bgl));
                let horiz_wg_y = (256u32 + 2u32 * radius_px as u32).div_ceil(4);
                for (b_idx, chunk) in wet_jobs.chunks(BATCH_TILES_WET).enumerate() {
                    let dyn_off = (b_idx as u32) * (WET_BATCH_BYTES as u32);
                    let cols = chunk.len() as u32;
                    {
                        let mut cp = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("ink-brush-wet-horiz-batch"),
                            timestamp_writes: None,
                        });
                        cp.set_pipeline(&wet_pipes.horiz);
                        cp.set_bind_group(0, wet_h_bg, &[dyn_off]);
                        cp.dispatch_workgroups(cols * 4, horiz_wg_y, 1);
                        DAB_COMPUTE_DISPATCHES
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                    {
                        let mut cp = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("ink-brush-wet-vert-batch"),
                            timestamp_writes: None,
                        });
                        cp.set_pipeline(&wet_pipes.vert);
                        cp.set_bind_group(0, wet_v_bg, &[dyn_off]);
                        cp.dispatch_workgroups(cols * 64, 4, 1);
                        DAB_COMPUTE_DISPATCHES
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                    for (k, &(_, dst_slot)) in chunk.iter().enumerate() {
                        encoder.copy_texture_to_texture(
                            wgpu::TexelCopyTextureInfo {
                                texture: &self.post_scratch_tex,
                                mip_level: 0,
                                origin: wgpu::Origin3d {
                                    x: (k * TILE_SIZE) as u32,
                                    y: 0,
                                    z: 0,
                                },
                                aspect: wgpu::TextureAspect::All,
                            },
                            self.resolved_pool.copy_slot(dst_slot),
                            wgpu::Extent3d {
                                width: TILE_SIZE as u32,
                                height: TILE_SIZE as u32,
                                depth_or_array_layers: 1,
                            },
                        );
                    }
                }
            }
        }
    }

    /// Renders transient predicted-head [`GpuBrushDab`]s directly into `WgpuCompositor`'s
    /// viewport `live_stroke_surface` inside an active render pass (zero `#ink-predicted-canvas`!),
    /// clipped strictly to `scissor` (`[x, y, width, height]`) so predicted dabs can never bleed
    /// outside `update_scissor` and leave ghost trails.
    #[allow(clippy::too_many_arguments)]
    pub fn render_predicted_dabs_into_viewport(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        target_view: &wgpu::TextureView,
        predicted_dabs: &[GpuBrushDab],
        viewport_size_phys: [f32; 2],
        pan_css: [f32; 2],
        zoom: f32,
        rotation_rad: f32,
        flip: [f32; 2],
        dpr: f32,
        scissor: [u32; 4],
    ) {
        if !self.active || predicted_dabs.is_empty() || scissor[2] == 0 || scissor[3] == 0 {
            return;
        }
        self.ensure_instance_buf(device, predicted_dabs.len());
        queue.write_buffer(&self.dab_instance_buf, 0, bytemuck::cast_slice(predicted_dabs));

        let brush = self.active_brush.clone();
        let is_direct_replace = self.is_direct_replace_mode();
        let (dab_bg_slot, raw_tip_mode, tip_layers, paper_size) =
            self.resolve_and_cache_dab_bg(device, queue, &brush);
        // NaturalPaint uses bristle capsules rather than stamp tips (unless BristleHybrid),
        // so analytical SDF preview dabs cleanly match the brush radius & softness.
        let tip_mode = if !brush.is_natural_paint_brush()
            || brush.render_mode == crate::brush::BrushRenderMode::BristleHybrid
        {
            raw_tip_mode
        } else {
            0u32
        };

        let mut u = self.build_dab_uniforms(
            &brush,
            [0.0, 0.0],
            tip_mode,
            tip_layers,
            paper_size,
            !is_direct_replace,
        );
        u.viewport_size_phys = viewport_size_phys;
        u.pan_css = pan_css;
        u.zoom = zoom;
        u.rotation_rad = rotation_rad;
        u.flip = flip;
        u.dpr = dpr;
        queue.write_buffer(&self.dab_uniform_buf, 0, bytemuck::bytes_of(&u));

        let dab_bg = &self.cached_dab_bgs[dab_bg_slot]
            .as_ref()
            .expect("cached dab_bg")
            .1;

        let dab_pipes = self
            .dab_pipelines
            .get_or_init(|| Self::compile_dab_pipelines(device, &self.dab_bgl, self.viewport_format));
        let pipeline = if is_direct_replace {
            // Direct-replace LiveStroke already contains ActiveBase + stroke tiles;
            // overlay transient predicted head with Source-Over.
            &dab_pipes.viewport_normal
        } else if brush.is_color_tip
            || brush.is_dual_tone_tip
            || (brush.dynamics.color_jitter_enabled && brush.dynamics.color_jitter_per_dab)
        {
            // Multi-color / per-dab color-jitter brushes: paint predicted tip strictly behind
            // already-committed stroke pixels (DstOver) so overlapping tip never double-alpha pops
            // or corrupts committed colors via channel-wise Max.
            &dab_pipes.viewport_dst_over
        } else {
            // Uniform-color brushes: Max blend prevents double-alpha overlap popping over
            // already-committed semi-transparent stroke tiles at the brush tip!
            &dab_pipes.viewport_compare
        };

        let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-brush-predicted-head-pass"),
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
        rp.set_viewport(0.0, 0.0, viewport_size_phys[0], viewport_size_phys[1], 0.0, 1.0);
        rp.set_scissor_rect(scissor[0], scissor[1], scissor[2], scissor[3]);
        rp.set_pipeline(pipeline);
        rp.set_bind_group(0, dab_bg, &[0]);
        rp.set_vertex_buffer(0, self.dab_instance_buf.slice(..));
        rp.draw(0..6, 0..predicted_dabs.len() as u32);
    }

    /// Sub-millisecond GPU-to-GPU commit of all touched sparse stroke tiles directly into
    /// `GpuTilePool` LOD 0 tiles (plus single-submit packed RGBA8 readback for `SparseLayerGrid`
    /// & CoW Undo!).
    #[allow(clippy::too_many_arguments)]
    pub fn commit_to_layer_pool(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        gpu_pool: &mut GpuTilePool,
        doc_id: &str,
        layer_id: &str,
        layer_grid: &SparseLayerGrid,
        scratch: Option<&dyn ScratchBackend>,
        alpha_locked: bool,
        mono_layer: bool,
    ) -> Result<CommittedTileBatch, String> {
        self.commit_to_layer_pool_with_selection(
            device,
            queue,
            gpu_pool,
            doc_id,
            layer_id,
            layer_grid,
            scratch,
            alpha_locked,
            mono_layer,
            None,
        )
    }

    /// Sub-millisecond GPU-to-GPU commit honoring an active [`GpuSelectionOverlay`] `R8Unorm`
    /// sparse selection mask directly inside the commit compute shader!
    #[allow(clippy::too_many_arguments)]
    pub fn commit_to_layer_pool_with_selection(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        gpu_pool: &mut GpuTilePool,
        doc_id: &str,
        layer_id: &str,
        layer_grid: &SparseLayerGrid,
        scratch: Option<&dyn ScratchBackend>,
        alpha_locked: bool,
        mono_layer: bool,
        selection: Option<&crate::selection::GpuSelectionOverlay>,
    ) -> Result<CommittedTileBatch, String> {
        #[cfg(target_arch = "wasm32")]
        {
            // Assign this call a commit id. The flag tells the engine whether any chunk
            // was actually submitted (the early returns below leave it false), so the
            // engine only defers Step B/C when a readback is genuinely in flight.
            self.wasm_last_commit_submitted = false;
            self.last_wasm_commit_id = self.wasm_commit_id_counter;
            self.wasm_commit_id_counter = self.wasm_commit_id_counter.wrapping_add(1);
        }
        if !self.active {
            return Ok(CommittedTileBatch {
                tiles: Vec::new(),
                dirty_rect: RectI32::empty(),
            });
        }

        // Flush any pending post-pass tiles before committing
        if self.use_resolved_output && !self.dirty_post_tiles.is_empty() {
            self.refresh_resolved_tiles(device, queue);
        }

        let mut jobs: Vec<(TileCoord, u32)> = if self.use_resolved_output {
            self.resolved_pool
                .coord_to_slot
                .iter()
                .map(|(&c, &s)| (c, s))
                .collect()
        } else {
            self.primary_pool
                .coord_to_slot
                .iter()
                .map(|(&c, &s)| (c, s))
                .collect()
        };
        jobs.sort_by_key(|(c, _)| (c.ty, c.tx));

        if jobs.is_empty() {
            return Ok(CommittedTileBatch {
                tiles: Vec::new(),
                dirty_rect: RectI32::empty(),
            });
        }

        // Chunk commits cleanly and pin every `base_slot` + `dst_slot` in the active chunk so no
        // two tiles in flight can EVER collide on a VRAM atlas slot. When spanning multiple chunks,
        // halve chunk size so 2 double-buffered staging buffers overlap GPU execution with CPU readback!
        let max_chunk_tiles = crate::gpu_sync::commit_chunk_tiles(
            device,
            gpu_pool.capacity() as usize,
            jobs.len(),
            TILE_SIZE * TILE_SIZE * 4,
        );
        let buf_tile_req = jobs.len().min(max_chunk_tiles);
        Self::ensure_batch_uniform_buf(
            device,
            &mut self.commit_uniform_buf,
            &mut self.commit_uniform_cap,
            buf_tile_req.div_ceil(BATCH_TILES_16),
            COMMIT_BATCH_BYTES,
            "ink-tile-commit-uniforms",
        );
        if buf_tile_req > self.commit_buf_tile_cap {
            let new_cap = buf_tile_req.next_power_of_two().max(32);
            let bytes = (new_cap * TILE_SIZE * TILE_SIZE * 4) as u64;
            let old_storage = std::mem::replace(
                &mut self.commit_rgba8_storage_buf,
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-tile-commit-rgba8-storage"),
                    size: bytes,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                }),
            );
            old_storage.destroy();
            let old_rbs = std::mem::replace(
                &mut self.commit_rgba8_readback_bufs,
                [
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("ink-tile-commit-rgba8-readback-0"),
                        size: bytes,
                        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("ink-tile-commit-rgba8-readback-1"),
                        size: bytes,
                        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                ],
            );
            for b in old_rbs {
                b.destroy();
            }
            self.commit_buf_tile_cap = new_cap;
        }

        let combine_code = self.active_brush.brush_combine_mode.as_u32();
        let is_eraser = u32::from(
            self.active_brush.is_eraser
                || self.active_brush.is_transparent_ink
                || self.active_brush.brush_combine_mode == CspBrushCombineMode::Clear,
        );
        let is_bg_eraser = u32::from(self.active_brush.is_bg_eraser);
        let mono_flag = u32::from(mono_layer);
        let brush_opacity = self.active_brush.opacity.clamp(0.0, 1.0);
        let bg_color = self.active_brush.bg_color;
        let pigment = if mono_layer { 0.0 } else { self.active_brush.stroke_pigment_strength() };

        let active_sel = selection.filter(|s| s.is_active());
        let sel_default_u8 = active_sel
            .map(|s| (s.default_alpha_f32() * 255.0).round().clamp(0.0, 255.0) as u32)
            .unwrap_or(255u32);
        let sel_atlas_view = active_sel
            .map(|s| s.atlas_view())
            .unwrap_or(&self.commit_dummy_sel_view);

        let stroke_views = if self.use_resolved_output {
            self.resolved_pool.page_views(&self.pool_dummy_page_view)
        } else {
            self.primary_pool.page_views(&self.pool_dummy_page_view)
        };

        let tile_bytes = TILE_SIZE * TILE_SIZE * 4;
        #[cfg(not(target_arch = "wasm32"))]
        let mut tiles = Vec::with_capacity(jobs.len());
        #[cfg(target_arch = "wasm32")]
        let tiles: Vec<(TileCoord, Vec<u8>, u64)> = Vec::new();
        // Large commits (e.g. filling a whole manga page) compact uniform tiles to their single
        // RGBA8 pixel while reading back, so the batch never holds hundreds of 256 KiB buffers.
        let compact_solid_tiles = jobs.len() > 2 * crate::gpu_sync::MAX_COMMIT_CHUNK_TILES;
        let mut dirty_rect = RectI32::empty();

        #[cfg(not(target_arch = "wasm32"))]
        struct InFlightStampCommit {
            rb_idx: usize,
            sub_idx: wgpu::SubmissionIndex,
            total_readback_bytes: u64,
            rx: std::sync::mpsc::Receiver<Result<(), wgpu::BufferAsyncError>>,
            resolved_jobs: Vec<(TileCoord, i32, u32, u32, u64)>,
            chunk_pins: Vec<u32>,
        }

        #[cfg(not(target_arch = "wasm32"))]
        let drain_in_flight = |readback_bufs: &[wgpu::Buffer; 2],
                               gpu_pool: &mut GpuTilePool,
                               fl: InFlightStampCommit,
                               tiles: &mut Vec<(TileCoord, Vec<u8>, u64)>|
         -> Result<(), String> {
            let map_res = crate::gpu_sync::wait_for_buffer_map(
                device,
                &readback_bufs[fl.rb_idx],
                Some(fl.sub_idx),
                &fl.rx,
                "GPU tile commit readback",
            );
            if let Err(err) = map_res {
                for s in fl.chunk_pins {
                    gpu_pool.unpin_slot(s);
                }
                return Err(err);
            }
            let readback_buf = &readback_bufs[fl.rb_idx];
            let slice = readback_buf.slice(0..fl.total_readback_bytes);
            let mapped = match slice.get_mapped_range() {
                Ok(m) => m,
                Err(e) => {
                    readback_buf.unmap();
                    for s in fl.chunk_pins {
                        gpu_pool.unpin_slot(s);
                    }
                    return Err(format!("GPU tile commit get_mapped_range failed: {e}"));
                }
            };
            for (i, &(coord, _, _, _, new_ver)) in fl.resolved_jobs.iter().enumerate() {
                let start = i * tile_bytes;
                let src = &mapped[start..start + tile_bytes];
                let bytes = match compact_solid_tiles
                    .then(|| crate::tiles::uniform_rgba8_pixel(src))
                    .flatten()
                {
                    Some(px) => px.to_vec(),
                    None => src.to_vec(),
                };
                tiles.push((coord, bytes, new_ver));
            }
            drop(mapped);
            readback_buf.unmap();

            for s in fl.chunk_pins {
                gpu_pool.unpin_slot(s);
            }
            Ok(())
        };

        let mut ubytes = Vec::with_capacity(buf_tile_req * UNIFORM_STRIDE as usize);
        #[cfg(not(target_arch = "wasm32"))]
        let mut prev_in_flight: Option<InFlightStampCommit> = None;

        let doc_key = gpu_pool.intern_doc(doc_id);
        let layer_key = gpu_pool.intern_layer(layer_id);

        for chunk in jobs.chunks(max_chunk_tiles) {
            // Batch-preupload all missing base tiles in this chunk through the reusable 8-tile
            // staging ring (eliminates 64 serialized single-tile submits & WDDM staging leaks!).
            let pre_items: Vec<(GpuTileKey, &crate::tiles::TileData)> = chunk
                .iter()
                .filter_map(|&(coord, _)| {
                    #[cfg(target_arch = "wasm32")]
                    if self.wasm_pending_commit_covers(doc_key, layer_key, coord) {
                        // An earlier commit for this tile is still in flight and its atlas
                        // slot holds fresher pixels than the CPU copy; uploading the stale
                        // CPU tile would clobber them.
                        return None;
                    }
                    layer_grid.tiles.get(&coord).map(|tile| {
                        (
                            GpuTileKey {
                                doc_id: doc_key,
                                layer_id: layer_key,
                                lod: 0,
                                coord,
                            },
                            tile.as_ref(),
                        )
                    })
                })
                .collect();
            gpu_pool.preupload_missing_tiles_batch(device, queue, &pre_items, scratch);

            let mut resolved_jobs: Vec<(TileCoord, i32, u32, u32, u64)> =
                Vec::with_capacity(chunk.len());
            let mut chunk_pins: Vec<u32> = Vec::with_capacity(chunk.len() * 2);

            for &(coord, stroke_slot) in chunk {
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: 0,
                    coord,
                };
                let base_slot: i32 = if let Some(existing_tile) = layer_grid.tiles.get(&coord) {
                    // WASM: an earlier commit for this tile may still be in flight (its
                    // readback pending); the resident atlas slot then holds fresher pixels
                    // than the CPU copy. Re-uploading the stale CPU tile would clobber
                    // them, so commit onto the resident slot instead.
                    #[cfg(target_arch = "wasm32")]
                    let in_flight_slot = self
                        .wasm_pending_commit_covers(doc_key, layer_key, coord)
                        .then(|| gpu_pool.get_slot(&key))
                        .flatten();
                    #[cfg(target_arch = "wasm32")]
                    let ensured = match in_flight_slot {
                        Some(bs) => Ok(bs),
                        None => gpu_pool.ensure_tile_uploaded_growable(
                            device,
                            queue,
                            key,
                            existing_tile,
                            scratch,
                        ),
                    };
                    #[cfg(not(target_arch = "wasm32"))]
                    let ensured = gpu_pool.ensure_tile_uploaded_growable(
                        device,
                        queue,
                        key,
                        existing_tile,
                        scratch,
                    );
                    match ensured {
                        Ok(bs) => {
                            gpu_pool.pin_slot(bs);
                            chunk_pins.push(bs);
                            bs as i32
                        }
                        Err(e) => {
                            for s in chunk_pins {
                                gpu_pool.unpin_slot(s);
                            }
                            #[cfg(not(target_arch = "wasm32"))]
                            if let Some(prev) = prev_in_flight.take() {
                                let _ = drain_in_flight(
                                    &self.commit_rgba8_readback_bufs,
                                    gpu_pool,
                                    prev,
                                    &mut tiles,
                                );
                            }
                            return Err(e);
                        }
                    }
                } else {
                    -1
                };
                let new_ver = crate::tiles::allocate_tile_version();
                let dst_slot = gpu_pool.acquire_slot_growable(device, queue, key, new_ver);
                gpu_pool.pin_slot(dst_slot);
                chunk_pins.push(dst_slot);
                resolved_jobs.push((coord, base_slot, stroke_slot, dst_slot, new_ver));

                let tile_rect = RectI32::new(
                    coord.tx * TILE_SIZE as i32,
                    coord.ty * TILE_SIZE as i32,
                    TILE_SIZE as u32,
                    TILE_SIZE as u32,
                );
                dirty_rect = dirty_rect.union(tile_rect);
            }

            let elem_sz = std::mem::size_of::<TileCommitUniforms>();
            let mut inactive = TileCommitUniforms::zeroed();
            inactive.slots = [-1, -1, -2, -1];
            let inactive_bytes = bytemuck::bytes_of(&inactive);

            let num_batches = resolved_jobs.len().div_ceil(BATCH_TILES_16);
            ubytes.clear();
            ubytes.resize(num_batches * COMMIT_BATCH_BYTES as usize, 0u8);
            for (b_idx, b_chunk) in resolved_jobs.chunks(BATCH_TILES_16).enumerate() {
                let batch_base = b_idx * COMMIT_BATCH_BYTES as usize;
                for (k, &(coord, base_slot, stroke_slot, _, _)) in b_chunk.iter().enumerate() {
                    let tile_i = b_idx * BATCH_TILES_16 + k;
                    let sel_slot: i32 = match active_sel {
                        Some(s) => s.tile_slot(&coord).map(|v| v as i32).unwrap_or(-1),
                        None => -2,
                    };
                    let u = TileCommitUniforms {
                        slots: [base_slot, stroke_slot as i32, sel_slot, tile_i as i32],
                        flags: [combine_code, is_eraser, u32::from(alpha_locked), mono_flag],
                        extra: [is_bg_eraser, sel_default_u8, pigment.to_bits(), 0],
                        params: [brush_opacity, bg_color[0], bg_color[1], bg_color[2]],
                    };
                    let off = batch_base + k * elem_sz;
                    ubytes[off..off + elem_sz].copy_from_slice(bytemuck::bytes_of(&u));
                }
                for k in b_chunk.len()..BATCH_TILES_16 {
                    let off = batch_base + k * elem_sz;
                    ubytes[off..off + elem_sz].copy_from_slice(inactive_bytes);
                }
            }
            queue.write_buffer(&self.commit_uniform_buf, 0, &ubytes);

            let commit_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-tile-commit-bg"),
                layout: &self.commit_bgl,
                entries: &stroke_pages::with_extra_page_views(vec![
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &self.commit_uniform_buf,
                            offset: 0,
                            size: wgpu::BufferSize::new(COMMIT_BATCH_BYTES),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(gpu_pool.atlas_view()),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::TextureView(stroke_views[0]),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: wgpu::BindingResource::TextureView(sel_atlas_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 5,
                        resource: self.commit_rgba8_storage_buf.as_entire_binding(),
                    },
                ], 2, 16, &stroke_views),
            });

            let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-tile-commit-encoder"),
            });

            let commit_pipe = self
                .commit_pipeline
                .get_or_init(|| Self::compile_commit_pipeline(device, &self.commit_bgl));
            for (b_idx, b_chunk) in resolved_jobs.chunks(BATCH_TILES_16).enumerate() {
                let dyn_off = (b_idx as u32) * (COMMIT_BATCH_BYTES as u32);
                let cols = b_chunk.len().min(4) as u32;
                let rows = b_chunk.len().div_ceil(4) as u32;
                {
                    let mut cp = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some("ink-tile-commit-pass-batch"),
                        timestamp_writes: None,
                    });
                    cp.set_pipeline(commit_pipe);
                    cp.set_bind_group(0, &commit_bg, &[dyn_off]);
                    cp.dispatch_workgroups(cols * 16, rows * 16, 1);
                    DAB_COMPUTE_DISPATCHES
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                // The atlas receives exactly the dithered RGBA8 bytes the CPU tile gets, so the
                // GPU copy and the CPU truth stay bit-identical across evictions.
                for (k, &(_, _, _, dst_slot, _)) in b_chunk.iter().enumerate() {
                    let tile_i = b_idx * BATCH_TILES_16 + k;
                    encoder.copy_buffer_to_texture(
                        wgpu::TexelCopyBufferInfo {
                            buffer: &self.commit_rgba8_storage_buf,
                            layout: wgpu::TexelCopyBufferLayout {
                                offset: (tile_i * tile_bytes) as u64,
                                bytes_per_row: Some(crate::memory::gpu_pool::ATLAS_ROW_BYTES),
                                rows_per_image: Some(TILE_SIZE as u32),
                            },
                        },
                        wgpu::TexelCopyTextureInfo {
                            texture: gpu_pool.atlas_texture(),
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
            }

            let total_readback_bytes = (resolved_jobs.len() * tile_bytes) as u64;

            #[cfg(target_arch = "wasm32")]
            {
                // WASM (TASK-207/214 perf): pooled staging buffer + non-blocking
                // `map_async`. The callback only records the result and flips an
                // `AtomicBool`; it fires on the JS event loop (between Rust executions),
                // and `EngineCore::poll_pending_wasm_commits` drains ready chunks once per
                // frame. No thread, no sleep; each commit owns its staging buffer (recycled
                // from the size-bucket pool), so a second stroke can start immediately even
                // while the first one's readback is still in flight.
                let (staging, staging_bucket) =
                    self.wasm_staging_pool.acquire(device, total_readback_bytes);
                encoder.copy_buffer_to_buffer(
                    &self.commit_rgba8_storage_buf,
                    0,
                    &staging,
                    0,
                    total_readback_bytes,
                );
                queue.submit(Some(encoder.finish()));

                let ready = Arc::new(AtomicBool::new(false));
                let result: Arc<Mutex<Option<Result<(), wgpu::BufferAsyncError>>>> =
                    Arc::new(Mutex::new(None));
                let ready_cb = Arc::clone(&ready);
                let result_cb = Arc::clone(&result);
                staging.slice(0..total_readback_bytes).map_async(
                    wgpu::MapMode::Read,
                    move |res| {
                        *result_cb.lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
                        ready_cb.store(true, std::sync::atomic::Ordering::Release);
                    },
                );

                // Group bookkeeping: chunks of one commit drain together.
                let same_commit = self
                    .wasm_commit_groups
                    .back()
                    .is_some_and(|g| g.commit_id == self.last_wasm_commit_id);
                if same_commit {
                    self.wasm_commit_groups.back_mut().unwrap().remaining += 1;
                } else {
                    self.wasm_commit_groups.push_back(WasmCommitGroup {
                        commit_id: self.last_wasm_commit_id,
                        remaining: 1,
                        tiles: Vec::new(),
                        err: None,
                    });
                }
                self.pending_wasm_chunks.push_back(PendingWasmChunk {
                    commit_id: self.last_wasm_commit_id,
                    doc_key,
                    layer_key,
                    staging,
                    staging_bucket,
                    total_readback_bytes,
                    ready,
                    result,
                    resolved_jobs,
                    chunk_pins,
                    compact_solid_tiles,
                    tile_bytes,
                });
                self.wasm_last_commit_submitted = true;
                continue;
            }

            #[cfg(not(target_arch = "wasm32"))]
            {
                let rb_idx = self.commit_rb_idx;
                self.commit_rb_idx ^= 1;
                let readback_buf = &self.commit_rgba8_readback_bufs[rb_idx];

                encoder.copy_buffer_to_buffer(
                    &self.commit_rgba8_storage_buf,
                    0,
                    readback_buf,
                    0,
                    total_readback_bytes,
                );

                let sub_idx = queue.submit(Some(encoder.finish()));

                // Kick off async map immediately, then drain previous chunk while GPU runs this one!
                let slice = readback_buf.slice(0..total_readback_bytes);
                let (tx, rx) = std::sync::mpsc::channel();
                slice.map_async(wgpu::MapMode::Read, move |res| {
                    let _ = tx.send(res);
                });
                let cur = InFlightStampCommit {
                    rb_idx,
                    sub_idx,
                    total_readback_bytes,
                    rx,
                    resolved_jobs,
                    chunk_pins,
                };
                if let Some(prev) = prev_in_flight.take() {
                    if let Err(err) =
                        drain_in_flight(&self.commit_rgba8_readback_bufs, gpu_pool, prev, &mut tiles)
                    {
                        let _ = drain_in_flight(
                            &self.commit_rgba8_readback_bufs,
                            gpu_pool,
                            cur,
                            &mut tiles,
                        );
                        // Evict any earlier chunk tiles written to VRAM so CPU & VRAM stay in sync.
                        gpu_pool.invalidate_layer(doc_id, layer_id);
                        return Err(err);
                    }
                }
                prev_in_flight = Some(cur);
            }
        }

        #[cfg(not(target_arch = "wasm32"))]
        if let Some(last) = prev_in_flight {
            if let Err(err) =
                drain_in_flight(&self.commit_rgba8_readback_bufs, gpu_pool, last, &mut tiles)
            {
                gpu_pool.invalidate_layer(doc_id, layer_id);
                return Err(err);
            }
        }

        // Clamp dirty rect to document bounds
        let doc_rect = RectI32::new(0, 0, self.doc_width, self.doc_height);
        let clamped_dirty = dirty_rect.intersect(doc_rect);

        Ok(CommittedTileBatch {
            tiles,
            dirty_rect: clamped_dirty,
        })
    }

    /// WASM (TASK-207): true when the most recent `commit_to_layer_pool_with_selection`
    /// call actually submitted GPU work. The engine checks this right after the commit to
    /// decide whether to defer its Step B/C (pairing with [`Self::last_wasm_commit_id`]).
    #[cfg(target_arch = "wasm32")]
    pub fn wasm_last_commit_submitted(&self) -> bool {
        self.wasm_last_commit_submitted
    }

    /// WASM (TASK-207): commit id assigned by the most recent commit call.
    #[cfg(target_arch = "wasm32")]
    pub fn last_wasm_commit_id(&self) -> u64 {
        self.last_wasm_commit_id
    }

    /// WASM (TASK-207): true while commit chunks await their async readback.
    #[cfg(target_arch = "wasm32")]
    pub fn wasm_chunks_pending(&self) -> bool {
        !self.pending_wasm_chunks.is_empty()
    }

    /// WASM (TASK-207): true when an earlier (not-yet-drained) commit for
    /// `(doc_key, layer_key)` already touched `coord` — its atlas slot holds fresher
    /// pixels than the CPU copy, so the commit loop must not re-upload stale CPU bytes.
    #[cfg(target_arch = "wasm32")]
    fn wasm_pending_commit_covers(&self, doc_key: u32, layer_key: u32, coord: TileCoord) -> bool {
        self.pending_wasm_chunks.iter().any(|ch| {
            ch.doc_key == doc_key
                && ch.layer_key == layer_key
                && ch.resolved_jobs
                    .iter()
                    .any(|&(c, _, _, _, _)| c == coord)
        })
    }

    /// WASM (TASK-207): drains every commit chunk whose `map_async` callback has already
    /// fired. Never blocks: chunks that are not ready stay queued for a later frame
    /// (submissions execute in order, so a later chunk cannot be ready before an earlier
    /// one). Returns one entry per fully drained commit — a commit is emitted only once
    /// ALL its chunks drained, so the engine always receives whole strokes.
    #[cfg(target_arch = "wasm32")]
    pub fn drain_ready_wasm_chunks(
        &mut self,
        gpu_pool: &mut GpuTilePool,
    ) -> Vec<(u64, Result<Vec<(TileCoord, Vec<u8>, u64)>, String>)> {
        let mut out: Vec<(u64, Result<Vec<(TileCoord, Vec<u8>, u64)>, String>)> = Vec::new();
        while let Some(front) = self.pending_wasm_chunks.front() {
            if !front.ready.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            let chunk = self
                .pending_wasm_chunks
                .pop_front()
                .expect("front chunk just checked");
            let commit_id = chunk.commit_id;
            let group_idx = self
                .wasm_commit_groups
                .iter()
                .position(|g| g.commit_id == commit_id);
            let map_res = chunk
                .result
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
                .expect("ready flag set implies the map result was recorded");
            let mut group_err: Option<String> = None;
            match map_res {
                Ok(()) => {
                    let slice = chunk.staging.slice(0..chunk.total_readback_bytes);
                    match slice.get_mapped_range() {
                        Ok(mapped) => {
                            for (i, &(coord, _, _, _, new_ver)) in
                                chunk.resolved_jobs.iter().enumerate()
                            {
                                let start = i * chunk.tile_bytes;
                                let src = &mapped[start..start + chunk.tile_bytes];
                                let bytes = match chunk
                                    .compact_solid_tiles
                                    .then(|| crate::tiles::uniform_rgba8_pixel(src))
                                    .flatten()
                                {
                                    Some(px) => px.to_vec(),
                                    None => src.to_vec(),
                                };
                                if let Some(gi) = group_idx {
                                    self.wasm_commit_groups[gi]
                                        .tiles
                                        .push((coord, bytes, new_ver));
                                }
                            }
                        }
                        Err(e) => {
                            group_err =
                                Some(format!("GPU tile commit get_mapped_range failed: {e}"));
                        }
                    }
                    chunk.staging.unmap();
                }
                Err(e) => {
                    group_err = Some(format!("GPU tile commit readback failed: {e}"));
                }
            }
            // Release the chunk's atlas pins (the native path unpins inside drain_in_flight).
            for s in chunk.chunk_pins {
                gpu_pool.unpin_slot(s);
            }
            // TASK-214 perf: return the staging buffer to the pool instead of
            // destroying it (bounded free-list; overflow buffers are destroyed).
            self.wasm_staging_pool
                .release(chunk.staging, chunk.staging_bucket);

            // Fold the chunk into its commit group; emit the group once it is complete.
            if let Some(gi) = group_idx {
                {
                    let g = &mut self.wasm_commit_groups[gi];
                    g.remaining = g.remaining.saturating_sub(1);
                    if let Some(err) = group_err {
                        if g.err.is_none() {
                            g.err = Some(err);
                        }
                    }
                }
                let front_complete = self
                    .wasm_commit_groups
                    .front()
                    .map_or(false, |fg| fg.commit_id == commit_id && fg.remaining == 0);
                if front_complete {
                    let g = self
                        .wasm_commit_groups
                        .pop_front()
                        .expect("front group just checked");
                    out.push((
                        g.commit_id,
                        match g.err {
                            Some(err) => Err(err),
                            None => Ok(g.tiles),
                        },
                    ));
                }
            }
        }
        out
    }

    /// Reads back touched sparse GPU stroke tiles' alpha channel (`Vec<u8>` per `256×256` tile)
    /// directly for **Select Pen** / **Select Eraser** strokes onto [`SparseSelectionMask`]!
    pub fn readback_stroke_alpha_tiles(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        gpu_pool: &mut GpuTilePool,
    ) -> Result<Vec<(TileCoord, Vec<u8>)>, String> {
        let empty_grid = SparseLayerGrid::new(crate::tiles::TileFormat::Color32Bit);
        let batch = self.commit_to_layer_pool_with_selection(
            device,
            queue,
            gpu_pool,
            "__selection_stroke__",
            "__selection_stroke__",
            &empty_grid,
            None,
            false,
            false,
            None,
        )?;
        gpu_pool.invalidate_document("__selection_stroke__");
        let mut out = Vec::with_capacity(batch.tiles.len());
        for (coord, rgba, _) in batch.tiles {
            let rgba = crate::tiles::expand_committed_rgba8(&rgba);
            let mut alpha = vec![0u8; TILE_SIZE * TILE_SIZE];
            for (dst, px) in alpha.iter_mut().zip(rgba.chunks_exact(4)) {
                *dst = px[3];
            }
            out.push((coord, alpha));
        }
        Ok(out)
    }

    /// Releases oversized idle NaturalPaint pools when switching to a Stamp/Ribbon brush so peak
    /// VRAM never stacks both `SparseStrokePool` and `NaturalPaintTilePools` simultaneously.
    pub fn release_inactive_natural_paint_pools(&mut self, device: &wgpu::Device) -> bool {
        if self.natural_paint.is_active() {
            return false;
        }
        let mut shrunk = self.natural_paint.pools.shrink_if_oversized(device, true);
        shrunk |= self.natural_paint.shrink_buffers_if_oversized(device, true);
        shrunk
    }

    /// Releases every Stamp/Ribbon stroke pool page when switching to a NaturalPaint/ColorMixing
    /// brush so peak VRAM never stacks both pool sets simultaneously.
    pub fn release_inactive_stamp_pools(&mut self, _device: &wgpu::Device) -> bool {
        if self.active {
            return false;
        }
        self.release_stroke_pool_pages(0)
    }

    /// Drops stroke pool pages past the first `keep_primary_pages` of the primary pool (and all
    /// pages of the auxiliary pools), invalidating the bind groups that referenced them.
    fn release_stroke_pool_pages(&mut self, keep_primary_pages: usize) -> bool {
        let mut shrunk = false;
        let mut shrunk_sparse = self.primary_pool.release_pages(keep_primary_pages);
        shrunk_sparse |= self.secondary_pool.release_pages(0);
        if shrunk_sparse {
            self.cached_dab_compute_bgs = [None, None];
            self.cached_post_bg = None;
            self.cached_wet_h_bg = None;
            self.cached_wet_v_bg = None;
            shrunk = true;
        }
        if self.mid_pool.release_pages(0) {
            self.cached_wet_h_bg = None;
            self.cached_wet_v_bg = None;
            shrunk = true;
        }
        shrunk |= self.resolved_pool.release_pages(0);
        shrunk
    }

    #[cfg(test)]
    pub(crate) fn age_stroke_pools_for_test(&mut self, by: std::time::Duration) {
        for pool in [
            &mut self.primary_pool,
            &mut self.secondary_pool,
            &mut self.mid_pool,
            &mut self.resolved_pool,
        ] {
            if let Some(t) = pool.last_used.checked_sub(by) {
                pool.last_used = t;
            }
        }
    }

    /// True once the stamp/ribbon stroke pools have sat unused for [`STROKE_POOL_IDLE_TTL`].
    fn stroke_pools_idle_expired(&self) -> bool {
        self.primary_pool.idle_for() >= STROKE_POOL_IDLE_TTL
            && self.secondary_pool.idle_for() >= STROKE_POOL_IDLE_TTL
            && self.mid_pool.idle_for() >= STROKE_POOL_IDLE_TTL
            && self.resolved_pool.idle_for() >= STROKE_POOL_IDLE_TTL
    }

    /// Hands stroke working memory back to the driver.
    ///
    /// - `force_baseline` (deep idle, flush, document close): every stroke pool page and the
    ///   commit/dab buffers go back to their baseline at once.
    /// - otherwise (pen lift, idle tick): nothing happens until the pools have been idle for
    ///   [`STROKE_POOL_IDLE_TTL`], so back-to-back strokes reuse the pages they already grew
    ///   instead of reallocating them on every pen lift. After the TTL only the first 32-slot
    ///   primary page stays allocated.
    ///
    /// Safe no-op while a stroke is actively in progress (`self.active || self.natural_paint.is_active()`).
    pub fn shrink_pools_if_oversized(&mut self, device: &wgpu::Device, force_baseline: bool) -> bool {
        if self.active || self.natural_paint.is_active() {
            return false;
        }
        if !force_baseline && !self.stroke_pools_idle_expired() {
            return false;
        }
        let mut shrunk = self.release_stroke_pool_pages(if force_baseline { 0 } else { 1 });

        let commit_thresh = if force_baseline { 16 } else { 48 };
        if self.commit_buf_tile_cap > commit_thresh {
            let base_cap = if force_baseline { 16usize } else { 32usize };
            let bytes = (base_cap * TILE_SIZE * TILE_SIZE * 4) as u64;
            let old_storage = std::mem::replace(
                &mut self.commit_rgba8_storage_buf,
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-tile-commit-rgba8-storage"),
                    size: bytes,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                }),
            );
            old_storage.destroy();
            let old_rbs = std::mem::replace(
                &mut self.commit_rgba8_readback_bufs,
                [
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("ink-tile-commit-rgba8-readback-0"),
                        size: bytes,
                        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("ink-tile-commit-rgba8-readback-1"),
                        size: bytes,
                        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                ],
            );
            for b in old_rbs {
                b.destroy();
            }
            self.commit_buf_tile_cap = base_cap;
            shrunk = true;
        }
        // Dab instances (80 B each) and CPU binning scratch grow with the largest stroke ever
        // drawn (a 2000 px brush can reach hundreds of MiB): return them to baseline when idle.
        let dab_baseline = 4096usize;
        let dab_thresh = if force_baseline { dab_baseline } else { 64 * 1024 };
        if self.dab_instance_cap > dab_thresh {
            let old_dab_buf = std::mem::replace(
                &mut self.dab_instance_buf,
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-brush-dab-instances"),
                    size: (dab_baseline * std::mem::size_of::<GpuBrushDab>()) as u64,
                    usage: wgpu::BufferUsages::VERTEX
                        | wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            old_dab_buf.destroy();
            self.dab_instance_cap = dab_baseline;
            self.dab_compute_res_gen = self.dab_compute_res_gen.wrapping_add(1);
            shrunk = true;
        }
        if force_baseline {
            if self.post_scratch_is_1024 {
                let new_tex = Self::alloc_post_scratch(device, false);
                let new_view = new_tex.create_view(&wgpu::TextureViewDescriptor::default());
                let old_tex = std::mem::replace(&mut self.post_scratch_tex, new_tex);
                old_tex.destroy();
                self.post_scratch_view = new_view;
                self.post_scratch_is_1024 = false;
                self.post_scratch_gen = self.post_scratch_gen.saturating_add(1);
                self.dab_compute_res_gen = self.dab_compute_res_gen.wrapping_add(1);
                self.cached_dab_compute_bgs = [None, None];
                self.cached_post_bg = None;
                self.cached_wet_v_bg = None;
                shrunk = true;
            }
            if self.wet_padded_allocated {
                let new_tex = Self::alloc_wet_padded(device, false);
                let new_view = new_tex.create_view(&wgpu::TextureViewDescriptor::default());
                let old_tex = std::mem::replace(&mut self.wet_padded_tex, new_tex);
                old_tex.destroy();
                self.wet_padded_view = new_view;
                self.wet_padded_allocated = false;
                self.wet_padded_gen = self.wet_padded_gen.saturating_add(1);
                self.cached_wet_h_bg = None;
                self.cached_wet_v_bg = None;
                shrunk = true;
            }
            if self.dab_uniform_cap > 64 {
                let old = std::mem::replace(
                    &mut self.dab_uniform_buf,
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("ink-brush-dab-uniforms"),
                        size: 64 * UNIFORM_STRIDE,
                        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                );
                old.destroy();
                self.dab_uniform_cap = 64;
                self.dab_uniform_buf_gen = self.dab_uniform_buf_gen.saturating_add(1);
                self.cached_dab_bgs = [None, None];
                shrunk = true;
            }
            let shrink_batch_ubuf =
                |buf: &mut wgpu::Buffer, cap: &mut usize, batch_bytes: u64, label: &str| -> bool {
                    if *cap > 16 {
                        let old = std::mem::replace(
                            buf,
                            device.create_buffer(&wgpu::BufferDescriptor {
                                label: Some(label),
                                size: 16 * batch_bytes,
                                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                                mapped_at_creation: false,
                            }),
                        );
                        old.destroy();
                        *cap = 16;
                        true
                    } else {
                        false
                    }
                };
            if shrink_batch_ubuf(
                &mut self.dab_compute_uniform_buf,
                &mut self.dab_compute_uniform_cap,
                DAB_COMPUTE_BATCH_BYTES,
                "ink-brush-dab-compute-uniforms",
            ) {
                self.dab_compute_res_gen = self.dab_compute_res_gen.wrapping_add(1);
                self.cached_dab_compute_bgs = [None, None];
                shrunk = true;
            }
            if shrink_batch_ubuf(
                &mut self.post_uniform_buf,
                &mut self.post_uniform_cap,
                POST_BATCH_BYTES,
                "ink-brush-post-uniforms",
            ) {
                self.post_uniform_gen = self.post_uniform_gen.saturating_add(1);
                self.cached_post_bg = None;
                shrunk = true;
            }
            if shrink_batch_ubuf(
                &mut self.wet_uniform_buf,
                &mut self.wet_uniform_cap,
                WET_BATCH_BYTES,
                "ink-brush-wet-uniforms",
            ) {
                self.wet_uniform_gen = self.wet_uniform_gen.saturating_add(1);
                self.cached_wet_h_bg = None;
                self.cached_wet_v_bg = None;
                shrunk = true;
            }
            shrunk |= shrink_batch_ubuf(
                &mut self.commit_uniform_buf,
                &mut self.commit_uniform_cap,
                COMMIT_BATCH_BYTES,
                "ink-tile-commit-uniforms",
            );
        }
        const SCRATCH_KEEP: usize = 16 * 1024;
        if self.bin_pairs_scratch.capacity() > SCRATCH_KEEP * 4 {
            self.bin_pairs_scratch = Vec::with_capacity(SCRATCH_KEEP);
        }
        if self.uniform_bytes_scratch.capacity() > SCRATCH_KEEP * 16 {
            self.uniform_bytes_scratch = Vec::with_capacity(SCRATCH_KEEP);
        }
        if self.natural_paint.pools.shrink_if_oversized(device, force_baseline) {
            // Drop cached NaturalPaint/ColorMix BindGroups immediately so freed DX12 textures
            // (cmix_base, cmix_display, cmix_cov, ground_tex, resized color/height pools) are
            // not retained via BindGroup Arcs until the next NaturalPaint stroke!
            self.natural_paint.clear_cached_bind_groups();
            shrunk = true;
        }
        if self.natural_paint.shrink_buffers_if_oversized(device, force_baseline) {
            shrunk = true;
        }
        shrunk
    }

    /// Estimated VRAM bytes currently occupied by sparse stroke pools, commit staging buffers,
    /// and Natural Paint / Impasto working tile pools.
    pub fn stroke_pools_vram_bytes(&self) -> u64 {
        let commit_bytes = (self.commit_buf_tile_cap * TILE_SIZE * TILE_SIZE * 4) as u64 * 3;
        self.primary_pool
            .allocated_vram_bytes()
            .saturating_add(self.secondary_pool.allocated_vram_bytes())
            .saturating_add(self.mid_pool.allocated_vram_bytes())
            .saturating_add(self.resolved_pool.allocated_vram_bytes())
            .saturating_add(commit_bytes)
            .saturating_add(self.natural_paint.pools.allocated_vram_bytes())
    }
}

#[cfg(test)]
mod wasm_staging_pool_tests {
    use super::{staging_bucket_for_size, STAGING_BUCKET_MAX};

    /// TASK-214 perf: the size-bucket function maps a byte request to the
    /// smallest power-of-two bucket that covers it. Verified for the tile
    /// commit sizes this engine actually produces (1..64 tiles × 256 KB).
    #[test]
    fn staging_bucket_covers_requested_size() {
        let tile_bytes = 256 * 256 * 4; // TILE_SIZE^2 * RGBA8
        for tiles in 1..=64usize {
            let size = (tiles * tile_bytes) as u64;
            let bucket = staging_bucket_for_size(size);
            assert!(
                (1u64 << bucket) >= size,
                "bucket {bucket} ({} bytes) < requested {size}",
                1u64 << bucket
            );
            // Smallest covering bucket: one step down must NOT cover.
            if bucket > 0 {
                assert!(
                    (1u64 << (bucket - 1)) < size,
                    "bucket {bucket} is not minimal for {size}"
                );
            }
        }
    }

    #[test]
    fn staging_bucket_edge_cases() {
        assert_eq!(staging_bucket_for_size(0), 0);
        assert_eq!(staging_bucket_for_size(1), 0);
        assert_eq!(staging_bucket_for_size(2), 1);
        assert_eq!(staging_bucket_for_size(3), 2);
        assert_eq!(staging_bucket_for_size(256 * 256 * 4), 18); // 2^18 = 262144
    }

    /// Regression (real-device freeze): the bucket must be derived from u64
    /// semantics, never `usize::BITS` — on wasm32 (32-bit `usize`) the old
    /// formula wrapped to a huge index and panicked `WasmStagingPool::acquire`
    /// on every pen-up commit ("len is 32 but the index is 4294967285").
    /// The expected value is recomputed independently of the implementation.
    #[test]
    fn staging_bucket_stays_in_pool_range_for_all_realistic_sizes() {
        let tile_bytes = 256 * 256 * 4;
        let mut sizes: Vec<u64> = Vec::new();
        for tiles in 1..=64usize {
            sizes.push((tiles * tile_bytes) as u64);
        }
        for exp in 0..=31u32 {
            sizes.push(1u64 << exp);
            sizes.push((1u64 << exp) + 1);
        }
        for size in sizes {
            let bucket = staging_bucket_for_size(size);
            assert!(
                bucket <= STAGING_BUCKET_MAX,
                "bucket {bucket} out of pool range for size {size}"
            );
            let expected = if size <= 1 {
                0
            } else {
                (64 - (size - 1).leading_zeros()) as usize
            };
            assert_eq!(
                bucket,
                expected.min(STAGING_BUCKET_MAX),
                "wrong bucket for size {size}"
            );
        }
    }

    /// Sizes above 2^31 are unreachable (max chunk = 16 tiles × 256 KB = 2^22),
    /// but must clamp into the pool range instead of panicking.
    #[test]
    fn staging_bucket_clamps_beyond_pool_range() {
        assert_eq!(staging_bucket_for_size(1u64 << 31), 31);
        assert_eq!(staging_bucket_for_size((1u64 << 31) + 1), STAGING_BUCKET_MAX);
        assert_eq!(staging_bucket_for_size(1u64 << 40), STAGING_BUCKET_MAX);
        assert_eq!(staging_bucket_for_size(u64::MAX), STAGING_BUCKET_MAX);
    }
}
