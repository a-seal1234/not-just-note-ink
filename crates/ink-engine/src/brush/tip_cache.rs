//! GPU Brush Tip & Paper Grain Texture Cache (`tip_cache.rs`).
//!
//! - Stores uploaded custom tips (`.sut`, `.inkb`, PNG/RGBA8) & built-in procedural tips
//!   keyed by content hash (`String`), so tips upload once and stay resident in GPU memory.
//! - Assembles multi-subTip sets (`Vec<String>`) into a single `wgpu::Texture` `D2Array`
//!   (resizing heterogeneous sub-tips cleanly into a shared slot dimension if needed) so an
//!   entire multi-tip stroke binds ONE `texture_2d_array<f32>` with zero draw-call breaks.
//! - Manages seamless 512×512 surface heightfields & custom paper grain textures with repeat sampling.

use super::mipmap::halve_mip;
use super::procedural_tips::{
    cached_builtin_paper_mip_pyramid_r8, cached_builtin_tip_r8, canonical_paper_id,
};
use crate::gpu_texture::EngineTextures;
use crate::io::png_codec::decode_png_rgba8;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

static NEXT_TIP_CACHE_TEX_ID: AtomicU64 = AtomicU64::new(1);

/// Kind of uploaded brush image asset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrushTextureKind {
    Tip,
    Paper,
}

#[derive(Debug, Clone)]
enum CpuTipPixels {
    /// Single-channel `R8` alpha mask (`r == g == b == 255` wherever `a > 0`) — 4× smaller than RGBA8.
    AlphaMaskR8(Arc<Vec<u8>>),
    /// Single-channel `R8` alpha mask with black ink (`r == g == b == 0` wherever `a > 0`). This is
    /// how Clip Studio `.sut` alpha-only and 1-bit tip layers decode. Keeping the ink colour lets
    /// dual-tone / colour tips still read black, while storing 1 byte per pixel instead of 4.
    AlphaMaskR8Black(Arc<Vec<u8>>),
    /// Full 4-channel straight `RGBA8` (for color tips, dual-tone tips, and non-white custom tips).
    Rgba8(Arc<Vec<u8>>),
}

impl CpuTipPixels {
    #[inline]
    fn byte_len(&self) -> usize {
        match self {
            Self::AlphaMaskR8(buf) | Self::AlphaMaskR8Black(buf) | Self::Rgba8(buf) => buf.len(),
        }
    }
}

#[derive(Debug, Clone)]
struct CpuImageAsset {
    width: u32,
    height: u32,
    pixels: CpuTipPixels,
}

impl CpuImageAsset {
    #[inline]
    fn byte_len(&self) -> usize {
        self.pixels.byte_len()
    }
}

#[derive(Debug, Clone)]
struct CpuPaperAsset {
    width: u32,
    height: u32,
    r8: Arc<Vec<u8>>,
}

impl CpuPaperAsset {
    #[inline]
    fn byte_len(&self) -> usize {
        self.r8.len()
    }
}

/// CPU-side snapshot of custom uploaded brush tips & paper textures extracted right before
/// dropping a lost GPU renderer and restored into the rebuilt [`TipTextureCache`] — zero
/// duplicate RAM during normal operation while preserving DX12 device-lost recovery parity.
#[derive(Debug, Default)]
pub struct TipCpuCacheSnapshot {
    tips: Vec<(String, CpuImageAsset)>,
    papers: Vec<(String, CpuPaperAsset)>,
}

impl TipCpuCacheSnapshot {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.tips.is_empty() && self.papers.is_empty()
    }
}

/// GPU-resident tip set (`texture_2d_array<f32>` of `1..=N` sub-tips with full mipmap chain).
/// Single-channel alpha-mask tip sets upload as `R8Unorm` (`is_r8_alpha = true`, 4× less VRAM);
/// multi-channel color/dual-tone tip sets upload as premultiplied `Rgba8Unorm` (`is_r8_alpha = false`).
pub struct GpuTipArray {
    pub id: u64,
    pub texture: wgpu::Texture,
    pub view: wgpu::TextureView,
    pub width: u32,
    pub height: u32,
    pub layer_count: u32,
    pub mip_level_count: u32,
    pub aspect_w_over_h: f32,
    pub is_r8_alpha: bool,
    /// R8 sets only: the tip's ink RGB is black instead of white (see [`CpuTipPixels::AlphaMaskR8Black`]).
    pub r8_ink_black: bool,
}

impl GpuTipArray {
    /// Shader tip mode: `1` = premultiplied RGBA8, `2` = R8 alpha with white ink,
    /// `3` = R8 alpha with black ink. (`0`, no texture, is decided by the caller.)
    #[inline]
    pub fn tip_mode(&self) -> u32 {
        match (self.is_r8_alpha, self.r8_ink_black) {
            (false, _) => 1,
            (true, false) => 2,
            (true, true) => 3,
        }
    }
}

/// GPU-resident seamless paper / surface heightfield texture (`texture_2d<f32>`, `R8Unorm` with full seamless mipmap chain).
pub struct GpuPaperTexture {
    pub id: u64,
    pub texture: wgpu::Texture,
    pub view: wgpu::TextureView,
    pub width: u32,
    pub height: u32,
    pub mip_level_count: u32,
}

const MAX_GPU_TIP_ARRAYS: usize = 64;
const MAX_GPU_PAPERS: usize = 32;
const MAX_CPU_TIPS: usize = 64;
const MAX_CPU_TIP_BYTES: usize = 32 * 1024 * 1024;
const MAX_CPU_PAPERS: usize = 32;
const MAX_CPU_PAPER_BYTES: usize = 32 * 1024 * 1024;
const IDLE_KEEP_GPU_PAPERS: usize = 4;

enum ResolvedPaperTarget {
    Default,
    GpuMapKey(String),
}

#[inline]
fn canonicalize_paper_key<'a>(key: &'a str) -> &'a str {
    canonical_paper_id(key).unwrap_or(key)
}

/// Manages content-hashed CPU+GPU caches for brush tips, sub-tip arrays, and paper textures
/// with true bounded LRU eviction (zero full-cache `.clear()` hitches and active-stroke protection).
pub struct TipTextureCache {
    /// Bounded LRU cache of custom uploaded single tip images keyed by content hash + monotonic LRU tick.
    /// Built-in procedural tips are read zero-copy from `BUILTIN_TIP_CACHE` rather than duplicated here.
    cpu_tips: HashMap<String, (CpuImageAsset, u64)>,
    cpu_tip_bytes: usize,
    /// Bounded LRU cache of custom uploaded R8 paper heightfields for DX12 device-lost recovery & re-upload.
    cpu_papers: HashMap<String, (CpuPaperAsset, u64)>,
    cpu_paper_bytes: usize,
    /// Tip keys explicitly pinned by an active stroke (never evicted mid-stroke).
    pinned_tip_keys: HashSet<String>,
    /// Most recently resolved tip keys (also protected against mid-stroke LRU eviction).
    last_resolved_tip_keys: Vec<String>,
    /// Joined GPU array key of the most recently resolved tip set.
    last_resolved_joined_tip_key: Option<String>,
    /// Assembled GPU `D2Array` tip sets keyed by canonical joined key list + monotonic LRU tick.
    gpu_tip_arrays: HashMap<String, (GpuTipArray, u64)>,
    /// GPU paper textures (`R8Unorm`) keyed by content hash or canonical `SurfaceTextureId` + monotonic LRU tick.
    gpu_papers: HashMap<String, (GpuPaperTexture, u64)>,
    /// Custom tip/paper content hashes evicted from CPU LRU caches (drained to notify JS so
    /// `uploadedBrushTextureHashes` drops them and re-uploads transparently if used again).
    evicted_custom_hashes: Vec<String>,
    /// Monotonic access clock for LRU eviction.
    lru_clock: u64,
    /// Always-valid fallback 1×1 white tip `D2Array` (1 layer, `Rgba8Unorm`).
    fallback_tip: GpuTipArray,
    /// Tiny 1×1 neutral `R8Unorm` paper fallback if queried before GPU paper initialization.
    fallback_paper_1x1: GpuPaperTexture,
    /// Lazily-uploaded default 1024×1024 `R8Unorm` cold-press paper texture (shared via `Arc<OnceLock>` so
    /// background prewarm can populate it off the cold startup path).
    default_paper: Arc<OnceLock<GpuPaperTexture>>,
}

impl TipTextureCache {
    pub fn new(device: &wgpu::Device, queue: &wgpu::Queue) -> Self {
        let fallback_tip =
            Self::upload_tip_array_rgba8(device, queue, 1, 1, &[vec![255, 255, 255, 255]]);
        let fallback_paper_1x1 = Self::upload_paper_2d_r8(device, queue, 1, 1, &[128u8]);

        Self {
            cpu_tips: HashMap::new(),
            cpu_tip_bytes: 0,
            cpu_papers: HashMap::new(),
            cpu_paper_bytes: 0,
            pinned_tip_keys: HashSet::new(),
            last_resolved_tip_keys: Vec::new(),
            last_resolved_joined_tip_key: None,
            gpu_tip_arrays: HashMap::new(),
            gpu_papers: HashMap::new(),
            evicted_custom_hashes: Vec::new(),
            lru_clock: 1,
            fallback_tip,
            fallback_paper_1x1,
            default_paper: Arc::new(OnceLock::new()),
        }
    }

    pub(crate) fn ensure_default_paper_in_slot<'a>(
        slot: &'a OnceLock<GpuPaperTexture>,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
    ) -> &'a GpuPaperTexture {
        slot.get_or_init(|| {
            let mips = cached_builtin_paper_mip_pyramid_r8("default")
                .expect("built-in default cold-press paper texture");
            Self::upload_paper_2d_r8_mips(device, queue, &mips)
        })
    }

    fn ensure_default_paper(&self, device: &wgpu::Device, queue: &wgpu::Queue) -> &GpuPaperTexture {
        Self::ensure_default_paper_in_slot(&self.default_paper, device, queue)
    }

    /// Pins active stroke tip keys so bounded LRU eviction can NEVER evict a tip mid-stroke.
    pub fn set_active_stroke_tips<I, S>(&mut self, keys: I)
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.pinned_tip_keys.clear();
        for k in keys {
            let s = k.into();
            if !s.is_empty() {
                self.pinned_tip_keys.insert(s);
            }
        }
    }

    /// Releases active-stroke tip pins on pen-up / cancel.
    pub fn clear_active_stroke_tips(&mut self) {
        self.pinned_tip_keys.clear();
    }

    /// Extracts all custom uploaded CPU tips & papers (zero-copy `Arc` move) before dropping a
    /// lost GPU device so they can be restored into the rebuilt renderer without keeping a
    /// duplicate `uploaded_brush_textures` cache in `engine.rs`.
    pub fn take_cpu_cache(&mut self) -> TipCpuCacheSnapshot {
        let mut tips: Vec<(String, CpuImageAsset, u64)> = self
            .cpu_tips
            .drain()
            .map(|(k, (asset, tick))| (k, asset, tick))
            .collect();
        tips.sort_by_key(|(_, _, tick)| *tick);
        let mut papers: Vec<(String, CpuPaperAsset, u64)> = self
            .cpu_papers
            .drain()
            .map(|(k, (asset, tick))| (k, asset, tick))
            .collect();
        papers.sort_by_key(|(_, _, tick)| *tick);
        self.cpu_tip_bytes = 0;
        self.cpu_paper_bytes = 0;
        TipCpuCacheSnapshot {
            tips: tips.into_iter().map(|(k, a, _)| (k, a)).collect(),
            papers: papers.into_iter().map(|(k, a, _)| (k, a)).collect(),
        }
    }

    /// Restores custom uploaded CPU tips & papers extracted by [`Self::take_cpu_cache`] after
    /// DX12 device-lost recovery, re-uploading custom papers into `gpu_papers` immediately.
    pub fn restore_cpu_cache(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        snapshot: TipCpuCacheSnapshot,
    ) {
        for (hash, asset) in snapshot.tips {
            self.insert_cpu_tip(hash, asset);
        }
        for (hash, paper) in snapshot.papers {
            let w = paper.width;
            let h = paper.height;
            let r8 = Arc::clone(&paper.r8);
            self.insert_cpu_paper(hash.clone(), paper);
            if !self.gpu_papers.contains_key(&hash) {
                self.evict_lru_papers_if_needed();
            }
            let tick = self.next_lru_tick();
            let gpu = Self::upload_paper_2d_r8(device, queue, w, h, &r8);
            self.gpu_papers.insert(hash, (gpu, tick));
        }
    }

    /// Number of custom CPU tip entries currently retained in the bounded LRU cache.
    #[inline]
    pub fn cpu_tip_count(&self) -> usize {
        self.cpu_tips.len()
    }

    /// Total CPU bytes retained in `cpu_tips`.
    #[inline]
    pub fn cpu_tip_bytes(&self) -> usize {
        self.cpu_tip_bytes
    }

    /// Number of non-default GPU paper textures currently resident in `gpu_papers`.
    #[inline]
    pub fn gpu_paper_count(&self) -> usize {
        self.gpu_papers.len()
    }

    #[inline]
    fn next_lru_tick(&mut self) -> u64 {
        let t = self.lru_clock;
        self.lru_clock = self.lru_clock.wrapping_add(1);
        t
    }

    #[inline]
    fn is_tip_key_protected(&self, key: &str) -> bool {
        self.pinned_tip_keys.contains(key)
            || self.last_resolved_tip_keys.iter().any(|k| k == key)
    }

    #[inline]
    fn is_joined_tip_array_protected(&self, joined_key: &str) -> bool {
        if self
            .last_resolved_joined_tip_key
            .as_deref()
            .is_some_and(|k| k == joined_key)
        {
            return true;
        }
        if self.pinned_tip_keys.is_empty() {
            return false;
        }
        joined_key
            .split('|')
            .any(|part| self.pinned_tip_keys.contains(part))
    }

    fn evict_lru_cpu_tips_if_needed(&mut self, incoming_bytes: usize) {
        while self.cpu_tips.len() >= MAX_CPU_TIPS
            || (self.cpu_tip_bytes.saturating_add(incoming_bytes) > MAX_CPU_TIP_BYTES
                && !self.cpu_tips.is_empty())
        {
            let Some(oldest_key) = self
                .cpu_tips
                .iter()
                .filter(|(k, _)| !self.is_tip_key_protected(k))
                .min_by_key(|(_, (_, tick))| *tick)
                .map(|(k, _)| k.clone())
            else {
                // Every remaining CPU tip is currently active/pinned — never evict mid-stroke!
                break;
            };
            if let Some((evicted, _)) = self.cpu_tips.remove(&oldest_key) {
                self.cpu_tip_bytes = self.cpu_tip_bytes.saturating_sub(evicted.byte_len());
                self.evicted_custom_hashes.push(oldest_key);
            }
        }
    }

    fn insert_cpu_tip(&mut self, hash: String, asset: CpuImageAsset) {
        let incoming = asset.byte_len();
        if let Some((old, _)) = self.cpu_tips.remove(&hash) {
            self.cpu_tip_bytes = self.cpu_tip_bytes.saturating_sub(old.byte_len());
            // Invalidate any assembled GPU tip array that referenced the replaced key.
            self.gpu_tip_arrays
                .retain(|joined, _| !joined.split('|').any(|part| part == hash));
        }
        self.evict_lru_cpu_tips_if_needed(incoming);
        let tick = self.next_lru_tick();
        self.cpu_tip_bytes = self.cpu_tip_bytes.saturating_add(incoming);
        self.cpu_tips.insert(hash, (asset, tick));
    }

    fn evict_lru_cpu_papers_if_needed(&mut self, incoming_bytes: usize) {
        while self.cpu_papers.len() >= MAX_CPU_PAPERS
            || (self.cpu_paper_bytes.saturating_add(incoming_bytes) > MAX_CPU_PAPER_BYTES
                && !self.cpu_papers.is_empty())
        {
            let Some(oldest_key) = self
                .cpu_papers
                .iter()
                .min_by_key(|(_, (_, tick))| *tick)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some((evicted, _)) = self.cpu_papers.remove(&oldest_key) {
                self.cpu_paper_bytes = self.cpu_paper_bytes.saturating_sub(evicted.byte_len());
                // Also notify JS if no longer resident in GPU papers either (or when later evicted).
                if !self.gpu_papers.contains_key(&oldest_key) {
                    self.evicted_custom_hashes.push(oldest_key);
                }
            }
        }
    }

    fn insert_cpu_paper(&mut self, hash: String, asset: CpuPaperAsset) {
        let incoming = asset.byte_len();
        if let Some((old, _)) = self.cpu_papers.remove(&hash) {
            self.cpu_paper_bytes = self.cpu_paper_bytes.saturating_sub(old.byte_len());
        }
        self.evict_lru_cpu_papers_if_needed(incoming);
        let tick = self.next_lru_tick();
        self.cpu_paper_bytes = self.cpu_paper_bytes.saturating_add(incoming);
        self.cpu_papers.insert(hash, (asset, tick));
    }

    fn evict_lru_tip_arrays_if_needed(&mut self) {
        while self.gpu_tip_arrays.len() >= MAX_GPU_TIP_ARRAYS {
            let oldest_key = self
                .gpu_tip_arrays
                .iter()
                .filter(|(k, _)| !self.is_joined_tip_array_protected(k))
                .min_by_key(|(_, (_, tick))| *tick)
                .map(|(k, _)| k.clone())
                .or_else(|| {
                    self.gpu_tip_arrays
                        .iter()
                        .min_by_key(|(_, (_, tick))| *tick)
                        .map(|(k, _)| k.clone())
                });
            if let Some(k) = oldest_key {
                self.gpu_tip_arrays.remove(&k);
            } else {
                break;
            }
        }
    }

    fn evict_lru_papers_if_needed(&mut self) {
        while self.gpu_papers.len() >= MAX_GPU_PAPERS {
            if let Some(oldest_key) = self
                .gpu_papers
                .iter()
                .min_by_key(|(_, (_, tick))| *tick)
                .map(|(k, _)| k.clone())
            {
                self.gpu_papers.remove(&oldest_key);
                if canonical_paper_id(&oldest_key).is_none()
                    && !self.cpu_papers.contains_key(&oldest_key)
                {
                    self.evicted_custom_hashes.push(oldest_key);
                }
            } else {
                break;
            }
        }
    }

    /// Drains deduplicated custom tip/paper hashes that were evicted by LRU so callers can
    /// inform the JS bridge to clear them from `uploadedBrushTextureHashes`.
    pub fn drain_evicted_hashes(&mut self) -> Vec<String> {
        if self.evicted_custom_hashes.is_empty() {
            return Vec::new();
        }
        let mut out = std::mem::take(&mut self.evicted_custom_hashes);
        out.sort();
        out.dedup();
        // Never report hashes that were subsequently re-uploaded and are currently resident.
        out.retain(|h| !self.cpu_tips.contains_key(h) && !self.cpu_papers.contains_key(h) && !self.gpu_papers.contains_key(h));
        out
    }

    /// Releases cold GPU tip arrays and paper textures on idle (keeping active/pinned/last-resolved
    /// tip arrays and the most recently used paper textures; custom tips & papers remain in the
    /// bounded CPU LRU for instant re-upload on next stroke).
    pub fn trim_gpu_on_idle(&mut self) {
        let protected: Vec<String> = self
            .gpu_tip_arrays
            .keys()
            .filter(|k| self.is_joined_tip_array_protected(k))
            .cloned()
            .collect();
        self.gpu_tip_arrays
            .retain(|k, _| protected.iter().any(|p| p == k));

        while self.gpu_papers.len() > IDLE_KEEP_GPU_PAPERS {
            let Some(oldest_key) = self
                .gpu_papers
                .iter()
                .min_by_key(|(_, (_, tick))| *tick)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.gpu_papers.remove(&oldest_key);
            if canonical_paper_id(&oldest_key).is_none()
                && !self.cpu_papers.contains_key(&oldest_key)
            {
                self.evicted_custom_hashes.push(oldest_key);
            }
        }
    }

    pub fn fallback_tip(&self) -> &GpuTipArray {
        &self.fallback_tip
    }

    pub fn default_paper(&self) -> &GpuPaperTexture {
        self.default_paper
            .get()
            .unwrap_or(&self.fallback_paper_1x1)
    }

    /// True if `hash` is already resident in the requested cache (avoids redundant uploads).
    pub fn contains(&self, hash: &str, kind: BrushTextureKind) -> bool {
        match kind {
            BrushTextureKind::Tip => self.cpu_tips.contains_key(hash),
            BrushTextureKind::Paper => {
                if self.gpu_papers.contains_key(hash) {
                    return true;
                }
                match canonical_paper_id(hash) {
                    Some("default") => self.default_paper.get().is_some(),
                    Some(canon) => self.gpu_papers.contains_key(canon),
                    None => false,
                }
            }
        }
    }

    /// Uploads a raw RGBA8 texture asset by content hash.
    /// - Single-channel white-RGB alpha tips are compactly stored as `R8` (4× less RAM & VRAM).
    /// - Color / dual-tone / non-white tips retain full 4-channel `RGBA8`.
    /// - Paper textures are converted to exact Rec.601 luminance `R8` and uploaded as `R8Unorm`.
    #[allow(clippy::too_many_arguments)]
    pub fn upload_rgba8(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        hash: String,
        kind: BrushTextureKind,
        width: u32,
        height: u32,
        rgba8: Vec<u8>,
    ) -> Result<(), String> {
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "Texture size overflow".to_string())?;
        if width == 0 || height == 0 || rgba8.len() != expected {
            return Err(format!(
                "Invalid RGBA8 texture dimensions {}x{} for {} bytes",
                width,
                height,
                rgba8.len()
            ));
        }

        match kind {
            BrushTextureKind::Tip => {
                // Evict only the least-recently-used assembled tip array if at capacity (never .clear()!)
                self.evict_lru_tip_arrays_if_needed();
                let pixels = classify_tip_rgba8(rgba8);
                self.insert_cpu_tip(
                    hash,
                    CpuImageAsset {
                        width,
                        height,
                        pixels,
                    },
                );
            }
            BrushTextureKind::Paper => {
                let r8 = Arc::new(rgba8_to_paper_luma_r8(&rgba8));
                self.insert_cpu_paper(
                    hash.clone(),
                    CpuPaperAsset {
                        width,
                        height,
                        r8: Arc::clone(&r8),
                    },
                );
                if !self.gpu_papers.contains_key(&hash) {
                    self.evict_lru_papers_if_needed();
                }
                let tick = self.next_lru_tick();
                let gpu = Self::upload_paper_2d_r8(device, queue, width, height, &r8);
                self.gpu_papers.insert(hash, (gpu, tick));
            }
        }
        Ok(())
    }

    /// Decodes a PNG byte slice natively in Rust and caches it by content hash.
    pub fn upload_png(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        hash: String,
        kind: BrushTextureKind,
        png_bytes: &[u8],
    ) -> Result<(u32, u32), String> {
        let (w, h, rgba8) = decode_png_rgba8(png_bytes)?;
        self.upload_rgba8(device, queue, hash, kind, w, h, rgba8)?;
        Ok((w, h))
    }

    /// Resolves a list of tip keys (1 single tip or N sub-tips) into a GPU `D2Array`.
    /// Returns `(is_textured, &GpuTipArray)`.
    pub fn resolve_tip_set(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        primary_tip: Option<&str>,
        sub_tips: &[String],
    ) -> (bool, &GpuTipArray) {
        let mut keys: Vec<&str> = Vec::new();
        if !sub_tips.is_empty() {
            for k in sub_tips {
                if !k.is_empty() {
                    keys.push(k.as_str());
                }
            }
        } else if let Some(pk) = primary_tip {
            if !pk.is_empty() {
                keys.push(pk);
            }
        }

        if keys.is_empty() {
            return (false, &self.fallback_tip);
        }

        let joined_key = keys.join("|");
        self.last_resolved_tip_keys.clear();
        self.last_resolved_tip_keys
            .extend(keys.iter().map(|s| (*s).to_string()));
        self.last_resolved_joined_tip_key = Some(joined_key.clone());

        if self.gpu_tip_arrays.contains_key(&joined_key) {
            let tick = self.next_lru_tick();
            for &k in &keys {
                if let Some((_, ctick)) = self.cpu_tips.get_mut(k) {
                    *ctick = tick;
                }
            }
            let entry = self.gpu_tip_arrays.get_mut(&joined_key).unwrap();
            entry.1 = tick;
            return (true, &entry.0);
        }

        // Gather every requested key (uploaded custom tip from bounded LRU `cpu_tips` or
        // zero-copy built-in R8 alpha mask from `BUILTIN_TIP_CACHE`).
        let mut images: Vec<CpuImageAsset> = Vec::with_capacity(keys.len());
        for &k in &keys {
            if self.cpu_tips.contains_key(k) {
                let tick = self.next_lru_tick();
                let entry = self.cpu_tips.get_mut(k).unwrap();
                entry.1 = tick;
                images.push(entry.0.clone());
            } else if let Some(cached) = cached_builtin_tip_r8(k) {
                images.push(CpuImageAsset {
                    width: cached.0,
                    height: cached.1,
                    pixels: CpuTipPixels::AlphaMaskR8(Arc::new(cached.2.clone())),
                });
            }
        }

        if images.is_empty() {
            return (false, &self.fallback_tip);
        }

        // Target array dimensions = max width & max height across sub-tips (clamped to 1024).
        let target_w = images.iter().map(|i| i.width).max().unwrap_or(256).clamp(1, 1024);
        let target_h = images.iter().map(|i| i.height).max().unwrap_or(256).clamp(1, 1024);
        let all_r8_white = images
            .iter()
            .all(|img| matches!(img.pixels, CpuTipPixels::AlphaMaskR8(_)));
        let all_r8_black = images
            .iter()
            .all(|img| matches!(img.pixels, CpuTipPixels::AlphaMaskR8Black(_)));

        self.evict_lru_tip_arrays_if_needed();
        let tick = self.next_lru_tick();
        let gpu = if all_r8_white || all_r8_black {
            let layers: Vec<Vec<u8>> = images
                .iter()
                .map(|img| {
                    let (CpuTipPixels::AlphaMaskR8(ref r8) | CpuTipPixels::AlphaMaskR8Black(ref r8)) =
                        img.pixels
                    else {
                        unreachable!();
                    };
                    if img.width == target_w && img.height == target_h {
                        r8.as_ref().clone()
                    } else {
                        resize_r8_bilinear(r8, img.width, img.height, target_w, target_h)
                    }
                })
                .collect();
            let mut arr = Self::upload_tip_array_r8(device, queue, target_w, target_h, &layers);
            arr.r8_ink_black = all_r8_black;
            arr
        } else {
            // Premultiply every sub-tip before bilinear resize & mipmap generation so semi-transparent
            // edges never develop dark or white filtering halos!
            let layers: Vec<Vec<u8>> = images
                .iter()
                .map(|img| {
                    let premul = match &img.pixels {
                        CpuTipPixels::AlphaMaskR8(r8) => expand_r8_alpha_to_premul_rgba8(r8),
                        CpuTipPixels::AlphaMaskR8Black(r8) => expand_r8_alpha_to_premul_black_rgba8(r8),
                        CpuTipPixels::Rgba8(rgba8) => premultiply_rgba8(rgba8),
                    };
                    if img.width == target_w && img.height == target_h {
                        premul
                    } else {
                        resize_rgba8_bilinear(&premul, img.width, img.height, target_w, target_h)
                    }
                })
                .collect();
            Self::upload_tip_array_rgba8(device, queue, target_w, target_h, &layers)
        };
        self.gpu_tip_arrays.insert(joined_key.clone(), (gpu, tick));
        (true, &self.gpu_tip_arrays.get(&joined_key).unwrap().0)
    }

    fn ensure_paper_key_loaded(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: &str,
    ) -> Option<ResolvedPaperTarget> {
        if key.is_empty() {
            return None;
        }
        // 1. Direct custom paper hit (exact uploaded key always takes precedence)
        if self.gpu_papers.contains_key(key) {
            let tick = self.next_lru_tick();
            let entry = self.gpu_papers.get_mut(key).unwrap();
            entry.1 = tick;
            return Some(ResolvedPaperTarget::GpuMapKey(key.to_string()));
        }

        // 2. Canonicalized built-in paper/surface heightfield (avoids uploading aliases or default 2x-3x!)
        if let Some(canon) = canonical_paper_id(key) {
            if canon == "default" {
                let _ = self.ensure_default_paper(device, queue);
                return Some(ResolvedPaperTarget::Default);
            }
            if self.gpu_papers.contains_key(canon) {
                let tick = self.next_lru_tick();
                let entry = self.gpu_papers.get_mut(canon).unwrap();
                entry.1 = tick;
                return Some(ResolvedPaperTarget::GpuMapKey(canon.to_string()));
            }
            if let Some(mips) = cached_builtin_paper_mip_pyramid_r8(canon) {
                self.evict_lru_papers_if_needed();
                let tick = self.next_lru_tick();
                let gpu = Self::upload_paper_2d_r8_mips(device, queue, &mips);
                self.gpu_papers.insert(canon.to_string(), (gpu, tick));
                return Some(ResolvedPaperTarget::GpuMapKey(canon.to_string()));
            }
        }

        // 3. Re-upload evicted custom paper from bounded CPU cache if still retained
        if self.cpu_papers.contains_key(key) {
            let tick = self.next_lru_tick();
            let (w, h, r8) = {
                let entry = self.cpu_papers.get_mut(key).unwrap();
                entry.1 = tick;
                (entry.0.width, entry.0.height, Arc::clone(&entry.0.r8))
            };
            self.evict_lru_papers_if_needed();
            let gpu = Self::upload_paper_2d_r8(device, queue, w, h, &r8);
            self.gpu_papers.insert(key.to_string(), (gpu, tick));
            return Some(ResolvedPaperTarget::GpuMapKey(key.to_string()));
        }

        None
    }

    fn lookup_paper_ref<'a>(
        &'a self,
        key: &str,
        default_paper: &'a GpuPaperTexture,
    ) -> Option<&'a GpuPaperTexture> {
        if key.is_empty() {
            return None;
        }
        if let Some((p, _)) = self.gpu_papers.get(key) {
            return Some(p);
        }
        let canon = canonicalize_paper_key(key);
        if canon == "default" {
            return Some(default_paper);
        }
        self.gpu_papers.get(canon).map(|(p, _)| p)
    }

    /// Resolves a paper / surface heightfield texture (`paper_texture_key` > `surface_texture_id` > default),
    /// canonicalizing all built-in aliases so `"default"` / `"cold-press-default"` are never uploaded multiple times.
    pub fn resolve_paper_texture(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        paper_key: Option<&str>,
        surface_id: Option<&str>,
    ) -> &GpuPaperTexture {
        let target = paper_key
            .filter(|s| !s.is_empty())
            .and_then(|k| self.ensure_paper_key_loaded(device, queue, k))
            .or_else(|| {
                surface_id
                    .filter(|s| !s.is_empty())
                    .and_then(|sid| self.ensure_paper_key_loaded(device, queue, sid))
            })
            .unwrap_or(ResolvedPaperTarget::Default);

        match target {
            ResolvedPaperTarget::Default => self.ensure_default_paper(device, queue),
            ResolvedPaperTarget::GpuMapKey(k) => &self.gpu_papers.get(&k).unwrap().0,
        }
    }

    /// Resolves both tip array and paper texture in one call, returning immutable references
    /// to both without conflicting borrows.
    #[allow(clippy::too_many_arguments)]
    pub fn resolve_tip_and_paper(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        primary_tip: Option<&str>,
        sub_tips: &[String],
        paper_key: Option<&str>,
        surface_id: Option<&str>,
    ) -> (bool, &GpuTipArray, &GpuPaperTexture) {
        // Populate caches first
        let (is_tex, _) = self.resolve_tip_set(device, queue, primary_tip, sub_tips);
        let _ = self.resolve_paper_texture(device, queue, paper_key, surface_id);

        // Now look up immutable references from populated maps
        let mut keys: Vec<&str> = Vec::new();
        if !sub_tips.is_empty() {
            for k in sub_tips {
                if !k.is_empty() {
                    keys.push(k.as_str());
                }
            }
        } else if let Some(pk) = primary_tip {
            if !pk.is_empty() {
                keys.push(pk);
            }
        }
        let tip_ref = if is_tex && !keys.is_empty() {
            let joined = keys.join("|");
            self.gpu_tip_arrays
                .get(&joined)
                .map(|(t, _)| t)
                .unwrap_or(&self.fallback_tip)
        } else {
            &self.fallback_tip
        };

        let default_paper = self.ensure_default_paper(device, queue);
        let paper_ref = paper_key
            .filter(|s| !s.is_empty())
            .and_then(|k| self.lookup_paper_ref(k, default_paper))
            .or_else(|| {
                surface_id
                    .filter(|s| !s.is_empty())
                    .and_then(|k| self.lookup_paper_ref(k, default_paper))
            })
            .unwrap_or(default_paper);

        (is_tex, tip_ref, paper_ref)
    }

    /// Same as [`Self::resolve_tip_and_paper`] while also returning the fallback tip and
    /// default paper texture views in the same borrow (avoids conflicting borrows on `self`).
    pub fn resolve_tip_and_paper_with_fallbacks(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        primary_tip: Option<&str>,
        sub_tips: &[String],
        paper_key: Option<&str>,
        surface_id: Option<&str>,
    ) -> (
        bool,
        &GpuTipArray,
        &GpuPaperTexture,
        &wgpu::TextureView,
        &wgpu::TextureView,
    ) {
        let (is_tex, _) = self.resolve_tip_set(device, queue, primary_tip, sub_tips);
        let _ = self.resolve_paper_texture(device, queue, paper_key, surface_id);

        let mut keys: Vec<&str> = Vec::new();
        if !sub_tips.is_empty() {
            for k in sub_tips {
                if !k.is_empty() {
                    keys.push(k.as_str());
                }
            }
        } else if let Some(pk) = primary_tip {
            if !pk.is_empty() {
                keys.push(pk);
            }
        }
        let tip_ref = if is_tex && !keys.is_empty() {
            let joined = keys.join("|");
            self.gpu_tip_arrays
                .get(&joined)
                .map(|(t, _)| t)
                .unwrap_or(&self.fallback_tip)
        } else {
            &self.fallback_tip
        };
        let default_paper = self.ensure_default_paper(device, queue);
        let paper_ref = paper_key
            .filter(|s| !s.is_empty())
            .and_then(|k| self.lookup_paper_ref(k, default_paper))
            .or_else(|| {
                surface_id
                    .filter(|s| !s.is_empty())
                    .and_then(|k| self.lookup_paper_ref(k, default_paper))
            })
            .unwrap_or(default_paper);

        (
            is_tex,
            tip_ref,
            paper_ref,
            &self.fallback_tip.view,
            &default_paper.view,
        )
    }

    /// Resolves tip array, primary surface heightfield, optional dual surface heightfield,
    /// plus fallback tip and default paper views without conflicting borrows.
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    pub fn resolve_natural_paint_assets(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        primary_tip: Option<&str>,
        sub_tips: &[String],
        paper_key: Option<&str>,
        surface_id: Option<&str>,
        dual_surface_id: Option<&str>,
    ) -> (
        bool,
        &GpuTipArray,
        &GpuPaperTexture,
        Option<&GpuPaperTexture>,
        &wgpu::TextureView,
        &wgpu::TextureView,
    ) {
        let (is_tex, _) = self.resolve_tip_set(device, queue, primary_tip, sub_tips);
        let eff_surf = surface_id
            .filter(|s| !s.is_empty())
            .or(Some("default"));
        let _ = self.resolve_paper_texture(device, queue, paper_key, eff_surf);
        if let Some(ds) = dual_surface_id.filter(|s| !s.is_empty()) {
            let _ = self.resolve_paper_texture(device, queue, None, Some(ds));
        }

        let mut keys: Vec<&str> = Vec::new();
        if !sub_tips.is_empty() {
            for k in sub_tips {
                if !k.is_empty() {
                    keys.push(k.as_str());
                }
            }
        } else if let Some(pk) = primary_tip {
            if !pk.is_empty() {
                keys.push(pk);
            }
        }
        let tip_ref = if is_tex && !keys.is_empty() {
            let joined = keys.join("|");
            self.gpu_tip_arrays
                .get(&joined)
                .map(|(t, _)| t)
                .unwrap_or(&self.fallback_tip)
        } else {
            &self.fallback_tip
        };
        let default_paper = self.ensure_default_paper(device, queue);
        let paper_ref = paper_key
            .filter(|s| !s.is_empty())
            .and_then(|k| self.lookup_paper_ref(k, default_paper))
            .or_else(|| eff_surf.and_then(|k| self.lookup_paper_ref(k, default_paper)))
            .unwrap_or(default_paper);
        let dual_ref = dual_surface_id
            .filter(|s| !s.is_empty())
            .and_then(|k| self.lookup_paper_ref(k, default_paper));

        (
            is_tex,
            tip_ref,
            paper_ref,
            dual_ref,
            &self.fallback_tip.view,
            &default_paper.view,
        )
    }

    #[inline]
    pub fn fallback_tip_view(&self) -> &wgpu::TextureView {
        &self.fallback_tip.view
    }

    #[inline]
    pub fn default_paper_view(&self) -> &wgpu::TextureView {
        &self.default_paper().view
    }

    /// Estimated VRAM bytes currently occupied by GPU-resident brush tip arrays & paper grain textures.
    pub fn allocated_vram_bytes(&self) -> u64 {
        let mip_bytes = |w: u32, h: u32, layers: u32, mips: u32, bpp: u64| -> u64 {
            let mut total = 0u64;
            let mut mw = w.max(1) as u64;
            let mut mh = h.max(1) as u64;
            for _ in 0..mips.max(1) {
                total = total.saturating_add(mw.saturating_mul(mh).saturating_mul(bpp));
                mw = (mw / 2).max(1);
                mh = (mh / 2).max(1);
            }
            total.saturating_mul(layers.max(1) as u64)
        };
        let mut bytes = 0u64;
        for (arr, _) in self.gpu_tip_arrays.values() {
            let bpp = if arr.is_r8_alpha { 1 } else { 4 };
            bytes = bytes.saturating_add(mip_bytes(
                arr.width,
                arr.height,
                arr.layer_count,
                arr.mip_level_count,
                bpp,
            ));
        }
        for (paper, _) in self.gpu_papers.values() {
            bytes = bytes.saturating_add(mip_bytes(
                paper.width,
                paper.height,
                1,
                paper.mip_level_count,
                1,
            ));
        }
        if let Some(def) = self.default_paper.get() {
            bytes = bytes.saturating_add(mip_bytes(
                def.width,
                def.height,
                1,
                def.mip_level_count,
                1,
            ));
        }
        bytes
    }

    fn upload_tip_array_r8(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        width: u32,
        height: u32,
        alpha_layers: &[Vec<u8>],
    ) -> GpuTipArray {
        let layer_count = alpha_layers.len().max(1) as u32;
        let mip_level_count = compute_mip_levels(width, height);
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-brush-tip-array-r8"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: layer_count,
            },
            mip_level_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        for (i, base_pixels) in alpha_layers.iter().enumerate() {
            let mut cur_w = width;
            let mut cur_h = height;
            let mut cur_pixels = base_pixels.clone();
            for mip in 0..mip_level_count {
                queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &texture,
                        mip_level: mip,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: i as u32,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    &cur_pixels,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(cur_w),
                        rows_per_image: Some(cur_h),
                    },
                    wgpu::Extent3d {
                        width: cur_w,
                        height: cur_h,
                        depth_or_array_layers: 1,
                    },
                );
                if mip + 1 < mip_level_count {
                    let (nw, nh, next_pixels) = halve_mip(&cur_pixels, cur_w, cur_h, 1);
                    cur_w = nw;
                    cur_h = nh;
                    cur_pixels = next_pixels;
                }
            }
        }

        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-brush-tip-array-r8-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(layer_count),
            ..Default::default()
        });

        GpuTipArray {
            id: NEXT_TIP_CACHE_TEX_ID.fetch_add(1, Ordering::Relaxed),
            texture,
            view,
            width,
            height,
            layer_count,
            mip_level_count,
            aspect_w_over_h: (width as f32 / height.max(1) as f32).clamp(0.05, 20.0),
            is_r8_alpha: true,
            r8_ink_black: false,
        }
    }

    fn upload_tip_array_rgba8(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        width: u32,
        height: u32,
        premul_layers: &[Vec<u8>],
    ) -> GpuTipArray {
        let layer_count = premul_layers.len().max(1) as u32;
        let mip_level_count = compute_mip_levels(width, height);
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-brush-tip-array"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: layer_count,
            },
            mip_level_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        for (i, base_pixels) in premul_layers.iter().enumerate() {
            let mut cur_w = width;
            let mut cur_h = height;
            let mut cur_pixels = base_pixels.clone();
            for mip in 0..mip_level_count {
                queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &texture,
                        mip_level: mip,
                        origin: wgpu::Origin3d {
                            x: 0,
                            y: 0,
                            z: i as u32,
                        },
                        aspect: wgpu::TextureAspect::All,
                    },
                    &cur_pixels,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(cur_w * 4),
                        rows_per_image: Some(cur_h),
                    },
                    wgpu::Extent3d {
                        width: cur_w,
                        height: cur_h,
                        depth_or_array_layers: 1,
                    },
                );
                if mip + 1 < mip_level_count {
                    let (nw, nh, next_pixels) = halve_mip(&cur_pixels, cur_w, cur_h, 4);
                    cur_w = nw;
                    cur_h = nh;
                    cur_pixels = next_pixels;
                }
            }
        }

        let view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("ink-brush-tip-array-view"),
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(layer_count),
            ..Default::default()
        });

        GpuTipArray {
            id: NEXT_TIP_CACHE_TEX_ID.fetch_add(1, Ordering::Relaxed),
            texture,
            view,
            width,
            height,
            layer_count,
            mip_level_count,
            aspect_w_over_h: (width as f32 / height.max(1) as f32).clamp(0.05, 20.0),
            is_r8_alpha: false,
            r8_ink_black: false,
        }
    }

    fn upload_paper_2d_r8_mips(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mips: &[(u32, u32, Vec<u8>)],
    ) -> GpuPaperTexture {
        let (width, height, _) = mips[0];
        let mip_level_count = mips.len() as u32;
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-paper-grain-tex-r8"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        for (mip_idx, (cur_w, cur_h, cur_pixels)) in mips.iter().enumerate() {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: mip_idx as u32,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                cur_pixels,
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
        GpuPaperTexture {
            id: NEXT_TIP_CACHE_TEX_ID.fetch_add(1, Ordering::Relaxed),
            texture,
            view,
            width,
            height,
            mip_level_count,
        }
    }

    fn upload_paper_2d_r8(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        width: u32,
        height: u32,
        r8: &[u8],
    ) -> GpuPaperTexture {
        let mip_level_count = compute_mip_levels(width, height);
        let texture = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-paper-grain-tex-r8"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        let mut cur_w = width;
        let mut cur_h = height;
        let mut cur_pixels = r8.to_vec();
        for mip in 0..mip_level_count {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: mip,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &cur_pixels,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(cur_w),
                    rows_per_image: Some(cur_h),
                },
                wgpu::Extent3d {
                    width: cur_w,
                    height: cur_h,
                    depth_or_array_layers: 1,
                },
            );
            if mip + 1 < mip_level_count {
                let (nw, nh, next_pixels) = halve_mip(&cur_pixels, cur_w, cur_h, 1);
                cur_w = nw;
                cur_h = nh;
                cur_pixels = next_pixels;
            }
        }

        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        GpuPaperTexture {
            id: NEXT_TIP_CACHE_TEX_ID.fetch_add(1, Ordering::Relaxed),
            texture,
            view,
            width,
            height,
            mip_level_count,
        }
    }
}

fn classify_tip_rgba8(rgba8: Vec<u8>) -> CpuTipPixels {
    let mut is_pure_white_alpha = true;
    let mut is_pure_black_alpha = true;
    for px in rgba8.chunks_exact(4) {
        if px[3] == 0 {
            continue;
        }
        if px[0] != 255 || px[1] != 255 || px[2] != 255 {
            is_pure_white_alpha = false;
        }
        if px[0] != 0 || px[1] != 0 || px[2] != 0 {
            is_pure_black_alpha = false;
        }
        if !is_pure_white_alpha && !is_pure_black_alpha {
            break;
        }
    }
    if !is_pure_white_alpha && !is_pure_black_alpha {
        return CpuTipPixels::Rgba8(Arc::new(rgba8));
    }
    let r8: Vec<u8> = rgba8.chunks_exact(4).map(|px| px[3]).collect();
    if is_pure_white_alpha {
        CpuTipPixels::AlphaMaskR8(Arc::new(r8))
    } else {
        CpuTipPixels::AlphaMaskR8Black(Arc::new(r8))
    }
}

/// Paper brightness over white: Clip Studio stores many papers as black ink on transparency, and
/// reading only their color would turn the whole paper into one flat value.
fn rgba8_to_paper_luma_r8(rgba8: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rgba8.len() / 4);
    for px in rgba8.chunks_exact(4) {
        let luma = if px[0] == px[1] && px[1] == px[2] {
            px[0]
        } else {
            (px[0] as f32 * 0.299 + px[1] as f32 * 0.587 + px[2] as f32 * 0.114 + 0.5)
                .clamp(0.0, 255.0) as u8
        };
        let alpha = px[3] as u32;
        out.push(((luma as u32 * alpha + 255 * (255 - alpha) + 127) / 255) as u8);
    }
    out
}

fn expand_r8_alpha_to_premul_black_rgba8(r8: &[u8]) -> Vec<u8> {
    let mut dst = vec![0u8; r8.len() * 4];
    for (d, &a) in dst.chunks_exact_mut(4).zip(r8.iter()) {
        d[3] = a;
    }
    dst
}

fn expand_r8_alpha_to_premul_rgba8(r8: &[u8]) -> Vec<u8> {
    let mut dst = vec![0u8; r8.len() * 4];
    for (d, &a) in dst.chunks_exact_mut(4).zip(r8.iter()) {
        d[0] = a;
        d[1] = a;
        d[2] = a;
        d[3] = a;
    }
    dst
}

fn resize_r8_bilinear(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32) -> Vec<u8> {
    let mut dst = vec![0u8; (dw as usize) * (dh as usize)];
    for y in 0..dh {
        let fy = ((y as f32 + 0.5) * sh as f32 / dh as f32) - 0.5;
        let y0 = (fy.floor() as i32).clamp(0, sh as i32 - 1) as u32;
        let y1 = (y0 + 1).min(sh - 1);
        let ty = (fy - fy.floor()).clamp(0.0, 1.0);
        let r0 = (y0 * sw) as usize;
        let r1 = (y1 * sw) as usize;
        let dr = (y * dw) as usize;
        for x in 0..dw {
            let fx = ((x as f32 + 0.5) * sw as f32 / dw as f32) - 0.5;
            let x0 = (fx.floor() as i32).clamp(0, sw as i32 - 1) as u32;
            let x1 = (x0 + 1).min(sw - 1);
            let tx = (fx - fx.floor()).clamp(0.0, 1.0);
            let top = src[r0 + x0 as usize] as f32 * (1.0 - tx)
                + src[r0 + x1 as usize] as f32 * tx;
            let bot = src[r1 + x0 as usize] as f32 * (1.0 - tx)
                + src[r1 + x1 as usize] as f32 * tx;
            dst[dr + x as usize] = (top * (1.0 - ty) + bot * ty + 0.5).clamp(0.0, 255.0) as u8;
        }
    }
    dst
}

#[inline]
fn compute_mip_levels(width: u32, height: u32) -> u32 {
    let max_dim = width.max(height).max(1);
    32 - max_dim.leading_zeros()
}

/// Largest tip side kept in the CPU tip cache. GPU tip arrays are clamped to 1024 anyway, so a
/// bigger tip only costs RAM and a resize on the render thread every time its array is rebuilt.
pub const MAX_TIP_UPLOAD_DIM: u32 = 1024;

/// Shrinks a straight-alpha RGBA8 brush tip so its longest side is at most
/// [`MAX_TIP_UPLOAD_DIM`]. Meant for the upload worker thread, before the tip reaches the engine.
/// Box-halves in premultiplied space (no dark fringes, no aliasing on 4096 px tips), then a final
/// bilinear step to the exact size. A white- or black-ink tip stays exactly white or black, so it
/// still qualifies for the compact R8 path.
pub fn downscale_tip_rgba8_for_upload(width: u32, height: u32, rgba8: Vec<u8>) -> (u32, u32, Vec<u8>) {
    let max_side = width.max(height);
    let expected = (width as usize) * (height as usize) * 4;
    if max_side <= MAX_TIP_UPLOAD_DIM || width == 0 || height == 0 || rgba8.len() != expected {
        return (width, height, rgba8);
    }
    let scale = MAX_TIP_UPLOAD_DIM as f64 / max_side as f64;
    let dw = ((width as f64 * scale).round() as u32).clamp(1, MAX_TIP_UPLOAD_DIM);
    let dh = ((height as f64 * scale).round() as u32).clamp(1, MAX_TIP_UPLOAD_DIM);

    let mut cur = premultiply_rgba8(&rgba8);
    drop(rgba8);
    let (mut cw, mut ch) = (width, height);
    while cw / 2 >= dw && ch / 2 >= dh {
        let nw = cw / 2;
        let nh = ch / 2;
        let mut next = vec![0u8; (nw as usize) * (nh as usize) * 4];
        for y in 0..nh as usize {
            for x in 0..nw as usize {
                for c in 0..4 {
                    let at = |sx: usize, sy: usize| cur[(sy * cw as usize + sx) * 4 + c] as u32;
                    let sum = at(2 * x, 2 * y)
                        + at(2 * x + 1, 2 * y)
                        + at(2 * x, 2 * y + 1)
                        + at(2 * x + 1, 2 * y + 1);
                    next[(y * nw as usize + x) * 4 + c] = ((sum + 2) / 4) as u8;
                }
            }
        }
        cur = next;
        cw = nw;
        ch = nh;
    }
    if cw != dw || ch != dh {
        cur = resize_rgba8_bilinear(&cur, cw, ch, dw, dh);
    }
    for px in cur.chunks_exact_mut(4) {
        let a = px[3] as u32;
        if a == 0 {
            px[0] = 0;
            px[1] = 0;
            px[2] = 0;
        } else if a < 255 {
            for c in 0..3 {
                px[c] = ((px[c] as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    (dw, dh, cur)
}

fn premultiply_rgba8(src: &[u8]) -> Vec<u8> {
    let mut dst = vec![0u8; src.len()];
    let (dst_chunks, _) = dst.as_chunks_mut::<4>();
    let (src_chunks, _) = src.as_chunks::<4>();
    for (d, s) in dst_chunks.iter_mut().zip(src_chunks.iter()) {
        let a = s[3] as u32;
        if a == 255 {
            *d = *s;
        } else if a == 0 {
            *d = [0, 0, 0, 0];
        } else {
            d[0] = ((s[0] as u32 * a + 127) / 255) as u8;
            d[1] = ((s[1] as u32 * a + 127) / 255) as u8;
            d[2] = ((s[2] as u32 * a + 127) / 255) as u8;
            d[3] = s[3];
        }
    }
    dst
}

fn resize_rgba8_bilinear(
    src: &[u8],
    sw: u32,
    sh: u32,
    dw: u32,
    dh: u32,
) -> Vec<u8> {
    let mut dst = vec![0u8; (dw as usize) * (dh as usize) * 4];
    for y in 0..dh {
        let fy = ((y as f32 + 0.5) * sh as f32 / dh as f32) - 0.5;
        let y0 = (fy.floor() as i32).clamp(0, sh as i32 - 1) as u32;
        let y1 = (y0 + 1).min(sh - 1);
        let ty = (fy - fy.floor()).clamp(0.0, 1.0);
        for x in 0..dw {
            let fx = ((x as f32 + 0.5) * sw as f32 / dw as f32) - 0.5;
            let x0 = (fx.floor() as i32).clamp(0, sw as i32 - 1) as u32;
            let x1 = (x0 + 1).min(sw - 1);
            let tx = (fx - fx.floor()).clamp(0.0, 1.0);

            let i00 = ((y0 * sw + x0) * 4) as usize;
            let i10 = ((y0 * sw + x1) * 4) as usize;
            let i01 = ((y1 * sw + x0) * 4) as usize;
            let i11 = ((y1 * sw + x1) * 4) as usize;
            let di = ((y * dw + x) * 4) as usize;
            for c in 0..4 {
                let top = src[i00 + c] as f32 * (1.0 - tx) + src[i10 + c] as f32 * tx;
                let bot = src[i01 + c] as f32 * (1.0 - tx) + src[i11 + c] as f32 * tx;
                dst[di + c] = (top * (1.0 - ty) + bot * ty + 0.5).clamp(0.0, 255.0) as u8;
            }
        }
    }
    dst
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
    fn test_phase1_r8_papers_canonical_keys_and_tip_formats() {
        let _guard = crate::lock_dx12_test();
        let Some((device, queue)) = headless_device_queue() else {
            return;
        };

        // 1. Built-in paper mip pyramid must be single-channel R8 (1 byte/texel).
        let mips = cached_builtin_paper_mip_pyramid_r8("cold-press-default")
            .expect("default paper pyramid");
        assert_eq!(mips[0].0, 1024);
        assert_eq!(mips[0].1, 1024);
        assert_eq!(
            mips[0].2.len(),
            1024 * 1024,
            "BUILTIN_PAPER_MIPS_CACHE must store 1 byte/texel R8, not RGBA8"
        );

        let mut cache = TipTextureCache::new(&device, &queue);

        // 2. Canonicalization: None, "default", "cold-press-default" MUST share one default paper
        //    texture in VRAM (0 duplicate uploads into gpu_papers!).
        let id_none = cache.resolve_paper_texture(&device, &queue, None, None).id;
        let id_default = cache
            .resolve_paper_texture(&device, &queue, Some("default"), None)
            .id;
        let id_cold = cache
            .resolve_paper_texture(&device, &queue, None, Some("cold-press-default"))
            .id;
        assert_eq!(id_none, id_default);
        assert_eq!(id_none, id_cold);
        assert_eq!(
            cache.gpu_paper_count(),
            0,
            "default paper aliases must reuse default_paper slot instead of duplicating into gpu_papers"
        );
        assert_eq!(
            cache.default_paper().texture.format(),
            wgpu::TextureFormat::R8Unorm
        );

        // Built-in aliases ("linen-canvas" vs "canvas-weave") must share one GPU paper texture.
        let id_linen = cache
            .resolve_paper_texture(&device, &queue, None, Some("linen-canvas"))
            .id;
        let id_weave = cache
            .resolve_paper_texture(&device, &queue, Some("canvas-weave"), None)
            .id;
        assert_eq!(id_linen, id_weave);
        assert_eq!(cache.gpu_paper_count(), 1);
        assert_eq!(
            cache
                .resolve_paper_texture(&device, &queue, None, Some("linen-canvas"))
                .texture
                .format(),
            wgpu::TextureFormat::R8Unorm
        );

        // Natural paint default fallback ("cold-press-default") must also reuse default_paper!
        let (_, _, np_surf, _, _, _) = cache.resolve_natural_paint_assets(
            &device,
            &queue,
            Some("tip:real-g-pen"),
            &[],
            None,
            None,
            None,
        );
        assert_eq!(np_surf.id, id_none);
        assert_eq!(cache.gpu_paper_count(), 1);

        // 3. Built-in procedural tips & white-RGB custom tips upload as R8Unorm (is_r8_alpha = true).
        let (has_builtin, builtin_arr) =
            cache.resolve_tip_set(&device, &queue, Some("tip:real-g-pen"), &[]);
        assert!(has_builtin);
        assert!(builtin_arr.is_r8_alpha);
        assert_eq!(builtin_arr.texture.format(), wgpu::TextureFormat::R8Unorm);

        // Custom white-RGB alpha tip -> R8Unorm
        let white_tip = vec![255u8; 32 * 32 * 4];
        cache
            .upload_rgba8(
                &device,
                &queue,
                "white-mask-tip".into(),
                BrushTextureKind::Tip,
                32,
                32,
                white_tip,
            )
            .unwrap();
        let (has_white, white_arr) =
            cache.resolve_tip_set(&device, &queue, Some("white-mask-tip"), &[]);
        assert!(has_white);
        assert!(white_arr.is_r8_alpha);
        assert_eq!(white_arr.texture.format(), wgpu::TextureFormat::R8Unorm);

        // Custom colored / dual-tone tip -> MUST preserve full Rgba8Unorm (is_r8_alpha = false)!
        let mut color_tip = vec![0u8; 32 * 32 * 4];
        for px in color_tip.chunks_exact_mut(4) {
            px[0] = 220;
            px[1] = 40;
            px[2] = 90;
            px[3] = 255;
        }
        cache
            .upload_rgba8(
                &device,
                &queue,
                "color-flower-tip".into(),
                BrushTextureKind::Tip,
                32,
                32,
                color_tip,
            )
            .unwrap();
        let (has_color, color_arr) =
            cache.resolve_tip_set(&device, &queue, Some("color-flower-tip"), &[]);
        assert!(has_color);
        assert!(!color_arr.is_r8_alpha);
        assert_eq!(color_arr.texture.format(), wgpu::TextureFormat::Rgba8Unorm);
    }

    #[test]
    fn black_ink_alpha_tips_classify_as_r8_and_keep_their_ink() {
        // Clip Studio alpha-only / 1-bit tips decode as black ink with varying alpha
        let mut black = vec![0u8; 8 * 8 * 4];
        for (i, px) in black.chunks_exact_mut(4).enumerate() {
            px[3] = (i * 4) as u8;
        }
        match classify_tip_rgba8(black) {
            CpuTipPixels::AlphaMaskR8Black(r8) => {
                assert_eq!(r8.len(), 64);
                assert_eq!(r8[10], 40);
            }
            other => panic!("black alpha tip must be R8 black, got {other:?}"),
        }
        assert!(matches!(
            classify_tip_rgba8(vec![255u8; 4 * 4 * 4]),
            CpuTipPixels::AlphaMaskR8(_)
        ));
        // Mixed black and white ink is a real dual-tone tip: keep RGBA8
        let mut mixed = vec![255u8; 2 * 1 * 4];
        mixed[0] = 0;
        mixed[1] = 0;
        mixed[2] = 0;
        assert!(matches!(classify_tip_rgba8(mixed), CpuTipPixels::Rgba8(_)));
        // Fully transparent pixels carry no ink and do not block the R8 path
        let mut sparse = vec![0u8; 2 * 1 * 4];
        sparse[0..4].copy_from_slice(&[0, 0, 0, 255]);
        sparse[4..8].copy_from_slice(&[255, 0, 0, 0]);
        assert!(matches!(classify_tip_rgba8(sparse), CpuTipPixels::AlphaMaskR8Black(_)));
        assert_eq!(expand_r8_alpha_to_premul_black_rgba8(&[0, 128, 255]), vec![
            0, 0, 0, 0, 0, 0, 0, 128, 0, 0, 0, 255
        ]);
    }

    #[test]
    fn upload_downscale_caps_tips_at_1024_and_keeps_r8_eligibility() {
        // Small tips pass through untouched
        let small = vec![7u8; 64 * 32 * 4];
        let (w, h, out) = downscale_tip_rgba8_for_upload(64, 32, small.clone());
        assert_eq!((w, h), (64, 32));
        assert_eq!(out, small);

        // 2048x1024 black-ink tip -> 1024x512, still exactly black ink
        let mut big = vec![0u8; 2048 * 1024 * 4];
        for px in big.chunks_exact_mut(4) {
            px[3] = 200;
        }
        let (w, h, out) = downscale_tip_rgba8_for_upload(2048, 1024, big);
        assert_eq!((w, h), (1024, 512));
        assert_eq!(out.len(), 1024 * 512 * 4);
        assert!(out.chunks_exact(4).all(|p| p == [0, 0, 0, 200]));
        assert!(matches!(classify_tip_rgba8(out), CpuTipPixels::AlphaMaskR8Black(_)));

        // Non power-of-two white tip: exact target size, still pure white where visible
        let (w, h, out) = downscale_tip_rgba8_for_upload(3000, 1500, vec![255u8; 3000 * 1500 * 4]);
        assert_eq!((w, h), (1024, 512));
        assert!(matches!(classify_tip_rgba8(out), CpuTipPixels::AlphaMaskR8(_)));

        // Wrong buffer length is passed through rather than misread
        let (w, h, out) = downscale_tip_rgba8_for_upload(2048, 2048, vec![0u8; 16]);
        assert_eq!((w, h, out.len()), (2048, 2048, 16));
    }

    #[test]
    fn black_ink_tip_uploads_as_r8_with_black_tip_mode() {
        let _guard = crate::lock_dx12_test();
        let Some((device, queue)) = headless_device_queue() else {
            return;
        };
        let mut cache = TipTextureCache::new(&device, &queue);
        let mut black = vec![0u8; 32 * 32 * 4];
        for px in black.chunks_exact_mut(4) {
            px[3] = 255;
        }
        cache
            .upload_rgba8(&device, &queue, "csp-black-tip".into(), BrushTextureKind::Tip, 32, 32, black)
            .unwrap();
        let (has_tip, arr) = cache.resolve_tip_set(&device, &queue, Some("csp-black-tip"), &[]);
        assert!(has_tip);
        assert!(arr.is_r8_alpha);
        assert!(arr.r8_ink_black);
        assert_eq!(arr.tip_mode(), 3);
        assert_eq!(arr.texture.format(), wgpu::TextureFormat::R8Unorm);
    }

    #[test]
    fn test_phase1_cpu_tips_bounded_lru_protects_active_stroke_and_snapshot_recovery() {
        let _guard = crate::lock_dx12_test();
        let Some((device, queue)) = headless_device_queue() else {
            return;
        };

        let mut cache = TipTextureCache::new(&device, &queue);

        // Upload active stroke tip and pin it mid-stroke.
        cache
            .upload_rgba8(
                &device,
                &queue,
                "active-stroke-tip".into(),
                BrushTextureKind::Tip,
                16,
                16,
                vec![255u8; 16 * 16 * 4],
            )
            .unwrap();
        cache.set_active_stroke_tips(["active-stroke-tip"]);

        // Flood cache past MAX_CPU_TIPS (64): LRU must cap entry count AND never evict active tip!
        for i in 0..(MAX_CPU_TIPS + 24) {
            cache
                .upload_rgba8(
                    &device,
                    &queue,
                    format!("flood-tip-{i}"),
                    BrushTextureKind::Tip,
                    16,
                    16,
                    vec![255u8; 16 * 16 * 4],
                )
                .unwrap();
        }
        assert!(
            cache.cpu_tip_count() <= MAX_CPU_TIPS,
            "cpu_tips must stay bounded at <= {MAX_CPU_TIPS}, got {}",
            cache.cpu_tip_count()
        );
        assert!(
            cache.contains("active-stroke-tip", BrushTextureKind::Tip),
            "active stroke tip must NEVER be evicted mid-stroke!"
        );
        assert!(
            !cache.contains("flood-tip-0", BrushTextureKind::Tip),
            "oldest inactive tip should be evicted by LRU"
        );

        // Upload custom paper and verify zero-duplicate CPU cache snapshot -> restore roundtrip.
        cache
            .upload_rgba8(
                &device,
                &queue,
                "custom-paper-hash".into(),
                BrushTextureKind::Paper,
                16,
                16,
                vec![180u8; 16 * 16 * 4],
            )
            .unwrap();
        let snap = cache.take_cpu_cache();
        assert_eq!(cache.cpu_tip_count(), 0);
        assert!(!snap.is_empty());

        let mut rebuilt = TipTextureCache::new(&device, &queue);
        rebuilt.restore_cpu_cache(&device, &queue, snap);
        assert!(rebuilt.contains("active-stroke-tip", BrushTextureKind::Tip));
        assert!(rebuilt.contains("custom-paper-hash", BrushTextureKind::Paper));
    }

    #[test]
    fn paper_drawn_as_ink_on_transparency_keeps_its_pattern() {
        // Clip Studio papers: black everywhere, the pattern is only in the alpha.
        let px = [0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 128, 90, 90, 90, 255];
        let luma = rgba8_to_paper_luma_r8(&px);
        assert_eq!((luma[0], luma[1], luma[3]), (0, 255, 90));
        assert!((126..=128).contains(&luma[2]), "{}", luma[2]);
    }
}
