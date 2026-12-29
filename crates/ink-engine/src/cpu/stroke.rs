//! CPU stroke rasterizer for the compatibility backend.
//!
//! Mirrors the GPU brush pipeline closely enough that a stroke looks the same in both modes:
//! - dabs (`GpuBrushDab`, produced by the shared `StrokeDabEmitter`) are composited into a
//!   per-tile premultiplied stroke accumulator with the exact `composite_dab` math of
//!   `brush::shaders` (analytical ellipse SDF + hardness, R8 white / R8 black / RGBA tips with
//!   mipmaps, opacity ceiling, blend-tips modes Normal / Darken / Compare, subpixel footprint);
//! - the stroke is merged onto the layer's original pixels with the `cs_commit` math (all
//!   brush combine modes, eraser, background eraser, alpha lock, selection, 1-bit layers,
//!   4×4 ordered dither).
//!
//! Simplified compared to the GPU: paper texture / grain, dual brush, wet edge, natural paint,
//! colour mixing and ribbons are painted as plain stamps.

use crate::brush::mipmap::halve_mip;
use crate::brush::tip_cache::downscale_tip_rgba8_for_upload;
use crate::brush::{BrushTextureKind, CspBlendTipsMode, GpuBrushDab, NativeBrushConfig};
use crate::document::BlendMode;
use crate::io::compositor_cpu::blend_channel;
use crate::io::png_codec::decode_png_rgba8;
use crate::memory::ScratchBackend;
use crate::natural_paint::merge_pigment_stroke_pixel;
use crate::selection::SparseSelectionMask;
use crate::tiles::{TileCoord, TileData, BYTES_32BIT, TILE_SIZE};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const TS: usize = TILE_SIZE;
const TPX: usize = TS * TS;
const MIN_DAB_HALF_PX: f32 = 0.7;
const MAX_CPU_TIPS: usize = 64;
const MAX_CPU_TIP_BYTES: usize = 32 * 1024 * 1024;
const MAX_CPU_TIP_SETS: usize = 16;

// ---------------------------------------------------------------------------------------------
// Brush tips
// ---------------------------------------------------------------------------------------------

#[derive(Clone)]
enum TipPx {
    /// Alpha mask, white ink.
    R8White(Arc<Vec<u8>>),
    /// Alpha mask, black ink (Clip Studio alpha-only tips).
    R8Black(Arc<Vec<u8>>),
    /// Straight RGBA8 colour / dual-tone tip.
    Rgba8(Arc<Vec<u8>>),
}

#[derive(Clone)]
struct TipImage {
    w: u32,
    h: u32,
    px: TipPx,
}

impl TipImage {
    fn bytes(&self) -> usize {
        match &self.px {
            TipPx::R8White(b) | TipPx::R8Black(b) | TipPx::Rgba8(b) => b.len(),
        }
    }
}

/// One mip level of one tip layer: R8 (1 byte/px) or premultiplied RGBA8 (4 bytes/px).
pub struct TipMip {
    pub w: u32,
    pub h: u32,
    pub data: Vec<u8>,
}

/// A resolved tip set (1..N sub-tips of identical size, each with a full mip chain).
pub struct CpuTipSet {
    /// Shader tip mode: 1 = premultiplied RGBA8, 2 = R8 white ink, 3 = R8 black ink.
    pub mode: u32,
    pub w: u32,
    pub h: u32,
    pub layers: Vec<Vec<TipMip>>,
}

impl CpuTipSet {
    #[inline]
    pub fn is_r8(&self) -> bool {
        self.mode >= 2
    }

    /// Average of `taps` bilinear samples spread over one dab pixel along the more minified tip
    /// axis (`sample_tip_filtered` from `brush::shaders`).
    #[inline]
    fn sample_filtered(&self, d: &PreDab, u: f32, v: f32) -> [f32; 4] {
        if d.taps <= 1 {
            return self.sample(d.layer, d.level, u, v);
        }
        let inv = 1.0 / d.taps as f32;
        let mut out = [0.0f32; 4];
        for i in 0..d.taps {
            let t = (i as f32 + 0.5) * inv - 0.5;
            let s = self.sample(d.layer, d.level, u + d.step_u * t, v + d.step_v * t);
            for (o, c) in out.iter_mut().zip(s) {
                *o += c * inv;
            }
        }
        out
    }

    /// Bilinear sample (clamp-to-edge) of `layer` at mip `level`.
    /// Returns premultiplied `[r, g, b, a]` (R8 sets return `[a, a, a, a]`).
    #[inline]
    fn sample(&self, layer: usize, level: usize, u: f32, v: f32) -> [f32; 4] {
        let lv = &self.layers[layer.min(self.layers.len() - 1)];
        let mip = &lv[level.min(lv.len() - 1)];
        let w = mip.w as i32;
        let h = mip.h as i32;
        let x = u * mip.w as f32 - 0.5;
        let y = v * mip.h as f32 - 0.5;
        let x0f = x.floor();
        let y0f = y.floor();
        let fx = x - x0f;
        let fy = y - y0f;
        let x0 = (x0f as i32).clamp(0, w - 1) as usize;
        let y0 = (y0f as i32).clamp(0, h - 1) as usize;
        let x1 = (x0f as i32 + 1).clamp(0, w - 1) as usize;
        let y1 = (y0f as i32 + 1).clamp(0, h - 1) as usize;
        let wu = mip.w as usize;
        let w00 = (1.0 - fx) * (1.0 - fy);
        let w10 = fx * (1.0 - fy);
        let w01 = (1.0 - fx) * fy;
        let w11 = fx * fy;
        if self.is_r8() {
            let d = &mip.data;
            let a = (f32::from(d[y0 * wu + x0]) * w00
                + f32::from(d[y0 * wu + x1]) * w10
                + f32::from(d[y1 * wu + x0]) * w01
                + f32::from(d[y1 * wu + x1]) * w11)
                * (1.0 / 255.0);
            [a, a, a, a]
        } else {
            let d = &mip.data;
            let mut out = [0.0f32; 4];
            for (c, o) in out.iter_mut().enumerate() {
                *o = (f32::from(d[(y0 * wu + x0) * 4 + c]) * w00
                    + f32::from(d[(y0 * wu + x1) * 4 + c]) * w10
                    + f32::from(d[(y1 * wu + x0) * 4 + c]) * w01
                    + f32::from(d[(y1 * wu + x1) * 4 + c]) * w11)
                    * (1.0 / 255.0);
            }
            out
        }
    }
}

/// Uploaded custom tips (+ built-in procedural tips on demand), bounded LRU like the GPU cache.
#[derive(Default)]
pub struct CpuTipStore {
    tips: HashMap<String, (TipImage, u64)>,
    sets: HashMap<String, (Arc<CpuTipSet>, u64)>,
    tick: u64,
    evicted: Vec<String>,
}

impl CpuTipStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn next_tick(&mut self) -> u64 {
        self.tick += 1;
        self.tick
    }

    pub fn tip_count(&self) -> usize {
        self.tips.len()
    }

    /// `UploadBrushTexture` handler. Paper textures are accepted and ignored (no paper grain on
    /// the CPU path).
    pub fn upload(
        &mut self,
        hash: String,
        kind: BrushTextureKind,
        is_png: bool,
        width: u32,
        height: u32,
        data: Vec<u8>,
    ) -> Result<(), String> {
        if kind == BrushTextureKind::Paper {
            return Ok(());
        }
        let (w, h, rgba) = if is_png {
            decode_png_rgba8(&data)?
        } else {
            let expected = (width as usize)
                .checked_mul(height as usize)
                .and_then(|n| n.checked_mul(4))
                .ok_or_else(|| "Texture size overflow".to_string())?;
            if width == 0 || height == 0 || data.len() != expected {
                return Err(format!(
                    "Invalid RGBA8 texture dimensions {width}x{height} for {} bytes",
                    data.len()
                ));
            }
            (width, height, data)
        };
        let (w, h, rgba) = downscale_tip_rgba8_for_upload(w, h, rgba);
        let img = TipImage {
            w,
            h,
            px: classify_tip(rgba),
        };
        // Any assembled set that contains this key is stale now.
        self.sets
            .retain(|joined, _| !joined.split('|').any(|k| k == hash));
        let tick = self.next_tick();
        self.tips.insert(hash, (img, tick));
        self.evict_tips_if_needed();
        Ok(())
    }

    fn evict_tips_if_needed(&mut self) {
        loop {
            let bytes: usize = self.tips.values().map(|(t, _)| t.bytes()).sum();
            if self.tips.len() <= MAX_CPU_TIPS && bytes <= MAX_CPU_TIP_BYTES {
                break;
            }
            let Some(oldest) = self
                .tips
                .iter()
                .min_by_key(|(_, (_, t))| *t)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.tips.remove(&oldest);
            self.sets
                .retain(|joined, _| !joined.split('|').any(|k| k == oldest));
            self.evicted.push(oldest);
        }
    }

    /// Hashes evicted since the last call (the UI re-uploads them when needed).
    pub fn drain_evicted(&mut self) -> Vec<String> {
        std::mem::take(&mut self.evicted)
    }

    /// Resolves the brush's tip set (`None` = analytical round/elliptical tip).
    pub fn resolve(&mut self, brush: &NativeBrushConfig) -> Option<Arc<CpuTipSet>> {
        let mut keys: Vec<&str> = Vec::new();
        if !brush.sub_tip_keys.is_empty() {
            keys.extend(brush.sub_tip_keys.iter().map(String::as_str).filter(|k| !k.is_empty()));
        } else if let Some(k) = brush.tip_key.as_deref() {
            if !k.is_empty() {
                keys.push(k);
            }
        }
        if keys.is_empty() {
            return None;
        }
        let joined = keys.join("|");
        let tick = self.next_tick();
        if let Some(entry) = self.sets.get_mut(&joined) {
            entry.1 = tick;
            for k in &keys {
                if let Some(t) = self.tips.get_mut(*k) {
                    t.1 = tick;
                }
            }
            return Some(Arc::clone(&entry.0));
        }
        let mut images: Vec<TipImage> = Vec::with_capacity(keys.len());
        for k in &keys {
            if let Some(t) = self.tips.get_mut(*k) {
                t.1 = tick;
                images.push(t.0.clone());
            } else if let Some(b) = crate::brush::procedural_tips::cached_builtin_tip_r8(k) {
                images.push(TipImage {
                    w: b.0,
                    h: b.1,
                    px: TipPx::R8White(Arc::new(b.2.clone())),
                });
            }
        }
        if images.is_empty() {
            return None;
        }
        let set = Arc::new(build_tip_set(&images));
        if self.sets.len() >= MAX_CPU_TIP_SETS {
            if let Some(oldest) = self
                .sets
                .iter()
                .min_by_key(|(_, (_, t))| *t)
                .map(|(k, _)| k.clone())
            {
                self.sets.remove(&oldest);
            }
        }
        self.sets.insert(joined, (Arc::clone(&set), tick));
        Some(set)
    }

    /// `(layer_count, aspect_w_over_h)` exactly like `GpuRenderer::resolve_brush_tip_metrics`.
    pub fn metrics(&mut self, brush: &NativeBrushConfig) -> (usize, f32) {
        match self.resolve(brush) {
            Some(set) => (
                set.layers.len().max(1),
                set.w as f32 / set.h.max(1) as f32,
            ),
            None => (1, 1.0),
        }
    }
}

fn classify_tip(rgba8: Vec<u8>) -> TipPx {
    let mut white = true;
    let mut black = true;
    for px in rgba8.chunks_exact(4) {
        if px[3] == 0 {
            continue;
        }
        if px[0] != 255 || px[1] != 255 || px[2] != 255 {
            white = false;
        }
        if px[0] != 0 || px[1] != 0 || px[2] != 0 {
            black = false;
        }
        if !white && !black {
            return TipPx::Rgba8(Arc::new(rgba8));
        }
    }
    let r8: Vec<u8> = rgba8.chunks_exact(4).map(|p| p[3]).collect();
    if white {
        TipPx::R8White(Arc::new(r8))
    } else {
        TipPx::R8Black(Arc::new(r8))
    }
}

fn resize_bilinear(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32, ch: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw as usize * dh as usize * ch];
    let sx = sw as f32 / dw as f32;
    let sy = sh as f32 / dh as f32;
    for y in 0..dh as usize {
        let fy = ((y as f32 + 0.5) * sy - 0.5).max(0.0);
        let y0 = (fy as usize).min(sh as usize - 1);
        let y1 = (y0 + 1).min(sh as usize - 1);
        let ty = fy - y0 as f32;
        for x in 0..dw as usize {
            let fx = ((x as f32 + 0.5) * sx - 0.5).max(0.0);
            let x0 = (fx as usize).min(sw as usize - 1);
            let x1 = (x0 + 1).min(sw as usize - 1);
            let tx = fx - x0 as f32;
            for c in 0..ch {
                let p = |xx: usize, yy: usize| f32::from(src[(yy * sw as usize + xx) * ch + c]);
                let v = (p(x0, y0) * (1.0 - tx) + p(x1, y0) * tx) * (1.0 - ty)
                    + (p(x0, y1) * (1.0 - tx) + p(x1, y1) * tx) * ty;
                out[(y * dw as usize + x) * ch + c] = (v + 0.5).clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

fn build_mips(w: u32, h: u32, data: Vec<u8>, ch: usize) -> Vec<TipMip> {
    let mut mips = vec![TipMip { w, h, data }];
    while {
        let last = mips.last().expect("mip");
        last.w > 1 || last.h > 1
    } {
        let last = mips.last().expect("mip");
        let (w, h, data) = halve_mip(&last.data, last.w, last.h, ch);
        mips.push(TipMip { w, h, data });
    }
    mips
}

fn build_tip_set(images: &[TipImage]) -> CpuTipSet {
    let tw = images.iter().map(|i| i.w).max().unwrap_or(256).clamp(1, 1024);
    let th = images.iter().map(|i| i.h).max().unwrap_or(256).clamp(1, 1024);
    let all_white = images.iter().all(|i| matches!(i.px, TipPx::R8White(_)));
    let all_black = images.iter().all(|i| matches!(i.px, TipPx::R8Black(_)));
    if all_white || all_black {
        let layers = images
            .iter()
            .map(|img| {
                let (TipPx::R8White(ref r8) | TipPx::R8Black(ref r8)) = img.px else {
                    unreachable!()
                };
                let base = if img.w == tw && img.h == th {
                    r8.as_ref().clone()
                } else {
                    resize_bilinear(r8, img.w, img.h, tw, th, 1)
                };
                build_mips(tw, th, base, 1)
            })
            .collect();
        CpuTipSet {
            mode: if all_black { 3 } else { 2 },
            w: tw,
            h: th,
            layers,
        }
    } else {
        let layers = images
            .iter()
            .map(|img| {
                let premul: Vec<u8> = match &img.px {
                    TipPx::R8White(r8) => r8.iter().flat_map(|&a| [a, a, a, a]).collect(),
                    TipPx::R8Black(r8) => r8.iter().flat_map(|&a| [0, 0, 0, a]).collect(),
                    TipPx::Rgba8(rgba) => rgba
                        .chunks_exact(4)
                        .flat_map(|p| {
                            let a = u32::from(p[3]);
                            let m = |c: u8| ((u32::from(c) * a + 127) / 255) as u8;
                            [m(p[0]), m(p[1]), m(p[2]), p[3]]
                        })
                        .collect(),
                };
                let base = if img.w == tw && img.h == th {
                    premul
                } else {
                    resize_bilinear(&premul, img.w, img.h, tw, th, 4)
                };
                build_mips(tw, th, base, 4)
            })
            .collect();
        CpuTipSet {
            mode: 1,
            w: tw,
            h: th,
            layers,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Dab rasterization
// ---------------------------------------------------------------------------------------------

#[inline(always)]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// `eval_analytical_ellipse_shape` from `brush::shaders`.
#[inline(always)]
fn ellipse_shape(ux: f32, uy: f32, hw: f32, hh: f32, hardness: f32, aa: u32, mono: bool) -> f32 {
    let r = (ux * ux + uy * uy).sqrt();
    if aa == 0 || mono {
        return if r <= 1.0 { 1.0 } else { 0.0 };
    }
    let shx = hw.max(0.125);
    let shy = hh.max(0.125);
    let gx = ux / shx;
    let gy = uy / shy;
    let grad_len = (gx * gx + gy * gy).sqrt();
    let pixel_dist = if r > 1e-5 {
        (r - 1.0) * r / grad_len.max(1e-5)
    } else {
        -shx.min(shy)
    };
    let aa_w = if aa >= 3 {
        2.1
    } else if aa == 2 {
        1.35
    } else {
        0.85
    };
    let half = aa_w * 0.5;
    if pixel_dist > half + 0.25 {
        return 0.0;
    }
    let aa_mask = 1.0 - smoothstep(-half, half, pixel_dist);
    let h = hardness.clamp(0.0, 1.0);
    let soft = 1.0 - h;
    if soft <= 1e-4 {
        return aa_mask;
    }
    let soft_edge = 1.0 - smoothstep(h, 1.0, r);
    let bell = soft_edge.clamp(0.0, 1.0).powf(1.0 + soft * 0.85);
    let hard_blend = smoothstep(0.0, 0.06, soft);
    aa_mask * (1.0 + (bell - 1.0) * hard_blend)
}

/// `tip_edge_coverage` from `brush::shaders`: exact box coverage of the dab rectangle.
#[inline(always)]
fn tip_edge_coverage(ux: f32, uy: f32, hw: f32, hh: f32, crisp: bool) -> f32 {
    if crisp {
        return if ux.abs() <= 1.0 && uy.abs() <= 1.0 { 1.0 } else { 0.0 };
    }
    let axis = |u: f32, h: f32| {
        (((1.0 + u) * h).min(0.5) + ((1.0 - u) * h).min(0.5)).clamp(0.0, 1.0)
    };
    axis(ux, hw) * axis(uy, hh)
}

/// Per-dab constants hoisted out of the pixel loop.
struct PreDab {
    cx: f32,
    cy: f32,
    hw: f32,
    hh: f32,
    c: f32,
    s: f32,
    gain: f32,
    ex: f32,
    ey: f32,
    layer: usize,
    level: usize,
    taps: u32,
    step_u: f32,
    step_v: f32,
    hardness: f32,
    rgb: [f32; 3],
    bg: [f32; 3],
    alpha: f32,
    op_cap: f32,
    flip_x: f32,
    flip_y: f32,
}

/// Stroke-wide raster settings (the `DabComputeUniforms` flags).
#[derive(Clone)]
struct RasterCfg {
    tips: Option<Arc<CpuTipSet>>,
    aa: u32,
    mono: bool,
    footprint_on: bool,
    pad: f32,
    blend: u32,
    is_color_tip: bool,
    is_dual_tone: bool,
}

impl RasterCfg {
    fn prepare(&self, d: &GpuBrushDab) -> PreDab {
        let h = [d.pos_size[2].max(0.125), d.pos_size[3].max(0.125)];
        let (hw, hh, gain) = if self.footprint_on {
            let ew = h[0].max(MIN_DAB_HALF_PX);
            let eh = h[1].max(MIN_DAB_HALF_PX);
            (ew, eh, (h[0] * h[1]) / (ew * eh))
        } else {
            (h[0], h[1], 1.0)
        };
        let c = d.rot_tip[0];
        let s = d.rot_tip[1];
        let ex = hw * c.abs() + hh * s.abs() + self.pad;
        let ey = hw * s.abs() + hh * c.abs() + self.pad;
        let (layer, level, taps, step_u, step_v) = match &self.tips {
            Some(t) => {
                let max_layer = t.layers.len().max(1) - 1;
                let layer = (d.rot_tip[2].round().max(0.0) as usize).min(max_layer);
                let dw = (hw * 2.0).max(0.5);
                let dh = (hh * 2.0).max(0.5);
                let (rx, ry) = (t.w as f32 / dw, t.h as f32 / dh);
                let major = rx.max(ry);
                let minor = rx.min(ry).max(1.0);
                let taps = (major / minor).round().clamp(1.0, 8.0);
                let lod = (major / taps).max(minor).log2().max(0.0);
                let (step_u, step_v) = if rx >= ry { (1.0 / dw, 0.0) } else { (0.0, 1.0 / dh) };
                (layer, lod.round() as usize, taps as u32, step_u, step_v)
            }
            None => (0, 0, 1, 0.0, 0.0),
        };
        PreDab {
            cx: d.pos_size[0],
            cy: d.pos_size[1],
            hw,
            hh,
            c,
            s,
            gain,
            ex,
            ey,
            layer,
            level,
            taps,
            step_u,
            step_v,
            hardness: d.rot_tip[3],
            rgb: [d.color_rgba[0], d.color_rgba[1], d.color_rgba[2]],
            bg: [d.bg_grain[0], d.bg_grain[1], d.bg_grain[2]],
            alpha: d.color_rgba[3],
            op_cap: d.extra[0].abs().clamp(0.004, 1.0),
            flip_x: if d.extra[0] >= 0.0 { 1.0 } else { -1.0 },
            flip_y: d.extra[1],
        }
    }

    /// `composite_dab` for one pixel center (`doc_x`, `doc_y`) onto premultiplied `acc`.
    #[inline(always)]
    fn composite(&self, acc: &mut [f32; 4], d: &PreDab, doc_x: f32, doc_y: f32) {
        let dx = doc_x - d.cx;
        let dy = doc_y - d.cy;
        if dx.abs() > d.ex || dy.abs() > d.ey {
            return;
        }
        let lx = dx * d.c + dy * d.s;
        let ly = -dx * d.s + dy * d.c;
        let ux = lx / d.hw;
        let uy = ly / d.hh;
        let mut rgb = d.rgb;
        let mut shape_a;
        if let Some(ref tips) = self.tips {
            let u = ux * d.flip_x * 0.5 + 0.5;
            let v = uy * d.flip_y * 0.5 + 0.5;
            let edge_cov = tip_edge_coverage(ux, uy, d.hw, d.hh, self.aa == 0 || self.mono);
            if edge_cov <= 0.0 {
                return;
            }
            let tex = tips.sample_filtered(d, u, v);
            let r8 = tips.is_r8();
            shape_a = if r8 { tex[0] } else { tex[3] };
            if self.is_color_tip || self.is_dual_tone {
                let straight = if r8 {
                    if tips.mode == 3 {
                        [0.0; 3]
                    } else {
                        [1.0; 3]
                    }
                } else if tex[3] > 1e-5 {
                    [
                        (tex[0] / tex[3]).clamp(0.0, 1.0),
                        (tex[1] / tex[3]).clamp(0.0, 1.0),
                        (tex[2] / tex[3]).clamp(0.0, 1.0),
                    ]
                } else {
                    [0.0; 3]
                };
                if self.is_color_tip {
                    rgb = straight;
                } else {
                    let lum = straight[0] * 0.299 + straight[1] * 0.587 + straight[2] * 0.114;
                    for i in 0..3 {
                        rgb[i] = d.rgb[i] + (d.bg[i] - d.rgb[i]) * lum;
                    }
                }
            }
            if self.aa == 0 || self.mono {
                shape_a = if shape_a >= 0.5 { 1.0 } else { 0.0 };
            } else if self.aa == 1 {
                shape_a = smoothstep(0.28, 0.72, shape_a);
            }
            shape_a *= edge_cov;
        } else {
            shape_a = ellipse_shape(ux, uy, d.hw, d.hh, d.hardness, self.aa, self.mono);
        }
        if shape_a <= 0.0005 {
            return;
        }
        let mut alpha = (shape_a * d.alpha * d.gain).clamp(0.0, 1.0);
        if self.aa == 0 || self.mono {
            alpha = if alpha >= 0.5 { 1.0 } else { 0.0 };
        }
        if alpha <= 0.0005 {
            return;
        }
        let op_cap = d.op_cap;
        match self.blend {
            2 => {
                let target_a = acc[3].max(alpha);
                if acc[3] <= 0.0005 {
                    *acc = [rgb[0] * target_a, rgb[1] * target_a, rgb[2] * target_a, target_a];
                } else {
                    let inv = 1.0 / acc[3];
                    let delta_a = (alpha - acc[3]).max(0.0);
                    let t = ((delta_a + alpha * 0.25) / (target_a + alpha * 0.25).max(1e-5)).clamp(0.0, 1.0);
                    for i in 0..3 {
                        let dc = (acc[i] * inv).clamp(0.0, 1.0);
                        acc[i] = (dc + (rgb[i] - dc) * t) * target_a;
                    }
                    acc[3] = target_a;
                }
            }
            1 => {
                if acc[3] <= 0.0005 {
                    let out_a = alpha.min(op_cap);
                    *acc = [rgb[0] * out_a, rgb[1] * out_a, rgb[2] * out_a, out_a];
                } else {
                    let a0 = acc[3];
                    let inv = 1.0 / a0;
                    let raw_over_a = (alpha + a0 * (1.0 - alpha)).clamp(0.0, 1.0);
                    let cap_a = a0.max(op_cap);
                    let out_a = raw_over_a.min(cap_a);
                    let eff_a = if raw_over_a > cap_a + 1e-6 {
                        ((out_a - a0) / (1.0 - a0).max(1e-5)).clamp(0.0, alpha)
                    } else {
                        alpha
                    };
                    for i in 0..3 {
                        let dc = (acc[i] * inv).clamp(0.0, 1.0);
                        let dark = dc.min(rgb[i]);
                        let v = dark * (eff_a * a0) + rgb[i] * (eff_a * (1.0 - a0)) + dc * (a0 * (1.0 - eff_a));
                        acc[i] = v.min(out_a);
                    }
                    acc[3] = out_a;
                }
            }
            _ => {
                let a0 = acc[3];
                let raw_over_a = (a0 + alpha * (1.0 - a0)).clamp(0.0, 1.0);
                let cap_a = a0.max(op_cap);
                let out_a = raw_over_a.min(cap_a);
                let eff_a = if raw_over_a > cap_a + 1e-6 {
                    ((out_a - a0) / (1.0 - a0).max(1e-5)).clamp(0.0, alpha)
                } else {
                    alpha
                };
                for i in 0..3 {
                    acc[i] = (rgb[i] * eff_a + acc[i] * (1.0 - eff_a)).min(out_a);
                }
                acc[3] = out_a;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Stroke
// ---------------------------------------------------------------------------------------------

/// What the stroke paints into.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CpuStrokeTarget {
    Raster,
    /// 8-bit layer mask (painted as luminance).
    Mask,
    /// Select pen / select eraser (alpha goes into the document selection on pen-up).
    Selection,
}

/// Inputs of the commit formula that are fixed for the whole stroke.
#[derive(Clone)]
struct CommitCfg {
    combine: u32,
    is_eraser: bool,
    is_bg_eraser: bool,
    alpha_locked: bool,
    mono_layer: bool,
    opacity: f32,
    bg: [f32; 3],
    /// `NativeBrushConfig::stroke_pigment_strength` (0 = plain colour blend).
    pigment: f32,
}

/// Accumulated premultiplied stroke pixels of one tile (`u16` per channel, 0..=65535).
type AccTile = Box<[u16]>;

pub struct CpuStroke {
    pub target: CpuStrokeTarget,
    raster: RasterCfg,
    commit: CommitCfg,
    doc_w: u32,
    doc_h: u32,
    acc: HashMap<TileCoord, AccTile>,
    /// Tiles stamped since the last `take_live_tiles`.
    pending: HashSet<TileCoord>,
    /// Decoded straight-RGBA8 pixels of each touched tile before the stroke (`None` = empty /
    /// mask default).
    base: HashMap<TileCoord, Option<Arc<Vec<u8>>>>,
    selection: Option<SparseSelectionMask>,
    sel_cache: HashMap<TileCoord, Option<Arc<Vec<u8>>>>,
    mask_default: u8,
    selection_erase: bool,
    acc_version: u64,
}

impl CpuStroke {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        brush: &NativeBrushConfig,
        tips: Option<Arc<CpuTipSet>>,
        target: CpuStrokeTarget,
        mono_layer: bool,
        alpha_locked: bool,
        selection: Option<SparseSelectionMask>,
        mask_default: u8,
        doc_w: u32,
        doc_h: u32,
    ) -> Self {
        let aa = u32::from(brush.raster_anti_alias());
        let mono = mono_layer || brush.raster_anti_alias() == 0;
        let pad = if aa == 0 || mono {
            1.0
        } else if aa >= 3 {
            2.75
        } else if aa == 2 {
            2.0
        } else {
            1.5
        };
        let blend = match brush.blend_tips_mode {
            CspBlendTipsMode::Normal => 0,
            CspBlendTipsMode::Darken => 1,
            CspBlendTipsMode::Compare => 2,
        };
        let combine = brush.brush_combine_mode.as_u32();
        Self {
            target,
            raster: RasterCfg {
                tips,
                aa,
                mono,
                footprint_on: aa != 0 && !mono,
                pad,
                blend,
                is_color_tip: brush.is_color_tip,
                is_dual_tone: brush.is_dual_tone_tip,
            },
            commit: CommitCfg {
                combine,
                is_eraser: brush.is_eraser || brush.is_transparent_ink || combine == 30,
                is_bg_eraser: brush.is_bg_eraser,
                alpha_locked,
                mono_layer: mono_layer && target == CpuStrokeTarget::Raster,
                opacity: brush.opacity.clamp(0.0, 1.0),
                bg: brush.bg_color,
                pigment: if mono_layer { 0.0 } else { brush.stroke_pigment_strength() },
            },
            doc_w,
            doc_h,
            acc: HashMap::new(),
            pending: HashSet::new(),
            base: HashMap::new(),
            selection: selection.filter(|s| !s.is_empty()),
            sel_cache: HashMap::new(),
            mask_default,
            selection_erase: false,
            acc_version: 0,
        }
    }

    #[inline]
    pub fn set_selection_erase(&mut self, erase: bool) {
        self.selection_erase = erase;
    }

    #[inline]
    pub fn is_selection_stroke(&self) -> bool {
        self.target == CpuStrokeTarget::Selection
    }

    #[inline]
    pub fn is_selection_erase(&self) -> bool {
        self.target == CpuStrokeTarget::Selection && self.selection_erase
    }

    #[inline]
    pub fn acc_version(&self) -> u64 {
        self.acc_version
    }

    #[inline]
    pub fn acc_tile(&self, coord: TileCoord) -> Option<&[u16]> {
        self.acc.get(&coord).map(|b| &b[..])
    }

    #[inline]
    pub fn acc_tile_coords(&self) -> impl Iterator<Item = TileCoord> + '_ {
        self.acc.keys().copied()
    }

    pub fn touched_coords(&self) -> Vec<TileCoord> {
        self.acc.keys().copied().collect()
    }

    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Drops all accumulated pixels (finalize re-raster). Every previously touched tile is
    /// marked pending so the next live update restores it before the new dabs land.
    pub fn reset_accumulation(&mut self) {
        let coords: Vec<TileCoord> = self.acc.keys().copied().collect();
        for c in coords {
            if let Some(t) = self.acc.get_mut(&c) {
                t.fill(0);
            }
            self.pending.insert(c);
        }
        self.acc_version = self.acc_version.wrapping_add(1);
    }

    /// Composites `dabs` (in order) into the accumulator. Returns tiles touched for the first time.
    pub fn stamp(&mut self, dabs: &[GpuBrushDab]) -> Vec<TileCoord> {
        if dabs.is_empty() {
            return Vec::new();
        }
        let pre: Vec<PreDab> = dabs.iter().map(|d| self.raster.prepare(d)).collect();
        let doc_w = self.doc_w as f32;
        let doc_h = self.doc_h as f32;
        let max_tx = ((self.doc_w as usize).div_ceil(TS) as i32 - 1).max(0);
        let max_ty = ((self.doc_h as usize).div_ceil(TS) as i32 - 1).max(0);
        // Bucket dab indices per tile, preserving submission order.
        let mut buckets: HashMap<TileCoord, Vec<u32>> = HashMap::new();
        for (i, d) in pre.iter().enumerate() {
            let x0 = (d.cx - d.ex).max(0.0);
            let y0 = (d.cy - d.ey).max(0.0);
            let x1 = (d.cx + d.ex).min(doc_w);
            let y1 = (d.cy + d.ey).min(doc_h);
            if x1 <= x0 || y1 <= y0 {
                continue;
            }
            let tx0 = ((x0 as i32) / TS as i32).clamp(0, max_tx);
            let ty0 = ((y0 as i32) / TS as i32).clamp(0, max_ty);
            let tx1 = ((x1 as i32) / TS as i32).clamp(0, max_tx);
            let ty1 = ((y1 as i32) / TS as i32).clamp(0, max_ty);
            for ty in ty0..=ty1 {
                for tx in tx0..=tx1 {
                    buckets.entry(TileCoord::new(tx, ty)).or_default().push(i as u32);
                }
            }
        }
        let mut newly = Vec::new();
        let mut work: Vec<(TileCoord, AccTile, Vec<u32>)> = Vec::with_capacity(buckets.len());
        for (coord, idx) in buckets {
            let tile = match self.acc.remove(&coord) {
                Some(t) => t,
                None => {
                    newly.push(coord);
                    vec![0u16; TPX * 4].into_boxed_slice()
                }
            };
            work.push((coord, tile, idx));
        }
        let raster = &self.raster;
        let pre = &pre;
        let done: Vec<(TileCoord, AccTile)> = work
            .into_par_iter()
            .map(|(coord, mut tile, idx)| {
                rasterize_tile(raster, pre, &idx, coord, &mut tile, doc_w, doc_h);
                (coord, tile)
            })
            .collect();
        if !done.is_empty() {
            self.acc_version = self.acc_version.wrapping_add(1);
        }
        for (coord, tile) in done {
            self.pending.insert(coord);
            self.acc.insert(coord, tile);
        }
        newly
    }

    /// Remembers the pre-stroke pixels of `coord` (call once per newly touched tile, BEFORE any
    /// live tile of the stroke is written into the layer).
    pub fn set_base_tile(&mut self, coord: TileCoord, before: Option<&Arc<TileData>>, scratch: Option<&dyn ScratchBackend>) {
        if self.base.contains_key(&coord) {
            return;
        }
        let px = match self.target {
            CpuStrokeTarget::Selection => None,
            CpuStrokeTarget::Raster => before.and_then(|t| t.to_rgba8(scratch, false).ok()).filter(|v| v.len() == BYTES_32BIT),
            CpuStrokeTarget::Mask => {
                let raw: Vec<u8> = match before {
                    Some(t) => match t.solid_rgba8() {
                        Some(p) => vec![p[0]; TPX],
                        None => t.materialize_raw(scratch).unwrap_or_else(|_| vec![self.mask_default; TPX]),
                    },
                    None => vec![self.mask_default; TPX],
                };
                let raw = if raw.len() == TPX { raw } else { vec![self.mask_default; TPX] };
                Some(raw.iter().flat_map(|&v| [v, v, v, 255]).collect())
            }
        };
        self.base.insert(coord, px.map(Arc::new));
    }

    fn selection_tile(&mut self, coord: TileCoord) -> Option<Arc<Vec<u8>>> {
        let sel = self.selection.as_ref()?;
        self.sel_cache
            .entry(coord)
            .or_insert_with(|| {
                let t = sel.materialize_tile(coord);
                (t.len() == TPX).then(|| Arc::new(t))
            })
            .clone()
    }

    /// Commits pending tiles (stamped since the last call) onto their base pixels.
    /// Returns straight RGBA8 tiles ready for `apply_gpu_committed_tiles` /
    /// `apply_gpu_committed_mask_tiles`.
    pub fn take_live_tiles(&mut self) -> Vec<(TileCoord, Vec<u8>)> {
        let coords: Vec<TileCoord> = self.pending.drain().collect();
        self.commit_coords(&coords)
    }

    /// Forgets which tiles changed since the last live update (no pixels are produced).
    pub fn discard_pending(&mut self) {
        self.pending.clear();
    }

    /// Final pixels of every tile the stroke touched (pen-up commit).
    pub fn commit_all_tiles(&mut self) -> Vec<(TileCoord, Vec<u8>)> {
        self.pending.clear();
        let coords: Vec<TileCoord> = self.acc.keys().copied().collect();
        self.commit_coords(&coords)
    }

    fn commit_coords(&mut self, coords: &[TileCoord]) -> Vec<(TileCoord, Vec<u8>)> {
        let jobs: Vec<(TileCoord, Option<Arc<Vec<u8>>>, Option<Arc<Vec<u8>>>)> = coords
            .iter()
            .map(|&c| {
                let sel = self.selection_tile(c);
                let base = self.base.get(&c).cloned().flatten();
                (c, base, sel)
            })
            .collect();
        let acc = &self.acc;
        let cfg = &self.commit;
        jobs.into_par_iter()
            .map(|(c, base, sel)| {
                let out = commit_tile(cfg, acc.get(&c).map(|t| &t[..]), base.as_deref().map(|v| &v[..]), sel.as_deref().map(|v| &v[..]));
                (c, out)
            })
            .collect()
    }

    /// Selection strokes: stroke alpha per touched tile (already scaled back to full strength).
    pub fn selection_alpha_tiles(&self) -> Vec<(TileCoord, Vec<u8>)> {
        self.acc
            .iter()
            .map(|(&c, t)| {
                let a: Vec<u8> = t
                    .chunks_exact(4)
                    .map(|p| ((u32::from(p[3]) * 255 + 32767) / 65535) as u8)
                    .collect();
                (c, a)
            })
            .collect()
    }
}

#[allow(clippy::too_many_arguments)]
fn rasterize_tile(
    raster: &RasterCfg,
    pre: &[PreDab],
    idx: &[u32],
    coord: TileCoord,
    tile: &mut [u16],
    doc_w: f32,
    doc_h: f32,
) {
    let ox = coord.tx as f32 * TS as f32;
    let oy = coord.ty as f32 * TS as f32;
    const SCALE: f32 = 65535.0;
    const INV: f32 = 1.0 / 65535.0;
    for &i in idx {
        let d = &pre[i as usize];
        // Pixel rect of this dab inside the tile (and the document).
        let px0 = ((d.cx - d.ex - ox).floor().max(0.0)) as usize;
        let py0 = ((d.cy - d.ey - oy).floor().max(0.0)) as usize;
        let px1 = ((d.cx + d.ex - ox).ceil().min(TS as f32).min(doc_w - ox)).max(0.0) as usize;
        let py1 = ((d.cy + d.ey - oy).ceil().min(TS as f32).min(doc_h - oy)).max(0.0) as usize;
        if px1 <= px0 || py1 <= py0 {
            continue;
        }
        for py in py0..py1 {
            let doc_y = oy + py as f32 + 0.5;
            let row = py * TS;
            for px in px0..px1 {
                let doc_x = ox + px as f32 + 0.5;
                let o = (row + px) * 4;
                let mut acc = [
                    f32::from(tile[o]) * INV,
                    f32::from(tile[o + 1]) * INV,
                    f32::from(tile[o + 2]) * INV,
                    f32::from(tile[o + 3]) * INV,
                ];
                let before = acc;
                raster.composite(&mut acc, d, doc_x, doc_y);
                if acc != before {
                    for k in 0..4 {
                        tile[o + k] = (acc[k].clamp(0.0, 1.0) * SCALE + 0.5) as u16;
                    }
                }
            }
        }
    }
}

const BAYER: [f32; 16] = [
    0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0,
];

#[inline(always)]
fn dither_u8(v: f32, d: f32) -> u8 {
    if v <= 0.0001 {
        return 0;
    }
    if v >= 0.9999 {
        return 255;
    }
    (v * 255.0 + d).round().clamp(0.0, 255.0) as u8
}

const BLEND_BY_CODE: [BlendMode; 28] = [
    BlendMode::Normal,
    BlendMode::Multiply,
    BlendMode::Screen,
    BlendMode::Overlay,
    BlendMode::Darken,
    BlendMode::Lighten,
    BlendMode::ColorDodge,
    BlendMode::ColorBurn,
    BlendMode::HardLight,
    BlendMode::SoftLight,
    BlendMode::Difference,
    BlendMode::Exclusion,
    BlendMode::PassThrough,
    BlendMode::LinearBurn,
    BlendMode::AddGlow,
    BlendMode::ColorDodgeGlow,
    BlendMode::Divide,
    BlendMode::VividLight,
    BlendMode::LinearLight,
    BlendMode::PinLight,
    BlendMode::HardMix,
    BlendMode::Subtract,
    BlendMode::DarkerColor,
    BlendMode::LighterColor,
    BlendMode::Hue,
    BlendMode::Saturation,
    BlendMode::Color,
    BlendMode::Luminosity,
];

/// `cs_commit` for one tile. `acc` = premultiplied u16 stroke, `base` = straight RGBA8 layer
/// pixels before the stroke, `sel` = 8-bit selection alpha.
fn commit_tile(cfg: &CommitCfg, acc: Option<&[u16]>, base: Option<&[u8]>, sel: Option<&[u8]>) -> Vec<u8> {
    let mut out = match base {
        Some(b) => b.to_vec(),
        None => vec![0u8; BYTES_32BIT],
    };
    let Some(acc) = acc else {
        return out;
    };
    let blend_mode = BLEND_BY_CODE[(cfg.combine as usize).min(27)];
    const INV16: f32 = 1.0 / 65535.0;
    for i in 0..TPX {
        let sa16 = acc[i * 4 + 3];
        if sa16 == 0 {
            if cfg.mono_layer {
                let a = out[i * 4 + 3];
                if a >= 128 {
                    out[i * 4 + 3] = 255;
                } else {
                    out[i * 4..i * 4 + 4].fill(0);
                }
            }
            continue;
        }
        let s_a = f32::from(sa16) * INV16;
        let sel_a = sel.map_or(1.0, |s| f32::from(s[i]) * (1.0 / 255.0));
        let stroke_a = (s_a * cfg.opacity * sel_a).clamp(0.0, 1.0);
        let o = i * 4;
        let dst_rgb = [
            f32::from(out[o]) / 255.0,
            f32::from(out[o + 1]) / 255.0,
            f32::from(out[o + 2]) / 255.0,
        ];
        let dst_a = f32::from(out[o + 3]) / 255.0;
        let mut res = [dst_rgb[0], dst_rgb[1], dst_rgb[2], dst_a];
        if stroke_a > 0.0005 {
            let src_rgb = if s_a > 0.0005 {
                let inv = 1.0 / s_a;
                [
                    (f32::from(acc[o]) * INV16 * inv).clamp(0.0, 1.0),
                    (f32::from(acc[o + 1]) * INV16 * inv).clamp(0.0, 1.0),
                    (f32::from(acc[o + 2]) * INV16 * inv).clamp(0.0, 1.0),
                ]
            } else {
                [0.0; 3]
            };
            if cfg.is_bg_eraser {
                if cfg.alpha_locked {
                    if dst_a > 0.0005 {
                        for k in 0..3 {
                            res[k] = dst_rgb[k] + (cfg.bg[k] - dst_rgb[k]) * stroke_a;
                        }
                    }
                } else {
                    let out_a = (stroke_a + dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0);
                    for k in 0..3 {
                        res[k] = ((cfg.bg[k] * stroke_a + dst_rgb[k] * dst_a * (1.0 - stroke_a)) / out_a.max(1e-5)).clamp(0.0, 1.0);
                    }
                    res[3] = out_a;
                }
            } else if cfg.is_eraser {
                if !cfg.alpha_locked {
                    let new_a = (dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0);
                    res = if new_a > 0.0005 {
                        [dst_rgb[0], dst_rgb[1], dst_rgb[2], new_a]
                    } else {
                        [0.0; 4]
                    };
                }
            } else if cfg.pigment > 0.005 && dst_a > 0.0005 {
                res = merge_pigment_stroke_pixel(
                    dst_rgb, dst_a, src_rgb, stroke_a, cfg.combine, cfg.alpha_locked, cfg.pigment,
                );
            } else if cfg.combine == 29 {
                if !cfg.alpha_locked {
                    let inv_da = 1.0 - dst_a;
                    let out_a = (dst_a + stroke_a * inv_da).clamp(0.0, 1.0);
                    if out_a > 0.0005 {
                        for k in 0..3 {
                            res[k] = ((dst_rgb[k] * dst_a + src_rgb[k] * stroke_a * inv_da) / out_a).clamp(0.0, 1.0);
                        }
                        res[3] = out_a;
                    }
                }
            } else if cfg.combine == 31 {
                let target_a = if cfg.alpha_locked { dst_a } else { dst_a.max(stroke_a) };
                if target_a > 0.0005 {
                    let over_a = stroke_a + dst_a * (1.0 - stroke_a);
                    let t = if cfg.alpha_locked {
                        stroke_a
                    } else {
                        stroke_a / over_a.max(1e-5)
                    }
                    .clamp(0.0, 1.0);
                    for k in 0..3 {
                        res[k] = (dst_rgb[k] + (src_rgb[k] - dst_rgb[k]) * t).clamp(0.0, 1.0);
                    }
                    res[3] = target_a;
                }
            } else if cfg.combine == 28 {
                let out_a = if cfg.alpha_locked {
                    dst_a
                } else {
                    (stroke_a + dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0)
                };
                if out_a > 0.0005 {
                    for k in 0..3 {
                        let add = (dst_rgb[k] * dst_a + src_rgb[k] * stroke_a).clamp(0.0, out_a);
                        res[k] = (add / out_a).clamp(0.0, 1.0);
                    }
                    res[3] = out_a;
                }
            } else {
                let plain = cfg.combine == 0 || dst_a <= 0.0005;
                let blended = if plain {
                    src_rgb
                } else {
                    [
                        blend_channel(blend_mode, dst_rgb[0], src_rgb[0]),
                        blend_channel(blend_mode, dst_rgb[1], src_rgb[1]),
                        blend_channel(blend_mode, dst_rgb[2], src_rgb[2]),
                    ]
                };
                if cfg.alpha_locked {
                    if dst_a > 0.0005 {
                        for k in 0..3 {
                            res[k] = (dst_rgb[k] + (blended[k] - dst_rgb[k]) * stroke_a).clamp(0.0, 1.0);
                        }
                    }
                } else {
                    let out_a = (stroke_a + dst_a * (1.0 - stroke_a)).clamp(0.0, 1.0);
                    if out_a > 0.0005 {
                        for k in 0..3 {
                            let premul = blended[k] * (stroke_a * dst_a)
                                + src_rgb[k] * (stroke_a * (1.0 - dst_a))
                                + dst_rgb[k] * (dst_a * (1.0 - stroke_a));
                            res[k] = (premul / out_a).clamp(0.0, 1.0);
                        }
                        res[3] = out_a;
                    }
                }
            }
        }
        if cfg.mono_layer {
            if res[3] >= 0.5 {
                res[3] = 1.0;
            } else {
                res = [0.0; 4];
            }
        }
        let x = i % TS;
        let y = i / TS;
        let d = if cfg.mono_layer {
            0.0
        } else {
            ((BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16.0 - 0.5) * 0.875
        };
        out[o] = dither_u8(res[0], d);
        out[o + 1] = dither_u8(res[1], d);
        out[o + 2] = dither_u8(res[2], d);
        out[o + 3] = dither_u8(res[3], d);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_brush(size: f32, color: [f32; 3]) -> NativeBrushConfig {
        let mut b = NativeBrushConfig::from_basic_params(&crate::types::BrushParams::default());
        b.size = size;
        b.fg_color = color;
        b.opacity = 1.0;
        b.hardness = 1.0;
        b.anti_alias = 2;
        b.tip_key = None;
        b.sub_tip_keys.clear();
        b
    }

    fn dab(cx: f32, cy: f32, r: f32, rgba: [f32; 4]) -> GpuBrushDab {
        GpuBrushDab {
            pos_size: [cx, cy, r, r],
            rot_tip: [1.0, 0.0, 0.0, 1.0],
            color_rgba: rgba,
            bg_grain: [1.0, 1.0, 1.0, 0.0],
            extra: [1.0, 1.0, 1.0, 0.0],
        }
    }

    #[test]
    fn round_dab_fills_center_and_leaves_outside_untouched() {
        let brush = round_brush(40.0, [1.0, 0.0, 0.0]);
        let mut s = CpuStroke::new(&brush, None, CpuStrokeTarget::Raster, false, false, None, 0, 512, 512);
        let newly = s.stamp(&[dab(100.0, 100.0, 20.0, [1.0, 0.0, 0.0, 1.0])]);
        assert_eq!(newly, vec![TileCoord::new(0, 0)]);
        s.set_base_tile(TileCoord::new(0, 0), None, None);
        let tiles = s.take_live_tiles();
        assert_eq!(tiles.len(), 1);
        let px = |x: usize, y: usize| {
            let o = (y * TS + x) * 4;
            [tiles[0].1[o], tiles[0].1[o + 1], tiles[0].1[o + 2], tiles[0].1[o + 3]]
        };
        assert_eq!(px(100, 100), [255, 0, 0, 255]);
        assert_eq!(px(100, 125)[3], 0, "outside the 20 px radius");
        let edge = px(119, 100)[3];
        assert!(edge > 0, "anti-aliased edge keeps coverage");
    }

    #[test]
    fn eraser_removes_alpha_from_base_pixels() {
        let mut brush = round_brush(40.0, [0.0, 0.0, 0.0]);
        brush.is_eraser = true;
        let mut s = CpuStroke::new(&brush, None, CpuStrokeTarget::Raster, false, false, None, 0, 512, 512);
        let base = Arc::new(TileData::new_solid(
            crate::tiles::TileFormat::Color32Bit,
            crate::tiles::TileKind::Raster,
            [0, 0, 255, 255],
        ));
        s.stamp(&[dab(50.0, 50.0, 10.0, [0.0, 0.0, 0.0, 1.0])]);
        s.set_base_tile(TileCoord::new(0, 0), Some(&base), None);
        let tiles = s.take_live_tiles();
        let o = (50 * TS + 50) * 4;
        assert_eq!(tiles[0].1[o + 3], 0, "erased center");
        let o2 = (200 * TS + 200) * 4;
        assert_eq!(&tiles[0].1[o2..o2 + 4], &[0, 0, 255, 255], "untouched pixel keeps base");
    }

    /// "Pigment" blending works for every brush here too: the CPU renderer has no Color Mixing.
    #[test]
    fn translucent_blue_over_yellow_is_green_with_pigment_blending_only() {
        let paint = |pigment: bool| {
            let mut brush = round_brush(40.0, [0.0, 0.13, 0.52]);
            brush.opacity = 0.5;
            brush.perceptual_mixing = pigment;
            let mut s = CpuStroke::new(&brush, None, CpuStrokeTarget::Raster, false, false, None, 0, 256, 256);
            let base = Arc::new(TileData::new_solid(
                crate::tiles::TileFormat::Color32Bit,
                crate::tiles::TileKind::Raster,
                [252, 211, 0, 255],
            ));
            s.stamp(&[dab(64.0, 64.0, 20.0, [0.0, 0.13, 0.52, 1.0])]);
            s.set_base_tile(TileCoord::new(0, 0), Some(&base), None);
            let o = (64 * TS + 64) * 4;
            let px = &s.take_live_tiles()[0].1[o..o + 4];
            [px[0], px[1], px[2], px[3]]
        };
        let [r, g, b, a] = paint(true);
        assert!(g > r.saturating_add(20) && g > b.saturating_add(20) && a == 255, "pigment: {r} {g} {b}");
        let [r, g, _, _] = paint(false);
        assert!(g <= r, "regular blending stays grey: {r} {g}");
    }

    #[test]
    fn opacity_ceiling_caps_buildup_in_normal_mode() {
        let brush = round_brush(40.0, [0.0, 0.0, 0.0]);
        let mut s = CpuStroke::new(&brush, None, CpuStrokeTarget::Raster, false, false, None, 0, 256, 256);
        let mut d = dab(64.0, 64.0, 20.0, [0.0, 0.0, 0.0, 0.3]);
        d.extra[0] = 0.5; // opacity ceiling 50 %
        let dabs = vec![d; 20];
        s.stamp(&dabs);
        s.set_base_tile(TileCoord::new(0, 0), None, None);
        let tiles = s.take_live_tiles();
        let a = tiles[0].1[(64 * TS + 64) * 4 + 3];
        assert!((126..=129).contains(&a), "alpha {a} must stop at the 50 % ceiling");
    }

    #[test]
    fn black_r8_tip_mode_reports_mode_3() {
        let mut store = CpuTipStore::new();
        let mut rgba = vec![0u8; 8 * 8 * 4];
        for p in rgba.chunks_exact_mut(4) {
            p[3] = 255;
        }
        store
            .upload("blk".into(), BrushTextureKind::Tip, false, 8, 8, rgba)
            .unwrap();
        let mut brush = round_brush(10.0, [1.0, 0.0, 0.0]);
        brush.tip_key = Some("blk".into());
        let set = store.resolve(&brush).expect("tip set");
        assert_eq!(set.mode, 3);
        assert_eq!(store.metrics(&brush), (1, 1.0));
    }
}
