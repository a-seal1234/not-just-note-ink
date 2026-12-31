//! Direct Native Rust Flood Fill, Lasso Fill, Smart Line Fill (`enclose-and-fill` &
//! `paint-unfilled`), and <0.1 ms Native Eyedropper / Pipette (`fill.rs`).
//!
//! Operates directly in-process on `Document`'s sparse tile grids with zero JS pixel IPC,
//! zero full-document WebView canvases, Rayon parallelism, Close Gap morphological closing,
//! centerline-guarded Area Scaling, active `SparseSelectionMask` clipping, `alphaLocked`
//! support, and atomic Copy-on-Write Undo/Redo!

use crate::document::{BlendMode, Document, ExpressionColor, LayerId, LayerNode, LayerType};
use crate::io::compositor_cpu;
use crate::memory::ScratchBackend;
use crate::tiles::{
    parse_hex_rgba8, pixel_to_tile_coord, RectI32, TileKind, TILE_SIZE, TILE_SIZE_I32,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FillReferMode {
    #[default]
    ReferAll,
    ReferActive,
    ReferReference,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EncloseTarget {
    #[default]
    AllEnclosed,
    UnfilledOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FloodFillParams {
    pub x: i32,
    pub y: i32,
    pub color: String,
    #[serde(default = "default_tolerance")]
    pub tolerance: u8,
    #[serde(default)]
    pub close_gap: u32,
    #[serde(default)]
    pub area_scale: i32,
    #[serde(default = "default_true")]
    pub anti_alias: bool,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default)]
    pub refer_mode: FillReferMode,
    #[serde(default)]
    pub layer_id: Option<LayerId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LassoFillParams {
    pub points: Vec<[f32; 2]>,
    pub color: String,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default = "default_true")]
    pub anti_alias: bool,
    #[serde(default)]
    pub layer_id: Option<LayerId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncloseFillParams {
    pub points: Vec<[f32; 2]>,
    pub color: String,
    #[serde(default = "default_tolerance")]
    pub tolerance: u8,
    #[serde(default = "default_smart_gap")]
    pub close_gap: u32,
    #[serde(default)]
    pub area_scale: i32,
    #[serde(default = "default_true")]
    pub anti_alias: bool,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default)]
    pub refer_mode: FillReferMode,
    #[serde(default)]
    pub enclose_target: EncloseTarget,
    #[serde(default)]
    pub layer_id: Option<LayerId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaintUnfilledParams {
    pub points: Vec<[f32; 2]>,
    pub brush_radius: f32,
    pub color: String,
    #[serde(default = "default_tolerance")]
    pub tolerance: u8,
    #[serde(default = "default_smart_gap")]
    pub close_gap: u32,
    #[serde(default)]
    pub area_scale: i32,
    #[serde(default = "default_true")]
    pub anti_alias: bool,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default)]
    pub refer_mode: FillReferMode,
    #[serde(default)]
    pub layer_id: Option<LayerId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FillOutcome {
    pub modified: bool,
    pub layer_id: LayerId,
    pub dirty_rect: RectI32,
    pub filled_pixels: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedColor {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
    pub hex: [u8; 7],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedColorDto {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
    pub hex: String,
}

fn default_tolerance() -> u8 {
    32
}
fn default_smart_gap() -> u32 {
    4
}
fn default_true() -> bool {
    true
}
fn default_one() -> f32 {
    1.0
}

// ============================================================================
// Reference Buffer Builders & Fast Pixel Helpers
// ============================================================================

pub(super) fn resolve_target_layer_id(doc: &Document, explicit: Option<&str>) -> Result<LayerId, String> {
    let lid = explicit
        .map(str::to_string)
        .or_else(|| doc.active_layer_id.clone())
        .ok_or_else(|| "No active layer for fill".to_string())?;
    let node = doc
        .layer(&lid)
        .ok_or_else(|| format!("Layer not found: {lid}"))?;
    if !node.meta.layer_type.has_tiles() {
        return Err("Target layer is not a raster/paintable layer".to_string());
    }
    if node.meta.locked {
        return Err("Target layer is locked".to_string());
    }
    Ok(lid)
}

/// Layer subset selector for full-fidelity CPU document rect compositing
/// (shared across Flood Fill, Smart Line Fill, Eyedropper, and Clone/Heal AllVisible).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CompositeLayerFilter {
    AllVisible,
    ReferenceOnly,
    /// Visible layers from the bottom of the stack up to and including this `doc.layers` index.
    UpToLayer(usize),
}

#[inline]
pub(super) fn premul_rgba8(r: u8, g: u8, b: u8, a: u8) -> [i32; 4] {
    let ai = a as i32;
    [
        (r as i32 * ai + 127) / 255,
        (g as i32 * ai + 127) / 255,
        (b as i32 * ai + 127) / 255,
        ai,
    ]
}

#[inline]
pub(super) fn premul_diff_linf(a: [i32; 4], b: [i32; 4]) -> i32 {
    (a[0] - b[0])
        .abs()
        .max((a[1] - b[1]).abs())
        .max((a[2] - b[2]).abs())
        .max((a[3] - b[3]).abs())
}

/// Applies CSP `ExpressionColor` (`Color` / `Gray` / `Monochrome`) and two-tone Layer Color tint
/// matching `compositor/shaders/layer_tile.rs` bit-for-bit.
#[inline]
fn apply_expression_and_tint_pixel(
    mut px: [u8; 4],
    layer: &LayerNode,
    tint: Option<([u8; 4], [u8; 4])>,
) -> [u8; 4] {
    if px[3] == 0 {
        return [0, 0, 0, 0];
    }
    match layer.meta.expression_color {
        Some(ExpressionColor::Gray) => {
            let lum = ((u32::from(px[0]) * 299
                + u32::from(px[1]) * 587
                + u32::from(px[2]) * 114
                + 500)
                / 1000)
                .min(255) as u8;
            px = [lum, lum, lum, px[3]];
        }
        Some(ExpressionColor::Monochrome) => {
            let lum = ((u32::from(px[0]) * 299
                + u32::from(px[1]) * 587
                + u32::from(px[2]) * 114
                + 500)
                / 1000)
                .min(255) as u8;
            let thresh = layer.meta.mono_threshold.unwrap_or(128);
            let mono_a = if px[3] >= 128 { 255 } else { 0 };
            if mono_a == 0 {
                return [0, 0, 0, 0];
            }
            if lum < thresh {
                if layer.meta.mono_express_black.unwrap_or(true) {
                    px = [0, 0, 0, mono_a];
                } else {
                    return [0, 0, 0, 0];
                }
            } else if layer.meta.mono_express_white.unwrap_or(true) {
                px = [255, 255, 255, mono_a];
            } else {
                return [0, 0, 0, 0];
            }
        }
        None | Some(ExpressionColor::Color) => {}
    }
    if px[3] > 0 {
        px = compositor_cpu::apply_layer_color_tint(px, tint);
    }
    px
}

fn apply_expression_and_tint_rect(rgba: &mut [u8], layer: &LayerNode) {
    let tint = compositor_cpu::extract_layer_tint(layer);
    let has_expr = matches!(
        layer.meta.expression_color,
        Some(ExpressionColor::Gray | ExpressionColor::Monochrome)
    );
    if !has_expr && tint.is_none() {
        return;
    }
    for px in rgba.as_chunks_mut::<4>().0 {
        if px[3] > 0 {
            *px = apply_expression_and_tint_pixel(*px, layer, tint);
        }
    }
}

pub(super) fn is_layer_or_ancestor_reference(doc: &Document, layer: &LayerNode) -> bool {
    if layer.meta.is_reference.unwrap_or(false) {
        return true;
    }
    let mut cur = layer.meta.parent_id.as_deref();
    let mut depth = 0usize;
    while let Some(pid) = cur {
        if depth > 64 {
            break;
        }
        depth += 1;
        let Some(pnode) = doc.layer(pid) else {
            break;
        };
        if pnode.meta.is_reference.unwrap_or(false) {
            return true;
        }
        cur = pnode.meta.parent_id.as_deref();
    }
    false
}

/// Checks if the non-clipped base layer at `base_idx` has a `clipped: true` sibling directly
/// above it in `doc.layers` (remember `doc.layers` is top-to-bottom, so `base_idx - 1` is above).
fn has_clipped_followers(doc: &Document, base_idx: usize) -> bool {
    let base_parent = doc.layers[base_idx].meta.parent_id.as_deref();
    let Some(candidate) = base_idx.checked_sub(1).and_then(|j| doc.layers.get(j)) else {
        return false;
    };
    candidate.meta.parent_id.as_deref() == base_parent && candidate.meta.clipped.unwrap_or(false)
}

fn collect_ancestor_mask_indices(doc: &Document, layer: &LayerNode) -> Vec<usize> {
    let mut out = Vec::new();
    let mut cur = layer.meta.parent_id.as_deref();
    let mut depth = 0usize;
    while let Some(pid) = cur {
        if depth > 64 {
            break;
        }
        depth += 1;
        let Some(pidx) = doc.layer_index(pid) else {
            break;
        };
        let pnode = &doc.layers[pidx];
        if pnode.grid.has_mask && pnode.meta.mask_enabled.unwrap_or(true) {
            out.push(pidx);
        }
        cur = pnode.meta.parent_id.as_deref();
    }
    out
}

fn apply_layer_and_ancestor_masks_rect(
    doc: &Document,
    layer: &LayerNode,
    rect: RectI32,
    rgba: &mut [u8],
    include_ancestors: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    apply_layer_mask_to_rgba(layer, rect, rgba, scratch)?;
    if include_ancestors {
        for pidx in collect_ancestor_mask_indices(doc, layer) {
            apply_layer_mask_to_rgba(&doc.layers[pidx], rect, rgba, scratch)?;
        }
    }
    Ok(())
}

fn read_combined_mask_rect(
    doc: &Document,
    layer: &LayerNode,
    rect: RectI32,
    include_ancestors: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Option<Vec<u8>>, String> {
    let mut combined: Option<Vec<u8>> = None;
    if layer.grid.has_mask && layer.meta.mask_enabled.unwrap_or(true) {
        combined = Some(layer.grid.read_mask8_rect(rect, scratch)?);
    }
    if include_ancestors {
        for pidx in collect_ancestor_mask_indices(doc, layer) {
            let m = doc.layers[pidx].grid.read_mask8_rect(rect, scratch)?;
            if let Some(ref mut acc) = combined {
                for (a, &b) in acc.iter_mut().zip(m.iter()) {
                    *a = ((u32::from(*a) * u32::from(b) + 127) / 255) as u8;
                }
            } else {
                combined = Some(m);
            }
        }
    }
    Ok(combined)
}

/// Full-fidelity CPU document rect compositor matching the DX12 compositor stack:
/// honors `doc.effective_opacity`, layer & ancestor folder masks, `clipped` (`source-atop`
/// clipping groups so clipped layers never bleed outside base alpha), Adjustment layers
/// (`Curves`/`Levels`/`GradientMap`/`ColorBalance` via `compositor_cpu::CompiledAdjustment`),
/// `ExpressionColor`, and CSP two-tone Layer Color tint!
pub(crate) fn composite_document_rect_rgba(
    doc: &Document,
    rect: RectI32,
    filter: CompositeLayerFilter,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let px_count = (rect.width as usize) * (rect.height as usize);
    let mut out = vec![0u8; px_count * 4];
    if px_count == 0 {
        return Ok(out);
    }

    let eff_filter = if filter == CompositeLayerFilter::ReferenceOnly {
        let any_ref = doc.layers.iter().any(|l| {
            (l.meta.layer_type.has_tiles() || l.meta.layer_type == LayerType::Adjustment)
                && doc.is_layer_effectively_visible(&l.meta.id)
                && is_layer_or_ancestor_reference(doc, l)
        });
        if any_ref {
            CompositeLayerFilter::ReferenceOnly
        } else {
            CompositeLayerFilter::AllVisible
        }
    } else {
        filter
    };

    struct PendingClipUnit {
        rgba: Vec<u8>,
        opacity: f32,
        blend_mode: BlendMode,
        parent_id: Option<LayerId>,
    }

    let mut pending_unit: Option<PendingClipUnit> = None;

    for (idx, layer) in doc.layers.iter().enumerate().rev() {
        if layer.meta.layer_type.is_folder_like() {
            continue;
        }
        let is_clipped = layer.meta.clipped.unwrap_or(false);
        let in_filter = match eff_filter {
            CompositeLayerFilter::AllVisible => true,
            CompositeLayerFilter::ReferenceOnly => is_layer_or_ancestor_reference(doc, layer),
            CompositeLayerFilter::UpToLayer(top) => idx >= top,
        };

        if !is_clipped {
            if let Some(unit) = pending_unit.take() {
                compositor_cpu::blend_rgba8_over(&mut out, &unit.rgba, unit.opacity, unit.blend_mode);
            }
            if !in_filter || !doc.is_layer_effectively_visible(&layer.meta.id) {
                continue;
            }
            let eff_op = doc.effective_opacity(&layer.meta.id);
            if eff_op <= 0.001 {
                continue;
            }
            if layer.meta.layer_type == LayerType::Adjustment {
                if let Some(adj) = compositor_cpu::CompiledAdjustment::from_meta(&layer.meta) {
                    let mask = read_combined_mask_rect(doc, layer, rect, true, scratch)?;
                    adj.apply_to_tile(
                        &mut out,
                        eff_op,
                        layer.meta.blend_mode,
                        mask.as_deref(),
                        None,
                    );
                }
            } else if layer.meta.layer_type.has_tiles() {
                if layer.grid.tiles.is_empty() {
                    continue;
                }
                let mut src = layer.grid.read_rgba8_rect(rect, false, scratch)?;
                apply_expression_and_tint_rect(&mut src, layer);
                apply_layer_and_ancestor_masks_rect(doc, layer, rect, &mut src, true, scratch)?;
                if has_clipped_followers(doc, idx) {
                    pending_unit = Some(PendingClipUnit {
                        rgba: src,
                        opacity: eff_op,
                        blend_mode: layer.meta.blend_mode,
                        parent_id: layer.meta.parent_id.clone(),
                    });
                } else {
                    compositor_cpu::blend_rgba8_over(&mut out, &src, eff_op, layer.meta.blend_mode);
                }
            }
        } else {
            let Some(ref mut unit) = pending_unit else {
                continue;
            };
            if unit.parent_id != layer.meta.parent_id {
                continue;
            }
            if !in_filter || !doc.is_layer_effectively_visible(&layer.meta.id) {
                continue;
            }
            // Enclosing folder opacity is already included in `unit.opacity`, so apply the
            // clipped layer's own opacity inside the isolated clipping unit.
            let rel_op = layer.meta.opacity.clamp(0.0, 1.0);
            if rel_op <= 0.001 {
                continue;
            }
            if layer.meta.layer_type == LayerType::Adjustment {
                if let Some(adj) = compositor_cpu::CompiledAdjustment::from_meta(&layer.meta) {
                    let own_mask = read_combined_mask_rect(doc, layer, rect, false, scratch)?;
                    adj.apply_to_tile(
                        &mut unit.rgba,
                        rel_op,
                        layer.meta.blend_mode,
                        own_mask.as_deref(),
                        None,
                    );
                }
            } else if layer.meta.layer_type.has_tiles() && !layer.grid.tiles.is_empty() {
                let mut src = layer.grid.read_rgba8_rect(rect, false, scratch)?;
                apply_expression_and_tint_rect(&mut src, layer);
                apply_layer_and_ancestor_masks_rect(doc, layer, rect, &mut src, false, scratch)?;
                compositor_cpu::blend_rgba8_atop(&mut unit.rgba, &src, rel_op, layer.meta.blend_mode);
            }
        }
    }

    if let Some(unit) = pending_unit.take() {
        compositor_cpu::blend_rgba8_over(&mut out, &unit.rgba, unit.opacity, unit.blend_mode);
    }

    Ok(out)
}

pub(super) fn build_reference_rgba(
    doc: &Document,
    target_layer_id: &str,
    refer_mode: FillReferMode,
    rect: RectI32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    match refer_mode {
        FillReferMode::ReferActive => {
            let layer = doc
                .layer(target_layer_id)
                .ok_or_else(|| format!("Layer not found: {target_layer_id}"))?;
            let mut src = layer.grid.read_rgba8_rect(rect, false, scratch)?;
            apply_expression_and_tint_rect(&mut src, layer);
            apply_layer_mask_to_rgba(layer, rect, &mut src, scratch)?;
            Ok(src)
        }
        FillReferMode::ReferReference => composite_document_rect_rgba(
            doc,
            rect,
            CompositeLayerFilter::ReferenceOnly,
            scratch,
        ),
        FillReferMode::ReferAll => composite_document_rect_rgba(
            doc,
            rect,
            CompositeLayerFilter::AllVisible,
            scratch,
        ),
    }
}

fn apply_layer_mask_to_rgba(
    layer: &LayerNode,
    rect: RectI32,
    rgba: &mut [u8],
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    if layer.grid.has_mask && layer.meta.mask_enabled.unwrap_or(true) {
        let mask = layer.grid.read_mask8_rect(rect, scratch)?;
        for (px, &m) in rgba.as_chunks_mut::<4>().0.iter_mut().zip(mask.iter()) {
            px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
        }
    }
    Ok(())
}

/// Parallel separable morphological closing (dilate then erode) with box radius `r` on a 0/1 mask.
fn morph_close_box(barrier: &[u8], w: usize, h: usize, radius: usize) -> Vec<u8> {
    if radius == 0 {
        return barrier.to_vec();
    }
    let dil_h = dilate_1d_horiz(barrier, w, h, radius);
    let dil = dilate_1d_vert(&dil_h, w, h, radius);
    let ero_h = erode_1d_horiz(&dil, w, h, radius);
    erode_1d_vert(&ero_h, w, h, radius)
}

/// 45° diamond / diagonal closing used by Smart Line Fill so diagonal lineart gaps bridge cleanly!
pub(super) fn morph_close_isotropic(barrier: &[u8], w: usize, h: usize, gap: usize) -> Vec<u8> {
    if gap == 0 {
        return barrier.to_vec();
    }
    let r_box = gap.div_ceil(2);
    let closed_box = morph_close_box(barrier, w, h, r_box);
    if gap < 3 {
        return closed_box;
    }
    // Slanted gaps: closing along each diagonal on its own. Dilating along both and eroding along
    // one would thicken every slanted line, and the fill would paint the difference outside of it.
    let r_diag = (gap * 7 / 20).max(1);
    let mut out = closed_box;
    for down_right in [true, false] {
        let dilated = map_diagonal(barrier, w, h, r_diag, down_right, true);
        let closed = map_diagonal(&dilated, w, h, r_diag, down_right, false);
        out.par_iter_mut().zip(closed).for_each(|(o, c)| *o |= c);
    }
    out
}

/// Dilates or erodes a 0/1 mask by `r` px along one diagonal. Beyond the border counts as 0.
fn map_diagonal(
    src: &[u8],
    w: usize,
    h: usize,
    r: usize,
    down_right: bool,
    dilate: bool,
) -> Vec<u8> {
    let r = r as isize;
    let mut dst = vec![0u8; w * h];
    dst.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        for (x, cell) in row.iter_mut().enumerate() {
            let mut line = (-r..=r).map(|d| {
                let nx = x.checked_add_signed(if down_right { d } else { -d })?;
                let ny = y.checked_add_signed(d)?;
                (nx < w && ny < h).then(|| src[ny * w + nx])
            });
            *cell = u8::from(if dilate {
                line.any(|v| v == Some(1))
            } else {
                line.all(|v| v == Some(1))
            });
        }
    });
    dst
}

/// Neighbors of pixel `i`: left, right, up, down.
#[inline]
pub(super) fn neighbors4(i: usize, w: usize, h: usize) -> impl Iterator<Item = usize> {
    let (x, y) = (i % w, i / w);
    [
        (x > 0).then(|| i - 1),
        (x + 1 < w).then_some(i + 1),
        (y > 0).then(|| i - w),
        (y + 1 < h).then_some(i + w),
    ]
    .into_iter()
    .flatten()
}

/// Pixels that are outside of the closed shapes when gaps of up to `gap` px in the lines count as
/// closed: everything that `is_outside` pixels can reach.
///
/// Closing the gaps also covers corners and notches on both sides of a line. They are given back
/// by closing smaller and smaller gaps: a corner belongs to the side it opens to.
fn find_exterior(
    barrier: &[u8],
    w: usize,
    h: usize,
    gap: usize,
    is_outside: impl Fn(usize) -> bool,
) -> Vec<u8> {
    const OUTSIDE: u8 = 1;
    const INSIDE: u8 = 2;
    let mut side = vec![0u8; w * h];
    let mut seen = vec![false; w * h];
    let mut queue: Vec<usize> = Vec::new();
    // Pixels between the lines whose side is not known yet
    let mut rest: Vec<usize> = (0..w * h).filter(|&i| barrier[i] == 0).collect();
    let mut gap = gap;
    while !rest.is_empty() {
        let closed = morph_close_isotropic(barrier, w, h, gap);
        let is_open = |side: &[u8], i: usize| side[i] == 0 && closed[i] == 0;
        queue.clear();
        for &i in &rest {
            if closed[i] != 0 {
                continue;
            }
            if is_outside(i) {
                side[i] = OUTSIDE;
                queue.push(i);
            } else {
                queue.extend(neighbors4(i, w, h).filter(|&n| side[n] != 0));
            }
        }
        // Both sides grow at the same speed and meet in the middle of a gap
        let mut head = 0;
        while head < queue.len() {
            let cur = queue[head];
            head += 1;
            for n in neighbors4(cur, w, h) {
                if is_open(&side, n) {
                    side[n] = side[cur];
                    queue.push(n);
                }
            }
        }
        // What nothing outside reaches is inside. A few px that happened to stay open are not a
        // shape of their own yet.
        let min_size = gap * gap / 4;
        for &i in &rest {
            if seen[i] || !is_open(&side, i) {
                continue;
            }
            queue.clear();
            queue.push(i);
            seen[i] = true;
            let mut head = 0;
            while head < queue.len() {
                let cur = queue[head];
                head += 1;
                for n in neighbors4(cur, w, h) {
                    if !seen[n] && is_open(&side, n) {
                        seen[n] = true;
                        queue.push(n);
                    }
                }
            }
            if queue.len() >= min_size {
                for &p in &queue {
                    side[p] = INSIDE;
                }
            }
        }
        if gap == 0 {
            break;
        }
        gap /= 2;
        rest.retain(|&i| side[i] == 0);
        for &i in &rest {
            seen[i] = false;
        }
    }
    side.par_iter_mut().for_each(|s| *s = u8::from(*s == OUTSIDE));
    side
}

pub(super) fn dilate_1d_horiz(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    let mut dst = vec![0u8; w * h];
    dst.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let srow = &src[y * w..(y + 1) * w];
        let mut cnt: usize = 0;
        for &v in srow.iter().take((r + 1).min(w)) {
            cnt += usize::from(v != 0);
        }
        for x in 0..w {
            row[x] = u8::from(cnt > 0);
            if x + r + 1 < w {
                cnt += usize::from(srow[x + r + 1] != 0);
            }
            if x >= r {
                cnt = cnt.saturating_sub(usize::from(srow[x - r] != 0));
            }
        }
    });
    dst
}

pub(super) fn dilate_1d_vert(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    let mut dst = vec![0u8; w * h];
    dst.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let y0 = y.saturating_sub(r);
        let y1 = (y + r).min(h - 1);
        for yy in y0..=y1 {
            let srow = &src[yy * w..(yy + 1) * w];
            for x in 0..w {
                row[x] |= srow[x];
            }
        }
    });
    dst
}

pub(super) fn erode_1d_horiz(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    let mut dst = vec![0u8; w * h];
    dst.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let srow = &src[y * w..(y + 1) * w];
        let mut zeros: usize = 0;
        for &v in srow.iter().take((r + 1).min(w)) {
            zeros += usize::from(v == 0);
        }
        for x in 0..w {
            row[x] = u8::from(zeros == 0);
            if x + r + 1 < w {
                zeros += usize::from(srow[x + r + 1] == 0);
            }
            if x >= r {
                zeros = zeros.saturating_sub(usize::from(srow[x - r] == 0));
            }
        }
    });
    dst
}

pub(super) fn erode_1d_vert(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    let mut dst = vec![1u8; w * h];
    dst.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let y0 = y.saturating_sub(r);
        let y1 = (y + r).min(h - 1);
        for yy in y0..=y1 {
            let srow = &src[yy * w..(yy + 1) * w];
            for x in 0..w {
                row[x] &= srow[x];
            }
        }
    });
    dst
}

/// Centerline-guarded BFS area scaling:
/// - `scale > 0`: expands `mask` into barrier pixels (stopping strictly at the medial skeleton /
///   outer edge of thin lineart so ink never bleeds through onto the far side!).
/// - `scale < 0`: shrinks `mask` by `|scale|` pixels via morphological erosion.
///
/// `ink` is how strong the lines are at each pixel. With it, the mask first goes under the soft rim
/// of the lines, up to where they are strongest, so that no light seam is left next to them.
fn apply_area_scale(
    mask: &mut [u8],
    barrier: &[u8],
    ink: Option<&[u8]>,
    w: usize,
    h: usize,
    scale: i32,
) {
    /// Widest rim that is filled; airbrushed lines are not filled up to their middle.
    const MAX_RIM: usize = 6;
    let s = scale.clamp(-20, 20);
    if s == 0 && ink.is_none() {
        return;
    }
    if s < 0 {
        if ink.is_some() {
            apply_area_scale(mask, barrier, ink, w, h, 0);
        }
        let r = (-s) as usize;
        let eh = erode_1d_horiz(mask, w, h, r);
        let ev = erode_1d_vert(&eh, w, h, r);
        mask.copy_from_slice(&ev);
        return;
    }

    // Centerline-guarded expansion: compute distance of every barrier pixel to non-barrier exterior
    // (outside pixels NOT in `mask`), and prevent expansion from crossing into pixels strictly closer
    // to the exterior than to the filled interior!
    let steps = s as usize;
    let total = w * h;
    let mut dist_ext = vec![u16::MAX; total];
    let mut q_ext: Vec<usize> = Vec::new();
    for i in 0..total {
        if barrier[i] == 0 && mask[i] == 0 {
            dist_ext[i] = 0;
            q_ext.push(i);
        }
    }
    let reach = if ink.is_some() { steps.max(MAX_RIM) } else { steps };
    let max_d = (reach + 2) as u16;
    let mut head = 0usize;
    while head < q_ext.len() {
        let cur = q_ext[head];
        head += 1;
        let d = dist_ext[cur];
        if d >= max_d {
            continue;
        }
        let cx = cur % w;
        let cy = cur / w;
        let nd = d + 1;
        if cx > 0 && dist_ext[cur - 1] == u16::MAX {
            dist_ext[cur - 1] = nd;
            q_ext.push(cur - 1);
        }
        if cx + 1 < w && dist_ext[cur + 1] == u16::MAX {
            dist_ext[cur + 1] = nd;
            q_ext.push(cur + 1);
        }
        if cy > 0 && dist_ext[cur - w] == u16::MAX {
            dist_ext[cur - w] = nd;
            q_ext.push(cur - w);
        }
        if cy + 1 < h && dist_ext[cur + w] == u16::MAX {
            dist_ext[cur + w] = nd;
            q_ext.push(cur + w);
        }
    }

    // Multi-source BFS outward from `mask`, stopping strictly at centerline (`dist_in <= dist_ext`)
    let mut dist_in = vec![u16::MAX; total];
    let mut frontier: Vec<usize> = Vec::new();
    for i in 0..total {
        if mask[i] != 0 {
            dist_in[i] = 0;
            frontier.push(i);
        }
    }
    let mut fhead = 0usize;
    while fhead < frontier.len() {
        let cur = frontier[fhead];
        fhead += 1;
        let d = dist_in[cur];
        if d >= reach as u16 {
            continue;
        }
        let cx = cur % w;
        let cy = cur / w;
        let nd = d + 1;
        let neighbors = [
            (cx > 0).then_some(cur.wrapping_sub(1)),
            (cx + 1 < w).then_some(cur + 1),
            (cy > 0).then_some(cur.wrapping_sub(w)),
            (cy + 1 < h).then_some(cur + w),
        ];
        for n_opt in neighbors {
            let Some(ni) = n_opt else {
                continue;
            };
            if dist_in[ni] != u16::MAX {
                continue;
            }
            // Centerline guard: allow stepping into barrier pixels up to the medial line
            let in_reach = nd <= steps as u16 || ink.is_some_and(|ink| ink[ni] > ink[cur]);
            if in_reach && barrier[ni] != 0 && nd <= dist_ext[ni] {
                dist_in[ni] = nd;
                mask[ni] = 1;
                frontier.push(ni);
            }
        }
    }
}

/// Commits an alpha coverage buffer (`0..=255`) of `fill_rgba` inside `work_rect` onto `layer_id`
/// honoring active `SparseSelectionMask`, `opacity`, `alphaLocked`, and recording an atomic CoW Undo step!
#[allow(clippy::too_many_arguments)]
pub(super) fn commit_fill_coverage_mask(
    doc: &mut Document,
    layer_id: &str,
    work_rect: RectI32,
    coverage: &[u8],
    fill_rgba: [u8; 4],
    opacity: f32,
    action_type: &str,
    label: &str,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<FillOutcome, String> {
    let w = work_rect.width as usize;
    let h = work_rect.height as usize;
    let is_erase = fill_rgba[3] == 0;
    let op = if is_erase {
        let clamped = opacity.clamp(0.0, 1.0);
        if clamped <= 0.0005 {
            1.0
        } else {
            clamped
        }
    } else {
        (opacity.clamp(0.0, 1.0) * (fill_rgba[3] as f32 / 255.0)).clamp(0.0, 1.0)
    };
    if op <= 0.0005 || w == 0 || h == 0 {
        return Ok(FillOutcome {
            modified: false,
            layer_id: layer_id.to_string(),
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    // Read selection mask clipped to `work_rect` if active
    let sel_buf: Option<Vec<u8>> = doc
        .selection
        .as_ref()
        .filter(|s| !s.is_empty())
        .map(|s| s.read_rect(work_rect));

    // Compute tight dirty bounding box of non-zero coverage pixels
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut filled_pixels = 0u64;

    for y in 0..h {
        let row_off = y * w;
        for x in 0..w {
            let mut cov = coverage[row_off + x];
            if let Some(ref sb) = sel_buf {
                cov = ((u32::from(cov) * u32::from(sb[row_off + x]) + 127) / 255) as u8;
            }
            if cov > 0 {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
                filled_pixels += 1;
            }
        }
    }

    if filled_pixels == 0 {
        return Ok(FillOutcome {
            modified: false,
            layer_id: layer_id.to_string(),
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let tight_rect = RectI32::new(
        work_rect.x + min_x as i32,
        work_rect.y + min_y as i32,
        (max_x - min_x + 1) as u32,
        (max_y - min_y + 1) as u32,
    );

    let (alpha_locked, mono_thresh) = {
        let l = doc
            .layer(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        (
            l.meta.alpha_locked.unwrap_or(false),
            l.meta.mono_threshold.unwrap_or(128),
        )
    };
    if is_erase && alpha_locked {
        return Ok(FillOutcome {
            modified: false,
            layer_id: layer_id.to_string(),
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let tw = tight_rect.width as usize;
    let mut dst_rgba = {
        let l = doc
            .layer(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        l.grid.read_rgba8_rect(tight_rect, false, scratch)?
    };

    let fr = fill_rgba[0] as f32 / 255.0;
    let fg = fill_rgba[1] as f32 / 255.0;
    let fb = fill_rgba[2] as f32 / 255.0;

    dst_rgba
        .par_chunks_mut(tw * 4)
        .enumerate()
        .for_each(|(ty, row)| {
            let wy = min_y + ty;
            let row_off = wy * w;
            for tx in 0..tw {
                let wx = min_x + tx;
                let mut cov = coverage[row_off + wx];
                if let Some(ref sb) = sel_buf {
                    cov = ((u32::from(cov) * u32::from(sb[row_off + wx]) + 127) / 255) as u8;
                }
                if cov == 0 {
                    continue;
                }
                let sa = (cov as f32 / 255.0) * op;
                let o = tx * 4;
                let da = row[o + 3] as f32 / 255.0;
                if is_erase {
                    if alpha_locked || da <= 1e-5 {
                        continue;
                    }
                    let out_a = (da * (1.0 - sa)).clamp(0.0, 1.0);
                    if out_a <= 1e-5 {
                        row[o] = 0;
                        row[o + 1] = 0;
                        row[o + 2] = 0;
                        row[o + 3] = 0;
                    } else {
                        row[o + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                    }
                } else if alpha_locked {
                    if da <= 0.001 {
                        continue;
                    }
                    let dr = row[o] as f32 / 255.0;
                    let dg = row[o + 1] as f32 / 255.0;
                    let db = row[o + 2] as f32 / 255.0;
                    row[o] = ((dr + (fr - dr) * sa) * 255.0).round().clamp(0.0, 255.0) as u8;
                    row[o + 1] = ((dg + (fg - dg) * sa) * 255.0).round().clamp(0.0, 255.0) as u8;
                    row[o + 2] = ((db + (fb - db) * sa) * 255.0).round().clamp(0.0, 255.0) as u8;
                } else {
                    let out_a = sa + da * (1.0 - sa);
                    if out_a <= 1e-5 {
                        continue;
                    }
                    let dr = row[o] as f32 / 255.0;
                    let dg = row[o + 1] as f32 / 255.0;
                    let db = row[o + 2] as f32 / 255.0;
                    let out_r = (fr * sa + dr * da * (1.0 - sa)) / out_a;
                    let out_g = (fg * sa + dg * da * (1.0 - sa)) / out_a;
                    let out_b = (fb * sa + db * da * (1.0 - sa)) / out_a;
                    row[o] = (out_r * 255.0).round().clamp(0.0, 255.0) as u8;
                    row[o + 1] = (out_g * 255.0).round().clamp(0.0, 255.0) as u8;
                    row[o + 2] = (out_b * 255.0).round().clamp(0.0, 255.0) as u8;
                    row[o + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                }
            }
        });

    let deltas = {
        let l = doc
            .layer_mut(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let before = l.grid.snapshot_all_cow(TileKind::Raster);
        let touched = l
            .grid
            .write_rgba8_rect(&dst_rgba, tight_rect, mono_thresh, scratch)?;
        let mut d = Vec::with_capacity(touched.len());
        for coord in touched {
            let before_t = before.get(&coord).cloned();
            let after_t = l.grid.tiles.get(&coord).cloned();
            let same = match (&before_t, &after_t) {
                (None, None) => true,
                (Some(a), Some(b)) => std::sync::Arc::ptr_eq(a, b) || a.version == b.version,
                _ => false,
            };
            if !same {
                d.push(crate::tiles::CowTileDelta {
                    layer_id: layer_id.to_string(),
                    coord,
                    kind: TileKind::Raster,
                    before: before_t,
                    after: after_t,
                    remote_epoch: l.grid.remote_epochs.get(&coord).copied().unwrap_or(0),
                });
            }
        }
        d
    };

    if !deltas.is_empty() {
        doc.record_stroke_deltas(layer_id, action_type, label, deltas, None, None);
    }

    Ok(FillOutcome {
        modified: true,
        layer_id: layer_id.to_string(),
        dirty_rect: tight_rect,
        filled_pixels,
    })
}

/// Smooth tolerance-graded & geometry-aware anti-aliased edge pass for binary fill masks
/// (`0/1` -> `0..=255`). Smooths straight, curved, and gentle diagonal boundaries while
/// strictly respecting original `barrier` walls (never leaking across `close_gap` bridges!).
pub(super) fn binary_mask_to_coverage(
    mask: &[u8],
    barrier: &[u8],
    edge_softness: Option<&[u8]>,
    w: usize,
    h: usize,
    anti_alias: bool,
) -> Vec<u8> {
    if !anti_alias {
        return mask.iter().map(|&v| if v != 0 { 255 } else { 0 }).collect();
    }
    let mut out = vec![0u8; w * h];
    out.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let has_up = y > 0;
        let has_dn = y + 1 < h;
        for (x, dst_px) in row.iter_mut().enumerate().take(w) {
            let idx = y * w + x;
            if mask[idx] != 0 {
                *dst_px = 255;
            } else if barrier[idx] != 0 {
                let has_l = x > 0;
                let has_r = x + 1 < w;
                let mut n4 = 0u32;
                let mut n_diag = 0u32;
                if has_l && mask[idx - 1] != 0 {
                    n4 += 1;
                }
                if has_r && mask[idx + 1] != 0 {
                    n4 += 1;
                }
                if has_up && mask[idx - w] != 0 {
                    n4 += 1;
                }
                if has_dn && mask[idx + w] != 0 {
                    n4 += 1;
                }
                if n4 == 0 {
                    continue;
                }
                if has_up && has_l && mask[idx - w - 1] != 0 {
                    n_diag += 1;
                }
                if has_up && has_r && mask[idx - w + 1] != 0 {
                    n_diag += 1;
                }
                if has_dn && has_l && mask[idx + w - 1] != 0 {
                    n_diag += 1;
                }
                if has_dn && has_r && mask[idx + w + 1] != 0 {
                    n_diag += 1;
                }
                // 3×3 Gaussian-weighted boundary coverage smooths straight, curved & gentle diagonal
                // edges alike (n4=1,n_diag=2 -> 64; n4=1,n_diag=1 -> 48; n4=2 -> 96..112; n4>=3 -> 144..176)
                let w_gauss = n4 * 2 + n_diag;
                let geom_cov = ((w_gauss * 255 + 8) / 16).min(210) as u8;
                let tol_cov = edge_softness.map_or(0, |es| es[idx]);
                *dst_px = geom_cov.max(tol_cov);
            }
        }
    });
    out
}

// ============================================================================
// 1. Direct Rust Flood Fill (`refer-all`, `refer-active`, `refer-reference`)
// ============================================================================

pub fn flood_fill_document(
    doc: &mut Document,
    params: &FloodFillParams,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<FillOutcome, String> {
    let w = doc.dimensions.width as usize;
    let h = doc.dimensions.height as usize;
    if w == 0 || h == 0 || params.x < 0 || params.y < 0 || params.x >= w as i32 || params.y >= h as i32 {
        return Ok(FillOutcome {
            modified: false,
            layer_id: params
                .layer_id
                .clone()
                .or_else(|| doc.active_layer_id.clone())
                .unwrap_or_default(),
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let layer_id = resolve_target_layer_id(doc, params.layer_id.as_deref())?;
    let fill_rgba = parse_hex_rgba8(&params.color).unwrap_or([0, 0, 0, 255]);
    let full_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);

    // If active selection exists and seed is strictly outside it, no-op cleanly
    if let Some(ref sel) = doc.selection {
        if !sel.is_empty() && sel.read_rect(RectI32::new(params.x, params.y, 1, 1))[0] == 0 {
            return Ok(FillOutcome {
                modified: false,
                layer_id,
                dirty_rect: RectI32::empty(),
                filled_pixels: 0,
            });
        }
    }

    let ref_rgba = build_reference_rgba(doc, &layer_id, params.refer_mode, full_rect, scratch)?;
    let sx = params.x as usize;
    let sy = params.y as usize;
    let seed_off = (sy * w + sx) * 4;
    // Compare in premultiplied RGBA so hidden RGB behind alpha == 0 NEVER fractures fills!
    let seed_pm = premul_rgba8(
        ref_rgba[seed_off],
        ref_rgba[seed_off + 1],
        ref_rgba[seed_off + 2],
        ref_rgba[seed_off + 3],
    );
    let tol = params.tolerance as i32;
    let aa_band = (tol.max(24) * 2).clamp(32, 128);

    // Build binary barrier map (1 = differs from seed beyond premultiplied tolerance) AND
    // tolerance-graded edge softness (0..=235) for smooth boundary anti-aliasing!
    let mut barrier = vec![0u8; w * h];
    let mut edge_softness = if params.anti_alias {
        vec![0u8; w * h]
    } else {
        Vec::new()
    };
    if params.anti_alias {
        barrier
            .par_chunks_mut(w)
            .zip(edge_softness.par_chunks_mut(w))
            .enumerate()
            .for_each(|(y, (row, srow))| {
                let roff = y * w * 4;
                for x in 0..w {
                    let o = roff + x * 4;
                    let pm = premul_rgba8(
                        ref_rgba[o],
                        ref_rgba[o + 1],
                        ref_rgba[o + 2],
                        ref_rgba[o + 3],
                    );
                    let diff = premul_diff_linf(pm, seed_pm);
                    if diff > tol {
                        row[x] = 1;
                        let over = diff - tol;
                        if over < aa_band {
                            let t = 1.0 - (over as f32 / aa_band as f32);
                            let smooth_t = t * t * (3.0 - 2.0 * t);
                            srow[x] = (smooth_t * 235.0).round().clamp(0.0, 235.0) as u8;
                        }
                    }
                }
            });
    } else {
        barrier
            .par_chunks_mut(w)
            .enumerate()
            .for_each(|(y, row)| {
                let roff = y * w * 4;
                for (x, cell) in row.iter_mut().enumerate().take(w) {
                    let o = roff + x * 4;
                    let pm = premul_rgba8(
                        ref_rgba[o],
                        ref_rgba[o + 1],
                        ref_rgba[o + 2],
                        ref_rgba[o + 3],
                    );
                    if premul_diff_linf(pm, seed_pm) > tol {
                        *cell = 1;
                    }
                }
            });
    }

    let close_r = params.close_gap.min(20) as usize;
    let closed_barrier = if close_r > 0 {
        let mut cb = morph_close_box(&barrier, w, h, close_r.div_ceil(2));
        // Ensure seed point itself is never sealed off by close-gap
        cb[sy * w + sx] = 0;
        cb
    } else {
        barrier.clone()
    };

    // Fast horizontal scanline flood fill (zero recursion, cache-friendly!)
    let mut filled = vec![0u8; w * h];
    let mut stack: Vec<(usize, usize)> = Vec::with_capacity(4096);
    stack.push((sx, sy));

    while let Some((px, py)) = stack.pop() {
        let row = py * w;
        if filled[row + px] != 0 || closed_barrier[row + px] != 0 {
            continue;
        }
        let mut xl = px;
        while xl > 0 && filled[row + xl - 1] == 0 && closed_barrier[row + xl - 1] == 0 {
            xl -= 1;
        }
        let mut xr = px;
        while xr + 1 < w && filled[row + xr + 1] == 0 && closed_barrier[row + xr + 1] == 0 {
            xr += 1;
        }
        for x in xl..=xr {
            filled[row + x] = 1;
        }
        for ny in [py.checked_sub(1), (py + 1 < h).then_some(py + 1)]
            .into_iter()
            .flatten()
        {
            let nrow = ny * w;
            let mut in_span = false;
            for x in xl..=xr {
                let open = filled[nrow + x] == 0 && closed_barrier[nrow + x] == 0;
                if open && !in_span {
                    stack.push((x, ny));
                    in_span = true;
                } else if !open {
                    in_span = false;
                }
            }
        }
    }

    // V-tip recovery when closeGap is active: recover ONLY narrow interior wedge corners
    // completely walled in by original `barrier` pixels (touching ZERO open exterior pixels),
    // so bridged lineart gaps NEVER leak or protrude colored nubs outside the lineart!
    if close_r > 0 {
        let max_wedge_area = (close_r + 2) * (close_r + 2) * 8;
        let mut visited = vec![0u8; w * h];
        let mut comp: Vec<usize> = Vec::new();
        for y in 1..h.saturating_sub(1) {
            for x in 1..w.saturating_sub(1) {
                let seed_idx = y * w + x;
                if visited[seed_idx] != 0
                    || filled[seed_idx] != 0
                    || barrier[seed_idx] != 0
                    || closed_barrier[seed_idx] == 0
                {
                    continue;
                }
                let touches_filled = filled[seed_idx - 1] != 0
                    || filled[seed_idx + 1] != 0
                    || filled[seed_idx - w] != 0
                    || filled[seed_idx + w] != 0;
                if !touches_filled {
                    continue;
                }

                // Collect the entire connected pinched component `(barrier==0 && closed_barrier!=0)`
                comp.clear();
                visited[seed_idx] = 1;
                comp.push(seed_idx);
                let mut touches_exterior = false;
                let mut qh = 0usize;
                while qh < comp.len() {
                    let cur = comp[qh];
                    qh += 1;
                    let cx = cur % w;
                    let cy = cur / w;
                    if cx == 0 || cy == 0 || cx + 1 == w || cy + 1 == h {
                        touches_exterior = true;
                    }
                    // Check all 8 neighbors for any open exterior pixel (unfilled & unclosed)
                    let y0 = cy.saturating_sub(1);
                    let y1 = (cy + 1).min(h - 1);
                    let x0 = cx.saturating_sub(1);
                    let x1 = (cx + 1).min(w - 1);
                    for ny in y0..=y1 {
                        let nrow = ny * w;
                        for nx in x0..=x1 {
                            let ni = nrow + nx;
                            if ni == cur {
                                continue;
                            }
                            if filled[ni] == 0 && barrier[ni] == 0 && closed_barrier[ni] == 0 {
                                touches_exterior = true;
                            }
                        }
                    }
                    // Expand 4-connected pinched component
                    for ni in [
                        (cx > 0).then_some(cur.wrapping_sub(1)),
                        (cx + 1 < w).then_some(cur + 1),
                        (cy > 0).then_some(cur.wrapping_sub(w)),
                        (cy + 1 < h).then_some(cur + w),
                    ]
                    .into_iter()
                    .flatten()
                    {
                        if visited[ni] == 0
                            && filled[ni] == 0
                            && barrier[ni] == 0
                            && closed_barrier[ni] != 0
                        {
                            visited[ni] = 1;
                            comp.push(ni);
                        }
                    }
                }
                if !touches_exterior && comp.len() <= max_wedge_area {
                    for &idx in &comp {
                        filled[idx] = 1;
                    }
                }
            }
        }
    }

    // Centerline-guarded Area Scaling (-20..+20px)
    if params.area_scale != 0 {
        apply_area_scale(&mut filled, &barrier, None, w, h, params.area_scale);
    }

    let coverage = binary_mask_to_coverage(
        &filled,
        &barrier,
        if params.anti_alias {
            Some(&edge_softness)
        } else {
            None
        },
        w,
        h,
        params.anti_alias,
    );
    commit_fill_coverage_mask(
        doc,
        &layer_id,
        full_rect,
        &coverage,
        fill_rgba,
        params.opacity,
        "fill",
        "Flood Fill",
        scratch,
    )
}

// ============================================================================
// 2. Direct Rust Lasso Fill (4×4 Supersampled AA Scanline Polygon Fill)
// ============================================================================

fn rasterize_polygon_coverage(
    points: &[[f32; 2]],
    rect: RectI32,
    anti_alias: bool,
) -> Vec<u8> {
    let w = rect.width as usize;
    let h = rect.height as usize;
    let n = points.len();
    if w == 0 || h == 0 || n < 3 {
        return vec![0u8; w * h];
    }

    let sub_steps = if anti_alias { 4usize } else { 1usize };
    let mut out = vec![0u8; w * h];
    let ox = rect.x as f32;
    let oy = rect.y as f32;

    out.par_chunks_mut(w).enumerate().for_each(|(ry, row)| {
        let mut xs = Vec::with_capacity(32);
        let mut hits = vec![0u16; w];
        for sy in 0..sub_steps {
            let py = oy + ry as f32 + (sy as f32 + 0.5) / sub_steps as f32;
            xs.clear();
            let mut j = n - 1;
            for i in 0..n {
                let (x1, y1) = (points[j][0], points[j][1]);
                let (x2, y2) = (points[i][0], points[i][1]);
                if (y1 <= py && y2 > py) || (y2 <= py && y1 > py) {
                    let t = (py - y1) / (y2 - y1);
                    xs.push(x1 + t * (x2 - x1));
                }
                j = i;
            }
            xs.sort_by(|a, b| a.total_cmp(b));
            for pair in xs.as_chunks::<2>().0 {
                let x0 = pair[0] - ox;
                let x1 = pair[1] - ox;
                if x1 <= 0.0 || x0 >= w as f32 {
                    continue;
                }
                let ix0 = x0.floor().max(0.0) as usize;
                let ix1 = x1.ceil().min(w as f32) as usize;
                for (px, hit) in hits.iter_mut().enumerate().take(ix1).skip(ix0) {
                    if sub_steps == 1 {
                        let cx = px as f32 + 0.5;
                        if cx >= x0 && cx < x1 {
                            *hit += 1;
                        }
                    } else {
                        for sx in 0..4 {
                            let cx = px as f32 + (sx as f32 + 0.5) * 0.25;
                            if cx >= x0 && cx < x1 {
                                *hit += 1;
                            }
                        }
                    }
                }
            }
        }
        let denom = (sub_steps * sub_steps) as u32;
        for x in 0..w {
            if hits[x] > 0 {
                row[x] = ((u32::from(hits[x]) * 255 + denom / 2) / denom).min(255) as u8;
            }
        }
    });
    out
}

pub fn lasso_fill_document(
    doc: &mut Document,
    params: &LassoFillParams,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<FillOutcome, String> {
    if params.points.len() < 3 {
        return Ok(FillOutcome {
            modified: false,
            layer_id: params
                .layer_id
                .clone()
                .or_else(|| doc.active_layer_id.clone())
                .unwrap_or_default(),
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }
    let layer_id = resolve_target_layer_id(doc, params.layer_id.as_deref())?;
    let fill_rgba = parse_hex_rgba8(&params.color).unwrap_or([0, 0, 0, 255]);

    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for p in &params.points {
        min_x = min_x.min(p[0]);
        min_y = min_y.min(p[1]);
        max_x = max_x.max(p[0]);
        max_y = max_y.max(p[1]);
    }
    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let raw_rect = RectI32::new(
        min_x.floor() as i32 - 1,
        min_y.floor() as i32 - 1,
        ((max_x.ceil() - min_x.floor()) as i32 + 3).max(1) as u32,
        ((max_y.ceil() - min_y.floor()) as i32 + 3).max(1) as u32,
    );
    let work_rect = raw_rect.intersect(doc_rect);
    if work_rect.is_empty() {
        return Ok(FillOutcome {
            modified: false,
            layer_id,
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let coverage = rasterize_polygon_coverage(&params.points, work_rect, params.anti_alias);
    let label = if fill_rgba[3] == 0 {
        "Lasso Erase"
    } else {
        "Lasso Fill"
    };
    commit_fill_coverage_mask(
        doc,
        &layer_id,
        work_rect,
        &coverage,
        fill_rgba,
        params.opacity,
        "fill",
        label,
        scratch,
    )
}

// ============================================================================
// 3. Direct Rust Smart Line Fill: `enclose-and-fill` & `paint-unfilled`
// ============================================================================

/// Infers whether `doc` has a visible opaque solid Background layer that contributes to `refer_mode`.
fn infer_doc_background_rgb(
    doc: &Document,
    refer_mode: FillReferMode,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<[u8; 3]> {
    if refer_mode == FillReferMode::ReferActive {
        return None;
    }
    let bg_layer = doc.layers.iter().rev().find(|l| {
        Document::is_background_layer_id(&l.meta.id)
            && l.meta.layer_type.has_tiles()
            && doc.is_layer_effectively_visible(&l.meta.id)
            && doc.effective_opacity(&l.meta.id) > 0.95
    })?;
    if refer_mode == FillReferMode::ReferReference {
        let any_ref = doc.layers.iter().any(|l| {
            l.meta.layer_type.has_tiles()
                && doc.is_layer_effectively_visible(&l.meta.id)
                && is_layer_or_ancestor_reference(doc, l)
        });
        if any_ref && !is_layer_or_ancestor_reference(doc, bg_layer) {
            return None;
        }
    }
    // Sample a single representative pixel from the background layer
    let px = sample_layer_pixel_raw(bg_layer, 0, 0, scratch);
    if px[3] >= 245 {
        Some([px[0], px[1], px[2]])
    } else {
        None
    }
}

/// Detects lineart barrier pixels inside `ref_rgba` using document background / `work_rect` border
/// majority inference (never relying solely on corner pixel `(0, 0)`!), returning
/// `(barrier, edge_softness, ink)`, where `ink` is how much each pixel differs from the background.
#[allow(clippy::too_many_arguments)]
fn extract_lineart_barrier_with_softness(
    doc: &Document,
    refer_mode: FillReferMode,
    ref_rgba: &[u8],
    w: usize,
    h: usize,
    tolerance: u8,
    anti_alias: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let doc_bg_rgb = infer_doc_background_rgb(doc, refer_mode, scratch);
    let mut transparent_cnt = 0usize;
    let mut opaque_cnt = 0usize;
    let mut total_border = 0usize;
    let mut buckets: HashMap<u16, (u32, u64, u64, u64)> = HashMap::new();

    let mut visit_border = |x: usize, y: usize| {
        let o = (y * w + x) * 4;
        if o + 3 >= ref_rgba.len() {
            return;
        }
        total_border += 1;
        let a = ref_rgba[o + 3];
        if a < 24 {
            transparent_cnt += 1;
        } else if a >= 240 {
            opaque_cnt += 1;
            let r = ref_rgba[o];
            let g = ref_rgba[o + 1];
            let b = ref_rgba[o + 2];
            let key = ((u16::from(r >> 4)) << 8) | ((u16::from(g >> 4)) << 4) | u16::from(b >> 4);
            let e = buckets.entry(key).or_insert((0, 0, 0, 0));
            e.0 += 1;
            e.1 += u64::from(r);
            e.2 += u64::from(g);
            e.3 += u64::from(b);
        }
    };

    if w > 0 && h > 0 {
        for x in 0..w {
            visit_border(x, 0);
            if h > 1 {
                visit_border(x, h - 1);
            }
        }
        for y in 1..h.saturating_sub(1) {
            visit_border(0, y);
            if w > 1 {
                visit_border(w - 1, y);
            }
        }
    }

    let has_opaque_bg;
    let bg_pm: [i32; 4];

    if total_border == 0 {
        if let Some([br, bg, bb]) = doc_bg_rgb {
            has_opaque_bg = true;
            bg_pm = [i32::from(br), i32::from(bg), i32::from(bb), 255];
        } else {
            has_opaque_bg = false;
            bg_pm = [0, 0, 0, 0];
        }
    } else if transparent_cnt * 2 >= total_border
        || (doc_bg_rgb.is_none() && transparent_cnt >= opaque_cnt && transparent_cnt > 0)
    {
        has_opaque_bg = false;
        bg_pm = [0, 0, 0, 0];
    } else {
        has_opaque_bg = true;
        // Prefer document's true background color when it represents >= 25% of opaque border
        // (protects against partially painted borders around lineart), otherwise pick the
        // border's plurality color mode (supports enclosing inside an already-painted flat area!).
        let mut chosen: Option<[u8; 3]> = None;
        if let Some([br, bg, bb]) = doc_bg_rgb {
            let doc_key =
                ((u16::from(br >> 4)) << 8) | ((u16::from(bg >> 4)) << 4) | u16::from(bb >> 4);
            let doc_cnt = buckets.get(&doc_key).map_or(0, |v| v.0 as usize);
            if doc_cnt * 4 >= opaque_cnt.max(1) {
                chosen = Some([br, bg, bb]);
            }
        }
        let rgb = chosen.unwrap_or_else(|| {
            if let Some(&(cnt, sr, sg, sb)) = buckets.values().max_by_key(|v| v.0) {
                let c = u64::from(cnt.max(1));
                [
                    ((sr + c / 2) / c).min(255) as u8,
                    ((sg + c / 2) / c).min(255) as u8,
                    ((sb + c / 2) / c).min(255) as u8,
                ]
            } else {
                doc_bg_rgb.unwrap_or([255, 255, 255])
            }
        });
        bg_pm = [i32::from(rgb[0]), i32::from(rgb[1]), i32::from(rgb[2]), 255];
    }

    let tol = (tolerance as i32).max(16);
    let alpha_thresh = (255 - tol).min(36);
    let aa_band = (tol.max(24) * 2).clamp(32, 128);

    let mut barrier = vec![0u8; w * h];
    let mut softness = if anti_alias { vec![0u8; w * h] } else { Vec::new() };

    if anti_alias {
        barrier
            .par_chunks_mut(w)
            .zip(softness.par_chunks_mut(w))
            .enumerate()
            .for_each(|(y, (row, srow))| {
                let roff = y * w * 4;
                for x in 0..w {
                    let o = roff + x * 4;
                    if has_opaque_bg {
                        let pm = premul_rgba8(
                            ref_rgba[o],
                            ref_rgba[o + 1],
                            ref_rgba[o + 2],
                            ref_rgba[o + 3],
                        );
                        let diff = premul_diff_linf(pm, bg_pm);
                        if diff > tol {
                            row[x] = 1;
                            let over = diff - tol;
                            if over < aa_band {
                                let t = 1.0 - (over as f32 / aa_band as f32);
                                let st = t * t * (3.0 - 2.0 * t);
                                srow[x] = (st * 235.0).round().clamp(0.0, 235.0) as u8;
                            }
                        }
                    } else {
                        let a = ref_rgba[o + 3] as i32;
                        if a > alpha_thresh {
                            row[x] = 1;
                            let over = a - alpha_thresh;
                            if over < aa_band {
                                let t = 1.0 - (over as f32 / aa_band as f32);
                                let st = t * t * (3.0 - 2.0 * t);
                                srow[x] = (st * 235.0).round().clamp(0.0, 235.0) as u8;
                            }
                        }
                    }
                }
            });
    } else {
        barrier
            .par_chunks_mut(w)
            .enumerate()
            .for_each(|(y, row)| {
                let roff = y * w * 4;
                for (x, cell) in row.iter_mut().enumerate().take(w) {
                    let o = roff + x * 4;
                    if has_opaque_bg {
                        let pm = premul_rgba8(
                            ref_rgba[o],
                            ref_rgba[o + 1],
                            ref_rgba[o + 2],
                            ref_rgba[o + 3],
                        );
                        if premul_diff_linf(pm, bg_pm) > tol {
                            *cell = 1;
                        }
                    } else if ref_rgba[o + 3] as i32 > alpha_thresh {
                        *cell = 1;
                    }
                }
            });
    }
    let ink = ref_rgba
        .par_chunks_exact(4)
        .map(|p| {
            if has_opaque_bg {
                premul_diff_linf(premul_rgba8(p[0], p[1], p[2], p[3]), bg_pm).min(255) as u8
            } else {
                p[3]
            }
        })
        .collect();
    (barrier, softness, ink)
}

/// What is drawn on the target layer and below it, which a fill on that layer would cover.
pub(super) fn colors_under_fill(
    doc: &Document,
    layer_id: &str,
    rect: RectI32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let top = doc
        .layer_index(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
    // Lines below a Multiply layer show through it, only its own ones can be painted over
    let see_through = matches!(
        doc.layers[top].meta.blend_mode,
        BlendMode::Multiply | BlendMode::Darken | BlendMode::LinearBurn | BlendMode::ColorBurn
    );
    if see_through {
        build_reference_rgba(doc, layer_id, FillReferMode::ReferActive, rect, scratch)
    } else {
        composite_document_rect_rgba(doc, rect, CompositeLayerFilter::UpToLayer(top), scratch)
    }
}

/// Clears `ink` where the line itself is under the fill: painting its soft rim would eat into it.
fn keep_covered_rims(ink: &mut [u8], ref_rgba: &[u8], under: &[u8]) {
    let over_white = |p: &[u8]| {
        let a = i32::from(p[3]);
        [0, 1, 2].map(|c| (i32::from(p[c]) * a + 255 * (255 - a)) / 255)
    };
    ink.par_iter_mut()
        .zip(ref_rgba.par_chunks_exact(4))
        .zip(under.par_chunks_exact(4))
        .for_each(|((ink, line), under)| {
            let (line, under) = (over_white(line), over_white(under));
            let diff = (0..3).map(|c| (line[c] - under[c]).abs()).max().unwrap_or(0);
            if diff <= (i32::from(*ink) / 2).min(48) {
                *ink = 0;
            }
        });
}

/// Smart Line Fill — **Enclose & Fill**:
/// Traces user's lasso enclosure around lineart, bridges gaps up to `close_gap` (0..40px) with
/// isotropic box + 45° diamond closing, floods outside from the lasso boundary, and fills all
/// fully-enclosed interior regions (optionally restricting to `unfilled-only` pixels on the target layer)!
pub fn enclose_and_fill_document(
    doc: &mut Document,
    params: &EncloseFillParams,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<FillOutcome, String> {
    if params.points.len() < 3 {
        return Ok(FillOutcome {
            modified: false,
            layer_id: params
                .layer_id
                .clone()
                .or_else(|| doc.active_layer_id.clone())
                .unwrap_or_default(),
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let layer_id = resolve_target_layer_id(doc, params.layer_id.as_deref())?;
    let fill_rgba = parse_hex_rgba8(&params.color).unwrap_or([0, 0, 0, 255]);
    let pad = (params.close_gap.min(40) as i32) + params.area_scale.abs().min(20) + 8;

    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for p in &params.points {
        min_x = min_x.min(p[0]);
        min_y = min_y.min(p[1]);
        max_x = max_x.max(p[0]);
        max_y = max_y.max(p[1]);
    }
    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let work_rect = RectI32::new(
        min_x.floor() as i32 - pad,
        min_y.floor() as i32 - pad,
        ((max_x.ceil() - min_x.floor()) as i32 + pad * 2 + 2).max(1) as u32,
        ((max_y.ceil() - min_y.floor()) as i32 + pad * 2 + 2).max(1) as u32,
    )
    .intersect(doc_rect);
    if work_rect.is_empty() {
        return Ok(FillOutcome {
            modified: false,
            layer_id,
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let w = work_rect.width as usize;
    let h = work_rect.height as usize;
    let poly_cov = rasterize_polygon_coverage(&params.points, work_rect, false);
    let ref_rgba = build_reference_rgba(doc, &layer_id, params.refer_mode, work_rect, scratch)?;
    let (barrier, edge_softness, mut ink) = extract_lineart_barrier_with_softness(
        doc,
        params.refer_mode,
        &ref_rgba,
        w,
        h,
        params.tolerance,
        params.anti_alias,
        scratch,
    );
    keep_covered_rims(
        &mut ink,
        &ref_rgba,
        &colors_under_fill(doc, &layer_id, work_rect, scratch)?,
    );

    // Everything outside the user's lasso is outside, and what it reaches between the lines
    let on_border = |i: usize| i < w || i >= w * (h - 1) || i % w == 0 || i % w == w - 1;
    let gap = params.close_gap.min(40) as usize;
    let exterior = find_exterior(&barrier, w, h, gap, |i| poly_cov[i] == 0 || on_border(i));

    // Any pixel strictly inside the lasso that is NOT exterior and NOT barrier is an enclosed pocket!
    let mut filled = vec![0u8; w * h];
    for i in 0..(w * h) {
        if poly_cov[i] != 0 && exterior[i] == 0 && barrier[i] == 0 {
            filled[i] = 1;
        }
    }

    // Optional `unfilled-only` target mode: skip pixels already painted on target layer
    if params.enclose_target == EncloseTarget::UnfilledOnly {
        let active_rgba = doc
            .layer(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?
            .grid
            .read_rgba8_rect(work_rect, false, scratch)?;
        for i in 0..(w * h) {
            if filled[i] != 0 && active_rgba[i * 4 + 3] > 24 {
                filled[i] = 0;
            }
        }
    }

    apply_area_scale(&mut filled, &barrier, Some(&ink), w, h, params.area_scale);

    let coverage = binary_mask_to_coverage(
        &filled,
        &barrier,
        if params.anti_alias {
            Some(&edge_softness)
        } else {
            None
        },
        w,
        h,
        params.anti_alias,
    );
    commit_fill_coverage_mask(
        doc,
        &layer_id,
        work_rect,
        &coverage,
        fill_rgba,
        params.opacity,
        "fill",
        "Enclose & Fill",
        scratch,
    )
}

/// Smart Line Fill — **Paint Unfilled Areas**:
/// Traces a circular brush path along `params.points`, detects every enclosed transparent pocket
/// touched by the brush footprint (respecting lineart + `close_gap` + `area_scale`), and fills
/// only those enclosed pockets without ever leaking outside the artwork!
pub fn paint_unfilled_document(
    doc: &mut Document,
    params: &PaintUnfilledParams,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<FillOutcome, String> {
    if params.points.is_empty() {
        return Ok(FillOutcome {
            modified: false,
            layer_id: params
                .layer_id
                .clone()
                .or_else(|| doc.active_layer_id.clone())
                .unwrap_or_default(),
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let layer_id = resolve_target_layer_id(doc, params.layer_id.as_deref())?;
    let fill_rgba = parse_hex_rgba8(&params.color).unwrap_or([0, 0, 0, 255]);
    let radius = params.brush_radius.clamp(2.0, 256.0);
    let pad = radius.ceil() as i32 + (params.close_gap.min(40) as i32) + 24;

    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for p in &params.points {
        min_x = min_x.min(p[0]);
        min_y = min_y.min(p[1]);
        max_x = max_x.max(p[0]);
        max_y = max_y.max(p[1]);
    }
    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let work_rect = RectI32::new(
        min_x.floor() as i32 - pad,
        min_y.floor() as i32 - pad,
        ((max_x.ceil() - min_x.floor()) as i32 + pad * 2 + 2).max(1) as u32,
        ((max_y.ceil() - min_y.floor()) as i32 + pad * 2 + 2).max(1) as u32,
    )
    .intersect(doc_rect);
    if work_rect.is_empty() {
        return Ok(FillOutcome {
            modified: false,
            layer_id,
            dirty_rect: RectI32::empty(),
            filled_pixels: 0,
        });
    }

    let w = work_rect.width as usize;
    let h = work_rect.height as usize;

    // Rasterize brush stroke capsule footprint inside `work_rect`
    let mut brush_mask = vec![0u8; w * h];
    let r2 = radius * radius;
    let ox = work_rect.x as f32;
    let oy = work_rect.y as f32;
    let seg_count = params.points.len().saturating_sub(1).max(1);
    brush_mask
        .par_chunks_mut(w)
        .enumerate()
        .for_each(|(ry, row)| {
            let py = oy + ry as f32 + 0.5;
            for (rx, cell) in row.iter_mut().enumerate().take(w) {
                let px = ox + rx as f32 + 0.5;
                let mut inside = false;
                if params.points.len() == 1 {
                    let dx = px - params.points[0][0];
                    let dy = py - params.points[0][1];
                    inside = dx * dx + dy * dy <= r2;
                } else {
                    for s in 0..seg_count {
                        let a = params.points[s];
                        let b = params.points[s + 1];
                        let abx = b[0] - a[0];
                        let aby = b[1] - a[1];
                        let ab2 = abx * abx + aby * aby;
                        let t = if ab2 > 1e-4 {
                            (((px - a[0]) * abx + (py - a[1]) * aby) / ab2).clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        let dx = px - (a[0] + abx * t);
                        let dy = py - (a[1] + aby * t);
                        if dx * dx + dy * dy <= r2 {
                            inside = true;
                            break;
                        }
                    }
                }
                if inside {
                    *cell = 1;
                }
            }
        });

    let ref_rgba = build_reference_rgba(doc, &layer_id, params.refer_mode, work_rect, scratch)?;
    let active_rgba = doc
        .layer(&layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?
        .grid
        .read_rgba8_rect(work_rect, false, scratch)?;

    // Barrier = reference lineart OR already-painted target layer pixels
    let (mut barrier, edge_softness, mut ink) = extract_lineart_barrier_with_softness(
        doc,
        params.refer_mode,
        &ref_rgba,
        w,
        h,
        params.tolerance,
        params.anti_alias,
        scratch,
    );
    keep_covered_rims(
        &mut ink,
        &ref_rgba,
        &colors_under_fill(doc, &layer_id, work_rect, scratch)?,
    );
    for i in 0..(w * h) {
        if active_rgba[i * 4 + 3] > 24 {
            barrier[i] = 1;
            ink[i] = 0;
        }
    }

    // Everything that is open to the border of `work_rect` is outside
    let on_border = |i: usize| i < w || i >= w * (h - 1) || i % w == 0 || i % w == w - 1;
    let gap = params.close_gap.min(40) as usize;
    let exterior = find_exterior(&barrier, w, h, gap, on_border);

    // Flood every enclosed non-exterior pocket touched by `brush_mask`!
    let mut filled = vec![0u8; w * h];
    let mut fq: Vec<usize> = Vec::new();
    for i in 0..(w * h) {
        if brush_mask[i] != 0 && exterior[i] == 0 && barrier[i] == 0 && filled[i] == 0 {
            filled[i] = 1;
            fq.push(i);
        }
    }
    let mut fhead = 0usize;
    while fhead < fq.len() {
        let cur = fq[fhead];
        fhead += 1;
        let cx = cur % w;
        let cy = cur / w;
        for ni in [
            (cx > 0).then_some(cur.wrapping_sub(1)),
            (cx + 1 < w).then_some(cur + 1),
            (cy > 0).then_some(cur.wrapping_sub(w)),
            (cy + 1 < h).then_some(cur + w),
        ]
        .into_iter()
        .flatten()
        {
            if filled[ni] == 0 && exterior[ni] == 0 && barrier[ni] == 0 {
                filled[ni] = 1;
                fq.push(ni);
            }
        }
    }

    apply_area_scale(&mut filled, &barrier, Some(&ink), w, h, params.area_scale);

    let coverage = binary_mask_to_coverage(
        &filled,
        &barrier,
        if params.anti_alias {
            Some(&edge_softness)
        } else {
            None
        },
        w,
        h,
        params.anti_alias,
    );
    commit_fill_coverage_mask(
        doc,
        &layer_id,
        work_rect,
        &coverage,
        fill_rgba,
        params.opacity,
        "fill",
        "Paint Unfilled Areas",
        scratch,
    )
}

// ============================================================================
// 4. Instant Native Eyedropper / Pipette (<0.1 ms O(1) Sparse Tile Sampling)
// ============================================================================

/// Samples a single raw pixel from a `LayerNode` in O(1) without allocating a rectangle.
fn sample_layer_pixel_raw(
    layer: &LayerNode,
    x: i32,
    y: i32,
    scratch: Option<&dyn ScratchBackend>,
) -> [u8; 4] {
    let coord = crate::tiles::TileCoord::new(pixel_to_tile_coord(x, 0), pixel_to_tile_coord(y, 0));
    let Some(tile) = layer.grid.tiles.get(&coord) else {
        return [0, 0, 0, 0];
    };
    let lx = (x - coord.tx * TILE_SIZE_I32) as usize;
    let ly = (y - coord.ty * TILE_SIZE_I32) as usize;
    match &tile.storage {
        crate::tiles::TileStorage::SolidColor { rgba8, .. } => *rgba8,
        crate::tiles::TileStorage::Raw(buf) => match tile.format {
            crate::tiles::TileFormat::Monochrome1Bit => {
                let bit = ly * TILE_SIZE + lx;
                let byte_idx = bit >> 3;
                let on = byte_idx < buf.len() && (buf[byte_idx] & (0x80 >> (bit & 7))) != 0;
                if on {
                    [0, 0, 0, 255]
                } else {
                    [0, 0, 0, 0]
                }
            }
            crate::tiles::TileFormat::Grayscale8Bit => {
                let off = ly * TILE_SIZE + lx;
                let v = buf.get(off).copied().unwrap_or(0);
                if v == 0 {
                    [0, 0, 0, 0]
                } else {
                    [v, v, v, 255]
                }
            }
            crate::tiles::TileFormat::Color32Bit => {
                let off = (ly * TILE_SIZE + lx) * 4;
                if off + 3 < buf.len() {
                    [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]
                } else {
                    [0, 0, 0, 0]
                }
            }
            _ => {
                if let Ok(rgba) = tile.to_rgba8(scratch, false) {
                    let off = (ly * TILE_SIZE + lx) * 4;
                    if off + 3 < rgba.len() {
                        [rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3]]
                    } else {
                        [0, 0, 0, 0]
                    }
                } else {
                    [0, 0, 0, 0]
                }
            }
        },
        _ => {
            if let Ok(rgba) = tile.to_rgba8(scratch, false) {
                let off = (ly * TILE_SIZE + lx) * 4;
                if off + 3 < rgba.len() {
                    [rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3]]
                } else {
                    [0, 0, 0, 0]
                }
            } else {
                [0, 0, 0, 0]
            }
        }
    }
}

/// Samples a single 8-bit mask value for `layer` at `(x, y)` in O(1) (`255` if unmasked).
#[inline]
fn sample_layer_mask_pixel(
    layer: &LayerNode,
    x: i32,
    y: i32,
    scratch: Option<&dyn ScratchBackend>,
) -> u8 {
    if !layer.grid.has_mask || !layer.meta.mask_enabled.unwrap_or(true) {
        return 255;
    }
    let coord = crate::tiles::TileCoord::new(pixel_to_tile_coord(x, 0), pixel_to_tile_coord(y, 0));
    let lx = (x - coord.tx * TILE_SIZE_I32) as usize;
    let ly = (y - coord.ty * TILE_SIZE_I32) as usize;
    match layer.grid.mask_tiles.get(&coord) {
        Some(mt) => match &mt.storage {
            crate::tiles::TileStorage::SolidColor { rgba8, .. } => rgba8[0],
            crate::tiles::TileStorage::Raw(buf) => buf[ly * TILE_SIZE + lx],
            _ => mt
                .materialize_raw(scratch)
                .map(|b| b[ly * TILE_SIZE + lx])
                .unwrap_or(layer.grid.mask_default_value),
        },
        None => layer.grid.mask_default_value,
    }
}

/// Samples the combined mask alpha (`0..=255`) for `layer` and optionally all ancestor folders.
#[inline]
fn sample_combined_mask_pixel(
    doc: &Document,
    layer: &LayerNode,
    x: i32,
    y: i32,
    include_ancestors: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> u8 {
    let mut m = sample_layer_mask_pixel(layer, x, y, scratch);
    if !include_ancestors || m == 0 {
        return m;
    }
    let mut cur = layer.meta.parent_id.as_deref();
    let mut depth = 0usize;
    while let Some(pid) = cur {
        if depth > 64 || m == 0 {
            break;
        }
        depth += 1;
        let Some(pnode) = doc.layer(pid) else {
            break;
        };
        let pm = sample_layer_mask_pixel(pnode, x, y, scratch);
        if pm < 255 {
            m = ((u32::from(m) * u32::from(pm) + 127) / 255) as u8;
        }
        cur = pnode.meta.parent_id.as_deref();
    }
    m
}

/// Samples a single pixel from `layer` honoring `ExpressionColor`, Layer Color tint,
/// layer mask, and optional ancestor folder masks in O(1) without heap allocation.
fn sample_layer_pixel_effective(
    doc: &Document,
    layer: &LayerNode,
    x: i32,
    y: i32,
    include_ancestors: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> [u8; 4] {
    let raw = sample_layer_pixel_raw(layer, x, y, scratch);
    if raw[3] == 0 {
        return [0, 0, 0, 0];
    }
    let tint = compositor_cpu::extract_layer_tint(layer);
    let mut px = apply_expression_and_tint_pixel(raw, layer, tint);
    if px[3] > 0 {
        let m = sample_combined_mask_pixel(doc, layer, x, y, include_ancestors, scratch);
        if m < 255 {
            px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
        }
    }
    px
}

/// Zero-allocation O(layers) 1×1 stack-exact document pixel sampler (<10 µs on 4K docs!)
/// honoring `doc.effective_opacity`, clipping groups (`source-atop`), adjustment layers,
/// layer/ancestor masks, `ExpressionColor`, and Layer Color tint.
fn sample_document_pixel_composited(
    doc: &Document,
    x: i32,
    y: i32,
    scratch: Option<&dyn ScratchBackend>,
) -> [u8; 4] {
    let mut acc = [0u8; 4];
    let mut pending_unit: Option<([u8; 4], f32, BlendMode, Option<&str>)> = None;

    for (idx, layer) in doc.layers.iter().enumerate().rev() {
        if layer.meta.layer_type.is_folder_like() {
            continue;
        }
        let is_clipped = layer.meta.clipped.unwrap_or(false);
        if !is_clipped {
            if let Some((unit_px, unit_op, unit_bm, _)) = pending_unit.take() {
                if unit_px[3] > 0 {
                    compositor_cpu::blend_rgba8_over(&mut acc, &unit_px, unit_op, unit_bm);
                }
            }
            if !doc.is_layer_effectively_visible(&layer.meta.id) {
                continue;
            }
            let eff_op = doc.effective_opacity(&layer.meta.id);
            if eff_op <= 0.001 {
                continue;
            }
            if layer.meta.layer_type == LayerType::Adjustment {
                if acc[3] > 0 {
                    if let Some(adj) = compositor_cpu::CompiledAdjustment::from_meta(&layer.meta) {
                        let m = sample_combined_mask_pixel(doc, layer, x, y, true, scratch);
                        let mask_arr = [m];
                        adj.apply_to_tile(
                            &mut acc,
                            eff_op,
                            layer.meta.blend_mode,
                            Some(&mask_arr),
                            None,
                        );
                    }
                }
            } else if layer.meta.layer_type.has_tiles() {
                let src = sample_layer_pixel_effective(doc, layer, x, y, true, scratch);
                if has_clipped_followers(doc, idx) {
                    // Preserve clipping unit even if `src[3] == 0` so clipped layers above see
                    // base alpha == 0 and stay strictly hidden (never leaking onto background!).
                    pending_unit = Some((
                        src,
                        eff_op,
                        layer.meta.blend_mode,
                        layer.meta.parent_id.as_deref(),
                    ));
                } else if src[3] > 0 {
                    compositor_cpu::blend_rgba8_over(&mut acc, &src, eff_op, layer.meta.blend_mode);
                }
            }
        } else {
            let Some((ref mut unit_px, _, _, unit_parent)) = pending_unit else {
                continue;
            };
            if unit_parent != layer.meta.parent_id.as_deref() || unit_px[3] == 0 {
                continue;
            }
            if !doc.is_layer_effectively_visible(&layer.meta.id) {
                continue;
            }
            let rel_op = layer.meta.opacity.clamp(0.0, 1.0);
            if rel_op <= 0.001 {
                continue;
            }
            if layer.meta.layer_type == LayerType::Adjustment {
                if let Some(adj) = compositor_cpu::CompiledAdjustment::from_meta(&layer.meta) {
                    let m = sample_layer_mask_pixel(layer, x, y, scratch);
                    let mask_arr = [m];
                    adj.apply_to_tile(
                        unit_px,
                        rel_op,
                        layer.meta.blend_mode,
                        Some(&mask_arr),
                        None,
                    );
                }
            } else if layer.meta.layer_type.has_tiles() {
                let src = sample_layer_pixel_effective(doc, layer, x, y, false, scratch);
                if src[3] > 0 {
                    compositor_cpu::blend_rgba8_atop(unit_px, &src, rel_op, layer.meta.blend_mode);
                }
            }
        }
    }

    if let Some((unit_px, unit_op, unit_bm, _)) = pending_unit.take() {
        if unit_px[3] > 0 {
            compositor_cpu::blend_rgba8_over(&mut acc, &unit_px, unit_op, unit_bm);
        }
    }

    acc
}

/// Normalized 1D binomial (discrete Gaussian) weights of length `2*r + 1` (`r <= 16`).
/// Exact parity property: even and odd indices sum identically to `0.5`, guaranteeing
/// an exact 50/50 mix on 1px checkerboards and screentones at every radius `r >= 1`!
fn binomial_weights_1d(r: u32) -> Vec<f64> {
    let n = (r as usize) * 2;
    let mut row = vec![1.0f64; n + 1];
    let mut c = 1.0f64;
    for (k, slot) in row.iter_mut().enumerate() {
        *slot = c;
        if k < n {
            c = c * ((n - k) as f64) / ((k + 1) as f64);
        }
    }
    let scale = 1.0 / (2.0f64).powi(n as i32);
    for v in &mut row {
        *v *= scale;
    }
    row
}

/// Instant native Eyedropper (<0.1 ms) sampling either the active layer (`sample_all_layers = false`)
/// or the full composited visible layer stack (`sample_all_layers = true`) at document pixel `(x, y)`!
pub fn pick_color_document(
    doc: &Document,
    x: i32,
    y: i32,
    sample_all_layers: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> PickedColorDto {
    pick_color_document_for_layer_with_radius(doc, x, y, sample_all_layers, None, 0, scratch)
}

/// Like [`pick_color_document`], honoring an explicit `layer_id` when `sample_all_layers` is `false`.
pub fn pick_color_document_for_layer(
    doc: &Document,
    x: i32,
    y: i32,
    sample_all_layers: bool,
    layer_id: Option<&str>,
    scratch: Option<&dyn ScratchBackend>,
) -> PickedColorDto {
    pick_color_document_for_layer_with_radius(doc, x, y, sample_all_layers, layer_id, 0, scratch)
}

/// Full-featured native Eyedropper supporting configurable area-average radius `sample_radius`
/// (`0` = 1×1, `1` = 3×3, `2` = 5×5, `5` = 11×11, clamped to `0..=16`), honoring
/// `doc.effective_opacity`, clipping masks, adjustment layers, masks, `ExpressionColor`, and
/// Layer Color tint.
pub fn pick_color_document_for_layer_with_radius(
    doc: &Document,
    x: i32,
    y: i32,
    sample_all_layers: bool,
    layer_id: Option<&str>,
    sample_radius: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> PickedColorDto {
    let radius = sample_radius.min(16);
    let px = if x < 0
        || y < 0
        || x >= doc.dimensions.width as i32
        || y >= doc.dimensions.height as i32
    {
        [0, 0, 0, 0]
    } else if radius == 0 {
        if !sample_all_layers {
            let target = layer_id
                .and_then(|lid| doc.layer(lid))
                .or_else(|| doc.active_layer());
            target
                .map(|l| sample_layer_pixel_effective(doc, l, x, y, false, scratch))
                .unwrap_or([0, 0, 0, 0])
        } else {
            let acc = sample_document_pixel_composited(doc, x, y, scratch);
            if acc[3] == 0 {
                [255, 255, 255, 0]
            } else {
                acc
            }
        }
    } else {
        let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
        let r_i = radius as i32;
        let sample_rect = RectI32::new(x - r_i, y - r_i, radius * 2 + 1, radius * 2 + 1)
            .intersect(doc_rect);
        if sample_rect.is_empty() {
            [0, 0, 0, 0]
        } else {
            let patch = if sample_all_layers {
                composite_document_rect_rgba(
                    doc,
                    sample_rect,
                    CompositeLayerFilter::AllVisible,
                    scratch,
                )
                .unwrap_or_default()
            } else {
                let target = layer_id
                    .and_then(|lid| doc.layer(lid))
                    .or_else(|| doc.active_layer());
                if let Some(l) = target {
                    let mut src = l
                        .grid
                        .read_rgba8_rect(sample_rect, false, scratch)
                        .unwrap_or_default();
                    apply_expression_and_tint_rect(&mut src, l);
                    let _ = apply_layer_mask_to_rgba(l, sample_rect, &mut src, scratch);
                    src
                } else {
                    Vec::new()
                }
            };

            let w1d = binomial_weights_1d(radius);
            let sw = sample_rect.width as usize;
            let sh = sample_rect.height as usize;
            let mut sum_pr = 0.0f64;
            let mut sum_pg = 0.0f64;
            let mut sum_pb = 0.0f64;
            let mut sum_a = 0.0f64;
            let mut sum_w = 0.0f64;

            if patch.len() == sw * sh * 4 {
                for py in 0..sh {
                    let dy = (sample_rect.y + py as i32) - y;
                    let wy = w1d[(dy + r_i) as usize];
                    for px_i in 0..sw {
                        let dx = (sample_rect.x + px_i as i32) - x;
                        let w = wy * w1d[(dx + r_i) as usize];
                        let o = (py * sw + px_i) * 4;
                        let a = patch[o + 3] as f64 / 255.0;
                        sum_pr += (patch[o] as f64 / 255.0) * a * w;
                        sum_pg += (patch[o + 1] as f64 / 255.0) * a * w;
                        sum_pb += (patch[o + 2] as f64 / 255.0) * a * w;
                        sum_a += a * w;
                        sum_w += w;
                    }
                }
            }

            if sum_a <= 1e-6 || sum_w <= 1e-9 {
                if sample_all_layers {
                    [255, 255, 255, 0]
                } else {
                    [0, 0, 0, 0]
                }
            } else {
                [
                    ((sum_pr / sum_a) * 255.0).round().clamp(0.0, 255.0) as u8,
                    ((sum_pg / sum_a) * 255.0).round().clamp(0.0, 255.0) as u8,
                    ((sum_pb / sum_a) * 255.0).round().clamp(0.0, 255.0) as u8,
                    ((sum_a / sum_w) * 255.0).round().clamp(0.0, 255.0) as u8,
                ]
            }
        }
    };

    PickedColorDto {
        r: px[0],
        g: px[1],
        b: px[2],
        a: px[3],
        hex: format!("#{:02x}{:02x}{:02x}", px[0], px[1], px[2]),
    }
}
