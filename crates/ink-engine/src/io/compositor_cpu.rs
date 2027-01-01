//! Sparse-tile software compositor for 64×64 layer/mask thumbnails, `.ink` previews,
//! timelapse keyframes (`720p`/`1080p`/`2k`/`4k`), and CPU layer merges.
//!
//! Operates directly on populated sparse tiles without allocating full-resolution canvases
//! when rendering downscaled thumbnails or previews.

use crate::brush::procedural_tips::{cached_builtin_paper_mip_pyramid_r8, canonical_paper_id};
use crate::compositor::lut::{
    build_adjustment_lut_rgba8, evaluate_color_balance_pixel, parse_adjustment_data,
    ParsedAdjustment,
};
use crate::document::{
    BlendMode, CanvasTextureConfig, Document, LayerNode, LayerNodeMeta, LayerType,
};
use crate::memory::ScratchBackend;
use crate::tiles::{
    parse_hex_rgba8, RectI32, TileCoord, TileData, TileFormat, TileStorage, BYTES_32BIT,
    BYTES_8BIT, BYTES_R16F, TILE_PIXELS, TILE_SIZE, TILE_SIZE_I32,
};
use half::f16;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

const MAX_CPU_CANVAS_TEX_CACHE: usize = 8;

/// Bounded LRU cache of CPU 1-channel heightfields (`[0..255]`) for built-in canvas/paper textures.
static CPU_CANVAS_TEX_CACHE: LazyLock<
    Mutex<(u64, HashMap<String, (Arc<(u32, u32, Vec<u8>)>, u64)>)>,
> = LazyLock::new(|| Mutex::new((1, HashMap::new())));

fn get_cpu_canvas_heightfield(texture_id: &str) -> Option<Arc<(u32, u32, Vec<u8>)>> {
    let raw = texture_id.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("none") {
        return None;
    }
    let key = canonical_paper_id(raw)?;
    if let Ok(mut guard) = CPU_CANVAS_TEX_CACHE.lock() {
        let (clock, map) = &mut *guard;
        if let Some((hit, tick)) = map.get_mut(key) {
            *clock = clock.wrapping_add(1);
            *tick = *clock;
            return Some(Arc::clone(hit));
        }
    }
    let mips = cached_builtin_paper_mip_pyramid_r8(key)?;
    let (w, h, ref r8) = mips[0];
    let arc = Arc::new((w, h, r8.clone()));
    if let Ok(mut guard) = CPU_CANVAS_TEX_CACHE.lock() {
        let (clock, map) = &mut *guard;
        while map.len() >= MAX_CPU_CANVAS_TEX_CACHE {
            let Some(oldest) = map
                .iter()
                .min_by_key(|(_, (_, t))| *t)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            map.remove(&oldest);
        }
        *clock = clock.wrapping_add(1);
        let tick = *clock;
        map.insert(key.to_string(), (Arc::clone(&arc), tick));
    }
    Some(arc)
}

#[inline]
fn sample_height_bilinear(w: u32, h: u32, data: &[u8], u: f32, v: f32) -> f32 {
    let wf = w as f32;
    let hf = h as f32;
    let fx = u.rem_euclid(1.0) * wf;
    let fy = v.rem_euclid(1.0) * hf;
    let x0 = (fx.floor() as usize) % (w as usize);
    let y0 = (fy.floor() as usize) % (h as usize);
    let x1 = (x0 + 1) % (w as usize);
    let y1 = (y0 + 1) % (h as usize);
    let tx = fx - fx.floor();
    let ty = fy - fy.floor();
    let row0 = y0 * (w as usize);
    let row1 = y1 * (w as usize);
    let h00 = data[row0 + x0] as f32 / 255.0;
    let h10 = data[row0 + x1] as f32 / 255.0;
    let h01 = data[row1 + x0] as f32 / 255.0;
    let h11 = data[row1 + x1] as f32 / 255.0;
    let top = h00 + (h10 - h00) * tx;
    let bot = h01 + (h11 - h01) * tx;
    top + (bot - top) * ty
}

/// Applies the document's non-destructive canvas/paper surface texture overlay in-place over
/// a straight-alpha RGBA8 buffer, matching `VIEWPORT_PRESENT_WGSL::apply_canvas_texture_overlay`.
pub fn apply_canvas_texture_overlay_rgba8(
    rgba: &mut [u8],
    out_w: u32,
    out_h: u32,
    doc_w: u32,
    doc_h: u32,
    cfg: Option<&CanvasTextureConfig>,
) {
    let Some(cfg) = cfg else {
        return;
    };
    let strength = cfg.strength.clamp(0.0, 1.0);
    if strength <= 0.0005 || out_w == 0 || out_h == 0 || doc_w == 0 || doc_h == 0 {
        return;
    }
    let Some(field) = get_cpu_canvas_heightfield(&cfg.texture_id) else {
        return;
    };
    let (tw, th, ref heights) = *field;
    if tw == 0 || th == 0 {
        return;
    }

    let scale = cfg.scale.clamp(0.25, 4.0);
    let tile_span = 512.0 * scale;
    let step_x = doc_w as f32 / out_w as f32;
    let step_y = doc_h as f32 / out_h as f32;
    let scale_px = (out_w as f32 / doc_w as f32)
        .min(out_h as f32 / doc_h as f32)
        .max(0.01);
    let texels_per_px = (tw as f32 / tile_span) / scale_px;
    let lod = texels_per_px.max(1.0).log2().clamp(0.0, 8.0);
    let eps = lod.exp2() / (tw as f32);
    let lod_damp = 1.0 / (1.0 + lod * 0.30);

    let row_bytes = (out_w as usize) * 4;
    let process_row = |(py, row): (usize, &mut [u8])| {
        let doc_y = (py as f32 + 0.5) * step_y;
        let v = doc_y / tile_span;
        for (px, pixel) in row.chunks_exact_mut(4).enumerate() {
            if pixel[3] == 0 {
                continue;
            }
            let doc_x = (px as f32 + 0.5) * step_x;
            let u = doc_x / tile_span;

            let h_val = sample_height_bilinear(tw, th, heights, u, v);
            let h_r = sample_height_bilinear(tw, th, heights, u + eps, v);
            let h_d = sample_height_bilinear(tw, th, heights, u, v + eps);
            let slope = -((h_r - h_val) + (h_d - h_val)) * std::f32::consts::FRAC_1_SQRT_2;
            let bump = (slope * 2.8 * lod_damp).clamp(-1.0, 1.0);

            let ov_tex = (0.5 + (h_val - 0.5) * 0.34 + bump * 0.24).clamp(0.0, 1.0);
            let valley = (1.0 - h_val).clamp(0.0, 1.0);
            let ao_shade =
                (1.0 - strength * (0.20 * valley + 0.14 * (-bump).max(0.0))).clamp(0.45, 1.0);
            let lit = bump.max(0.0) * (0.35 + 0.65 * h_val);
            let sheen_k = strength * 0.08 * lit;
            let ov_mix = strength * 0.55;

            for c in 0..3 {
                let rgb = pixel[c] as f32 / 255.0;
                let ov = if rgb < 0.5 {
                    2.0 * rgb * ov_tex
                } else {
                    1.0 - 2.0 * (1.0 - rgb) * (1.0 - ov_tex)
                };
                let mut out_c = rgb + (ov - rgb) * ov_mix;
                out_c *= ao_shade;
                out_c += (1.0 - out_c) * sheen_k;
                pixel[c] = (out_c.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            }
        }
    };
    if (out_w as usize).saturating_mul(out_h as usize) >= 65_536 {
        use rayon::prelude::*;
        rgba.par_chunks_mut(row_bytes)
            .enumerate()
            .for_each(process_row);
    } else {
        rgba.chunks_mut(row_bytes).enumerate().for_each(process_row);
    }
}

#[inline]
pub(crate) fn blend_channel(mode: BlendMode, cb: f32, cs: f32) -> f32 {
    match mode {
        BlendMode::Normal | BlendMode::PassThrough => cs,
        BlendMode::Multiply => cb * cs,
        BlendMode::Screen => cb + cs - cb * cs,
        BlendMode::Overlay => {
            if cb <= 0.5 {
                2.0 * cb * cs
            } else {
                1.0 - 2.0 * (1.0 - cb) * (1.0 - cs)
            }
        }
        BlendMode::Darken | BlendMode::DarkerColor => cb.min(cs),
        BlendMode::Lighten | BlendMode::LighterColor => cb.max(cs),
        BlendMode::ColorDodge | BlendMode::ColorDodgeGlow => {
            if cs >= 0.999 {
                1.0
            } else {
                (cb / (1.0 - cs)).min(1.0)
            }
        }
        BlendMode::ColorBurn => {
            if cs <= 0.001 {
                0.0
            } else {
                (1.0 - ((1.0 - cb) / cs).min(1.0)).max(0.0)
            }
        }
        BlendMode::LinearBurn => (cb + cs - 1.0).max(0.0),
        BlendMode::AddGlow => (cb + cs).min(1.0),
        BlendMode::HardLight => {
            if cs <= 0.5 {
                2.0 * cb * cs
            } else {
                1.0 - 2.0 * (1.0 - cb) * (1.0 - cs)
            }
        }
        BlendMode::SoftLight => {
            if cs <= 0.5 {
                cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb)
            } else {
                let d = if cb <= 0.25 {
                    ((16.0 * cb - 12.0) * cb + 4.0) * cb
                } else {
                    cb.sqrt()
                };
                cb + (2.0 * cs - 1.0) * (d - cb)
            }
        }
        BlendMode::Difference => (cb - cs).abs(),
        BlendMode::Exclusion => cb + cs - 2.0 * cb * cs,
        BlendMode::Subtract => (cb - cs).max(0.0),
        BlendMode::Divide => {
            if cs <= 0.001 {
                1.0
            } else {
                (cb / cs).min(1.0)
            }
        }
        BlendMode::VividLight => {
            if cs <= 0.5 {
                let s2 = (2.0 * cs).max(0.001);
                (1.0 - (1.0 - cb) / s2).clamp(0.0, 1.0)
            } else {
                let s2 = (2.0 * (1.0 - cs)).max(0.001);
                (cb / s2).clamp(0.0, 1.0)
            }
        }
        BlendMode::LinearLight => (cb + 2.0 * cs - 1.0).clamp(0.0, 1.0),
        BlendMode::PinLight => {
            if cs <= 0.5 {
                cb.min(2.0 * cs)
            } else {
                cb.max(2.0 * cs - 1.0)
            }
        }
        BlendMode::HardMix => {
            if cb + cs >= 1.0 {
                1.0
            } else {
                0.0
            }
        }
        BlendMode::Hue | BlendMode::Saturation | BlendMode::Color | BlendMode::Luminosity => cs,
    }
}

/// Composites straight-alpha `src` over straight-alpha `dst` using `opacity` and `blend_mode`.
pub fn blend_rgba8_over(dst: &mut [u8], src: &[u8], opacity: f32, mode: BlendMode) {
    let op = opacity.clamp(0.0, 1.0);
    if op <= 0.001 {
        return;
    }
    for (d, s) in dst.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
        let sa = (s[3] as f32 / 255.0) * op;
        if sa <= 0.001 {
            continue;
        }
        let da = d[3] as f32 / 255.0;
        let sr = s[0] as f32 / 255.0;
        let sg = s[1] as f32 / 255.0;
        let sb = s[2] as f32 / 255.0;

        if da <= 0.001 {
            d[0] = s[0];
            d[1] = s[1];
            d[2] = s[2];
            d[3] = (sa * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
            continue;
        }

        let dr = d[0] as f32 / 255.0;
        let dg = d[1] as f32 / 255.0;
        let db = d[2] as f32 / 255.0;

        let br = blend_channel(mode, dr, sr);
        let bg = blend_channel(mode, dg, sg);
        let bb = blend_channel(mode, db, sb);

        let out_a = sa + da * (1.0 - sa);
        if out_a <= 1e-5 {
            d.fill(0);
            continue;
        }

        // Standard W3C Compositing & Blending Level 1 formula
        let cr = (1.0 - sa) * da * dr + (1.0 - da) * sa * sr + da * sa * br;
        let cg = (1.0 - sa) * da * dg + (1.0 - da) * sa * sg + da * sa * bg;
        let cb = (1.0 - sa) * da * db + (1.0 - da) * sa * sb + da * sa * bb;

        d[0] = ((cr / out_a) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        d[1] = ((cg / out_a) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        d[2] = ((cb / out_a) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        d[3] = (out_a * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
    }
}

/// Composites straight-alpha `src` over straight-alpha `dst` using true `source-atop`
/// (Porter-Duff `atop` / clipping-mask semantics, matching GPU `compositor/renderer.rs`):
/// preserves `dst` alpha unchanged and blends straight RGB strictly inside `dst` alpha
/// without bloating semi-transparent base alpha or washing out clipped color.
pub fn blend_rgba8_atop(dst: &mut [u8], src: &[u8], opacity: f32, mode: BlendMode) {
    let op = opacity.clamp(0.0, 1.0);
    if op <= 0.001 {
        return;
    }
    for (d, s) in dst
        .as_chunks_mut::<4>()
        .0
        .iter_mut()
        .zip(src.as_chunks::<4>().0.iter())
    {
        if d[3] == 0 {
            continue;
        }
        let sa = (s[3] as f32 / 255.0) * op;
        if sa <= 0.001 {
            continue;
        }
        let dr = d[0] as f32 / 255.0;
        let dg = d[1] as f32 / 255.0;
        let db = d[2] as f32 / 255.0;
        let sr = s[0] as f32 / 255.0;
        let sg = s[1] as f32 / 255.0;
        let sb = s[2] as f32 / 255.0;

        let br = blend_channel(mode, dr, sr);
        let bg = blend_channel(mode, dg, sg);
        let bb = blend_channel(mode, db, sb);

        let inv = 1.0 - sa;
        d[0] = ((inv * dr + sa * br) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        d[1] = ((inv * dg + sa * bg) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        d[2] = ((inv * db + sa * bb) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
    }
}

/// Computes aspect-ratio-preserving thumbnail dimensions fitting within `(max_w, max_h)`.
pub fn fit_thumbnail_dims(doc_w: u32, doc_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    let dw = doc_w.max(1) as f64;
    let dh = doc_h.max(1) as f64;
    let scale = (max_w.max(1) as f64 / dw).min(max_h.max(1) as f64 / dh).min(1.0);
    let tw = (dw * scale).round().max(1.0) as u32;
    let th = (dh * scale).round().max(1.0) as u32;
    (tw, th)
}

/// Extracts optional two-tone layer tint `(primary_rgba8, sub_rgba8)` from a `LayerNode`.
pub fn extract_layer_tint(layer: &LayerNode) -> Option<([u8; 4], [u8; 4])> {
    if layer.meta.layer_color_enabled.unwrap_or(false) {
        let primary = layer
            .meta
            .layer_color
            .as_deref()
            .and_then(parse_hex_rgba8)
            .unwrap_or([28, 115, 194, 255]);
        let sub = layer
            .meta
            .layer_sub_color
            .as_deref()
            .and_then(parse_hex_rgba8)
            .unwrap_or([255, 255, 255, 255]);
        Some((primary, sub))
    } else {
        None
    }
}

#[inline]
fn layer_has_vector_strokes(layer: &LayerNode) -> bool {
    layer.meta.layer_type == LayerType::Vector
        && crate::vector::has_drawable_vector_geometry(layer.meta.vector_strokes.as_ref(), None)
}

/// Renders a downscaled RGBA8 thumbnail directly from a layer's populated sparse tiles
/// (or via `vello_cpu` for `LayerType::Vector` layers with strokes).
pub fn render_layer_thumbnail_rgba(
    layer: &LayerNode,
    doc_w: u32,
    doc_h: u32,
    max_w: u32,
    max_h: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(u32, u32, Vec<u8>), String> {
    if layer_has_vector_strokes(layer) {
        let (tw, th) = fit_thumbnail_dims(doc_w, doc_h, max_w, max_h);
        if let Some(vstate) = layer.meta.vector_strokes.as_ref() {
            let sx = tw as f64 / doc_w.max(1) as f64;
            let sy = th as f64 / doc_h.max(1) as f64;
            let mut rgba = crate::vector::render_vector_layer_cpu_straight(
                vstate,
                None,
                kurbo::Affine::scale_non_uniform(sx, sy),
                tw,
                th,
            );
            if let Some(tint) = extract_layer_tint(layer) {
                for px in rgba.chunks_exact_mut(4) {
                    if px[3] > 0 {
                        let c = apply_layer_color_tint([px[0], px[1], px[2], px[3]], Some(tint));
                        px.copy_from_slice(&c);
                    }
                }
            }
            return Ok((tw, th, rgba));
        }
    }
    render_layer_thumbnail_rgba_from_tiles(
        &layer.grid.tiles,
        extract_layer_tint(layer),
        doc_w,
        doc_h,
        max_w,
        max_h,
        scratch,
    )
}

/// Renders a downscaled RGBA8 thumbnail directly from a zero-copy `Arc<TileData>` snapshot
/// (safe to run completely off the DX12 render thread without holding any document locks!).
pub fn render_layer_thumbnail_rgba_from_tiles(
    tiles: &HashMap<TileCoord, Arc<TileData>>,
    tint: Option<([u8; 4], [u8; 4])>,
    doc_w: u32,
    doc_h: u32,
    max_w: u32,
    max_h: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(u32, u32, Vec<u8>), String> {
    let (tw, th) = fit_thumbnail_dims(doc_w, doc_h, max_w, max_h);
    let mut out = vec![0u8; (tw as usize) * (th as usize) * 4];
    if tiles.is_empty() || doc_w == 0 || doc_h == 0 {
        return Ok((tw, th, out));
    }

    let scale_x = tw as f64 / doc_w as f64;
    let scale_y = th as f64 / doc_h as f64;

    // Accumulate premultiplied RGBA + coverage weight per thumbnail pixel directly from populated tiles
    let pixel_count = (tw as usize) * (th as usize);
    let mut acc_r = vec![0.0f32; pixel_count];
    let mut acc_g = vec![0.0f32; pixel_count];
    let mut acc_b = vec![0.0f32; pixel_count];
    let mut acc_a = vec![0.0f32; pixel_count];
    let mut acc_w = vec![0.0f32; pixel_count];
    // One reused decode buffer for tiles that are not plain RGBA8 in RAM.
    let mut decode_tmp: Vec<u8> = Vec::new();

    for (&coord, tile) in tiles {
        let tile_x0 = coord.tx * TILE_SIZE_I32;
        let tile_y0 = coord.ty * TILE_SIZE_I32;
        let tile_x1 = tile_x0 + TILE_SIZE_I32;
        let tile_y1 = tile_y0 + TILE_SIZE_I32;
        if tile_x1 <= 0 || tile_y1 <= 0 || tile_x0 >= doc_w as i32 || tile_y0 >= doc_h as i32 {
            continue;
        }

        let start_lx = (-tile_x0).max(0) as usize;
        let start_ly = (-tile_y0).max(0) as usize;
        let end_lx = (doc_w as i32 - tile_x0).min(TILE_SIZE_I32) as usize;
        let end_ly = (doc_h as i32 - tile_y0).min(TILE_SIZE_I32) as usize;
        if start_lx >= end_lx || start_ly >= end_ly {
            continue;
        }

        // Stride sampling for huge canvases (keeps 600 DPI 70MP thumbnail under 1ms!)
        let stride_x = ((doc_w as usize) / (tw as usize * 2)).max(1);
        let stride_y = ((doc_h as usize) / (th as usize * 2)).max(1);

        if let TileStorage::SolidColor { rgba8, .. } = tile.storage {
            if rgba8[3] == 0 {
                continue;
            }
            let c = apply_layer_color_tint(rgba8, tint);
            let a = c[3] as f32 / 255.0;
            let pr = (c[0] as f32 / 255.0) * a;
            let pg = (c[1] as f32 / 255.0) * a;
            let pb = (c[2] as f32 / 255.0) * a;

            let ty_start = (((tile_y0 + start_ly as i32) as f64) * scale_y).floor().max(0.0) as usize;
            let ty_end = (((tile_y0 + end_ly as i32) as f64) * scale_y)
                .ceil()
                .min(th as f64) as usize;
            let tx_start = (((tile_x0 + start_lx as i32) as f64) * scale_x).floor().max(0.0) as usize;
            let tx_end = (((tile_x0 + end_lx as i32) as f64) * scale_x)
                .ceil()
                .min(tw as f64) as usize;
            for py in ty_start..ty_end {
                for px in tx_start..tx_end {
                    let idx = py * (tw as usize) + px;
                    acc_r[idx] += pr;
                    acc_g[idx] += pg;
                    acc_b[idx] += pb;
                    acc_a[idx] += a;
                    acc_w[idx] += 1.0;
                }
            }
            continue;
        }

        // Raw RGBA8 tiles are read in place: the old full `to_rgba8` copy cost 2×256 KB of
        // allocation + memcpy per tile (≈3 GB of churn for one 20K-layer thumbnail) to read a
        // handful of stride samples. A tile that fails to page in is skipped, not fatal.
        let Ok(tile_rgba) = tile.rgba8_for_upload(scratch, &mut decode_tmp) else {
            continue;
        };
        let mut ly = start_ly;
        while ly < end_ly {
            let doc_y = (tile_y0 + ly as i32) as f64;
            let py = (doc_y * scale_y).floor().clamp(0.0, (th - 1) as f64) as usize;
            let mut lx = start_lx;
            while lx < end_lx {
                let doc_x = (tile_x0 + lx as i32) as f64;
                let px = (doc_x * scale_x).floor().clamp(0.0, (tw - 1) as f64) as usize;
                let off = (ly * TILE_SIZE + lx) * 4;
                let raw_px = [
                    tile_rgba[off],
                    tile_rgba[off + 1],
                    tile_rgba[off + 2],
                    tile_rgba[off + 3],
                ];
                let idx = py * (tw as usize) + px;
                acc_w[idx] += 1.0;
                if raw_px[3] > 0 {
                    let c = apply_layer_color_tint(raw_px, tint);
                    let a = c[3] as f32 / 255.0;
                    acc_r[idx] += (c[0] as f32 / 255.0) * a;
                    acc_g[idx] += (c[1] as f32 / 255.0) * a;
                    acc_b[idx] += (c[2] as f32 / 255.0) * a;
                    acc_a[idx] += a;
                }
                lx += stride_x;
            }
            ly += stride_y;
        }
    }

    for i in 0..pixel_count {
        let w = acc_w[i];
        if w <= 0.0 || acc_a[i] <= 1e-4 {
            continue;
        }
        let avg_a = (acc_a[i] / w).clamp(0.0, 1.0);
        let off = i * 4;
        out[off] = ((acc_r[i] / acc_a[i]) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        out[off + 1] = ((acc_g[i] / acc_a[i]) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        out[off + 2] = ((acc_b[i] / acc_a[i]) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
        out[off + 3] = (avg_a * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
    }

    Ok((tw, th, out))
}

/// Renders a downscaled RGBA8 thumbnail of a layer's non-destructive 8-bit mask.
pub fn render_mask_thumbnail_rgba(
    layer: &LayerNode,
    doc_w: u32,
    doc_h: u32,
    max_w: u32,
    max_h: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(u32, u32, Vec<u8>), String> {
    render_mask_thumbnail_rgba_from_tiles(
        &layer.grid.mask_tiles,
        layer.grid.mask_default_value,
        doc_w,
        doc_h,
        max_w,
        max_h,
        scratch,
    )
}

/// Renders a downscaled RGBA8 mask thumbnail directly from a zero-copy `Arc<TileData>` snapshot.
pub fn render_mask_thumbnail_rgba_from_tiles(
    mask_tiles: &HashMap<TileCoord, Arc<TileData>>,
    mask_default_value: u8,
    doc_w: u32,
    doc_h: u32,
    max_w: u32,
    max_h: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(u32, u32, Vec<u8>), String> {
    let (tw, th) = fit_thumbnail_dims(doc_w, doc_h, max_w, max_h);
    let mut out = vec![0u8; (tw as usize) * (th as usize) * 4];
    if doc_w == 0 || doc_h == 0 {
        return Ok((tw, th, out));
    }

    // Group the sample points by populated tile, then decode each sampled tile once and drop it
    // right away. Materializing every mask tile up front held the whole decoded mask in RAM
    // (~400 MB for a full 20K mask) and decoded tiles no sample ever touched.
    let mut samples: HashMap<TileCoord, Vec<(usize, usize)>> = HashMap::new();
    for py in 0..th {
        let doc_y = ((py as f64 + 0.5) * (doc_h as f64 / th as f64))
            .floor()
            .clamp(0.0, (doc_h.saturating_sub(1)) as f64) as i32;
        let ty = doc_y.div_euclid(TILE_SIZE_I32);
        let ly = doc_y.rem_euclid(TILE_SIZE_I32) as usize;
        for px in 0..tw {
            let doc_x = ((px as f64 + 0.5) * (doc_w as f64 / tw as f64))
                .floor()
                .clamp(0.0, (doc_w.saturating_sub(1)) as f64) as i32;
            let tx = doc_x.div_euclid(TILE_SIZE_I32);
            let lx = doc_x.rem_euclid(TILE_SIZE_I32) as usize;
            let out_idx = (py * tw + px) as usize;
            let coord = TileCoord::new(tx, ty);
            if mask_tiles.contains_key(&coord) {
                samples
                    .entry(coord)
                    .or_default()
                    .push((out_idx, ly * TILE_SIZE + lx));
            }
            let off = out_idx * 4;
            out[off..off + 4].copy_from_slice(&[
                mask_default_value,
                mask_default_value,
                mask_default_value,
                255,
            ]);
        }
    }
    for (coord, points) in samples {
        let Some(Ok(raw)) = mask_tiles.get(&coord).map(|t| t.materialize_raw(scratch)) else {
            continue;
        };
        for (out_idx, local) in points {
            if let Some(&v) = raw.get(local) {
                let off = out_idx * 4;
                out[off] = v;
                out[off + 1] = v;
                out[off + 2] = v;
            }
        }
    }
    Ok((tw, th, out))
}

/// Composites all visible layers of `doc` into a downscaled RGBA8 buffer fitting within `max_dim`
/// (with even dimensions when `max_dim >= 2` for video/timelapse encoder friendliness).
pub fn composite_document_downscaled_rgba(
    doc: &Document,
    max_dim: u32,
    fill_white_bg: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(u32, u32, Vec<u8>), String> {
    let (out_w, out_h) = fit_thumbnail_dims(
        doc.dimensions.width,
        doc.dimensions.height,
        max_dim,
        max_dim,
    );
    let mut canvas = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
    if fill_white_bg {
        for px in canvas.chunks_exact_mut(4) {
            px.copy_from_slice(&[255, 255, 255, 255]);
        }
    }

    // Iterate bottom-to-top (reverse of InkStudio's top-to-bottom stack)
    let mut last_base_alpha: Option<Vec<u8>> = None;
    for layer in doc.layers.iter().rev() {
        if layer.meta.layer_type.is_folder_like() || layer.meta.layer_type == LayerType::Adjustment
        {
            continue;
        }
        if !doc.is_layer_effectively_visible(&layer.meta.id) {
            if !layer.meta.clipped.unwrap_or(false) {
                last_base_alpha = None;
            }
            continue;
        }
        let eff_opacity = doc.effective_opacity(&layer.meta.id);
        let quad = doc.layer_quad(&layer.meta.id).filter(|q| !q.is_empty());
        let has_vector = layer_has_vector_strokes(layer);
        if eff_opacity <= 0.001 || (layer.grid.tiles.is_empty() && quad.is_none() && !has_vector) {
            if !layer.meta.clipped.unwrap_or(false) {
                last_base_alpha = Some(vec![0u8; (out_w as usize) * (out_h as usize)]);
            }
            continue;
        }

        let mut layer_rgba = if let Some(quads) = quad {
            let mut buf = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
            let sx = doc.dimensions.width as f32 / out_w.max(1) as f32;
            let sy = doc.dimensions.height as f32 / out_h.max(1) as f32;
            for py in 0..out_h {
                let dy = (py as f32 + 0.5) * sy;
                for px in 0..out_w {
                    let dx = (px as f32 + 0.5) * sx;
                    if let Some(rgba) = quads.sample_doc_rgba8(dx, dy) {
                        let i = ((py * out_w + px) * 4) as usize;
                        buf[i..i + 4].copy_from_slice(&rgba);
                    }
                }
            }
            buf
        } else {
            let (_, _, rgba) = render_layer_thumbnail_rgba(
                layer,
                doc.dimensions.width,
                doc.dimensions.height,
                out_w,
                out_h,
                scratch,
            )?;
            rgba
        };

        // Apply non-destructive 8-bit layer mask
        if layer.grid.has_mask && layer.meta.mask_enabled.unwrap_or(true) {
            let (_, _, mask_rgba) = render_mask_thumbnail_rgba(
                layer,
                doc.dimensions.width,
                doc.dimensions.height,
                out_w,
                out_h,
                scratch,
            )?;
            for (px, mpx) in layer_rgba
                .chunks_exact_mut(4)
                .zip(mask_rgba.chunks_exact(4))
            {
                px[3] = ((u32::from(px[3]) * u32::from(mpx[0]) + 127) / 255) as u8;
            }
        }

        // Clip to base layer alpha if `clipped == true`
        if layer.meta.clipped.unwrap_or(false) {
            if let Some(ref base_a) = last_base_alpha {
                for (px, &ba) in layer_rgba.chunks_exact_mut(4).zip(base_a.iter()) {
                    px[3] = ((u32::from(px[3]) * u32::from(ba) + 127) / 255) as u8;
                }
            } else {
                continue;
            }
        } else {
            last_base_alpha = Some(
                layer_rgba
                    .chunks_exact(4)
                    .map(|px| px[3])
                    .collect(),
            );
        }

        blend_rgba8_over(&mut canvas, &layer_rgba, eff_opacity, layer.meta.blend_mode);
    }

    if doc.canvas_texture.is_some() {
        apply_canvas_texture_overlay_rgba8(
            &mut canvas,
            out_w,
            out_h,
            doc.dimensions.width,
            doc.dimensions.height,
            doc.canvas_texture.as_ref(),
        );
    }

    Ok((out_w, out_h, canvas))
}

/// Composites a full-resolution RGBA8 document buffer (used for exact rendering sync & tests).
pub fn composite_document_full_rgba(
    doc: &Document,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let w = doc.dimensions.width;
    let h = doc.dimensions.height;
    let rect = RectI32::new(0, 0, w, h);
    let mut out = vec![0u8; (w as usize) * (h as usize) * 4];
    let mut last_base_alpha: Option<Vec<u8>> = None;

    for layer in doc.layers.iter().rev() {
        if layer.meta.layer_type.is_folder_like() || layer.meta.layer_type == LayerType::Adjustment
        {
            continue;
        }
        if !doc.is_layer_effectively_visible(&layer.meta.id) {
            if !layer.meta.clipped.unwrap_or(false) {
                last_base_alpha = None;
            }
            continue;
        }
        let eff_opacity = doc.effective_opacity(&layer.meta.id);
        let quad = doc.layer_quad(&layer.meta.id).filter(|q| !q.is_empty());
        let has_vector = layer_has_vector_strokes(layer);
        if eff_opacity <= 0.001 || (layer.grid.tiles.is_empty() && quad.is_none() && !has_vector) {
            if !layer.meta.clipped.unwrap_or(false) {
                last_base_alpha = Some(vec![0u8; (w as usize) * (h as usize)]);
            }
            continue;
        }

        let mut layer_rgba = if let Some(quads) = quad {
            let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
            for py in 0..h {
                let dy = py as f32 + 0.5;
                for px in 0..w {
                    let dx = px as f32 + 0.5;
                    if let Some(rgba) = quads.sample_doc_rgba8(dx, dy) {
                        let i = ((py * w + px) * 4) as usize;
                        buf[i..i + 4].copy_from_slice(&rgba);
                    }
                }
            }
            buf
        } else if has_vector {
            let vstate = layer.meta.vector_strokes.as_ref().expect("checked");
            crate::vector::render_vector_layer_cpu_straight(
                vstate,
                None,
                kurbo::Affine::IDENTITY,
                w,
                h,
            )
        } else {
            layer.grid.read_rgba8_rect(rect, false, scratch)?
        };

        // D3.2: Render media node poster as static fallback.
        if let Some(ref media_node) = layer.meta.media_node {
            if let Some(ref poster_hash) = media_node.poster_asset_hash {
                if let Some(crate::io::content_store::StoredContent::Asset { bytes, encoding, .. }) = doc.content_store.get(poster_hash) {
                    // Decode poster and blend into layer_rgba at bounds.
                    let poster_pixels = if encoding == "png" {
                        crate::io::png_codec::decode_png_rgba8(bytes).ok()
                    } else if encoding == "rgba8" {
                        Some((media_node.bounds.width as u32, media_node.bounds.height as u32, bytes.clone()))
                    } else {
                        None
                    };
                    if let Some((pw, ph, poster_pixels)) = poster_pixels {
                        let bx = media_node.bounds.x as i32;
                        let by = media_node.bounds.y as i32;
                        for py in 0..ph {
                            for px in 0..pw {
                                let dx = bx + px as i32;
                                let dy = by + py as i32;
                                if dx < 0 || dy < 0 || dx >= w as i32 || dy >= h as i32 { continue; }
                                let src_idx = ((py * pw + px) * 4) as usize;
                                let dst_idx = ((dy as u32 * w + dx as u32) * 4) as usize;
                                if dst_idx + 4 <= layer_rgba.len() && src_idx + 4 <= poster_pixels.len() {
                                    // Premultiplied alpha blend.
                                    let sa = poster_pixels[src_idx + 3] as f32 / 255.0;
                                    layer_rgba[dst_idx] = ((poster_pixels[src_idx] as f32 * sa + layer_rgba[dst_idx] as f32 * (1.0 - sa)) as u8).min(255);
                                    layer_rgba[dst_idx + 1] = ((poster_pixels[src_idx + 1] as f32 * sa + layer_rgba[dst_idx + 1] as f32 * (1.0 - sa)) as u8).min(255);
                                    layer_rgba[dst_idx + 2] = ((poster_pixels[src_idx + 2] as f32 * sa + layer_rgba[dst_idx + 2] as f32 * (1.0 - sa)) as u8).min(255);
                                    layer_rgba[dst_idx + 3] = (poster_pixels[src_idx + 3] as u16 + layer_rgba[dst_idx + 3] as u16).min(255) as u8;
                                }
                            }
                        }
                    }
                }
            }
        }

        if layer.meta.layer_color_enabled.unwrap_or(false) {
            let primary = layer
                .meta
                .layer_color
                .as_deref()
                .and_then(parse_hex_rgba8)
                .unwrap_or([28, 115, 194, 255]);
            let sub = layer
                .meta
                .layer_sub_color
                .as_deref()
                .and_then(parse_hex_rgba8)
                .unwrap_or([255, 255, 255, 255]);
            for px in layer_rgba.chunks_exact_mut(4) {
                if px[3] > 0 {
                    let c = apply_layer_color_tint([px[0], px[1], px[2], px[3]], Some((primary, sub)));
                    px.copy_from_slice(&c);
                }
            }
        }
        if layer.grid.has_mask && layer.meta.mask_enabled.unwrap_or(true) {
            let mask = layer.grid.read_mask8_rect(rect, scratch)?;
            for (px, &m) in layer_rgba.chunks_exact_mut(4).zip(mask.iter()) {
                px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
            }
        }
        if layer.meta.clipped.unwrap_or(false) {
            if let Some(ref base_a) = last_base_alpha {
                for (px, &ba) in layer_rgba.chunks_exact_mut(4).zip(base_a.iter()) {
                    px[3] = ((u32::from(px[3]) * u32::from(ba) + 127) / 255) as u8;
                }
            } else {
                continue;
            }
        } else {
            last_base_alpha = Some(layer_rgba.chunks_exact(4).map(|px| px[3]).collect());
        }

        blend_rgba8_over(&mut out, &layer_rgba, eff_opacity, layer.meta.blend_mode);
    }

    Ok(out)
}

#[inline]
pub fn apply_layer_color_tint(px: [u8; 4], tint: Option<([u8; 4], [u8; 4])>) -> [u8; 4] {
    let Some((primary, sub)) = tint else {
        return px;
    };
    let lum = (u32::from(px[0]) * 299 + u32::from(px[1]) * 587 + u32::from(px[2]) * 114) as f32
        / 255_000.0;
    let r = (primary[0] as f32 * (1.0 - lum) + sub[0] as f32 * lum + 0.5).clamp(0.0, 255.0) as u8;
    let g = (primary[1] as f32 * (1.0 - lum) + sub[1] as f32 * lum + 0.5).clamp(0.0, 255.0) as u8;
    let b = (primary[2] as f32 * (1.0 - lum) + sub[2] as f32 * lum + 0.5).clamp(0.0, 255.0) as u8;
    [r, g, b, px[3]]
}

/// Applies CSP Layer Color tint in-place across a straight-alpha RGBA8 tile buffer.
pub fn apply_layer_color_tint_tile(rgba: &mut [u8], tint: ([u8; 4], [u8; 4])) {
    for px in rgba.as_chunks_mut::<4>().0 {
        if px[3] > 0 {
            *px = apply_layer_color_tint(*px, Some(tint));
        }
    }
}

/// Materializes ONE sparse `256×256` raster tile from `layer` as straight-alpha RGBA8 (`262,144` bytes).
/// Returns `Ok(None)` when `coord` is absent (transparent) without allocating.
pub fn read_layer_tile_rgba8(
    layer: &LayerNode,
    coord: TileCoord,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Option<Vec<u8>>, String> {
    let Some(tile_arc) = layer.grid.tiles.get(&coord) else {
        return Ok(None);
    };
    let thresh = layer.meta.mono_threshold.unwrap_or(128);
    let raw = tile_arc.to_format_raw(TileFormat::Color32Bit, thresh, false, scratch)?;
    debug_assert_eq!(raw.len(), BYTES_32BIT);
    Ok(Some(raw))
}

/// Materializes ONE sparse `256×256` 8-bit mask tile from `layer` (`65,536` bytes).
/// Returns `Ok(None)` when the layer has no active mask or the tile is uniform `255` (full reveal).
pub fn read_layer_mask_tile_8bit(
    layer: &LayerNode,
    coord: TileCoord,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Option<Vec<u8>>, String> {
    if !layer.grid.has_mask || !layer.meta.mask_enabled.unwrap_or(true) {
        return Ok(None);
    }
    if let Some(mask_arc) = layer.grid.mask_tiles.get(&coord) {
        let raw = mask_arc.to_format_raw(TileFormat::Grayscale8Bit, 128, false, scratch)?;
        debug_assert_eq!(raw.len(), BYTES_8BIT);
        Ok(Some(raw))
    } else if layer.grid.mask_default_value == 255 {
        Ok(None)
    } else {
        Ok(Some(vec![layer.grid.mask_default_value; BYTES_8BIT]))
    }
}

/// Materializes ONE sparse `256×256` `R16Float` impasto heightfield tile (`131,072` bytes).
pub fn read_layer_impasto_tile_r16f(
    layer: &LayerNode,
    coord: TileCoord,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Option<Vec<u8>>, String> {
    let Some(imp_arc) = layer.grid.impasto_tiles.get(&coord) else {
        return Ok(None);
    };
    let raw = imp_arc.to_format_raw(TileFormat::Height16Float, 128, false, scratch)?;
    debug_assert_eq!(raw.len(), BYTES_R16F);
    Ok(Some(raw))
}

/// Blends a source `R16Float` impasto heightfield tile onto a destination `R16Float` tile
/// weighted by the source pixel coverage (`src_rgba` alpha * `opacity`, already mask/clip adjusted).
pub fn blend_impasto_height_tile(
    dst_r16f: &mut [u8],
    src_r16f: &[u8],
    src_rgba: Option<&[u8]>,
    opacity: f32,
) {
    let op = opacity.clamp(0.0, 1.0);
    if op <= 0.001 {
        return;
    }
    debug_assert_eq!(dst_r16f.len(), BYTES_R16F);
    debug_assert_eq!(src_r16f.len(), BYTES_R16F);
    for i in 0..TILE_PIXELS {
        let off = i * 2;
        let sh = f16::from_le_bytes([src_r16f[off], src_r16f[off + 1]]).to_f32();
        if sh <= 1e-5 || !sh.is_finite() {
            continue;
        }
        let eff_a = if let Some(rgba) = src_rgba {
            (rgba[i * 4 + 3] as f32 / 255.0) * op
        } else {
            op
        };
        if eff_a <= 0.001 {
            continue;
        }
        let dh = f16::from_le_bytes([dst_r16f[off], dst_r16f[off + 1]]).to_f32();
        let dh_safe = if dh.is_finite() { dh.max(0.0) } else { 0.0 };
        let out_h = (dh_safe + sh * eff_a).clamp(0.0, 4.0);
        let bits = f16::from_f32(out_h).to_le_bytes();
        dst_r16f[off] = bits[0];
        dst_r16f[off + 1] = bits[1];
    }
}

/// Pre-compiled non-destructive Adjustment Layer evaluator matching the GPU compositor LUTs
/// (`compositor::lut`) bit-for-bit, designed for zero-overhead per-tile sparse merges.
pub enum CompiledAdjustment {
    PerChannelLut([u8; 1024]),
    GradientMapLut([u8; 1024]),
    ColorBalance {
        shadows: [f32; 3],
        midtones: [f32; 3],
        highlights: [f32; 3],
        preserve_luminosity: bool,
    },
}

impl CompiledAdjustment {
    pub fn from_meta(meta: &LayerNodeMeta) -> Option<Self> {
        let val = meta.adjustment_data.as_ref()?;
        let parsed = parse_adjustment_data(val)?;
        match parsed {
            ParsedAdjustment::ColorBalance {
                shadows,
                midtones,
                highlights,
                preserve_luminosity,
            } => Some(Self::ColorBalance {
                shadows,
                midtones,
                highlights,
                preserve_luminosity,
            }),
            other => {
                let (mode, lut) = build_adjustment_lut_rgba8(&other);
                if mode == 1 {
                    Some(Self::GradientMapLut(lut))
                } else {
                    Some(Self::PerChannelLut(lut))
                }
            }
        }
    }

    /// Evaluates this adjustment in-place over non-transparent pixels of a `256×256` RGBA8 tile,
    /// honoring layer opacity, blend mode, optional 8-bit layer mask, and optional clipping alpha.
    pub fn apply_to_tile(
        &self,
        dst_rgba: &mut [u8],
        opacity: f32,
        blend_mode: BlendMode,
        mask: Option<&[u8]>,
        clip_alpha: Option<&[u8]>,
    ) {
        let op = opacity.clamp(0.0, 1.0);
        if op <= 0.001 {
            return;
        }
        let is_normal = matches!(blend_mode, BlendMode::Normal | BlendMode::PassThrough);
        for (i, px) in dst_rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            if px[3] == 0 {
                continue;
            }
            let mut strength = op;
            if let Some(m) = mask {
                strength *= m[i] as f32 / 255.0;
            }
            if let Some(ca) = clip_alpha {
                strength *= ca[i] as f32 / 255.0;
            }
            if strength <= 0.001 {
                continue;
            }
            let [r, g, b] = [px[0], px[1], px[2]];
            let [ar, ag, ab] = match self {
                Self::PerChannelLut(lut) => [
                    lut[usize::from(r) * 4],
                    lut[usize::from(g) * 4 + 1],
                    lut[usize::from(b) * 4 + 2],
                ],
                Self::GradientMapLut(lut) => {
                    let lum = ((u32::from(r) * 299 + u32::from(g) * 587 + u32::from(b) * 114 + 500)
                        / 1000)
                        .min(255) as usize;
                    [lut[lum * 4], lut[lum * 4 + 1], lut[lum * 4 + 2]]
                }
                Self::ColorBalance {
                    shadows,
                    midtones,
                    highlights,
                    preserve_luminosity,
                } => evaluate_color_balance_pixel(
                    r,
                    g,
                    b,
                    *shadows,
                    *midtones,
                    *highlights,
                    *preserve_luminosity,
                ),
            };

            let (tr, tg, tb) = if is_normal {
                (ar as f32 / 255.0, ag as f32 / 255.0, ab as f32 / 255.0)
            } else {
                (
                    blend_channel(blend_mode, r as f32 / 255.0, ar as f32 / 255.0),
                    blend_channel(blend_mode, g as f32 / 255.0, ag as f32 / 255.0),
                    blend_channel(blend_mode, b as f32 / 255.0, ab as f32 / 255.0),
                )
            };

            let inv = 1.0 - strength;
            px[0] = ((r as f32 * inv + tr * 255.0 * strength) + 0.5).clamp(0.0, 255.0) as u8;
            px[1] = ((g as f32 * inv + tg * 255.0 * strength) + 0.5).clamp(0.0, 255.0) as u8;
            px[2] = ((b as f32 * inv + tb * 255.0 * strength) + 0.5).clamp(0.0, 255.0) as u8;
        }
    }
}

#[cfg(test)]
mod thumbnail_tests {
    use super::*;
    use crate::tiles::TileKind;

    fn gradient_tile() -> Vec<u8> {
        let mut raw = vec![0u8; BYTES_32BIT];
        for (i, px) in raw.chunks_exact_mut(4).enumerate() {
            // 16-px blocks: varied enough to sample, repetitive enough for LZ4 to compress.
            let (x, y) = ((i % TILE_SIZE) / 16, (i / TILE_SIZE) / 16);
            px.copy_from_slice(&[(x * 16) as u8, (y * 16) as u8, 200, (x + y) as u8 * 8]);
        }
        raw
    }

    /// The layer thumbnail reads raw RGBA8 tiles in place and decodes compressed ones into a
    /// reused buffer: both storages must give the same picture.
    #[test]
    fn layer_thumbnail_is_identical_for_raw_and_compressed_tiles() {
        let mk = |compress: bool| {
            let mut tiles = HashMap::new();
            for (tx, ty) in [(0, 0), (3, 1), (7, 7)] {
                let mut t =
                    TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, gradient_tile());
                if compress {
                    t.demote_to_lz4();
                    assert!(t.is_compressed_lz4());
                }
                tiles.insert(TileCoord::new(tx, ty), Arc::new(t));
            }
            tiles.insert(
                TileCoord::new(5, 2),
                Arc::new(TileData::new_solid(
                    TileFormat::Color32Bit,
                    TileKind::Raster,
                    [9, 80, 160, 255],
                )),
            );
            render_layer_thumbnail_rgba_from_tiles(&tiles, None, 2048, 2048, 64, 64, None).unwrap()
        };
        let (w, h, raw) = mk(false);
        let (_, _, lz4) = mk(true);
        assert_eq!((w, h), (64, 64));
        assert!(raw == lz4);
        assert!(raw.chunks_exact(4).any(|p| p[3] > 0 && p[2] == 200));
        assert!(raw.chunks_exact(4).any(|p| p == [9, 80, 160, 255]));
    }

    #[test]
    fn mask_thumbnail_samples_only_populated_tiles() {
        let mut raw = vec![0u8; BYTES_8BIT];
        for (i, v) in raw.iter_mut().enumerate() {
            *v = if i % TILE_SIZE < 128 { 30 } else { 220 };
        }
        let mut tiles = HashMap::new();
        tiles.insert(
            TileCoord::new(1, 0),
            Arc::new(TileData::from_raw(TileFormat::Grayscale8Bit, TileKind::Mask, raw)),
        );
        // 1024×256 doc → 64×16 thumbnail; tile (1,0) covers thumbnail x 16..32.
        let (w, h, out) =
            render_mask_thumbnail_rgba_from_tiles(&tiles, 255, 1024, 256, 64, 64, None).unwrap();
        assert_eq!((w, h), (64, 16));
        let px = |x: u32, y: u32| &out[((y * w + x) * 4) as usize..((y * w + x) * 4 + 4) as usize];
        assert_eq!(px(3, 5), [255, 255, 255, 255]);
        assert_eq!(px(18, 5), [30, 30, 30, 255]);
        assert_eq!(px(29, 5), [220, 220, 220, 255]);
        assert_eq!(px(40, 5), [255, 255, 255, 255]);
    }

    #[test]
    fn vector_layer_renders_via_vello_cpu_in_thumbnail_and_full_composite() {
        use crate::document::{CanvasColorMode, CanvasDimensions};
        use crate::vector::{
            compute_world_bounds, identity_transform, VectorCapStyle, VectorCurveType,
            VectorJoinStyle, VectorKnot, VectorLayerState, VectorStroke, VectorTool,
        };

        let dims = CanvasDimensions {
            width: 128,
            height: 128,
            dpi: 300,
        };
        let mut doc = Document::new_blank(
            "vec-cpu-test",
            "Vector CPU Test",
            dims,
            CanvasColorMode::Color,
            "transparent",
            60.0,
            20,
        );
        let mut vec_meta = LayerNodeMeta::new_raster("vec-layer-1", "Vector 1");
        vec_meta.layer_type = LayerType::Vector;
        let knots = vec![
            VectorKnot {
                x: 20.0,
                y: 64.0,
                pressure: 1.0,
                width: 16.0,
                timestamp: 0.0,
                angle: None,
                handle_in: None,
                handle_out: None,
                handle_type: None,
                tilt_x: None,
                tilt_y: None,
                twist: None,
            
                velocity: None,},
            VectorKnot {
                x: 108.0,
                y: 64.0,
                pressure: 1.0,
                width: 16.0,
                timestamp: 10.0,
                angle: None,
                handle_in: None,
                handle_out: None,
                handle_type: None,
                tilt_x: None,
                tilt_y: None,
                twist: None,
            
                velocity: None,},
        ];
        let transform = identity_transform();
        let bounds = compute_world_bounds(&knots, &transform, 16.0);
        let mut vstate = VectorLayerState::new();
        vstate.insert_stroke(VectorStroke {
            vec_num: 0,
            layer_id: "vec-layer-1".to_string(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: VectorTool::Brush,
            curve_type: VectorCurveType::CatmullRom,
            closed: false,
            color: "#ff0000".to_string(),
            fill_color: None,
            base_width: 16.0,
            opacity: 1.0,
            cap_style: VectorCapStyle::Round,
            join_style: VectorJoinStyle::Round,
            miter_limit: None,
            brush_id: None,
            brush_hash: None,
            asset_hash: None,
            active_mask_hash: None,
            brush_overrides: None,
            seed: None,
            knots,
            transform,
            bounds,
            rev: 0,
        
            draw_zoom: None,
        
            baked_widths: true,});
        vec_meta.vector_strokes = Some(vstate);
        doc.add_layer(vec_meta, None, false, false);

        // Thumbnail (64x64)
        let layer = doc.layer("vec-layer-1").unwrap();
        let (tw, th, thumb) = render_layer_thumbnail_rgba(layer, 128, 128, 64, 64, None).unwrap();
        assert_eq!((tw, th), (64, 64));
        let ti = ((32 * 64 + 32) * 4) as usize;
        assert!(
            thumb[ti] > 200 && thumb[ti + 1] < 30 && thumb[ti + 3] > 200,
            "expected red center in vector thumbnail, got {:?}",
            &thumb[ti..ti + 4]
        );

        // Full composite (128x128)
        let full = composite_document_full_rgba(&doc, None).unwrap();
        let fi = ((64 * 128 + 64) * 4) as usize;
        assert!(
            full[fi] > 200 && full[fi + 1] < 30 && full[fi + 3] > 200,
            "expected red center in full CPU composite, got {:?}",
            &full[fi..fi + 4]
        );
        // Outside stroke should remain transparent
        assert_eq!(full[((10 * 128 + 10) * 4 + 3) as usize], 0);
    }
}
