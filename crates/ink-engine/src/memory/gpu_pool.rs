//! L1 GPU VRAM Tile Atlas Pool (`Rgba8Unorm` `Texture2DArray`) with LRU Eviction
//! and WGSL Compute Mipmap Pyramid Generator (LOD 0 -> 1 -> ... -> 5).
//!
//! Committed layer tiles are stored as straight-alpha `wgpu::TextureFormat::Rgba8Unorm`
//! (`256×256`, 256 KB/slot): exactly the 8-bit CPU tile truth (`TileFormat::Color32Bit`), so a
//! tile looks bit-identical before and after an eviction round trip, and the same VRAM budget
//! holds twice as many tiles as the old `Rgba16Float` atlas. Blending and compositing still run in
//! `f32` shaders into `Rgba16Float` targets; only the *stored* committed pixels are 8-bit (they were
//! already 8-bit on the CPU). Active-stroke surfaces stay `Rgba16Float` (see `sparse_stroke.rs`);
//! stroke commits bake into 8 bits with the same ordered dither the CPU copy gets.

use crate::gpu_texture::EngineTextures;
use crate::memory::ScratchBackend;
use crate::tiles::{
    SparseLayerGrid, TileCoord, TileData, TileFormat, BYTES_32BIT, BYTES_R16F, TILE_SIZE,
};
use bytemuck::{Pod, Zeroable};
use rayon::prelude::*;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use std::num::NonZeroU64;

/// Fast non-cryptographic multiply-rotate hasher for internal integer-keyed tile/slot lookup maps
/// on 120–240 Hz compositing hot paths (replaces SipHash-1-3 with ~4x faster hash lookups).
#[derive(Default)]
pub(crate) struct FxHasher {
    hash: u64,
}

impl FxHasher {
    const K: u64 = 0x517c_c1b7_2722_0a95;

    #[inline]
    fn add_word(&mut self, word: u64) {
        self.hash = (self.hash.rotate_left(5) ^ word).wrapping_mul(Self::K);
    }
}

impl Hasher for FxHasher {
    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        while bytes.len() >= 8 {
            self.add_word(u64::from_ne_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]));
            bytes = &bytes[8..];
        }
        if bytes.len() >= 4 {
            self.add_word(u32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64);
            bytes = &bytes[4..];
        }
        if bytes.len() >= 2 {
            self.add_word(u16::from_ne_bytes([bytes[0], bytes[1]]) as u64);
            bytes = &bytes[2..];
        }
        if let Some(&b) = bytes.first() {
            self.add_word(b as u64);
        }
    }

    #[inline]
    fn write_u8(&mut self, i: u8) {
        self.add_word(i as u64);
    }
    #[inline]
    fn write_u16(&mut self, i: u16) {
        self.add_word(i as u64);
    }
    #[inline]
    fn write_u32(&mut self, i: u32) {
        self.add_word(i as u64);
    }
    #[inline]
    fn write_u64(&mut self, i: u64) {
        self.add_word(i);
    }
    #[inline]
    fn write_i32(&mut self, i: i32) {
        self.add_word(i as u32 as u64);
    }
    #[inline]
    fn write_usize(&mut self, i: usize) {
        self.add_word(i as u64);
    }
    #[inline]
    fn finish(&self) -> u64 {
        self.hash
    }
}

pub(crate) type FxHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

const MIPMAP_UNIFORM_STRIDE: u64 = 256;
const MIN_POOL_CAPACITY: u32 = 16;
const INITIAL_POOL_CAPACITY: u32 = 64;
const COLOR_GROW_STEP_SMALL: u32 = 64;
const COLOR_GROW_STEP_LARGE: u32 = 128;
const INITIAL_MASK_CAPACITY: u32 = 32;
const MASK_GROW_STEP: u32 = 64;
const INITIAL_IMPASTO_CAPACITY: u32 = 32;
const IMPASTO_GROW_STEP: u32 = 64;
static NEXT_POOL_ID: AtomicU64 = AtomicU64::new(1);

/// Texel format of the committed-layer color atlas (straight-alpha RGBA8, the CPU tile truth).
pub const ATLAS_COLOR_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;
/// Bytes per color atlas slot (`256×256×4` = 262,144).
pub const ATLAS_SLOT_BYTES: usize = BYTES_32BIT;
/// Bytes per atlas row in buffer<->texture copies (`256×4` = 1024, a multiple of 256).
pub const ATLAS_ROW_BYTES: u32 = (TILE_SIZE * 4) as u32;

/// WGSL Compute Shader for 2×2 premultiplied-alpha box-filtered mipmap downsampling
/// (`4 child RGBA8 tiles at LOD k-1 -> 1 parent RGBA8 tile at LOD k`).
///
/// Writes into a dedicated `256×256` `rgba8unorm` storage scratch texture (avoiding
/// simultaneous read+write hazards on the atlas array), followed by an L2-speed VRAM copy
/// into the target atlas slice.
pub const MIPMAP_COMPUTE_WGSL: &str = r#"
struct MipmapParams {
    // Atlas slice indices for the 4 child quadrants (TL, TR, BL, BR).
    // Negative value (< 0) indicates an unallocated/transparent quadrant.
    child_slots: vec4<i32>,
    // Optional pre-downsample monochrome binarization for LOD 0 -> LOD 1:
    //   [mono_enabled (0/1), threshold_u8 (0..255), 0, 0]
    mono_flags: vec4<u32>,
};

@group(0) @binding(0) var<uniform> params: MipmapParams;
@group(0) @binding(1) var atlas_src: texture_2d_array<f32>;
@group(0) @binding(2) var dst_tiles: texture_storage_2d<rgba8unorm, write>;

fn maybe_binarize_mono(c: vec4<f32>, mono_flags: vec4<u32>) -> vec4<f32> {
    if (mono_flags.x == 0u) {
        return c;
    }
    if (c.a < 0.5) {
        return vec4<f32>(0.0);
    }
    let lum = dot(c.rgb, vec3<f32>(0.299, 0.587, 0.114));
    let thresh = f32(mono_flags.y) / 255.0;
    if (lum < thresh) {
        return vec4<f32>(0.0, 0.0, 0.0, 1.0);
    }
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
}

@compute @workgroup_size(16, 16, 1)
fn cs_downsample(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= 256u || gid.y >= 256u) {
        return;
    }

    let qx = gid.x >> 7u; // 0 (left) or 1 (right)
    let qy = gid.y >> 7u; // 0 (top)  or 1 (bottom)
    let q_idx = qy * 2u + qx;

    var child_slot: i32 = -1;
    switch (q_idx) {
        case 0u: { child_slot = params.child_slots.x; }
        case 1u: { child_slot = params.child_slots.y; }
        case 2u: { child_slot = params.child_slots.z; }
        default: { child_slot = params.child_slots.w; }
    }

    if (child_slot < 0) {
        textureStore(dst_tiles, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(0.0));
        return;
    }

    let local_x = i32((gid.x & 127u) << 1u);
    let local_y = i32((gid.y & 127u) << 1u);

    let p00 = maybe_binarize_mono(textureLoad(atlas_src, vec2<i32>(local_x,     local_y),     child_slot, 0), params.mono_flags);
    let p10 = maybe_binarize_mono(textureLoad(atlas_src, vec2<i32>(local_x + 1, local_y),     child_slot, 0), params.mono_flags);
    let p01 = maybe_binarize_mono(textureLoad(atlas_src, vec2<i32>(local_x,     local_y + 1), child_slot, 0), params.mono_flags);
    let p11 = maybe_binarize_mono(textureLoad(atlas_src, vec2<i32>(local_x + 1, local_y + 1), child_slot, 0), params.mono_flags);

    // Alpha-weighted (premultiplied) box filter prevents dark halos around anti-aliased ink
    let a0 = p00.a;
    let a1 = p10.a;
    let a2 = p01.a;
    let a3 = p11.a;
    let sum_a = a0 + a1 + a2 + a3;

    var out_px: vec4<f32>;
    if (sum_a <= 1e-5) {
        out_px = vec4<f32>(0.0);
    } else {
        let rgb = (p00.rgb * a0 + p10.rgb * a1 + p01.rgb * a2 + p11.rgb * a3) / sum_a;
        out_px = vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(sum_a * 0.25, 0.0, 1.0));
    }

    textureStore(dst_tiles, vec2<i32>(i32(gid.x), i32(gid.y)), out_px);
}
"#;

/// Fullscreen-triangle pass that expands one RGBA8 atlas slot (`instance_index` = slot) into a
/// `Rgba16Float` 256×256 render target (stroke working tiles), replacing the same-format
/// `copy_texture_to_texture` the old `Rgba16Float` atlas allowed.
const SLOT_TO_F16_WGSL: &str = r#"
@group(0) @binding(0) var atlas: texture_2d_array<f32>;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) @interpolate(flat) slot: u32,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
    let uv = vec2<f32>(f32((vi << 1u) & 2u), f32(vi & 2u));
    var o: VsOut;
    o.pos = vec4<f32>(uv * 2.0 - 1.0, 0.0, 1.0);
    o.slot = ii;
    return o;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return textureLoad(atlas, vec2<i32>(in.pos.xy), i32(in.slot), 0);
}
"#;

pub(crate) struct SlotToF16 {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct MipmapUniforms {
    child_slots: [i32; 4],
    mono_flags: [u32; 4],
}

/// Compact `Copy` key identifying a single GPU-resident tile slice inside the L1 VRAM atlas.
/// Uses interned `u32` IDs for `doc_id` and `layer_id` (zero per-tile heap `String` allocations).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct GpuTileKey {
    pub doc_id: u32,
    pub layer_id: u32,
    pub lod: u8,
    pub coord: TileCoord,
}

#[derive(Debug, Clone)]
struct SlotRecord {
    key: Option<GpuTileKey>,
    solid_color: Option<[u16; 4]>,
    version: u64,
    last_access_seq: u64,
    pin_count: u32,
    in_flight_gen: u64,
    ref_bit: bool,
}

impl SlotRecord {
    #[inline]
    fn empty() -> Self {
        Self {
            key: None,
            solid_color: None,
            version: 0,
            last_access_seq: 0,
            pin_count: 0,
            in_flight_gen: 0,
            ref_bit: false,
        }
    }

    #[inline]
    fn is_free(&self) -> bool {
        self.key.is_none() && self.solid_color.is_none() && self.pin_count == 0
    }

    #[inline]
    fn is_protected(&self, active_in_flight_gen: u64) -> bool {
        self.pin_count > 0
            || (active_in_flight_gen != 0 && self.in_flight_gen == active_in_flight_gen)
    }
}

/// O(1) amortized Clock (Second-Chance LRU) victim selector that strictly skips pinned
/// and current-frame in-flight slots.
/// Returns `None` if every single slot in `slots` is currently pinned or in-flight.
fn select_clock_victim(
    slots: &mut [SlotRecord],
    hand: &mut usize,
    active_in_flight_gen: u64,
) -> Option<usize> {
    let n = slots.len();
    if n == 0 {
        return None;
    }
    let mut idx = *hand % n;
    // Two full revolutions guarantee finding any unpinned/non-in-flight slot (first pass clears ref_bit, second evicts).
    for _ in 0..(n * 2) {
        let rec = &mut slots[idx];
        if !rec.is_protected(active_in_flight_gen) {
            if !rec.ref_bit {
                *hand = (idx + 1) % n;
                return Some(idx);
            }
            rec.ref_bit = false;
        }
        idx += 1;
        if idx == n {
            idx = 0;
        }
    }
    None
}

/// Extreme fallback only if every slot in the atlas is simultaneously pinned/in-flight and cannot grow.
/// Strictly prefers unpinned (`pin_count == 0`) slots over pinned slots, and non-in-flight over in-flight,
/// and NEVER resets `pin_count` (preserving caller ref-counting).
fn select_oldest_pinned_fallback(slots: &[SlotRecord], active_in_flight_gen: u64) -> usize {
    let mut best_unpinned_non_inflight: Option<(usize, u64)> = None;
    let mut best_unpinned_inflight: Option<(usize, u64)> = None;
    let mut best_pinned_non_inflight: Option<(usize, u64)> = None;
    let mut best_any: Option<(usize, u64)> = None;

    for (i, rec) in slots.iter().enumerate() {
        let is_pinned = rec.pin_count > 0;
        let is_inflight = active_in_flight_gen != 0 && rec.in_flight_gen == active_in_flight_gen;
        let seq = rec.last_access_seq;
        if !is_pinned && !is_inflight {
            if best_unpinned_non_inflight.map_or(true, |(_, s)| seq < s) {
                best_unpinned_non_inflight = Some((i, seq));
            }
        } else if !is_pinned {
            if best_unpinned_inflight.map_or(true, |(_, s)| seq < s) {
                best_unpinned_inflight = Some((i, seq));
            }
        } else if !is_inflight {
            if best_pinned_non_inflight.map_or(true, |(_, s)| seq < s) {
                best_pinned_non_inflight = Some((i, seq));
            }
        }
        if best_any.map_or(true, |(_, s)| seq < s) {
            best_any = Some((i, seq));
        }
    }

    best_unpinned_non_inflight
        .or(best_unpinned_inflight)
        .or(best_pinned_non_inflight)
        .or(best_any)
        .map(|(i, _)| i)
        .unwrap_or(0)
}

fn pop_free_slot(slots: &[SlotRecord], free_list: &mut Vec<u32>) -> Option<usize> {
    while let Some(s) = free_list.pop() {
        let idx = s as usize;
        if idx < slots.len() && slots[idx].is_free() {
            return Some(idx);
        }
    }
    None
}

/// Live L1 GPU VRAM tile atlas telemetry.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GpuPoolStats {
    pub slots_used: u32,
    pub slots_capacity: u32,
    pub used_bytes: u64,
    pub capacity_bytes: u64,
    pub evictions: u64,
    pub mipmaps_generated: u64,
}

/// Color `Rgba8Unorm` `Texture2DArray` backing store held behind an `Option` so shrinking can
/// strictly drop the old D3D12 resource BEFORE allocating the smaller replacement (zero 2× peak).
struct ColorGpuAtlas {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
}

/// Lazily-allocated `R8Unorm` `Texture2DArray` storing sparse `256×256` 8-bit layer mask tiles
/// (64 KB/slot). Allocated only when a document actually renders or uploads layer mask tiles.
struct MaskGpuAtlas {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    capacity: u32,
    slots: Vec<SlotRecord>,
    free_slots: Vec<u32>,
    clock_hand: usize,
    key_to_slot: FxHashMap<GpuTileKey, u32>,
}

/// Lazily-allocated `R16Float` `Texture2DArray` storing sparse `256×256` impasto heightfield tiles
/// (128 KB/slot). Allocated only when a document actually paints or loads impasto height tiles.
struct ImpastoGpuAtlas {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    capacity: u32,
    slots: Vec<SlotRecord>,
    free_slots: Vec<u32>,
    clock_hand: usize,
    key_to_slot: FxHashMap<GpuTileKey, u32>,
}

/// Job descriptor for batched GPU compute mipmap generation (`generate_mipmap_batch`).
#[derive(Debug, Clone)]
pub struct MipmapBatchJob {
    pub parent_key: GpuTileKey,
    pub child_slots: [Option<u32>; 4],
    pub version: u64,
}

/// L1 GPU VRAM tiled atlas (`256×256×N` `Rgba8Unorm`) + LRU allocator + compute mipmap generator.
pub struct GpuTilePool {
    atlas_id: u64,
    color_atlas: Option<ColorGpuAtlas>,
    capacity: u32,
    max_grow_capacity: u32,

    // Dedicated 256×256 Rgba8Unorm storage texture for compute mipmap output
    mipmap_scratch_tex: wgpu::Texture,
    mipmap_scratch_view: wgpu::TextureView,
    mipmap_bgl: wgpu::BindGroupLayout,
    mipmap_uniform_buf: wgpu::Buffer,
    mipmap_uniform_cap: usize,
    mipmap_uniform_staging: Vec<u8>,
    mipmap_bind_group: Option<wgpu::BindGroup>,
    mipmap_pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    slot_to_f16: Arc<OnceLock<SlotToF16>>,
    /// Bind group for the atlas with this id.
    slot_to_f16_bind_group: Option<(u64, wgpu::BindGroup)>,

    // Lazily-allocated R8Unorm 2D array pool for non-destructive 8-bit layer mask tiles (64 KB/slot)
    mask_atlas: Option<MaskGpuAtlas>,
    mask_desired_capacity: u32,
    mask_max_capacity: u32,
    _dummy_mask_tex: wgpu::Texture,
    dummy_mask_view: wgpu::TextureView,

    // Lazily-allocated R16Float 2D array pool for persistent 3D impasto heightfield tiles (128 KB/slot)
    impasto_atlas: Option<ImpastoGpuAtlas>,
    impasto_atlas_id: u64,
    impasto_desired_capacity: u32,
    impasto_max_capacity: u32,
    _dummy_impasto_tex: wgpu::Texture,
    dummy_impasto_view: wgpu::TextureView,

    // Reusable CPU upload scratch buffers (eliminates per-tile 256 KB heap allocations!)
    upload_rgba8_scratch: Vec<u8>,
    upload_r16f_scratch: Vec<u8>,
    upload_mask8_scratch: Vec<u8>,
    // Lazily-allocated reusable double-buffered staging ring (8 tiles = 4 MiB each) so batch tile
    // uploads NEVER create hundreds of per-tile `CreateCommittedResource` D3D12 upload buffers!
    upload_staging_bufs: [Option<wgpu::Buffer>; 2],
    upload_staging_inflight: [Option<wgpu::SubmissionIndex>; 2],
    upload_staging_next: usize,

    // Compact string interners so tile lookups on the render thread perform ZERO heap allocations
    doc_intern: HashMap<String, u32>,
    next_doc_id: u32,
    layer_intern: HashMap<String, u32>,
    next_layer_id: u32,

    slots: Vec<SlotRecord>,
    free_slots: Vec<u32>,
    clock_hand: usize,
    key_to_slot: FxHashMap<GpuTileKey, u32>,
    solid_color_to_slot: FxHashMap<[u16; 4], u32>,
    pinned_slots_count: u32,
    in_flight_gen: u64,
    next_in_flight_gen: u64,
    access_seq: u64,
    frame_counter: u64,
    evictions: u64,
    color_atlas_evictions: u64,
    color_atlas_grows: u64,
    mipmaps_generated: u64,
    mipmap_submits: u64,
}

impl GpuTilePool {
    /// Creates a new L1 GPU VRAM tile atlas capped strictly at `vram_budget_bytes` (clamped safely
    /// to hardware `max_texture_array_layers`, minimum 16 slots so small test pools always work).
    ///
    /// Starts with a compact initial allocation (`<= 64` color slots = 16 MiB) and grows on demand
    /// in fixed steps strictly capped at `vram_budget_bytes`. Both mask and impasto atlases are
    /// allocated lazily on first use (0 bytes until a layer actually has mask or impasto tiles).
    pub fn new(device: &wgpu::Device, vram_budget_bytes: u64) -> Self {
        let max_layers = device
            .limits()
            .max_texture_array_layers
            .max(MIN_POOL_CAPACITY);
        let budget_slots = (vram_budget_bytes / ATLAS_SLOT_BYTES as u64)
            .clamp(MIN_POOL_CAPACITY as u64, max_layers as u64) as u32;
        let max_grow_capacity = budget_slots;
        let capacity = budget_slots.min(INITIAL_POOL_CAPACITY);
        let mask_max_capacity = (max_grow_capacity / 4).clamp(MIN_POOL_CAPACITY, max_layers);
        let mask_desired_capacity = mask_max_capacity.min(INITIAL_MASK_CAPACITY);
        let impasto_max_capacity = (max_grow_capacity / 2).clamp(MIN_POOL_CAPACITY, max_layers);
        let impasto_desired_capacity = impasto_max_capacity.min(INITIAL_IMPASTO_CAPACITY);

        let (atlas_texture, atlas_array_view) = Self::create_atlas_texture(device, capacity);
        let (_dummy_mask_tex, dummy_mask_view) = Self::create_dummy_mask_atlas(device);

        let (mipmap_scratch_tex, mipmap_scratch_view) = Self::create_mipmap_scratch(device, 1);

        let mipmap_uniform_cap = 64usize;
        let mipmap_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-mipmap-uniforms-dyn"),
            size: mipmap_uniform_cap as u64 * MIPMAP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let mipmap_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-mipmap-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: NonZeroU64::new(
                            std::mem::size_of::<MipmapUniforms>() as u64,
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
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: ATLAS_COLOR_FORMAT,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
            ],
        });

        let mipmap_bind_group = Self::create_mipmap_bind_group(
            device,
            &mipmap_bgl,
            &mipmap_uniform_buf,
            &atlas_array_view,
            &mipmap_scratch_view,
        );

        let mipmap_pipeline = Arc::new(OnceLock::new());

        let slots = (0..capacity).map(|_| SlotRecord::empty()).collect();
        let free_slots: Vec<u32> = (0..capacity).rev().collect();

        let (_dummy_impasto_tex, dummy_impasto_view) = Self::create_dummy_impasto_atlas(device);

        Self {
            atlas_id: NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed),
            color_atlas: Some(ColorGpuAtlas {
                texture: atlas_texture,
                view: atlas_array_view,
            }),
            capacity,
            max_grow_capacity,
            mipmap_scratch_tex,
            mipmap_scratch_view,
            mipmap_bgl,
            mipmap_uniform_buf,
            mipmap_uniform_cap,
            mipmap_uniform_staging: Vec::with_capacity(64 * MIPMAP_UNIFORM_STRIDE as usize),
            mipmap_bind_group: Some(mipmap_bind_group),
            mipmap_pipeline,
            slot_to_f16: Arc::new(OnceLock::new()),
            slot_to_f16_bind_group: None,
            mask_atlas: None,
            mask_desired_capacity,
            mask_max_capacity,
            _dummy_mask_tex,
            dummy_mask_view,
            impasto_atlas: None,
            impasto_atlas_id: 0,
            impasto_desired_capacity,
            impasto_max_capacity,
            _dummy_impasto_tex,
            dummy_impasto_view,
            upload_rgba8_scratch: Vec::new(),
            upload_r16f_scratch: Vec::new(),
            upload_mask8_scratch: Vec::new(),
            upload_staging_bufs: [None, None],
            upload_staging_inflight: [None, None],
            upload_staging_next: 0,
            doc_intern: HashMap::with_capacity(8),
            next_doc_id: 1,
            layer_intern: HashMap::with_capacity(64),
            next_layer_id: 1,
            slots,
            free_slots,
            clock_hand: 0,
            key_to_slot: FxHashMap::with_capacity_and_hasher(
                capacity as usize,
                Default::default(),
            ),
            solid_color_to_slot: FxHashMap::with_capacity_and_hasher(8, Default::default()),
            pinned_slots_count: 0,
            in_flight_gen: 0,
            next_in_flight_gen: 1,
            access_seq: 1,
            frame_counter: 1,
            evictions: 0,
            color_atlas_evictions: 0,
            color_atlas_grows: 0,
            mipmaps_generated: 0,
            mipmap_submits: 0,
        }
    }

    pub(crate) fn with_shared_mipmap(
        mut self,
        device: &wgpu::Device,
        bgl: wgpu::BindGroupLayout,
        pipeline: Arc<OnceLock<wgpu::ComputePipeline>>,
    ) -> Self {
        self.mipmap_bgl = bgl;
        let atlas_view = &self.color_atlas().view;
        self.mipmap_bind_group = Some(Self::create_mipmap_bind_group(
            device,
            &self.mipmap_bgl,
            &self.mipmap_uniform_buf,
            atlas_view,
            &self.mipmap_scratch_view,
        ));
        self.mipmap_pipeline = pipeline;
        self
    }

    #[inline]
    fn color_atlas(&self) -> &ColorGpuAtlas {
        self.color_atlas
            .as_ref()
            .expect("GpuTilePool color atlas must be present")
    }

    #[inline]
    fn initial_capacity(&self) -> u32 {
        self.max_grow_capacity
            .min(INITIAL_POOL_CAPACITY)
            .max(MIN_POOL_CAPACITY.min(self.max_grow_capacity))
    }

    pub(crate) fn mipmap_prewarm_handles(
        &self,
    ) -> (wgpu::BindGroupLayout, Arc<OnceLock<wgpu::ComputePipeline>>) {
        (self.mipmap_bgl.clone(), Arc::clone(&self.mipmap_pipeline))
    }

    pub(crate) fn compile_mipmap_pipeline(
        device: &wgpu::Device,
        mipmap_bgl: &wgpu::BindGroupLayout,
    ) -> wgpu::ComputePipeline {
        let _stall = crate::shader_stall::compiling("mipmap_pipeline");
        let mipmap_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-mipmap-compute-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(MIPMAP_COMPUTE_WGSL)),
        });
        let mipmap_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-mipmap-pl"),
            bind_group_layouts: &[Some(mipmap_bgl)],
            immediate_size: 0,
        });
        device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("ink-mipmap-compute-pipeline"),
            layout: Some(&mipmap_pl),
            module: &mipmap_shader,
            entry_point: Some("cs_downsample"),
            compilation_options: Default::default(),
            cache: None,
        })
    }

    fn create_mipmap_bind_group(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        uniform_buf: &wgpu::Buffer,
        atlas_view: &wgpu::TextureView,
        scratch_view: &wgpu::TextureView,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-mipmap-bg"),
            layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: uniform_buf,
                        offset: 0,
                        size: NonZeroU64::new(std::mem::size_of::<MipmapUniforms>() as u64),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(atlas_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(scratch_view),
                },
            ],
        })
    }

    /// Allocates a horizontal 2D tile strip (`(256 * layers) × 256`, `D2`, 1 layer) instead of a
    /// `D2Array` storage texture (`RWTexture2DArray` UAV), avoiding an Intel Iris Xe DX12
    /// cold-shader-cache driver bug where compute dispatches binding `RWTexture2DArray` drop output.
    fn create_mipmap_scratch(
        device: &wgpu::Device,
        layers: u32,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let layers = layers.max(1);
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-mipmap-scratch-rgba8"),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32 * layers,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: ATLAS_COLOR_FORMAT,
            usage: wgpu::TextureUsages::STORAGE_BINDING | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = tex.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-mipmap-scratch-strip"),
            dimension: Some(wgpu::TextureViewDimension::D2),
            ..Default::default()
        });
        (tex, view)
    }

    fn ensure_mipmap_uniform_capacity(&mut self, device: &wgpu::Device, needed: usize) {
        if needed <= self.mipmap_uniform_cap {
            return;
        }
        let new_cap = needed.next_power_of_two().max(64);
        self.mipmap_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-mipmap-uniforms-dyn"),
            size: new_cap as u64 * MIPMAP_UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.mipmap_uniform_cap = new_cap;
        let atlas_view = &self.color_atlas().view;
        self.mipmap_bind_group = Some(Self::create_mipmap_bind_group(
            device,
            &self.mipmap_bgl,
            &self.mipmap_uniform_buf,
            atlas_view,
            &self.mipmap_scratch_view,
        ));
    }

    pub(crate) fn slot_to_f16_handle(&self) -> Arc<OnceLock<SlotToF16>> {
        Arc::clone(&self.slot_to_f16)
    }

    pub(crate) fn with_slot_to_f16(mut self, cell: Arc<OnceLock<SlotToF16>>) -> Self {
        self.slot_to_f16 = cell;
        self.slot_to_f16_bind_group = None;
        self
    }

    pub(crate) fn compile_slot_to_f16(device: &wgpu::Device) -> SlotToF16 {
        let _stall = crate::shader_stall::compiling("slot_to_f16");
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink-atlas-slot-to-f16-bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-atlas-slot-to-f16"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(SLOT_TO_F16_WGSL)),
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-atlas-slot-to-f16-pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-atlas-slot-to-f16-pipeline"),
            layout: Some(&layout),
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
                    format: wgpu::TextureFormat::Rgba16Float,
                    blend: None,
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
        SlotToF16 { bgl, pipeline }
    }

    /// Encodes a render pass that expands RGBA8 atlas slot `src_slot` into the `Rgba16Float`
    /// 256×256 render target `dst` (a stroke working-tile slice).
    pub fn encode_copy_slot_to_rgba16f(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        src_slot: u32,
        dst: &wgpu::TextureView,
    ) {
        let atlas_id = self.atlas_id;
        let stf = self
            .slot_to_f16
            .get_or_init(|| Self::compile_slot_to_f16(device));
        if self.slot_to_f16_bind_group.as_ref().map(|(id, _)| *id) != Some(atlas_id) {
            let view = &self
                .color_atlas
                .as_ref()
                .expect("GpuTilePool color atlas must be present")
                .view;
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("ink-atlas-slot-to-f16-bg"),
                layout: &stf.bgl,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(view),
                }],
            });
            self.slot_to_f16_bind_group = Some((atlas_id, bg));
        }
        let bg = &self.slot_to_f16_bind_group.as_ref().expect("slot-to-f16 bind group").1;
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-atlas-slot-to-f16-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: dst,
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
        pass.set_pipeline(&stf.pipeline);
        pass.set_bind_group(0, bg, &[]);
        pass.draw(0..3, src_slot..src_slot + 1);
        // Keep the source slot protected while the unsubmitted encoder references it.
        if let Some(rec) = self.slots.get_mut(src_slot as usize) {
            if self.in_flight_gen != 0 {
                rec.in_flight_gen = self.in_flight_gen;
            }
        }
    }

    /// Unique monotonic ID for this pool's color+mask atlas texture views (for compositor BG caching).
    #[inline]
    pub fn atlas_id(&self) -> u64 {
        self.atlas_id
    }

    /// Unique monotonic ID for the lazily-allocated impasto height atlas (`0` while dummy 1×1 is bound).
    #[inline]
    pub fn impasto_atlas_id(&self) -> u64 {
        self.impasto_atlas_id
    }

    /// Interns a document ID string into a compact `u32` (zero heap allocations on cache hit).
    #[inline]
    pub fn intern_doc(&mut self, doc_id: &str) -> u32 {
        if let Some(&id) = self.doc_intern.get(doc_id) {
            return id;
        }
        let id = self.next_doc_id;
        self.next_doc_id = self.next_doc_id.saturating_add(1);
        self.doc_intern.insert(doc_id.to_string(), id);
        id
    }

    /// Interns a layer ID string into a compact `u32` (zero heap allocations on cache hit).
    #[inline]
    pub fn intern_layer(&mut self, layer_id: &str) -> u32 {
        if let Some(&id) = self.layer_intern.get(layer_id) {
            return id;
        }
        let id = self.next_layer_id;
        self.next_layer_id = self.next_layer_id.saturating_add(1);
        self.layer_intern.insert(layer_id.to_string(), id);
        id
    }

    #[inline]
    pub fn lookup_doc_id(&self, doc_id: &str) -> Option<u32> {
        self.doc_intern.get(doc_id).copied()
    }

    #[inline]
    pub fn lookup_layer_id(&self, layer_id: &str) -> Option<u32> {
        self.layer_intern.get(layer_id).copied()
    }

    /// Convenience helper building a compact `GpuTileKey` using the pool's string interner.
    #[inline]
    pub fn make_key(&mut self, doc_id: &str, layer_id: &str, lod: u8, coord: TileCoord) -> GpuTileKey {
        let doc_id = self.intern_doc(doc_id);
        let layer_id = self.intern_layer(layer_id);
        GpuTileKey {
            doc_id,
            layer_id,
            lod,
            coord,
        }
    }

    /// Read-only key builder that returns `None` if `doc_id` or `layer_id` has never been interned.
    #[inline]
    pub fn try_make_key(
        &self,
        doc_id: &str,
        layer_id: &str,
        lod: u8,
        coord: TileCoord,
    ) -> Option<GpuTileKey> {
        Some(GpuTileKey {
            doc_id: self.lookup_doc_id(doc_id)?,
            layer_id: self.lookup_layer_id(layer_id)?,
            lod,
            coord,
        })
    }

    /// Total GPU queue submissions issued for mipmap generation (for perf telemetry/tests).
    #[inline]
    pub fn mipmap_submits(&self) -> u64 {
        self.mipmap_submits
    }

    fn create_dummy_impasto_atlas(device: &wgpu::Device) -> (wgpu::Texture, wgpu::TextureView) {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-dummy-impasto-r16f"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-dummy-impasto-r16f-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        (texture, view)
    }

    fn create_impasto_atlas(device: &wgpu::Device, capacity: u32) -> ImpastoGpuAtlas {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-l1-impasto-atlas-r16f"),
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
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-l1-impasto-atlas-r16f-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        let slots = (0..capacity).map(|_| SlotRecord::empty()).collect();
        let free_slots: Vec<u32> = (0..capacity).rev().collect();
        ImpastoGpuAtlas {
            texture,
            view,
            capacity,
            slots,
            free_slots,
            clock_hand: 0,
            key_to_slot: FxHashMap::with_capacity_and_hasher(
                capacity as usize,
                Default::default(),
            ),
        }
    }

    fn create_atlas_texture(
        device: &wgpu::Device,
        capacity: u32,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-l1-tile-atlas-rgba8"),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: capacity,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: ATLAS_COLOR_FORMAT,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-l1-tile-atlas-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        (texture, view)
    }

    fn create_dummy_mask_atlas(device: &wgpu::Device) -> (wgpu::Texture, wgpu::TextureView) {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-dummy-mask-r8"),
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
        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-dummy-mask-r8-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        (texture, view)
    }

    fn create_mask_atlas_struct(device: &wgpu::Device, capacity: u32) -> MaskGpuAtlas {
        let (texture, view) = Self::create_mask_atlas(device, capacity);
        let slots = (0..capacity).map(|_| SlotRecord::empty()).collect();
        let free_slots: Vec<u32> = (0..capacity).rev().collect();
        MaskGpuAtlas {
            texture,
            view,
            capacity,
            slots,
            free_slots,
            clock_hand: 0,
            key_to_slot: FxHashMap::with_capacity_and_hasher(
                capacity as usize,
                Default::default(),
            ),
        }
    }

    fn create_mask_atlas(
        device: &wgpu::Device,
        capacity: u32,
    ) -> (wgpu::Texture, wgpu::TextureView) {
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-l1-mask-atlas-r8"),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: capacity,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-l1-mask-atlas-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        (texture, view)
    }

    #[inline]
    pub fn begin_frame(&mut self) {
        self.frame_counter = self.frame_counter.saturating_add(1);
    }

    /// Marks the start of a render `CommandEncoder` recording pass. Any color slot uploaded,
    /// pinned, or looked up until [`Self::end_frame_in_flight`] (or [`Self::unpin_all_pinned`])
    /// is protected from LRU eviction so earlier draw calls in the unsubmitted encoder can never
    /// have their backing slice overwritten.
    #[inline]
    pub fn begin_frame_in_flight(&mut self) {
        let gen = self.next_in_flight_gen.max(1);
        self.next_in_flight_gen = gen.wrapping_add(1).max(1);
        self.in_flight_gen = gen;
    }

    /// Releases current-frame in-flight slot protection after command submission completes.
    #[inline]
    pub fn end_frame_in_flight(&mut self) {
        self.in_flight_gen = 0;
    }

    /// Returns whether a color atlas slot is referenced by the current unsubmitted encoder.
    #[inline]
    pub fn is_slot_in_flight(&self, slot: u32) -> bool {
        self.in_flight_gen != 0
            && self
                .slots
                .get(slot as usize)
                .is_some_and(|rec| rec.in_flight_gen == self.in_flight_gen)
    }

    /// Total color atlas LRU evictions recorded (separate from mask/impasto pools).
    #[inline]
    pub fn color_atlas_evictions(&self) -> u64 {
        self.color_atlas_evictions
    }

    /// Total times the color atlas dynamically grew to prevent dropping in-flight tiles.
    #[inline]
    pub fn color_atlas_grows(&self) -> u64 {
        self.color_atlas_grows
    }

    /// Maximum slot capacity the color atlas may grow to under multi-layer VRAM pressure.
    #[inline]
    pub fn max_grow_capacity(&self) -> u32 {
        self.max_grow_capacity
    }

    #[cfg(test)]
    pub(crate) fn set_max_grow_capacity_for_test(&mut self, cap: u32) {
        self.max_grow_capacity = cap.max(self.capacity);
    }

    #[inline]
    fn next_access_seq(&mut self) -> u64 {
        self.access_seq = self.access_seq.saturating_add(1);
        self.access_seq
    }

    /// Pins a color atlas slot so LRU eviction will NEVER evict it until unpinned.
    /// Reference-counted so overlapping/nested pin scopes compose cleanly.
    #[inline]
    pub fn pin_slot(&mut self, slot: u32) {
        let gen = self.in_flight_gen;
        if let Some(rec) = self.slots.get_mut(slot as usize) {
            if rec.pin_count == 0 {
                self.pinned_slots_count = self.pinned_slots_count.saturating_add(1);
            }
            rec.pin_count = rec.pin_count.saturating_add(1);
            if gen != 0 {
                rec.in_flight_gen = gen;
            }
        }
    }

    /// Decrements the pin count for a color atlas slot.
    #[inline]
    pub fn unpin_slot(&mut self, slot: u32) {
        if let Some(rec) = self.slots.get_mut(slot as usize) {
            if rec.pin_count > 0 {
                rec.pin_count -= 1;
                if rec.pin_count == 0 {
                    self.pinned_slots_count = self.pinned_slots_count.saturating_sub(1);
                }
            }
        }
    }

    /// Returns whether a color atlas slot currently has a non-zero pin count.
    #[inline]
    pub fn is_slot_pinned(&self, slot: u32) -> bool {
        self.slots
            .get(slot as usize)
            .is_some_and(|rec| rec.pin_count > 0)
    }

    /// Number of color atlas slots currently unpinned and available for LRU eviction.
    #[inline]
    pub fn unpinned_slot_count(&self) -> u32 {
        self.capacity.saturating_sub(self.pinned_slots_count)
    }

    /// Pins a mask atlas slot so LRU eviction will not evict it until unpinned.
    #[inline]
    pub fn pin_mask_slot(&mut self, slot: u32) {
        if let Some(atlas) = self.mask_atlas.as_mut() {
            if let Some(rec) = atlas.slots.get_mut(slot as usize) {
                rec.pin_count = rec.pin_count.saturating_add(1);
            }
        }
    }

    /// Unpins a mask atlas slot.
    #[inline]
    pub fn unpin_mask_slot(&mut self, slot: u32) {
        if let Some(atlas) = self.mask_atlas.as_mut() {
            if let Some(rec) = atlas.slots.get_mut(slot as usize) {
                rec.pin_count = rec.pin_count.saturating_sub(1);
            }
        }
    }

    /// Most mask tiles the atlas can hold at once, after growing.
    pub fn mask_slot_limit(&self) -> usize {
        let current = self.mask_atlas.as_ref().map_or(0, |atlas| atlas.capacity);
        self.mask_max_capacity.max(current) as usize
    }

    /// Mask tiles that fit without overwriting a pinned one.
    pub fn unpinned_mask_slots(&self) -> usize {
        let pinned = self
            .mask_atlas
            .as_ref()
            .map_or(0, |atlas| atlas.slots.iter().filter(|rec| rec.pin_count > 0).count());
        self.mask_slot_limit() - pinned
    }

    /// Unpins every mask atlas slot. Draws that use them must be submitted before.
    pub fn unpin_all_mask_slots(&mut self) {
        if let Some(atlas) = self.mask_atlas.as_mut() {
            for rec in &mut atlas.slots {
                rec.pin_count = 0;
            }
        }
    }

    /// Pins an impasto heightfield atlas slot so LRU eviction will not evict it until unpinned.
    #[inline]
    pub fn pin_impasto_slot(&mut self, slot: u32) {
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            if let Some(rec) = atlas.slots.get_mut(slot as usize) {
                rec.pin_count = rec.pin_count.saturating_add(1);
            }
        }
    }

    /// Unpins an impasto heightfield atlas slot.
    #[inline]
    pub fn unpin_impasto_slot(&mut self, slot: u32) {
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            if let Some(rec) = atlas.slots.get_mut(slot as usize) {
                rec.pin_count = rec.pin_count.saturating_sub(1);
            }
        }
    }

    /// Releases all pins and in-flight frame protection across color, mask, and impasto pools
    /// (typically at frame end).
    pub fn unpin_all_pinned(&mut self) {
        for rec in &mut self.slots {
            rec.pin_count = 0;
        }
        self.pinned_slots_count = 0;
        self.in_flight_gen = 0;
        self.unpin_all_mask_slots();
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            for rec in &mut atlas.slots {
                rec.pin_count = 0;
            }
        }
    }

    #[inline]
    pub fn impasto_capacity(&self) -> u32 {
        self.impasto_atlas
            .as_ref()
            .map(|a| a.capacity)
            .unwrap_or(self.impasto_desired_capacity)
    }

    #[inline]
    pub fn atlas_texture(&self) -> &wgpu::Texture {
        &self.color_atlas().texture
    }

    #[inline]
    pub fn atlas_view(&self) -> &wgpu::TextureView {
        &self.color_atlas().view
    }

    /// Returns the lazily-allocated `R8Unorm` mask `Texture2DArray` view
    /// (or a 1×1×1 dummy view when no mask tiles have been uploaded yet).
    #[inline]
    pub fn mask_atlas_view(&self) -> &wgpu::TextureView {
        self.mask_atlas
            .as_ref()
            .map(|a| &a.view)
            .unwrap_or(&self.dummy_mask_view)
    }

    #[inline]
    pub fn mask_atlas_texture(&self) -> &wgpu::Texture {
        self.mask_atlas
            .as_ref()
            .map(|a| &a.texture)
            .unwrap_or(&self._dummy_mask_tex)
    }

    #[inline]
    pub fn has_mask_atlas(&self) -> bool {
        self.mask_atlas.is_some()
    }

    /// Returns the lazily-allocated `R16Float` impasto heightfield `Texture2DArray` view
    /// (or a 1×1×1 dummy view when no impasto tiles exist yet).
    #[inline]
    pub fn impasto_atlas_view(&self) -> &wgpu::TextureView {
        self.impasto_atlas
            .as_ref()
            .map(|a| &a.view)
            .unwrap_or(&self.dummy_impasto_view)
    }

    /// Ensures the `R16Float` impasto atlas is allocated and returns a reference to its texture.
    /// Increments `impasto_atlas_id` on lazy creation so cached bind groups rebind away from the 1×1 dummy!
    pub fn ensure_impasto_atlas_texture(&mut self, device: &wgpu::Device) -> &wgpu::Texture {
        let cap = self.impasto_desired_capacity;
        let impasto_id = &mut self.impasto_atlas_id;
        let atlas = self.impasto_atlas.get_or_insert_with(|| {
            *impasto_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
            Self::create_impasto_atlas(device, cap)
        });
        &atlas.texture
    }

    #[inline]
    pub fn has_impasto_atlas(&self) -> bool {
        self.impasto_atlas.is_some()
    }

    #[inline]
    pub fn capacity(&self) -> u32 {
        self.capacity
    }

    #[inline]
    pub fn mask_capacity(&self) -> u32 {
        self.mask_atlas
            .as_ref()
            .map(|a| a.capacity)
            .unwrap_or(self.mask_desired_capacity)
    }

    /// Updates the VRAM budget ceiling in-place if the currently allocated color, mask, and impasto
    /// atlases already fit within `vram_budget_bytes` (ZERO reallocation, ZERO flush, ZERO pipeline
    /// loss). Returns `false` when the pool must shrink below its current allocated capacity.
    pub fn try_update_budget_in_place(
        &mut self,
        device: &wgpu::Device,
        vram_budget_bytes: u64,
    ) -> bool {
        let max_layers = device
            .limits()
            .max_texture_array_layers
            .max(MIN_POOL_CAPACITY);
        let new_budget_slots = (vram_budget_bytes / ATLAS_SLOT_BYTES as u64)
            .clamp(MIN_POOL_CAPACITY as u64, max_layers as u64) as u32;
        let new_mask_max = (new_budget_slots / 4).clamp(MIN_POOL_CAPACITY, max_layers);
        let new_impasto_max = (new_budget_slots / 2).clamp(MIN_POOL_CAPACITY, max_layers);
        let mask_exceeds = self
            .mask_atlas
            .as_ref()
            .is_some_and(|a| a.capacity > new_mask_max);
        let impasto_exceeds = self
            .impasto_atlas
            .as_ref()
            .is_some_and(|a| a.capacity > new_impasto_max);
        if self.capacity > new_budget_slots || mask_exceeds || impasto_exceeds {
            return false;
        }
        self.max_grow_capacity = new_budget_slots;
        self.mask_max_capacity = new_mask_max;
        self.mask_desired_capacity = new_mask_max.min(INITIAL_MASK_CAPACITY);
        self.impasto_max_capacity = new_impasto_max;
        self.impasto_desired_capacity = new_impasto_max.min(INITIAL_IMPASTO_CAPACITY);
        true
    }

    /// Returns `true` if `shrink_if_idle(device, max_resident_to_shrink)` would reclaim GPU VRAM
    /// (so callers can clear cached compositor `BindGroup`s ONLY when an atlas is actually about
    /// to be dropped or shrunk).
    pub fn needs_idle_shrink(&self, max_resident_to_shrink: usize) -> bool {
        if self.pinned_slots_count > 0 || self.in_flight_gen != 0 {
            return false;
        }
        let target_cap = self.initial_capacity();
        let can_shrink_color =
            self.capacity > target_cap && self.key_to_slot.len() <= max_resident_to_shrink;
        let can_drop_mask = self
            .mask_atlas
            .as_ref()
            .is_some_and(|a| a.key_to_slot.is_empty() && a.slots.iter().all(|s| s.pin_count == 0));
        let can_drop_impasto = self
            .impasto_atlas
            .as_ref()
            .is_some_and(|a| a.key_to_slot.is_empty() && a.slots.iter().all(|s| s.pin_count == 0));
        can_shrink_color || can_drop_mask || can_drop_impasto
    }

    /// Shrinks the color atlas back to its small initial slot count when idle/empty (or holding
    /// at most `max_resident_to_shrink` document tiles) and drops empty lazy mask/impasto atlases.
    ///
    /// Strictly waits for GPU idle and drops the old D3D12 texture BEFORE creating the smaller
    /// replacement so peak VRAM never doubles. Callers must clear cached compositor bind groups
    /// first so no stale `BindGroup` keeps old textures alive.
    pub fn shrink_if_idle(
        &mut self,
        device: &wgpu::Device,
        max_resident_to_shrink: usize,
    ) -> bool {
        if self.pinned_slots_count > 0 || self.in_flight_gen != 0 {
            return false;
        }
        let target_cap = self.initial_capacity();
        let can_shrink_color =
            self.capacity > target_cap && self.key_to_slot.len() <= max_resident_to_shrink;
        let can_drop_mask = self
            .mask_atlas
            .as_ref()
            .is_some_and(|a| a.key_to_slot.is_empty() && a.slots.iter().all(|s| s.pin_count == 0));
        let can_drop_impasto = self
            .impasto_atlas
            .as_ref()
            .is_some_and(|a| a.key_to_slot.is_empty() && a.slots.iter().all(|s| s.pin_count == 0));

        if !can_shrink_color && !can_drop_mask && !can_drop_impasto {
            return false;
        }

        let _ = crate::gpu_sync::wait_idle(device);
        self.release_transient_upload_buffers();

        if can_drop_mask {
            if let Some(old) = self.mask_atlas.take() {
                old.texture.destroy();
            }
            self.atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        }
        if can_drop_impasto {
            if let Some(old) = self.impasto_atlas.take() {
                old.texture.destroy();
            }
            self.impasto_atlas_id = 0;
        }
        if can_shrink_color {
            self.key_to_slot.clear();
            self.solid_color_to_slot.clear();
            self.mipmap_bind_group = None;
            if let Some(old) = self.color_atlas.take() {
                old.texture.destroy();
            }
            // Flush wgpu-core deferred resource destruction so D3D12 frees the oversized texture
            // BEFORE allocating the compact initial replacement.
            let _ = device.poll(wgpu::PollType::Poll);

            let (texture, view) = Self::create_atlas_texture(device, target_cap);
            self.mipmap_bind_group = Some(Self::create_mipmap_bind_group(
                device,
                &self.mipmap_bgl,
                &self.mipmap_uniform_buf,
                &view,
                &self.mipmap_scratch_view,
            ));
            self.color_atlas = Some(ColorGpuAtlas { texture, view });
            self.capacity = target_cap;
            self.slots = (0..target_cap).map(|_| SlotRecord::empty()).collect();
            self.free_slots = (0..target_cap).rev().collect();
            self.clock_hand = 0;
            self.atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        } else {
            let _ = device.poll(wgpu::PollType::Poll);
        }
        self.prune_unreferenced_layer_interns();

        true
    }

    /// Deep-idle VRAM compaction (called after 20 s of total inactivity or when the window is
    /// hidden/minimized): if the color atlas expanded well past baseline (`> 256` slots = 128 MiB),
    /// evicts cached tiles and shrinks the atlas back to `initial_capacity()` (32 MiB) so idle
    /// system RAM / UMA footprint stays lean. Visible tiles re-upload cleanly in <30 ms on resume.
    pub fn shrink_oversized_deep_idle(&mut self, device: &wgpu::Device) -> bool {
        if self.pinned_slots_count > 0 || self.in_flight_gen != 0 {
            return false;
        }
        let target_cap = self.initial_capacity();
        let deep_threshold = target_cap.max(256);
        let can_shrink_color = self.capacity > deep_threshold;
        let can_drop_mask = self
            .mask_atlas
            .as_ref()
            .is_some_and(|a| a.slots.iter().all(|s| s.pin_count == 0));
        let can_drop_impasto = self
            .impasto_atlas
            .as_ref()
            .is_some_and(|a| a.slots.iter().all(|s| s.pin_count == 0));
        if !can_shrink_color && !can_drop_mask && !can_drop_impasto {
            return false;
        }
        let _ = crate::gpu_sync::wait_idle(device);
        self.release_transient_upload_buffers();
        if can_drop_mask {
            if let Some(old) = self.mask_atlas.take() {
                old.texture.destroy();
            }
            self.atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        }
        if can_drop_impasto {
            if let Some(old) = self.impasto_atlas.take() {
                old.texture.destroy();
            }
            self.impasto_atlas_id = 0;
        }
        if can_shrink_color {
            self.key_to_slot.clear();
            self.solid_color_to_slot.clear();
            self.mipmap_bind_group = None;
            if let Some(old) = self.color_atlas.take() {
                old.texture.destroy();
            }
            let _ = device.poll(wgpu::PollType::Poll);

            let (texture, view) = Self::create_atlas_texture(device, target_cap);
            self.mipmap_bind_group = Some(Self::create_mipmap_bind_group(
                device,
                &self.mipmap_bgl,
                &self.mipmap_uniform_buf,
                &view,
                &self.mipmap_scratch_view,
            ));
            self.color_atlas = Some(ColorGpuAtlas { texture, view });
            self.capacity = target_cap;
            self.slots = (0..target_cap).map(|_| SlotRecord::empty()).collect();
            self.free_slots = (0..target_cap).rev().collect();
            self.clock_hand = 0;
            self.atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        } else {
            let _ = device.poll(wgpu::PollType::Poll);
        }
        self.prune_unreferenced_layer_interns();
        true
    }

    /// Releases the lazily-allocated reusable upload staging ring buffers (8 MiB max) when idle.
    pub fn release_transient_upload_buffers(&mut self) {
        for slot in &mut self.upload_staging_bufs {
            if let Some(buf) = slot.take() {
                buf.destroy();
            }
        }
        self.upload_staging_inflight = [None, None];
        self.upload_staging_next = 0;
    }

    /// Lightweight O(k) check whether `key` is already resident in VRAM with `expected_version`,
    /// without mutating LRU state or uploading anything.
    #[inline]
    pub fn has_slot_with_version(&self, key: &GpuTileKey, expected_version: u64) -> bool {
        self.key_to_slot
            .get(key)
            .is_some_and(|&slot| self.slots[slot as usize].version == expected_version)
    }

    /// Evicts stale LOD 1..=MAX_TILE_LOD tiles in `dirty_lods` for `(doc_id, layer_id)` without
    /// regenerating them (used on pen-up when non-visible LODs can be rebuilt lazily on demand).
    pub fn evict_dirty_lods(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        dirty_lods: &[Vec<TileCoord>; crate::tiles::LOD_LEVELS],
        skip_lod: Option<u8>,
    ) {
        let Some(&doc_key) = self.doc_intern.get(doc_id) else {
            return;
        };
        let Some(&layer_key) = self.layer_intern.get(layer_id) else {
            return;
        };
        for (lod_idx, coords) in dirty_lods.iter().enumerate() {
            let target_lod = (lod_idx + 1) as u8;
            if skip_lod == Some(target_lod) || coords.is_empty() {
                continue;
            }
            for &coord in coords {
                self.evict_key(&GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: target_lod,
                    coord,
                });
            }
        }
    }

    /// Drops interned layer ids that no resident key (color, mask or impasto) references any
    /// more. Ids come from a monotonic counter, so a re-interned layer never aliases a stale key.
    fn prune_unreferenced_layer_interns(&mut self) {
        let mut live: HashSet<u32> = HashSet::with_capacity(self.layer_intern.len());
        live.extend(self.key_to_slot.keys().map(|k| k.layer_id));
        if let Some(atlas) = self.mask_atlas.as_ref() {
            live.extend(atlas.key_to_slot.keys().map(|k| k.layer_id));
        }
        if let Some(atlas) = self.impasto_atlas.as_ref() {
            live.extend(atlas.key_to_slot.keys().map(|k| k.layer_id));
        }
        self.layer_intern.retain(|_, id| live.contains(id));
    }

    pub fn stats(&self) -> GpuPoolStats {
        let used = (self.key_to_slot.len() + self.solid_color_to_slot.len()) as u32;
        let (mask_used_bytes, mask_cap_bytes) = self
            .mask_atlas
            .as_ref()
            .map(|a| {
                (
                    a.key_to_slot.len() as u64 * (TILE_SIZE * TILE_SIZE) as u64,
                    a.capacity as u64 * (TILE_SIZE * TILE_SIZE) as u64,
                )
            })
            .unwrap_or((0, 0));
        let (imp_used_bytes, imp_cap_bytes) = self
            .impasto_atlas
            .as_ref()
            .map(|a| {
                (
                    a.key_to_slot.len() as u64 * BYTES_R16F as u64,
                    a.capacity as u64 * BYTES_R16F as u64,
                )
            })
            .unwrap_or((0, 0));
        GpuPoolStats {
            slots_used: used,
            slots_capacity: self.capacity,
            used_bytes: used as u64 * ATLAS_SLOT_BYTES as u64 + mask_used_bytes + imp_used_bytes,
            capacity_bytes: self.capacity as u64 * ATLAS_SLOT_BYTES as u64
                + mask_cap_bytes
                + imp_cap_bytes,
            evictions: self.evictions,
            mipmaps_generated: self.mipmaps_generated,
        }
    }

    /// Looks up a resident GPU tile slot and touches its monotonic LRU sequence + clock ref bit.
    pub fn get_slot(&mut self, key: &GpuTileKey) -> Option<u32> {
        let &slot = self.key_to_slot.get(key)?;
        let seq = self.next_access_seq();
        let gen = self.in_flight_gen;
        let rec = &mut self.slots[slot as usize];
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        if gen != 0 {
            rec.in_flight_gen = gen;
        }
        Some(slot)
    }

    /// Looks up a resident shared `SolidColor` VRAM slot and touches its monotonic LRU sequence.
    pub fn get_solid_color_slot(&mut self, rgba16f: [u16; 4]) -> Option<u32> {
        let &slot = self.solid_color_to_slot.get(&rgba16f)?;
        let seq = self.next_access_seq();
        let gen = self.in_flight_gen;
        let rec = &mut self.slots[slot as usize];
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        if gen != 0 {
            rec.in_flight_gen = gen;
        }
        Some(slot)
    }

    /// Ensures a single shared atlas VRAM slot exists for uniform solid color `rgba16f` (keyed by its
    /// exact half-float bits, uploaded as the equivalent RGBA8),
    /// uploading once per unique solid color so full-canvas solid backgrounds consume 1 slot total.
    pub fn ensure_solid_color_slot(&mut self, queue: &wgpu::Queue, rgba16f: [u16; 4]) -> u32 {
        self.ensure_solid_color_slot_inner(None, queue, rgba16f)
    }

    /// Growable variant of [`Self::ensure_solid_color_slot`] that dynamically expands the color
    /// atlas instead of overwriting pinned or in-flight slots.
    pub fn ensure_solid_color_slot_growable(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        rgba16f: [u16; 4],
    ) -> u32 {
        self.ensure_solid_color_slot_inner(Some(device), queue, rgba16f)
    }

    fn ensure_solid_color_slot_inner(
        &mut self,
        device: Option<&wgpu::Device>,
        queue: &wgpu::Queue,
        rgba16f: [u16; 4],
    ) -> u32 {
        if let Some(slot) = self.get_solid_color_slot(rgba16f) {
            return slot;
        }
        let grow = device.map(|d| (d, queue));
        let slot = self.acquire_solid_color_slot_inner(grow, rgba16f);
        let px = crate::tiles::format::f16_pixel_to_rgba8(rgba16f);
        self.upload_rgba8_scratch.resize(ATLAS_SLOT_BYTES, 0);
        for chunk in self.upload_rgba8_scratch.chunks_exact_mut(4) {
            chunk.copy_from_slice(&px);
        }
        Self::write_rgba8_slice(
            &self.color_atlas().texture,
            queue,
            slot,
            &self.upload_rgba8_scratch,
        );
        slot
    }

    /// Looks up a resident GPU tile slot only if its cached version matches `expected_version`.
    pub fn get_slot_if_version(&mut self, key: &GpuTileKey, expected_version: u64) -> Option<u32> {
        let &slot = self.key_to_slot.get(key)?;
        if self.slots[slot as usize].version != expected_version {
            return None;
        }
        let seq = self.next_access_seq();
        let gen = self.in_flight_gen;
        let rec = &mut self.slots[slot as usize];
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        if gen != 0 {
            rec.in_flight_gen = gen;
        }
        Some(slot)
    }

    /// Looks up a resident GPU mask tile slot and touches its monotonic LRU sequence.
    pub fn get_mask_slot(&mut self, key: &GpuTileKey) -> Option<u32> {
        let seq = self.next_access_seq();
        let atlas = self.mask_atlas.as_mut()?;
        let &slot = atlas.key_to_slot.get(key)?;
        let rec = &mut atlas.slots[slot as usize];
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        Some(slot)
    }

    /// Looks up a resident GPU `R16Float` impasto heightfield tile slot and touches its monotonic LRU sequence.
    pub fn get_impasto_slot(&mut self, key: &GpuTileKey) -> Option<u32> {
        let seq = self.next_access_seq();
        let atlas = self.impasto_atlas.as_mut()?;
        let &slot = atlas.key_to_slot.get(key)?;
        let rec = &mut atlas.slots[slot as usize];
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        Some(slot)
    }

    /// Grows the `R16Float` impasto atlas texture array in bounded fixed steps (`+64` slots),
    /// strictly capped at `impasto_max_capacity`.
    fn try_grow_impasto_atlas(&mut self, device: &wgpu::Device, queue: &wgpu::Queue) -> bool {
        let Some(atlas) = self.impasto_atlas.as_mut() else {
            return false;
        };
        let max_layers = device
            .limits()
            .max_texture_array_layers
            .max(MIN_POOL_CAPACITY)
            .min(self.impasto_max_capacity.max(atlas.capacity));
        if atlas.capacity >= max_layers {
            return false;
        }
        let old_cap = atlas.capacity;
        let new_cap = old_cap.saturating_add(IMPASTO_GROW_STEP).min(max_layers);
        if new_cap <= old_cap {
            return false;
        }
        let new_atlas_tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-l1-impasto-atlas-r16f"),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: new_cap,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-impasto-atlas-grow-copy"),
        });
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &atlas.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: &new_atlas_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: old_cap,
            },
        );
        let submission_idx = queue.submit(Some(encoder.finish()));

        atlas.view = new_atlas_tex.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-l1-impasto-atlas-r16f-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });
        let old_tex = std::mem::replace(&mut atlas.texture, new_atlas_tex);
        let _ = device.poll(wgpu::PollType::Wait {
            submission_index: Some(submission_idx),
            timeout: Some(std::time::Duration::from_millis(500)),
        });
        // No `destroy()`: commands recorded earlier in this frame can still use the old atlas
        drop(old_tex);
        let _ = device.poll(wgpu::PollType::Poll);
        atlas.capacity = new_cap;
        atlas.slots.resize_with(new_cap as usize, SlotRecord::empty);
        for s in (old_cap..new_cap).rev() {
            atlas.free_slots.push(s);
        }
        self.impasto_atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        true
    }

    /// Grows the lazily-allocated `R8Unorm` mask atlas texture array in bounded fixed steps (`+64`
    /// slots), strictly capped at `mask_max_capacity`.
    fn try_grow_mask_atlas(&mut self, device: &wgpu::Device, queue: &wgpu::Queue) -> bool {
        let Some(atlas) = self.mask_atlas.as_mut() else {
            return false;
        };
        let max_layers = device
            .limits()
            .max_texture_array_layers
            .max(MIN_POOL_CAPACITY)
            .min(self.mask_max_capacity.max(atlas.capacity));
        if atlas.capacity >= max_layers {
            return false;
        }
        let old_cap = atlas.capacity;
        let new_cap = old_cap.saturating_add(MASK_GROW_STEP).min(max_layers);
        if new_cap <= old_cap {
            return false;
        }
        let (new_tex, new_view) = Self::create_mask_atlas(device, new_cap);
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-mask-atlas-grow-copy"),
        });
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &atlas.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: &new_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: old_cap,
            },
        );
        let submission_idx = queue.submit(Some(encoder.finish()));

        let old_tex = std::mem::replace(&mut atlas.texture, new_tex);
        atlas.view = new_view;
        let _ = device.poll(wgpu::PollType::Wait {
            submission_index: Some(submission_idx),
            timeout: Some(std::time::Duration::from_millis(500)),
        });
        // No `destroy()`: commands recorded earlier in this frame can still use the old atlas
        drop(old_tex);
        let _ = device.poll(wgpu::PollType::Poll);
        atlas.capacity = new_cap;
        atlas.slots.resize_with(new_cap as usize, SlotRecord::empty);
        for s in (old_cap..new_cap).rev() {
            atlas.free_slots.push(s);
        }
        self.atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        true
    }

    /// Pre-sizes the color atlas in a single GPU copy up to `min_capacity`
    /// (clamped strictly to `max_grow_capacity`), avoiding cascading `+64/+128` multi-grow
    /// transient VRAM spikes when opening large 4K documents from the compact 64-slot startup pool.
    pub fn reserve_color_capacity(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        min_capacity: u32,
    ) -> bool {
        let max_layers = device
            .limits()
            .max_texture_array_layers
            .max(MIN_POOL_CAPACITY)
            .min(self.max_grow_capacity.max(self.capacity));
        if min_capacity <= self.capacity || self.capacity >= max_layers {
            return false;
        }
        // Round up to clean step boundaries (64 below 256, 128 at/above 256) strictly capped at max_layers.
        let step = if min_capacity < 256 {
            COLOR_GROW_STEP_SMALL
        } else {
            COLOR_GROW_STEP_LARGE
        };
        let rounded = min_capacity.div_ceil(step).saturating_mul(step);
        let target_cap = rounded.max(min_capacity).min(max_layers);
        self.grow_color_atlas_to(device, queue, target_cap)
    }

    /// Grows the color atlas texture array in bounded fixed steps (`+64` up to 256
    /// slots, `+128` thereafter) strictly capped at `max_grow_capacity`, preserving all resident
    /// slices via GPU copy and rebuilding the compute mipmap bind group.
    pub fn try_grow_color_atlas(&mut self, device: &wgpu::Device, queue: &wgpu::Queue) -> bool {
        let max_layers = device
            .limits()
            .max_texture_array_layers
            .max(MIN_POOL_CAPACITY)
            .min(self.max_grow_capacity.max(self.capacity));
        if self.capacity >= max_layers {
            return false;
        }
        let old_cap = self.capacity;
        let step = if old_cap < 256 {
            COLOR_GROW_STEP_SMALL
        } else {
            COLOR_GROW_STEP_LARGE
        };
        let new_cap = old_cap.saturating_add(step).min(max_layers);
        self.grow_color_atlas_to(device, queue, new_cap)
    }

    fn grow_color_atlas_to(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        new_cap: u32,
    ) -> bool {
        let old_cap = self.capacity;
        if new_cap <= old_cap {
            return false;
        }
        let (new_tex, new_view) = Self::create_atlas_texture(device, new_cap);
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-color-atlas-grow-copy"),
        });
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_atlas().texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: &new_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: old_cap,
            },
        );
        let submission_idx = queue.submit(Some(encoder.finish()));

        self.mipmap_bind_group = Some(Self::create_mipmap_bind_group(
            device,
            &self.mipmap_bgl,
            &self.mipmap_uniform_buf,
            &new_view,
            &self.mipmap_scratch_view,
        ));
        let old_atlas = self.color_atlas.replace(ColorGpuAtlas {
            texture: new_tex,
            view: new_view,
        });
        // Retire the copy submission promptly so the old atlas is freed at once. No `destroy()`:
        // commands recorded earlier in this frame can still use it.
        let _ = device.poll(wgpu::PollType::Wait {
            submission_index: Some(submission_idx),
            timeout: Some(std::time::Duration::from_millis(500)),
        });
        if let Some(old) = old_atlas {
            drop(old);
            let _ = device.poll(wgpu::PollType::Poll);
        }
        self.capacity = new_cap;
        self.slots
            .resize_with(new_cap as usize, SlotRecord::empty);
        for s in (old_cap..new_cap).rev() {
            self.free_slots.push(s);
        }
        self.atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        self.color_atlas_grows = self.color_atlas_grows.saturating_add(1);
        true
    }

    /// Lazily allocates an `R16Float` impasto heightfield slot (creating the atlas on first use).
    pub fn acquire_impasto_slot(
        &mut self,
        device: &wgpu::Device,
        key: GpuTileKey,
        version: u64,
    ) -> u32 {
        self.acquire_impasto_slot_inner(device, None, key, version)
    }

    /// Lazily allocates an `R16Float` impasto heightfield slot, cleanly growing the impasto atlas
    /// if all existing slots are currently pinned.
    pub fn acquire_impasto_slot_growable(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        version: u64,
    ) -> u32 {
        self.acquire_impasto_slot_inner(device, Some(queue), key, version)
    }

    fn acquire_impasto_slot_inner(
        &mut self,
        device: &wgpu::Device,
        queue: Option<&wgpu::Queue>,
        key: GpuTileKey,
        version: u64,
    ) -> u32 {
        let seq = self.next_access_seq();
        let cap = self.impasto_desired_capacity;
        let impasto_id = &mut self.impasto_atlas_id;
        let atlas = self.impasto_atlas.get_or_insert_with(|| {
            *impasto_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
            Self::create_impasto_atlas(device, cap)
        });
        if let Some(&existing) = atlas.key_to_slot.get(&key) {
            let rec = &mut atlas.slots[existing as usize];
            rec.version = version;
            rec.last_access_seq = seq;
            rec.ref_bit = true;
            return existing;
        }
        if let Some(free_idx) = pop_free_slot(&atlas.slots, &mut atlas.free_slots) {
            let rec = &mut atlas.slots[free_idx];
            rec.key = Some(key);
            rec.solid_color = None;
            rec.version = version;
            rec.last_access_seq = seq;
            rec.ref_bit = true;
            atlas.key_to_slot.insert(key, free_idx as u32);
            return free_idx as u32;
        }

        // Grow smoothly on demand up to `impasto_max_capacity` before evicting warm tiles
        if atlas.capacity < self.impasto_max_capacity {
            if let Some(q) = queue {
                if self.try_grow_impasto_atlas(device, q) {
                    let atlas = self.impasto_atlas.as_mut().expect("impasto atlas grown");
                    if let Some(free_idx) = pop_free_slot(&atlas.slots, &mut atlas.free_slots) {
                        let rec = &mut atlas.slots[free_idx];
                        rec.key = Some(key);
                        rec.solid_color = None;
                        rec.version = version;
                        rec.last_access_seq = seq;
                        rec.ref_bit = true;
                        atlas.key_to_slot.insert(key, free_idx as u32);
                        return free_idx as u32;
                    }
                }
            }
        }

        let atlas = self.impasto_atlas.as_mut().expect("impasto atlas exists");
        let victim_opt = select_clock_victim(&mut atlas.slots, &mut atlas.clock_hand, 0);
        let victim = match victim_opt {
            Some(v) => v,
            None => select_oldest_pinned_fallback(&atlas.slots, 0),
        };

        let atlas = self.impasto_atlas.as_mut().expect("impasto atlas exists");
        if let Some(old) = atlas.slots[victim].key.take() {
            atlas.key_to_slot.remove(&old);
            self.evictions = self.evictions.saturating_add(1);
        }
        // Update fields in-place to preserve `pin_count` if extreme fallback was hit
        let rec = &mut atlas.slots[victim];
        rec.key = Some(key);
        rec.solid_color = None;
        rec.version = version;
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        atlas.key_to_slot.insert(key, victim as u32);
        victim as u32
    }

    /// Ensures a CPU/L2/L3 `R16Float` impasto [`TileData`] is uploaded to the lazily-allocated
    /// GPU `R16Float` impasto atlas. Skips redundant uploads when `version` matches.
    pub fn ensure_impasto_uploaded(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        tile: &TileData,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<u32, String> {
        let seq = self.next_access_seq();
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            if let Some(&slot) = atlas.key_to_slot.get(&key) {
                let rec = &mut atlas.slots[slot as usize];
                rec.last_access_seq = seq;
                rec.ref_bit = true;
                if rec.version == tile.version {
                    return Ok(slot);
                }
            }
        }
        tile.write_r16f_into(scratch, &mut self.upload_r16f_scratch)?;
        let slot = self.acquire_impasto_slot_inner(device, Some(queue), key, tile.version);
        if let Some(atlas) = self.impasto_atlas.as_ref() {
            Self::write_r16f_slice(&atlas.texture, queue, slot, &self.upload_r16f_scratch);
        }
        Ok(slot)
    }

    fn write_r16f_slice(texture: &wgpu::Texture, queue: &wgpu::Queue, slot: u32, r16f: &[u8]) {
        debug_assert_eq!(r16f.len(), BYTES_R16F);
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: slot,
                },
                aspect: wgpu::TextureAspect::All,
            },
            r16f,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some((TILE_SIZE * 2) as u32), // 512 bytes (exact multiple of 256!)
                rows_per_image: Some(TILE_SIZE as u32),
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
        );
    }

    /// Writes 131,072 bytes (`256×256` `R16Float`, `bytes_per_row = 512`) into impasto atlas `slot`.
    pub fn upload_impasto_r16f_slot(&self, queue: &wgpu::Queue, slot: u32, r16f: &[u8]) {
        let Some(atlas) = self.impasto_atlas.as_ref() else {
            return;
        };
        Self::write_r16f_slice(&atlas.texture, queue, slot, r16f);
    }

    /// Evicts a single cached `R16Float` impasto tile key if resident.
    pub fn evict_impasto_key(&mut self, key: &GpuTileKey) {
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            if let Some(slot) = atlas.key_to_slot.remove(key) {
                let rec = &mut atlas.slots[slot as usize];
                rec.key = None;
                rec.version = 0;
                rec.pin_count = 0;
                rec.ref_bit = false;
                atlas.free_slots.push(slot);
            }
        }
    }

    /// Evicts a single cached mask tile key if resident.
    pub fn evict_mask_key(&mut self, key: &GpuTileKey) {
        if let Some(atlas) = self.mask_atlas.as_mut() {
            if let Some(slot) = atlas.key_to_slot.remove(key) {
                let rec = &mut atlas.slots[slot as usize];
                rec.key = None;
                rec.version = 0;
                rec.pin_count = 0;
                rec.ref_bit = false;
                atlas.free_slots.push(slot);
            }
        }
    }

    fn allocate_color_victim_inner(
        &mut self,
        grow: Option<(&wgpu::Device, &wgpu::Queue)>,
    ) -> usize {
        if let Some(free_idx) = pop_free_slot(&self.slots, &mut self.free_slots) {
            return free_idx;
        }
        // Smooth on-demand growth up to `max_grow_capacity` before evicting warm tiles so the
        // compact 64-slot startup atlas expands cleanly for active working sets while staying
        // strictly <= vram_budget_bytes.
        if self.capacity < self.max_grow_capacity {
            if let Some((device, queue)) = grow {
                if self.try_grow_color_atlas(device, queue) {
                    if let Some(free_idx) = pop_free_slot(&self.slots, &mut self.free_slots) {
                        return free_idx;
                    }
                }
            }
        }
        let active_gen = self.in_flight_gen;
        let victim_idx = match select_clock_victim(&mut self.slots, &mut self.clock_hand, active_gen)
        {
            Some(idx) => idx,
            None => {
                // Extreme fallback: budget / hardware max_texture_array_layers reached and all
                // slots are pinned or in-flight. NEVER reset `pin_count` or decrement
                // `pinned_slots_count` here so active pin-scope holders' subsequent
                // `unpin_slot()` calls remain balanced!
                select_oldest_pinned_fallback(&self.slots, active_gen)
            }
        };
        if let Some(old_key) = self.slots[victim_idx].key.take() {
            self.key_to_slot.remove(&old_key);
            self.evictions = self.evictions.saturating_add(1);
            self.color_atlas_evictions = self.color_atlas_evictions.saturating_add(1);
        } else if let Some(old_solid) = self.slots[victim_idx].solid_color.take() {
            self.solid_color_to_slot.remove(&old_solid);
            self.evictions = self.evictions.saturating_add(1);
            self.color_atlas_evictions = self.color_atlas_evictions.saturating_add(1);
        }
        victim_idx
    }

    fn acquire_solid_color_slot_inner(
        &mut self,
        grow: Option<(&wgpu::Device, &wgpu::Queue)>,
        rgba16f: [u16; 4],
    ) -> u32 {
        let seq = self.next_access_seq();
        let gen = self.in_flight_gen;
        if let Some(&existing) = self.solid_color_to_slot.get(&rgba16f) {
            let rec = &mut self.slots[existing as usize];
            rec.last_access_seq = seq;
            rec.ref_bit = true;
            if gen != 0 {
                rec.in_flight_gen = gen;
            }
            return existing;
        }
        let victim_idx = self.allocate_color_victim_inner(grow);
        let rec = &mut self.slots[victim_idx];
        rec.key = None;
        rec.solid_color = Some(rgba16f);
        rec.version = 0;
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        if gen != 0 {
            rec.in_flight_gen = gen;
        }
        self.solid_color_to_slot.insert(rgba16f, victim_idx as u32);
        victim_idx as u32
    }

    /// Allocates a free slot or evicts the least-recently-used unpinned slot from the L1 VRAM pool.
    pub fn acquire_slot(&mut self, key: GpuTileKey, version: u64) -> u32 {
        self.acquire_slot_inner(None, key, version)
    }

    /// Growable variant of [`Self::acquire_slot`] that dynamically expands the color atlas
    /// when all slots are pinned or referenced in the current unsubmitted encoder.
    pub fn acquire_slot_growable(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        version: u64,
    ) -> u32 {
        self.acquire_slot_inner(Some((device, queue)), key, version)
    }

    fn acquire_slot_inner(
        &mut self,
        grow: Option<(&wgpu::Device, &wgpu::Queue)>,
        key: GpuTileKey,
        version: u64,
    ) -> u32 {
        let seq = self.next_access_seq();
        let gen = self.in_flight_gen;
        if let Some(&existing) = self.key_to_slot.get(&key) {
            let rec = &mut self.slots[existing as usize];
            rec.version = version;
            rec.last_access_seq = seq;
            rec.ref_bit = true;
            if gen != 0 {
                rec.in_flight_gen = gen;
            }
            return existing;
        }

        let victim_idx = self.allocate_color_victim_inner(grow);
        let rec = &mut self.slots[victim_idx];
        rec.key = Some(key);
        rec.solid_color = None;
        rec.version = version;
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        if gen != 0 {
            rec.in_flight_gen = gen;
        }
        self.key_to_slot.insert(key, victim_idx as u32);
        victim_idx as u32
    }

    /// Ensures a CPU/L2/L3 [`TileData`] is uploaded to an L1 VRAM `Rgba8Unorm` slot,
    /// deduplicating uniform `SolidColor` tiles onto a single shared slot per unique color,
    /// uploading raw RGBA8 tiles straight from their CPU buffer (zero conversion, zero copy),
    /// and skipping redundant GPU uploads when `version` matches.
    pub fn ensure_tile_uploaded(
        &mut self,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        tile: &TileData,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<u32, String> {
        self.ensure_tile_uploaded_inner(None, queue, key, tile, scratch)
    }

    /// Growable variant of [`Self::ensure_tile_uploaded`] that dynamically expands the color atlas
    /// when all slots are pinned/in-flight instead of dropping or corrupting visible tiles.
    pub fn ensure_tile_uploaded_growable(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        tile: &TileData,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<u32, String> {
        self.ensure_tile_uploaded_inner(Some(device), queue, key, tile, scratch)
    }

    fn ensure_tile_uploaded_inner(
        &mut self,
        device: Option<&wgpu::Device>,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        tile: &TileData,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<u32, String> {
        if let Some(solid_16f) = tile.solid_rgba16f() {
            // If this key previously held a non-solid per-tile slot, release it.
            self.evict_key(&key);
            return Ok(self.ensure_solid_color_slot_inner(device, queue, solid_16f));
        }

        if let Some(&slot) = self.key_to_slot.get(&key) {
            let seq = self.next_access_seq();
            let gen = self.in_flight_gen;
            let rec = &mut self.slots[slot as usize];
            rec.last_access_seq = seq;
            rec.ref_bit = true;
            if gen != 0 {
                rec.in_flight_gen = gen;
            }
            if rec.version == tile.version {
                return Ok(slot);
            }
        }

        let grow = device.map(|d| (d, queue));

        let mut buf8 = std::mem::take(&mut self.upload_rgba8_scratch);
        let res = match tile.rgba8_for_upload(scratch, &mut buf8) {
            Ok(rgba8) => {
                let slot = self.acquire_slot_inner(grow, key, tile.version);
                // A single tile goes through `queue.write_texture` (wgpu's own staging belt): the
                // mapped staging ring below would block on `map_async` for every lone tile.
                Self::write_rgba8_slice(&self.color_atlas().texture, queue, slot, rgba8);
                Ok(slot)
            }
            Err(e) => Err(e),
        };
        self.upload_rgba8_scratch = buf8;
        res
    }

    /// Batch-uploads any missing/outdated tiles in `items` into the color atlas using the
    /// reusable 8-tile staging ring (and returns each item's pinned slot in input order).
    /// Much faster than per-tile `ensure_tile_uploaded_growable` when uploading 4..64 base tiles
    /// during large-brush commits or NaturalPaint/ColorMixing tile init.
    pub fn preupload_missing_tiles_batch(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        items: &[(GpuTileKey, &TileData)],
        scratch: Option<&dyn ScratchBackend>,
    ) {
        if items.len() < 2 {
            return;
        }
        let mut missing_idx: Vec<usize> = Vec::new();
        for (i, &(key, tile)) in items.iter().enumerate() {
            if tile.solid_rgba16f().is_some() {
                continue;
            }
            if !self.has_slot_with_version(&key, tile.version) {
                missing_idx.push(i);
            }
        }
        if missing_idx.len() < 2 {
            return;
        }
        // Reserve capacity once to avoid cascading grows mid-batch
        let needed = self
            .stats()
            .slots_used
            .saturating_add(missing_idx.len() as u32);
        self.reserve_color_capacity(device, queue, needed);

        let mut converted: Vec<(u32, Cow<'_, [u8]>)> = Vec::with_capacity(missing_idx.len());
        let mut pinned: Vec<u32> = Vec::with_capacity(missing_idx.len());
        for idx in missing_idx {
            let (key, tile) = items[idx];
            let Some(rgba8) = tile_rgba8_cow(tile, scratch) else {
                continue;
            };
            let slot = self.acquire_slot_growable(device, queue, key, tile.version);
            self.pin_slot(slot);
            pinned.push(slot);
            converted.push((slot, rgba8));
        }
        if !converted.is_empty() {
            let refs: Vec<(u32, &[u8])> = converted
                .iter()
                .map(|(s, b)| (*s, b.as_ref()))
                .collect();
            self.upload_rgba8_batch(device, queue, &refs);
        }
        for s in pinned {
            self.unpin_slot(s);
        }
    }

    fn write_rgba8_slice(
        texture: &wgpu::Texture,
        queue: &wgpu::Queue,
        slot: u32,
        rgba8: &[u8],
    ) {
        debug_assert_eq!(rgba8.len(), ATLAS_SLOT_BYTES);
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: slot,
                },
                aspect: wgpu::TextureAspect::All,
            },
            rgba8,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(ATLAS_ROW_BYTES),
                rows_per_image: Some(TILE_SIZE as u32),
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
        );
    }

    /// Directly writes 262,144 bytes of straight-alpha RGBA8 pixel data into `slot`.
    pub fn upload_rgba8_slot(&self, queue: &wgpu::Queue, slot: u32, rgba8: &[u8]) {
        Self::write_rgba8_slice(&self.color_atlas().texture, queue, slot, rgba8);
    }

    /// Uploads a batch of `(slot, rgba8_bytes)` tiles into the color atlas using a lazily
    /// allocated double-buffered 4 MiB reusable `MAP_WRITE | COPY_SRC` staging ring (16 tiles per
    /// chunk), completely eliminating transient `CreateCommittedResource` D3D12 staging allocations
    /// on Intel Iris Xe UMA GPUs!
    #[cfg_attr(target_arch = "wasm32", allow(unreachable_code))]
    pub fn upload_rgba8_batch(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        jobs: &[(u32, &[u8])],
    ) {
        if jobs.is_empty() {
            return;
        }
        if jobs.len() == 1 {
            Self::write_rgba8_slice(&self.color_atlas().texture, queue, jobs[0].0, jobs[0].1);
            return;
        }

        #[cfg(target_arch = "wasm32")]
        {
            // WebGPU: `queue.write_texture` uploads straight through (wgpu stages the bytes
            // internally). The `MAP_WRITE` staging ring below needs `map_async` plus a
            // blocking `rx.recv()` wait — neither exists on single-threaded wasm32.
            let _ = device;
            let tex = &self.color_atlas().texture;
            for &(slot, data) in jobs {
                Self::write_rgba8_slice(tex, queue, slot, data);
            }
            return;
        }

        const CHUNK_TILES: usize = 16;
        let ring_bytes = (CHUNK_TILES * ATLAS_SLOT_BYTES) as u64;

        for chunk in jobs.chunks(CHUNK_TILES) {
            let idx = self.upload_staging_next;
            self.upload_staging_next ^= 1;

            if let Some(prev_sub) = self.upload_staging_inflight[idx].take() {
                let _ = device.poll(wgpu::PollType::Wait {
                    submission_index: Some(prev_sub),
                    timeout: Some(std::time::Duration::from_secs(2)),
                });
            }

            let staging = self.upload_staging_bufs[idx].get_or_insert_with(|| {
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-l1-tile-upload-staging"),
                    size: ring_bytes,
                    usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::MAP_WRITE,
                    mapped_at_creation: false,
                })
            });

            let chunk_bytes = (chunk.len() * ATLAS_SLOT_BYTES) as u64;
            let slice = staging.slice(0..chunk_bytes);
            let (tx, rx) = std::sync::mpsc::channel();
            slice.map_async(wgpu::MapMode::Write, move |res| {
                let _ = tx.send(res);
            });
            let mapped_ok = crate::gpu_sync::wait_for_buffer_map(
                device,
                staging,
                None,
                &rx,
                "tile upload staging",
            )
            .is_ok();
            if !mapped_ok {
                // Fallback to direct queue.write_texture if map timed out / failed
                let tex = &self.color_atlas().texture;
                for &(slot, data) in chunk {
                    Self::write_rgba8_slice(tex, queue, slot, data);
                }
                continue;
            }
            {
                let Ok(mut view) = slice.get_mapped_range_mut() else {
                    staging.unmap();
                    let tex = &self.color_atlas().texture;
                    for &(slot, data) in chunk {
                        Self::write_rgba8_slice(tex, queue, slot, data);
                    }
                    continue;
                };
                for (i, &(_, data)) in chunk.iter().enumerate() {
                    debug_assert_eq!(data.len(), ATLAS_SLOT_BYTES);
                    let off = i * ATLAS_SLOT_BYTES;
                    view.slice(off..off + ATLAS_SLOT_BYTES).copy_from_slice(data);
                }
            }
            staging.unmap();

            let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-l1-tile-batch-upload-enc"),
            });
            let staging_ref = self.upload_staging_bufs[idx]
                .as_ref()
                .expect("upload staging buffer initialized");
            let atlas_tex = &self
                .color_atlas
                .as_ref()
                .expect("GpuTilePool color atlas must be present")
                .texture;
            for (i, &(slot, _)) in chunk.iter().enumerate() {
                encoder.copy_buffer_to_texture(
                    wgpu::TexelCopyBufferInfo {
                        buffer: staging_ref,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: (i * ATLAS_SLOT_BYTES) as u64,
                            bytes_per_row: Some(ATLAS_ROW_BYTES),
                            rows_per_image: Some(TILE_SIZE as u32),
                        },
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: atlas_tex,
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
            let sub_idx = queue.submit(Some(encoder.finish()));
            self.upload_staging_inflight[idx] = Some(sub_idx);
        }
    }

    /// Uploads an 8-bit mask tile (`65,536` bytes) into the lazily-allocated `R8Unorm` mask atlas,
    /// protecting pinned mask slots and cleanly growing capacity up to `mask_max_capacity`.
    pub fn ensure_mask_uploaded(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        tile: &TileData,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<u32, String> {
        let seq = self.next_access_seq();
        if let Some(atlas) = self.mask_atlas.as_mut() {
            if let Some(&slot) = atlas.key_to_slot.get(&key) {
                let rec = &mut atlas.slots[slot as usize];
                rec.last_access_seq = seq;
                rec.ref_bit = true;
                if rec.version == tile.version {
                    return Ok(slot);
                }
            }
        }
        if let crate::tiles::TileStorage::Raw(ref raw_mask) = tile.storage {
            let slot = self.acquire_mask_slot(device, queue, key, tile.version);
            if let Some(atlas) = self.mask_atlas.as_ref() {
                Self::write_mask8_slice(&atlas.texture, queue, slot, raw_mask);
            }
            return Ok(slot);
        }
        tile.write_mask8_into(scratch, &mut self.upload_mask8_scratch)?;
        let slot = self.acquire_mask_slot(device, queue, key, tile.version);
        if let Some(atlas) = self.mask_atlas.as_ref() {
            Self::write_mask8_slice(&atlas.texture, queue, slot, &self.upload_mask8_scratch);
        }
        Ok(slot)
    }

    fn write_mask8_slice(texture: &wgpu::Texture, queue: &wgpu::Queue, slot: u32, mask8: &[u8]) {
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: slot,
                },
                aspect: wgpu::TextureAspect::All,
            },
            mask8,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(TILE_SIZE as u32), // 256 bytes (exact alignment!)
                rows_per_image: Some(TILE_SIZE as u32),
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
        );
    }

    fn acquire_mask_slot(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: GpuTileKey,
        version: u64,
    ) -> u32 {
        let seq = self.next_access_seq();
        let cap = self.mask_desired_capacity;
        let atlas_id = &mut self.atlas_id;
        let atlas = self.mask_atlas.get_or_insert_with(|| {
            // Bump `atlas_id` so cached compositor bind groups rebind away from the 1×1 dummy!
            *atlas_id = NEXT_POOL_ID.fetch_add(1, Ordering::Relaxed);
            Self::create_mask_atlas_struct(device, cap)
        });
        if let Some(&existing) = atlas.key_to_slot.get(&key) {
            let rec = &mut atlas.slots[existing as usize];
            rec.version = version;
            rec.last_access_seq = seq;
            rec.ref_bit = true;
            return existing;
        }
        if let Some(free_idx) = pop_free_slot(&atlas.slots, &mut atlas.free_slots) {
            let rec = &mut atlas.slots[free_idx];
            rec.key = Some(key);
            rec.solid_color = None;
            rec.version = version;
            rec.last_access_seq = seq;
            rec.ref_bit = true;
            atlas.key_to_slot.insert(key, free_idx as u32);
            return free_idx as u32;
        }
        // Grow smoothly on demand up to `mask_max_capacity` before evicting warm mask tiles
        if atlas.capacity < self.mask_max_capacity && self.try_grow_mask_atlas(device, queue) {
            let atlas = self.mask_atlas.as_mut().expect("mask atlas grown");
            if let Some(free_idx) = pop_free_slot(&atlas.slots, &mut atlas.free_slots) {
                let rec = &mut atlas.slots[free_idx];
                rec.key = Some(key);
                rec.solid_color = None;
                rec.version = version;
                rec.last_access_seq = seq;
                rec.ref_bit = true;
                atlas.key_to_slot.insert(key, free_idx as u32);
                return free_idx as u32;
            }
        }
        let atlas = self.mask_atlas.as_mut().expect("mask atlas exists");
        let victim = match select_clock_victim(&mut atlas.slots, &mut atlas.clock_hand, 0) {
            Some(v) => v,
            None => select_oldest_pinned_fallback(&atlas.slots, 0),
        };
        if let Some(old) = atlas.slots[victim].key.take() {
            atlas.key_to_slot.remove(&old);
        }
        let rec = &mut atlas.slots[victim];
        rec.key = Some(key);
        rec.solid_color = None;
        rec.version = version;
        rec.last_access_seq = seq;
        rec.ref_bit = true;
        atlas.key_to_slot.insert(key, victim as u32);
        victim as u32
    }

    /// Internal helper: uploads all `dispatches` uniforms into the dynamic uniform buffer
    /// in ONE `queue.write_buffer` and encodes every compute downsample + atlas copy into
    /// **ONE `CommandEncoder` + ONE `queue.submit`**!
    fn submit_mipmap_jobs(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        dispatches: &[(MipmapUniforms, u32)],
    ) {
        if dispatches.is_empty() {
            return;
        }
        self.ensure_mipmap_uniform_capacity(device, dispatches.len());
        let stride = MIPMAP_UNIFORM_STRIDE as usize;
        let total_bytes = dispatches.len() * stride;
        self.mipmap_uniform_staging.clear();
        self.mipmap_uniform_staging.resize(total_bytes, 0);
        for (i, (u, _)) in dispatches.iter().enumerate() {
            let src = bytemuck::bytes_of(u);
            let off = i * stride;
            self.mipmap_uniform_staging[off..off + src.len()].copy_from_slice(src);
        }
        queue.write_buffer(&self.mipmap_uniform_buf, 0, &self.mipmap_uniform_staging);

        let mipmap_pipeline = self
            .mipmap_pipeline
            .get_or_init(|| Self::compile_mipmap_pipeline(device, &self.mipmap_bgl));

        let mipmap_bg = self
            .mipmap_bind_group
            .as_ref()
            .expect("mipmap bind group must be present");
        let atlas_tex = &self.color_atlas().texture;

        // Chunk CommandEncoders every 32 mipmap passes so large 8K mipmap refreshes never grow a
        // pooled DX12 ID3D12CommandAllocator to a huge permanent high-water-mark allocation!
        const MAX_MIPMAP_PASSES_PER_ENCODER: usize = 32;
        let mut submits = 0u64;
        for (chunk_idx, chunk) in dispatches.chunks(MAX_MIPMAP_PASSES_PER_ENCODER).enumerate() {
            let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-mipmap-batch-compute-encoder"),
            });
            let base_idx = chunk_idx * MAX_MIPMAP_PASSES_PER_ENCODER;
            for (local_i, &(_, dst_slot)) in chunk.iter().enumerate() {
                let dyn_off = ((base_idx + local_i) as u32) * (MIPMAP_UNIFORM_STRIDE as u32);
                {
                    let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some("ink-mipmap-compute-pass"),
                        timestamp_writes: None,
                    });
                    pass.set_pipeline(mipmap_pipeline);
                    pass.set_bind_group(0, mipmap_bg, &[dyn_off]);
                    pass.dispatch_workgroups(16, 16, 1);
                }
                encoder.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &self.mipmap_scratch_tex,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: atlas_tex,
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
            queue.submit(Some(encoder.finish()));
            submits += 1;
        }

        self.mipmaps_generated = self
            .mipmaps_generated
            .saturating_add(dispatches.len() as u64);
        self.mipmap_submits = self.mipmap_submits.saturating_add(submits);
    }

    /// Generates a batch of parent mipmap tiles (LOD `1..=MAX_TILE_LOD`) on the GPU using the
    /// dynamic-offset `cs_downsample` compute shader in **ONE `CommandEncoder` + ONE `queue.submit`**
    /// (automatically chunking only when VRAM pool unpinned capacity is tight).
    ///
    /// Returns the destination atlas slot for each input job in matching order.
    pub fn generate_mipmap_batch(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        jobs: &[MipmapBatchJob],
    ) -> Vec<u32> {
        if jobs.is_empty() {
            return Vec::new();
        }
        let mut dst_slots = Vec::with_capacity(jobs.len());
        let mut dispatches: Vec<(MipmapUniforms, u32)> = Vec::with_capacity(jobs.len());
        let mut chunk_pins: Vec<u32> = Vec::with_capacity(jobs.len() * 5);

        for job in jobs {
            if self.unpinned_slot_count() <= 5
                && !dispatches.is_empty()
                && self.capacity >= self.max_grow_capacity
            {
                self.submit_mipmap_jobs(device, queue, &dispatches);
                dispatches.clear();
                for s in chunk_pins.drain(..) {
                    self.unpin_slot(s);
                }
            }
            for s in job.child_slots.into_iter().flatten() {
                self.pin_slot(s);
                chunk_pins.push(s);
            }
            let dst_slot = self.acquire_slot_growable(device, queue, job.parent_key, job.version);
            self.pin_slot(dst_slot);
            chunk_pins.push(dst_slot);
            dst_slots.push(dst_slot);
            let uniforms = MipmapUniforms {
                child_slots: [
                    job.child_slots[0].map(|s| s as i32).unwrap_or(-1),
                    job.child_slots[1].map(|s| s as i32).unwrap_or(-1),
                    job.child_slots[2].map(|s| s as i32).unwrap_or(-1),
                    job.child_slots[3].map(|s| s as i32).unwrap_or(-1),
                ],
                mono_flags: [0; 4],
            };
            dispatches.push((uniforms, dst_slot));
        }

        if !dispatches.is_empty() {
            self.submit_mipmap_jobs(device, queue, &dispatches);
        }
        for s in chunk_pins {
            self.unpin_slot(s);
        }
        dst_slots
    }

    /// Generates a parent mipmap tile (LOD `target_lod` in `1..=MAX_TILE_LOD`) on the GPU using the
    /// `cs_downsample` compute shader from up to 4 child atlas slots `(TL, TR, BL, BR)`.
    ///
    /// Pass `None` for any unallocated/empty child quadrant. Returns the destination atlas slot.
    pub fn generate_mipmap_tile(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        parent_key: GpuTileKey,
        child_slots: [Option<u32>; 4],
        version: u64,
    ) -> u32 {
        self.generate_mipmap_tile_with_mono(device, queue, parent_key, child_slots, version, None)
    }

    /// Monochrome-aware variant of [`Self::generate_mipmap_tile`] that binarizes LOD-0 child
    /// texels at `threshold_u8` BEFORE 2×2 box downsampling when `parent_key.lod == 1`.
    pub fn generate_mipmap_tile_with_mono(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        parent_key: GpuTileKey,
        child_slots: [Option<u32>; 4],
        version: u64,
        mono_thresh: Option<u8>,
    ) -> u32 {
        let mut pins: Vec<u32> = Vec::with_capacity(5);
        for s in child_slots.into_iter().flatten() {
            self.pin_slot(s);
            pins.push(s);
        }
        let dst_slot = self.acquire_slot_growable(device, queue, parent_key, version);
        self.pin_slot(dst_slot);
        pins.push(dst_slot);
        let mono_flags = match (parent_key.lod, mono_thresh) {
            (1, Some(t)) => [1, u32::from(t), 0, 0],
            _ => [0; 4],
        };
        let uniforms = MipmapUniforms {
            child_slots: [
                child_slots[0].map(|s| s as i32).unwrap_or(-1),
                child_slots[1].map(|s| s as i32).unwrap_or(-1),
                child_slots[2].map(|s| s as i32).unwrap_or(-1),
                child_slots[3].map(|s| s as i32).unwrap_or(-1),
            ],
            mono_flags,
        };
        self.submit_mipmap_jobs(device, queue, &[(uniforms, dst_slot)]);
        for s in pins {
            self.unpin_slot(s);
        }
        dst_slot
    }

    /// Reads back a `256×256` straight-alpha RGBA8 atlas slice (262,144 bytes) from GPU VRAM.
    pub fn readback_slot_rgba8(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        slot: u32,
    ) -> Result<Vec<u8>, String> {
        let staging = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-tile-readback-staging"),
            size: ATLAS_SLOT_BYTES as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });

        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-tile-readback-encoder"),
        });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &self.color_atlas().texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: slot,
                },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(ATLAS_ROW_BYTES),
                    rows_per_image: Some(TILE_SIZE as u32),
                },
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
        );
        queue.submit(Some(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        crate::gpu_sync::wait_for_buffer_map(device, &staging, None, &rx, "GPU tile readback")?;

        let data = slice
            .get_mapped_range()
            .map_err(|e| format!("GPU readback get_mapped_range failed: {e}"))?
            .to_vec();
        staging.unmap();
        Ok(data)
    }

    /// Evicts a single cached tile key from L1 VRAM if resident (e.g. tile erased completely empty).
    pub fn evict_key(&mut self, key: &GpuTileKey) {
        if let Some(slot) = self.key_to_slot.remove(key) {
            let rec = &mut self.slots[slot as usize];
            rec.key = None;
            rec.version = 0;
            rec.in_flight_gen = 0;
            rec.ref_bit = false;
            if rec.pin_count > 0 {
                rec.pin_count = 0;
                self.pinned_slots_count = self.pinned_slots_count.saturating_sub(1);
            }
            self.free_slots.push(slot);
        }
    }

    /// Invalidates all cached VRAM slices belonging to a document.
    pub fn invalidate_document(&mut self, doc_id: &str) {
        let Some(doc_key) = self.doc_intern.remove(doc_id) else {
            return;
        };
        let mut closed_layer_keys: HashSet<u32> = HashSet::new();
        let free_slots = &mut self.free_slots;
        self.key_to_slot.retain(|k, &mut slot| {
            if k.doc_id == doc_key {
                closed_layer_keys.insert(k.layer_id);
                let rec = &mut self.slots[slot as usize];
                rec.key = None;
                rec.version = 0;
                rec.in_flight_gen = 0;
                rec.ref_bit = false;
                if rec.pin_count > 0 {
                    rec.pin_count = 0;
                    self.pinned_slots_count = self.pinned_slots_count.saturating_sub(1);
                }
                free_slots.push(slot);
                false
            } else {
                true
            }
        });
        if let Some(atlas) = self.mask_atlas.as_mut() {
            let mask_free = &mut atlas.free_slots;
            atlas.key_to_slot.retain(|k, &mut slot| {
                if k.doc_id == doc_key {
                    closed_layer_keys.insert(k.layer_id);
                    let rec = &mut atlas.slots[slot as usize];
                    rec.key = None;
                    rec.version = 0;
                    rec.pin_count = 0;
                    rec.ref_bit = false;
                    mask_free.push(slot);
                    false
                } else {
                    true
                }
            });
        }
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            let imp_free = &mut atlas.free_slots;
            atlas.key_to_slot.retain(|k, &mut slot| {
                if k.doc_id == doc_key {
                    closed_layer_keys.insert(k.layer_id);
                    let rec = &mut atlas.slots[slot as usize];
                    rec.key = None;
                    rec.version = 0;
                    rec.pin_count = 0;
                    rec.ref_bit = false;
                    imp_free.push(slot);
                    false
                } else {
                    true
                }
            });
        }
        // Drop interned layer ids of the closed document (layer ids are unique per document),
        // unless some surviving key still references one, so `layer_intern` no longer grows
        // forever across open/close cycles.
        if !closed_layer_keys.is_empty() {
            for k in self.key_to_slot.keys() {
                closed_layer_keys.remove(&k.layer_id);
            }
            if let Some(atlas) = self.mask_atlas.as_ref() {
                for k in atlas.key_to_slot.keys() {
                    closed_layer_keys.remove(&k.layer_id);
                }
            }
            if let Some(atlas) = self.impasto_atlas.as_ref() {
                for k in atlas.key_to_slot.keys() {
                    closed_layer_keys.remove(&k.layer_id);
                }
            }
            self.layer_intern
                .retain(|_, id| !closed_layer_keys.contains(id));
        }
    }

    /// Invalidates all cached VRAM slices belonging to a specific layer.
    pub fn invalidate_layer(&mut self, doc_id: &str, layer_id: &str) {
        let (Some(doc_key), Some(layer_key)) =
            (self.lookup_doc_id(doc_id), self.lookup_layer_id(layer_id))
        else {
            return;
        };
        let free_slots = &mut self.free_slots;
        self.key_to_slot.retain(|k, &mut slot| {
            if k.doc_id == doc_key && k.layer_id == layer_key {
                let rec = &mut self.slots[slot as usize];
                rec.key = None;
                rec.version = 0;
                rec.in_flight_gen = 0;
                rec.ref_bit = false;
                if rec.pin_count > 0 {
                    rec.pin_count = 0;
                    self.pinned_slots_count = self.pinned_slots_count.saturating_sub(1);
                }
                free_slots.push(slot);
                false
            } else {
                true
            }
        });
        if let Some(atlas) = self.mask_atlas.as_mut() {
            let mask_free = &mut atlas.free_slots;
            atlas.key_to_slot.retain(|k, &mut slot| {
                if k.doc_id == doc_key && k.layer_id == layer_key {
                    let rec = &mut atlas.slots[slot as usize];
                    rec.key = None;
                    rec.version = 0;
                    rec.pin_count = 0;
                    rec.ref_bit = false;
                    mask_free.push(slot);
                    false
                } else {
                    true
                }
            });
        }
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            let imp_free = &mut atlas.free_slots;
            atlas.key_to_slot.retain(|k, &mut slot| {
                if k.doc_id == doc_key && k.layer_id == layer_key {
                    let rec = &mut atlas.slots[slot as usize];
                    rec.key = None;
                    rec.version = 0;
                    rec.pin_count = 0;
                    rec.ref_bit = false;
                    imp_free.push(slot);
                    false
                } else {
                    true
                }
            });
        }
    }

    /// O(resident_slots) lazy sync: evicts any resident VRAM tiles for `doc` whose layer or
    /// tile was removed or mutated, without iterating or uploading offscreen document tiles.
    pub fn prune_stale_document_keys(&mut self, doc: &crate::document::Document) {
        let Some(doc_key) = self.lookup_doc_id(&doc.id) else {
            return;
        };
        let mut layer_map: HashMap<u32, &crate::document::LayerNode> =
            HashMap::with_capacity(doc.layers.len());
        for layer in &doc.layers {
            if let Some(lid) = self.lookup_layer_id(&layer.meta.id) {
                layer_map.insert(lid, layer);
            }
        }

        let slots = &mut self.slots;
        let pinned_count = &mut self.pinned_slots_count;
        let free_slots = &mut self.free_slots;
        self.key_to_slot.retain(|k, &mut slot| {
            if k.doc_id != doc_key {
                return true;
            }
            let valid = if let Some(layer) = layer_map.get(&k.layer_id) {
                if k.lod == 0 {
                    layer
                        .grid
                        .tiles
                        .get(&k.coord)
                        .is_some_and(|t| slots[slot as usize].version == t.version)
                } else {
                    let mono_thresh = layer_mono_mipmap_threshold(layer, doc.color_mode);
                    let expected = compute_lod_tile_version_with_mono(
                        &layer.grid,
                        k.lod,
                        k.coord,
                        mono_thresh,
                    );
                    expected != 0 && slots[slot as usize].version == expected
                }
            } else {
                false
            };
            if !valid {
                let rec = &mut slots[slot as usize];
                rec.key = None;
                rec.version = 0;
                rec.in_flight_gen = 0;
                rec.ref_bit = false;
                if rec.pin_count > 0 {
                    rec.pin_count = 0;
                    *pinned_count = pinned_count.saturating_sub(1);
                }
                free_slots.push(slot);
            }
            valid
        });

        if let Some(atlas) = self.mask_atlas.as_mut() {
            let mask_slots = &mut atlas.slots;
            let mask_free = &mut atlas.free_slots;
            atlas.key_to_slot.retain(|k, &mut slot| {
                if k.doc_id != doc_key {
                    return true;
                }
                let valid = layer_map.get(&k.layer_id).is_some_and(|layer| {
                    layer.grid.has_mask
                        && layer
                            .grid
                            .mask_tiles
                            .get(&k.coord)
                            .is_some_and(|t| mask_slots[slot as usize].version == t.version)
                });
                if !valid {
                    let rec = &mut mask_slots[slot as usize];
                    rec.key = None;
                    rec.version = 0;
                    rec.pin_count = 0;
                    rec.ref_bit = false;
                    mask_free.push(slot);
                }
                valid
            });
        }

        if let Some(atlas) = self.impasto_atlas.as_mut() {
            let imp_slots = &mut atlas.slots;
            let imp_free = &mut atlas.free_slots;
            atlas.key_to_slot.retain(|k, &mut slot| {
                if k.doc_id != doc_key {
                    return true;
                }
                let valid = layer_map.get(&k.layer_id).is_some_and(|layer| {
                    layer
                        .grid
                        .impasto_tiles
                        .get(&k.coord)
                        .is_some_and(|t| imp_slots[slot as usize].version == t.version)
                });
                if !valid {
                    let rec = &mut imp_slots[slot as usize];
                    rec.key = None;
                    rec.version = 0;
                    rec.pin_count = 0;
                    rec.ref_bit = false;
                    imp_free.push(slot);
                }
                valid
            });
        }
    }

    /// Flushes all resident slots (e.g. explicit GPU cache purge).
    pub fn flush_all(&mut self) {
        self.key_to_slot.clear();
        self.solid_color_to_slot.clear();
        self.pinned_slots_count = 0;
        self.in_flight_gen = 0;
        for rec in &mut self.slots {
            *rec = SlotRecord::empty();
        }
        self.free_slots = (0..self.capacity).rev().collect();
        self.clock_hand = 0;
        if let Some(atlas) = self.mask_atlas.as_mut() {
            atlas.key_to_slot.clear();
            for rec in &mut atlas.slots {
                *rec = SlotRecord::empty();
            }
            atlas.free_slots = (0..atlas.capacity).rev().collect();
            atlas.clock_hand = 0;
        }
        if let Some(atlas) = self.impasto_atlas.as_mut() {
            atlas.key_to_slot.clear();
            for rec in &mut atlas.slots {
                *rec = SlotRecord::empty();
            }
            atlas.free_slots = (0..atlas.capacity).rev().collect();
            atlas.clock_hand = 0;
        }
        // Release accumulated document/layer string interning tables once all atlases are empty.
        self.doc_intern.clear();
        self.layer_intern.clear();
    }
}

/// RGBA8 upload bytes for `tile`: borrowed for raw `Color32Bit` tiles, decoded otherwise.
pub(crate) fn tile_rgba8_cow<'a>(
    tile: &'a TileData,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<Cow<'a, [u8]>> {
    if tile.kind != crate::tiles::TileKind::Mask && tile.format == TileFormat::Color32Bit {
        if let crate::tiles::TileStorage::Raw(v) = &tile.storage {
            if v.len() == ATLAS_SLOT_BYTES {
                return Some(Cow::Borrowed(v.as_slice()));
            }
        }
    }
    // Every other storage decodes into `tmp` (never borrows `tile`), so hand `tmp` over as-is.
    let mut tmp = Vec::new();
    let ok = tile.rgba8_for_upload(scratch, &mut tmp).is_ok();
    (ok && tmp.len() == ATLAS_SLOT_BYTES).then_some(Cow::Owned(tmp))
}

/// Returns `Some(threshold_u8)` when `layer` evaluates in `ExpressionColor::Monochrome`
/// (either explicitly on the layer or inherited from `doc_color_mode == CanvasColorMode::Monochrome`),
/// so LOD 0 -> LOD 1 mipmap compute binarizes source pixels BEFORE area averaging.
#[inline]
pub fn layer_mono_mipmap_threshold(
    layer: &crate::document::LayerNode,
    doc_color_mode: crate::document::CanvasColorMode,
) -> Option<u8> {
    use crate::document::{CanvasColorMode, ExpressionColor};
    let expr = layer.meta.expression_color.unwrap_or(match doc_color_mode {
        CanvasColorMode::Monochrome => ExpressionColor::Monochrome,
        CanvasColorMode::Grayscale => ExpressionColor::Gray,
        CanvasColorMode::Color => ExpressionColor::Color,
    });
    if expr == ExpressionColor::Monochrome {
        Some(layer.meta.mono_threshold.unwrap_or(128))
    } else {
        None
    }
}

/// Binarizes a uniform `Rgba16Float` solid color into transparent `[0,0,0,0]`, solid black
/// `[0,0,0,1]`, or solid white `[1,1,1,1]` matching `MIPMAP_COMPUTE_WGSL::maybe_binarize_mono`.
#[inline]
pub fn binarize_solid_rgba16f(rgba16f: [u16; 4], threshold_u8: u8) -> [u16; 4] {
    let a = half::f16::from_bits(rgba16f[3]).to_f32();
    if a < 0.5 {
        return [0, 0, 0, 0];
    }
    let r = half::f16::from_bits(rgba16f[0]).to_f32();
    let g = half::f16::from_bits(rgba16f[1]).to_f32();
    let b = half::f16::from_bits(rgba16f[2]).to_f32();
    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
    let thresh = threshold_u8 as f32 / 255.0;
    let one = half::f16::from_f32(1.0).to_bits();
    if lum < thresh {
        [0, 0, 0, one]
    } else {
        [one, one, one, one]
    }
}

/// Returns `Some(rgba16f)` if every in-bounds LOD-0 tile covered by `(lod, coord)` within
/// `[0..doc_w, 0..doc_h]` exists in `grid` and shares the exact same uniform `SolidColor`.
///
/// Allows LOD 0..=3 rendering & mipmap generation to reuse a single shared VRAM slot with
/// zero compute mipmap overhead for uniform solid backgrounds and fills.
pub fn uniform_solid_color_for_lod_tile(
    grid: &SparseLayerGrid,
    lod: u8,
    coord: TileCoord,
    doc_w: u32,
    doc_h: u32,
) -> Option<[u16; 4]> {
    uniform_solid_color_for_lod_tile_with_mono(grid, lod, coord, doc_w, doc_h, None)
}

/// Monochrome-aware variant of [`uniform_solid_color_for_lod_tile`] that binarizes uniform
/// solid tiles at `lod > 0` when `mono_thresh` is `Some(threshold_u8)`.
pub fn uniform_solid_color_for_lod_tile_with_mono(
    grid: &SparseLayerGrid,
    lod: u8,
    coord: TileCoord,
    doc_w: u32,
    doc_h: u32,
    mono_thresh: Option<u8>,
) -> Option<[u16; 4]> {
    if lod == 0 {
        return grid.tiles.get(&coord).and_then(|t| t.solid_rgba16f());
    }
    let scale = 1i32 << lod;
    let doc_tiles_x = doc_w.max(1).div_ceil(TILE_SIZE as u32) as i32;
    let doc_tiles_y = doc_h.max(1).div_ceil(TILE_SIZE as u32) as i32;
    let start_tx = (coord.tx * scale).max(0);
    let start_ty = (coord.ty * scale).max(0);
    let end_tx = (coord.tx * scale + scale).min(doc_tiles_x);
    let end_ty = (coord.ty * scale + scale).min(doc_tiles_y);

    if start_tx >= end_tx || start_ty >= end_ty {
        return None;
    }

    let mut expected: Option<[u16; 4]> = None;
    for ty in start_ty..end_ty {
        for tx in start_tx..end_tx {
            let tile = grid.tiles.get(&TileCoord::new(tx, ty))?;
            let raw_solid = tile.solid_rgba16f()?;
            let solid = match mono_thresh {
                Some(thresh) => binarize_solid_rgba16f(raw_solid, thresh),
                None => raw_solid,
            };
            match expected {
                None => expected = Some(solid),
                Some(prev) if prev == solid => {}
                Some(_) => return None,
            }
        }
    }
    expected
}

/// Computes a deterministic 64-bit version for mipmap tile `(lod, coord)` purely from its
/// 4 child quadrant versions (down to LOD-0 per-tile `TileData::version`).
///
/// Returns `0` when all descendant LOD-0 tiles are absent/empty.
/// Unmodified sibling subtrees retain the exact same version across localized strokes, so
/// untouched LOD 1..=MAX_TILE_LOD tiles stay resident in VRAM with zero invalidation or recompute!
pub fn compute_lod_tile_version(grid: &SparseLayerGrid, lod: u8, coord: TileCoord) -> u64 {
    compute_lod_tile_version_with_mono(grid, lod, coord, None)
}

/// Monochrome-aware variant of [`compute_lod_tile_version`] that mixes `mono_thresh` into
/// LOD `1..=MAX_TILE_LOD` versions so changing expression color or monochrome threshold automatically
/// invalidates stale mipmap tiles without changing non-monochrome (`None`) version hashes.
pub fn compute_lod_tile_version_with_mono(
    grid: &SparseLayerGrid,
    lod: u8,
    coord: TileCoord,
    mono_thresh: Option<u8>,
) -> u64 {
    if lod == 0 {
        return grid.tiles.get(&coord).map(|t| t.version).unwrap_or(0);
    }
    let c0 = compute_lod_tile_version_with_mono(
        grid,
        lod - 1,
        TileCoord::new(coord.tx * 2, coord.ty * 2),
        mono_thresh,
    );
    let c1 = compute_lod_tile_version_with_mono(
        grid,
        lod - 1,
        TileCoord::new(coord.tx * 2 + 1, coord.ty * 2),
        mono_thresh,
    );
    let c2 = compute_lod_tile_version_with_mono(
        grid,
        lod - 1,
        TileCoord::new(coord.tx * 2, coord.ty * 2 + 1),
        mono_thresh,
    );
    let c3 = compute_lod_tile_version_with_mono(
        grid,
        lod - 1,
        TileCoord::new(coord.tx * 2 + 1, coord.ty * 2 + 1),
        mono_thresh,
    );
    if (c0 | c1 | c2 | c3) == 0 {
        return 0;
    }
    let mut h: u64 = 0xcbf29ce484222325 ^ (lod as u64);
    for v in [c0, c1, c2, c3] {
        h ^= v.wrapping_add(0x9e3779b97f4a7c15);
        h = h.wrapping_mul(0x100000001b3);
        h ^= h >> 31;
    }
    if let Some(thresh) = mono_thresh {
        h ^= 0x4d4f_4e4f_0000_0100u64 | u64::from(thresh);
        h = h.wrapping_mul(0x100000001b3);
        h ^= h >> 31;
    }
    if h == 0 { 1 } else { h }
}

/// Ensures tile `(lod, coord)` of `grid` is resident in `tile_pool`, recursively uploading
/// missing LOD-0 children and generating parent mipmaps while pinning each resolved sibling
/// so computing later siblings or acquiring the destination slot can NEVER evict an earlier one.
///
/// Uniform `SolidColor` regions at any LOD `0..=3` resolve in O(1) VRAM via the shared solid
/// slot cache with zero mipmap generation overhead.
#[allow(clippy::too_many_arguments)]
pub fn ensure_grid_lod_tile_recursive(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tile_pool: &mut GpuTilePool,
    doc_id: &str,
    layer_id: &str,
    grid: &SparseLayerGrid,
    doc_w: u32,
    doc_h: u32,
    lod: u8,
    coord: TileCoord,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<u32> {
    ensure_grid_lod_tile_recursive_with_mono(
        device,
        queue,
        tile_pool,
        doc_id,
        layer_id,
        grid,
        doc_w,
        doc_h,
        lod,
        coord,
        None,
        scratch,
    )
}

/// Monochrome-aware variant of [`ensure_grid_lod_tile_recursive`].
#[allow(clippy::too_many_arguments)]
pub fn ensure_grid_lod_tile_recursive_with_mono(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tile_pool: &mut GpuTilePool,
    doc_id: &str,
    layer_id: &str,
    grid: &SparseLayerGrid,
    doc_w: u32,
    doc_h: u32,
    lod: u8,
    coord: TileCoord,
    mono_thresh: Option<u8>,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<u32> {
    let doc_key = tile_pool.intern_doc(doc_id);
    let layer_key = tile_pool.intern_layer(layer_id);
    ensure_grid_lod_tile_recursive_interned(
        device,
        queue,
        tile_pool,
        doc_key,
        layer_key,
        grid,
        doc_w,
        doc_h,
        lod,
        coord,
        mono_thresh,
        scratch,
    )
}

#[allow(clippy::too_many_arguments)]
fn ensure_grid_lod_tile_recursive_interned(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tile_pool: &mut GpuTilePool,
    doc_key: u32,
    layer_key: u32,
    grid: &SparseLayerGrid,
    doc_w: u32,
    doc_h: u32,
    lod: u8,
    coord: TileCoord,
    mono_thresh: Option<u8>,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<u32> {
    if lod == 0 {
        let tile = grid.tiles.get(&coord)?;
        let key = GpuTileKey {
            doc_id: doc_key,
            layer_id: layer_key,
            lod: 0,
            coord,
        };
        return tile_pool
            .ensure_tile_uploaded_growable(device, queue, key, tile, scratch)
            .ok();
    }

    let key = GpuTileKey {
        doc_id: doc_key,
        layer_id: layer_key,
        lod,
        coord,
    };

    if let Some(solid_16f) =
        uniform_solid_color_for_lod_tile_with_mono(grid, lod, coord, doc_w, doc_h, mono_thresh)
    {
        tile_pool.evict_key(&key);
        return Some(tile_pool.ensure_solid_color_slot_growable(device, queue, solid_16f));
    }

    let expected_ver = compute_lod_tile_version_with_mono(grid, lod, coord, mono_thresh);
    if expected_ver == 0 {
        tile_pool.evict_key(&key);
        return None;
    }

    if let Some(slot) = tile_pool.get_slot_if_version(&key, expected_ver) {
        return Some(slot);
    }

    let child_coords = [
        TileCoord::new(coord.tx * 2, coord.ty * 2),
        TileCoord::new(coord.tx * 2 + 1, coord.ty * 2),
        TileCoord::new(coord.tx * 2, coord.ty * 2 + 1),
        TileCoord::new(coord.tx * 2 + 1, coord.ty * 2 + 1),
    ];
    let mut child_slots = [None; 4];
    for (qi, cc) in child_coords.iter().enumerate() {
        if let Some(slot) = ensure_grid_lod_tile_recursive_interned(
            device,
            queue,
            tile_pool,
            doc_key,
            layer_key,
            grid,
            doc_w,
            doc_h,
            lod - 1,
            *cc,
            mono_thresh,
            scratch,
        ) {
            tile_pool.pin_slot(slot);
            child_slots[qi] = Some(slot);
        }
    }

    let res = if child_slots.iter().any(|s| s.is_some()) {
        Some(tile_pool.generate_mipmap_tile_with_mono(
            device,
            queue,
            key,
            child_slots,
            expected_ver,
            mono_thresh,
        ))
    } else {
        tile_pool.evict_key(&key);
        None
    };

    for s in child_slots.into_iter().flatten() {
        tile_pool.unpin_slot(s);
    }

    res
}

fn grid_has_any_tile_in_lod(grid: &SparseLayerGrid, lod: u8, coord: TileCoord) -> bool {
    if lod == 0 {
        return grid.tiles.contains_key(&coord);
    }
    let scale = 1i32 << lod;
    let base_tx = coord.tx * scale;
    let base_ty = coord.ty * scale;
    for dy in 0..scale {
        for dx in 0..scale {
            if grid.tiles.contains_key(&TileCoord::new(base_tx + dx, base_ty + dy)) {
                return true;
            }
        }
    }
    false
}

/// Regenerates all dirty/requested mipmap tiles across LOD 1 -> ... -> MAX_TILE_LOD in a **SINGLE batched
/// `CommandEncoder` + `queue.submit`** (gracefully chunking only when tight VRAM limits require it).
///
/// Preserves evicted-sibling safety identically to [`ensure_grid_lod_tile_recursive`] and skips
/// compute completely for uniform `SolidColor` regions and unmodified sibling subtrees.
#[allow(clippy::too_many_arguments)]
pub fn regenerate_grid_lods_batched(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tile_pool: &mut GpuTilePool,
    doc_id: &str,
    layer_id: &str,
    grid: &SparseLayerGrid,
    doc_w: u32,
    doc_h: u32,
    dirty_lods: &[Vec<TileCoord>; crate::tiles::LOD_LEVELS],
    evict_dirty_first: bool,
    scratch: Option<&dyn ScratchBackend>,
) {
    regenerate_grid_lods_batched_with_mono(
        device,
        queue,
        tile_pool,
        doc_id,
        layer_id,
        grid,
        doc_w,
        doc_h,
        dirty_lods,
        evict_dirty_first,
        None,
        scratch,
    );
}

#[inline]
fn binarize_mono_rgba16f(rgba16f: [u16; 4], thresh: u8) -> [u16; 4] {
    let a = half::f16::from_bits(rgba16f[3]).to_f32();
    if a < 0.5 {
        return [0, 0, 0, 0];
    }
    let r = half::f16::from_bits(rgba16f[0]).to_f32();
    let g = half::f16::from_bits(rgba16f[1]).to_f32();
    let b = half::f16::from_bits(rgba16f[2]).to_f32();
    let lum = r * 0.299 + g * 0.587 + b * 0.114;
    let one = half::f16::from_f32(1.0).to_bits();
    if lum < f32::from(thresh) / 255.0 {
        [0, 0, 0, one]
    } else {
        [one, one, one, one]
    }
}

/// Computes one LOD `1..=MAX_TILE_LOD` RGBA8 tile (`256×256×4 = 262,144` bytes) directly from CPU
/// LOD-0 `grid.tiles` using exact premultiplied-alpha area averaging matching `cs_downsample`
/// (including optional `mono_thresh` binarization before downsampling), rounded to 8 bits.
///
/// Eliminates uploading hundreds/thousands of throwaway LOD-0 tiles into `GpuTilePool` when
/// opening large canvases zoomed out or changing zoom LOD!
fn build_lod_tile_cpu_rgba8(
    grid: &SparseLayerGrid,
    lod: u8,
    coord: TileCoord,
    mono_thresh: Option<u8>,
    scratch: Option<&dyn ScratchBackend>,
) -> Vec<u8> {
    let scale = 1usize << lod; // 2 .. 32
    let sub = TILE_SIZE / scale; // 128 .. 8
    let mut out = vec![0u8; ATLAS_SLOT_BYTES];
    // Each row of source quadrants fills its own `sub` output rows, so rows build in parallel:
    // a LOD 5 tile averages up to 1024 LOD-0 tiles and would take ~60 ms on one core.
    let band_bytes = sub * TILE_SIZE * 4;
    if lod >= 3 {
        out.par_chunks_mut(band_bytes).enumerate().for_each(|(qy, band)| {
            build_lod_quadrant_row(grid, lod, coord, qy, mono_thresh, scratch, band);
        });
    } else {
        for (qy, band) in out.chunks_mut(band_bytes).enumerate() {
            build_lod_quadrant_row(grid, lod, coord, qy, mono_thresh, scratch, band);
        }
    }
    out
}

/// Fills output rows `qy*sub .. (qy+1)*sub` (`band`, row-relative) of LOD tile `(lod, coord)`
/// from the `scale` LOD-0 source tiles in quadrant row `qy`.
#[allow(clippy::too_many_arguments)]
fn build_lod_quadrant_row(
    grid: &SparseLayerGrid,
    lod: u8,
    coord: TileCoord,
    qy: usize,
    mono_thresh: Option<u8>,
    scratch: Option<&dyn ScratchBackend>,
    out: &mut [u8],
) {
    let scale = 1usize << lod;
    let sub = TILE_SIZE / scale;
    let area = (scale * scale) as u32;
    let half_area = area / 2;
    let mut tmp_rgba8: Vec<u8> = Vec::new();
    for qx in 0..scale {
        let src_coord = TileCoord::new(
            coord.tx * scale as i32 + qx as i32,
            coord.ty * scale as i32 + qy as i32,
        );
        let Some(tile) = grid.tiles.get(&src_coord) else {
            continue;
        };
        let dx0 = qx * sub;
        let dy0 = 0; // `out` is this quadrant row's band

        if let Some(solid_16f) = tile.solid_rgba16f() {
            let px16 = match mono_thresh {
                Some(t) => binarize_mono_rgba16f(solid_16f, t),
                None => solid_16f,
            };
            if px16 != [0, 0, 0, 0] {
                let px = crate::tiles::format::f16_pixel_to_rgba8(px16);
                for by in 0..sub {
                    let row_off = ((dy0 + by) * TILE_SIZE + dx0) * 4;
                    for dst in out[row_off..row_off + sub * 4].chunks_exact_mut(4) {
                        dst.copy_from_slice(&px);
                    }
                }
            }
            continue;
        }

        let Ok(src_rgba8) = tile.rgba8_for_upload(scratch, &mut tmp_rgba8) else {
            continue;
        };
        if src_rgba8.len() < ATLAS_SLOT_BYTES {
            continue;
        }

        for by in 0..sub {
            let out_row_base = ((dy0 + by) * TILE_SIZE + dx0) * 4;
            for bx in 0..sub {
                let mut sum_r = 0u32;
                let mut sum_g = 0u32;
                let mut sum_b = 0u32;
                let mut sum_a = 0u32;
                for oy in 0..scale {
                    let s_off = ((by * scale + oy) * TILE_SIZE + bx * scale) * 4;
                    for ox in 0..scale {
                        let p = s_off + ox * 4;
                        let a = u32::from(src_rgba8[p + 3]);
                        if let Some(thresh) = mono_thresh {
                            // Binarize before averaging (matches `maybe_binarize_mono`).
                            if a >= 128 {
                                sum_a += 255;
                                let lum = 0.299 * f32::from(src_rgba8[p])
                                    + 0.587 * f32::from(src_rgba8[p + 1])
                                    + 0.114 * f32::from(src_rgba8[p + 2]);
                                if lum >= f32::from(thresh) {
                                    sum_r += 255 * 255;
                                }
                            }
                        } else if a > 0 {
                            sum_r += u32::from(src_rgba8[p]) * a;
                            sum_g += u32::from(src_rgba8[p + 1]) * a;
                            sum_b += u32::from(src_rgba8[p + 2]) * a;
                            sum_a += a;
                        }
                    }
                }
                if sum_a == 0 {
                    continue;
                }
                if mono_thresh.is_some() {
                    sum_g = sum_r;
                    sum_b = sum_r;
                }
                let half_a = sum_a / 2;
                let d = out_row_base + bx * 4;
                out[d] = ((sum_r + half_a) / sum_a).min(255) as u8;
                out[d + 1] = ((sum_g + half_a) / sum_a).min(255) as u8;
                out[d + 2] = ((sum_b + half_a) / sum_a).min(255) as u8;
                out[d + 3] = ((sum_a + half_area) / area).min(255) as u8;
            }
        }
    }
}

/// Monochrome-aware variant of [`regenerate_grid_lods_batched`] that binarizes LOD-0 texels
/// at `mono_thresh` BEFORE 2×2 box downsampling into LOD 1 so zoomed-out monochrome layers
/// (including black+white ink and non-destructive Color/Gray layers in Monochrome expression)
/// display smoothly area-averaged edges with zero post-filter thresholding pixelation.
#[allow(clippy::too_many_arguments)]
pub fn regenerate_grid_lods_batched_with_mono(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tile_pool: &mut GpuTilePool,
    doc_id: &str,
    layer_id: &str,
    grid: &SparseLayerGrid,
    doc_w: u32,
    doc_h: u32,
    dirty_lods: &[Vec<TileCoord>; crate::tiles::LOD_LEVELS],
    evict_dirty_first: bool,
    mono_thresh: Option<u8>,
    scratch: Option<&dyn ScratchBackend>,
) {
    if dirty_lods.iter().all(Vec::is_empty) {
        return;
    }

    let doc_key = tile_pool.intern_doc(doc_id);
    let layer_key = tile_pool.intern_layer(layer_id);

    // 1. Optionally evict explicitly dirty keys first so stale versions are never reused
    if evict_dirty_first {
        for (lod_idx, coords) in dirty_lods.iter().enumerate() {
            let target_lod = (lod_idx + 1) as u8;
            for &coord in coords {
                tile_pool.evict_key(&GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod: target_lod,
                    coord,
                });
            }
        }
    }

    // 1b. Direct parallel CPU LOD fast-path whenever requested LOD 1..=MAX_TILE_LOD tiles do NOT already
    //     have their source LOD-0 children resident in VRAM (e.g. opening/zooming out an 8K–16K
    //     multi-layer canvas). Builds ONLY the requested LOD tiles in parallel via Rayon and
    //     uploads them through the reusable staging ring — ZERO throwaway LOD-0 GPU uploads and
    //     ZERO GpuTilePool atlas bloat!
    {
        let mut cpu_req: Vec<(u8, TileCoord, u64)> = Vec::new();
        let mut missing_lod0_count = 0usize;
        let mut total_req_lod0_needed = 0usize;
        for (lod_idx, coords) in dirty_lods.iter().enumerate() {
            let lod = (lod_idx + 1) as u8;
            for &coord in coords {
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod,
                    coord,
                };
                if let Some(solid_16f) = uniform_solid_color_for_lod_tile_with_mono(
                    grid,
                    lod,
                    coord,
                    doc_w,
                    doc_h,
                    mono_thresh,
                ) {
                    tile_pool.evict_key(&key);
                    let _ = tile_pool.ensure_solid_color_slot_growable(device, queue, solid_16f);
                    continue;
                }
                let expected_ver = compute_lod_tile_version_with_mono(grid, lod, coord, mono_thresh);
                if expected_ver == 0 {
                    tile_pool.evict_key(&key);
                    continue;
                }
                if tile_pool.get_slot_if_version(&key, expected_ver).is_some() {
                    continue;
                }
                cpu_req.push((lod, coord, expected_ver));
                if missing_lod0_count <= 4 {
                    let scale = 1i32 << lod;
                    let bx = coord.tx * scale;
                    let by = coord.ty * scale;
                    for dy in 0..scale {
                        for dx in 0..scale {
                            let cc = TileCoord::new(bx + dx, by + dy);
                            if let Some(t) = grid.tiles.get(&cc) {
                                total_req_lod0_needed += 1;
                                if t.solid_rgba16f().is_none() {
                                    let ckey = GpuTileKey {
                                        doc_id: doc_key,
                                        layer_id: layer_key,
                                        lod: 0,
                                        coord: cc,
                                    };
                                    if !tile_pool.has_slot_with_version(&ckey, t.version) {
                                        missing_lod0_count += 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if cpu_req.is_empty() {
            return;
        }
        // If > 4 LOD-0 tiles would have to be uploaded just as throwaway mipmap inputs (or we
        // are building LOD >= 2 tiles without LOD 1 requested), compute directly on CPU in parallel!
        let only_higher_lods = dirty_lods[0].is_empty();
        if missing_lod0_count > 4 || (only_higher_lods && missing_lod0_count > 0 && total_req_lod0_needed > 4) {
            // Deduplicate `(lod, coord)` in case caller passed duplicate coords
            cpu_req.sort_unstable_by_key(|&(lod, c, _)| (lod, c.ty, c.tx));
            cpu_req.dedup_by_key(|item| (item.0, item.1));

            let built: Vec<(u8, TileCoord, u64, Vec<u8>)> = if cpu_req.len() > 2 {
                cpu_req
                    .par_iter()
                    .map(|&(lod, coord, ver)| {
                        let bytes =
                            build_lod_tile_cpu_rgba8(grid, lod, coord, mono_thresh, scratch);
                        (lod, coord, ver, bytes)
                    })
                    .collect()
            } else {
                cpu_req
                    .iter()
                    .map(|&(lod, coord, ver)| {
                        let bytes =
                            build_lod_tile_cpu_rgba8(grid, lod, coord, mono_thresh, scratch);
                        (lod, coord, ver, bytes)
                    })
                    .collect()
            };

            let mut pinned: Vec<u32> = Vec::with_capacity(built.len());
            let mut upload_slots: Vec<u32> = Vec::with_capacity(built.len());
            for &(lod, coord, ver, _) in &built {
                let key = GpuTileKey {
                    doc_id: doc_key,
                    layer_id: layer_key,
                    lod,
                    coord,
                };
                let slot = tile_pool.acquire_slot_growable(device, queue, key, ver);
                tile_pool.pin_slot(slot);
                pinned.push(slot);
                upload_slots.push(slot);
            }
            let upload_jobs: Vec<(u32, &[u8])> = upload_slots
                .iter()
                .zip(built.iter())
                .map(|(&slot, (_, _, _, bytes))| (slot, bytes.as_slice()))
                .collect();
            tile_pool.upload_rgba8_batch(device, queue, &upload_jobs);
            tile_pool.mipmaps_generated = tile_pool
                .mipmaps_generated
                .saturating_add(built.len() as u64);
            tile_pool.mipmap_submits = tile_pool.mipmap_submits.saturating_add(1);
            for s in pinned {
                tile_pool.unpin_slot(s);
            }
            return;
        }
    }

    // 2. Build dependency DAG top-down (LOD MAX_TILE_LOD -> ... -> 1), skipping solid-color & up-to-date tiles
    let mut levels: [HashSet<TileCoord>; crate::tiles::LOD_LEVELS] =
        dirty_lods.each_ref().map(|coords| coords.iter().copied().collect());
    let mut expected_versions: [HashMap<TileCoord, u64>; crate::tiles::LOD_LEVELS] =
        crate::tiles::per_lod();

    for lod_idx in (0..crate::tiles::LOD_LEVELS).rev() {
        let lod = (lod_idx + 1) as u8;
        let current: Vec<TileCoord> = levels[lod_idx].iter().copied().collect();
        for coord in current {
            let key = GpuTileKey {
                doc_id: doc_key,
                layer_id: layer_key,
                lod,
                coord,
            };
            if let Some(solid_16f) = uniform_solid_color_for_lod_tile_with_mono(
                grid,
                lod,
                coord,
                doc_w,
                doc_h,
                mono_thresh,
            ) {
                tile_pool.evict_key(&key);
                let _ = tile_pool.ensure_solid_color_slot_growable(device, queue, solid_16f);
                levels[lod_idx].remove(&coord);
                continue;
            }
            let expected_ver = compute_lod_tile_version_with_mono(grid, lod, coord, mono_thresh);
            if expected_ver == 0 {
                tile_pool.evict_key(&key);
                levels[lod_idx].remove(&coord);
                continue;
            }
            if tile_pool.get_slot_if_version(&key, expected_ver).is_some() {
                levels[lod_idx].remove(&coord);
                continue;
            }
            expected_versions[lod_idx].insert(coord, expected_ver);
            if lod > 1 {
                let child_coords = [
                    TileCoord::new(coord.tx * 2, coord.ty * 2),
                    TileCoord::new(coord.tx * 2 + 1, coord.ty * 2),
                    TileCoord::new(coord.tx * 2, coord.ty * 2 + 1),
                    TileCoord::new(coord.tx * 2 + 1, coord.ty * 2 + 1),
                ];
                for cc in child_coords {
                    if grid_has_any_tile_in_lod(grid, lod - 1, cc) {
                        levels[lod_idx - 1].insert(cc);
                    }
                }
            }
        }
    }

    // 3. Emit LOD 1 -> ... -> MAX_TILE_LOD bottom-up into ONE dynamic-uniform CommandEncoder + queue.submit
    //    (chunking early whenever unpinned slots get tight so throwaway LOD 0..2 children reuse
    //     existing atlas slots instead of growing VRAM to 1 GB or evicting other layers' pinned LODs).
    let mut dispatches: Vec<(MipmapUniforms, u32)> = Vec::with_capacity(
        levels.iter().map(HashSet::len).sum(),
    );
    let mut pending_submit_pins: Vec<u32> = Vec::with_capacity(dispatches.capacity() * 4);
    let mut prev_level_pins: Vec<u32> = Vec::new();
    let mut cur_level_pins: Vec<u32> = Vec::new();

    for (lod_idx, level_set) in levels.iter().enumerate() {
        if level_set.is_empty() {
            continue;
        }
        let lod = (lod_idx + 1) as u8;
        let mut coords: Vec<TileCoord> = level_set.iter().copied().collect();
        coords.sort_by_key(|c| (c.ty, c.tx));

        for coord in coords {
            let parent_key = GpuTileKey {
                doc_id: doc_key,
                layer_id: layer_key,
                lod,
                coord,
            };
            let parent_ver = expected_versions[lod_idx]
                .get(&coord)
                .copied()
                .unwrap_or_else(|| {
                    compute_lod_tile_version_with_mono(grid, lod, coord, mono_thresh)
                });

            // Flush accumulated dispatches and release consumed child pins BEFORE growing the atlas
            // so transient LOD 0..2 scratch tiles stay bounded inside the existing VRAM budget.
            let flush_margin = (tile_pool.capacity() / 8).clamp(5, 32);
            if tile_pool.unpinned_slot_count() <= flush_margin && !dispatches.is_empty() {
                tile_pool.submit_mipmap_jobs(device, queue, &dispatches);
                dispatches.clear();
                for s in pending_submit_pins.drain(..) {
                    tile_pool.unpin_slot(s);
                }
                if tile_pool.unpinned_slot_count() <= flush_margin {
                    for s in prev_level_pins.drain(..) {
                        tile_pool.unpin_slot(s);
                    }
                    for s in cur_level_pins.drain(..) {
                        tile_pool.unpin_slot(s);
                    }
                }
            }

            let child_coords = [
                TileCoord::new(coord.tx * 2, coord.ty * 2),
                TileCoord::new(coord.tx * 2 + 1, coord.ty * 2),
                TileCoord::new(coord.tx * 2, coord.ty * 2 + 1),
                TileCoord::new(coord.tx * 2 + 1, coord.ty * 2 + 1),
            ];
            let mut child_slots = [None; 4];

            for (qi, cc) in child_coords.iter().enumerate() {
                if lod == 1 {
                    if let Some(tile) = grid.tiles.get(cc) {
                        let ckey = GpuTileKey {
                            doc_id: doc_key,
                            layer_id: layer_key,
                            lod: 0,
                            coord: *cc,
                        };
                        if let Ok(slot) = tile_pool
                            .ensure_tile_uploaded_growable(device, queue, ckey, tile, scratch)
                        {
                            tile_pool.pin_slot(slot);
                            pending_submit_pins.push(slot);
                            child_slots[qi] = Some(slot);
                        }
                    }
                } else if let Some(solid_16f) = uniform_solid_color_for_lod_tile_with_mono(
                    grid,
                    lod - 1,
                    *cc,
                    doc_w,
                    doc_h,
                    mono_thresh,
                ) {
                    let slot = tile_pool.ensure_solid_color_slot_growable(device, queue, solid_16f);
                    tile_pool.pin_slot(slot);
                    pending_submit_pins.push(slot);
                    child_slots[qi] = Some(slot);
                } else {
                    let ckey = GpuTileKey {
                        doc_id: doc_key,
                        layer_id: layer_key,
                        lod: lod - 1,
                        coord: *cc,
                    };
                    let child_ver = expected_versions[lod_idx - 1]
                        .get(cc)
                        .copied()
                        .unwrap_or_else(|| {
                            compute_lod_tile_version_with_mono(grid, lod - 1, *cc, mono_thresh)
                        });
                    if child_ver != 0 {
                        if let Some(slot) = tile_pool.get_slot_if_version(&ckey, child_ver) {
                            tile_pool.pin_slot(slot);
                            pending_submit_pins.push(slot);
                            child_slots[qi] = Some(slot);
                        } else {
                            // Only reachable under ultra-tight VRAM chunk eviction: flush pending batch
                            // and regenerate the evicted child cleanly.
                            if !dispatches.is_empty() {
                                tile_pool.submit_mipmap_jobs(device, queue, &dispatches);
                                dispatches.clear();
                                for s in pending_submit_pins.drain(..) {
                                    tile_pool.unpin_slot(s);
                                }
                                // Re-pin earlier quadrants of this tile so they stay protected
                                for prev_s in child_slots.iter().take(qi).flatten() {
                                    tile_pool.pin_slot(*prev_s);
                                    pending_submit_pins.push(*prev_s);
                                }
                            }
                            if let Some(slot) = ensure_grid_lod_tile_recursive_interned(
                                device,
                                queue,
                                tile_pool,
                                doc_key,
                                layer_key,
                                grid,
                                doc_w,
                                doc_h,
                                lod - 1,
                                *cc,
                                mono_thresh,
                                scratch,
                            ) {
                                tile_pool.pin_slot(slot);
                                pending_submit_pins.push(slot);
                                child_slots[qi] = Some(slot);
                            }
                        }
                    }
                }
            }

            if child_slots.iter().any(|s| s.is_some()) {
                let dst_slot =
                    tile_pool.acquire_slot_growable(device, queue, parent_key, parent_ver);
                tile_pool.pin_slot(dst_slot);
                cur_level_pins.push(dst_slot);
                let mono_flags = match (lod, mono_thresh) {
                    (1, Some(t)) => [1, u32::from(t), 0, 0],
                    _ => [0; 4],
                };
                dispatches.push((
                    MipmapUniforms {
                        child_slots: [
                            child_slots[0].map(|s| s as i32).unwrap_or(-1),
                            child_slots[1].map(|s| s as i32).unwrap_or(-1),
                            child_slots[2].map(|s| s as i32).unwrap_or(-1),
                            child_slots[3].map(|s| s as i32).unwrap_or(-1),
                        ],
                        mono_flags,
                    },
                    dst_slot,
                ));
            } else {
                tile_pool.evict_key(&parent_key);
            }
        }

        // Outputs from `lod - 1` are no longer needed once the current level's dispatches submit.
        pending_submit_pins.extend(prev_level_pins.drain(..));
        std::mem::swap(&mut prev_level_pins, &mut cur_level_pins);
    }

    if !dispatches.is_empty() {
        tile_pool.submit_mipmap_jobs(device, queue, &dispatches);
    }
    for s in pending_submit_pins {
        tile_pool.unpin_slot(s);
    }
    for s in prev_level_pins {
        tile_pool.unpin_slot(s);
    }
    for s in cur_level_pins {
        tile_pool.unpin_slot(s);
    }
}

#[cfg(test)]
mod cpu_lod_tests {
    use super::*;
    use crate::tiles::{TileData, TileFormat, TileKind, BYTES_32BIT};

    /// LOD tiles built on CPU (row-parallel from LOD 3 up) equal a serial build and the exact
    /// alpha-weighted area average of their source block, up to LOD 5 (32×32 LOD-0 tiles).
    #[test]
    fn cpu_lod5_tile_is_the_area_average_of_its_lod0_block() {
        let mut grid = SparseLayerGrid::new(TileFormat::Color32Bit);
        for ty in 0..32i32 {
            for tx in 0..32i32 {
                if (tx + ty) % 3 == 0 {
                    continue; // holes average in as transparent
                }
                let tile = if tx % 4 == 0 {
                    TileData::new_solid(TileFormat::Color32Bit, TileKind::Raster, [200, 100, 50, 255])
                } else {
                    let mut rgba = vec![0u8; BYTES_32BIT];
                    for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
                        let (x, y) = (i % TILE_SIZE, i / TILE_SIZE);
                        px.copy_from_slice(&[(x ^ y) as u8, tx as u8 * 7, ty as u8 * 7, 128 + (x % 128) as u8]);
                    }
                    TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, rgba)
                };
                grid.set_tile(TileCoord::new(tx, ty), Arc::new(tile));
            }
        }
        let lod = 5u8;
        let coord = TileCoord::new(0, 0);
        let built = build_lod_tile_cpu_rgba8(&grid, lod, coord, None, None);

        let sub = TILE_SIZE >> lod;
        let mut serial = vec![0u8; ATLAS_SLOT_BYTES];
        for (qy, band) in serial.chunks_mut(sub * TILE_SIZE * 4).enumerate() {
            build_lod_quadrant_row(&grid, lod, coord, qy, None, None, band);
        }
        assert!(built == serial);

        // Output texel (ox, oy) averages doc pixels [ox*32, ox*32+32) × [oy*32, oy*32+32).
        for (ox, oy) in [(0usize, 0usize), (37, 5), (100, 200), (255, 255)] {
            let (mut r, mut a, mut n) = (0u64, 0u64, 0u64);
            for dy in 0..32 {
                for dx in 0..32 {
                    let (gx, gy) = (ox * 32 + dx, oy * 32 + dy);
                    let c = TileCoord::new((gx / TILE_SIZE) as i32, (gy / TILE_SIZE) as i32);
                    n += 1;
                    let Some(t) = grid.tiles.get(&c) else { continue };
                    let px = t.to_rgba8(None, false).unwrap();
                    let o = ((gy % TILE_SIZE) * TILE_SIZE + gx % TILE_SIZE) * 4;
                    r += u64::from(px[o]) * u64::from(px[o + 3]);
                    a += u64::from(px[o + 3]);
                }
            }
            let d = (oy * TILE_SIZE + ox) * 4;
            let want_a = ((a + n / 2) / n) as u8;
            assert_eq!(built[d + 3], want_a, "alpha at ({ox},{oy})");
            if a > 0 {
                assert_eq!(built[d], ((r + a / 2) / a) as u8, "red at ({ox},{oy})");
            }
        }
    }
}
