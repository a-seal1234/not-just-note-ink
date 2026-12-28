//! GPU & CPU Spectral Kubelka-Munk Subtractive Pigment Physics + Linear sRGB <-> OKLab
//! + Persistent GPU `BrushLoadBuffer` (`autoClean: true/false`).
//!
//! Direct clean-room Rust + WGSL port of `src/utils/spectralPigmentEngine.ts` and the
//! color-space math from `src/utils/colorMixingEngine.ts`:
//! - 8-band visible spectrum (380..730 nm) two-constant Kubelka-Munk + Saunderson
//!   internal reflection (`k1 = 0.0052`, `k2 = 0.38`)
//! - Exact 12-float spectral state `[u0..u7, S, resR, resG, resB]` for lossless
//!   round-trip of sRGB gamut colors and realistic subtractive pigment mixing
//!   (e.g., Blue + Yellow -> vibrant Green, Phthalo Blue + White -> luminous Cerulean)
//! - Linear sRGB <-> OKLab perceptual blending (`perceptualMixing`)
//! - Persistent VRAM `DirtyBrushGpuBank` storing up to 64 independent bristle reservoirs
//!   + 16×16 oriented spatial tip mixer cells across strokes with zero CPU readback.

use bytemuck::{Pod, Zeroable};
use std::collections::HashMap;

pub const SPECTRAL_BANDS: usize = 8;
pub const SPECTRAL_STATE_SIZE: usize = 12;
pub const MAX_BRISTLES: usize = 64;
pub const UNDERBED_BANDS: usize = 5;
pub const UNDERBED_SLOT_BASE: usize = MAX_BRISTLES;
pub const TOTAL_BRISTLE_SLOTS: usize = MAX_BRISTLES + UNDERBED_BANDS;
pub const SPATIAL_TIP_GRID: usize = 16;
pub const SPATIAL_TIP_CELLS: usize = SPATIAL_TIP_GRID * SPATIAL_TIP_GRID;

pub const SAUNDERSON_K1: f32 = 0.0052;
pub const SAUNDERSON_INV_ONE_MINUS_K1: f32 = 1.0 / (1.0 - SAUNDERSON_K1);
pub const SAUNDERSON_K2: f32 = 0.38;
pub const SAUNDERSON_ONE_MINUS_K2: f32 = 1.0 - SAUNDERSON_K2;
pub const REFL_FLOOR: f32 = 0.0004;
pub const REFL_SPAN: f32 = 0.999 - REFL_FLOOR;
pub const INV_REFL_SPAN: f32 = 1.0 / REFL_SPAN;
pub const MIN_BAND_REFLECTANCE: f32 = REFL_FLOOR;
pub const MAX_BAND_REFLECTANCE: f32 = 0.9995;
/// Bulk-scattering floor of the two-constant KM model. `0.04` made near-black pigments almost
/// inert (Black + White at 50% read as a light 78% gray, Black + Yellow stayed yellow), which is
/// why neutral pairs used to be routed through a separate sRGB lerp — and that hand-off made
/// mixing jump discontinuously between "gray" and "barely tinted" colors. `0.12` gives black a
/// realistic tinting strength (Black + White ~ mid gray, Black + Yellow -> olive) so one
/// continuous model covers every pair. Must match `SCATTER_BASE` in `src/utils/pigmentMath.ts`.
pub const SCATTER_FLOOR: f32 = 0.12;

/// Non-negative 8-band visible spectrum sensor weights (410..680 nm, each channel sums to 1.0).
pub const W_R: [f32; 8] = [0.0, 0.0, 0.0, 0.0, 0.0, 0.34, 0.48, 0.18];
pub const W_G: [f32; 8] = [0.0, 0.0, 0.06, 0.56, 0.38, 0.0, 0.0, 0.0];
pub const W_B: [f32; 8] = [0.26, 0.66, 0.08, 0.0, 0.0, 0.0, 0.0, 0.0];

/// Smooth physical primary & secondary reflectance basis curves across 410..680 nm
/// (1:1 port of InkStudio's clean-room 8-band Kubelka-Munk spectral engine).
pub const B_R: [f32; 8] = [0.24, 0.014, 0.001, 0.001, 0.13, 0.96, 1.0, 1.0];
pub const B_G: [f32; 8] = [0.001, 0.001, 0.08, 0.995, 1.0, 0.65, 0.015, 0.001];
pub const B_B: [f32; 8] = [1.0, 1.0, 0.96, 0.52, 0.028, 0.001, 0.001, 0.06];
pub const B_C: [f32; 8] = [0.85, 0.995, 1.0, 0.995, 0.62, 0.002, 0.001, 0.001];
pub const B_M: [f32; 8] = [1.0, 0.995, 0.08, 0.001, 0.003, 0.85, 1.0, 1.0];
pub const B_Y: [f32; 8] = [0.004, 0.004, 0.02, 0.98, 1.0, 1.0, 1.0, 1.0];

// ============================================================================
// Pure Rust Spectral Kubelka-Munk & OKLab Math (100% Parity with WGSL)
// ============================================================================

#[inline]
pub fn srgb_to_linear(c: f32) -> f32 {
    let v = c.clamp(0.0, 1.0);
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

#[inline]
pub fn linear_to_srgb(c: f32) -> f32 {
    let v = c.clamp(0.0, 1.0);
    if v <= 0.003_130_8 {
        v * 12.92
    } else {
        1.055 * v.powf(1.0 / 2.4) - 0.055
    }
}

#[inline]
pub fn linear_rgb_to_oklab(r: f32, g: f32, b: f32) -> [f32; 3] {
    let l = (0.412_221_47 * r + 0.536_332_55 * g + 0.051_445_99 * b).max(0.0);
    let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).max(0.0);
    let s = (0.088_302_46 * r + 0.281_718_84 * g + 0.629_978_7 * b).max(0.0);
    let l_ = l.cbrt();
    let m_ = m.cbrt();
    let s_ = s.cbrt();
    [
        0.210_454_26 * l_ + 0.793_617_8 * m_ - 0.004_072_05 * s_,
        1.977_998_5 * l_ - 2.428_592_2 * m_ + 0.450_593_7 * s_,
        0.025_904_04 * l_ + 0.782_771_77 * m_ - 0.808_675_77 * s_,
    ]
}

#[inline]
pub fn oklab_to_linear_rgb(l: f32, a: f32, b: f32) -> [f32; 3] {
    let l_ = l + 0.396_337_78 * a + 0.215_803_76 * b;
    let m_ = l - 0.105_561_346 * a - 0.063_854_17 * b;
    let s_ = l - 0.089_484_18 * a - 1.291_485_5 * b;
    let l3 = l_ * l_ * l_;
    let m3 = m_ * m_ * m_;
    let s3 = s_ * s_ * s_;
    [
        (4.076_741_7 * l3 - 3.307_711_6 * m3 + 0.230_969_94 * s3).clamp(0.0, 1.0),
        (-1.268_438 * l3 + 2.609_757_4 * m3 - 0.341_319_38 * s3).clamp(0.0, 1.0),
        (-0.004_196_086_3 * l3 - 0.703_418_6 * m3 + 1.707_614_7 * s3).clamp(0.0, 1.0),
    ]
}

/// Mixes two sRGB `[0..=1]` colors in OKLab perceptual space.
#[inline]
pub fn mix_oklab_srgb(c1: [f32; 3], c2: [f32; 3], t: f32) -> [f32; 3] {
    let f = t.clamp(0.0, 1.0);
    let lab1 = linear_rgb_to_oklab(
        srgb_to_linear(c1[0]),
        srgb_to_linear(c1[1]),
        srgb_to_linear(c1[2]),
    );
    let lab2 = linear_rgb_to_oklab(
        srgb_to_linear(c2[0]),
        srgb_to_linear(c2[1]),
        srgb_to_linear(c2[2]),
    );
    let lin = oklab_to_linear_rgb(
        lab1[0] + (lab2[0] - lab1[0]) * f,
        lab1[1] + (lab2[1] - lab1[1]) * f,
        lab1[2] + (lab2[2] - lab1[2]) * f,
    );
    [
        linear_to_srgb(lin[0]),
        linear_to_srgb(lin[1]),
        linear_to_srgb(lin[2]),
    ]
}

#[inline]
fn estimate_pigment_scattering(lr: f32, lg: f32, lb: f32) -> f32 {
    let lum = (0.2126 * lr + 0.7152 * lg + 0.0722 * lb).clamp(0.0, 1.0);
    let min_c = lr.min(lg).min(lb).clamp(0.0, 1.0);
    let max_c = lr.max(lg).max(lb).clamp(0.0, 1.0);
    // Two-constant Kubelka-Munk bulk scattering: carbon black has very low scattering,
    // chromatic pigments scatter proportionally to peak reflectance & luminance, and TiO2 white reaches 1.0.
    SCATTER_FLOOR + 0.12 * lum.sqrt() + 0.66 * max_c.cbrt() + 0.18 * min_c.sqrt()
}

#[inline]
fn measured_to_internal(rm: f32) -> f32 {
    let x = if rm > SAUNDERSON_K1 {
        (rm - SAUNDERSON_K1) * SAUNDERSON_INV_ONE_MINUS_K1
    } else {
        0.0
    };
    let ri = x / (SAUNDERSON_ONE_MINUS_K2 + SAUNDERSON_K2 * x);
    REFL_FLOOR + ri * REFL_SPAN
}

#[inline]
fn internal_to_measured(ri: f32) -> f32 {
    let r = ((ri - REFL_FLOOR) * INV_REFL_SPAN).clamp(0.0, 1.0);
    let x = (SAUNDERSON_ONE_MINUS_K2 * r) / (1.0 - SAUNDERSON_K2 * r).max(1e-5);
    SAUNDERSON_K1 + (1.0 - SAUNDERSON_K1) * x
}

/// Inverse Kubelka-Munk: reflectance of an opaque layer with absorption/scattering ratio `ks`.
///
/// `R = 1 + K/S - sqrt((K/S)^2 + 2 K/S)` loses almost every significant digit to cancellation
/// for dark pigments in `f32` (K/S ~ 1000 for black -> ~25% error, visible as banding/speckle in
/// deep shadows). The algebraically identical `1 / (1 + K/S + sqrt(...))` is exact.
#[inline]
pub fn km_reflectance(ks: f32) -> f32 {
    let k = ks.max(0.0);
    1.0 / (1.0 + k + (k * k + 2.0 * k).sqrt())
}

/// Encodes an sRGB `[0..=1]` color into the 12-float spectral two-constant Kubelka-Munk state:
/// `[u0..u7, S, resR, resG, resB]` where `u_i = S * cbrt((1 - R_i)^2 / (2 * R_i))`.
pub fn srgb_to_spectral_state(srgb: [f32; 3]) -> [f32; SPECTRAL_STATE_SIZE] {
    let lr = srgb_to_linear(srgb[0]);
    let lg = srgb_to_linear(srgb[1]);
    let lb = srgb_to_linear(srgb[2]);
    let rr = measured_to_internal(lr);
    let gg = measured_to_internal(lg);
    let bb = measured_to_internal(lb);
    let s_scatter = estimate_pigment_scattering(lr, lg, lb);

    let (w, c, p, sec_basis, pri_basis): (f32, f32, f32, &[f32; 8], &[f32; 8]) =
        if rr <= gg && rr <= bb {
            if gg <= bb {
                (rr, gg - rr, bb - gg, &B_C, &B_B)
            } else {
                (rr, bb - rr, gg - bb, &B_C, &B_G)
            }
        } else if gg <= rr && gg <= bb {
            if rr <= bb {
                (gg, rr - gg, bb - rr, &B_M, &B_B)
            } else {
                (gg, bb - gg, rr - bb, &B_M, &B_R)
            }
        } else if rr <= gg {
            (bb, rr - bb, gg - rr, &B_Y, &B_G)
        } else {
            (bb, gg - bb, rr - gg, &B_Y, &B_R)
        };

    let mut state = [0.0f32; SPECTRAL_STATE_SIZE];
    let mut br = 0.0f32;
    let mut bg = 0.0f32;
    let mut bb_acc = 0.0f32;

    for i in 0..SPECTRAL_BANDS {
        let rc = (w + c * sec_basis[i] + p * pri_basis[i])
            .clamp(MIN_BAND_REFLECTANCE, MAX_BAND_REFLECTANCE);
        let rm = internal_to_measured(rc);
        br += rm * W_R[i];
        bg += rm * W_G[i];
        bb_acc += rm * W_B[i];
        let one_m = 1.0 - rc;
        let ks = (one_m * one_m) / (2.0 * rc);
        state[i] = s_scatter * ks.cbrt();
    }

    state[8] = s_scatter;
    state[9] = lr - br;
    state[10] = lg - bg;
    state[11] = lb - bb_acc;
    state
}

/// Decodes a 12-float spectral KM state back into sRGB `[0..=1]`.
pub fn spectral_state_to_srgb(state: &[f32; SPECTRAL_STATE_SIZE]) -> [f32; 3] {
    let inv_s = 1.0 / state[8].max(1e-6);
    let mut mr = 0.0f32;
    let mut mg = 0.0f32;
    let mut mb = 0.0f32;

    for i in 0..SPECTRAL_BANDS {
        let u = (state[i] * inv_s).max(0.0);
        let ks = u * u * u;
        let rm = internal_to_measured(km_reflectance(ks));
        mr += rm * W_R[i];
        mg += rm * W_G[i];
        mb += rm * W_B[i];
    }

    [
        linear_to_srgb((mr + state[9]).clamp(0.0, 1.0)),
        linear_to_srgb((mg + state[10]).clamp(0.0, 1.0)),
        linear_to_srgb((mb + state[11]).clamp(0.0, 1.0)),
    ]
}

/// Mixes two sRGB `[0..=1]` colors with controllable Kubelka-Munk subtractive pigment strength
/// (`strength = 0` -> pure linear sRGB blend, `strength = 1` -> full 8-band Kubelka-Munk).
pub fn mix_pigments_srgb(c1: [f32; 3], c2: [f32; 3], t: f32, strength: f32) -> [f32; 3] {
    let f = t.clamp(0.0, 1.0);
    if f <= 1e-6 {
        return c1;
    }
    if f >= 1.0 - 1e-6 {
        return c2;
    }
    let s = strength.clamp(0.0, 1.0);
    let lin = [
        c1[0] + (c2[0] - c1[0]) * f,
        c1[1] + (c2[1] - c1[1]) * f,
        c1[2] + (c2[2] - c1[2]) * f,
    ];
    if s <= 0.005 {
        return lin;
    }

    // Identical colors: skip the spectral round trip (exact self-mix invariance)
    let d = [c2[0] - c1[0], c2[1] - c1[1], c2[2] - c1[2]];
    if d[0] * d[0] + d[1] * d[1] + d[2] * d[2] < 1e-7 {
        return lin;
    }

    let st1 = srgb_to_spectral_state(c1);
    let st2 = srgb_to_spectral_state(c2);
    let mut mixed = [0.0f32; SPECTRAL_STATE_SIZE];
    let w1 = 1.0 - f;
    for i in 0..SPECTRAL_STATE_SIZE {
        mixed[i] = st1[i] * w1 + st2[i] * f;
    }
    let km_srgb = spectral_state_to_srgb(&mixed);

    // One continuous model for every pair (no separate gray/sRGB path, see `SCATTER_FLOOR`)
    if s >= 0.995 {
        return km_srgb;
    }
    [
        (lin[0] + (km_srgb[0] - lin[0]) * s).clamp(0.0, 1.0),
        (lin[1] + (km_srgb[1] - lin[1]) * s).clamp(0.0, 1.0),
        (lin[2] + (km_srgb[2] - lin[2]) * s).clamp(0.0, 1.0),
    ]
}

/// Encodes a translucent pigment (`srgb`, `alpha`) over white paper into a spectral KM state.
pub fn encode_pigment_over_white(srgb: [f32; 3], alpha: f32) -> [f32; SPECTRAL_STATE_SIZE] {
    let a = alpha.clamp(0.0, 1.0);
    let white = srgb_to_spectral_state([1.0, 1.0, 1.0]);
    let pig = srgb_to_spectral_state(srgb);
    let mut out = [0.0f32; SPECTRAL_STATE_SIZE];
    let w_bg = 1.0 - a;
    for i in 0..SPECTRAL_STATE_SIZE {
        out[i] = white[i] * w_bg + pig[i] * a;
    }
    out
}

/// Composites a straight sRGB pigment stroke `(src_rgb, src_a)` over a straight sRGB destination
/// `(dst_rgb, dst_a)` using two-constant Kubelka-Munk subtractive pigment physics.
pub fn composite_pigment_over_pixel(
    dst_rgba: [f32; 4],
    src_rgba: [f32; 4],
    strength: f32,
) -> [f32; 4] {
    let sa = src_rgba[3].clamp(0.0, 1.0);
    if sa <= 1e-5 {
        return dst_rgba;
    }
    let da = dst_rgba[3].clamp(0.0, 1.0);
    if da <= 1e-5 {
        return [src_rgba[0], src_rgba[1], src_rgba[2], sa];
    }
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 1e-5 {
        return [0.0; 4];
    }
    let t = (sa / out_a).clamp(0.0, 1.0);
    let mixed = mix_pigments_srgb(
        [dst_rgba[0], dst_rgba[1], dst_rgba[2]],
        [src_rgba[0], src_rgba[1], src_rgba[2]],
        t,
        strength,
    );
    [mixed[0], mixed[1], mixed[2], out_a]
}

/// Merges an ordinary (stamp or ribbon) stroke pixel into the layer like paint: same coverage as
/// the plain merge, but the colours mix as pigments. `combine` is a `CspBrushCombineMode` code
/// accepted by `NativeBrushConfig::stroke_pigment_strength`. CPU twin of `PIGMENT_STROKE_WGSL`.
pub fn merge_pigment_stroke_pixel(
    dst_rgb: [f32; 3],
    dst_a: f32,
    src_rgb: [f32; 3],
    stroke_a: f32,
    combine: u32,
    alpha_locked: bool,
    strength: f32,
) -> [f32; 4] {
    let over_a = stroke_a + dst_a * (1.0 - stroke_a);
    let (t, out_a) = match (combine, alpha_locked) {
        (29, true) => (0.0, dst_a),
        (29, false) => (stroke_a * (1.0 - dst_a) / over_a.max(1e-5), over_a),
        (_, true) => (stroke_a, dst_a),
        (31, false) => (stroke_a / over_a.max(1e-5), dst_a.max(stroke_a)),
        _ => (stroke_a / over_a.max(1e-5), over_a),
    };
    let rgb = mix_pigments_srgb(dst_rgb, src_rgb, t, strength);
    [rgb[0], rgb[1], rgb[2], out_a.clamp(0.0, 1.0)]
}

/// WGSL twin of [`merge_pigment_stroke_pixel`]; needs [`PIGMENT_WGSL`].
pub const PIGMENT_STROKE_WGSL: &str = r#"
// Combine modes that lay paint on paint: Normal, Behind, Compare Density.
fn merges_as_pigment(mode: u32, dst_a: f32, strength: f32) -> bool {
    return strength > 0.005 && dst_a > 0.0005
        && (mode == 0u || mode == 29u || mode == 31u);
}

fn merge_pigment_stroke(
    dst_rgb: vec3<f32>,
    dst_a: f32,
    src_rgb: vec3<f32>,
    stroke_a: f32,
    mode: u32,
    alpha_locked: bool,
    strength: f32,
) -> vec4<f32> {
    let over_a = stroke_a + dst_a * (1.0 - stroke_a);
    var t = stroke_a / max(1e-5, over_a);
    var out_a = over_a;
    if (mode == 29u) {
        t = t * (1.0 - dst_a);
    } else if (mode == 31u) {
        out_a = max(dst_a, stroke_a);
    }
    if (alpha_locked) {
        t = select(stroke_a, 0.0, mode == 29u);
        out_a = dst_a;
    }
    return vec4<f32>(mix_pigments_srgb(dst_rgb, src_rgb, t, strength), clamp(out_a, 0.0, 1.0));
}
"#;

// ============================================================================
// Reusable WGSL Spectral Kubelka-Munk + OKLab Library (Included in Compute Shaders)
// ============================================================================

/// WGSL library implementing exact 8-band Kubelka-Munk + Saunderson + Linear sRGB <-> OKLab
/// matching the Rust CPU reference functions above.
pub const PIGMENT_WGSL: &str = r#"
// Vectorized 8-band Kubelka-Munk spectral basis curves split into lo (bands 0..3) & hi (bands 4..7):
// eliminates FXC dynamic const-array indexing & 16 per-band branches while computing the exact same
// 8-band spectral model as the Rust CPU reference.
const KM_BR_LO: vec4<f32> = vec4<f32>(0.240, 0.014, 0.001, 0.001);
const KM_BR_HI: vec4<f32> = vec4<f32>(0.130, 0.960, 1.000, 1.000);
const KM_BG_LO: vec4<f32> = vec4<f32>(0.001, 0.001, 0.080, 0.995);
const KM_BG_HI: vec4<f32> = vec4<f32>(1.000, 0.650, 0.015, 0.001);
const KM_BB_LO: vec4<f32> = vec4<f32>(1.000, 1.000, 0.960, 0.520);
const KM_BB_HI: vec4<f32> = vec4<f32>(0.028, 0.001, 0.001, 0.060);
const KM_BC_LO: vec4<f32> = vec4<f32>(0.850, 0.995, 1.000, 0.995);
const KM_BC_HI: vec4<f32> = vec4<f32>(0.620, 0.002, 0.001, 0.001);
const KM_BM_LO: vec4<f32> = vec4<f32>(1.000, 0.995, 0.080, 0.001);
const KM_BM_HI: vec4<f32> = vec4<f32>(0.003, 0.850, 1.000, 1.000);
const KM_BY_LO: vec4<f32> = vec4<f32>(0.004, 0.004, 0.020, 0.980);
const KM_BY_HI: vec4<f32> = vec4<f32>(1.000, 1.000, 1.000, 1.000);

fn srgb_to_lin(c: vec3<f32>) -> vec3<f32> {
    let v = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
    let hi = pow((v + vec3<f32>(0.055)) * (1.0 / 1.055), vec3<f32>(2.4));
    return select(hi, v * (1.0 / 12.92), v <= vec3<f32>(0.04045));
}

fn lin_to_srgb(c: vec3<f32>) -> vec3<f32> {
    let v = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
    let hi = 1.055 * pow(max(v, vec3<f32>(1e-12)), vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055);
    return select(hi, v * 12.92, v <= vec3<f32>(0.0031308));
}

fn cbrt_pos(x: f32) -> f32 {
    return select(0.0, pow(max(x, 1e-12), 1.0 / 3.0), x > 1e-12);
}

fn lin_rgb_to_oklab(c: vec3<f32>) -> vec3<f32> {
    let lms = vec3<f32>(
        0.41222147 * c.r + 0.53633255 * c.g + 0.05144599 * c.b,
        0.21190350 * c.r + 0.68069955 * c.g + 0.10739696 * c.b,
        0.08830246 * c.r + 0.28171884 * c.g + 0.62997870 * c.b,
    );
    let r = select(vec3<f32>(0.0), pow(max(lms, vec3<f32>(1e-12)), vec3<f32>(1.0 / 3.0)), lms > vec3<f32>(1e-12));
    return vec3<f32>(
        0.21045426 * r.x + 0.79361778 * r.y - 0.00407205 * r.z,
        1.97799850 * r.x - 2.42859220 * r.y + 0.45059370 * r.z,
        0.02590404 * r.x + 0.78277177 * r.y - 0.80867577 * r.z,
    );
}

fn oklab_to_lin_rgb(lab: vec3<f32>) -> vec3<f32> {
    let l_ = lab.x + 0.39633778 * lab.y + 0.21580376 * lab.z;
    let m_ = lab.x - 0.10556135 * lab.y - 0.06385417 * lab.z;
    let s_ = lab.x - 0.08948418 * lab.y - 1.29148550 * lab.z;
    let l3 = l_ * l_ * l_;
    let m3 = m_ * m_ * m_;
    let s3 = s_ * s_ * s_;
    return clamp(vec3<f32>(
        4.0767417 * l3 - 3.3077116 * m3 + 0.23096994 * s3,
       -1.2684380 * l3 + 2.6097574 * m3 - 0.34131938 * s3,
       -0.0041961 * l3 - 0.7034186 * m3 + 1.70761470 * s3,
    ), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn mix_oklab_srgb(c1: vec3<f32>, c2: vec3<f32>, t: f32) -> vec3<f32> {
    let f = clamp(t, 0.0, 1.0);
    let lab1 = lin_rgb_to_oklab(srgb_to_lin(c1));
    let lab2 = lin_rgb_to_oklab(srgb_to_lin(c2));
    return lin_to_srgb(oklab_to_lin_rgb(mix(lab1, lab2, f)));
}

fn km_measured_to_internal_v3(rm: vec3<f32>) -> vec3<f32> {
    let x = max(vec3<f32>(0.0), (rm - vec3<f32>(0.0052)) * 1.00522718);
    let ri = x / (vec3<f32>(0.62) + 0.38 * x);
    return vec3<f32>(0.0004) + ri * 0.9986;
}

fn km_internal_to_measured_v4(ri: vec4<f32>) -> vec4<f32> {
    let r = clamp((ri - vec4<f32>(0.0004)) * 1.00140196, vec4<f32>(0.0), vec4<f32>(1.0));
    let x = (0.62 * r) / max(vec4<f32>(0.0001), vec4<f32>(1.0) - 0.38 * r);
    return vec4<f32>(0.0052) + 0.9948 * x;
}

struct KmSpec8 {
    lo: vec4<f32>,
    hi: vec4<f32>,
};

// Branchless 8-band spectral decomposition: 100% identical to the 6-sector RGB ordering in the
// Rust reference, with ZERO branches (fast FXC compilation + zero SIMD warp divergence).
fn km_spectral_refl_8(ir: vec3<f32>) -> KmSpec8 {
    let lo_c = min(min(ir.r, ir.g), ir.b);
    let hi_c = max(max(ir.r, ir.g), ir.b);
    let mid_c = ir.r + ir.g + ir.b - lo_c - hi_c;
    let d1 = max(0.0, mid_c - lo_c);
    let d2 = max(0.0, hi_c - mid_c);

    let is_lo_r = (ir.r <= ir.g) && (ir.r <= ir.b);
    let is_lo_g = !is_lo_r && (ir.g <= ir.b);
    let sec_lo = select(select(KM_BY_LO, KM_BM_LO, is_lo_g), KM_BC_LO, is_lo_r);
    let sec_hi = select(select(KM_BY_HI, KM_BM_HI, is_lo_g), KM_BC_HI, is_lo_r);

    let is_hi_r = (ir.r >= ir.g) && (ir.r >= ir.b);
    let is_hi_g = !is_hi_r && (ir.g >= ir.b);
    let pri_lo = select(select(KM_BB_LO, KM_BG_LO, is_hi_g), KM_BR_LO, is_hi_r);
    let pri_hi = select(select(KM_BB_HI, KM_BG_HI, is_hi_g), KM_BR_HI, is_hi_r);

    let lo = clamp(vec4<f32>(lo_c) + d1 * sec_lo + d2 * pri_lo, vec4<f32>(0.0004), vec4<f32>(0.9995));
    let hi = clamp(vec4<f32>(lo_c) + d1 * sec_hi + d2 * pri_hi, vec4<f32>(0.0004), vec4<f32>(0.9995));
    return KmSpec8(lo, hi);
}

// Inverse KM in cancellation-free vectorized form (`1 / (1 + k + sqrt(k^2 + 2k))`).
fn km_mix_band_v4(r1: vec4<f32>, r2: vec4<f32>, w1: f32, w2: f32) -> vec4<f32> {
    let d1 = vec4<f32>(1.0) - r1;
    let d2 = vec4<f32>(1.0) - r2;
    let ks1 = (d1 * d1) / (2.0 * r1);
    let ks2 = (d2 * d2) / (2.0 * r2);
    let u1 = select(vec4<f32>(0.0), pow(max(ks1, vec4<f32>(1e-12)), vec4<f32>(1.0 / 3.0)), ks1 > vec4<f32>(1e-12));
    let u2 = select(vec4<f32>(0.0), pow(max(ks2, vec4<f32>(1e-12)), vec4<f32>(1.0 / 3.0)), ks2 > vec4<f32>(1e-12));
    let um = max(vec4<f32>(0.0), u1 * w1 + u2 * w2);
    let ks = um * um * um;
    let refl = vec4<f32>(1.0) / (vec4<f32>(1.0) + ks + sqrt(ks * ks + 2.0 * ks));
    return km_internal_to_measured_v4(refl);
}

fn km_project_rgb(lo: vec4<f32>, hi: vec4<f32>) -> vec3<f32> {
    return vec3<f32>(
        hi.y * 0.34 + hi.z * 0.48 + hi.w * 0.18,
        lo.z * 0.06 + lo.w * 0.56 + hi.x * 0.38,
        lo.x * 0.26 + lo.y * 0.66 + lo.z * 0.08,
    );
}

fn mix_pigments_srgb(c1: vec3<f32>, c2: vec3<f32>, t: f32, strength: f32) -> vec3<f32> {
    let ct = clamp(t, 0.0, 1.0);
    let lin = mix(c1, c2, ct);
    let s = clamp(strength, 0.0, 1.0);
    if (s <= 0.005 || ct <= 0.0001 || ct >= 0.9999) {
        return lin;
    }
    // Identical colors (constant while a brush repaints its own wet paint): exact identity
    let dc = c2 - c1;
    if (dot(dc, dc) < 1e-7) {
        return lin;
    }

    let l1 = srgb_to_lin(c1);
    let l2 = srgb_to_lin(c2);
    let ir1 = km_measured_to_internal_v3(l1);
    let ir2 = km_measured_to_internal_v3(l2);

    let lum1 = dot(l1, vec3<f32>(0.2126, 0.7152, 0.0722));
    let lum2 = dot(l2, vec3<f32>(0.2126, 0.7152, 0.0722));
    let min1 = min(min(l1.r, l1.g), l1.b);
    let min2 = min(min(l2.r, l2.g), l2.b);
    let max1 = clamp(max(max(l1.r, l1.g), l1.b), 0.0, 1.0);
    let max2 = clamp(max(max(l2.r, l2.g), l2.b), 0.0, 1.0);
    let sc1 = 0.12 + 0.12 * sqrt(clamp(lum1, 0.0, 1.0)) + 0.66 * cbrt_pos(max1) + 0.18 * sqrt(clamp(min1, 0.0, 1.0));
    let sc2 = 0.12 + 0.12 * sqrt(clamp(lum2, 0.0, 1.0)) + 0.66 * cbrt_pos(max2) + 0.18 * sqrt(clamp(min2, 0.0, 1.0));
    let inv_t = 1.0 - ct;
    let w1 = (inv_t * sc1) / max(0.000001, inv_t * sc1 + ct * sc2);
    let w2 = 1.0 - w1;

    let s1 = km_spectral_refl_8(ir1);
    let s2 = km_spectral_refl_8(ir2);
    let b1 = km_project_rgb(km_internal_to_measured_v4(s1.lo), km_internal_to_measured_v4(s1.hi));
    let b2 = km_project_rgb(km_internal_to_measured_v4(s2.lo), km_internal_to_measured_v4(s2.hi));
    let m_lo = km_mix_band_v4(s1.lo, s2.lo, w1, w2);
    let m_hi = km_mix_band_v4(s1.hi, s2.hi, w1, w2);
    let m_base = km_project_rgb(m_lo, m_hi);

    let res1 = l1 - b1;
    let res2 = l2 - b2;
    let pig = lin_to_srgb(clamp(m_base + res1 * inv_t + res2 * ct, vec3<f32>(0.0), vec3<f32>(1.0)));
    return mix(lin, pig, s);
}

fn composite_pigment_over(dst_rgba: vec4<f32>, src_rgba: vec4<f32>, strength: f32) -> vec4<f32> {
    let sa = clamp(src_rgba.a, 0.0, 1.0);
    if (sa <= 1e-5) { return dst_rgba; }
    let da = clamp(dst_rgba.a, 0.0, 1.0);
    if (da <= 1e-5) { return vec4<f32>(src_rgba.rgb, sa); }
    let out_a = sa + da * (1.0 - sa);
    if (out_a <= 1e-5) { return vec4<f32>(0.0); }
    let t = clamp(sa / out_a, 0.0, 1.0);
    let mixed = mix_pigments_srgb(dst_rgba.rgb, src_rgba.rgb, t, strength);
    return vec4<f32>(mixed, out_a);
}

/// Per-dab pigment blend used by the color-mixing stamp engine.
///
/// This used to be a separate 4-band approximation with polynomial sRGB transfer curves that did
/// not invert each other: every dab that re-covered its own wet paint shifted the color (channels
/// below ~0.25 collapsed to black after a few dozen overlapping dabs, highlights sank), and it
/// mixed differently from the bristle engine & the UI preview. It now runs the exact 8-band model,
/// whose self-mix is an identity, so scrubbing over the same color is perfectly stable.
fn mix_pigments_fast_srgb(c1: vec3<f32>, c2: vec3<f32>, t: f32, strength: f32) -> vec3<f32> {
    return mix_pigments_srgb(c1, c2, t, strength);
}

fn composite_pigment_over_fast(dst_rgba: vec4<f32>, src_rgba: vec4<f32>, strength: f32) -> vec4<f32> {
    let sa = clamp(src_rgba.a, 0.0, 1.0);
    if (sa <= 1e-5) { return dst_rgba; }
    let da = clamp(dst_rgba.a, 0.0, 1.0);
    if (da <= 1e-5) { return vec4<f32>(src_rgba.rgb, sa); }
    let out_a = sa + da * (1.0 - sa);
    if (out_a <= 1e-5) { return vec4<f32>(0.0); }
    let t = clamp(sa / out_a, 0.0, 1.0);
    let mixed = mix_pigments_fast_srgb(dst_rgba.rgb, src_rgba.rgb, t, strength);
    return vec4<f32>(mixed, out_a);
}
"#;

// ============================================================================
// Persistent GPU BrushLoadBuffer (64 Bristles + 16×16 Spatial Tip Mixer)
// ============================================================================

/// One GPU-resident bristle pigment reservoir slot (`64` bytes, 16-byte aligned).
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct GpuBristleSlot {
    /// `[r, g, b, load]` — live mixed pigment (sRGB 0..=1) + remaining paint load (0..=1).
    pub color_load: [f32; 4],
    /// `[dirty_r, dirty_g, dirty_b, wetness]` — persistent dirty pigment across strokes + wetness.
    pub dirty_wet: [f32; 4],
    /// `[carry_alpha, has_canvas, orig_r, orig_g]` — smear/running-color carry + original fg color.
    pub state_carry: [f32; 4],
    /// `[orig_b, groove_weight, width_factor, initialized]`
    pub meta: [f32; 4],
}

impl GpuBristleSlot {
    pub fn fresh(fg: [f32; 3], paint_load: f32, wetness: f32, groove_weight: f32) -> Self {
        Self {
            color_load: [fg[0], fg[1], fg[2], paint_load.clamp(0.0, 1.0)],
            dirty_wet: [fg[0], fg[1], fg[2], wetness.clamp(0.0, 1.0)],
            state_carry: [0.0, 0.0, fg[0], fg[1]],
            meta: [fg[2], groove_weight, 1.0, 0.0],
        }
    }
}

/// One GPU-resident 2D `16×16` Spatial Tip Mixer cell (`32` bytes) for CSP `colorMixing` stamps.
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct GpuSpatialTipCell {
    /// `[r, g, b, alpha]` — carried pigment & pickup opacity in oriented tip space.
    pub rgba: [f32; 4],
    /// `[has_pickup, load, wetness, pad]`
    pub state: [f32; 4],
}

const MAX_DIRTY_BRUSH_PRESETS: usize = 16;

/// Persistent GPU VRAM bank storing per-preset `BrushLoadBuffer`s so `autoClean: false`
/// preserves dirty multi-bristle pigment across strokes with ZERO CPU `readPixels`!
/// Bounded by LRU eviction (`MAX_DIRTY_BRUSH_PRESETS`) so switching across hundreds of
/// presets never leaks GPU storage buffers indefinitely.
pub struct DirtyBrushGpuBank {
    /// Per-preset GPU bristle + dedicated underbed buffers (`TOTAL_BRISTLE_SLOTS * 64` bytes), with unique IDs + LRU tick.
    bristle_buffers: HashMap<String, (u64, wgpu::Buffer, u64)>,
    /// Per-preset GPU spatial tip mixer buffers (`256 * 32` bytes = 8,192 bytes each), with unique IDs + LRU tick.
    tip_mixer_buffers: HashMap<String, (u64, wgpu::Buffer, u64)>,
    /// Pre-stroke GPU snapshot of a dirty bristle reservoir (`None` inner buffer = didn't exist before stroke).
    bristle_reraster_snapshot: Option<(String, Option<wgpu::Buffer>)>,
    /// Pre-stroke GPU snapshot of a dirty 16×16 spatial tip mixer (`None` inner buffer = didn't exist before stroke).
    tip_mixer_reraster_snapshot: Option<(String, Option<wgpu::Buffer>)>,
    next_bristle_buf_id: u64,
    next_tip_buf_id: u64,
    lru_clock: u64,
}

impl Default for DirtyBrushGpuBank {
    fn default() -> Self {
        Self::new()
    }
}

impl DirtyBrushGpuBank {
    pub fn new() -> Self {
        Self {
            bristle_buffers: HashMap::new(),
            tip_mixer_buffers: HashMap::new(),
            bristle_reraster_snapshot: None,
            tip_mixer_reraster_snapshot: None,
            next_bristle_buf_id: 1,
            next_tip_buf_id: 1,
            lru_clock: 1,
        }
    }

    #[inline]
    fn next_tick(&mut self) -> u64 {
        self.lru_clock = self.lru_clock.wrapping_add(1);
        self.lru_clock
    }

    /// Snapshots a preset's pre-stroke GPU bristle reservoir (GPU-to-GPU copy, zero CPU readback)
    /// so finalize re-raster (`post_correction` / `useOut`) can rewind to the exact pre-stroke state
    /// instead of double-contaminating `autoClean: false` brushes!
    pub fn snapshot_bristle_for_reraster(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
    ) {
        let snap = if let Some((_, src_buf, _)) = self.bristle_buffers.get(preset_key) {
            let size = (TOTAL_BRISTLE_SLOTS * std::mem::size_of::<GpuBristleSlot>()) as u64;
            let dst = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-np-bristle-reraster-snap"),
                size,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-np-bristle-snap-enc"),
            });
            enc.copy_buffer_to_buffer(src_buf, 0, &dst, 0, size);
            queue.submit(Some(enc.finish()));
            Some(dst)
        } else {
            None
        };
        self.bristle_reraster_snapshot = Some((preset_key.to_string(), snap));
    }

    /// Restores the pre-stroke bristle reservoir snapshot before finalize re-raster.
    #[allow(clippy::too_many_arguments)]
    pub fn restore_bristle_from_reraster(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
        fg_color: [f32; 3],
        paint_load: f32,
        wetness: f32,
    ) -> bool {
        let Some((snap_key, snap_buf)) = self.bristle_reraster_snapshot.as_ref() else {
            return false;
        };
        if snap_key != preset_key {
            return false;
        }
        if let Some(src_snap) = snap_buf {
            if let Some((_, dst_buf, _)) = self.bristle_buffers.get(preset_key) {
                let size = (TOTAL_BRISTLE_SLOTS * std::mem::size_of::<GpuBristleSlot>()) as u64;
                let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-np-bristle-restore-enc"),
                });
                enc.copy_buffer_to_buffer(src_snap, 0, dst_buf, 0, size);
                queue.submit(Some(enc.finish()));
                return true;
            }
        } else {
            // Did not exist before stroke -> reset clean to fg_color
            let _ = self.acquire_bristle_buffer_with_id(
                device,
                queue,
                preset_key,
                fg_color,
                paint_load,
                wetness,
                true,
            );
            return true;
        }
        false
    }

    /// Snapshots a preset's pre-stroke GPU 16×16 `SpatialTipMixer` buffer for finalize re-raster.
    pub fn snapshot_tip_mixer_for_reraster(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
    ) {
        let snap = if let Some((_, src_buf, _)) = self.tip_mixer_buffers.get(preset_key) {
            let size = (SPATIAL_TIP_CELLS * std::mem::size_of::<GpuSpatialTipCell>()) as u64;
            let dst = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ink-np-tip-reraster-snap"),
                size,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("ink-np-tip-snap-enc"),
            });
            enc.copy_buffer_to_buffer(src_buf, 0, &dst, 0, size);
            queue.submit(Some(enc.finish()));
            Some(dst)
        } else {
            None
        };
        self.tip_mixer_reraster_snapshot = Some((preset_key.to_string(), snap));
    }

    /// Restores the pre-stroke 16×16 `SpatialTipMixer` snapshot before finalize re-raster.
    #[allow(clippy::too_many_arguments)]
    pub fn restore_tip_mixer_from_reraster(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
        fg_color: [f32; 3],
        paint_load: f32,
        wetness: f32,
    ) -> bool {
        let Some((snap_key, snap_buf)) = self.tip_mixer_reraster_snapshot.as_ref() else {
            return false;
        };
        if snap_key != preset_key {
            return false;
        }
        if let Some(src_snap) = snap_buf {
            if let Some((_, dst_buf, _)) = self.tip_mixer_buffers.get(preset_key) {
                let size = (SPATIAL_TIP_CELLS * std::mem::size_of::<GpuSpatialTipCell>()) as u64;
                let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("ink-np-tip-restore-enc"),
                });
                enc.copy_buffer_to_buffer(src_snap, 0, dst_buf, 0, size);
                queue.submit(Some(enc.finish()));
                return true;
            }
        } else {
            let _ = self.acquire_tip_mixer_buffer_with_id(
                device,
                queue,
                preset_key,
                fg_color,
                paint_load,
                wetness,
                true,
            );
            return true;
        }
        false
    }

    pub fn clear_reraster_snapshots(&mut self) {
        self.bristle_reraster_snapshot = None;
        self.tip_mixer_reraster_snapshot = None;
    }

    /// Returns (or creates) the persistent GPU bristle `BrushLoadBuffer` + unique buffer ID for `preset_key`.
    /// Allocates `TOTAL_BRISTLE_SLOTS` (`0..64` real bristles + `64..69` dedicated underbed bands)
    /// so underbed bands NEVER collide with real bristle reservoirs!
    #[allow(clippy::too_many_arguments)]
    pub fn acquire_bristle_buffer_with_id(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
        fg_color: [f32; 3],
        paint_load: f32,
        wetness: f32,
        auto_clean: bool,
    ) -> (&wgpu::Buffer, u64, bool) {
        let existed = self.bristle_buffers.contains_key(preset_key);
        if !existed {
            let protected = self
                .bristle_reraster_snapshot
                .as_ref()
                .map(|(k, _)| k.as_str());
            while self.bristle_buffers.len() >= MAX_DIRTY_BRUSH_PRESETS {
                let Some(oldest) = self
                    .bristle_buffers
                    .iter()
                    .filter(|(k, _)| Some(k.as_str()) != protected)
                    .min_by_key(|(_, (_, _, tick))| *tick)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                self.bristle_buffers.remove(&oldest);
            }
        }
        let tick = self.next_tick();
        let next_id = &mut self.next_bristle_buf_id;
        let (id, buf, last_tick) = self
            .bristle_buffers
            .entry(preset_key.to_string())
            .or_insert_with(|| {
                let id = *next_id;
                *next_id = next_id.saturating_add(1);
                let b = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-np-bristle-load-buf"),
                    size: (TOTAL_BRISTLE_SLOTS * std::mem::size_of::<GpuBristleSlot>()) as u64,
                    usage: wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_DST
                        | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                });
                (id, b, tick)
            });
        *last_tick = tick;

        let needs_reset = auto_clean || !existed;
        if needs_reset {
            let mut init = [GpuBristleSlot::zeroed(); TOTAL_BRISTLE_SLOTS];
            for (i, slot) in init.iter_mut().enumerate() {
                let u = if i < MAX_BRISTLES {
                    (i as f32 + 0.5) / MAX_BRISTLES as f32 * 2.0 - 1.0
                } else {
                    ((i - UNDERBED_SLOT_BASE) as f32 / (UNDERBED_BANDS.saturating_sub(1).max(1) as f32))
                        * 1.44
                        - 0.72
                };
                let groove = 0.75 + 0.25 * (1.0 - u * u);
                *slot = GpuBristleSlot::fresh(fg_color, paint_load, wetness, groove);
            }
            queue.write_buffer(buf, 0, bytemuck::cast_slice(&init));
        }
        (buf, *id, !needs_reset)
    }

    /// Returns (or creates) the persistent GPU bristle `BrushLoadBuffer` for `preset_key`.
    /// When `auto_clean` is `true` OR the buffer was just created, initializes all slots
    /// to clean foreground paint on GPU (`queue.write_buffer`). When `auto_clean` is `false`
    /// and a dirty buffer already exists for `preset_key`, preserves its exact GPU VRAM state!
    #[allow(clippy::too_many_arguments)]
    pub fn acquire_bristle_buffer(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
        fg_color: [f32; 3],
        paint_load: f32,
        wetness: f32,
        auto_clean: bool,
    ) -> (&wgpu::Buffer, bool) {
        let (buf, _, preserved) = self.acquire_bristle_buffer_with_id(
            device,
            queue,
            preset_key,
            fg_color,
            paint_load,
            wetness,
            auto_clean,
        );
        (buf, preserved)
    }

    /// Returns (or creates) the GPU 16×16 `SpatialTipMixer` buffer + its unique ID for `preset_key`.
    #[allow(clippy::too_many_arguments)]
    pub fn acquire_tip_mixer_buffer_with_id(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
        fg_color: [f32; 3],
        paint_load: f32,
        wetness: f32,
        auto_clean: bool,
    ) -> (&wgpu::Buffer, u64, bool) {
        let existed = self.tip_mixer_buffers.contains_key(preset_key);
        if !existed {
            let protected = self
                .tip_mixer_reraster_snapshot
                .as_ref()
                .map(|(k, _)| k.as_str());
            while self.tip_mixer_buffers.len() >= MAX_DIRTY_BRUSH_PRESETS {
                let Some(oldest) = self
                    .tip_mixer_buffers
                    .iter()
                    .filter(|(k, _)| Some(k.as_str()) != protected)
                    .min_by_key(|(_, (_, _, tick))| *tick)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                self.tip_mixer_buffers.remove(&oldest);
            }
        }
        let tick = self.next_tick();
        let next_id = &mut self.next_tip_buf_id;
        let (id, buf, last_tick) = self
            .tip_mixer_buffers
            .entry(preset_key.to_string())
            .or_insert_with(|| {
                let id = *next_id;
                *next_id = next_id.saturating_add(1);
                let b = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("ink-np-spatial-tip-mixer-buf"),
                    size: (SPATIAL_TIP_CELLS * std::mem::size_of::<GpuSpatialTipCell>()) as u64,
                    usage: wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_DST
                        | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                });
                (id, b, tick)
            });
        *last_tick = tick;

        let needs_reset = auto_clean || !existed;
        if needs_reset {
            let init = vec![
                GpuSpatialTipCell {
                    rgba: [fg_color[0], fg_color[1], fg_color[2], 0.0],
                    state: [0.0, paint_load.clamp(0.0, 1.0), wetness.clamp(0.0, 1.0), 0.0],
                };
                SPATIAL_TIP_CELLS
            ];
            queue.write_buffer(buf, 0, bytemuck::cast_slice(&init));
        }
        (buf, *id, !needs_reset)
    }

    /// Returns (or creates) the GPU 16×16 `SpatialTipMixer` buffer for `preset_key`.
    #[allow(clippy::too_many_arguments)]
    pub fn acquire_tip_mixer_buffer(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
        fg_color: [f32; 3],
        paint_load: f32,
        wetness: f32,
        auto_clean: bool,
    ) -> (&wgpu::Buffer, bool) {
        let (buf, _, preserved) = self.acquire_tip_mixer_buffer_with_id(
            device,
            queue,
            preset_key,
            fg_color,
            paint_load,
            wetness,
            auto_clean,
        );
        (buf, preserved)
    }

    /// Explicitly washes/cleans one preset's dirty brush buffer or all dirty brush buffers (`None`).
    pub fn clean(&mut self, preset_key: Option<&str>) {
        match preset_key {
            Some(key) => {
                self.bristle_buffers.remove(key);
                self.tip_mixer_buffers.remove(key);
            }
            None => {
                self.bristle_buffers.clear();
                self.tip_mixer_buffers.clear();
            }
        }
    }

    /// Returns whether a dirty GPU reservoir exists for `preset_key` (used by unit tests & UI).
    pub fn has_dirty_state(&self, preset_key: &str) -> bool {
        self.bristle_buffers.contains_key(preset_key)
            || self.tip_mixer_buffers.contains_key(preset_key)
    }

    /// Reads back all `TOTAL_BRISTLE_SLOTS` (`0..64` real bristles + `64..69` underbed bands)
    /// for a preset (strictly for headless Rust unit tests!).
    pub fn readback_bristle_slots(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        preset_key: &str,
    ) -> Option<Vec<GpuBristleSlot>> {
        // WASM (TASK-208 follow-up audit): this helper readback uses the blocking
        // `gpu_sync` wait, which fail-fasts (panics) on wasm32. It is strictly a
        // headless-Rust-test helper, but guard it anyway so any future wasm32 caller
        // degrades to `None` instead of trapping.
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (device, queue, preset_key);
            return None;
        }
        let (_, buf, _) = self.bristle_buffers.get(preset_key)?;
        let size = (TOTAL_BRISTLE_SLOTS * std::mem::size_of::<GpuBristleSlot>()) as u64;
        let staging = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-np-bristle-readback"),
            size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-np-bristle-readback-enc"),
        });
        encoder.copy_buffer_to_buffer(buf, 0, &staging, 0, size);
        queue.submit(Some(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        crate::gpu_sync::wait_for_buffer_map(device, &staging, None, &rx, "Bristle readback").ok()?;
        let mapped = slice.get_mapped_range().ok()?;
        let slots: Vec<GpuBristleSlot> = bytemuck::cast_slice(&mapped).to_vec();
        drop(mapped);
        staging.unmap();
        Some(slots)
    }
}
