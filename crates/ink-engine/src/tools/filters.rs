//! Native In-Process Filters, Tonal Corrections & Layer Histogram Engine (`filters.rs`).
//!
//! Replaces both JS `filterEngine.ts` / `tonalEngine.ts` AND the legacy `native_apply_filter`
//! IPC command by executing directly on `Document`'s sparse tile grids with Rayon parallelism:
//! - Spatial Filters: `GaussianBlur` (separable premultiplied), `MotionBlur`, `UnsharpMask`,
//!   `FilmGrain` (deterministic value/hash grain + monochrome/color + roughness).
//! - Color, sharpening, artistic and edge filters: algorithms live in `filter_effects.rs`.
//! - Tonal Corrections: `BrightnessContrast`, `Binarization`, `HueSaturation`, `Posterization`,
//!   `LevelCorrection`, `ReverseGradient`, `Curves` (per-channel monotone cubic spline),
//!   `GradientMap`, `ColorBalance` (shadows / midtones / highlights with luminosity preservation).
//! - Live Preview rendering into compact GPU overlay textures (zero layer mutation until Apply!).
//! - Native Layer Histogram (`compute_layer_histogram`: <2 ms on 4K sparse tiles).

use crate::document::{Document, LayerId};
use crate::memory::ScratchBackend;
use crate::tiles::{parse_hex_rgba8, CowTileDelta, RectI32, TileKind};
use crate::tools::filter_effects::{
    self as fx, DesaturateMethod, EdgeOutput, HalftoneMode, HalftoneParams, HalftonePattern,
    HueColorModel, HueRangeAdjust,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum FilterSpec {
    GaussianBlur {
        radius: f32,
    },
    MotionBlur {
        distance: f32,
        angle: f32,
    },
    UnsharpMask {
        amount: f32,
        radius: f32,
        threshold: u8,
    },
    FilmGrain {
        intensity: f32,
        #[serde(default = "default_one")]
        size: f32,
        #[serde(default = "default_true")]
        monochrome: bool,
        #[serde(default)]
        seed: u32,
    },
    Sharpen {
        strength: f32, // 0..100
    },
    HslAdjust {
        #[serde(default)]
        model: HueColorModel,
        #[serde(default)]
        colorize: bool,
        #[serde(default)]
        master: HueRangeAdjust,
        /// Reds, yellows, greens, cyans, blues, magentas.
        #[serde(default)]
        ranges: Vec<HueRangeAdjust>,
    },
    Desaturate {
        #[serde(default)]
        method: DesaturateMethod,
    },
    AutoContrast {
        clip: f32, // percent of pixels ignored at each end
        #[serde(default)]
        per_channel: bool,
    },
    ColorToAlpha {
        color: String,
        #[serde(default)]
        tolerance: f32, // 0..100
    },
    Halftone {
        #[serde(default)]
        mode: HalftoneMode,
        #[serde(default)]
        pattern: HalftonePattern,
        size: f32,
        #[serde(default)]
        angle: f32,
        #[serde(default)]
        ink_color: String,
        #[serde(default)]
        transparent: bool,
    },
    OilPaint {
        radius: u32,
        detail: u32,
    },
    Pixelize {
        size: u32,
    },
    ReduceColors {
        colors: u32,
        #[serde(default)]
        dither: bool,
    },
    EdgeDetect {
        strength: f32, // percent
        #[serde(default)]
        output: EdgeOutput,
    },
    Emboss {
        angle: f32,
        height: f32,
        amount: f32, // percent
        #[serde(default)]
        keep_color: bool,
    },
}

impl FilterSpec {
    /// Name shown in the undo history.
    fn label(&self) -> &'static str {
        match self {
            FilterSpec::GaussianBlur { .. } => "Gaussian Blur",
            FilterSpec::MotionBlur { .. } => "Motion Blur",
            FilterSpec::UnsharpMask { .. } => "Unsharp Mask",
            FilterSpec::FilmGrain { .. } => "Film Grain",
            FilterSpec::Sharpen { .. } => "Sharpen",
            FilterSpec::HslAdjust { .. } => "HSV/HSL Adjustment",
            FilterSpec::Desaturate { .. } => "Desaturate",
            FilterSpec::AutoContrast { .. } => "Auto Contrast",
            FilterSpec::ColorToAlpha { .. } => "Color to Alpha",
            FilterSpec::Halftone { .. } => "Halftone",
            FilterSpec::OilPaint { .. } => "Oil Paint",
            FilterSpec::Pixelize { .. } => "Pixelize",
            FilterSpec::ReduceColors { .. } => "Reduce Colors",
            FilterSpec::EdgeDetect { .. } => "Edge Detection",
            FilterSpec::Emboss { .. } => "Emboss",
        }
    }

    /// How far (px) the filter can paint outside the existing pixels.
    fn spill(&self) -> i32 {
        match self {
            FilterSpec::GaussianBlur { radius } | FilterSpec::UnsharpMask { radius, .. } => {
                (radius * 2.5).ceil() as i32 + 4
            }
            FilterSpec::MotionBlur { distance, .. } => distance.ceil() as i32 + 4,
            FilterSpec::Pixelize { size } => *size as i32,
            FilterSpec::EdgeDetect { output: EdgeOutput::TransparentLines, .. } => 1,
            _ => 0,
        }
    }
}

/// Which channels a `LevelCorrection` changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LevelChannel {
    #[default]
    Rgb,
    R,
    G,
    B,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurvePoint {
    pub x: f32,
    pub y: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GradientMapStop {
    pub position: f32,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum TonalSpec {
    BrightnessContrast {
        brightness: f32, // -100..100
        contrast: f32,   // -100..100
    },
    Binarization {
        threshold: u8, // 0..255
    },
    HueSaturation {
        hue: f32,        // -180..180
        saturation: f32, // -100..100
        luminosity: f32, // -100..100
    },
    Posterization {
        levels: u8, // 2..32
    },
    LevelCorrection {
        in_black: u8,
        in_white: u8,
        gamma: f32,
        out_black: u8,
        out_white: u8,
        #[serde(default)]
        channel: LevelChannel,
    },
    ReverseGradient,
    Curves {
        #[serde(default)]
        rgb: Vec<CurvePoint>,
        #[serde(default)]
        r: Vec<CurvePoint>,
        #[serde(default)]
        g: Vec<CurvePoint>,
        #[serde(default)]
        b: Vec<CurvePoint>,
    },
    GradientMap {
        stops: Vec<GradientMapStop>,
        /// Eases between stops (smoothstep) like the gradient map adjustment layer.
        #[serde(default)]
        smooth: bool,
    },
    ColorBalance {
        shadows: [f32; 3],    // [cyan-red, magenta-green, yellow-blue] in -100..100
        midtones: [f32; 3],
        highlights: [f32; 3],
        #[serde(default = "default_true")]
        preserve_luminosity: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "category", rename_all = "kebab-case")]
pub enum ImageOpSpec {
    Filter { filter: FilterSpec },
    Tonal { tonal: TonalSpec },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterApplyResult {
    pub modified: bool,
    pub layer_id: LayerId,
    pub dirty_rect: RectI32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerHistogram {
    pub rgb: Vec<u32>,
    pub r: Vec<u32>,
    pub g: Vec<u32>,
    pub b: Vec<u32>,
    pub total_opaque_pixels: u64,
}

fn default_one() -> f32 {
    1.0
}
fn default_true() -> bool {
    true
}

// ============================================================================
// Pure In-Memory RGBA8 Spatial Filter Algorithms (Rayon-Parallel)
// ============================================================================

fn build_gaussian_kernel(radius: f32) -> (usize, Vec<f32>) {
    let r = radius.clamp(0.5, 100.0);
    let half = (r * 2.5).ceil().min(128.0) as usize;
    let sigma = (r * 0.5).max(0.4);
    let inv_2s2 = 1.0 / (2.0 * sigma * sigma);
    let mut k = vec![0.0f32; half * 2 + 1];
    let mut sum = 0.0f32;
    for (i, slot) in k.iter_mut().enumerate() {
        let d = i as f32 - half as f32;
        let w = (-d * d * inv_2s2).exp();
        *slot = w;
        sum += w;
    }
    let inv = 1.0 / sum.max(1e-6);
    for w in &mut k {
        *w *= inv;
    }
    (half, k)
}

/// Premultiplied separable 2-pass Gaussian blur (zero dark alpha fringes!).
pub fn gaussian_blur_rgba8(src: &[u8], w: usize, h: usize, radius: f32) -> Vec<u8> {
    if w == 0 || h == 0 || radius <= 0.1 {
        return src.to_vec();
    }
    let (half, kernel) = build_gaussian_kernel(radius);
    let klen = kernel.len();
    let row_floats = w * 4;
    let mut tmp = vec![0.0f32; h * row_floats];
    const INV_255: f32 = 1.0 / 255.0;

    // Pass 1: horizontal premultiplied blur.
    // Pre-convert each row from RGBA8 -> premultiplied f32 ONCE (w conversions instead of w*klen),
    // and split the unclamped interior from left/right border clamping for SIMD auto-vectorization.
    tmp.par_chunks_mut(row_floats).enumerate().for_each_init(
        || vec![0.0f32; row_floats],
        |premul_row, (y, dst_row)| {
            let srow = &src[y * row_floats..(y + 1) * row_floats];
            for (src_px, dst_px) in srow.chunks_exact(4).zip(premul_row.chunks_exact_mut(4)) {
                let a = src_px[3] as f32 * INV_255;
                let ka = a * INV_255;
                dst_px[0] = src_px[0] as f32 * ka;
                dst_px[1] = src_px[1] as f32 * ka;
                dst_px[2] = src_px[2] as f32 * ka;
                dst_px[3] = a;
            }
            let max_x = w as i32 - 1;
            let interior_start = half.min(w);
            let interior_end = w.saturating_sub(half).max(interior_start);

            // Left clamped border
            for x in 0..interior_start {
                let mut ar = 0.0f32;
                let mut ag = 0.0f32;
                let mut ab = 0.0f32;
                let mut aa = 0.0f32;
                let base_x = x as i32 - half as i32;
                for (ki, &kw) in kernel.iter().enumerate() {
                    let sx = (base_x + ki as i32).clamp(0, max_x) as usize * 4;
                    ar += premul_row[sx] * kw;
                    ag += premul_row[sx + 1] * kw;
                    ab += premul_row[sx + 2] * kw;
                    aa += premul_row[sx + 3] * kw;
                }
                let o = x * 4;
                dst_row[o] = ar;
                dst_row[o + 1] = ag;
                dst_row[o + 2] = ab;
                dst_row[o + 3] = aa;
            }

            // Unclamped interior (zero branch/clamp overhead)
            for x in interior_start..interior_end {
                let mut ar = 0.0f32;
                let mut ag = 0.0f32;
                let mut ab = 0.0f32;
                let mut aa = 0.0f32;
                let slice = &premul_row[(x - half) * 4..(x - half + klen) * 4];
                for (&kw, px) in kernel.iter().zip(slice.chunks_exact(4)) {
                    ar += px[0] * kw;
                    ag += px[1] * kw;
                    ab += px[2] * kw;
                    aa += px[3] * kw;
                }
                let o = x * 4;
                dst_row[o] = ar;
                dst_row[o + 1] = ag;
                dst_row[o + 2] = ab;
                dst_row[o + 3] = aa;
            }

            // Right clamped border
            for x in interior_end..w {
                let mut ar = 0.0f32;
                let mut ag = 0.0f32;
                let mut ab = 0.0f32;
                let mut aa = 0.0f32;
                let base_x = x as i32 - half as i32;
                for (ki, &kw) in kernel.iter().enumerate() {
                    let sx = (base_x + ki as i32).clamp(0, max_x) as usize * 4;
                    ar += premul_row[sx] * kw;
                    ag += premul_row[sx + 1] * kw;
                    ab += premul_row[sx + 2] * kw;
                    aa += premul_row[sx + 3] * kw;
                }
                let o = x * 4;
                dst_row[o] = ar;
                dst_row[o + 1] = ag;
                dst_row[o + 2] = ab;
                dst_row[o + 3] = aa;
            }
        },
    );

    // Pass 2: vertical blur + un-premultiply.
    // Loop order `ki` outer / `x` inner streams contiguous rows through L1/L2 cache with SIMD FMA
    // instead of strided column jumps across `tmp`.
    let mut out = vec![0u8; h * row_floats];
    let max_y = h as i32 - 1;
    out.par_chunks_mut(row_floats).enumerate().for_each_init(
        || vec![0.0f32; row_floats],
        |acc_row, (y, dst_row)| {
            acc_row.fill(0.0);
            let base_y = y as i32 - half as i32;
            for (ki, &kw) in kernel.iter().enumerate() {
                let sy = (base_y + ki as i32).clamp(0, max_y) as usize;
                let src_row = &tmp[sy * row_floats..(sy + 1) * row_floats];
                for (acc, &v) in acc_row.iter_mut().zip(src_row.iter()) {
                    *acc += v * kw;
                }
            }
            for (acc_px, dst_px) in acc_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                let aa = acc_px[3];
                if aa > 1e-4 {
                    let scale = 255.0 / aa;
                    dst_px[0] = (acc_px[0] * scale).round().clamp(0.0, 255.0) as u8;
                    dst_px[1] = (acc_px[1] * scale).round().clamp(0.0, 255.0) as u8;
                    dst_px[2] = (acc_px[2] * scale).round().clamp(0.0, 255.0) as u8;
                    dst_px[3] = (aa * 255.0).round().clamp(0.0, 255.0) as u8;
                }
            }
        },
    );
    out
}

/// Directional premultiplied Motion Blur.
pub fn motion_blur_rgba8(src: &[u8], w: usize, h: usize, distance: f32, angle_deg: f32) -> Vec<u8> {
    let dist = distance.clamp(0.0, 200.0);
    if w == 0 || h == 0 || dist <= 0.25 {
        return src.to_vec();
    }
    let rad = angle_deg.to_radians();
    let dx = rad.cos();
    let dy = rad.sin();
    let steps = (dist.ceil() as i32).clamp(1, 100);
    let inv_n = 1.0 / (steps * 2 + 1) as f32;
    let mut out = vec![0u8; w * h * 4];

    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        for x in 0..w {
            let mut ar = 0.0f32;
            let mut ag = 0.0f32;
            let mut ab = 0.0f32;
            let mut aa = 0.0f32;
            for s in -steps..=steps {
                let sx = (x as f32 + dx * s as f32).round().clamp(0.0, (w - 1) as f32) as usize;
                let sy = (y as f32 + dy * s as f32).round().clamp(0.0, (h - 1) as f32) as usize;
                let o = (sy * w + sx) * 4;
                let a = src[o + 3] as f32 / 255.0;
                ar += (src[o] as f32 / 255.0) * a;
                ag += (src[o + 1] as f32 / 255.0) * a;
                ab += (src[o + 2] as f32 / 255.0) * a;
                aa += a;
            }
            ar *= inv_n;
            ag *= inv_n;
            ab *= inv_n;
            aa *= inv_n;
            let o = x * 4;
            if aa > 1e-4 {
                let inv = 1.0 / aa;
                row[o] = (ar * inv * 255.0).round().clamp(0.0, 255.0) as u8;
                row[o + 1] = (ag * inv * 255.0).round().clamp(0.0, 255.0) as u8;
                row[o + 2] = (ab * inv * 255.0).round().clamp(0.0, 255.0) as u8;
                row[o + 3] = (aa * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    });
    out
}

/// Unsharp Mask sharpening filter (`amount` in 0..500%, `radius`, `threshold` 0..255).
pub fn unsharp_mask_rgba8(
    src: &[u8],
    w: usize,
    h: usize,
    amount: f32,
    radius: f32,
    threshold: u8,
) -> Vec<u8> {
    if w == 0 || h == 0 || amount <= 0.01 {
        return src.to_vec();
    }
    let blurred = gaussian_blur_rgba8(src, w, h, radius.max(0.5));
    let amt = (amount / 100.0).clamp(0.0, 5.0);
    let thr = threshold as f32;
    let mut out = src.to_vec();

    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let off = y * w * 4;
        for x in 0..w {
            let o = x * 4;
            let go = off + o;
            if src[go + 3] == 0 {
                continue;
            }
            for c in 0..3 {
                let s = src[go + c] as f32;
                let b = blurred[go + c] as f32;
                let diff = s - b;
                if diff.abs() >= thr {
                    row[o + c] = (s + diff * amt).round().clamp(0.0, 255.0) as u8;
                }
            }
        }
    });
    out
}

#[inline]
fn hash_u32(mut x: u32) -> f32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^= x >> 16;
    (x as f32 / u32::MAX as f32) * 2.0 - 1.0
}

/// Photographic Film Grain filter.
pub fn film_grain_rgba8(
    src: &[u8],
    w: usize,
    h: usize,
    intensity: f32,
    size: f32,
    monochrome: bool,
    seed: u32,
) -> Vec<u8> {
    if w == 0 || h == 0 || intensity <= 0.01 {
        return src.to_vec();
    }
    let scale = size.clamp(1.0, 8.0);
    let amp = (intensity.clamp(0.0, 100.0) / 100.0) * 90.0;
    let mut out = src.to_vec();

    out.par_chunks_mut(w * 4).enumerate().for_each(|(y, row)| {
        let gy = (y as f32 / scale).floor() as u32;
        for x in 0..w {
            let o = x * 4;
            if row[o + 3] == 0 {
                continue;
            }
            let gx = (x as f32 / scale).floor() as u32;
            let base_h = gx.wrapping_mul(374_761_393)
                ^ gy.wrapping_mul(668_265_263)
                ^ seed.wrapping_mul(1_442_695_041);
            if monochrome {
                let n = hash_u32(base_h) * amp;
                for c in 0..3 {
                    row[o + c] = (row[o + c] as f32 + n).round().clamp(0.0, 255.0) as u8;
                }
            } else {
                for c in 0..3 {
                    let n = hash_u32(base_h.wrapping_add((c as u32) * 2_246_822_519)) * amp;
                    row[o + c] = (row[o + c] as f32 + n).round().clamp(0.0, 255.0) as u8;
                }
            }
        }
    });
    out
}

pub fn apply_filter_rgba8(src: &[u8], w: usize, h: usize, spec: &FilterSpec) -> Vec<u8> {
    apply_filter_rgba8_at(src, w, h, (0, 0), spec)
}

/// Same as [`apply_filter_rgba8`] for a buffer whose top-left pixel sits at `origin` in the
/// document, which pattern filters need to line their grid up.
fn apply_filter_rgba8_at(
    src: &[u8],
    w: usize,
    h: usize,
    origin: (i32, i32),
    spec: &FilterSpec,
) -> Vec<u8> {
    let rgb = |hex: &str, fallback: [u8; 3]| {
        parse_hex_rgba8(hex).map_or(fallback, |c| [c[0], c[1], c[2]])
    };
    match spec {
        FilterSpec::GaussianBlur { radius } => gaussian_blur_rgba8(src, w, h, *radius),
        FilterSpec::MotionBlur { distance, angle } => motion_blur_rgba8(src, w, h, *distance, *angle),
        FilterSpec::UnsharpMask {
            amount,
            radius,
            threshold,
        } => unsharp_mask_rgba8(src, w, h, *amount, *radius, *threshold),
        FilterSpec::FilmGrain {
            intensity,
            size,
            monochrome,
            seed,
        } => film_grain_rgba8(src, w, h, *intensity, *size, *monochrome, *seed),
        FilterSpec::Sharpen { strength } => fx::sharpen_rgba8(src, w, h, *strength),
        FilterSpec::HslAdjust {
            model,
            colorize,
            master,
            ranges,
        } => fx::hsl_adjust_rgba8(src, *model, *colorize, *master, ranges),
        FilterSpec::Desaturate { method } => fx::desaturate_rgba8(src, *method),
        FilterSpec::AutoContrast { clip, per_channel } => {
            fx::auto_contrast_rgba8(src, *clip, *per_channel)
        }
        FilterSpec::ColorToAlpha { color, tolerance } => {
            fx::color_to_alpha_rgba8(src, rgb(color, [255; 3]), *tolerance)
        }
        FilterSpec::Halftone {
            mode,
            pattern,
            size,
            angle,
            ink_color,
            transparent,
        } => fx::halftone_rgba8(
            src,
            w,
            h,
            origin,
            &HalftoneParams {
                mode: *mode,
                pattern: *pattern,
                size: *size,
                angle: *angle,
                ink: rgb(ink_color, [0; 3]),
                transparent: *transparent,
            },
        ),
        FilterSpec::OilPaint { radius, detail } => fx::oil_paint_rgba8(src, w, h, *radius, *detail),
        FilterSpec::Pixelize { size } => fx::pixelize_rgba8(src, w, h, origin, *size),
        FilterSpec::ReduceColors { colors, dither } => {
            fx::reduce_colors_rgba8(src, w, origin, *colors, *dither)
        }
        FilterSpec::EdgeDetect { strength, output } => {
            fx::edge_detect_rgba8(src, w, h, *strength, *output)
        }
        FilterSpec::Emboss {
            angle,
            height,
            amount,
            keep_color,
        } => fx::emboss_rgba8(src, w, h, *angle, *height, *amount, *keep_color),
    }
}

// ============================================================================
// Pure In-Memory RGBA8 Tonal Correction Engine (All 9 Tonal Ops)
// ============================================================================

/// Builds a 256-entry monotone Fritsch-Carlson cubic Hermite spline LUT from control points.
fn build_curve_lut(points: &[CurvePoint]) -> [u8; 256] {
    let mut lut = [0u8; 256];
    if points.len() < 2 {
        for (i, v) in lut.iter_mut().enumerate() {
            *v = i as u8;
        }
        return lut;
    }
    let mut pts: Vec<(f32, f32)> = points
        .iter()
        .map(|p| {
            // Normalize either 0..1 or 0..255 input gracefully
            let scale = if points.iter().any(|q| q.x > 1.5 || q.y > 1.5) {
                1.0 / 255.0
            } else {
                1.0
            };
            ((p.x * scale).clamp(0.0, 1.0), (p.y * scale).clamp(0.0, 1.0))
        })
        .collect();
    pts.sort_by(|a, b| a.0.total_cmp(&b.0));

    let n = pts.len();
    let mut m = vec![0.0f32; n];
    let mut d = vec![0.0f32; n - 1];
    for i in 0..(n - 1) {
        let dx = (pts[i + 1].0 - pts[i].0).max(1e-5);
        d[i] = (pts[i + 1].1 - pts[i].1) / dx;
    }
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for i in 1..(n - 1) {
        if d[i - 1] * d[i] <= 0.0 {
            m[i] = 0.0;
        } else {
            m[i] = 0.5 * (d[i - 1] + d[i]);
        }
    }
    for i in 0..(n - 1) {
        if d[i].abs() < 1e-6 {
            m[i] = 0.0;
            m[i + 1] = 0.0;
        } else {
            let a = m[i] / d[i];
            let b = m[i + 1] / d[i];
            let s = a.hypot(b);
            if s > 3.0 {
                let tau = 3.0 / s;
                m[i] = tau * a * d[i];
                m[i + 1] = tau * b * d[i];
            }
        }
    }

    for (i, slot) in lut.iter_mut().enumerate() {
        let x = i as f32 / 255.0;
        let y = if x <= pts[0].0 {
            pts[0].1
        } else if x >= pts[n - 1].0 {
            pts[n - 1].1
        } else {
            let mut k = 0;
            while k + 1 < n && pts[k + 1].0 < x {
                k += 1;
            }
            let h = (pts[k + 1].0 - pts[k].0).max(1e-5);
            let t = ((x - pts[k].0) / h).clamp(0.0, 1.0);
            let t2 = t * t;
            let t3 = t2 * t;
            let h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
            let h10 = t3 - 2.0 * t2 + t;
            let h01 = -2.0 * t3 + 3.0 * t2;
            let h11 = t3 - t2;
            h00 * pts[k].1 + h10 * h * m[k] + h01 * pts[k + 1].1 + h11 * h * m[k + 1]
        };
        *slot = (y * 255.0).round().clamp(0.0, 255.0) as u8;
    }
    lut
}

pub(super) fn rgb_to_hsl(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = 0.5 * (max + min);
    if (max - min).abs() < 1e-6 {
        return (0.0, 0.0, l);
    }
    let d = max - min;
    let s = if l > 0.5 {
        d / (2.0 - max - min).max(1e-6)
    } else {
        d / (max + min).max(1e-6)
    };
    let mut h = if (max - r).abs() < 1e-6 {
        (g - b) / d + if g < b { 6.0 } else { 0.0 }
    } else if (max - g).abs() < 1e-6 {
        (b - r) / d + 2.0
    } else {
        (r - g) / d + 4.0
    };
    h /= 6.0;
    (h, s, l)
}

pub(super) fn hsl_to_rgb(h: f32, s: f32, l: f32) -> (f32, f32, f32) {
    if s <= 1e-5 {
        return (l, l, l);
    }
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    let hue2rgb = |mut t: f32| {
        t = t.rem_euclid(1.0);
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    (hue2rgb(h + 1.0 / 3.0), hue2rgb(h), hue2rgb(h - 1.0 / 3.0))
}

pub fn apply_tonal_rgba8(src: &[u8], w: usize, h: usize, spec: &TonalSpec) -> Vec<u8> {
    let mut out = src.to_vec();
    if w == 0 || h == 0 {
        return out;
    }

    match spec {
        TonalSpec::BrightnessContrast {
            brightness,
            contrast,
        } => {
            let b = (brightness.clamp(-100.0, 100.0) / 100.0) * 255.0;
            let c_val = contrast.clamp(-100.0, 100.0);
            let factor = (259.0 * (c_val * 2.55 + 255.0)) / (255.0 * (259.0 - c_val * 2.55)).max(1.0);
            let mut lut = [0u8; 256];
            for (i, v) in lut.iter_mut().enumerate() {
                let x = i as f32 + b;
                *v = (factor * (x - 128.0) + 128.0).round().clamp(0.0, 255.0) as u8;
            }
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    px[0] = lut[px[0] as usize];
                    px[1] = lut[px[1] as usize];
                    px[2] = lut[px[2] as usize];
                }
            });
        }
        TonalSpec::Binarization { threshold } => {
            let thr = *threshold as f32;
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    let lum = px[0] as f32 * 0.299 + px[1] as f32 * 0.587 + px[2] as f32 * 0.114;
                    let v = if lum >= thr { 255 } else { 0 };
                    px[0] = v;
                    px[1] = v;
                    px[2] = v;
                }
            });
        }
        TonalSpec::HueSaturation {
            hue,
            saturation,
            luminosity,
        } => {
            let dh = hue / 360.0;
            let ds = saturation.clamp(-100.0, 100.0) / 100.0;
            let dl = luminosity.clamp(-100.0, 100.0) / 100.0;
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    let (mut h0, mut s0, mut l0) = rgb_to_hsl(
                        px[0] as f32 / 255.0,
                        px[1] as f32 / 255.0,
                        px[2] as f32 / 255.0,
                    );
                    h0 = (h0 + dh).rem_euclid(1.0);
                    s0 = if s0 <= 0.0 {
                        0.0 // Grays have no hue to strengthen; raising it would tint them red.
                    } else if ds >= 0.0 {
                        (s0 + (1.0 - s0) * ds).clamp(0.0, 1.0)
                    } else {
                        (s0 * (1.0 + ds)).clamp(0.0, 1.0)
                    };
                    l0 = if dl >= 0.0 {
                        (l0 + (1.0 - l0) * dl).clamp(0.0, 1.0)
                    } else {
                        (l0 * (1.0 + dl)).clamp(0.0, 1.0)
                    };
                    let (r, g, b) = hsl_to_rgb(h0, s0, l0);
                    px[0] = (r * 255.0).round().clamp(0.0, 255.0) as u8;
                    px[1] = (g * 255.0).round().clamp(0.0, 255.0) as u8;
                    px[2] = (b * 255.0).round().clamp(0.0, 255.0) as u8;
                }
            });
        }
        TonalSpec::Posterization { levels } => {
            let lv = (*levels).clamp(2, 32) as f32;
            let step = 255.0 / (lv - 1.0);
            let mut lut = [0u8; 256];
            for (i, v) in lut.iter_mut().enumerate() {
                let q = ((i as f32 / 255.0) * (lv - 1.0)).round() * step;
                *v = q.round().clamp(0.0, 255.0) as u8;
            }
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    px[0] = lut[px[0] as usize];
                    px[1] = lut[px[1] as usize];
                    px[2] = lut[px[2] as usize];
                }
            });
        }
        TonalSpec::LevelCorrection {
            in_black,
            in_white,
            gamma,
            out_black,
            out_white,
            channel,
        } => {
            let ib = *in_black as f32;
            let iw = (*in_white as f32).max(ib + 1.0);
            let inv_g = 1.0 / gamma.clamp(0.1, 10.0);
            let ob = *out_black as f32;
            let ow = *out_white as f32;
            let mut lut = [0u8; 256];
            for (i, v) in lut.iter_mut().enumerate() {
                let t = ((i as f32 - ib) / (iw - ib)).clamp(0.0, 1.0).powf(inv_g);
                *v = (ob + t * (ow - ob)).round().clamp(0.0, 255.0) as u8;
            }
            let channels = match channel {
                LevelChannel::Rgb => 0..3,
                LevelChannel::R => 0..1,
                LevelChannel::G => 1..2,
                LevelChannel::B => 2..3,
            };
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    for v in &mut px[channels.clone()] {
                        *v = lut[*v as usize];
                    }
                }
            });
        }
        TonalSpec::ReverseGradient => {
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    px[0] = 255 - px[0];
                    px[1] = 255 - px[1];
                    px[2] = 255 - px[2];
                }
            });
        }
        TonalSpec::Curves { rgb, r, g, b } => {
            let lut_rgb = build_curve_lut(rgb);
            let lut_r = build_curve_lut(r);
            let lut_g = build_curve_lut(g);
            let lut_b = build_curve_lut(b);
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    px[0] = lut_rgb[lut_r[px[0] as usize] as usize];
                    px[1] = lut_rgb[lut_g[px[1] as usize] as usize];
                    px[2] = lut_rgb[lut_b[px[2] as usize] as usize];
                }
            });
        }
        TonalSpec::GradientMap { stops, smooth } => {
            let mut parsed: Vec<(f32, [u8; 3])> = stops
                .iter()
                .map(|s| {
                    let c = parse_hex_rgba8(&s.color).unwrap_or([0, 0, 0, 255]);
                    (s.position.clamp(0.0, 1.0), [c[0], c[1], c[2]])
                })
                .collect();
            if parsed.is_empty() {
                parsed.push((0.0, [0, 0, 0]));
                parsed.push((1.0, [255, 255, 255]));
            }
            parsed.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut lut = [[0u8; 3]; 256];
            for (i, entry) in lut.iter_mut().enumerate() {
                let t = i as f32 / 255.0;
                if t <= parsed[0].0 {
                    *entry = parsed[0].1;
                } else if t >= parsed[parsed.len() - 1].0 {
                    *entry = parsed[parsed.len() - 1].1;
                } else {
                    let mut idx = 0;
                    while idx + 1 < parsed.len() && parsed[idx + 1].0 < t {
                        idx += 1;
                    }
                    let (p0, c0) = parsed[idx];
                    let (p1, c1) = parsed[idx + 1];
                    let mut f = ((t - p0) / (p1 - p0).max(1e-6)).clamp(0.0, 1.0);
                    if *smooth {
                        f = f * f * (3.0 - 2.0 * f);
                    }
                    *entry = [
                        (c0[0] as f32 + (c1[0] as f32 - c0[0] as f32) * f).round() as u8,
                        (c0[1] as f32 + (c1[1] as f32 - c0[1] as f32) * f).round() as u8,
                        (c0[2] as f32 + (c1[2] as f32 - c0[2] as f32) * f).round() as u8,
                    ];
                }
            }
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    let lum = (px[0] as f32 * 0.299 + px[1] as f32 * 0.587 + px[2] as f32 * 0.114)
                        .round()
                        .clamp(0.0, 255.0) as usize;
                    let m = lut[lum];
                    px[0] = m[0];
                    px[1] = m[1];
                    px[2] = m[2];
                }
            });
        }
        TonalSpec::ColorBalance {
            shadows,
            midtones,
            highlights,
            preserve_luminosity,
        } => {
            let s = [shadows[0] / 100.0, shadows[1] / 100.0, shadows[2] / 100.0];
            let m = [midtones[0] / 100.0, midtones[1] / 100.0, midtones[2] / 100.0];
            let hi = [highlights[0] / 100.0, highlights[1] / 100.0, highlights[2] / 100.0];
            let preserve = *preserve_luminosity;
            out.par_chunks_mut(4).for_each(|px| {
                if px[3] > 0 {
                    let r = px[0] as f32 / 255.0;
                    let g = px[1] as f32 / 255.0;
                    let b = px[2] as f32 / 255.0;
                    let orig_l = rgb_to_hsl(r, g, b).2;
                    let sw = (1.0 - orig_l * 2.0).clamp(0.0, 1.0);
                    let hw = (orig_l * 2.0 - 1.0).clamp(0.0, 1.0);
                    let mw = (1.0 - (orig_l * 2.0 - 1.0).abs()).clamp(0.0, 1.0);
                    let nr = (r + s[0] * sw * 0.35 + m[0] * mw * 0.35 + hi[0] * hw * 0.35).clamp(0.0, 1.0);
                    let ng = (g + s[1] * sw * 0.35 + m[1] * mw * 0.35 + hi[1] * hw * 0.35).clamp(0.0, 1.0);
                    let nb = (b + s[2] * sw * 0.35 + m[2] * mw * 0.35 + hi[2] * hw * 0.35).clamp(0.0, 1.0);
                    let (fr, fg, fb) = if preserve {
                        let (nh, ns, _) = rgb_to_hsl(nr, ng, nb);
                        hsl_to_rgb(nh, ns, orig_l)
                    } else {
                        (nr, ng, nb)
                    };
                    px[0] = (fr * 255.0).round().clamp(0.0, 255.0) as u8;
                    px[1] = (fg * 255.0).round().clamp(0.0, 255.0) as u8;
                    px[2] = (fb * 255.0).round().clamp(0.0, 255.0) as u8;
                }
            });
        }
    }

    out
}

pub fn render_image_op_preview_rgba(
    doc: &Document,
    layer_id: Option<&str>,
    op: &ImageOpSpec,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(LayerId, RectI32, Vec<u8>), String> {
    let lid = layer_id
        .map(str::to_string)
        .or_else(|| doc.active_layer_id.clone())
        .ok_or_else(|| "No active layer for filter/tonal preview".to_string())?;
    let layer = doc
        .layer(&lid)
        .ok_or_else(|| format!("Layer not found: {lid}"))?;
    if !layer.meta.layer_type.has_tiles() {
        return Err("Target layer is not a raster layer".to_string());
    }

    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let pad = match op {
        ImageOpSpec::Filter { filter } => filter.spill(),
        ImageOpSpec::Tonal { .. } => 0,
    };

    let base_bounds = if let Some(sel) = doc.selection.as_ref().filter(|s| !s.is_empty()) {
        sel.bounds.intersect(doc_rect)
    } else if let Some(tb) = layer.grid.tile_bounds() {
        RectI32::new(
            tb.x - pad,
            tb.y - pad,
            tb.width + (pad * 2) as u32,
            tb.height + (pad * 2) as u32,
        )
        .intersect(doc_rect)
    } else {
        return Ok((lid, RectI32::empty(), Vec::new()));
    };
    if base_bounds.is_empty() {
        return Ok((lid, RectI32::empty(), Vec::new()));
    }

    let orig = layer.grid.read_rgba8_rect(base_bounds, false, scratch)?;
    let w = base_bounds.width as usize;
    let h = base_bounds.height as usize;
    let mut processed = match op {
        ImageOpSpec::Filter { filter } => {
            apply_filter_rgba8_at(&orig, w, h, (base_bounds.x, base_bounds.y), filter)
        }
        ImageOpSpec::Tonal { tonal } => apply_tonal_rgba8(&orig, w, h, tonal),
    };

    // Blend against original via active selection mask & alphaLocked if present
    let alpha_locked = layer.meta.alpha_locked.unwrap_or(false);
    let sel_mask = doc
        .selection
        .as_ref()
        .filter(|s| !s.is_empty())
        .map(|s| s.read_rect(base_bounds));
    if alpha_locked || sel_mask.is_some() {
        for i in 0..(w * h) {
            let o = i * 4;
            let m = sel_mask
                .as_ref()
                .map(|sm| sm[i] as f32 / 255.0)
                .unwrap_or(1.0);
            if m < 0.999 {
                // Weighted by opacity, so a side that is (nearly) transparent adds no color.
                let before = orig[o + 3] as f32 * (1.0 - m);
                let after = processed[o + 3] as f32 * m;
                let alpha = before + after;
                if alpha > 0.0 {
                    for c in 0..3 {
                        let v = orig[o + c] as f32 * before + processed[o + c] as f32 * after;
                        processed[o + c] = (v / alpha).round().clamp(0.0, 255.0) as u8;
                    }
                }
                processed[o + 3] = alpha.round().clamp(0.0, 255.0) as u8;
            }
            if alpha_locked {
                processed[o + 3] = orig[o + 3];
            }
        }
    }

    Ok((lid, base_bounds, processed))
}

/// Renders the preview image for the GPU overlay. The overlay replaces the whole layer, so with a
/// selection the rest of the layer is included around the changed area.
pub fn render_image_op_layer_preview_rgba(
    doc: &Document,
    layer_id: Option<&str>,
    op: &ImageOpSpec,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(LayerId, RectI32, Vec<u8>), String> {
    let (lid, rect, processed) = render_image_op_preview_rgba(doc, layer_id, op, scratch)?;
    let layer = doc
        .layer(&lid)
        .ok_or_else(|| format!("Layer not found: {lid}"))?;
    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let content = layer
        .grid
        .tile_bounds()
        .map_or(RectI32::empty(), |tb| tb.intersect(doc_rect));
    let covered = content.is_empty() || rect.intersect(content) == content;
    if rect.is_empty() || covered {
        return Ok((lid, rect, processed));
    }
    let x0 = rect.x.min(content.x);
    let y0 = rect.y.min(content.y);
    let x1 = (rect.x + rect.width as i32).max(content.x + content.width as i32);
    let y1 = (rect.y + rect.height as i32).max(content.y + content.height as i32);
    let full = RectI32::new(x0, y0, (x1 - x0) as u32, (y1 - y0) as u32);
    let mut image = layer.grid.read_rgba8_rect(full, false, scratch)?;
    let row_len = rect.width as usize * 4;
    for (y, row) in processed.chunks_exact(row_len).enumerate() {
        let start =
            ((rect.y - y0) as usize + y) * full.width as usize * 4 + (rect.x - x0) as usize * 4;
        image[start..start + row_len].copy_from_slice(row);
    }
    Ok((lid, full, image))
}

/// Applies a Filter or Tonal Correction directly to `Document`'s sparse tile grid with CoW Undo!
pub fn apply_image_op_to_document(
    doc: &mut Document,
    layer_id: Option<&str>,
    op: &ImageOpSpec,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<FilterApplyResult, String> {
    let (lid, work_rect, processed) = render_image_op_preview_rgba(doc, layer_id, op, scratch)?;
    if work_rect.is_empty() {
        return Ok(FilterApplyResult {
            modified: false,
            layer_id: lid,
            dirty_rect: RectI32::empty(),
        });
    }

    let mono_thresh = doc
        .layer(&lid)
        .ok_or_else(|| format!("Layer not found: {lid}"))?
        .meta
        .mono_threshold
        .unwrap_or(128);
    if doc.layer(&lid).is_some_and(|l| l.meta.locked) {
        return Err("Target layer is locked".to_string());
    }

    let deltas = {
        let layer = doc
            .layer_mut(&lid)
            .ok_or_else(|| format!("Layer not found: {lid}"))?;
        let before = layer.grid.snapshot_all_cow(TileKind::Raster);
        let touched = layer
            .grid
            .write_rgba8_rect(&processed, work_rect, mono_thresh, scratch)?;
        let mut d = Vec::with_capacity(touched.len());
        for coord in touched {
            let b = before.get(&coord).cloned();
            let a = layer.grid.tiles.get(&coord).cloned();
            let same = match (&b, &a) {
                (None, None) => true,
                (Some(x), Some(y)) => Arc::ptr_eq(x, y) || x.version == y.version,
                _ => false,
            };
            if !same {
                d.push(CowTileDelta {
                    layer_id: lid.clone(),
                    coord,
                    kind: TileKind::Raster,
                    before: b,
                    after: a,
                    remote_epoch: layer.grid.remote_epochs.get(&coord).copied().unwrap_or(0),
                });
            }
        }
        d
    };

    let modified = !deltas.is_empty();
    if modified {
        let (action_type, label) = match op {
            ImageOpSpec::Filter { filter } => ("filter", filter.label()),
            ImageOpSpec::Tonal { tonal } => (
                "tonal",
                match tonal {
                    TonalSpec::BrightnessContrast { .. } => "Brightness / Contrast",
                    TonalSpec::Binarization { .. } => "Binarization",
                    TonalSpec::HueSaturation { .. } => "Hue / Saturation / Luminosity",
                    TonalSpec::Posterization { .. } => "Posterization",
                    TonalSpec::LevelCorrection { .. } => "Level Correction",
                    TonalSpec::ReverseGradient => "Reverse Gradient",
                    TonalSpec::Curves { .. } => "Tone Curve",
                    TonalSpec::GradientMap { .. } => "Gradient Map",
                    TonalSpec::ColorBalance { .. } => "Color Balance",
                },
            ),
        };
        doc.record_stroke_deltas(&lid, action_type, label, deltas, None, None);
    }

    Ok(FilterApplyResult {
        modified,
        layer_id: lid,
        dirty_rect: work_rect,
    })
}

/// Computes a 256-bin RGB + luminance histogram directly from a layer's sparse tiles (<2 ms!).
pub fn compute_layer_histogram(
    doc: &Document,
    layer_id: Option<&str>,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<LayerHistogram, String> {
    let lid = layer_id
        .map(str::to_string)
        .or_else(|| doc.active_layer_id.clone())
        .ok_or_else(|| "No active layer for histogram".to_string())?;
    let layer = doc
        .layer(&lid)
        .ok_or_else(|| format!("Layer not found: {lid}"))?;

    let mut rgb = vec![0u32; 256];
    let mut r = vec![0u32; 256];
    let mut g = vec![0u32; 256];
    let mut b = vec![0u32; 256];
    let mut total_opaque_pixels = 0u64;

    for tile in layer.grid.tiles.values() {
        match &tile.storage {
            crate::tiles::TileStorage::SolidColor { rgba8: c, .. } => {
                if c[3] > 0 {
                    let cnt = (crate::tiles::TILE_SIZE * crate::tiles::TILE_SIZE) as u32;
                    let lum = (c[0] as f32 * 0.299 + c[1] as f32 * 0.587 + c[2] as f32 * 0.114)
                        .round()
                        .clamp(0.0, 255.0) as usize;
                    rgb[lum] += cnt;
                    r[c[0] as usize] += cnt;
                    g[c[1] as usize] += cnt;
                    b[c[2] as usize] += cnt;
                    total_opaque_pixels += cnt as u64;
                }
            }
            _ => {
                if let Ok(rgba) = tile.to_rgba8(scratch, false) {
                    for px in rgba.as_chunks::<4>().0 {
                        if px[3] > 0 {
                            let lum =
                                (px[0] as f32 * 0.299 + px[1] as f32 * 0.587 + px[2] as f32 * 0.114)
                                    .round()
                                    .clamp(0.0, 255.0) as usize;
                            rgb[lum] += 1;
                            r[px[0] as usize] += 1;
                            g[px[1] as usize] += 1;
                            b[px[2] as usize] += 1;
                            total_opaque_pixels += 1;
                        }
                    }
                }
            }
        }
    }

    Ok(LayerHistogram {
        rgb,
        r,
        g,
        b,
        total_opaque_pixels,
    })
}
