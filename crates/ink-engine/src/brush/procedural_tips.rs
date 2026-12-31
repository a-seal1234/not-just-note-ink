//! Native Rust procedural brush tip & seamless 512×512 surface heightfield generators.
//!
//! Ports the mathematical primitives (`sfc32`, periodic bilinear noise grids, Worley
//! cellular dome fields, smoothstep) and built-in brush tips & paper/canvas textures from
//! `src/utils/proceduralBrushTips.ts` and `src/utils/proProceduralBrushTips.ts`.

use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

#[inline]
fn clamp01(v: f32) -> f32 {
    v.clamp(0.0, 1.0)
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = clamp01((x - edge0) / (edge1 - edge0).max(1e-6));
    t * t * (3.0 - 2.0 * t)
}

/// Deterministic `sfc32` PRNG matching `createPrng` in `proceduralBrushTips.ts`.
#[derive(Debug, Clone)]
pub struct Sfc32 {
    a: u32,
    b: u32,
    c: u32,
    d: u32,
}

impl Sfc32 {
    pub fn new(seed: u32) -> Self {
        let mut rng = Self {
            a: seed,
            b: 0x9E37_79B9,
            c: 0x243F_6A88,
            d: 0xB7E1_5162,
        };
        for _ in 0..12 {
            rng.next_f32();
        }
        rng
    }

    /// Initializes `Sfc32` with the exact same seed mixing as `createPrng(seed)` in
    /// `src/utils/proceduralBrushTips.ts` for 1:1 TS↔Rust procedural tip parity.
    pub fn new_ts(seed: u32) -> Self {
        Self {
            a: seed ^ 0x9E37_79B9,
            b: seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223),
            c: seed ^ 0xB7E1_5162,
            d: seed ^ 0x8AED_2A6B,
        }
    }

    #[inline]
    pub fn next_u32(&mut self) -> u32 {
        let t = self.a.wrapping_add(self.b).wrapping_add(self.d);
        self.d = self.d.wrapping_add(1);
        self.a = self.b ^ (self.b >> 9);
        self.b = self.c.wrapping_add(self.c << 3);
        self.c = self.c.rotate_left(21).wrapping_add(t);
        t
    }

    #[inline]
    pub fn next_f32(&mut self) -> f32 {
        self.next_u32() as f32 / 4_294_967_296.0
    }
}

fn make_periodic_grid(grid_size: usize, rng: &mut Sfc32) -> Vec<f32> {
    let mut g = vec![0.0f32; grid_size * grid_size];
    for v in &mut g {
        *v = rng.next_f32();
    }
    g
}

#[inline]
fn sample_periodic(grid: &[f32], grid_size: usize, x: f32, y: f32) -> f32 {
    let gs = grid_size as f32;
    let gx = x.rem_euclid(gs);
    let gy = y.rem_euclid(gs);
    let x0 = gx.floor() as usize % grid_size;
    let y0 = gy.floor() as usize % grid_size;
    let x1 = (x0 + 1) % grid_size;
    let y1 = (y0 + 1) % grid_size;
    let fx = gx - gx.floor();
    let fy = gy - gy.floor();
    let ux = fx * fx * (3.0 - 2.0 * fx);
    let uy = fy * fy * (3.0 - 2.0 * fy);

    let v00 = grid[y0 * grid_size + x0];
    let v10 = grid[y0 * grid_size + x1];
    let v01 = grid[y1 * grid_size + x0];
    let v11 = grid[y1 * grid_size + x1];
    let a = v00 + (v10 - v00) * ux;
    let b = v01 + (v11 - v01) * ux;
    a + (b - a) * uy
}

fn make_periodic_grid_2d(grid_w: usize, grid_h: usize, rng: &mut Sfc32) -> Vec<f32> {
    let mut g = vec![0.0f32; grid_w * grid_h];
    for v in &mut g {
        *v = rng.next_f32();
    }
    g
}

#[inline]
fn sample_periodic_2d(grid: &[f32], grid_w: usize, grid_h: usize, nx: f32, ny: f32) -> f32 {
    let gw = grid_w as f32;
    let gh = grid_h as f32;
    let gx = (nx * gw).rem_euclid(gw);
    let gy = (ny * gh).rem_euclid(gh);
    let x0 = gx.floor() as usize % grid_w;
    let y0 = gy.floor() as usize % grid_h;
    let x1 = (x0 + 1) % grid_w;
    let y1 = (y0 + 1) % grid_h;
    let fx = gx - gx.floor();
    let fy = gy - gy.floor();
    let ux = fx * fx * (3.0 - 2.0 * fx);
    let uy = fy * fy * (3.0 - 2.0 * fy);

    let r0 = y0 * grid_w;
    let r1 = y1 * grid_w;
    let v00 = grid[r0 + x0];
    let v10 = grid[r0 + x1];
    let v01 = grid[r1 + x0];
    let v11 = grid[r1 + x1];
    let a = v00 + (v10 - v00) * ux;
    let b = v01 + (v11 - v01) * ux;
    a + (b - a) * uy
}

/// Periodic Worley cellular dome field for authentic mineral chalk / charcoal / cold-press peaks.
fn make_cellular_dome_field(
    out_size: usize,
    cells: usize,
    rng: &mut Sfc32,
    dome_power: f32,
) -> Vec<f32> {
    let mut fx = vec![0.0f32; cells * cells];
    let mut fy = vec![0.0f32; cells * cells];
    for i in 0..(cells * cells) {
        fx[i] = 0.15 + rng.next_f32() * 0.70;
        fy[i] = 0.15 + rng.next_f32() * 0.70;
    }

    // Pre-pad (cells + 2) x (cells + 2) with wrapped coordinates to remove inner-loop rem_euclid!
    let pad = cells + 2;
    let mut pad_x = vec![0.0f32; pad * pad];
    let mut pad_y = vec![0.0f32; pad * pad];
    let cells_i = cells as isize;
    for py in 0..pad {
        let cy_world = py as isize - 1;
        let cy_wrap = cy_world.rem_euclid(cells_i) as usize;
        let row_dst = py * pad;
        let row_src = cy_wrap * cells;
        for px in 0..pad {
            let cx_world = px as isize - 1;
            let cx_wrap = cx_world.rem_euclid(cells_i) as usize;
            let src = row_src + cx_wrap;
            pad_x[row_dst + px] = cx_world as f32 + fx[src];
            pad_y[row_dst + px] = cy_world as f32 + fy[src];
        }
    }

    let mut out = vec![0.0f32; out_size * out_size];
    let inv = cells as f32 / out_size as f32;
    for y in 0..out_size {
        let cy_f = y as f32 * inv;
        let cy_base = (cy_f as usize).min(cells - 1);
        let r0 = cy_base * pad;
        let r1 = (cy_base + 1) * pad;
        let r2 = (cy_base + 2) * pad;
        let out_row = y * out_size;
        for x in 0..out_size {
            let cx_f = x as f32 * inv;
            let cx_base = (cx_f as usize).min(cells - 1);
            let mut min_d2 = 10.0f32;
            for r in [r0, r1, r2] {
                for ox in 0..3 {
                    let idx = r + cx_base + ox;
                    let dx = pad_x[idx] - cx_f;
                    let dy = pad_y[idx] - cy_f;
                    let d2 = dx * dx + dy * dy;
                    if d2 < min_d2 {
                        min_d2 = d2;
                    }
                }
            }
            let d = min_d2.sqrt();
            let dome = clamp01(1.0 - d * 1.18).powf(dome_power);
            out[out_row + x] = dome;
        }
    }
    out
}

/// Periodic Worley dome+crevice field matching `makeCellularDomeField` in
/// `src/utils/proceduralBrushTips.ts` 1:1 (rounded peaks + crisp crevices + cell height).
fn make_cellular_dome_field_ts(out_size: usize, cells: usize, rng: &mut Sfc32) -> Vec<f32> {
    let mut pts_x = vec![0.0f32; cells * cells];
    let mut pts_y = vec![0.0f32; cells * cells];
    let mut pts_h = vec![0.0f32; cells * cells];
    for cy in 0..cells {
        for cx in 0..cells {
            let idx = cy * cells + cx;
            pts_x[idx] = cx as f32 + 0.12 + rng.next_f32() * 0.76;
            pts_y[idx] = cy as f32 + 0.12 + rng.next_f32() * 0.76;
            pts_h[idx] = 0.76 + rng.next_f32() * 0.24;
        }
    }

    // Pre-pad (cells + 2) x (cells + 2) with exact wrapped positions to eliminate inner branching.
    let pad = cells + 2;
    let mut pad_x = vec![0.0f32; pad * pad];
    let mut pad_y = vec![0.0f32; pad * pad];
    let mut pad_h = vec![0.0f32; pad * pad];
    let cells_i = cells as isize;
    let cells_f = cells as f32;
    for py in 0..pad {
        let mut cy = py as isize - 1;
        let mut wrap_y = 0.0f32;
        if cy < 0 {
            cy += cells_i;
            wrap_y = -cells_f;
        } else if cy >= cells_i {
            cy -= cells_i;
            wrap_y = cells_f;
        }
        let src_row = (cy as usize) * cells;
        let dst_row = py * pad;
        for px in 0..pad {
            let mut cx = px as isize - 1;
            let mut wrap_x = 0.0f32;
            if cx < 0 {
                cx += cells_i;
                wrap_x = -cells_f;
            } else if cx >= cells_i {
                cx -= cells_i;
                wrap_x = cells_f;
            }
            let src_idx = src_row + cx as usize;
            let dst_idx = dst_row + px;
            pad_x[dst_idx] = pts_x[src_idx] + wrap_x;
            pad_y[dst_idx] = pts_y[src_idx] + wrap_y;
            pad_h[dst_idx] = pts_h[src_idx];
        }
    }

    let mut out = vec![0.0f32; out_size * out_size];
    let scale = cells as f32 / out_size as f32;
    for y in 0..out_size {
        let gy = y as f32 * scale;
        let base_cy = (gy as usize).min(cells - 1);
        let r0 = base_cy * pad;
        let r1 = (base_cy + 1) * pad;
        let r2 = (base_cy + 2) * pad;
        let row = y * out_size;
        for x in 0..out_size {
            let gx = x as f32 * scale;
            let base_cx = (gx as usize).min(cells - 1);
            let mut d1 = 99.0f32;
            let mut d2 = 99.0f32;
            let mut best_h = 1.0f32;
            for r in [r0, r1, r2] {
                for ox in 0..3 {
                    let idx = r + base_cx + ox;
                    let dx = gx - pad_x[idx];
                    let dy = gy - pad_y[idx];
                    let d = dx * dx + dy * dy;
                    if d < d1 {
                        d2 = d1;
                        d1 = d;
                        best_h = pad_h[idx];
                    } else if d < d2 {
                        d2 = d;
                    }
                }
            }
            let f1 = d1.sqrt();
            let f2 = d2.sqrt();
            let dome = clamp01(1.0 - f1 * 1.12);
            let crevice = clamp01((f2 - f1) * 1.85);
            out[row + x] = clamp01((dome * 0.62 + crevice * 0.38) * best_h);
        }
    }
    out
}

/// Bilinear periodic field lookup matching `sampleFieldBilinear` in `proceduralBrushTips.ts`.
#[inline]
fn sample_field_bilinear(field: &[f32], f_size: usize, u: f32, v: f32) -> f32 {
    let mask = f_size - 1;
    let fx = u * f_size as f32;
    let fy = v * f_size as f32;
    let x0 = fx.floor() as isize;
    let y0 = fy.floor() as isize;
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;
    let ix0 = (x0 as usize) & mask;
    let iy0 = (y0 as usize) & mask;
    let ix1 = (ix0 + 1) & mask;
    let iy1 = (iy0 + 1) & mask;
    let r0 = iy0 * f_size;
    let r1 = iy1 * f_size;
    let top = field[r0 + ix0] + (field[r0 + ix1] - field[r0 + ix0]) * tx;
    let bot = field[r1 + ix0] + (field[r1 + ix1] - field[r1 + ix0]) * tx;
    top + (bot - top) * ty
}

#[inline]
fn write_r8_pixel(buf: &mut [u8], off: usize, v: f32) {
    buf[off] = (clamp01(v) * 255.0 + 0.5) as u8;
}

fn expand_gray_r8_to_rgba8(r8: &[u8]) -> Vec<u8> {
    let mut rgba = vec![0u8; r8.len() * 4];
    for (dst, &g) in rgba.chunks_exact_mut(4).zip(r8.iter()) {
        dst[0] = g;
        dst[1] = g;
        dst[2] = g;
        dst[3] = 255;
    }
    rgba
}

fn expand_alpha_r8_to_rgba8(r8: &[u8]) -> Vec<u8> {
    let mut rgba = vec![0u8; r8.len() * 4];
    for (dst, &a) in rgba.chunks_exact_mut(4).zip(r8.iter()) {
        if a > 0 {
            dst[0] = 255;
            dst[1] = 255;
            dst[2] = 255;
            dst[3] = a;
        }
    }
    rgba
}

// =============================================================================
// 1. SEAMLESS 1024×1024 HIGH-DPI (2×) SURFACE & PAPER HEIGHTFIELDS (R8)
// =============================================================================

/// Canonicalizes paper texture aliases so process-wide and GPU caches share one entry per heightfield.
pub fn canonical_paper_id(id: &str) -> Option<&'static str> {
    match id {
        "default" | "cold-press-default" => Some("default"),
        "linen-canvas" | "canvas-weave" => Some("linen-canvas"),
        "coarse-burlap" => Some("coarse-burlap"),
        "fine-cotton" | "fine-paper" => Some("fine-cotton"),
        "cold-press-watercolor" | "rough-cold-press" => Some("cold-press-watercolor"),
        "rough-pastel" | "charcoal-paper" | "painterly-chalk-grain" => Some("rough-pastel"),
        "gesso-board" | "sketch-paper" => Some("gesso-board"),
        "stipple-grain" | "noise-grain" => Some("stipple-grain"),
        "sketch-tooth" => Some("sketch-tooth"),
        "sanded-pastel" => Some("sanded-pastel"),
        "portrait-linen" => Some("portrait-linen"),
        "primed-panel" => Some("primed-panel"),
        _ => None,
    }
}

type PaperMipPyramid = Arc<Vec<(u32, u32, Vec<u8>)>>;

struct BoundedLruCache<K, V> {
    entries: HashMap<K, (V, u64)>,
    clock: u64,
    max_entries: usize,
}

impl<K: Eq + std::hash::Hash + Clone, V: Clone> BoundedLruCache<K, V> {
    fn new(max_entries: usize) -> Self {
        Self {
            entries: HashMap::new(),
            clock: 1,
            max_entries: max_entries.max(1),
        }
    }

    fn next_tick(&mut self) -> u64 {
        let t = self.clock;
        self.clock = self.clock.wrapping_add(1);
        t
    }

    fn get<Q: ?Sized + Eq + std::hash::Hash>(&mut self, key: &Q) -> Option<V>
    where
        K: std::borrow::Borrow<Q>,
    {
        if self.entries.contains_key(key) {
            let tick = self.next_tick();
            if let Some((val, entry_tick)) = self.entries.get_mut(key) {
                *entry_tick = tick;
                return Some(val.clone());
            }
        }
        None
    }

    fn insert(&mut self, key: K, val: V, protect: Option<&K>) -> V {
        if !self.entries.contains_key(&key) {
            while self.entries.len() >= self.max_entries {
                let oldest = self
                    .entries
                    .iter()
                    .filter(|(k, _)| protect.map(|p| *k != p).unwrap_or(true))
                    .min_by_key(|(_, (_, tick))| *tick)
                    .map(|(k, _)| k.clone())
                    .or_else(|| {
                        self.entries
                            .iter()
                            .min_by_key(|(_, (_, tick))| *tick)
                            .map(|(k, _)| k.clone())
                    });
                if let Some(old_k) = oldest {
                    self.entries.remove(&old_k);
                } else {
                    break;
                }
            }
        }
        let tick = self.next_tick();
        let entry = self.entries.entry(key).or_insert((val, tick));
        entry.1 = tick;
        entry.0.clone()
    }
}

/// Bounded lazy on-demand R8 paper mipmap cache (~1.33 MiB per 1024×1024 paper instead of 5.33 MiB RGBA8).
const MAX_CACHED_BUILTIN_PAPERS: usize = 8;
static BUILTIN_PAPER_MIPS_CACHE: LazyLock<Mutex<BoundedLruCache<&'static str, PaperMipPyramid>>> =
    LazyLock::new(|| Mutex::new(BoundedLruCache::new(MAX_CACHED_BUILTIN_PAPERS)));

type BuiltinTipEntry = Arc<(u32, u32, Vec<u8>)>;

/// Bounded lazy on-demand R8 alpha-mask built-in tip cache (64 KB per 256×256 tip instead of 256 KB RGBA8).
const MAX_CACHED_BUILTIN_TIPS: usize = 32;
static BUILTIN_TIP_CACHE: LazyLock<Mutex<BoundedLruCache<String, BuiltinTipEntry>>> =
    LazyLock::new(|| Mutex::new(BoundedLruCache::new(MAX_CACHED_BUILTIN_TIPS)));

fn build_seamless_mip_pyramid_r8(w: u32, h: u32, base_r8: Vec<u8>) -> Vec<(u32, u32, Vec<u8>)> {
    let max_dim = w.max(h).max(1);
    let levels = (32 - max_dim.leading_zeros()) as usize;
    let mut mips = Vec::with_capacity(levels);
    mips.push((w, h, base_r8));
    for _ in 1..levels {
        let (sw, sh, ref src) = *mips.last().unwrap();
        mips.push(super::mipmap::halve_mip(src, sw, sh, 1));
    }
    mips
}

/// Returns a process-wide lazily-generated, bounded-LRU cached seamless `R8` (1 byte/texel) mipmap
/// pyramid for any built-in paper/surface texture (`mip[0]` is `1024×1024` R8 heightfield).
pub fn cached_builtin_paper_mip_pyramid_r8(id: &str) -> Option<PaperMipPyramid> {
    let canonical = canonical_paper_id(id)?;
    if let Some(hit) = BUILTIN_PAPER_MIPS_CACHE.lock().get(canonical) {
        return Some(hit);
    }
    let (w, h, r8) = generate_builtin_paper_texture_r8_uncached(canonical)?;
    let pyramid = Arc::new(build_seamless_mip_pyramid_r8(w, h, r8));
    let default_key: &'static str = "default";
    Some(
        BUILTIN_PAPER_MIPS_CACHE
            .lock()
            .insert(canonical, pyramid, Some(&default_key)),
    )
}

/// Legacy RGBA8 mipmap adapter backed by [`cached_builtin_paper_mip_pyramid_r8`] (expands R8 -> RGBA8
/// on-the-fly without retaining RGBA8 in `BUILTIN_PAPER_MIPS_CACHE`). Prefer `_r8` for new GPU uploads.
pub fn cached_builtin_paper_mip_pyramid(id: &str) -> Option<PaperMipPyramid> {
    let r8_mips = cached_builtin_paper_mip_pyramid_r8(id)?;
    let rgba_mips: Vec<(u32, u32, Vec<u8>)> = r8_mips
        .iter()
        .map(|(w, h, r8)| (*w, *h, expand_gray_r8_to_rgba8(r8)))
        .collect();
    Some(Arc::new(rgba_mips))
}

/// Generates any of InkStudio's 7 built-in seamless `SurfaceTextureId` heightfields
/// or 6 procedural paper textures natively in Rust as a 1024×1024 high-DPI (2× oversampled)
/// RGBA8 grayscale tile matching `buildSurfaceHeightField` in `src/utils/proceduralBrushTips.ts`.
pub fn generate_builtin_paper_texture(id: &str) -> Option<(u32, u32, Vec<u8>)> {
    let pyramid = cached_builtin_paper_mip_pyramid_r8(id)?;
    let (w, h, ref r8) = pyramid[0];
    Some((w, h, expand_gray_r8_to_rgba8(r8)))
}

fn generate_builtin_paper_texture_r8_uncached(id: &str) -> Option<(u32, u32, Vec<u8>)> {
    let size = 1024usize;
    let inv_size = 1.0f32 / size as f32;
    let mut r8 = vec![0u8; size * size];
    match id {
        "default" | "cold-press-default" => {
            let mut rng = Sfc32::new(0xC01D_94E5);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(48, &mut rng);
            let n_fine = make_periodic_grid(128, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let c = sample_periodic(&n_coarse, 16, nx * 16.0, ny * 16.0);
                    let m = sample_periodic(&n_med, 48, nx * 48.0, ny * 48.0);
                    let f = sample_periodic(&n_fine, 128, nx * 128.0, ny * 128.0);
                    let h = clamp01(c * 0.45 + m * 0.35 + f * 0.20);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "linen-canvas" | "canvas-weave" => {
            // 80 Belgian linen threads across 1024 high-DPI texels (12.8 texels/thread -> ~5.5px at scale=0.85)
            // Purely continuous, band-limited cylindrical yarn geometry (ZERO per-texel white noise -> silky 3D normals!)
            let mut rng = Sfc32::new(0x07A1_1F01);
            let threads = 80usize;
            let threads_f = threads as f32;
            let mut warp_slub = vec![0.0f32; threads];
            let mut weft_slub = vec![0.0f32; threads];
            let mut warp_jitter = vec![0.0f32; threads];
            let mut weft_jitter = vec![0.0f32; threads];
            let mut warp_height = vec![0.0f32; threads];
            let mut weft_height = vec![0.0f32; threads];
            for i in 0..threads {
                warp_slub[i] = 0.82 + rng.next_f32() * 0.30;
                weft_slub[i] = 0.82 + rng.next_f32() * 0.30;
                warp_jitter[i] = (rng.next_f32() - 0.5) * 0.18;
                weft_jitter[i] = (rng.next_f32() - 0.5) * 0.18;
                warp_height[i] = 0.90 + rng.next_f32() * 0.15;
                weft_height[i] = 0.88 + rng.next_f32() * 0.15;
            }
            let g_fiber = make_periodic_grid(128, &mut rng);
            let g_undul = make_periodic_grid(32, &mut rng);
            let g_drift = make_periodic_grid(16, &mut rng);
            let pi = std::f32::consts::PI;
            let half_pi = std::f32::consts::FRAC_PI_2;

            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let drift_x = (sample_periodic(&g_drift, 16, nx * 16.0, ny * 16.0) - 0.5) * 0.24;
                    let drift_y =
                        (sample_periodic(&g_drift, 16, nx * 16.0 + 7.3, ny * 16.0 + 4.9) - 0.5)
                            * 0.24;

                    let tx = (nx * threads_f + drift_x).rem_euclid(threads_f);
                    let ty = (ny * threads_f + drift_y).rem_euclid(threads_f);
                    let col_cell = (tx.floor() as usize) % threads;
                    let row_cell = (ty.floor() as usize) % threads;
                    let frac_x = tx - tx.floor();
                    let frac_y = ty - ty.floor();

                    let parity = ((row_cell + col_cell) & 1) == 0;
                    let dx = (frac_x - 0.5 + warp_jitter[col_cell] * 0.15) * 2.0;
                    let dy = (frac_y - 0.5 + weft_jitter[row_cell] * 0.15) * 2.0;

                    let warp_cyl =
                        ((dx.abs() / warp_slub[col_cell].max(0.60)).min(1.0) * half_pi).cos();
                    let weft_cyl =
                        ((dy.abs() / weft_slub[row_cell].max(0.60)).min(1.0) * half_pi).cos();

                    let warp_twist =
                        0.93 + 0.07 * ((frac_x * 2.2 + ny * threads_f * 2.5) * pi).sin();
                    let weft_twist =
                        0.93 + 0.07 * ((frac_y * 2.2 - nx * threads_f * 2.5) * pi).sin();

                    let warp_arch = warp_cyl
                        * (0.64 + 0.36 * (dy * half_pi).cos())
                        * warp_twist
                        * warp_height[col_cell];
                    let weft_arch = weft_cyl
                        * (0.64 + 0.36 * (dx * half_pi).cos())
                        * weft_twist
                        * weft_height[row_cell];

                    let over = if parity { warp_arch } else { weft_arch };
                    let under = if parity {
                        weft_arch * 0.44
                    } else {
                        warp_arch * 0.44
                    };
                    let base_weave = over.max(under);

                    let fiber = sample_periodic(&g_fiber, 128, nx * 128.0, ny * 128.0);
                    let undul = sample_periodic(&g_undul, 32, nx * 32.0, ny * 32.0);
                    let h = clamp01(base_weave * 0.82 + fiber * 0.11 + undul * 0.07).powf(0.95);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "coarse-burlap" => {
            // 64 heavy twisted jute/burlap threads across 1024 high-DPI texels (16 texels/thread!)
            let mut rng = Sfc32::new(0x07A2_2B02);
            let threads = 64usize;
            let threads_f = threads as f32;
            let mut warp_thick = vec![0.0f32; threads];
            let mut weft_thick = vec![0.0f32; threads];
            for i in 0..threads {
                warp_thick[i] = 0.72 + rng.next_f32() * 0.42;
                weft_thick[i] = 0.72 + rng.next_f32() * 0.42;
            }
            let g_rough = make_periodic_grid(256, &mut rng);
            let g_drift = make_periodic_grid(32, &mut rng);
            let pi = std::f32::consts::PI;
            let half_pi = std::f32::consts::FRAC_PI_2;

            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let drift_x = (sample_periodic(&g_drift, 32, nx * 32.0, ny * 32.0) - 0.5) * 0.25;
                    let drift_y =
                        (sample_periodic(&g_drift, 32, nx * 32.0 + 13.0, ny * 32.0 + 5.0) - 0.5)
                            * 0.25;
                    let tx = (nx * threads_f + drift_x).rem_euclid(threads_f);
                    let ty = (ny * threads_f + drift_y).rem_euclid(threads_f);
                    let c_cell = (tx.floor() as usize) % threads;
                    let r_cell = (ty.floor() as usize) % threads;
                    let fx = (tx - tx.floor() - 0.5) * 2.0;
                    let fy = (ty - ty.floor() - 0.5) * 2.0;
                    let parity = ((r_cell + c_cell) & 1) == 0;
                    let twist_w = 0.84 + 0.16 * ((ny * threads_f * 4.0 + fx * 2.2) * pi).sin();
                    let twist_h = 0.84 + 0.16 * ((nx * threads_f * 4.0 - fy * 2.2) * pi).sin();
                    let warp_c =
                        ((fx.abs() / warp_thick[c_cell].max(0.55)).min(1.0) * half_pi).cos()
                            * twist_w;
                    let weft_c =
                        ((fy.abs() / weft_thick[r_cell].max(0.55)).min(1.0) * half_pi).cos()
                            * twist_h;
                    let weave = if parity {
                        warp_c.max(weft_c * 0.40)
                    } else {
                        weft_c.max(warp_c * 0.40)
                    };
                    let rough = sample_periodic(&g_rough, 256, nx * 256.0, ny * 256.0);
                    let h = clamp01(weave * 0.82 + rough * 0.18 - 0.04).powf(1.04);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "fine-cotton" | "fine-paper" => {
            // Smooth hot-press 100% cotton rag paper — organic crossed cotton felt + micro-tooth
            // (zero periodic sine moire, zero raw per-texel white noise).
            let mut rng = Sfc32::new(0x07A3_3C03);
            let g_macro = make_periodic_grid(32, &mut rng);
            let g_felt_h = make_periodic_grid_2d(128, 32, &mut rng);
            let g_felt_v = make_periodic_grid_2d(32, 128, &mut rng);
            let g_mid = make_periodic_grid(128, &mut rng);
            let g_micro = make_periodic_grid(256, &mut rng);
            let g_tooth = make_periodic_grid(512, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let macro_v = sample_periodic(&g_macro, 32, nx * 32.0, ny * 32.0);
                    let felt_h = sample_periodic_2d(&g_felt_h, 128, 32, nx, ny);
                    let felt_v = sample_periodic_2d(&g_felt_v, 32, 128, nx, ny);
                    let mid = sample_periodic(&g_mid, 128, nx * 128.0, ny * 128.0);
                    let micro = sample_periodic(&g_micro, 256, nx * 256.0, ny * 256.0);
                    let tooth = sample_periodic(&g_tooth, 512, nx * 512.0, ny * 512.0);
                    let raw = macro_v * 0.24
                        + felt_h * 0.16
                        + felt_v * 0.16
                        + mid * 0.18
                        + micro * 0.16
                        + tooth * 0.10;
                    let h = clamp01((raw - 0.18) / 0.64);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "cold-press-watercolor" | "rough-cold-press" => {
            let mut rng = Sfc32::new(0x07A4_4D04);
            let coarse_domes = make_cellular_dome_field(256, 48, &mut rng, 1.15);
            let fine_domes = make_cellular_dome_field(256, 96, &mut rng, 1.15);
            let g_fiber = make_periodic_grid(256, &mut rng);
            let g_undul = make_periodic_grid(64, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let sy = ny * 256.0;
                let y0 = (sy.floor() as usize) & 255;
                let y1 = (y0 + 1) & 255;
                let ty = sy - sy.floor();
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let sx = nx * 256.0;
                    let x0 = (sx.floor() as usize) & 255;
                    let x1 = (x0 + 1) & 255;
                    let tx = sx - sx.floor();
                    let c_top = coarse_domes[y0 * 256 + x0] * (1.0 - tx)
                        + coarse_domes[y0 * 256 + x1] * tx;
                    let c_bot = coarse_domes[y1 * 256 + x0] * (1.0 - tx)
                        + coarse_domes[y1 * 256 + x1] * tx;
                    let d1 = c_top * (1.0 - ty) + c_bot * ty;
                    let f_top =
                        fine_domes[y0 * 256 + x0] * (1.0 - tx) + fine_domes[y0 * 256 + x1] * tx;
                    let f_bot =
                        fine_domes[y1 * 256 + x0] * (1.0 - tx) + fine_domes[y1 * 256 + x1] * tx;
                    let d2 = f_top * (1.0 - ty) + f_bot * ty;
                    let fiber = sample_periodic(&g_fiber, 256, nx * 256.0, ny * 256.0);
                    let undul = sample_periodic(&g_undul, 64, nx * 64.0, ny * 64.0);
                    let raw = d1 * 0.48 + d2 * 0.26 + fiber * 0.14 + undul * 0.08 + rng.next_f32() * 0.04;
                    let h = clamp01((raw - 0.12) / 0.74).powf(1.06);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "rough-pastel" | "charcoal-paper" | "painterly-chalk-grain" => {
            // Organic laid Ingres / Mi-Teintes pastel paper: dual-scale cellular rag tooth +
            // gently drifted laid pulp fibers + band-limited cotton micro-grit (zero sine striping,
            // zero per-texel white noise).
            let mut rng = Sfc32::new(0x07A5_5E05);
            let domes_coarse = make_cellular_dome_field_ts(256, 56, &mut rng);
            let domes_fine = make_cellular_dome_field_ts(256, 96, &mut rng);
            let g_drift = make_periodic_grid(16, &mut rng);
            let g_laid = make_periodic_grid_2d(16, 96, &mut rng);
            let g_grit = make_periodic_grid(256, &mut rng);
            let g_micro = make_periodic_grid(512, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let drift = (sample_periodic(&g_drift, 16, nx * 16.0, ny * 16.0) - 0.5) * 0.012;
                    let d_coarse = sample_field_bilinear(&domes_coarse, 256, nx, ny);
                    let d_fine = sample_field_bilinear(&domes_fine, 256, nx, ny);
                    let laid = sample_periodic_2d(&g_laid, 16, 96, nx, (ny + drift).rem_euclid(1.0));
                    let grit = sample_periodic(&g_grit, 256, nx * 256.0, ny * 256.0);
                    let micro = sample_periodic(&g_micro, 512, nx * 512.0, ny * 512.0);
                    let raw = d_coarse * 0.40
                        + d_fine * 0.24
                        + grit * 0.18
                        + micro * 0.10
                        + laid * 0.08;
                    let h = clamp01((raw - 0.15) / 0.68).powf(1.08);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "gesso-board" | "sketch-paper" => {
            let mut rng = Sfc32::new(0x07A6_6F06);
            let g_brush_h = make_periodic_grid(128, &mut rng);
            let g_brush_v = make_periodic_grid(128, &mut rng);
            let g_micro = make_periodic_grid(256, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let h_streak = sample_periodic(&g_brush_h, 128, nx * 28.0, ny * 220.0);
                    let v_streak = sample_periodic(&g_brush_v, 128, nx * 220.0, ny * 28.0);
                    let micro = sample_periodic(&g_micro, 256, nx * 256.0, ny * 256.0);
                    let raw = h_streak * 0.38 + v_streak * 0.30 + micro * 0.24 + rng.next_f32() * 0.08;
                    let h = clamp01((raw - 0.12) / 0.76);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "stipple-grain" | "noise-grain" => {
            // Band-limited organic mineral stipple / sponge tooth (zero raw white-noise static).
            let mut rng = Sfc32::new(0x07A7_7007);
            let pores_a = make_cellular_dome_field_ts(256, 72, &mut rng);
            let pores_b = make_cellular_dome_field_ts(256, 112, &mut rng);
            let g_med = make_periodic_grid(128, &mut rng);
            let g_fine = make_periodic_grid(256, &mut rng);
            let g_micro = make_periodic_grid(512, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let pa = sample_field_bilinear(&pores_a, 256, nx, ny);
                    let pb = sample_field_bilinear(&pores_b, 256, nx, ny);
                    let m = sample_periodic(&g_med, 128, nx * 128.0, ny * 128.0);
                    let f = sample_periodic(&g_fine, 256, nx * 256.0, ny * 256.0);
                    let u = sample_periodic(&g_micro, 512, nx * 512.0, ny * 512.0);
                    let raw = pa * 0.34 + pb * 0.28 + m * 0.14 + f * 0.14 + u * 0.10;
                    let h = clamp01((raw - 0.16) / 0.68).powf(1.04);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "sketch-tooth" => {
            // Dual-scale natural cold-press graphite sketching paper (Strathmore 400 / Fabriano feel)
            let mut rng = Sfc32::new(0x5C37_0101);
            let domes_med = make_cellular_dome_field_ts(256, 64, &mut rng);
            let domes_fine = make_cellular_dome_field_ts(256, 108, &mut rng);
            let g_sheet = make_periodic_grid(32, &mut rng);
            let g_fiber = make_periodic_grid_2d(128, 64, &mut rng);
            let g_micro = make_periodic_grid(256, &mut rng);
            let g_tooth = make_periodic_grid(512, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let d_med = sample_field_bilinear(&domes_med, 256, nx, ny);
                    let d_fine = sample_field_bilinear(&domes_fine, 256, nx, ny);
                    let sheet = sample_periodic(&g_sheet, 32, nx * 32.0, ny * 32.0);
                    let fiber = sample_periodic_2d(&g_fiber, 128, 64, nx, ny);
                    let micro = sample_periodic(&g_micro, 256, nx * 256.0, ny * 256.0);
                    let tooth = sample_periodic(&g_tooth, 512, nx * 512.0, ny * 512.0);
                    let raw = d_med * 0.36
                        + d_fine * 0.26
                        + fiber * 0.12
                        + micro * 0.14
                        + tooth * 0.07
                        + sheet * 0.05;
                    let h = clamp01((raw - 0.14) / 0.70).powf(1.02);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "sanded-pastel" => {
            // Fine mineral abrasive grit sanded pastel & chalk paper (UArt 400 / Pastelmat feel)
            let mut rng = Sfc32::new(0x5A1D_0202);
            let sand_a = make_cellular_dome_field_ts(256, 84, &mut rng);
            let sand_b = make_cellular_dome_field_ts(256, 120, &mut rng);
            let g_facet1 = make_periodic_grid(256, &mut rng);
            let g_facet2 = make_periodic_grid(512, &mut rng);
            let g_base = make_periodic_grid(64, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let sa = sample_field_bilinear(&sand_a, 256, nx, ny);
                    let sb = sample_field_bilinear(&sand_b, 256, nx, ny);
                    let f1_raw = sample_periodic(&g_facet1, 256, nx * 256.0, ny * 256.0);
                    let f2_raw = sample_periodic(&g_facet2, 512, nx * 512.0, ny * 512.0);
                    let f1 = 1.0 - (2.0 * f1_raw - 1.0).abs();
                    let f2 = 1.0 - (2.0 * f2_raw - 1.0).abs();
                    let base = sample_periodic(&g_base, 64, nx * 64.0, ny * 64.0);
                    let raw = sa * 0.34 + sb * 0.30 + f1 * 0.16 + f2 * 0.14 + base * 0.06;
                    let h = clamp01((raw - 0.16) / 0.68).powf(1.06);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "portrait-linen" => {
            // Tight woven oil-primed Belgian portrait linen (116 threads / 1024 high-DPI texels)
            // Softly primed intersections emulate classical master portrait canvas tooth.
            let mut rng = Sfc32::new(0x9027_0303);
            let threads = 116usize;
            let threads_f = threads as f32;
            let mut warp_slub = vec![0.0f32; threads];
            let mut weft_slub = vec![0.0f32; threads];
            let mut warp_jitter = vec![0.0f32; threads];
            let mut weft_jitter = vec![0.0f32; threads];
            let mut warp_height = vec![0.0f32; threads];
            let mut weft_height = vec![0.0f32; threads];
            for i in 0..threads {
                warp_slub[i] = 0.86 + rng.next_f32() * 0.28;
                weft_slub[i] = 0.86 + rng.next_f32() * 0.28;
                warp_jitter[i] = (rng.next_f32() - 0.5) * 0.14;
                weft_jitter[i] = (rng.next_f32() - 0.5) * 0.14;
                warp_height[i] = 0.92 + rng.next_f32() * 0.14;
                weft_height[i] = 0.90 + rng.next_f32() * 0.14;
            }
            let g_priming = make_periodic_grid(128, &mut rng);
            let g_undul = make_periodic_grid(32, &mut rng);
            let g_drift = make_periodic_grid(24, &mut rng);
            let pi = std::f32::consts::PI;
            let half_pi = std::f32::consts::FRAC_PI_2;

            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let drift_x =
                        (sample_periodic(&g_drift, 24, nx * 24.0, ny * 24.0) - 0.5) * 0.20;
                    let drift_y =
                        (sample_periodic(&g_drift, 24, nx * 24.0 + 9.1, ny * 24.0 + 5.7) - 0.5)
                            * 0.20;

                    let tx = (nx * threads_f + drift_x).rem_euclid(threads_f);
                    let ty = (ny * threads_f + drift_y).rem_euclid(threads_f);
                    let col_cell = (tx.floor() as usize) % threads;
                    let row_cell = (ty.floor() as usize) % threads;
                    let frac_x = tx - tx.floor();
                    let frac_y = ty - ty.floor();

                    let parity = ((row_cell + col_cell) & 1) == 0;
                    let dx = (frac_x - 0.5 + warp_jitter[col_cell] * 0.14) * 2.0;
                    let dy = (frac_y - 0.5 + weft_jitter[row_cell] * 0.14) * 2.0;

                    let warp_cyl =
                        ((dx.abs() / warp_slub[col_cell].max(0.65)).min(1.0) * half_pi).cos();
                    let weft_cyl =
                        ((dy.abs() / weft_slub[row_cell].max(0.65)).min(1.0) * half_pi).cos();

                    let warp_twist =
                        0.95 + 0.05 * ((frac_x * 2.0 + ny * threads_f * 2.0) * pi).sin();
                    let weft_twist =
                        0.95 + 0.05 * ((frac_y * 2.0 - nx * threads_f * 2.0) * pi).sin();

                    let warp_arch = warp_cyl
                        * (0.68 + 0.32 * (dy * half_pi).cos())
                        * warp_twist
                        * warp_height[col_cell];
                    let weft_arch = weft_cyl
                        * (0.68 + 0.32 * (dx * half_pi).cos())
                        * weft_twist
                        * weft_height[row_cell];

                    let over = if parity { warp_arch } else { weft_arch };
                    let under = if parity {
                        weft_arch * 0.48
                    } else {
                        warp_arch * 0.48
                    };
                    let primed_weave = 0.22 + 0.78 * over.max(under);
                    let priming = sample_periodic(&g_priming, 128, nx * 128.0, ny * 128.0);
                    let undul = sample_periodic(&g_undul, 32, nx * 32.0, ny * 32.0);
                    let h = clamp01(primed_weave * 0.78 + priming * 0.14 + undul * 0.08).powf(0.96);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "primed-panel" => {
            // Subtle vertical gessoed wood panel / cradled birch ground (zero seam, smooth sanding tooth)
            let mut rng = Sfc32::new(0x9A1E_0404);
            let g_drift = make_periodic_grid(16, &mut rng);
            let g_wood_c = make_periodic_grid_2d(96, 12, &mut rng);
            let g_wood_f = make_periodic_grid_2d(192, 24, &mut rng);
            let g_cross = make_periodic_grid_2d(24, 144, &mut rng);
            let g_chalk = make_periodic_grid(256, &mut rng);
            let g_micro = make_periodic_grid(512, &mut rng);
            for y in 0..size {
                let ny = y as f32 * inv_size;
                let row = y * size;
                for x in 0..size {
                    let nx = x as f32 * inv_size;
                    let drift = (sample_periodic(&g_drift, 16, nx * 16.0, ny * 16.0) - 0.5) * 0.015;
                    let wx = (nx + drift).rem_euclid(1.0);
                    let wood_c = sample_periodic_2d(&g_wood_c, 96, 12, wx, ny);
                    let wood_f = sample_periodic_2d(&g_wood_f, 192, 24, wx, ny);
                    let cross = sample_periodic_2d(&g_cross, 24, 144, nx, ny);
                    let chalk = sample_periodic(&g_chalk, 256, nx * 256.0, ny * 256.0);
                    let micro = sample_periodic(&g_micro, 512, nx * 512.0, ny * 512.0);
                    let raw = wood_c * 0.30
                        + wood_f * 0.24
                        + cross * 0.12
                        + chalk * 0.22
                        + micro * 0.12;
                    let h = clamp01((raw - 0.18) / 0.64);
                    write_r8_pixel(&mut r8, row + x, h);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        _ => None,
    }
}

// =============================================================================
// 2. BUILT-IN PROCEDURAL BRUSH TIPS (256×256 R8 ALPHA MASK)
// =============================================================================

/// Returns a process-wide lazily-generated, bounded-LRU cached built-in procedural brush tip as a
/// single-channel `R8` alpha mask (`(width, height, alpha_r8)` — 4× smaller than RGBA8!).
pub fn cached_builtin_tip_r8(key: &str) -> Option<Arc<(u32, u32, Vec<u8>)>> {
    if let Some(hit) = BUILTIN_TIP_CACHE.lock().get(key) {
        return Some(hit);
    }
    let generated = Arc::new(generate_builtin_tip_r8_uncached(key)?);
    Some(
        BUILTIN_TIP_CACHE
            .lock()
            .insert(key.to_string(), generated, None),
    )
}

/// Legacy RGBA8 adapter backed by [`cached_builtin_tip_r8`] (expands R8 -> pure-white RGBA8 on demand).
pub fn cached_builtin_tip(key: &str) -> Option<Arc<(u32, u32, Vec<u8>)>> {
    let r8 = cached_builtin_tip_r8(key)?;
    Some(Arc::new((r8.0, r8.1, expand_alpha_r8_to_rgba8(&r8.2))))
}

/// Generates a built-in procedural brush tip natively in Rust when referenced by
/// canonical key (e.g., `"tip:real-g-pen"`, `"tip:pencil-hb-2b"`, `"pro:sumi-fude-brush"`,
/// `"tip:mineral-grain-dual"`, etc.). Returns `(width, height, rgba8)`.
pub fn generate_builtin_tip(key: &str) -> Option<(u32, u32, Vec<u8>)> {
    let r8 = cached_builtin_tip_r8(key)?;
    Some((r8.0, r8.1, expand_alpha_r8_to_rgba8(&r8.2)))
}

fn generate_builtin_tip_r8_uncached(key: &str) -> Option<(u32, u32, Vec<u8>)> {
    let size = 256usize;
    let mut r8 = vec![0u8; size * size];
    let half = size as f32 * 0.5;

    match key {
        "tip:real-g-pen" | "tip:real-g-pen-csp-v2" => {
            let mut rng = Sfc32::new(0x9E41_69E0);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let r_base = size as f32 * 0.44;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let r = dx.hypot(dy) / r_base;
                    if r >= 1.08 {
                        continue;
                    }
                    let wob = (sample_periodic(&n_med, 32, x as f32 * 0.16, y as f32 * 0.16) - 0.5) * 0.08
                        + (sample_periodic(&n_fine, 64, x as f32 * 0.38, y as f32 * 0.38) - 0.5) * 0.05;
                    let a = 1.0 - smoothstep(0.84 + wob, 1.0 + wob, r);
                    if a > 0.004 {
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:calligraphy" => {
            let rx = size as f32 * 0.46;
            let ry = size as f32 * 0.13;
            for y in 0..size {
                let dy = (y as f32 - half + 0.5) / ry;
                let row = y * size;
                for x in 0..size {
                    let dx = (x as f32 - half + 0.5) / rx;
                    let d = (dx.abs().powf(3.0) + dy.abs().powf(3.0)).powf(1.0 / 3.0);
                    if d < 1.02 {
                        let a = 1.0 - smoothstep(0.88, 1.0, d);
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:mechanical-pencil" | "tip:pencil-hb-2b" | "tip:pencil-6b-8b" => {
            let seed = match key {
                "tip:mechanical-pencil" => 0x51A0_0001,
                "tip:pencil-hb-2b" => 0x51A0_0002,
                _ => 0x51A0_0003,
            };
            let softness = if key == "tip:pencil-6b-8b" { 0.42 } else { 0.72 };
            let mut rng = Sfc32::new(seed);
            let domes = make_cellular_dome_field(size, 28, &mut rng, 1.25);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.44;
            let ry = size as f32 * if key == "tip:pencil-6b-8b" { 0.34 } else { 0.42 };
            for y in 0..size {
                let dy = (y as f32 - half + 0.5) / ry;
                let row = y * size;
                for x in 0..size {
                    let dx = (x as f32 - half + 0.5) / rx;
                    let r = dx.hypot(dy);
                    if r >= 1.0 {
                        continue;
                    }
                    let env = 1.0 - smoothstep(softness, 1.0, r);
                    let grain = domes[y * size + x] * 0.65
                        + sample_periodic(&n_fine, 64, x as f32 * 0.4, y as f32 * 0.4) * 0.35;
                    let a = clamp01(env * (0.42 + 0.78 * grain));
                    if a > 0.004 {
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:charcoal-pencil" | "tip:standard-chalk" | "pro:vine-charcoal-256" => {
            let mut rng = Sfc32::new(0xC4A0_C0A1);
            let domes = make_cellular_dome_field(size, 20, &mut rng, 1.3);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.45;
            let ry = size as f32 * 0.38;
            for y in 0..size {
                let dy = (y as f32 - half + 0.5) / ry;
                let row = y * size;
                for x in 0..size {
                    let dx = (x as f32 - half + 0.5) / rx;
                    let r = dx.hypot(dy);
                    if r >= 1.05 {
                        continue;
                    }
                    let warp = (sample_periodic(&n_med, 32, x as f32 * 0.14, y as f32 * 0.14) - 0.5) * 0.24;
                    let env = 1.0 - smoothstep(0.35 + warp, 0.98 + warp, r);
                    let tooth = domes[y * size + x] * 0.68
                        + sample_periodic(&n_fine, 64, x as f32 * 0.32, y as f32 * 0.32) * 0.32;
                    let a = clamp01(env * smoothstep(0.16, 0.72, tooth + (1.0 - r) * 0.32));
                    if a > 0.004 {
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:mineral-grain-dual" | "tip:mineral-grain-dual-256" | "pro:smoke-dual-mask-256" => {
            let mut rng = Sfc32::new(0xD0A1_64A1);
            let domes = make_cellular_dome_field(size, 18, &mut rng, 1.15);
            let n_fine = make_periodic_grid(64, &mut rng);
            let r_max = size as f32 * 0.48;
            for y in 0..size {
                let dy = (y as f32 - half + 0.5) / r_max;
                let row = y * size;
                for x in 0..size {
                    let dx = (x as f32 - half + 0.5) / r_max;
                    let r = dx.hypot(dy);
                    if r >= 1.0 {
                        continue;
                    }
                    let env = 1.0 - smoothstep(0.28, 1.0, r);
                    let d = domes[y * size + x];
                    let f = sample_periodic(&n_fine, 64, x as f32 * 0.25, y as f32 * 0.25);
                    let a = clamp01(env * (0.28 + 0.72 * (d * 0.65 + f * 0.35)));
                    if a > 0.004 {
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "pro:sumi-fude-brush" | "pro:sumi-fude-brush-256" => {
            let mut rng = Sfc32::new(0x0002_1B02);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.46;
            let ry = size as f32 * 0.39;
            let num_strands = 18usize;
            let mut s_y = [0.0f32; 18];
            let mut s_w = [0.0f32; 18];
            let mut s_reach = [0.0f32; 18];
            for i in 0..num_strands {
                let u = ((i as f32 + 0.5) / num_strands as f32) * 2.0 - 1.0;
                s_y[i] = u * 0.92 + (rng.next_f32() - 0.5) * 0.06;
                s_w[i] = 0.065 + rng.next_f32() * 0.06;
                s_reach[i] = 0.78 + rng.next_f32() * 0.24;
            }
            for y in 0..size {
                let ny_base = (y as f32 - half + 0.5) / ry;
                let row = y * size;
                for x in 0..size {
                    let nx = (x as f32 - half + 0.5) / rx;
                    if !(-1.04..=1.02).contains(&nx) {
                        continue;
                    }
                    let profile_half_h = if nx >= 0.0 {
                        (1.0 - nx).max(0.0).powf(0.72) * (0.96 + 0.14 * (1.0 - nx))
                    } else {
                        (1.0 - ((nx + 0.15) / 0.92).powi(2)).max(0.0).sqrt() * 1.04
                    };
                    if profile_half_h <= 0.01 {
                        continue;
                    }
                    let abs_ny = (ny_base / profile_half_h).abs();
                    if abs_ny >= 1.08 {
                        continue;
                    }
                    let warp = (sample_periodic(&n_med, 32, x as f32 * 0.12, y as f32 * 0.22) - 0.5) * 0.09;
                    let env = 1.0 - smoothstep(0.84 + warp, 1.01 + warp, abs_ny);
                    let mut alpha = env;
                    if nx < -0.18 {
                        let heel = smoothstep(-0.18, -0.88, nx);
                        let mut strand = 0.0f32;
                        let mut reach = 0.85f32;
                        for i in 0..num_strands {
                            let d = (ny_base - s_y[i]).abs() / s_w[i];
                            if d < 1.0 {
                                let v = 1.0 - d * d;
                                if v > strand {
                                    strand = v;
                                    reach = s_reach[i];
                                }
                            }
                        }
                        let heel_cut = 1.0 - smoothstep(reach * 0.75, reach * 1.02, -nx);
                        let fine = sample_periodic(&n_fine, 64, x as f32 * 0.22, y as f32 * 0.54);
                        let split = smoothstep(0.14 + heel * 0.26, 0.56, strand * 0.75 + fine * 0.25);
                        alpha = env * (1.0 - heel * 0.85 + heel * 0.85 * split * heel_cut);
                    }
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "pro:soft-tapered-liner" | "pro:soft-tapered-liner-256" => {
            let mut rng = Sfc32::new(0x0002_1A01);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.45;
            let ry = size as f32 * 0.42;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let nx = dx / rx;
                    let taper = 1.0 - nx.max(0.0) * 0.14;
                    let ny = dy / (ry * taper);
                    let r = nx.hypot(ny);
                    if r >= 1.0 {
                        continue;
                    }
                    let mut a = 1.0 - smoothstep(0.74, 0.995, r);
                    if r > 0.68 {
                        let rim = smoothstep(0.68, 0.98, r);
                        let tooth = sample_periodic(&n_fine, 64, x as f32 * 0.36, y as f32 * 0.36);
                        a *= 1.0 - rim * 0.14 * (1.0 - tooth);
                    }
                    if a > 0.004 {
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "pro:watercolor-wash" | "pro:watercolor-wash-256" | "tip:atmospheric-grain-256" => {
            let mut rng = Sfc32::new(0x7A7E_2C01);
            let n_med = make_periodic_grid(24, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let r_max = size as f32 * 0.46;
            for y in 0..size {
                let dy = (y as f32 - half + 0.5) / r_max;
                let row = y * size;
                for x in 0..size {
                    let dx = (x as f32 - half + 0.5) / r_max;
                    let r = dx.hypot(dy);
                    if r >= 1.04 {
                        continue;
                    }
                    let cloud = sample_periodic(&n_med, 24, x as f32 * 0.12, y as f32 * 0.12);
                    let fine = sample_periodic(&n_fine, 64, x as f32 * 0.28, y as f32 * 0.28);
                    let warp = (cloud - 0.5) * 0.26;
                    let a = (1.0 - smoothstep(0.25 + warp, 0.98 + warp, r)) * (0.62 + 0.38 * fine);
                    if a > 0.004 {
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "pro:luminous-bloom" | "pro:luminous-bloom-256" => {
            let r_max = size as f32 * 0.48;
            for y in 0..size {
                let dy = (y as f32 - half + 0.5) / r_max;
                let row = y * size;
                for x in 0..size {
                    let dx = (x as f32 - half + 0.5) / r_max;
                    let r = dx.hypot(dy);
                    if r >= 1.0 {
                        continue;
                    }
                    let a = (1.0 - r).powf(2.4);
                    if a > 0.004 {
                        write_r8_pixel(&mut r8, row + x, a);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        // =====================================================================
        // PRO & BLENDER COLLECTION TIPS (256×256) — 1:1 mirrors of
        // `src/utils/proceduralBrushTips.ts` (15 new families + 7 parity tips)
        // =====================================================================
        "tip:chisel-marker-256" => {
            let mut rng = Sfc32::new_ts(0x0002_0A1C);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.44;
            let ry = size as f32 * 0.19;
            let tan_bevel = (22.0f32 * std::f32::consts::PI / 180.0).tan();
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let sx = dx - dy * tan_bevel;
                    let tooth =
                        (sample_periodic(&n_med, 32, x as f32 * 0.22, y as f32 * 0.22) - 0.5)
                            * 0.022;
                    let nx = sx.abs() / (rx * (1.0 + tooth));
                    let ny = dy.abs() / (ry * (1.0 + tooth * 0.8));
                    let d = (nx.powf(8.0) + ny.powf(8.0)).powf(1.0 / 8.0);
                    if d >= 1.03 {
                        continue;
                    }
                    let env = 1.0 - smoothstep(0.91, 1.01, d);
                    let felt_micro =
                        0.91 + 0.09 * sample_periodic(&n_fine, 64, x as f32 * 0.45, y as f32 * 0.35);
                    let alpha = env * felt_micro;
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:ink-rough-nib-256" => {
            let mut rng = Sfc32::new_ts(0x0002_1B3E);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.41;
            let ry = size as f32 * 0.35;
            let notches: [(f32, f32, f32); 6] = [
                (-2.45, 0.28, 0.22),
                (-1.15, 0.24, 0.19),
                (-0.28, 0.20, -0.11),
                (0.62, 0.26, 0.23),
                (1.72, 0.22, 0.18),
                (2.68, 0.25, 0.20),
            ];
            let pi = std::f32::consts::PI;
            let tau = std::f32::consts::TAU;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let ny = dy / ry;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let taper = 1.0 - 0.12 * clamp01(dx / rx);
                    let nx = dx / rx;
                    let dist = nx.hypot(ny / taper);
                    if dist > 1.28 {
                        continue;
                    }
                    let angle = ny.atan2(nx);
                    let poly = (angle * 3.0 - 0.5).cos() * 0.065
                        + (angle * 5.0 + 0.8).sin() * 0.055
                        + (angle * 7.0 - 1.2).cos() * 0.035;
                    let mut notch_delta = 0.0f32;
                    for &(n_ang, n_width, n_depth) in &notches {
                        let raw_da = angle - n_ang;
                        let da = if raw_da.is_finite() {
                            (raw_da + pi).rem_euclid(tau) - pi
                        } else {
                            0.0
                        };
                        let g = (-(da * da) / (2.0 * n_width * n_width)).exp();
                        notch_delta -= g * n_depth;
                    }
                    let warp =
                        (sample_periodic(&n_coarse, 16, x as f32 * 0.075, y as f32 * 0.075) - 0.5)
                            * 0.14
                            + (sample_periodic(&n_med, 32, x as f32 * 0.19, y as f32 * 0.19) - 0.5)
                                * 0.08;
                    let radius = 0.94 + poly + notch_delta + warp;
                    let env = 1.0 - smoothstep(radius - 0.085, radius + 0.025, dist);
                    if env <= 0.004 {
                        continue;
                    }
                    let paper_pore =
                        0.86 + 0.14 * sample_periodic(&n_fine, 64, x as f32 * 0.34, y as f32 * 0.34);
                    write_r8_pixel(&mut r8, row + x, env * paper_pore);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:clean-liner-drop-256" => {
            let scale_x = size as f32 * 0.45;
            let scale_y = size as f32 * 0.33;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let uy = dy.abs() / scale_y;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let ux = (dx + size as f32 * 0.04) / scale_x;
                    if !(-0.84..=1.04).contains(&ux) {
                        continue;
                    }
                    let half_w = if ux <= 0.0 {
                        let t = ux / 0.82;
                        (1.0 - t * t).max(0.0).sqrt()
                    } else {
                        let t = clamp01(ux);
                        (1.0 - t).powf(1.48) * (1.0 + 0.28 * t)
                    };
                    let tip_cap = if ux > 0.94 {
                        1.0 - smoothstep(0.94, 1.01, ux)
                    } else {
                        1.0
                    };
                    let effective_w = half_w.max(0.025);
                    let norm_y = uy / effective_w;
                    if norm_y >= 1.15 {
                        continue;
                    }
                    let aa_band = (2.2 / (effective_w * scale_y).max(3.0)).max(0.055);
                    let edge_y = 1.0 - smoothstep(1.0 - aa_band, 1.0 + aa_band * 0.25, norm_y);
                    let heel_edge = if ux < -0.76 {
                        smoothstep(-0.83, -0.75, ux)
                    } else {
                        1.0
                    };
                    let alpha = edge_y * tip_cap * heel_edge;
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:academic-charcoal-stick-256" => {
            let mut rng = Sfc32::new_ts(0x0002_2C49);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let domes = make_cellular_dome_field_ts(128, 36, &mut rng);
            let rx = size as f32 * 0.455;
            let ry = size as f32 * 0.215;
            let crumbs: [(f32, f32, f32, f32, f32, f32); 5] = [
                (half - rx * 0.56, half - ry * 1.48, 6.4, 4.8, -0.35, 0.88),
                (half + rx * 0.18, half - ry * 1.56, 5.8, 4.6, 0.28, 0.84),
                (half + rx * 0.68, half - ry * 1.38, 5.5, 5.0, -0.52, 0.82),
                (half - rx * 0.32, half + ry * 1.50, 6.8, 4.9, 0.42, 0.86),
                (half + rx * 0.48, half + ry * 1.44, 5.6, 4.5, -0.22, 0.80),
            ];
            let inv_size = 1.0 / size as f32;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let xf = x as f32;
                    let yf = y as f32;
                    let end_jag = (sample_periodic(&n_coarse, 16, xf * 0.05, yf * 0.14) - 0.5)
                        * 0.18
                        + (sample_periodic(&n_med, 32, xf * 0.11, yf * 0.26) - 0.5) * 0.09;
                    let rim_chip = (sample_periodic(&n_coarse, 16, xf * 0.12, yf * 0.06) - 0.5)
                        * 0.20
                        + (sample_periodic(&n_med, 32, xf * 0.24, yf * 0.16) - 0.5) * 0.11;
                    let nx = dx.abs() / (rx * (1.0 + end_jag));
                    let ny = dy.abs() / (ry * (1.0 + rim_chip));
                    let d = (nx.powf(6.0) + ny.powf(6.0)).powf(1.0 / 6.0);

                    let mut alpha = 0.0f32;
                    if d < 1.06 {
                        let env = 1.0 - smoothstep(0.84, 1.03, d);
                        let dome = sample_field_bilinear(&domes, 128, xf * inv_size, yf * inv_size);
                        let diag_u = (xf * 0.65 + yf * 0.76) * 0.09;
                        let diag_v = (-xf * 0.76 + yf * 0.65) * 0.035;
                        let fissure_raw = sample_periodic(&n_med, 32, diag_u, diag_v);
                        let fissure = smoothstep(0.18, 0.34, fissure_raw);
                        let carbon_grain = sample_periodic(&n_fine, 64, xf * 0.36, yf * 0.36);

                        let mineral = dome * 0.44 + carbon_grain * 0.34 + fissure * 0.22;
                        let edge_dry = smoothstep(0.55, 1.0, d) * 0.28;
                        let body = smoothstep(0.08 + edge_dry, 0.36 + edge_dry, mineral);
                        let core_support = (1.0 - smoothstep(0.72, 0.96, d)) * 0.68;
                        alpha = env
                            * (core_support * (0.65 + 0.35 * fissure))
                                .max(body * (0.76 + 0.24 * dome));
                    }

                    for &(cx, cy, crx, cry, crot, cstr) in &crumbs {
                        let cdx = xf - cx;
                        let cdy = yf - cy;
                        if cdx.abs() > 10.0 || cdy.abs() > 10.0 {
                            continue;
                        }
                        let (sn, cs) = crot.sin_cos();
                        let lx = (cdx * cs + cdy * sn) / crx;
                        let ly = (-cdx * sn + cdy * cs) / cry;
                        let cd = lx.hypot(ly);
                        if cd < 1.15 {
                            let c_noise =
                                (sample_periodic(&n_med, 32, xf * 0.3, yf * 0.3) - 0.5) * 0.28;
                            let ca = (1.0 - smoothstep(0.68 + c_noise, 1.02 + c_noise, cd)) * cstr;
                            if ca > alpha {
                                alpha = ca;
                            }
                        }
                    }

                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:dry-chalk-wedge-256" => {
            let mut rng = Sfc32::new_ts(0x0002_3D5A);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let domes = make_cellular_dome_field_ts(128, 40, &mut rng);
            let rx = size as f32 * 0.44;
            let ry = size as f32 * 0.30;
            let (sin35, cos35) = (35.0f32 * std::f32::consts::PI / 180.0).sin_cos();
            let inv_size = 1.0 / size as f32;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let xf = x as f32;
                    let yf = y as f32;
                    let serrate = (sample_periodic(&n_coarse, 16, xf * 0.08, yf * 0.08) - 0.5)
                        * 0.13
                        + (sample_periodic(&n_med, 32, xf * 0.22, yf * 0.22) - 0.5) * 0.08;
                    let nx = dx.abs() / (rx * (1.0 + serrate));
                    let ny = dy.abs() / (ry * (1.0 + serrate * 0.9));
                    let rect_d = (nx.powf(5.5) + ny.powf(5.5)).powf(1.0 / 5.5);
                    let bevel_proj =
                        (dx * sin35 - dy * cos35) / (size as f32 * 0.24 * (1.0 + serrate * 0.6));
                    let d = rect_d.max(bevel_proj);
                    if d >= 1.05 {
                        continue;
                    }
                    let env = 1.0 - smoothstep(0.84, 1.02, d);
                    let dome = sample_field_bilinear(&domes, 128, xf * inv_size, yf * inv_size);
                    let chalk_dust = sample_periodic(&n_fine, 64, xf * 0.34, yf * 0.34);
                    let drag = sample_periodic(&n_med, 32, xf * 0.06, yf * 0.24);
                    let mineral = dome * 0.45 + drag * 0.25 + chalk_dust * 0.30;
                    let rim_wear = smoothstep(0.58, 1.0, d) * 0.26;
                    let chalk_mask = smoothstep(0.06 + rim_wear, 0.32 + rim_wear, mineral);
                    let core = (1.0 - smoothstep(0.68, 0.95, d)) * 0.86;
                    let alpha = env * core.max(chalk_mask * (0.85 + 0.15 * dome));
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:silky-graphite-tip-256" => {
            let mut rng = Sfc32::new_ts(0x0002_4E6B);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.43;
            let ry = size as f32 * 0.30;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let xf = x as f32;
                    let yf = y as f32;
                    let tooth = (sample_periodic(&n_coarse, 16, xf * 0.09, yf * 0.09) - 0.5) * 0.10
                        + (sample_periodic(&n_med, 32, xf * 0.24, yf * 0.24) - 0.5) * 0.06;
                    let ux = dx / (rx * (1.0 + tooth));
                    let uy = dy / (ry * (1.0 + tooth));
                    if !(-1.06..=1.06).contains(&ux) || uy.abs() > 1.15 {
                        continue;
                    }
                    let (top_limit, bot_limit) = if ux < -0.20 {
                        let back_t = clamp01((-ux - 0.20) / 0.78);
                        let heel = (1.0 - back_t * back_t * 0.96).max(0.0).sqrt();
                        (0.88 * heel, 0.94 * heel)
                    } else {
                        let fwd_t = clamp01((ux + 0.20) / 1.16);
                        (
                            (0.88 * (1.0 - fwd_t * 0.93)).max(0.05),
                            (0.94 * (1.0 - fwd_t * 0.92).powf(0.72)).max(0.05),
                        )
                    };
                    let norm_y = if uy < 0.0 {
                        -uy / top_limit
                    } else {
                        uy / bot_limit
                    };
                    let end_cap = if ux > 0.82 {
                        (ux - 0.82) / 0.16
                    } else if ux < -0.84 {
                        (-ux - 0.84) / 0.15
                    } else {
                        0.0
                    };
                    let d = norm_y.max(end_cap);
                    if d >= 1.06 {
                        continue;
                    }
                    let env = 1.0 - smoothstep(0.76, 1.02, d);
                    let stria = sample_periodic(
                        &n_med,
                        32,
                        (xf * 0.82 - yf * 0.57) * 0.08,
                        (xf * 0.57 + yf * 0.82) * 0.26,
                    );
                    let micro = sample_periodic(&n_fine, 64, xf * 0.38, yf * 0.38);
                    let tooth_mix = 0.72 + 0.18 * stria + 0.10 * micro;
                    let rim_break = 1.0 - smoothstep(0.65, 1.0, d) * (0.28 * (1.0 - micro));
                    let alpha = env * tooth_mix * rim_break;
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:clay-strip-planar-256" => {
            let mut rng = Sfc32::new_ts(0x0002_5F7C);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.46;
            let ry = size as f32 * 0.27;
            let pi = std::f32::consts::PI;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let xf = x as f32;
                    let yf = y as f32;
                    let micro_warp =
                        (sample_periodic(&n_med, 32, xf * 0.12, yf * 0.18) - 0.5) * 0.032;
                    let nx = dx.abs() / (rx * (1.0 + micro_warp));
                    let ny = dy.abs() / (ry * (1.0 + micro_warp));
                    let rect_d = (nx.powf(6.5) + ny.powf(6.5)).powf(1.0 / 6.5);
                    let chamfer_d = (nx * 0.72 + ny * 0.72) / 1.18;
                    let d = rect_d.max(chamfer_d);
                    if d >= 1.04 {
                        continue;
                    }
                    let env = 1.0 - smoothstep(0.88, 1.01, d);
                    let rib_wave = 0.5 + 0.5 * ((dy / ry) * pi * 7.0).cos();
                    let clay_tooth = sample_periodic(&n_fine, 64, xf * 0.24, yf * 0.42);
                    let surface = 0.84 + 0.10 * rib_wave + 0.06 * clay_tooth;
                    let alpha = env * surface;
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:half-hard-wedge-256" => {
            let mut rng = Sfc32::new_ts(0x0002_608D);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.45;
            let ry = size as f32 * 0.40;
            let pi = std::f32::consts::PI;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let ux = dx / rx;
                    if ux.abs() >= 1.02 {
                        continue;
                    }
                    let arch = (1.0 - ux * ux).max(0.0).sqrt();
                    let y_top = -ry * (0.64 * arch + 0.12 * (1.0 - ux * ux));
                    let scallop = 0.16 * (ux * pi * 5.0 + 0.35).sin()
                        + 0.08 * (ux * pi * 3.0 - 0.4).cos();
                    let y_bot = ry * (0.72 * arch * (0.86 + scallop) + 0.08 * arch);
                    let span = (y_bot - y_top).max(4.0);
                    if dy < y_top - 3.5 || dy > y_bot + 4.0 {
                        continue;
                    }
                    let hard_top = smoothstep(-0.5, 3.0, dy - y_top);
                    let x_cap = 1.0 - smoothstep(0.90, 1.0, ux.abs());
                    let t = clamp01((dy - y_top) / span);
                    let soft_ramp = (1.0 - t).powf(1.35) * 0.77 + 0.23;
                    let bot_feather = 1.0 - smoothstep(0.86, 1.03, (dy - y_top) / span);
                    let xf = x as f32;
                    let yf = y as f32;
                    let bristle_streak =
                        0.88 + 0.12 * sample_periodic(&n_fine, 64, xf * 0.42, yf * 0.15);
                    let soft_grain =
                        0.92 + 0.08 * sample_periodic(&n_med, 32, xf * 0.16, yf * 0.16);
                    let alpha =
                        hard_top * x_cap * soft_ramp * bot_feather * bristle_streak * soft_grain;
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:craggy-rock-256-v0" | "tip:craggy-rock-256-v1" | "tip:craggy-rock-256-v2" => {
            let v: usize = match key {
                "tip:craggy-rock-256-v0" => 0,
                "tip:craggy-rock-256-v1" => 1,
                _ => 2,
            };
            let mut rng = Sfc32::new_ts(0x0002_719E + (v as u32) * 0x1357);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let domes = make_cellular_dome_field_ts(128, 14 + v * 3, &mut rng);
            let inv_size = 1.0 / size as f32;
            let pi = std::f32::consts::PI;
            let tau = std::f32::consts::TAU;
            let verts_v0: &[(f32, f32)] = &[
                (-pi, 0.72),
                (-2.55, 0.92),
                (-1.95, 0.56),
                (-1.32, 0.84),
                (-0.68, 0.62),
                (-0.12, 0.95),
                (0.48, 0.70),
                (1.15, 0.88),
                (1.82, 0.52),
                (2.45, 0.82),
            ];
            let verts_v1: &[(f32, f32)] = &[
                (-pi, 0.84),
                (-2.42, 0.54),
                (-1.78, 0.90),
                (-1.08, 0.68),
                (-0.45, 0.94),
                (0.18, 0.58),
                (0.86, 0.91),
                (1.58, 0.64),
                (2.28, 0.86),
            ];
            let verts_v2: &[(f32, f32)] = &[
                (-pi, 0.64),
                (-2.62, 0.88),
                (-2.02, 0.74),
                (-1.44, 0.94),
                (-0.78, 0.50),
                (-0.08, 0.88),
                (0.58, 0.78),
                (1.26, 0.54),
                (1.96, 0.92),
                (2.58, 0.68),
            ];
            let verts = match v {
                0 => verts_v0,
                1 => verts_v1,
                _ => verts_v2,
            };
            let max_r = size as f32 * 0.45;
            let aspect_y = match v {
                0 => 0.78f32,
                1 => 0.86f32,
                _ => 0.74f32,
            };
            let poly_radius_at = |ang: f32| -> f32 {
                let n = verts.len();
                for i in 0..n {
                    let (a0, r0) = verts[i];
                    let (a1, r1) = if i + 1 < n {
                        verts[i + 1]
                    } else {
                        (verts[0].0 + tau, verts[0].1)
                    };
                    let mut a = ang;
                    if a < a0 {
                        a += tau;
                    }
                    if a >= a0 && a <= a1 {
                        let t = (a - a0) / (a1 - a0).max(1e-5);
                        return r0 + (r1 - r0) * t;
                    }
                }
                verts[0].1
            };
            for y in 0..size {
                let dy = (y as f32 - half + 0.5) / aspect_y;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let dist = dx.hypot(dy) / max_r;
                    if dist > 1.05 {
                        continue;
                    }
                    let xf = x as f32;
                    let yf = y as f32;
                    let ang = dy.atan2(dx);
                    let facet_noise =
                        (sample_periodic(&n_coarse, 16, xf * 0.08, yf * 0.08) - 0.5) * 0.08;
                    let limit = poly_radius_at(ang) + facet_noise;
                    if dist > limit + 0.04 {
                        continue;
                    }
                    let env = 1.0 - smoothstep(limit - 0.045, limit + 0.015, dist);
                    let voronoi = sample_field_bilinear(&domes, 128, xf * inv_size, yf * inv_size);
                    let strata = sample_periodic(
                        &n_med,
                        32,
                        (xf * 0.78 + yf * 0.62) * 0.05,
                        (-xf * 0.62 + yf * 0.78) * 0.16,
                    );
                    let ledge_step = (voronoi * 4.0).floor() / 4.0;
                    let rock_body = 0.66 + 0.22 * ledge_step + 0.12 * strata;
                    let crack =
                        smoothstep(0.12, 0.28, voronoi + (1.0 - dist / limit.max(0.1)) * 0.45);
                    let alpha = env * rock_body * (0.55 + 0.45 * crack);
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:solar-mist-cloud-256-v0"
        | "tip:solar-mist-cloud-256-v1"
        | "tip:solar-mist-cloud-256-v2" => {
            let v: usize = match key {
                "tip:solar-mist-cloud-256-v0" => 0,
                "tip:solar-mist-cloud-256-v1" => 1,
                _ => 2,
            };
            let mut rng = Sfc32::new_ts(0x0002_82AF + (v as u32) * 0x2468);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let lobes_all: [[(f32, f32, f32, f32, f32); 6]; 3] = [
                [
                    (-0.42, 0.14, 0.36, 0.26, 0.82),
                    (-0.14, -0.22, 0.34, 0.30, 0.95),
                    (0.24, -0.10, 0.38, 0.28, 0.90),
                    (0.52, 0.16, 0.30, 0.22, 0.78),
                    (0.04, 0.22, 0.42, 0.24, 0.88),
                    (-0.56, -0.06, 0.24, 0.20, 0.72),
                ],
                [
                    (-0.48, -0.16, 0.32, 0.24, 0.80),
                    (-0.06, -0.28, 0.36, 0.28, 0.94),
                    (0.36, -0.18, 0.30, 0.26, 0.84),
                    (0.46, 0.20, 0.34, 0.22, 0.82),
                    (-0.20, 0.20, 0.38, 0.25, 0.90),
                    (0.12, 0.04, 0.32, 0.28, 0.96),
                ],
                [
                    (-0.46, 0.20, 0.34, 0.24, 0.84),
                    (-0.24, -0.18, 0.30, 0.28, 0.88),
                    (0.14, -0.24, 0.38, 0.26, 0.92),
                    (0.50, -0.02, 0.30, 0.24, 0.80),
                    (0.26, 0.24, 0.34, 0.22, 0.82),
                    (-0.02, 0.10, 0.34, 0.26, 0.94),
                ],
            ];
            let lobes = &lobes_all[v];
            let rad_scale = size as f32 * 0.46;
            for y in 0..size {
                let ny = (y as f32 - half + 0.5) / rad_scale;
                let row = y * size;
                for x in 0..size {
                    let nx = (x as f32 - half + 0.5) / rad_scale;
                    let xf = x as f32;
                    let yf = y as f32;
                    let w1 = sample_periodic(&n_coarse, 16, xf * 0.045, yf * 0.045) - 0.5;
                    let w2 = sample_periodic(&n_med, 32, xf * 0.10, yf * 0.10) - 0.5;
                    let wx = nx + w1 * 0.14 + w2 * 0.05;
                    let wy = ny + w2 * 0.12 - w1 * 0.06;

                    let mut min_d = 99.0f32;
                    let mut peak_val = 0.0f32;
                    for &(lcx, lcy, lrx, lry, lw) in lobes {
                        let d = ((wx - lcx) / lrx).hypot((wy - lcy) / lry);
                        if d < min_d {
                            min_d = d;
                        }
                        if d < 1.06 {
                            let core_glow = (-d * d * 2.1).exp() * 0.72;
                            let puff_skirt = (1.0 - smoothstep(0.76, 1.03, d)) * 0.28;
                            let v_lobe = (core_glow + puff_skirt) * lw;
                            if v_lobe > peak_val {
                                peak_val = v_lobe;
                            }
                        }
                    }
                    if peak_val <= 0.004 || min_d >= 1.06 {
                        continue;
                    }
                    let wisp_noise = 0.84 + 0.16 * (0.65 * (w1 + 0.5) + 0.35 * (w2 + 0.5));
                    let alpha = clamp01(peak_val * wisp_noise);
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:ember-spatter-256-v0"
        | "tip:ember-spatter-256-v1"
        | "tip:ember-spatter-256-v2" => {
            let v: usize = match key {
                "tip:ember-spatter-256-v0" => 0,
                "tip:ember-spatter-256-v1" => 1,
                _ => 2,
            };
            let mut rng = Sfc32::new_ts(0x0002_93B0 + (v as u32) * 0x3579);
            let n_med = make_periodic_grid(32, &mut rng);
            let anchor_sets: [[(f32, f32, f32, f32, f32); 6]; 3] = [
                [
                    (-0.36, -0.28, 10.8, 8.6, 0.32),
                    (0.12, -0.34, 8.2, 6.8, -0.45),
                    (0.44, -0.06, 11.4, 8.2, 0.18),
                    (-0.08, 0.08, 9.6, 8.4, -0.25),
                    (-0.44, 0.30, 8.0, 6.8, 0.62),
                    (0.26, 0.36, 9.2, 7.2, -0.38),
                ],
                [
                    (-0.42, -0.12, 10.2, 7.8, -0.28),
                    (-0.04, -0.38, 11.2, 8.4, 0.42),
                    (0.38, -0.24, 8.4, 7.0, 0.15),
                    (0.14, 0.12, 10.0, 8.2, -0.52),
                    (-0.24, 0.38, 8.8, 7.2, 0.24),
                    (0.46, 0.28, 7.8, 6.8, -0.18),
                ],
                [
                    (-0.28, -0.36, 9.8, 7.6, 0.50),
                    (0.24, -0.28, 11.0, 8.6, -0.22),
                    (-0.46, 0.06, 8.6, 7.0, 0.12),
                    (0.02, -0.02, 9.4, 7.8, -0.44),
                    (0.42, 0.14, 8.2, 6.8, 0.36),
                    (-0.12, 0.38, 10.4, 8.0, -0.30),
                ],
            ];
            let span = size as f32 * 0.43;
            let mut drops: Vec<(f32, f32, f32, f32, f32, f32)> = Vec::with_capacity(28);
            for (i, &(ax, ay, rx, ry, rot)) in anchor_sets[v].iter().enumerate() {
                let cx = half + ax * span;
                let cy = half + ay * span;
                drops.push((cx, cy, rx, ry, rot, 0.90 + rng.next_f32() * 0.10));
                if i < 3 {
                    let tail_dir = rot + (rng.next_f32() - 0.5) * 0.3;
                    let (sn, cs) = tail_dir.sin_cos();
                    drops.push((
                        cx + cs * (rx * 1.15),
                        cy + sn * (rx * 1.15),
                        rx * 0.95,
                        ry * 0.42,
                        tail_dir,
                        0.78 + rng.next_f32() * 0.16,
                    ));
                }
            }
            let tau = std::f32::consts::TAU;
            let pi = std::f32::consts::PI;
            for _ in 0..16 {
                let ang = rng.next_f32() * tau;
                let dist = (0.14 + rng.next_f32().sqrt() * 0.78) * span;
                let r = 2.6 + rng.next_f32() * 3.8;
                let (sn, cs) = ang.sin_cos();
                drops.push((
                    half + cs * dist,
                    half + sn * dist,
                    r * (0.9 + rng.next_f32() * 0.45),
                    r * (0.75 + rng.next_f32() * 0.3),
                    rng.next_f32() * pi,
                    0.56 + rng.next_f32() * 0.38,
                ));
            }
            for y in 0..size {
                let yf = y as f32;
                let row = y * size;
                for x in 0..size {
                    let xf = x as f32;
                    let mut accum = 0.0f32;
                    for &(dcx, dcy, drx, dry, drot, dalpha) in &drops {
                        let dx = xf - dcx;
                        let dy = yf - dcy;
                        let bound = drx.max(dry) * 1.25;
                        if dx.abs() > bound || dy.abs() > bound {
                            continue;
                        }
                        let (sn, cs) = drot.sin_cos();
                        let lx = (dx * cs + dy * sn) / drx;
                        let ly = (-dx * sn + dy * cs) / dry;
                        let d = lx.hypot(ly);
                        if d < 1.12 {
                            let wobble =
                                (sample_periodic(&n_med, 32, xf * 0.25, yf * 0.25) - 0.5) * 0.18;
                            let a =
                                (1.0 - smoothstep(0.62 + wobble, 1.02 + wobble, d)) * dalpha;
                            if a > accum {
                                accum = a;
                            }
                        }
                    }
                    if accum > 0.004 {
                        write_r8_pixel(&mut r8, row + x, accum);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:velvet-airbrush-256" => {
            let mut rng = Sfc32::new_ts(0x0002_A4C1);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let base_r = size as f32 * 0.45;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let dist = dx.hypot(dy) / base_r;
                    if dist >= 1.06 {
                        continue;
                    }
                    let xf = x as f32;
                    let yf = y as f32;
                    let ang = dy.atan2(dx);
                    let lobe_r = 0.74
                        + 0.165 * (ang * 5.0 + 0.45).sin()
                        + 0.075 * (ang * 3.0 - 0.85).cos()
                        + 0.055 * (ang * 2.0 + 1.15).sin();
                    let soft_warp =
                        (sample_periodic(&n_coarse, 16, xf * 0.05, yf * 0.05) - 0.5) * 0.07;
                    let eff_r = lobe_r + soft_warp;
                    let nd = dist / eff_r.max(0.2);
                    if nd >= 1.05 {
                        continue;
                    }
                    let core = (-nd * nd * 2.55).exp() * 0.76;
                    let velvet_skirt = (1.0 - smoothstep(0.80, 1.03, nd)) * 0.24;
                    let micro_grain =
                        0.94 + 0.06 * sample_periodic(&n_fine, 64, xf * 0.35, yf * 0.35);
                    let alpha = clamp01((core + velvet_skirt) * micro_grain);
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:feathered-wing-mop-256" => {
            let mut rng = Sfc32::new_ts(0x0002_B5D2);
            let n_fine = make_periodic_grid(64, &mut rng);
            let pivot_x = half - size as f32 * 0.38;
            let pivot_y = half;
            let max_len = size as f32 * 0.82;
            let wisps: [(f32, f32, f32, f32); 8] = [
                (-0.74, 0.76, 0.062, 0.78),
                (-0.52, 0.88, 0.066, 0.86),
                (-0.31, 0.96, 0.068, 0.92),
                (-0.11, 1.00, 0.072, 0.96),
                (0.10, 0.99, 0.070, 0.95),
                (0.30, 0.94, 0.068, 0.90),
                (0.51, 0.85, 0.064, 0.84),
                (0.73, 0.74, 0.060, 0.76),
            ];
            for y in 0..size {
                let dy = y as f32 - pivot_y + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - pivot_x + 0.5;
                    let nr = dx.hypot(dy) / max_len;
                    if nr > 1.04 {
                        continue;
                    }
                    let mut accum = 0.0f32;
                    let heel_d = ((dx - 16.0) / 28.0).hypot(dy / 22.0);
                    if heel_d < 1.05 {
                        accum = accum.max((1.0 - smoothstep(0.55, 1.02, heel_d)) * 0.86);
                    }
                    if dx > -10.0 {
                        let ang = dy.atan2(dx);
                        for &(w_ang, w_len, w_half_ang, w_str) in &wisps {
                            let da = (ang - w_ang).abs();
                            let len_t = clamp01(nr / w_len);
                            let local_ang_w = w_half_ang * (1.15 - 0.55 * len_t);
                            if da > local_ang_w * 1.35 || nr > w_len * 1.03 {
                                continue;
                            }
                            let radial_env = smoothstep(0.04, 0.16, nr)
                                * (1.0 - smoothstep(w_len * 0.58, w_len * 1.02, nr));
                            let ang_env =
                                1.0 - smoothstep(local_ang_w * 0.42, local_ang_w * 1.25, da);
                            let plume_val = radial_env * ang_env * w_str;
                            if plume_val > accum {
                                accum = plume_val;
                            }
                        }
                    }
                    if accum > 0.004 {
                        let silky = 0.88
                            + 0.12
                                * sample_periodic(&n_fine, 64, x as f32 * 0.24, y as f32 * 0.45);
                        write_r8_pixel(&mut r8, row + x, clamp01(accum * silky));
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:gilded-trowel-knife-256" => {
            let mut rng = Sfc32::new_ts(0x0002_C6E3);
            let n_fine = make_periodic_grid(64, &mut rng);
            let scale_x = size as f32 * 0.46;
            let scale_y = size as f32 * 0.34;
            let shoulder_x = -0.24f32;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let uy = dy.abs() / scale_y;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let ux = dx / scale_x;
                    if !(-0.92..=1.02).contains(&ux) {
                        continue;
                    }
                    let half_w = if ux < shoulder_x {
                        let t = clamp01((shoulder_x - ux) / (shoulder_x - -0.88));
                        0.20 + 0.80 * (1.0 - t).powf(0.82)
                    } else {
                        let t = clamp01((ux - shoulder_x) / (0.96 - shoulder_x));
                        (1.0 - t).powf(1.08)
                    };
                    let effective_w = half_w.max(0.022);
                    let norm_y = uy / effective_w;
                    if norm_y >= 1.15 {
                        continue;
                    }
                    let aa_band = (2.0 / (effective_w * scale_y).max(3.0)).max(0.045);
                    let y_env = 1.0 - smoothstep(1.0 - aa_band, 1.0 + aa_band * 0.25, norm_y);
                    let back_cap = if ux < -0.82 {
                        smoothstep(-0.90, -0.82, ux)
                    } else {
                        1.0
                    };
                    let front_cap = if ux > 0.90 {
                        1.0 - smoothstep(0.90, 0.98, ux)
                    } else {
                        1.0
                    };
                    let edge_ridge = 0.88 + 0.12 * smoothstep(0.55, 0.94, norm_y);
                    let micro_steel = 0.94
                        + 0.06 * sample_periodic(&n_fine, 64, x as f32 * 0.18, y as f32 * 0.55);
                    let alpha = y_env * back_cap * front_cap * edge_ridge * micro_steel;
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:tortillon-stump-256" => {
            let mut rng = Sfc32::new_ts(0x0002_D7F4);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let (sn, cs) = (-35.0f32 * std::f32::consts::PI / 180.0).sin_cos();
            let len_scale = size as f32 * 0.45;
            let wid_scale = size as f32 * 0.22;
            let pi = std::f32::consts::PI;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let lx = (dx * cs + dy * sn) / len_scale;
                    let ly = (-dx * sn + dy * cs) / wid_scale;
                    if !(-0.96..=1.00).contains(&lx) || ly.abs() > 1.25 {
                        continue;
                    }
                    let xf = x as f32;
                    let yf = y as f32;
                    let paper_edge =
                        (sample_periodic(&n_med, 32, xf * 0.18, yf * 0.18) - 0.5) * 0.08;
                    let half_w = if lx < 0.05 {
                        let back_cap = if lx < -0.72 {
                            (1.0 - ((-lx - 0.72) / 0.20).powi(2)).max(0.05).sqrt()
                        } else {
                            1.0
                        };
                        (0.94 + 0.06 * lx) * back_cap
                    } else {
                        let t = clamp01((lx - 0.05) / 0.89);
                        (0.94 * (1.0 - t * 0.86)).max(0.08)
                    };
                    let norm_y = ly.abs() / (half_w * (1.0 + paper_edge));
                    let back_env = if lx < -0.82 {
                        smoothstep(-0.92, -0.82, lx)
                    } else {
                        1.0
                    };
                    let tip_bevel = 1.0 - smoothstep(0.84, 0.96, lx + ly * 0.14);
                    let side_env = 1.0 - smoothstep(0.76, 1.04, norm_y);
                    let env = side_env * back_env * tip_bevel;
                    if env <= 0.004 {
                        continue;
                    }
                    let spiral = 0.5 + 0.5 * ((lx * 9.5 + ly * 2.2) * pi).sin();
                    let fiber = sample_periodic(&n_fine, 64, xf * 0.34, yf * 0.34);
                    let body = 0.78 + 0.09 * spiral + 0.13 * fiber;
                    write_r8_pixel(&mut r8, row + x, env * body);
                }
            }
            Some((size as u32, size as u32, r8))
        }
        // =====================================================================
        // SECTION 2B PARITY MIRRORS (7 existing TS tip families -> 10 keys)
        // =====================================================================
        "tip:oil-flat-alla-prima-256" => {
            let mut rng = Sfc32::new_ts(0x0008_1A1F);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let rx = size as f32 * 0.44;
            let ry = size as f32 * 0.34;
            const NUM_FIBERS: usize = 44;
            let mut fiber_x = [0.0f32; NUM_FIBERS];
            let mut fiber_w = [0.0f32; NUM_FIBERS];
            let mut fiber_len = [0.0f32; NUM_FIBERS];
            let mut fiber_amp = [0.0f32; NUM_FIBERS];
            for i in 0..NUM_FIBERS {
                let u = (i as f32 + 0.5) / NUM_FIBERS as f32;
                fiber_x[i] = half - rx + u * (rx * 2.0) + (rng.next_f32() - 0.5) * 3.8;
                fiber_w[i] = 2.4 + rng.next_f32() * 3.8;
                let edge_u = (u * 2.0 - 1.0).abs();
                fiber_len[i] = (0.72 + rng.next_f32() * 0.38) * (1.0 - edge_u * edge_u * 0.22);
                fiber_amp[i] = 0.62 + rng.next_f32() * 0.38;
            }
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let y_signed = dy / ry;
                let trail = clamp01((y_signed + 0.05) / 1.05);
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let xf = x as f32;
                    let yf = y as f32;
                    let warp = (sample_periodic(&n_coarse, 16, xf * 0.06, yf * 0.06) - 0.5)
                        * (0.045 + trail * 0.14)
                        + (sample_periodic(&n_med, 32, xf * 0.18, yf * 0.18) - 0.5)
                            * (0.025 + trail * 0.08);
                    let nx = dx.abs() / (rx * (1.0 + warp));
                    let ny = dy.abs() / (ry * (1.0 + warp * 0.8));
                    let d = (nx.powf(4.6) + ny.powf(4.6)).powf(1.0 / 4.6);
                    if d >= 1.08 {
                        continue;
                    }
                    let edge_start = 0.91 - trail * 0.33;
                    let edge_end = 1.005 + trail * 0.05;
                    let body_env = 1.0 - smoothstep(edge_start, edge_end, d);

                    let mut bristle_val = 0.0f32;
                    let mut max_tail_reach = 0.72f32;
                    for f in 0..NUM_FIBERS {
                        let dist_x = (xf - fiber_x[f]).abs() / fiber_w[f];
                        if dist_x < 1.0 {
                            let v = (1.0 - dist_x * dist_x) * fiber_amp[f];
                            if v > bristle_val {
                                bristle_val = v;
                                max_tail_reach = fiber_len[f];
                            }
                        }
                    }
                    let fine_streak = sample_periodic(&n_fine, 64, xf * 0.42, yf * 0.14);
                    let alpha = if trail < 0.08 {
                        let tooth = 0.86 + 0.14 * (bristle_val * 0.65 + fine_streak * 0.35);
                        body_env * tooth
                    } else {
                        let tail_cut =
                            1.0 - smoothstep(max_tail_reach * 0.72, max_tail_reach * 1.06, y_signed);
                        let fiber_mask = smoothstep(
                            0.10 + trail * 0.28,
                            0.58 + trail * 0.24,
                            bristle_val * 0.72 + fine_streak * 0.28,
                        );
                        let core_bridge = (1.0 - trail) * 0.92;
                        body_env
                            * core_bridge.max(fiber_mask * tail_cut * (0.78 + 0.22 * fine_streak))
                    };
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, clamp01(alpha * 1.06));
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:thick-oil-impasto-256" => {
            let mut rng = Sfc32::new_ts(0x0009_093C);
            let rx = size as f32 * 0.44;
            let ry = size as f32 * 0.35;
            const NUM_CLUMPS: usize = 10;
            let mut clump_y = [0.0f32; NUM_CLUMPS];
            for (c, slot) in clump_y.iter_mut().enumerate() {
                *slot = half - ry * 0.92
                    + ((c as f32 + 0.5) / NUM_CLUMPS as f32) * (ry * 1.84)
                    + (rng.next_f32() - 0.5) * 6.0;
            }
            const NUM_RIDGES: usize = 38;
            let mut ridge_centers = [0.0f32; NUM_RIDGES];
            let mut ridge_widths = [0.0f32; NUM_RIDGES];
            let mut ridge_power = [0.0f32; NUM_RIDGES];
            let mut ridge_reach = [0.0f32; NUM_RIDGES];
            for i in 0..NUM_RIDGES {
                let u = (i as f32 + 0.5) / NUM_RIDGES as f32;
                let raw_y = half - ry + u * (ry * 2.0);
                let mut best_c = raw_y;
                let mut best_d = 9999.0f32;
                for &cy in &clump_y {
                    let d = (raw_y - cy).abs();
                    if d < best_d {
                        best_d = d;
                        best_c = cy;
                    }
                }
                ridge_centers[i] = raw_y + (best_c - raw_y) * 0.36 + (rng.next_f32() - 0.5) * 3.2;
                ridge_widths[i] = 3.2 + rng.next_f32() * 5.2;
                ridge_power[i] = 0.54 + rng.next_f32() * 0.46;
                ridge_reach[i] = 0.80 + rng.next_f32() * 0.24;
            }
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let yf = y as f32;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let nx = dx.abs() / rx;
                    let ny = dy.abs() / ry;
                    let d = (nx.powf(2.8) + ny.powf(2.8)).powf(1.0 / 2.8);
                    if d >= 1.07 {
                        continue;
                    }
                    let mut ridge_val = 0.0f32;
                    let mut local_reach = 0.92f32;
                    for r in 0..NUM_RIDGES {
                        let dist_y = (yf - ridge_centers[r]).abs() / ridge_widths[r];
                        if dist_y < 1.0 {
                            let v = (1.0 - dist_y * dist_y) * ridge_power[r];
                            if v > ridge_val {
                                ridge_val = v;
                                local_reach = ridge_reach[r];
                            }
                        }
                    }
                    let xf = x as f32;
                    let tip_noise = sample_periodic(&n_med, 32, xf * 0.08, yf * 0.28);
                    let fine_grain = sample_periodic(&n_fine, 64, xf * 0.18, yf * 0.55);
                    let edge_mask =
                        1.0 - smoothstep(local_reach * 0.78 - tip_noise * 0.14, local_reach * 1.04, d);
                    let body = 0.38 + 0.62 * (ridge_val * 0.82 + fine_grain * 0.18);
                    let alpha = clamp01(body * edge_mask * 1.16);
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:dry-bristle-rake-paint-256" => {
            let mut rng = Sfc32::new_ts(0x0009_A4E7);
            let rx = size as f32 * 0.44;
            let ry = size as f32 * 0.43;
            let n_fine = make_periodic_grid(64, &mut rng);
            let anchors: [f32; 18] = [
                -0.91, -0.82, -0.69, -0.62, -0.49, -0.37, -0.31, -0.19, -0.08, 0.02, 0.14, 0.21,
                0.34, 0.46, 0.54, 0.68, 0.79, 0.90,
            ];
            let mut tufts: Vec<(f32, f32, f32, f32, f32)> = Vec::with_capacity(32);
            for (i, &anchor) in anchors.iter().enumerate() {
                let u = anchor + (rng.next_f32() - 0.5) * 0.035;
                let abs_u = u.abs();
                let is_stray = matches!(i, 0 | 3 | 6 | 11 | 14 | 17);
                let arch = (1.0 - abs_u * abs_u * 0.52).max(0.28).sqrt();
                let t_ry = if is_stray {
                    2.2 + rng.next_f32() * 2.2
                } else {
                    4.2 + rng.next_f32() * 5.2
                };
                let t_rx = rx * (0.62 + rng.next_f32() * 0.36) * arch;
                let t_cx = half + (rng.next_f32() - 0.5) * rx * 0.24;
                let t_cy = half + u * ry;
                let strength = if is_stray {
                    0.65 + rng.next_f32() * 0.30
                } else {
                    0.80 + rng.next_f32() * 0.20
                };
                tufts.push((t_cx, t_cy, t_rx, t_ry, strength));
                if !is_stray && rng.next_f32() > 0.35 {
                    let sub_cx = t_cx + (rng.next_f32() - 0.5) * 14.0;
                    let sign = if rng.next_f32() > 0.5 { 1.0 } else { -1.0 };
                    let sub_cy = t_cy + sign * (t_ry * 0.85 + 1.5);
                    let sub_rx = t_rx * (0.68 + rng.next_f32() * 0.24);
                    let sub_ry = 1.8 + rng.next_f32() * 2.2;
                    let sub_str = 0.55 + rng.next_f32() * 0.35;
                    tufts.push((sub_cx, sub_cy, sub_rx, sub_ry, sub_str));
                }
            }
            for y in 0..size {
                let yf = y as f32;
                let row = y * size;
                for x in 0..size {
                    let xf = x as f32;
                    let mut accum = 0.0f32;
                    for &(tcx, tcy, trx, try_, tstr) in &tufts {
                        let dy = (yf - tcy).abs();
                        if dy > try_ * 1.15 {
                            continue;
                        }
                        let dx = (xf - tcx).abs();
                        if dx > trx * 1.1 {
                            continue;
                        }
                        let nx = dx / trx;
                        let ny = dy / try_;
                        let d = (nx * nx * nx + ny * ny * ny).cbrt();
                        if d < 1.0 {
                            let v = (1.0 - smoothstep(0.45, 1.0, d)) * tstr;
                            if v > accum {
                                accum = v;
                            }
                        }
                    }
                    if accum > 0.01 {
                        let dry_tooth =
                            0.78 + 0.22 * sample_periodic(&n_fine, 64, xf * 0.22, yf * 0.65);
                        write_r8_pixel(&mut r8, row + x, clamp01(accum * dry_tooth));
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:concept-matte-chalk-256" => {
            let mut rng = Sfc32::new_ts(0x000A_4C89);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let domes = make_cellular_dome_field_ts(128, 44, &mut rng);
            let rx = size as f32 * 0.45;
            let ry = size as f32 * 0.38;
            let mut flecks = [(0.0f32, 0.0f32, 0.0f32, 0.0f32); 18];
            for slot in &mut flecks {
                let fx = half + (rng.next_f32() * 2.0 - 1.0) * rx * 0.92;
                let fy = half + ry * (0.91 + rng.next_f32() * 0.14);
                let r = 1.2 + rng.next_f32() * 2.0;
                let a = 0.20 + rng.next_f32() * 0.34;
                *slot = (fx, fy, r, a);
            }
            let inv_size = 1.0 / size as f32;
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let y_signed = dy / ry;
                let trail_factor = clamp01((y_signed + 0.15) * 0.8);
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let xf = x as f32;
                    let yf = y as f32;
                    let edge_rough = 0.058 + trail_factor * 0.095;
                    let warp = (sample_periodic(&n_coarse, 16, xf * 0.07, yf * 0.07) - 0.5)
                        * edge_rough
                        * 1.35
                        + (sample_periodic(&n_med, 32, xf * 0.17, yf * 0.17) - 0.5)
                            * edge_rough
                            * 0.75;
                    let nx = dx.abs() / (rx * (1.0 + warp));
                    let ny = dy.abs() / (ry * (1.0 + warp * 0.85));
                    let d = (nx.powf(5.0) + ny.powf(5.0)).powf(1.0 / 5.0);

                    let mut alpha = 0.0f32;
                    if d < 1.04 {
                        let edge_start = 0.89 - trail_factor * 0.15;
                        let edge_end = 1.01 + trail_factor * 0.025;
                        let env = 1.0 - smoothstep(edge_start, edge_end, d);
                        let dome = sample_field_bilinear(&domes, 128, xf * inv_size, yf * inv_size);
                        let drag_streak = sample_periodic(&n_med, 32, xf * 0.045, yf * 0.28);
                        let fine_powder = sample_periodic(&n_fine, 64, xf * 0.38, yf * 0.38);
                        let mineral = dome * 0.36
                            + drag_streak * 0.34
                            + fine_powder * 0.22
                            + rng.next_f32() * 0.08;
                        let rim_dryness = smoothstep(0.58, 1.0, d) * 0.30 + trail_factor * 0.11;
                        let cut_low = 0.05 + rim_dryness;
                        let chalk_body = smoothstep(cut_low, cut_low + 0.25, mineral);
                        let core_floor = (1.0 - smoothstep(0.70, 0.97, d))
                            * (0.92 - trail_factor * 0.20);
                        alpha = env * core_floor.max(chalk_body * (0.88 + 0.12 * drag_streak));
                    }
                    for &(flx, fly, flr, fla) in &flecks {
                        let fdx = xf - flx;
                        let fdy = yf - fly;
                        if fdx.abs() > 5.0 || fdy.abs() > 5.0 {
                            continue;
                        }
                        let fd = fdx.hypot(fdy) / flr;
                        if fd < 1.0 {
                            let fa = (1.0 - smoothstep(0.25, 1.0, fd)) * fla;
                            if fa > alpha {
                                alpha = fa;
                            }
                        }
                    }
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:canvas-scumble-256-v0"
        | "tip:canvas-scumble-256-v1"
        | "tip:canvas-scumble-256-v2"
        | "tip:canvas-scumble-256-v3" => {
            let v_idx: usize = match key {
                "tip:canvas-scumble-256-v0" => 0,
                "tip:canvas-scumble-256-v1" => 1,
                "tip:canvas-scumble-256-v2" => 2,
                _ => 3,
            };
            let mut rng = Sfc32::new_ts(0x0006_C0B1 + (v_idx as u32) * 0x0004_F1BB);
            let n_coarse = make_periodic_grid(16, &mut rng);
            let n_med = make_periodic_grid(32, &mut rng);
            let n_fine = make_periodic_grid(64, &mut rng);
            let domes = make_cellular_dome_field_ts(128, 28 + v_idx * 3, &mut rng);
            let rx = size as f32 * (0.42 + (v_idx % 2) as f32 * 0.03);
            let ry = size as f32 * (0.37 + ((v_idx + 1) % 2) as f32 * 0.04);
            let inv_size = 1.0 / size as f32;
            let tau = std::f32::consts::TAU;
            let pi = std::f32::consts::PI;
            let mut blobs = [(0.0f32, 0.0f32, 0.0f32, 0.0f32, 0.0f32, 0.0f32); 6];
            for (i, slot) in blobs.iter_mut().enumerate() {
                let th = (i as f32 / 6.0) * tau + rng.next_f32() * 0.9;
                let dist = (0.12 + rng.next_f32() * 0.34) * rx;
                let (sn, cs) = th.sin_cos();
                *slot = (
                    half + cs * dist,
                    half + sn * dist * 0.85,
                    rx * (0.36 + rng.next_f32() * 0.32),
                    ry * (0.34 + rng.next_f32() * 0.30),
                    rng.next_f32() * pi,
                    0.65 + rng.next_f32() * 0.35,
                );
            }
            for y in 0..size {
                let yf = y as f32;
                let row = y * size;
                for x in 0..size {
                    let xf = x as f32;
                    let mut shape = 0.0f32;
                    for &(bx, by, brx, bry, brot, bw) in &blobs {
                        let bdx = xf - bx;
                        let bdy = yf - by;
                        let (s, c) = brot.sin_cos();
                        let lx = (bdx * c + bdy * s) / brx;
                        let ly = (-bdx * s + bdy * c) / bry;
                        let d = lx.hypot(ly);
                        if d < 1.05 {
                            let v = (1.0 - smoothstep(0.42, 1.03, d)) * bw;
                            if v > shape {
                                shape = v;
                            }
                        }
                    }
                    if shape <= 0.01 {
                        continue;
                    }
                    let coarse = sample_periodic(&n_coarse, 16, xf * 0.065, yf * 0.065);
                    let med = sample_periodic(&n_med, 32, xf * 0.16, yf * 0.16);
                    let fine = sample_periodic(&n_fine, 64, xf * 0.36, yf * 0.36);
                    let dome = sample_field_bilinear(&domes, 128, xf * inv_size, yf * inv_size);
                    let scumble_field = dome * 0.38 + coarse * 0.24 + med * 0.24 + fine * 0.14;
                    let cut_low = 0.20 + (1.0 - shape) * 0.44;
                    let paint_island = smoothstep(cut_low, cut_low + 0.26, scumble_field);
                    let alpha = shape * paint_island;
                    if alpha > 0.005 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:blend-oil-bristle-256" => {
            let mut rng = Sfc32::new_ts(0x000D_10B3);
            let rx = size as f32 * 0.45;
            let ry = size as f32 * 0.36;
            let n_fine = make_periodic_grid(64, &mut rng);
            const NUM_BRISTLES: usize = 34;
            let mut b_y = [0.0f32; NUM_BRISTLES];
            let mut b_w = [0.0f32; NUM_BRISTLES];
            let mut b_str = [0.0f32; NUM_BRISTLES];
            let mut b_len = [0.0f32; NUM_BRISTLES];
            for i in 0..NUM_BRISTLES {
                let u = (i as f32 + 0.5) / NUM_BRISTLES as f32;
                let signed_u = u * 2.0 - 1.0;
                b_y[i] = half + signed_u * ry * 0.94 + (rng.next_f32() - 0.5) * 3.0;
                b_w[i] = 3.2 + rng.next_f32() * 4.4;
                b_str[i] = 0.58 + rng.next_f32() * 0.42;
                b_len[i] = (0.76 + rng.next_f32() * 0.24)
                    * (1.0 - signed_u * signed_u * 0.45).max(0.35).sqrt();
            }
            for y in 0..size {
                let dy = y as f32 - half + 0.5;
                let yf = y as f32;
                let row = y * size;
                for x in 0..size {
                    let dx = x as f32 - half + 0.5;
                    let nx = dx.abs() / rx;
                    let ny = dy.abs() / ry;
                    let d = (nx.powf(2.4) + ny.powf(2.4)).powf(1.0 / 2.4);
                    if d >= 1.04 {
                        continue;
                    }
                    let mut bristle = 0.0f32;
                    let mut reach = 0.85f32;
                    for i in 0..NUM_BRISTLES {
                        let dist_y = (yf - b_y[i]).abs() / b_w[i];
                        if dist_y < 1.0 {
                            let v = (1.0 - dist_y * dist_y) * b_str[i];
                            if v > bristle {
                                bristle = v;
                                reach = b_len[i];
                            }
                        }
                    }
                    let env_x = 1.0 - smoothstep(reach * 0.34, reach * 1.02, nx);
                    let env_y = 1.0 - smoothstep(0.68, 1.02, ny);
                    let streak =
                        0.80 + 0.20 * sample_periodic(&n_fine, 64, x as f32 * 0.14, yf * 0.52);
                    let alpha = env_x * env_y * (0.28 + 0.72 * bristle) * streak;
                    if alpha > 0.004 {
                        write_r8_pixel(&mut r8, row + x, alpha);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        "tip:blend-rake-hair-256" => {
            let mut rng = Sfc32::new_ts(0x000E_37C4);
            let rx = size as f32 * 0.46;
            let ry = size as f32 * 0.44;
            const COUNT: usize = 24;
            let mut strands = [(0.0f32, 0.0f32, 0.0f32, 0.0f32, 0.0f32); COUNT];
            for (i, slot) in strands.iter_mut().enumerate() {
                let u = (i as f32 / (COUNT - 1) as f32) * 2.0 - 1.0;
                let jitter_u = u + (rng.next_f32() - 0.5) * 0.055;
                let arch = (1.0 - jitter_u * jitter_u * 0.62).max(0.24).sqrt();
                let is_fine = (i % 3) == 0;
                let s_cx = half + (rng.next_f32() - 0.5) * rx * 0.28;
                let s_cy = half + jitter_u * ry * 0.94;
                let s_rx = rx * (0.58 + rng.next_f32() * 0.38) * arch;
                let s_ry = if is_fine {
                    1.5 + rng.next_f32() * 1.4
                } else {
                    2.5 + rng.next_f32() * 2.4
                };
                let s_str = if is_fine {
                    0.65 + rng.next_f32() * 0.30
                } else {
                    0.80 + rng.next_f32() * 0.20
                };
                *slot = (s_cx, s_cy, s_rx, s_ry, s_str);
            }
            for y in 0..size {
                let yf = y as f32;
                let row = y * size;
                for x in 0..size {
                    let xf = x as f32;
                    let mut accum = 0.0f32;
                    for &(scx, scy, srx, sry, sstr) in &strands {
                        let dy = (yf - scy).abs();
                        if dy > sry * 1.1 {
                            continue;
                        }
                        let dx = (xf - scx).abs();
                        if dx > srx * 1.05 {
                            continue;
                        }
                        let nx = dx / srx;
                        let ny = dy / sry;
                        let cross_env = 1.0 - smoothstep(0.35, 1.0, ny);
                        let along_env = 1.0 - smoothstep(0.22, 1.0, nx);
                        let v = cross_env * along_env * sstr;
                        if v > accum {
                            accum = v;
                        }
                    }
                    if accum > 0.006 {
                        write_r8_pixel(&mut r8, row + x, accum);
                    }
                }
            }
            Some((size as u32, size as u32, r8))
        }
        _ => None,
    }
}
