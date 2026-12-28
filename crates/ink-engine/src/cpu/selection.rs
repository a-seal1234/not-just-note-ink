//! CPU selection overlay: floating selection pixels + animated display-resolution
//! marching ants for the CPU compatibility backend.
//!
//! Mirrors `crate::selection::gpu_ants::GpuSelectionOverlay` (4-neighbor viewport-space
//! edge detection, 18 Hz quantized diagonal black/white stripes, and floating RGBA preview)
//! while keeping idle animation ticks sub-millisecond by caching the projected edge list
//! until the selection mask, floating shift, camera, or viewport size changes.

use super::stroke::CpuStroke;
use super::viewport::{CpuViewParams, PxRect, SampleQuality, ViewMapping};
use crate::document::Document;
use crate::selection::{FloatingSelection, GpuSelectionOverlay, SparseSelectionMask};
use crate::tiles::{TileCoord, TileStorage, TILE_SIZE};
use crate::types::CameraState;
use rayon::prelude::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct MaskCacheKey {
    doc_id_hash: u64,
    mask_version: u64,
    doc_width: u32,
    doc_height: u32,
    default_value: u8,
    shift_x_bits: u32,
    shift_y_bits: u32,
    vp_w: u32,
    vp_h: u32,
    camera_sig: u64,
    live_stroke_version: u64,
    live_stroke_erase: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FloatingDrawKey {
    doc_id_hash: u64,
    version: u64,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    vp_w: u32,
    vp_h: u32,
    camera_sig: u64,
    quality: SampleQuality,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AntsDrawKey {
    mask_key: MaskCacheKey,
    ants_step: u64,
    dpr_bits: u32,
}

#[inline]
fn f32_bits_norm(v: f32) -> u32 {
    if v == 0.0 {
        0
    } else {
        v.to_bits()
    }
}

#[inline]
fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01B3);
    }
    h
}

#[inline]
fn hash_camera(camera: &CameraState, dpr: f32) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mix = |h: &mut u64, v: u32| {
        *h ^= u64::from(v);
        *h = h.wrapping_mul(0x0000_0100_0000_01B3);
    };
    mix(&mut h, f32_bits_norm(camera.pan_x));
    mix(&mut h, f32_bits_norm(camera.pan_y));
    mix(&mut h, f32_bits_norm(camera.zoom));
    mix(&mut h, f32_bits_norm(camera.rotation));
    mix(
        &mut h,
        u32::from(camera.flip_x) | (u32::from(camera.flip_y) << 1),
    );
    mix(&mut h, f32_bits_norm(dpr));
    h
}

/// Fast, lock-free view of the sparse selection tiles overlapping the current viewport.
enum SelTileSlice<'a> {
    Solid(u8),
    Raw(&'a [u8]),
    Owned(Vec<u8>),
}

struct SelTileGrid<'a> {
    tx0: i32,
    ty0: i32,
    cols: i32,
    rows: i32,
    default_alpha: u8,
    tiles: Vec<SelTileSlice<'a>>,
    live_tiles: Vec<Option<&'a [u16]>>,
    live_erase: bool,
}

impl<'a> SelTileGrid<'a> {
    #[allow(clippy::too_many_arguments)]
    fn build(
        mask: Option<&'a SparseSelectionMask>,
        live_stroke: Option<&'a CpuStroke>,
        doc_width: u32,
        doc_height: u32,
        mapping: &ViewMapping,
        proj_rect: PxRect,
        shift_x: f32,
        shift_y: f32,
    ) -> Self {
        let default_alpha = mask.map_or(0, |m| m.default_value);
        let live_erase = live_stroke.is_some_and(CpuStroke::is_selection_erase);
        let corners = [
            mapping.phys_to_doc(proj_rect.x0 as f32, proj_rect.y0 as f32),
            mapping.phys_to_doc(proj_rect.x1 as f32, proj_rect.y0 as f32),
            mapping.phys_to_doc(proj_rect.x0 as f32, proj_rect.y1 as f32),
            mapping.phys_to_doc(proj_rect.x1 as f32, proj_rect.y1 as f32),
        ];
        let mut min_x = f32::MAX;
        let mut min_y = f32::MAX;
        let mut max_x = f32::MIN;
        let mut max_y = f32::MIN;
        for (x, y) in corners {
            let sx = x - shift_x;
            let sy = y - shift_y;
            min_x = min_x.min(sx);
            min_y = min_y.min(sy);
            max_x = max_x.max(sx);
            max_y = max_y.max(sy);
        }
        let doc_w = doc_width as f32;
        let doc_h = doc_height as f32;
        let min_x = min_x.floor().max(0.0);
        let min_y = min_y.floor().max(0.0);
        let max_x = max_x.ceil().min(doc_w);
        let max_y = max_y.ceil().min(doc_h);
        if !(max_x > min_x && max_y > min_y) {
            return Self {
                tx0: 0,
                ty0: 0,
                cols: 0,
                rows: 0,
                default_alpha,
                tiles: Vec::new(),
                live_tiles: Vec::new(),
                live_erase,
            };
        }
        let ts = TILE_SIZE as f32;
        let tx0 = (min_x / ts).floor() as i32;
        let ty0 = (min_y / ts).floor() as i32;
        let tx1 = ((max_x / ts).ceil() as i32).max(tx0 + 1);
        let ty1 = ((max_y / ts).ceil() as i32).max(ty0 + 1);
        let cols = tx1 - tx0;
        let rows = ty1 - ty0;
        let count = (cols * rows) as usize;
        let mut tiles = Vec::with_capacity(count);
        let mut live_tiles = if live_stroke.is_some() {
            Vec::with_capacity(count)
        } else {
            Vec::new()
        };
        for ty in ty0..ty1 {
            for tx in tx0..tx1 {
                let coord = TileCoord::new(tx, ty);
                let slice = match mask.and_then(|m| m.tiles.get(&coord)) {
                    None => SelTileSlice::Solid(default_alpha),
                    Some(t) => match &t.storage {
                        TileStorage::SolidColor { rgba8, .. } => SelTileSlice::Solid(rgba8[0]),
                        TileStorage::Raw(raw) if raw.len() >= TILE_SIZE * TILE_SIZE => {
                            SelTileSlice::Raw(&raw[..TILE_SIZE * TILE_SIZE])
                        }
                        _ => match t.materialize_raw(None) {
                            Ok(raw) if raw.len() >= TILE_SIZE * TILE_SIZE => {
                                SelTileSlice::Owned(raw)
                            }
                            _ => SelTileSlice::Solid(default_alpha),
                        },
                    },
                };
                tiles.push(slice);
                if let Some(stroke) = live_stroke {
                    live_tiles.push(stroke.acc_tile(coord));
                }
            }
        }
        Self {
            tx0,
            ty0,
            cols,
            rows,
            default_alpha,
            tiles,
            live_tiles,
            live_erase,
        }
    }

    /// Samples whether document pixel `(sx, sy)` inside `[0..doc_w, 0..doc_h)` is selected.
    #[inline(always)]
    fn is_selected(&self, sx: i32, sy: i32) -> bool {
        let gx = (sx >> 8) - self.tx0;
        let gy = (sy >> 8) - self.ty0;
        if gx < 0 || gy < 0 || gx >= self.cols || gy >= self.rows {
            return self.default_alpha >= 128;
        }
        let cell_idx = (gy * self.cols + gx) as usize;
        let idx = (((sy & 255) << 8) | (sx & 255)) as usize;
        let mut a = match &self.tiles[cell_idx] {
            SelTileSlice::Solid(v) => *v,
            SelTileSlice::Raw(raw) => raw[idx],
            SelTileSlice::Owned(raw) => raw[idx],
        };
        if let Some(Some(acc)) = self.live_tiles.get(cell_idx) {
            let stroke_a = ((u32::from(acc[idx * 4 + 3]) * 255 + 32767) / 65535) as u8;
            if stroke_a > 0 {
                if self.live_erase {
                    a = a.saturating_sub(stroke_a);
                } else {
                    let au = u32::from(a);
                    let su = u32::from(stroke_a);
                    a = (au + ((255 - au) * su + 127) / 255).min(255) as u8;
                }
            }
        }
        a >= 128
    }
}

/// Manages CPU-side selection floating pixels and animated marching ants on top of
/// `CpuViewportRenderer::canvas`, with save/restore and cached viewport edge pixels.
pub struct CpuSelectionOverlay {
    active: bool,
    mask_cache_key: Option<MaskCacheKey>,
    edges: Vec<(u32, u32)>,
    ants_bounds: Option<PxRect>,

    floating_saved: Option<(PxRect, Vec<u32>)>,
    ants_saved: Option<(PxRect, Vec<(usize, u32)>)>,
    last_floating_key: Option<FloatingDrawKey>,
    last_ants_key: Option<AntsDrawKey>,

    last_ants_render_ms: f64,
}

impl Default for CpuSelectionOverlay {
    fn default() -> Self {
        Self::new()
    }
}

impl CpuSelectionOverlay {
    pub fn new() -> Self {
        Self {
            active: false,
            mask_cache_key: None,
            edges: Vec::new(),
            ants_bounds: None,
            floating_saved: None,
            ants_saved: None,
            last_floating_key: None,
            last_ants_key: None,
            last_ants_render_ms: -1e9,
        }
    }

    /// Drops cached edge pixels and saved restore buffers (e.g. on memory trim / hide).
    pub fn clear(&mut self) {
        self.active = false;
        self.mask_cache_key = None;
        self.edges.clear();
        self.edges.shrink_to_fit();
        self.ants_bounds = None;
        self.floating_saved = None;
        self.ants_saved = None;
        self.last_floating_key = None;
        self.last_ants_key = None;
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.active
    }

    /// Returns true if an active on-screen selection needs an idle marching-ants redraw tick at `now_ms`.
    #[inline]
    pub fn should_redraw_ants_idle(&self, now_ms: f64) -> bool {
        self.active
            && !self.edges.is_empty()
            && (now_ms - self.last_ants_render_ms) >= GpuSelectionOverlay::ANTS_IDLE_INTERVAL_MS
    }

    /// Records that a marching-ants frame was presented at `now_ms`.
    #[inline]
    pub fn mark_ants_rendered(&mut self, now_ms: f64) {
        self.last_ants_render_ms = now_ms;
    }

    /// Restores the clean canvas pixels underneath the previous frame's marching ants and
    /// floating selection (must be called AFTER restoring the cursor and BEFORE
    /// `CpuViewportRenderer::render`).
    ///
    /// Returns `(prev_floating_rect, prev_ants_rect)`.
    pub fn restore(&mut self, canvas: &mut [u32], w: u32, h: u32) -> (Option<PxRect>, Option<PxRect>) {
        let len = w as usize * h as usize;
        let valid_buf = w > 0 && h > 0 && canvas.len() >= len;

        // 1. Ants sit above floating pixels -> restore ants first.
        let prev_ants_rect = if let Some((rect, saved)) = self.ants_saved.take() {
            if valid_buf {
                for (idx, px) in saved {
                    if idx < len {
                        canvas[idx] = px;
                    }
                }
            }
            Some(rect)
        } else {
            None
        };

        // 2. Restore floating selection rect back to pure document pixels.
        let prev_floating_rect = if let Some((rect, saved)) = self.floating_saved.take() {
            if valid_buf && rect.x1 <= w && rect.y1 <= h {
                let stride = w as usize;
                let rw = rect.width() as usize;
                for (row, y) in (rect.y0..rect.y1).enumerate() {
                    let dst = y as usize * stride + rect.x0 as usize;
                    let src = row * rw;
                    canvas[dst..dst + rw].copy_from_slice(&saved[src..src + rw]);
                }
            }
            Some(rect)
        } else {
            None
        };

        (prev_floating_rect, prev_ants_rect)
    }

    /// Draws the active floating selection (if any) and animated marching ants onto `canvas`.
    ///
    /// Returns the dirty viewport rectangle that actually changed compared to the previous frame
    /// (`None` when neither the floating preview nor the quantized ants animation step changed,
    /// so cursor-only hover moves between 18 Hz ticks do not trigger unnecessary uploads).
    #[allow(clippy::too_many_arguments)]
    pub fn draw(
        &mut self,
        canvas: &mut [u32],
        w: u32,
        h: u32,
        doc: Option<&Document>,
        live_stroke: Option<&CpuStroke>,
        params: &CpuViewParams,
        time_sec: f32,
        prev_floating_rect: Option<PxRect>,
        prev_ants_rect: Option<PxRect>,
    ) -> Option<PxRect> {
        let Some(doc) = doc else {
            return self.deactivate(prev_floating_rect, prev_ants_rect);
        };
        let mask_opt = doc.selection.as_ref().filter(|m| !m.is_empty());
        let active_live = live_stroke.filter(|s| {
            s.is_selection_stroke()
                && s.acc_tile_coords().next().is_some()
                && (!s.is_selection_erase() || mask_opt.is_some())
        });
        if mask_opt.is_none() && active_live.is_none() {
            return self.deactivate(prev_floating_rect, prev_ants_rect);
        }
        if w == 0 || h == 0 || canvas.len() < (w as usize) * (h as usize) {
            return self.deactivate(prev_floating_rect, prev_ants_rect);
        }

        self.active = true;
        let doc_w = doc.dimensions.width.max(1);
        let doc_h = doc.dimensions.height.max(1);
        let safe_dpr = if params.dpr.is_finite() && params.dpr > 0.05 {
            params.dpr
        } else {
            1.0
        };
        let doc_id_hash = hash_bytes(doc.id.as_bytes());
        let camera_sig = hash_camera(&params.camera, safe_dpr);
        let mapping = ViewMapping::new(&params.camera, doc_w as f32, doc_h as f32, safe_dpr);

        let mut dirty: Option<PxRect> = None;

        // 1. Optional floating selection RGBA preview (drawn underneath marching ants).
        if let Some(ref fl) = mask_opt.and_then(|m| m.floating.as_ref()) {
            let fl_key = FloatingDrawKey {
                doc_id_hash,
                version: fl.version,
                x: fl.x,
                y: fl.y,
                width: fl.width,
                height: fl.height,
                vp_w: w,
                vp_h: h,
                camera_sig,
                quality: params.quality,
            };
            let new_fl_rect = self.draw_floating(canvas, w, h, fl, &mapping, params.quality);
            if self.last_floating_key != Some(fl_key) {
                dirty = PxRect::union_opt(dirty, prev_floating_rect);
                dirty = PxRect::union_opt(dirty, new_fl_rect);
                self.last_floating_key = Some(fl_key);
            }
        } else if self.last_floating_key.take().is_some() || prev_floating_rect.is_some() {
            dirty = PxRect::union_opt(dirty, prev_floating_rect);
        }

        // 2. Project selection mask (+ live Select Pen / Select Eraser stroke) -> cached viewport
        //    edge pixels (only on cache miss).
        let (shift_x, shift_y) = mask_opt
            .and_then(|m| m.floating.as_ref())
            .map(|fl| ((fl.x - fl.orig_x) as f32, (fl.y - fl.orig_y) as f32))
            .unwrap_or((0.0, 0.0));
        let mask_key = MaskCacheKey {
            doc_id_hash,
            mask_version: mask_opt.map_or(0, |m| m.version),
            doc_width: mask_opt.map_or(doc_w, |m| m.doc_width),
            doc_height: mask_opt.map_or(doc_h, |m| m.doc_height),
            default_value: mask_opt.map_or(0, |m| m.default_value),
            shift_x_bits: f32_bits_norm(shift_x),
            shift_y_bits: f32_bits_norm(shift_y),
            vp_w: w,
            vp_h: h,
            camera_sig,
            live_stroke_version: active_live.map_or(0, CpuStroke::acc_version),
            live_stroke_erase: active_live.is_some_and(CpuStroke::is_selection_erase),
        };
        if self.mask_cache_key != Some(mask_key) {
            self.rebuild_edges(
                mask_opt,
                active_live,
                doc_w,
                doc_h,
                &mapping,
                w,
                h,
                safe_dpr,
                shift_x,
                shift_y,
            );
            self.mask_cache_key = Some(mask_key);
        }

        // 3. Draw animated marching ants at 18 Hz quantized time steps.
        let q_time = GpuSelectionOverlay::quantized_ants_time(time_sec);
        let ants_step = (q_time * GpuSelectionOverlay::ANTS_IDLE_HZ).round() as u64;
        let ants_key = AntsDrawKey {
            mask_key,
            ants_step,
            dpr_bits: f32_bits_norm(safe_dpr),
        };
        let new_ants_rect = self.draw_ants(canvas, w, h, safe_dpr, q_time);
        if self.last_ants_key != Some(ants_key) {
            dirty = PxRect::union_opt(dirty, prev_ants_rect);
            dirty = PxRect::union_opt(dirty, new_ants_rect);
            self.last_ants_key = Some(ants_key);
        }

        dirty
    }

    fn deactivate(
        &mut self,
        prev_floating_rect: Option<PxRect>,
        prev_ants_rect: Option<PxRect>,
    ) -> Option<PxRect> {
        let had_active = self.active
            || self.last_floating_key.is_some()
            || self.last_ants_key.is_some()
            || prev_floating_rect.is_some()
            || prev_ants_rect.is_some();
        self.active = false;
        self.mask_cache_key = None;
        self.edges.clear();
        self.ants_bounds = None;
        self.last_floating_key = None;
        self.last_ants_key = None;
        if had_active {
            PxRect::union_opt(prev_floating_rect, prev_ants_rect)
        } else {
            None
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn rebuild_edges(
        &mut self,
        mask: Option<&SparseSelectionMask>,
        live_stroke: Option<&CpuStroke>,
        doc_w: u32,
        doc_h: u32,
        mapping: &ViewMapping,
        vp_w: u32,
        vp_h: u32,
        safe_dpr: f32,
        shift_x: f32,
        shift_y: f32,
    ) {
        self.edges.clear();
        self.ants_bounds = None;

        let doc_w = mask.map_or(doc_w, |m| m.doc_width);
        let doc_h = mask.map_or(doc_h, |m| m.doc_height);
        if doc_w == 0 || doc_h == 0 || vp_w == 0 || vp_h == 0 {
            return;
        }
        let step_px = (safe_dpr * 1.15).round().max(1.0) as u32;

        // Tight viewport AABB covering all potentially selected pixels (committed mask ∪ live stroke).
        let (dx0, dy0, dx1, dy1) = if mask.is_some_and(|m| m.default_value > 0) {
            (0.0f32, 0.0f32, doc_w as f32, doc_h as f32)
        } else {
            let mut x0 = f32::MAX;
            let mut y0 = f32::MAX;
            let mut x1 = f32::MIN;
            let mut y1 = f32::MIN;
            if let Some(m) = mask {
                let b = m.bounds;
                if !b.is_empty() {
                    x0 = x0.min((b.x as f32 + shift_x).clamp(0.0, doc_w as f32));
                    y0 = y0.min((b.y as f32 + shift_y).clamp(0.0, doc_h as f32));
                    x1 = x1.max((b.right() as f32 + shift_x).clamp(0.0, doc_w as f32));
                    y1 = y1.max((b.bottom() as f32 + shift_y).clamp(0.0, doc_h as f32));
                }
            }
            if let Some(stroke) = live_stroke {
                if !stroke.is_selection_erase() {
                    let ts = TILE_SIZE as f32;
                    for coord in stroke.acc_tile_coords() {
                        x0 = x0.min((coord.tx as f32 * ts).clamp(0.0, doc_w as f32));
                        y0 = y0.min((coord.ty as f32 * ts).clamp(0.0, doc_h as f32));
                        x1 = x1.max(((coord.tx + 1) as f32 * ts).clamp(0.0, doc_w as f32));
                        y1 = y1.max(((coord.ty + 1) as f32 * ts).clamp(0.0, doc_h as f32));
                    }
                }
            }
            if !(x1 > x0 && y1 > y0) {
                return;
            }
            (x0, y0, x1, y1)
        };

        let raw_rect = mapping.doc_rect_to_phys(dx0, dy0, dx1, dy1, vp_w, vp_h);
        if raw_rect.is_empty() {
            return;
        }
        let pad = step_px + 2;
        let proj_rect = PxRect::new(
            raw_rect.x0.saturating_sub(pad),
            raw_rect.y0.saturating_sub(pad),
            raw_rect.x1.saturating_add(pad).min(vp_w),
            raw_rect.y1.saturating_add(pad).min(vp_h),
        );
        let rw = proj_rect.width() as usize;
        let rh = proj_rect.height() as usize;
        if rw == 0 || rh == 0 {
            return;
        }

        let tile_grid = SelTileGrid::build(
            mask,
            live_stroke,
            doc_w,
            doc_h,
            mapping,
            proj_rect,
            shift_x,
            shift_y,
        );
        let doc_wf = doc_w as f32;
        let doc_hf = doc_h as f32;
        let doc_wi = doc_w as i32;
        let doc_hi = doc_h as i32;
        let rx0 = proj_rect.x0 as f32;
        let ry0 = proj_rect.y0;

        // 1. Project selection mask into tight viewport-space boolean buffer.
        let mut sel_buf = vec![0u8; rw * rh];
        sel_buf
            .par_chunks_mut(rw)
            .enumerate()
            .for_each(|(row_idx, row)| {
                let yf = (ry0 + row_idx as u32) as f32;
                let mut dx = mapping.origin.0 + yf * mapping.dy.0 + rx0 * mapping.dx.0;
                let mut dy = mapping.origin.1 + yf * mapping.dy.1 + rx0 * mapping.dx.1;
                for cell in row.iter_mut() {
                    if dx >= 0.0 && dy >= 0.0 && dx < doc_wf && dy < doc_hf {
                        let sx = (dx - shift_x).floor() as i32;
                        let sy = (dy - shift_y).floor() as i32;
                        if sx >= 0 && sy >= 0 && sx < doc_wi && sy < doc_hi {
                            *cell = u8::from(tile_grid.is_selected(sx, sy));
                        }
                    }
                    dx += mapping.dx.0;
                    dy += mapping.dx.1;
                }
            });

        // 2. Display-resolution 4-neighbor edge detection (identical to `MARCHING_ANTS_WGSL`).
        let step = step_px as usize;
        let x0_u32 = proj_rect.x0;
        let y0_u32 = proj_rect.y0;
        let per_row: Vec<Vec<(u32, u32)>> = (0..rh)
            .into_par_iter()
            .map(|ly| {
                let mut out = Vec::new();
                let row_off = ly * rw;
                let has_top = ly >= step;
                let has_bot = ly + step < rh;
                let top_off = if has_top { (ly - step) * rw } else { 0 };
                let bot_off = if has_bot { (ly + step) * rw } else { 0 };
                let py = y0_u32 + ly as u32;
                for lx in 0..rw {
                    if sel_buf[row_off + lx] == 0 {
                        continue;
                    }
                    let l = lx >= step && sel_buf[row_off + lx - step] != 0;
                    let r = lx + step < rw && sel_buf[row_off + lx + step] != 0;
                    let t = has_top && sel_buf[top_off + lx] != 0;
                    let b = has_bot && sel_buf[bot_off + lx] != 0;
                    if !l || !r || !t || !b {
                        out.push((x0_u32 + lx as u32, py));
                    }
                }
                out
            })
            .collect();

        let total: usize = per_row.iter().map(Vec::len).sum();
        if total == 0 {
            return;
        }
        self.edges.reserve(total);
        let mut min_x = u32::MAX;
        let mut min_y = u32::MAX;
        let mut max_x = 0u32;
        let mut max_y = 0u32;
        for row in per_row {
            for (x, y) in row {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
                self.edges.push((x, y));
            }
        }
        self.ants_bounds = Some(PxRect::new(min_x, min_y, max_x + 1, max_y + 1));
    }

    fn draw_ants(
        &mut self,
        canvas: &mut [u32],
        w: u32,
        _h: u32,
        safe_dpr: f32,
        q_time: f32,
    ) -> Option<PxRect> {
        let bounds = self.ants_bounds?;
        if self.edges.is_empty() {
            return None;
        }
        let stride = w as usize;
        let inv_dpr = 1.0 / safe_dpr.max(0.5);
        let time_off = q_time * 18.0;
        let mut saved = Vec::with_capacity(self.edges.len());

        // Match `MARCHING_ANTS_WGSL`:
        // white = (1.0, 1.0, 1.0, 0.96), dark = (0.05, 0.05, 0.07, 0.96)
        // alpha 0.96 -> a = 245, inv = 10 (245 + 10 = 255).
        const ALPHA: u32 = 245;
        const INV_ALPHA: u32 = 255 - ALPHA;
        const WHITE_PRE: u32 = 255 * ALPHA + 127;
        const DARK_R_PRE: u32 = 13 * ALPHA + 127;
        const DARK_G_PRE: u32 = 13 * ALPHA + 127;
        const DARK_B_PRE: u32 = 18 * ALPHA + 127;

        for &(x, y) in &self.edges {
            let idx = y as usize * stride + x as usize;
            let dst = canvas[idx];
            saved.push((idx, dst));

            let stripe_coord = (x as f32 + y as f32 + 1.0) * inv_dpr + time_off;
            let phase = (stripe_coord * 0.125).rem_euclid(1.0);
            let dr = (dst >> 16) & 0xFF;
            let dg = (dst >> 8) & 0xFF;
            let db = dst & 0xFF;
            let (r, g, b) = if phase < 0.5 {
                (
                    (WHITE_PRE + dr * INV_ALPHA) / 255,
                    (WHITE_PRE + dg * INV_ALPHA) / 255,
                    (WHITE_PRE + db * INV_ALPHA) / 255,
                )
            } else {
                (
                    (DARK_R_PRE + dr * INV_ALPHA) / 255,
                    (DARK_G_PRE + dg * INV_ALPHA) / 255,
                    (DARK_B_PRE + db * INV_ALPHA) / 255,
                )
            };
            canvas[idx] = 0xFF00_0000 | (r << 16) | (g << 8) | b;
        }
        self.ants_saved = Some((bounds, saved));
        Some(bounds)
    }

    fn draw_floating(
        &mut self,
        canvas: &mut [u32],
        w: u32,
        h: u32,
        fl: &FloatingSelection,
        mapping: &ViewMapping,
        quality: SampleQuality,
    ) -> Option<PxRect> {
        if fl.width == 0 || fl.height == 0 {
            return None;
        }
        let expected_len = (fl.width as usize).checked_mul(fl.height as usize)?.checked_mul(4)?;
        if fl.rgba.len() != expected_len {
            return None;
        }
        let rect = mapping.doc_rect_to_phys(
            fl.x as f32,
            fl.y as f32,
            (fl.x + fl.width as i32) as f32,
            (fl.y + fl.height as i32) as f32,
            w,
            h,
        );
        if rect.is_empty() {
            return None;
        }

        let stride = w as usize;
        let rw = rect.width() as usize;
        let rh = rect.height() as usize;
        let mut saved = Vec::with_capacity(rw * rh);
        for y in rect.y0..rect.y1 {
            let s = y as usize * stride + rect.x0 as usize;
            saved.extend_from_slice(&canvas[s..s + rw]);
        }

        let fl_x = fl.x as f32;
        let fl_y = fl.y as f32;
        let fl_w = fl.width as i32;
        let fl_h = fl.height as i32;
        let fl_wf = fl.width as f32;
        let fl_hf = fl.height as f32;
        let rgba = &fl.rgba;
        let smooth = quality == SampleQuality::Smooth;
        let x0 = rect.x0 as usize;
        let x1 = rect.x1 as usize;

        canvas
            .par_chunks_mut(stride)
            .enumerate()
            .skip(rect.y0 as usize)
            .take(rh)
            .for_each(|(y, row)| {
                let yf = y as f32;
                let mut dx = mapping.origin.0 + yf * mapping.dy.0 + x0 as f32 * mapping.dx.0;
                let mut dy = mapping.origin.1 + yf * mapping.dy.1 + x0 as f32 * mapping.dx.1;
                for out in &mut row[x0..x1] {
                    let u = dx - fl_x;
                    let v = dy - fl_y;
                    if u >= 0.0 && v >= 0.0 && u < fl_wf && v < fl_hf {
                        let (sr, sg, sb, sa) = if smooth {
                            sample_rgba_bilinear(rgba, fl_w, fl_h, u, v)
                        } else {
                            let ix = (u as i32).clamp(0, fl_w - 1) as usize;
                            let iy = (v as i32).clamp(0, fl_h - 1) as usize;
                            let o = (iy * fl_w as usize + ix) * 4;
                            (
                                u32::from(rgba[o]),
                                u32::from(rgba[o + 1]),
                                u32::from(rgba[o + 2]),
                                u32::from(rgba[o + 3]),
                            )
                        };
                        if sa == 255 {
                            *out = 0xFF00_0000 | (sr << 16) | (sg << 8) | sb;
                        } else if sa > 0 {
                            let inv = 255 - sa;
                            let dst = *out;
                            let dr = (dst >> 16) & 0xFF;
                            let dg = (dst >> 8) & 0xFF;
                            let db = dst & 0xFF;
                            let r = (sr * sa + dr * inv + 127) / 255;
                            let g = (sg * sa + dg * inv + 127) / 255;
                            let b = (sb * sa + db * inv + 127) / 255;
                            *out = 0xFF00_0000 | (r << 16) | (g << 8) | b;
                        }
                    }
                    dx += mapping.dx.0;
                    dy += mapping.dx.1;
                }
            });

        self.floating_saved = Some((rect, saved));
        Some(rect)
    }
}

/// Premultiplied-alpha bilinear sample of a straight RGBA8 buffer, returning straight `(r, g, b, a)`.
#[inline]
fn sample_rgba_bilinear(rgba: &[u8], w: i32, h: i32, u: f32, v: f32) -> (u32, u32, u32, u32) {
    let uu = (u - 0.5).clamp(0.0, (w - 1).max(0) as f32);
    let vv = (v - 0.5).clamp(0.0, (h - 1).max(0) as f32);
    let x0 = uu.floor() as i32;
    let y0 = vv.floor() as i32;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let fx = ((uu - x0 as f32) * 256.0) as u32;
    let fy = ((vv - y0 as f32) * 256.0) as u32;
    let w00 = ((256 - fx) * (256 - fy)) >> 8;
    let w10 = (fx * (256 - fy)) >> 8;
    let w01 = ((256 - fx) * fy) >> 8;
    let w11 = 256 - w00 - w10 - w01;

    let wu = w as usize;
    let p00 = (y0 as usize * wu + x0 as usize) * 4;
    let p10 = (y0 as usize * wu + x1 as usize) * 4;
    let p01 = (y1 as usize * wu + x0 as usize) * 4;
    let p11 = (y1 as usize * wu + x1 as usize) * 4;

    let a00 = u32::from(rgba[p00 + 3]);
    let a10 = u32::from(rgba[p10 + 3]);
    let a01 = u32::from(rgba[p01 + 3]);
    let a11 = u32::from(rgba[p11 + 3]);
    let wa00 = w00 * a00;
    let wa10 = w10 * a10;
    let wa01 = w01 * a01;
    let wa11 = w11 * a11;
    let wa_sum = wa00 + wa10 + wa01 + wa11;
    if wa_sum == 0 {
        return (0, 0, 0, 0);
    }
    let half = wa_sum / 2;
    let r = (u32::from(rgba[p00]) * wa00
        + u32::from(rgba[p10]) * wa10
        + u32::from(rgba[p01]) * wa01
        + u32::from(rgba[p11]) * wa11
        + half)
        / wa_sum;
    let g = (u32::from(rgba[p00 + 1]) * wa00
        + u32::from(rgba[p10 + 1]) * wa10
        + u32::from(rgba[p01 + 1]) * wa01
        + u32::from(rgba[p11 + 1]) * wa11
        + half)
        / wa_sum;
    let b = (u32::from(rgba[p00 + 2]) * wa00
        + u32::from(rgba[p10 + 2]) * wa10
        + u32::from(rgba[p01 + 2]) * wa01
        + u32::from(rgba[p11 + 2]) * wa11
        + half)
        / wa_sum;
    let a = ((wa_sum + 128) >> 8).min(255);
    (r.min(255), g.min(255), b.min(255), a)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cpu::backend::{CpuBackend, CursorOverlay};
    use crate::document::{CanvasColorMode, CanvasDimensions, DocumentManager, LayerNodeMeta};
    use crate::memory::{InMemoryScratchBackend, MemoryBudgetConfig};
    use crate::selection::ops::{lift_floating_selection, move_floating_selection};
    use crate::selection::{select_rect, SelectionCombineMode, SparseSelectionMask};
    use crate::tiles::RectI32;
    use crate::types::SurfaceTarget;
    use std::sync::Arc;

    fn make_doc_with_layer(w: u32, h: u32, fill_rgba: [u8; 4]) -> (DocumentManager, String, String) {
        let mut mgr = DocumentManager::new(
            MemoryBudgetConfig::default(),
            Arc::new(InMemoryScratchBackend::new()),
        );
        mgr.create_document(
            "sel-cpu-test",
            "Sel CPU Test",
            CanvasDimensions {
                width: w,
                height: h,
                dpi: 72,
            },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
        );
        let doc = mgr.get_document_mut("sel-cpu-test").unwrap();
        let meta = LayerNodeMeta::new_raster("paint".to_string(), "Paint".to_string());
        let added = doc.add_layer(meta, Some(0), true, true);
        let layer = doc.layer_mut(&added.id).unwrap();
        layer.grid.fill_solid_layer(w, h, fill_rgba);
        (mgr, "sel-cpu-test".to_string(), added.id)
    }

    fn centered_params(w: u32, h: u32, zoom: f32, rotation: f32, flip_x: bool) -> CpuViewParams {
        CpuViewParams {
            camera: CameraState {
                pan_x: w as f32 * 0.5,
                pan_y: h as f32 * 0.5,
                zoom,
                rotation,
                flip_x,
                flip_y: false,
            },
            width_px: w,
            height_px: h,
            dpr: 1.0,
            show_checkerboard: false,
            matte_rgb: [30, 30, 30],
            quality: SampleQuality::Smooth,
        }
    }

    #[test]
    fn rect_selection_draws_animated_marching_ants_and_restores_on_deselect() {
        let (mut mgr, doc_id, _layer_id) = make_doc_with_layer(256, 256, [200, 100, 50, 255]);
        let mut backend = CpuBackend::new(
            &SurfaceTarget::Headless {
                width: 256,
                height: 256,
            },
            256,
            256,
            "test",
        );
        let params = centered_params(256, 256, 1.0, 0.0, false);
        let base_px = 0xFFC8_6432u32;

        // Baseline frame without selection: every pixel is the solid fill color.
        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);
        assert_eq!(backend.viewport.canvas[60 * 256 + 60], base_px);
        assert!(!backend.selection.is_active());

        // Select [60..140, 60..140] -> border pixels at x=60, x=139, y=60, y=139 get marching ants.
        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            select_rect(doc, RectI32::new(60, 60, 80, 80), SelectionCombineMode::Replace);
        }
        let (stats1, dirty1) =
            backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);
        assert!(!stats1.full_redraw);
        assert!(backend.selection.is_active());
        let d1 = dirty1.expect("selection appearance must report dirty rect");
        assert!(d1.x0 <= 60 && d1.y0 <= 60 && d1.x1 >= 140 && d1.y1 >= 140);

        // Border contains both light and dark alternating stripe pixels; interior and exterior stay untouched.
        let top_edge: Vec<u32> = (60..140).map(|x| backend.viewport.canvas[60 * 256 + x]).collect();
        let has_light = top_edge.iter().any(|&p| ((p >> 16) & 0xFF) > 235);
        let has_dark = top_edge.iter().any(|&p| ((p >> 16) & 0xFF) < 35);
        assert!(has_light && has_dark, "marching ants must alternate light and dark stripes");
        assert_eq!(
            backend.viewport.canvas[100 * 256 + 100],
            base_px,
            "interior of selection must stay untouched"
        );
        assert_eq!(
            backend.viewport.canvas[20 * 256 + 20],
            base_px,
            "exterior of selection must stay untouched"
        );

        // Hover-only cursor move within the same 18 Hz time bucket must not inflate dirty to the whole selection.
        let cursor = CursorOverlay {
            cx: 15.0,
            cy: 15.0,
            half_w: 4.0,
            half_h: 4.0,
            angle_rad: 0.0,
            square: false,
        };
        let (_stats_hover, dirty_hover) =
            backend.render_frame(mgr.get_document(&doc_id), None, &params, Some(cursor), 0.01);
        let dh = dirty_hover.expect("cursor move must report dirty rect");
        assert!(dh.x1 < 50 && dh.y1 < 50, "unchanged ants must not inflate hover dirty rect: {dh:?}");

        // Advancing time_sec shifts the animated dash phase on the border.
        let (stats2, dirty2) =
            backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.25);
        assert!(!stats2.full_redraw);
        assert!(dirty2.is_some());
        let top_edge_t2: Vec<u32> = (60..140)
            .map(|x| backend.viewport.canvas[60 * 256 + x])
            .collect();
        assert_ne!(top_edge, top_edge_t2, "marching ants stripes must animate over time");

        // Deselecting cleanly restores every canvas pixel underneath the border.
        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            doc.selection = None;
        }
        let (_stats3, dirty3) =
            backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.30);
        assert!(!backend.selection.is_active());
        let d3 = dirty3.expect("deselect must report dirty rect to clear old ants");
        assert!(d3.x0 <= 60 && d3.y0 <= 60 && d3.x1 >= 140 && d3.y1 >= 140);
        for x in 60..140 {
            assert_eq!(
                backend.viewport.canvas[60 * 256 + x],
                base_px,
                "deselect must restore underlying pixel at x={x}"
            );
        }
    }

    #[test]
    fn inverted_select_all_draws_border_and_hole_edges() {
        let (mut mgr, doc_id, _layer_id) = make_doc_with_layer(200, 200, [120, 120, 120, 255]);
        let mut backend = CpuBackend::new(
            &SurfaceTarget::Headless {
                width: 240,
                height: 240,
            },
            200,
            200,
            "test",
        );
        let params = centered_params(240, 240, 1.0, 0.0, false);
        let base_px = 0xFF78_7878u32;

        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            let mut mask = SparseSelectionMask::new_all(200, 200);
            // Punch a deselected hole in the middle [80..120, 80..120]
            let hole = vec![255u8; 40 * 40];
            mask.combine_rect(RectI32::new(80, 80, 40, 40), &hole, SelectionCombineMode::Subtract);
            doc.selection = Some(mask);
        }
        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);

        // Doc is centered in 240×240 -> doc [0..200) sits at viewport [20..220).
        assert_ne!(
            backend.viewport.canvas[20 * 240 + 100],
            base_px,
            "outer document edge should have marching ants"
        );
        // Inner hole at doc [80..120) -> viewport [100..140); edge at y=99 is selected next to hole.
        assert_ne!(
            backend.viewport.canvas[99 * 240 + 120],
            base_px,
            "inner hole boundary should have marching ants"
        );
        assert_eq!(
            backend.viewport.canvas[120 * 240 + 120],
            base_px,
            "inside deselected hole must stay untouched"
        );
    }

    #[test]
    fn floating_selection_renders_lifted_pixels_and_shifted_ants() {
        let (mut mgr, doc_id, layer_id) = make_doc_with_layer(256, 256, [0, 0, 0, 0]);
        // Paint bright green square at [20..60, 20..60].
        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            let layer = doc.layer_mut(&layer_id).unwrap();
            let mut tile = vec![0u8; TILE_SIZE * TILE_SIZE * 4];
            for y in 20..60 {
                for x in 20..60 {
                    let o = (y * TILE_SIZE + x) * 4;
                    tile[o..o + 4].copy_from_slice(&[0, 220, 0, 255]);
                }
            }
            layer.grid.set_tile(
                TileCoord::new(0, 0),
                Arc::new(crate::tiles::TileData::from_raw(
                    crate::tiles::TileFormat::Color32Bit,
                    crate::tiles::TileKind::Raster,
                    tile,
                )),
            );
            select_rect(doc, RectI32::new(20, 20, 40, 40), SelectionCombineMode::Replace);
            lift_floating_selection(doc, &layer_id, None).unwrap();
            move_floating_selection(doc, 120, 120);
        }

        let mut backend = CpuBackend::new(
            &SurfaceTarget::Headless {
                width: 256,
                height: 256,
            },
            256,
            256,
            "test",
        );
        let params = centered_params(256, 256, 1.0, 0.0, false);
        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);

        // Original area [20..60] was lifted -> paper white.
        assert_eq!(backend.viewport.canvas[40 * 256 + 40], 0xFFFF_FFFF);
        // Shifted floating interior [120..160] -> lifted bright green.
        assert_eq!(backend.viewport.canvas[140 * 256 + 140], 0xFF00_DC00);
        // Shifted border at y=120, x in 120..160 -> marching ants over green.
        let border_changed = (120..160).any(|x| backend.viewport.canvas[120 * 256 + x] != 0xFF00_DC00);
        assert!(border_changed, "shifted floating selection border must show marching ants");

        // Moving floating selection again cleanly restores the previous position.
        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            move_floating_selection(doc, 170, 170);
        }
        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);
        assert_eq!(
            backend.viewport.canvas[140 * 256 + 140],
            0xFFFF_FFFF,
            "previous floating position must be cleanly restored"
        );
        assert_eq!(
            backend.viewport.canvas[190 * 256 + 190],
            0xFF00_DC00,
            "new floating position must show lifted pixels"
        );
    }

    #[test]
    fn idle_cadence_ticks_at_18hz_only_when_visible_selection_exists() {
        let (mut mgr, doc_id, _layer_id) = make_doc_with_layer(256, 256, [255, 255, 255, 255]);
        let mut backend = CpuBackend::new(
            &SurfaceTarget::Headless {
                width: 256,
                height: 256,
            },
            256,
            256,
            "test",
        );
        let params = centered_params(256, 256, 1.0, 0.0, false);

        assert!(!backend.should_redraw_marching_ants_idle(1000.0));

        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            select_rect(doc, RectI32::new(50, 50, 80, 80), SelectionCombineMode::Replace);
        }
        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);
        backend.mark_marching_ants_rendered(1000.0);
        assert!(!backend.should_redraw_marching_ants_idle(1020.0));
        assert!(backend.should_redraw_marching_ants_idle(1060.0));

        // Pan selection completely off-screen -> idle ticker stops waking.
        let mut offscreen = params;
        offscreen.camera.pan_x = -2000.0;
        backend.render_frame(mgr.get_document(&doc_id), None, &offscreen, None, 0.1);
        assert!(!backend.should_redraw_marching_ants_idle(2000.0));
    }

    #[test]
    fn rotated_and_flipped_camera_places_ants_on_transformed_edges() {
        let (mut mgr, doc_id, _layer_id) = make_doc_with_layer(256, 256, [128, 128, 128, 255]);
        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            select_rect(doc, RectI32::new(64, 64, 128, 128), SelectionCombineMode::Replace);
        }
        let mut backend = CpuBackend::new(
            &SurfaceTarget::Headless {
                width: 256,
                height: 256,
            },
            256,
            256,
            "test",
        );
        let params = centered_params(256, 256, 1.0, 45.0, true);
        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);
        let base_px = 0xFF80_8080u32;
        // Center stays untouched; diamond perimeter has ants pixels.
        assert_eq!(backend.viewport.canvas[128 * 256 + 128], base_px);
        let ants_count = backend
            .viewport
            .canvas
            .iter()
            .filter(|&&p| p != base_px && p != 0xFF1E_1E1E)
            .count();
        assert!(ants_count > 300, "rotated selection should render full perimeter ants, got {ants_count}");
    }

    #[test]
    fn live_pen_selection_and_eraser_draw_marching_ants_while_dragging() {
        let (mut mgr, doc_id, _layer_id) = make_doc_with_layer(256, 256, [128, 128, 128, 255]);
        let mut backend = CpuBackend::new(
            &SurfaceTarget::Headless {
                width: 256,
                height: 256,
            },
            256,
            256,
            "test",
        );
        let params = centered_params(256, 256, 1.0, 0.0, false);
        let base_px = 0xFF80_8080u32;

        // 1. Live Select Pen with NO committed selection yet (`doc.selection == None`).
        let mut brush = crate::brush::NativeBrushConfig::default();
        brush.size = 60.0;
        brush.hardness = 1.0;
        brush.opacity = 0.55;
        let mut pen_stroke = CpuStroke::new(
            &brush,
            None,
            super::super::stroke::CpuStrokeTarget::Selection,
            false,
            false,
            None,
            255,
            256,
            256,
        );
        pen_stroke.set_selection_erase(false);
        let dab = crate::brush::GpuBrushDab {
            pos_size: [128.0, 128.0, 30.0, 30.0],
            rot_tip: [1.0, 0.0, 0.0, 1.0],
            color_rgba: [0.18, 0.78, 0.45, 1.0],
            bg_grain: [1.0, 1.0, 1.0, 0.0],
            extra: [1.0, 1.0, 1.0, 0.0],
        };
        pen_stroke.stamp(&[dab]);
        backend.stroke = Some(pen_stroke);

        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);
        assert_eq!(backend.viewport.canvas[10 * 256 + 10], base_px);
        let pen_ants = backend
            .viewport
            .canvas
            .iter()
            .filter(|&&p| p != base_px)
            .count();
        assert!(
            pen_ants > 100,
            "CPU live Pen Selection must draw marching ants before commit, got {pen_ants}"
        );

        // 2. Live Select Eraser carving a hole inside an existing rect selection.
        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            select_rect(doc, RectI32::new(40, 40, 176, 176), SelectionCombineMode::Replace);
        }
        let mut erase_stroke = CpuStroke::new(
            &brush,
            None,
            super::super::stroke::CpuStrokeTarget::Selection,
            false,
            false,
            None,
            255,
            256,
            256,
        );
        erase_stroke.set_selection_erase(true);
        erase_stroke.stamp(&[dab]);
        backend.stroke = Some(erase_stroke);

        backend.render_frame(mgr.get_document(&doc_id), None, &params, None, 0.0);
        let mut hole_ants = 0usize;
        for y in 80..176 {
            for x in 80..176 {
                if backend.viewport.canvas[y * 256 + x] != base_px {
                    hole_ants += 1;
                }
            }
        }
        assert!(
            hole_ants > 100,
            "CPU live Select Eraser cutout must draw real-time marching ants, got {hole_ants}"
        );
    }
}
