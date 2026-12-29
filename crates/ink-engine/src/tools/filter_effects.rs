//! Color, sharpening, artistic and edge filters (`filter_effects.rs`).
//!
//! Pure RGBA8 (straight alpha) pixel algorithms behind the newer `FilterSpec` variants. Every
//! function takes a `w×h` buffer and returns a new one of the same size, runs on Rayon, and is
//! deterministic, so the live preview and the applied result always match.
//!
//! `origin` is the document position of the buffer's top-left pixel. Pattern filters (halftone,
//! mosaic, ordered dithering) anchor their grid to the document with it, so filtering a selection
//! lines up with the same filter used elsewhere on the canvas.

use super::filters::{gaussian_blur_rgba8, hsl_to_rgb, rgb_to_hsl};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HueColorModel {
    #[default]
    Hsl,
    Hsv,
}

/// Hue / saturation / lightness offsets for one hue range (`hue` -180..180, others -100..100).
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HueRangeAdjust {
    pub hue: f32,
    pub saturation: f32,
    pub lightness: f32,
}

impl HueRangeAdjust {
    fn is_identity(&self) -> bool {
        self.hue == 0.0 && self.saturation == 0.0 && self.lightness == 0.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesaturateMethod {
    #[default]
    Luminosity,
    Lightness,
    Average,
    Max,
    Min,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HalftoneMode {
    /// One ink color; dot size follows the darkness of the artwork.
    #[default]
    Mono,
    /// Dots take the color of the artwork below them.
    Color,
    /// Four rotated cyan / magenta / yellow / black screens, like offset printing.
    Cmyk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HalftonePattern {
    #[default]
    Dot,
    Line,
    Diamond,
}

#[derive(Debug, Clone, Copy)]
pub struct HalftoneParams {
    pub mode: HalftoneMode,
    pub pattern: HalftonePattern,
    pub size: f32,
    pub angle: f32,
    pub ink: [u8; 3],
    pub transparent: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EdgeOutput {
    #[default]
    DarkLines,
    LightLines,
    TransparentLines,
}

const INV_255: f32 = 1.0 / 255.0;
/// Pixels handed to one Rayon task by the per-pixel color filters.
const COLOR_CHUNK_BYTES: usize = 16 * 1024;

#[inline]
fn to_u8(v: f32) -> u8 {
    v.round().clamp(0.0, 255.0) as u8
}

#[inline]
fn luma(px: &[u8]) -> f32 {
    px[0] as f32 * 0.299 + px[1] as f32 * 0.587 + px[2] as f32 * 0.114
}

fn map_visible_pixels(src: &[u8], f: impl Fn(&mut [u8]) + Sync) -> Vec<u8> {
    let mut out = src.to_vec();
    out.par_chunks_mut(COLOR_CHUNK_BYTES).for_each(|chunk| {
        for px in chunk.chunks_exact_mut(4) {
            if px[3] > 0 {
                f(px);
            }
        }
    });
    out
}

// ============================================================================
// Color
// ============================================================================

fn rgb_to_hsv(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let max = r.max(g).max(b);
    let d = max - r.min(g).min(b);
    if d < 1e-6 {
        return (0.0, 0.0, max);
    }
    (rgb_to_hsl(r, g, b).0, d / max, max)
}

fn hsv_to_rgb(h: f32, s: f32, v: f32) -> (f32, f32, f32) {
    let h6 = h.rem_euclid(1.0) * 6.0;
    let channel = |n: f32| {
        let k = (n + h6).rem_euclid(6.0);
        v - v * s * k.min(4.0 - k).clamp(0.0, 1.0)
    };
    (channel(5.0), channel(3.0), channel(1.0))
}

/// How strongly a hue (degrees) belongs to the 60°-wide range centered on `center`: full within
/// 15°, fading to zero at 45°. The six ranges always add up to exactly 1.
fn hue_range_weight(hue_deg: f32, center: f32) -> f32 {
    let d = (hue_deg - center).rem_euclid(360.0);
    let dist = d.min(360.0 - d);
    ((45.0 - dist) / 30.0).clamp(0.0, 1.0)
}

/// `d` in -1..1. Neutral pixels stay neutral: they have no hue to strengthen.
fn shift_saturation(s: f32, d: f32) -> f32 {
    if d >= 0.0 {
        (s / (1.0 - d).max(0.01)).min(1.0)
    } else {
        s * (1.0 + d)
    }
}

fn shift_lightness(l: f32, d: f32) -> f32 {
    if d >= 0.0 {
        l + (1.0 - l) * d
    } else {
        l * (1.0 + d)
    }
}

/// HSL / HSV adjustment with a master offset plus one per hue range (reds, yellows, greens, cyans,
/// blues, magentas). `colorize` tints everything with the master hue instead.
pub fn hsl_adjust_rgba8(
    src: &[u8],
    model: HueColorModel,
    colorize: bool,
    master: HueRangeAdjust,
    ranges: &[HueRangeAdjust],
) -> Vec<u8> {
    if !colorize && master.is_identity() && ranges.iter().all(HueRangeAdjust::is_identity) {
        return src.to_vec();
    }
    let unit = |v: f32| (v / 100.0).clamp(-1.0, 1.0);
    map_visible_pixels(src, |px| {
        let r = px[0] as f32 * INV_255;
        let g = px[1] as f32 * INV_255;
        let b = px[2] as f32 * INV_255;
        let (nr, ng, nb) = if colorize {
            let l = shift_lightness(luma(px) * INV_255, unit(master.lightness));
            let s = (unit(master.saturation) + 1.0) * 0.5;
            hsl_to_rgb((master.hue / 360.0).rem_euclid(1.0), s, l)
        } else {
            let (h, s, l) = match model {
                HueColorModel::Hsl => rgb_to_hsl(r, g, b),
                HueColorModel::Hsv => rgb_to_hsv(r, g, b),
            };
            let (mut dh, mut ds, mut dl) = (master.hue, master.saturation, master.lightness);
            // Near-gray pixels have an unreliable hue, so range edits fade out on them.
            let chroma = r.max(g).max(b) - r.min(g).min(b);
            let colorfulness = (chroma / 0.08).min(1.0);
            if colorfulness > 0.0 {
                for (i, range) in ranges.iter().take(6).enumerate() {
                    let w = hue_range_weight(h * 360.0, i as f32 * 60.0) * colorfulness;
                    dh += range.hue * w;
                    ds += range.saturation * w;
                    dl += range.lightness * w;
                }
            }
            let nh = (h + dh / 360.0).rem_euclid(1.0);
            let ns = shift_saturation(s, unit(ds));
            let nl = shift_lightness(l, unit(dl));
            match model {
                HueColorModel::Hsl => hsl_to_rgb(nh, ns, nl),
                HueColorModel::Hsv => hsv_to_rgb(nh, ns, nl),
            }
        };
        px[0] = to_u8(nr * 255.0);
        px[1] = to_u8(ng * 255.0);
        px[2] = to_u8(nb * 255.0);
    })
}

pub fn desaturate_rgba8(src: &[u8], method: DesaturateMethod) -> Vec<u8> {
    map_visible_pixels(src, |px| {
        let max = px[0].max(px[1]).max(px[2]);
        let min = px[0].min(px[1]).min(px[2]);
        let v = match method {
            DesaturateMethod::Luminosity => to_u8(luma(px)),
            DesaturateMethod::Lightness => to_u8((max as f32 + min as f32) * 0.5),
            DesaturateMethod::Average => {
                to_u8((px[0] as f32 + px[1] as f32 + px[2] as f32) / 3.0)
            }
            DesaturateMethod::Max => max,
            DesaturateMethod::Min => min,
        };
        px[..3].fill(v);
    })
}

/// Stretches the used tonal range to full black..white, ignoring `clip` percent of the pixels at
/// each end. `per_channel` stretches R, G and B separately, which also removes a color cast.
pub fn auto_contrast_rgba8(src: &[u8], clip: f32, per_channel: bool) -> Vec<u8> {
    let hist = src
        .par_chunks(COLOR_CHUNK_BYTES)
        .fold(
            || vec![[0u64; 256]; 3],
            |mut h, chunk| {
                for px in chunk.chunks_exact(4).filter(|px| px[3] > 0) {
                    for c in 0..3 {
                        h[c][px[c] as usize] += 1;
                    }
                }
                h
            },
        )
        .reduce(
            || vec![[0u64; 256]; 3],
            |mut a, b| {
                for c in 0..3 {
                    for i in 0..256 {
                        a[c][i] += b[c][i];
                    }
                }
                a
            },
        );

    let stretch_lut = |h: &[u64; 256]| -> [u8; 256] {
        let total: u64 = h.iter().sum();
        let skip = (total as f64 * f64::from(clip.clamp(0.0, 20.0)) / 100.0) as u64;
        let past_skip = |seen: &mut u64, i: usize| {
            *seen += h[i];
            *seen > skip
        };
        let (mut below, mut above) = (0u64, 0u64);
        let lo = (0..256).find(|&i| past_skip(&mut below, i)).unwrap_or(0) as f32;
        let hi = (0..256).rev().find(|&i| past_skip(&mut above, i)).unwrap_or(255) as f32;
        std::array::from_fn(|i| {
            if hi <= lo {
                i as u8
            } else {
                to_u8((i as f32 - lo) / (hi - lo) * 255.0)
            }
        })
    };

    let luts: [[u8; 256]; 3] = if per_channel {
        std::array::from_fn(|c| stretch_lut(&hist[c]))
    } else {
        let combined: [u64; 256] = std::array::from_fn(|i| hist[0][i] + hist[1][i] + hist[2][i]);
        [stretch_lut(&combined); 3]
    };
    map_visible_pixels(src, |px| {
        for c in 0..3 {
            px[c] = luts[c][px[c] as usize];
        }
    })
}

/// Turns `key` transparent and removes its contribution from every other color, so the result laid
/// over a `key`-colored background looks like the original. Colors within `tolerance` percent of
/// `key` become fully transparent.
pub fn color_to_alpha_rgba8(src: &[u8], key: [u8; 3], tolerance: f32) -> Vec<u8> {
    let tol = (tolerance / 100.0).clamp(0.0, 0.99);
    let key_f = key.map(|c| c as f32 * INV_255);
    map_visible_pixels(src, |px| {
        let mut dist = 0.0f32;
        for c in 0..3 {
            let v = px[c] as f32 * INV_255;
            let k = key_f[c];
            let room = if v > k { 1.0 - k } else { k };
            if room > 0.0 {
                dist = dist.max((v - k).abs() / room);
            }
        }
        let keep = ((dist - tol) / (1.0 - tol)).clamp(0.0, 1.0);
        if keep <= 0.0 {
            px[3] = 0;
            return;
        }
        for c in 0..3 {
            let v = px[c] as f32 * INV_255;
            px[c] = to_u8((key_f[c] + (v - key_f[c]) / dist) * 255.0);
        }
        px[3] = to_u8(px[3] as f32 * keep);
    })
}

// ============================================================================
// Sharpen, edges & emboss
// ============================================================================

/// 3×3 sharpening (`strength` 0..100). Neighbors count by their opacity, so the border of a shape
/// on a transparent layer gets no halo.
pub fn sharpen_rgba8(src: &[u8], w: usize, h: usize, strength: f32) -> Vec<u8> {
    let k = (strength / 100.0).clamp(0.0, 1.0);
    let mut out = src.to_vec();
    if w == 0 || h == 0 || k <= 0.0 {
        return out;
    }
    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            let o = (y * w + x) * 4;
            if src[o + 3] == 0 {
                continue;
            }
            let mut detail = [0.0f32; 3];
            let mut add = |n: usize| {
                let weight = src[n + 3] as f32 * INV_255;
                for c in 0..3 {
                    detail[c] += (src[o + c] as f32 - src[n + c] as f32) * weight;
                }
            };
            if x > 0 {
                add(o - 4);
            }
            if x + 1 < w {
                add(o + 4);
            }
            if y > 0 {
                add(o - w * 4);
            }
            if y + 1 < h {
                add(o + w * 4);
            }
            for c in 0..3 {
                row[x * 4 + c] = to_u8(src[o + c] as f32 + detail[c] * k);
            }
        }
    });
    out
}

/// RGB of a pixel as it looks on white paper, so line art on a transparent layer has edges too.
#[inline]
fn over_white(src: &[u8], o: usize) -> [f32; 3] {
    let a = src[o + 3] as f32 * INV_255;
    std::array::from_fn(|c| src[o + c] as f32 * a + 255.0 * (1.0 - a))
}

/// Sobel edge detection (`strength` in percent, 100 = a full black/white step gives a full line).
pub fn edge_detect_rgba8(
    src: &[u8],
    w: usize,
    h: usize,
    strength: f32,
    output: EdgeOutput,
) -> Vec<u8> {
    let mut out = src.to_vec();
    if w == 0 || h == 0 {
        return out;
    }
    let gain = (strength / 100.0).clamp(0.0, 10.0) * 0.25;
    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let ys = [y.saturating_sub(1), y, (y + 1).min(h - 1)];
        for x in 0..w {
            let o = x * 4;
            if row[o + 3] == 0 && output != EdgeOutput::TransparentLines {
                continue;
            }
            let xs = [x.saturating_sub(1), x, (x + 1).min(w - 1)];
            let at = |ix: usize, iy: usize| over_white(src, (ys[iy] * w + xs[ix]) * 4);
            let (tl, tc, tr) = (at(0, 0), at(1, 0), at(2, 0));
            let (ml, mr) = (at(0, 1), at(2, 1));
            let (bl, bc, br) = (at(0, 2), at(1, 2), at(2, 2));
            let mut edge = 0.0f32;
            for c in 0..3 {
                let gx = tr[c] + 2.0 * mr[c] + br[c] - tl[c] - 2.0 * ml[c] - bl[c];
                let gy = bl[c] + 2.0 * bc[c] + br[c] - tl[c] - 2.0 * tc[c] - tr[c];
                edge = edge.max(gx.hypot(gy));
            }
            let e = to_u8(edge * gain);
            match output {
                EdgeOutput::DarkLines => row[o..o + 3].fill(255 - e),
                EdgeOutput::LightLines => row[o..o + 3].fill(e),
                EdgeOutput::TransparentLines => {
                    row[o..o + 3].fill(0);
                    row[o + 3] = e;
                }
            }
        }
    });
    out
}

/// Relief lit from `angle` degrees. `keep_color` adds the relief to the artwork instead of gray.
pub fn emboss_rgba8(
    src: &[u8],
    w: usize,
    h: usize,
    angle: f32,
    height: f32,
    amount: f32,
    keep_color: bool,
) -> Vec<u8> {
    let mut out = src.to_vec();
    if w == 0 || h == 0 {
        return out;
    }
    let reach = height.clamp(1.0, 50.0);
    let dx = (angle.to_radians().cos() * reach).round() as i32;
    let dy = (-angle.to_radians().sin() * reach).round() as i32;
    let gain = (amount / 100.0).clamp(0.0, 10.0) * 0.5;
    let light_at = |x: i32, y: i32| {
        let cx = x.clamp(0, w as i32 - 1) as usize;
        let cy = y.clamp(0, h as i32 - 1) as usize;
        let c = over_white(src, (cy * w + cx) * 4);
        c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114
    };
    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        for (x, px) in row.chunks_exact_mut(4).enumerate() {
            if px[3] == 0 {
                continue;
            }
            let (x, y) = (x as i32, y as i32);
            let relief = (light_at(x - dx, y - dy) - light_at(x + dx, y + dy)) * gain;
            for c in px[..3].iter_mut() {
                let base = if keep_color { *c as f32 } else { 128.0 };
                *c = to_u8(base + relief);
            }
        }
    });
    out
}

// ============================================================================
// Artistic
// ============================================================================

/// Fraction (0..1) of a pixel covered by ink. `du`/`dv` are the offsets from the cell center in
/// cells (-0.5..0.5) and `tone` is the wanted ink density.
fn halftone_coverage(pattern: HalftonePattern, du: f32, dv: f32, tone: f32, size: f32) -> f32 {
    use std::f32::consts::TAU;
    let (level, slope) = match pattern {
        HalftonePattern::Dot => (0.5 - 0.25 * ((TAU * du).cos() + (TAU * dv).cos()), 2.2),
        HalftonePattern::Line => (dv.abs() * 2.0, 2.0),
        HalftonePattern::Diamond => (du.abs() + dv.abs(), 1.5),
    };
    let aa = (slope / size).min(1.0);
    // Stretched by the antialiasing width so that 0 leaves no specks and 1 leaves no holes.
    let threshold = tone * (1.0 + aa) - aa * 0.5;
    ((threshold - level) / aa + 0.5).clamp(0.0, 1.0)
}

pub fn halftone_rgba8(
    src: &[u8],
    w: usize,
    h: usize,
    origin: (i32, i32),
    params: &HalftoneParams,
) -> Vec<u8> {
    let mut out = src.to_vec();
    if w == 0 || h == 0 {
        return out;
    }
    let size = params.size.clamp(2.0, 100.0);
    // Each dot stands for the average color of its cell, not for the one pixel under its center.
    let average = gaussian_blur_rgba8(src, w, h, size);
    let cell_color = |gx: f32, gy: f32| -> [f32; 3] {
        let x = (gx - origin.0 as f32).floor().clamp(0.0, (w - 1) as f32) as usize;
        let y = (gy - origin.1 as f32).floor().clamp(0.0, (h - 1) as f32) as usize;
        let o = (y * w + x) * 4;
        if average[o + 3] == 0 {
            return [1.0; 3];
        }
        std::array::from_fn(|c| average[o + c] as f32 * INV_255)
    };
    // One rotated screen: ink coverage at a document position plus the color its cell stands for.
    let screen = |gx: f32, gy: f32, sin: f32, cos: f32, tone_of: &dyn Fn([f32; 3]) -> f32| {
        let u = (gx * cos + gy * sin) / size;
        let v = (gy * cos - gx * sin) / size;
        let (mut cu, cv) = (u.round(), v.round());
        let (du, dv) = (u - cu, v - cv);
        if params.pattern == HalftonePattern::Line {
            cu = u;
        }
        let color = cell_color((cu * cos - cv * sin) * size, (cu * sin + cv * cos) * size);
        (halftone_coverage(params.pattern, du, dv, tone_of(color), size), color)
    };
    let ink = params.ink.map(|c| c as f32 * INV_255);
    let angle = |deg: f32| (params.angle + deg).to_radians().sin_cos();
    let single = angle(0.0);
    let (cyan, magenta, yellow, black) = (angle(15.0), angle(75.0), angle(0.0), angle(45.0));
    let key = |c: [f32; 3]| 1.0 - c[0].max(c[1]).max(c[2]);
    let process = |c: [f32; 3], i: usize| {
        let k = key(c);
        if k >= 1.0 { 0.0 } else { (1.0 - c[i] - k) / (1.0 - k) }
    };

    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let gy = (y as i32 + origin.1) as f32 + 0.5;
        for (x, px) in row.chunks_exact_mut(4).enumerate() {
            if px[3] == 0 {
                continue;
            }
            let gx = (x as i32 + origin.0) as f32 + 0.5;
            let (coverage, color) = match params.mode {
                HalftoneMode::Mono => {
                    let (cov, _) = screen(gx, gy, single.0, single.1, &|c| {
                        1.0 - (c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114)
                    });
                    (cov, ink)
                }
                HalftoneMode::Color => {
                    let density = |c: [f32; 3]| 1.0 - c[0].min(c[1]).min(c[2]);
                    let (cov, cell) = screen(gx, gy, single.0, single.1, &density);
                    // The ink that averages back to the cell color when printed on white.
                    let d = density(cell).max(1e-3);
                    (cov, cell.map(|v| (1.0 - (1.0 - v) / d).clamp(0.0, 1.0)))
                }
                HalftoneMode::Cmyk => {
                    let c = screen(gx, gy, cyan.0, cyan.1, &|c| process(c, 0)).0;
                    let m = screen(gx, gy, magenta.0, magenta.1, &|c| process(c, 1)).0;
                    let y = screen(gx, gy, yellow.0, yellow.1, &|c| process(c, 2)).0;
                    let k = 1.0 - screen(gx, gy, black.0, black.1, &key).0;
                    (1.0, [(1.0 - c) * k, (1.0 - m) * k, (1.0 - y) * k])
                }
            };
            if params.transparent && params.mode != HalftoneMode::Cmyk {
                for c in 0..3 {
                    px[c] = to_u8(color[c] * 255.0);
                }
                px[3] = to_u8(px[3] as f32 * coverage);
            } else {
                for c in 0..3 {
                    px[c] = to_u8((1.0 - coverage + color[c] * coverage) * 255.0);
                }
            }
        }
    });
    out
}

/// Mosaic: every `size×size` block becomes its average color.
pub fn pixelize_rgba8(
    src: &[u8],
    w: usize,
    h: usize,
    origin: (i32, i32),
    size: u32,
) -> Vec<u8> {
    let mut out = src.to_vec();
    if w == 0 || h == 0 || size < 2 {
        return out;
    }
    let block = size as usize;
    // How far into its first block the buffer starts.
    let phase_x = origin.0.rem_euclid(size as i32) as usize;
    let phase_y = origin.1.rem_euclid(size as i32) as usize;
    let cols = (w + phase_x).div_ceil(block);
    let rows = (h + phase_y).div_ceil(block);
    let span = |i: usize, phase: usize, len: usize| {
        ((i * block).saturating_sub(phase), ((i + 1) * block - phase).min(len))
    };
    let averages: Vec<[u8; 4]> = (0..rows * cols)
        .into_par_iter()
        .map(|i| {
            let (x0, x1) = span(i % cols, phase_x, w);
            let (y0, y1) = span(i / cols, phase_y, h);
            let mut sum = [0u64; 4];
            for y in y0..y1 {
                for px in src[(y * w + x0) * 4..(y * w + x1) * 4].chunks_exact(4) {
                    let a = u64::from(px[3]);
                    for c in 0..3 {
                        sum[c] += u64::from(px[c]) * a;
                    }
                    sum[3] += a;
                }
            }
            if sum[3] == 0 {
                return [0; 4];
            }
            let count = ((x1 - x0) * (y1 - y0)) as u64;
            let mean = |v: u64, n: u64| ((v + n / 2) / n) as u8;
            [
                mean(sum[0], sum[3]),
                mean(sum[1], sum[3]),
                mean(sum[2], sum[3]),
                mean(sum[3], count),
            ]
        })
        .collect();
    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let base = (y + phase_y) / block * cols;
        for (x, px) in row.chunks_exact_mut(4).enumerate() {
            px.copy_from_slice(&averages[base + (x + phase_x) / block]);
        }
    });
    out
}

const OIL_MAX_BINS: usize = 32;

/// Oil paint: each pixel takes the average color of the most common brightness around it.
/// `detail` is the number of brightness steps told apart. Opacity is left untouched.
pub fn oil_paint_rgba8(src: &[u8], w: usize, h: usize, radius: u32, detail: u32) -> Vec<u8> {
    let mut out = src.to_vec();
    if w == 0 || h == 0 || radius == 0 {
        return out;
    }
    let r = radius.min(32) as usize;
    let bins = (detail as usize).clamp(2, OIL_MAX_BINS);
    let bin_of: Vec<u8> = src
        .par_chunks_exact(4)
        .map(|px| (luma(px) * (bins - 1) as f32 * INV_255).round() as u8)
        .collect();

    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let y0 = y.saturating_sub(r);
        let y1 = (y + r).min(h - 1);
        // Sliding window: per bin, the alpha-weighted color sum and the alpha sum.
        let mut acc = [[0u32; 4]; OIL_MAX_BINS];
        let slide = |acc: &mut [[u32; 4]; OIL_MAX_BINS], x: usize, enter: bool| {
            for yy in y0..=y1 {
                let i = yy * w + x;
                let a = u32::from(src[i * 4 + 3]);
                if a == 0 {
                    continue;
                }
                let bin = &mut acc[bin_of[i] as usize];
                let add = [
                    u32::from(src[i * 4]) * a,
                    u32::from(src[i * 4 + 1]) * a,
                    u32::from(src[i * 4 + 2]) * a,
                    a,
                ];
                for c in 0..4 {
                    if enter {
                        bin[c] += add[c];
                    } else {
                        bin[c] -= add[c];
                    }
                }
            }
        };
        for x in 0..r.min(w) {
            slide(&mut acc, x, true);
        }
        for (x, px) in row.chunks_exact_mut(4).enumerate() {
            if x + r < w {
                slide(&mut acc, x + r, true);
            }
            if x > r {
                slide(&mut acc, x - r - 1, false);
            }
            if px[3] == 0 {
                continue;
            }
            let top = acc[..bins].iter().map(|b| b[3]).max().unwrap_or(0).max(1) as f32;
            // Bins almost as common as the winner blend in, which keeps stroke borders smooth.
            let mut sum = [0.0f32; 3];
            let mut total = 0.0f32;
            for b in acc[..bins].iter().filter(|b| b[3] > 0) {
                let share = b[3] as f32 / top;
                let weight = share.powi(8);
                for c in 0..3 {
                    sum[c] += b[c] as f32 / b[3] as f32 * weight;
                }
                total += weight;
            }
            for c in 0..3 {
                px[c] = to_u8(sum[c] / total);
            }
        }
    });
    out
}

/// Real average color and pixel count of one occupied 5-bit-per-channel color bin.
#[derive(Clone, Copy)]
struct ColorBin {
    rgb: [f32; 3],
    count: f32,
}

#[inline]
fn rgb555(r: u8, g: u8, b: u8) -> usize {
    (r as usize >> 3) << 10 | (g as usize >> 3) << 5 | b as usize >> 3
}

/// Squared distance weighted for how sensitive the eye is to each channel.
#[inline]
fn color_distance(a: [f32; 3], b: [f32; 3]) -> f32 {
    let d: [f32; 3] = std::array::from_fn(|c| a[c] - b[c]);
    2.0 * d[0] * d[0] + 4.0 * d[1] * d[1] + 3.0 * d[2] * d[2]
}

fn nearest_index(palette: &[[f32; 3]], rgb: [f32; 3]) -> usize {
    let mut best = (0, f32::MAX);
    for (i, p) in palette.iter().enumerate() {
        let d = color_distance(*p, rgb);
        if d < best.1 {
            best = (i, d);
        }
    }
    best.0
}

fn mean_color(bins: &[ColorBin]) -> [f32; 3] {
    let total: f32 = bins.iter().map(|b| b.count).sum();
    std::array::from_fn(|c| bins.iter().map(|b| b.rgb[c] * b.count).sum::<f32>() / total.max(1.0))
}

/// Median-cut palette of at most `colors` entries, refined with a few k-means rounds.
fn build_palette(bins: &[ColorBin], colors: usize) -> Vec<[f32; 3]> {
    /// Channel with the largest weighted spread, and that spread.
    fn widest(bins: &[ColorBin]) -> (usize, f32) {
        let mean = mean_color(bins);
        (0..3)
            .map(|c| (c, bins.iter().map(|b| (b.rgb[c] - mean[c]).powi(2) * b.count).sum::<f32>()))
            .fold((0, 0.0), |best, cur| if cur.1 > best.1 { cur } else { best })
    }
    let mut boxes: Vec<(Vec<ColorBin>, usize, f32)> = Vec::with_capacity(colors);
    let (axis, spread) = widest(bins);
    boxes.push((bins.to_vec(), axis, spread));
    while boxes.len() < colors {
        let Some(split) = (0..boxes.len())
            .filter(|&i| boxes[i].0.len() > 1 && boxes[i].2 > 0.0)
            .max_by(|&a, &b| boxes[a].2.total_cmp(&boxes[b].2))
        else {
            break;
        };
        let (mut items, axis, _) = boxes.swap_remove(split);
        items.sort_by(|a, b| a.rgb[axis].total_cmp(&b.rgb[axis]));
        let half = items.iter().map(|b| b.count).sum::<f32>() * 0.5;
        let mut seen = 0.0;
        let cut = items
            .iter()
            .position(|b| {
                seen += b.count;
                seen >= half
            })
            .map_or(1, |i| i + 1)
            .clamp(1, items.len() - 1);
        let upper = items.split_off(cut);
        for part in [items, upper] {
            let (axis, spread) = widest(&part);
            boxes.push((part, axis, spread));
        }
    }
    let mut palette: Vec<[f32; 3]> = boxes.iter().map(|b| mean_color(&b.0)).collect();
    for _ in 0..4 {
        let mut groups: Vec<Vec<ColorBin>> = vec![Vec::new(); palette.len()];
        for bin in bins {
            groups[nearest_index(&palette, bin.rgb)].push(*bin);
        }
        for (entry, group) in palette.iter_mut().zip(&groups) {
            if !group.is_empty() {
                *entry = mean_color(group);
            }
        }
    }
    palette
}

#[rustfmt::skip]
const BAYER_8X8: [u8; 64] = [
     0, 32,  8, 40,  2, 34, 10, 42,
    48, 16, 56, 24, 50, 18, 58, 26,
    12, 44,  4, 36, 14, 46,  6, 38,
    60, 28, 52, 20, 62, 30, 54, 22,
     3, 35, 11, 43,  1, 33,  9, 41,
    51, 19, 59, 27, 49, 17, 57, 25,
    15, 47,  7, 39, 13, 45,  5, 37,
    63, 31, 55, 23, 61, 29, 53, 21,
];

/// Repaints the image with the `colors` that represent it best, optionally with ordered dithering.
pub fn reduce_colors_rgba8(
    src: &[u8],
    w: usize,
    origin: (i32, i32),
    colors: u32,
    dither: bool,
) -> Vec<u8> {
    const BINS: usize = 1 << 15;
    let mut sums = vec![[0u64; 4]; BINS];
    for px in src.chunks_exact(4).filter(|px| px[3] > 0) {
        let s = &mut sums[rgb555(px[0], px[1], px[2])];
        for c in 0..3 {
            s[c] += u64::from(px[c]);
        }
        s[3] += 1;
    }
    let bin_mean = |s: &[u64; 4]| -> [f32; 3] { std::array::from_fn(|c| s[c] as f32 / s[3] as f32) };
    let bins: Vec<ColorBin> = sums
        .iter()
        .filter(|s| s[3] > 0)
        .map(|s| ColorBin { rgb: bin_mean(s), count: s[3] as f32 })
        .collect();
    let mut out = src.to_vec();
    if bins.is_empty() || w == 0 {
        return out;
    }
    let colors = colors.clamp(2, 256) as usize;
    let palette = build_palette(&bins, colors);
    let lut: Vec<[u8; 3]> = sums
        .par_iter()
        .enumerate()
        .map(|(i, s)| {
            let rgb = if s[3] > 0 {
                bin_mean(s)
            } else {
                [i >> 10, i >> 5 & 31, i & 31].map(|v| (v * 8 + 4) as f32)
            };
            palette[nearest_index(&palette, rgb)].map(to_u8)
        })
        .collect();
    // Wide enough to bridge the typical gap between two palette colors.
    let spread = if dither { 128.0 / (colors as f32).cbrt() } else { 0.0 };
    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let by = (y as i32 + origin.1).rem_euclid(8) as usize * 8;
        for (x, px) in row.chunks_exact_mut(4).enumerate() {
            if px[3] == 0 {
                continue;
            }
            let bx = (x as i32 + origin.0).rem_euclid(8) as usize;
            let nudge = ((BAYER_8X8[by + bx] as f32 + 0.5) / 64.0 - 0.5) * spread;
            let [r, g, b]: [u8; 3] = std::array::from_fn(|c| to_u8(px[c] as f32 + nudge));
            px[..3].copy_from_slice(&lut[rgb555(r, g, b)]);
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: usize, h: usize, px: [u8; 4]) -> Vec<u8> {
        px.repeat(w * h)
    }

    /// Left half `a`, right half `b`.
    fn split(w: usize, h: usize, a: [u8; 4], b: [u8; 4]) -> Vec<u8> {
        (0..w * h).flat_map(|i| if i % w < w / 2 { a } else { b }).collect()
    }

    fn px(buf: &[u8], w: usize, x: usize, y: usize) -> [u8; 4] {
        buf[(y * w + x) * 4..][..4].try_into().unwrap()
    }

    fn mean(buf: &[u8], channel: usize) -> f32 {
        buf.chunks_exact(4).map(|p| p[channel] as f32).sum::<f32>() / (buf.len() / 4) as f32
    }

    fn halftone(mode: HalftoneMode, pattern: HalftonePattern) -> HalftoneParams {
        HalftoneParams { mode, pattern, size: 8.0, angle: 45.0, ink: [0; 3], transparent: false }
    }

    #[test]
    fn hue_range_weights_always_add_up_to_one() {
        for deg in 0..720 {
            let sum: f32 =
                (0..6).map(|i| hue_range_weight(deg as f32 * 0.5, i as f32 * 60.0)).sum();
            assert!((sum - 1.0).abs() < 1e-4, "hue {deg}: {sum}");
        }
    }

    #[test]
    fn hsv_round_trips() {
        for rgb in [[255, 0, 0], [12, 200, 90], [30, 40, 250], [77, 77, 77], [0, 0, 0]] {
            let [r, g, b] = rgb.map(|c| c as f32 / 255.0);
            let (h, s, v) = rgb_to_hsv(r, g, b);
            let (r2, g2, b2) = hsv_to_rgb(h, s, v);
            assert_eq!([r2, g2, b2].map(|c| to_u8(c * 255.0)), rgb.map(|c| c as u8));
        }
    }

    #[test]
    fn hsl_range_edits_only_touch_their_own_hues_and_never_tint_gray() {
        let src = [[220, 30, 30, 255], [30, 60, 220, 255], [128, 128, 128, 255]].concat();
        let mut ranges = [HueRangeAdjust::default(); 6];
        ranges[0].saturation = -100.0;
        for model in [HueColorModel::Hsl, HueColorModel::Hsv] {
            let out = hsl_adjust_rgba8(&src, model, false, HueRangeAdjust::default(), &ranges);
            let red = px(&out, 3, 0, 0);
            assert!(red[0].abs_diff(red[1]) <= 1 && red[1] == red[2], "red became {red:?}");
            assert_eq!(px(&out, 3, 1, 0), px(&src, 3, 1, 0));
            assert_eq!(px(&out, 3, 2, 0), px(&src, 3, 2, 0));

            let vivid = HueRangeAdjust { saturation: 80.0, hue: 40.0, ..Default::default() };
            let out = hsl_adjust_rgba8(&src, model, false, vivid, &[]);
            assert_eq!(px(&out, 3, 2, 0), [128, 128, 128, 255], "gray stays gray");
        }
    }

    #[test]
    fn colorize_gives_everything_the_chosen_hue() {
        let master = HueRangeAdjust { hue: 120.0, saturation: 50.0, lightness: 0.0 };
        let out = hsl_adjust_rgba8(&solid(1, 1, [128; 4]), HueColorModel::Hsl, true, master, &[]);
        assert!(out[1] > out[0] + 60 && out[0] == out[2], "{out:?}");
    }

    #[test]
    fn auto_contrast_reaches_black_and_white_and_leaves_flat_color_alone() {
        let src = split(8, 2, [80, 80, 80, 255], [160, 160, 160, 255]);
        let out = auto_contrast_rgba8(&src, 0.0, false);
        assert_eq!(px(&out, 8, 0, 0), [0, 0, 0, 255]);
        assert_eq!(px(&out, 8, 7, 0), [255, 255, 255, 255]);
        let gray = solid(4, 4, [90, 90, 90, 255]);
        assert_eq!(auto_contrast_rgba8(&gray, 0.5, true), gray);
    }

    #[test]
    fn color_to_alpha_restores_the_original_over_the_removed_color() {
        let key = [255u8, 255, 255];
        for src in [[200u8, 90, 40, 255], [255, 255, 255, 255], [0, 0, 0, 255], [250, 250, 255, 255]]
        {
            let out = color_to_alpha_rgba8(&src, key, 0.0);
            let a = out[3] as f32 / 255.0;
            for c in 0..3 {
                let back = out[c] as f32 * a + key[c] as f32 * (1.0 - a);
                assert!((back - src[c] as f32).abs() <= 1.5, "{src:?} -> {out:?}");
            }
        }
        assert_eq!(color_to_alpha_rgba8(&[255; 4], key, 0.0)[3], 0);
        assert_eq!(color_to_alpha_rgba8(&[0, 0, 0, 255], key, 0.0), [0, 0, 0, 255]);
        assert_eq!(color_to_alpha_rgba8(&[245, 245, 245, 255], key, 10.0)[3], 0);
    }

    #[test]
    fn sharpen_raises_edge_contrast_without_a_halo_at_transparency() {
        let src = split(8, 8, [100, 100, 100, 255], [150, 150, 150, 255]);
        let out = sharpen_rgba8(&src, 8, 8, 100.0);
        assert_eq!(px(&out, 8, 3, 4)[0], 50);
        assert_eq!(px(&out, 8, 4, 4)[0], 200);
        assert_eq!(px(&out, 8, 1, 4)[0], 100);
        let shape = split(8, 8, [100, 100, 100, 255], [0; 4]);
        assert_eq!(sharpen_rgba8(&shape, 8, 8, 100.0), shape);
    }

    #[test]
    fn edge_detect_draws_lines_only_where_colors_change() {
        let src = split(16, 8, [0, 0, 0, 255], [255, 255, 255, 255]);
        let dark = edge_detect_rgba8(&src, 16, 8, 100.0, EdgeOutput::DarkLines);
        assert_eq!(px(&dark, 16, 8, 4), [0, 0, 0, 255]);
        assert_eq!(px(&dark, 16, 2, 4), [255, 255, 255, 255]);
        let lines = edge_detect_rgba8(&src, 16, 8, 100.0, EdgeOutput::TransparentLines);
        assert_eq!(px(&lines, 16, 8, 4), [0, 0, 0, 255]);
        assert_eq!(px(&lines, 16, 2, 4)[3], 0);
    }

    #[test]
    fn emboss_is_flat_gray_away_from_edges() {
        let src = split(32, 8, [0, 0, 0, 255], [255, 255, 255, 255]);
        let out = emboss_rgba8(&src, 32, 8, 0.0, 2.0, 100.0, false);
        assert_eq!(px(&out, 32, 3, 4), [128, 128, 128, 255]);
        assert_ne!(px(&out, 32, 16, 4)[0], 128);
        let kept = emboss_rgba8(&src, 32, 8, 0.0, 2.0, 100.0, true);
        assert_eq!(px(&kept, 32, 3, 4), [0, 0, 0, 255]);
    }

    #[test]
    fn halftone_keeps_white_clean_black_solid_and_gray_balanced() {
        for pattern in [HalftonePattern::Dot, HalftonePattern::Line, HalftonePattern::Diamond] {
            for mode in [HalftoneMode::Mono, HalftoneMode::Color, HalftoneMode::Cmyk] {
                let p = halftone(mode, pattern);
                let white = solid(64, 64, [255; 4]);
                assert_eq!(halftone_rgba8(&white, 64, 64, (0, 0), &p), white, "{mode:?} {pattern:?}");
                let black = solid(64, 64, [0, 0, 0, 255]);
                assert_eq!(halftone_rgba8(&black, 64, 64, (0, 0), &p), black, "{mode:?} {pattern:?}");
            }
            let gray = solid(128, 128, [128, 128, 128, 255]);
            let p = halftone(HalftoneMode::Mono, pattern);
            let m = mean(&halftone_rgba8(&gray, 128, 128, (0, 0), &p), 0);
            assert!((m - 128.0).abs() < 14.0, "{pattern:?} mean {m}");
        }
    }

    #[test]
    fn halftone_grid_is_anchored_to_the_document() {
        let src = solid(64, 64, [128, 128, 128, 255]);
        let p = halftone(HalftoneMode::Mono, HalftonePattern::Dot);
        let whole = halftone_rgba8(&src, 64, 64, (0, 0), &p);
        let part = halftone_rgba8(&src[..32 * 32 * 4], 32, 32, (16, 16), &p);
        assert_eq!(px(&whole, 64, 16 + 9, 16 + 5), px(&part, 32, 9, 5));
    }

    #[test]
    fn pixelize_averages_blocks_and_respects_the_document_grid() {
        let src: Vec<u8> = (0..16).flat_map(|i| [(i % 4 * 40) as u8, 0, 0, 255]).collect();
        let out = pixelize_rgba8(&src, 4, 4, (0, 0), 2);
        assert_eq!([0, 1, 2, 3].map(|x| px(&out, 4, x, 0)[0]), [20, 20, 100, 100]);
        let shifted = pixelize_rgba8(&src, 4, 4, (1, 0), 2);
        assert_eq!([0, 1, 2, 3].map(|x| px(&shifted, 4, x, 0)[0]), [0, 60, 60, 120]);
        // Transparent pixels thin the block out but do not darken it.
        let half = split(2, 2, [200, 100, 50, 255], [0; 4]);
        assert_eq!(px(&pixelize_rgba8(&half, 2, 2, (0, 0), 2), 2, 1, 1), [200, 100, 50, 128]);
    }

    #[test]
    fn oil_paint_matches_a_direct_window_scan_and_removes_specks() {
        let mut src = solid(24, 24, [200, 60, 60, 255]);
        src[(12 * 24 + 12) * 4..][..4].copy_from_slice(&[0, 0, 0, 255]);
        let out = oil_paint_rgba8(&src, 24, 24, 3, 16);
        assert_eq!(px(&out, 24, 12, 12), [200, 60, 60, 255], "single speck is painted over");
        // The sliding window must end each row holding exactly what a fresh one would.
        let noisy: Vec<u8> = (0..24u32 * 24)
            .flat_map(|i| {
                let v = i.wrapping_mul(2_654_435_761) >> 24;
                [v as u8, (v / 2) as u8, 255 - v as u8, 255]
            })
            .collect();
        let whole = oil_paint_rgba8(&noisy, 24, 24, 3, 16);
        let right: Vec<u8> = (0..24).flat_map(|y| noisy[(y * 24 + 12) * 4..(y + 1) * 24 * 4].to_vec()).collect();
        let cropped = oil_paint_rgba8(&right, 12, 24, 3, 16);
        for (x, y) in [(23, 4), (18, 12), (15, 20)] {
            assert_eq!(px(&whole, 24, x, y), px(&cropped, 12, x - 12, y));
        }
    }

    #[test]
    fn reduce_colors_keeps_small_palettes_exact_and_limits_large_ones() {
        let flat = split(16, 16, [201, 33, 47, 255], [12, 180, 99, 255]);
        assert_eq!(reduce_colors_rgba8(&flat, 16, (0, 0), 8, false), flat);
        let ramp: Vec<u8> = (0..64 * 64)
            .flat_map(|i| [(i % 64 * 4) as u8, (i / 64 * 4) as u8, 128, 255])
            .collect();
        for dither in [false, true] {
            let out = reduce_colors_rgba8(&ramp, 64, (0, 0), 6, dither);
            let used: std::collections::HashSet<_> = out.chunks_exact(4).collect();
            assert!(used.len() <= 6 && used.len() >= 5, "{} colors", used.len());
        }
    }

    #[test]
    fn transparent_pixels_stay_transparent() {
        let empty = vec![0u8; 16 * 16 * 4];
        let p = halftone(HalftoneMode::Cmyk, HalftonePattern::Dot);
        for out in [
            hsl_adjust_rgba8(&empty, HueColorModel::Hsl, true, HueRangeAdjust::default(), &[]),
            desaturate_rgba8(&empty, DesaturateMethod::Max),
            auto_contrast_rgba8(&empty, 0.5, true),
            color_to_alpha_rgba8(&empty, [255; 3], 0.0),
            sharpen_rgba8(&empty, 16, 16, 80.0),
            edge_detect_rgba8(&empty, 16, 16, 100.0, EdgeOutput::TransparentLines),
            emboss_rgba8(&empty, 16, 16, 45.0, 3.0, 100.0, false),
            halftone_rgba8(&empty, 16, 16, (0, 0), &p),
            pixelize_rgba8(&empty, 16, 16, (0, 0), 4),
            oil_paint_rgba8(&empty, 16, 16, 4, 16),
            reduce_colors_rgba8(&empty, 16, (0, 0), 8, true),
        ] {
            assert_eq!(out, empty);
        }
    }
}
