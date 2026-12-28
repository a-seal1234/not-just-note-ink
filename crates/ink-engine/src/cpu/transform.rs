//! Free Transform (move, scale, rotate, skew, flip) and Perspective for the CPU compatibility
//! renderer.
//!
//! The DX12 path keeps the whole transformed area in one RGBA8 buffer plus a GPU texture. Here
//! nothing larger than a tile is allocated: every output pixel is mapped back into the source
//! rectangle and sampled bilinearly (premultiplied, so edges do not darken) straight from the
//! layer's copy-on-write tile snapshot, and the result is written tile by tile. While dragging,
//! only stale tiles in view are re-baked, time-boxed per call; tiles that scroll into view are
//! baked by the render loop, and the commit bakes whatever is left before diffing against the
//! snapshot for one undo step. Mesh, Puppet and Cage warps stay GPU-only.

use crate::document::{Document, LayerId};
use crate::memory::ScratchBackend;
use crate::tiles::{
    CowTileDelta, RectI32, TileCoord, TileData, TileFormat, TileKind, TileStorage, BYTES_32BIT,
    TILE_SIZE, TILE_SIZE_I32,
};
use crate::tools::transform::{
    eval_affine_point, invert_3x3, resolve_transform_target_ids, solve_homography_from_unit_square,
};
use crate::tools::{
    AffineState, CageState, MeshState, Point2D, PuppetState, TransformCommitResult, TransformMode,
    TransformSessionSnapshot, TransformUpdatePayload,
};
use rayon::prelude::*;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

/// Reply for the warp modes the CPU renderer does not implement.
pub const CPU_TRANSFORM_UNSUPPORTED_MODE: &str = "Mesh, Puppet and Cage warps are not available in CPU compatibility mode; \
     Free Transform and Perspective work";

/// Tiles baked per parallel batch (bounds temporary memory to ~16 MB per batch).
const BAKE_BATCH_TILES: usize = 64;

/// Modes the CPU renderer can transform.
pub fn cpu_supports_transform_mode(mode: TransformMode) -> bool {
    matches!(mode, TransformMode::Affine | TransformMode::Perspective)
}

/// Document point → source unit square `(u, v)`.
#[derive(Clone, Copy, Debug)]
enum InverseMap {
    Affine { p0: [f64; 2], inv: [f64; 4] },
    Projective { h_inv: [f64; 9], w_sign: f64 },
}

impl InverseMap {
    fn affine(a: &AffineState) -> Option<Self> {
        // `eval_affine_point` is affine in (u, v): P = P0 + u·U + v·V.
        let p0 = eval_affine_point(a, 0.0, 0.0);
        let pu = eval_affine_point(a, 1.0, 0.0);
        let pv = eval_affine_point(a, 0.0, 1.0);
        let (ux, uy) = (pu.x - p0.x, pu.y - p0.y);
        let (vx, vy) = (pv.x - p0.x, pv.y - p0.y);
        let det = ux * vy - vx * uy;
        if !det.is_finite() || det.abs() < 1e-9 {
            return None;
        }
        Some(Self::Affine {
            p0: [p0.x, p0.y],
            inv: [vy / det, -vx / det, -uy / det, ux / det],
        })
    }

    fn projective(corners: &[Point2D; 4]) -> Option<Self> {
        let h = solve_homography_from_unit_square(corners)?;
        let h_inv = invert_3x3(&h)?;
        // Points on the far side of the horizon map back with the opposite sign of w.
        let cx = corners.iter().map(|p| p.x).sum::<f64>() / 4.0;
        let cy = corners.iter().map(|p| p.y).sum::<f64>() / 4.0;
        let w = h_inv[6] * cx + h_inv[7] * cy + h_inv[8];
        if !w.is_finite() || w.abs() < 1e-12 {
            return None;
        }
        Some(Self::Projective {
            h_inv,
            w_sign: w.signum(),
        })
    }

    #[inline]
    fn uv(&self, x: f64, y: f64) -> Option<(f64, f64)> {
        match *self {
            Self::Affine { p0, inv } => {
                let (dx, dy) = (x - p0[0], y - p0[1]);
                Some((inv[0] * dx + inv[1] * dy, inv[2] * dx + inv[3] * dy))
            }
            Self::Projective { h_inv: m, w_sign } => {
                let w = m[6] * x + m[7] * y + m[8];
                if w * w_sign < 1e-12 {
                    return None;
                }
                Some(((m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w))
            }
        }
    }
}

/// RGBA8 pixels of a raster tile: borrowed for raw 8-bit tiles, decoded otherwise.
/// `None` = fully transparent.
fn tile_rgba8<'a>(tile: &'a TileData, scratch: Option<&dyn ScratchBackend>) -> Option<Cow<'a, [u8]>> {
    if tile.format == TileFormat::Color32Bit {
        if let TileStorage::Raw(v) = &tile.storage {
            if v.len() == BYTES_32BIT {
                return Some(Cow::Borrowed(v.as_slice()));
            }
        }
    }
    if tile.solid_rgba8().is_some_and(|c| c[3] == 0) {
        return None;
    }
    tile.to_rgba8(scratch, false).ok().map(Cow::Owned)
}

fn tile_rect(c: TileCoord) -> RectI32 {
    RectI32::new(c.tx * TILE_SIZE_I32, c.ty * TILE_SIZE_I32, TILE_SIZE as u32, TILE_SIZE as u32)
}

fn tiles_of(rect: RectI32) -> impl Iterator<Item = TileCoord> {
    let (tx0, ty0, tx1, ty1) = if rect.is_empty() {
        (0, 0, -1, -1)
    } else {
        (
            rect.x.div_euclid(TILE_SIZE_I32),
            rect.y.div_euclid(TILE_SIZE_I32),
            (rect.right() - 1).div_euclid(TILE_SIZE_I32),
            (rect.bottom() - 1).div_euclid(TILE_SIZE_I32),
        )
    };
    (ty0..=ty1).flat_map(move |ty| (tx0..=tx1).map(move |tx| TileCoord::new(tx, ty)))
}

/// Source tiles one output tile can reach, resolved once per output tile.
struct SourceWindow<'a> {
    tx0: i32,
    ty0: i32,
    cols: i32,
    rows: i32,
    tiles: Vec<Option<Cow<'a, [u8]>>>,
    bounds: RectI32,
}

impl<'a> SourceWindow<'a> {
    fn new(
        source: &'a HashMap<TileCoord, Arc<TileData>>,
        bounds: RectI32,
        reach: RectI32,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Self {
        let reach = reach.intersect(bounds);
        let mut w = Self {
            tx0: 0,
            ty0: 0,
            cols: 0,
            rows: 0,
            tiles: Vec::new(),
            bounds,
        };
        if reach.is_empty() {
            return w;
        }
        w.tx0 = reach.x.div_euclid(TILE_SIZE_I32);
        w.ty0 = reach.y.div_euclid(TILE_SIZE_I32);
        w.cols = (reach.right() - 1).div_euclid(TILE_SIZE_I32) - w.tx0 + 1;
        w.rows = (reach.bottom() - 1).div_euclid(TILE_SIZE_I32) - w.ty0 + 1;
        w.tiles = (0..w.rows)
            .flat_map(|r| (0..w.cols).map(move |c| (c, r)))
            .map(|(c, r)| {
                source
                    .get(&TileCoord::new(w.tx0 + c, w.ty0 + r))
                    .and_then(|t| tile_rgba8(t, scratch))
            })
            .collect();
        w
    }

    /// Premultiplied texel in 0..1; transparent outside the source rectangle.
    #[inline]
    fn texel(&self, x: i32, y: i32) -> [f32; 4] {
        let b = self.bounds;
        if x < b.x || y < b.y || x >= b.right() || y >= b.bottom() {
            return [0.0; 4];
        }
        let c = x.div_euclid(TILE_SIZE_I32) - self.tx0;
        let r = y.div_euclid(TILE_SIZE_I32) - self.ty0;
        if c < 0 || r < 0 || c >= self.cols || r >= self.rows {
            return [0.0; 4];
        }
        let Some(px) = &self.tiles[(r * self.cols + c) as usize] else {
            return [0.0; 4];
        };
        let o = ((y.rem_euclid(TILE_SIZE_I32) as usize) * TILE_SIZE
            + x.rem_euclid(TILE_SIZE_I32) as usize)
            * 4;
        let a = px[o + 3] as f32 * (1.0 / 255.0);
        if a <= 0.0 {
            return [0.0; 4];
        }
        let k = a * (1.0 / 255.0);
        [px[o] as f32 * k, px[o + 1] as f32 * k, px[o + 2] as f32 * k, a]
    }

    /// Bilinear sample at pixel-index coordinates (`x = 0.0` is the first pixel's center).
    #[inline]
    fn sample(&self, x: f64, y: f64) -> [f32; 4] {
        let fx0 = x.floor();
        let fy0 = y.floor();
        let (x0, y0) = (fx0 as i32, fy0 as i32);
        let fx = (x - fx0) as f32;
        let fy = (y - fy0) as f32;
        let t00 = self.texel(x0, y0);
        let t10 = self.texel(x0 + 1, y0);
        let t01 = self.texel(x0, y0 + 1);
        let t11 = self.texel(x0 + 1, y0 + 1);
        let mut out = [0.0f32; 4];
        for i in 0..4 {
            let top = t00[i] + (t10[i] - t00[i]) * fx;
            let bot = t01[i] + (t11[i] - t01[i]) * fx;
            out[i] = top + (bot - top) * fy;
        }
        out
    }
}

struct SourceLayer {
    layer_id: LayerId,
    /// Layer tiles before the session (undo diff and cancel).
    before: HashMap<TileCoord, Arc<TileData>>,
    /// Pixels that move: the whole layer, or the lifted selection.
    source: HashMap<TileCoord, Arc<TileData>>,
    /// Selection sessions only: what stays behind in tiles touching the selection
    /// (`None` = transparent). Other tiles keep `before`.
    remainder: HashMap<TileCoord, Option<Arc<TileData>>>,
    mono_t: u8,
}

/// One baked output tile: full 256×256 straight RGBA8.
struct BakedTile {
    layer_idx: usize,
    coord: TileCoord,
    rgba: Vec<u8>,
}

pub struct CpuTransformSession {
    /// Peers' tiles of these layers wait until the session ends.
    _hold: crate::collab::LayerHold,
    doc_id: String,
    doc_w: u32,
    doc_h: u32,
    mode: TransformMode,
    from_selection: bool,
    source_bounds: RectI32,
    affine: AffineState,
    corners: [Point2D; 4],
    layers: Vec<SourceLayer>,
    /// Current deformed bounds clipped to the document.
    deformed: RectI32,
    /// Tiles whose pixels do not show the current transform yet.
    stale: HashSet<TileCoord>,
}

fn rest_affine(b: RectI32) -> AffineState {
    AffineState {
        x: b.x as f64,
        y: b.y as f64,
        width: b.width as f64,
        height: b.height as f64,
        rotation: 0.0,
        skew_x: 0.0,
        skew_y: 0.0,
        flip_x: false,
        flip_y: false,
    }
}

fn rest_corners(b: RectI32) -> [Point2D; 4] {
    let (x, y, w, h) = (b.x as f64, b.y as f64, b.width as f64, b.height as f64);
    [
        Point2D { x, y },
        Point2D { x: x + w, y },
        Point2D { x: x + w, y: y + h },
        Point2D { x, y: y + h },
    ]
}

/// Union of the opaque pixels of `tiles`, without reading more than one tile at a time.
/// When `clip_rect` is `None`, off-canvas tiles are preserved (full-layer transforms).
fn opaque_bounds(
    tiles: &HashMap<TileCoord, Arc<TileData>>,
    clip_rect: Option<RectI32>,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<RectI32> {
    let per_tile: Vec<RectI32> = tiles
        .par_iter()
        .filter_map(|(coord, tile)| {
            let tr = tile_rect(*coord);
            let clipped_tr = match clip_rect {
                Some(clip) => tr.intersect(clip),
                None => tr,
            };
            if clipped_tr.is_empty() {
                return None;
            }
            if let Some(c) = tile.solid_rgba8() {
                return (c[3] > 0).then_some(clipped_tr);
            }
            let px = tile_rgba8(tile, scratch)?;
            let (mut x0, mut y0, mut x1, mut y1) = (i32::MAX, i32::MAX, -1, -1);
            for y in 0..TILE_SIZE {
                let row = &px[y * TILE_SIZE * 4..(y + 1) * TILE_SIZE * 4];
                for x in 0..TILE_SIZE {
                    if row[x * 4 + 3] > 0 {
                        x0 = x0.min(x as i32);
                        x1 = x1.max(x as i32);
                        y0 = y0.min(y as i32);
                        y1 = y1.max(y as i32);
                    }
                }
            }
            (x1 >= 0).then(|| {
                let r = RectI32::new(
                    tr.x + x0,
                    tr.y + y0,
                    (x1 - x0 + 1) as u32,
                    (y1 - y0 + 1) as u32,
                );
                match clip_rect {
                    Some(clip) => r.intersect(clip),
                    None => r,
                }
            })
        })
        .filter(|r| !r.is_empty())
        .collect();
    per_tile.into_iter().reduce(|a, b| a.union(b))
}

impl CpuTransformSession {
    /// Starts a session on the target layers (or the selection) of `doc`. The layer pixels are
    /// left untouched until the first update.
    pub fn begin(
        doc: &Document,
        mode: TransformMode,
        explicit_layer_ids: Option<&[String]>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Self, String> {
        Self::begin_with_options(doc, mode, explicit_layer_ids, false, scratch)
    }

    /// Starts a session, optionally ignoring any active selection so newly imported layers
    /// transform their full uncropped bounds.
    pub fn begin_with_options(
        doc: &Document,
        mode: TransformMode,
        explicit_layer_ids: Option<&[String]>,
        ignore_selection: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Self, String> {
        if !cpu_supports_transform_mode(mode) {
            return Err(CPU_TRANSFORM_UNSUPPORTED_MODE.to_string());
        }
        let target_ids = resolve_transform_target_ids(doc, explicit_layer_ids)?;
        let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
        let selection = if ignore_selection {
            None
        } else {
            doc.selection.as_ref().filter(|s| !s.is_empty())
        };

        let bounds = match selection {
            Some(sel) => sel.bounds.intersect(doc_rect),
            None => target_ids
                .iter()
                .filter_map(|id| doc.layer(id))
                .filter_map(|l| opaque_bounds(&l.grid.tiles, None, scratch))
                .reduce(|a, b| a.union(b))
                .ok_or_else(|| "Selected layer(s) have no opaque pixels to transform".to_string())?,
        };
        if bounds.is_empty() {
            return Err("Empty transform bounds".to_string());
        }

        let mut layers = Vec::with_capacity(target_ids.len());
        for id in &target_ids {
            let Some(layer) = doc.layer(id) else {
                continue;
            };
            let before = layer.grid.snapshot_all_cow(TileKind::Raster);
            let mut source = HashMap::new();
            let mut remainder = HashMap::new();
            match selection {
                None => source = before.clone(),
                Some(sel) => {
                    let lifted: Vec<(TileCoord, Option<TileData>, Option<TileData>)> = tiles_of(bounds)
                        .collect::<Vec<_>>()
                        .into_par_iter()
                        .map(|coord| {
                            let Some(px) = before.get(&coord).and_then(|t| tile_rgba8(t, scratch)) else {
                                return (coord, None, None);
                            };
                            let mask = sel.read_rect(tile_rect(coord));
                            let mut moved = vec![0u8; BYTES_32BIT];
                            let mut stays = px.to_vec();
                            let (mut any_moved, mut any_stays) = (false, false);
                            for (i, &m) in mask.iter().enumerate() {
                                let a = px[i * 4 + 3] as u32;
                                if a == 0 {
                                    continue;
                                }
                                let ma = ((a * m as u32 + 127) / 255) as u8;
                                let sa = ((a * (255 - m as u32) + 127) / 255) as u8;
                                if ma > 0 {
                                    moved[i * 4..i * 4 + 3].copy_from_slice(&px[i * 4..i * 4 + 3]);
                                    moved[i * 4 + 3] = ma;
                                    any_moved = true;
                                }
                                stays[i * 4 + 3] = sa;
                                any_stays |= sa > 0;
                            }
                            let to_tile = |raw: Vec<u8>| {
                                TileData::from_raw_auto_compact(TileFormat::Color32Bit, TileKind::Raster, raw)
                            };
                            (
                                coord,
                                any_moved.then(|| to_tile(moved)),
                                any_stays.then(|| to_tile(stays)),
                            )
                        })
                        .collect();
                    for (coord, moved, stays) in lifted {
                        if let Some(t) = moved {
                            source.insert(coord, Arc::new(t));
                        }
                        remainder.insert(coord, stays.map(Arc::new));
                    }
                }
            }
            layers.push(SourceLayer {
                layer_id: id.clone(),
                before,
                source,
                remainder,
                mono_t: layer.meta.mono_threshold.unwrap_or(128),
            });
        }

        Ok(Self {
            _hold: crate::collab::LayerHold::new(&doc.id, target_ids),
            doc_id: doc.id.clone(),
            doc_w: doc.dimensions.width.max(1),
            doc_h: doc.dimensions.height.max(1),
            mode,
            from_selection: selection.is_some(),
            source_bounds: bounds,
            affine: rest_affine(bounds),
            corners: rest_corners(bounds),
            layers,
            deformed: bounds,
            stale: HashSet::new(),
        })
    }

    pub fn doc_id(&self) -> &str {
        &self.doc_id
    }

    pub fn has_stale(&self) -> bool {
        !self.stale.is_empty()
    }

    fn doc_rect(&self) -> RectI32 {
        RectI32::new(0, 0, self.doc_w, self.doc_h)
    }

    fn allowed_output_bounds(&self) -> RectI32 {
        let doc_rect = self.doc_rect();
        if self.from_selection {
            return doc_rect;
        }
        const MAX_EXTENT: i64 = 24_576;
        let base = doc_rect.union(self.source_bounds);
        let margin = (self.doc_w.max(self.doc_h) as i64).max(4096);
        let mut x0 = base.x as i64 - margin;
        let mut y0 = base.y as i64 - margin;
        let mut x1 = base.right() as i64 + margin;
        let mut y1 = base.bottom() as i64 + margin;
        if x1 - x0 > MAX_EXTENT {
            let cx = (x0 + x1) / 2;
            x0 = cx - MAX_EXTENT / 2;
            x1 = x0 + MAX_EXTENT;
        }
        if y1 - y0 > MAX_EXTENT {
            let cy = (y0 + y1) / 2;
            y0 = cy - MAX_EXTENT / 2;
            y1 = y0 + MAX_EXTENT;
        }
        RectI32::new(
            x0.clamp(i32::MIN as i64 / 2, i32::MAX as i64 / 2) as i32,
            y0.clamp(i32::MIN as i64 / 2, i32::MAX as i64 / 2) as i32,
            (x1 - x0).max(1) as u32,
            (y1 - y0).max(1) as u32,
        )
    }

    fn inverse_map(&self) -> Option<InverseMap> {
        match self.mode {
            TransformMode::Perspective => InverseMap::projective(&self.corners),
            _ => InverseMap::affine(&self.affine),
        }
    }

    fn deformed_corners(&self) -> [Point2D; 4] {
        match self.mode {
            TransformMode::Perspective => self.corners,
            _ => [
                eval_affine_point(&self.affine, 0.0, 0.0),
                eval_affine_point(&self.affine, 1.0, 0.0),
                eval_affine_point(&self.affine, 1.0, 1.0),
                eval_affine_point(&self.affine, 0.0, 1.0),
            ],
        }
    }

    fn compute_deformed_bounds(&self) -> RectI32 {
        let pts = self.deformed_corners();
        let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for p in pts {
            if !(p.x.is_finite() && p.y.is_finite()) {
                return RectI32::empty();
            }
            x0 = x0.min(p.x);
            y0 = y0.min(p.y);
            x1 = x1.max(p.x);
            y1 = y1.max(p.y);
        }
        let clamp = |v: f64| v.clamp(-1.0e9, 1.0e9);
        let (ix0, iy0) = (clamp(x0).floor() as i64 - 2, clamp(y0).floor() as i64 - 2);
        let (ix1, iy1) = (clamp(x1).ceil() as i64 + 2, clamp(y1).ceil() as i64 + 2);
        let allowed = self.allowed_output_bounds();
        let cx0 = ix0.max(allowed.x as i64) as i32;
        let cy0 = iy0.max(allowed.y as i64) as i32;
        let cx1 = ix1.min(allowed.right() as i64) as i32;
        let cy1 = iy1.min(allowed.bottom() as i64) as i32;
        if cx1 <= cx0 || cy1 <= cy0 {
            return RectI32::empty();
        }
        RectI32::new(cx0, cy0, (cx1 - cx0) as u32, (cy1 - cy0) as u32)
    }

    fn mark_stale(&mut self, rect: RectI32) {
        self.stale
            .extend(tiles_of(rect.intersect(self.allowed_output_bounds())));
    }

    /// Applies new handles from the overlay; the pixels follow on the next [`Self::bake`].
    pub fn update(&mut self, payload: TransformUpdatePayload) -> Result<TransformSessionSnapshot, String> {
        if !cpu_supports_transform_mode(payload.mode) {
            return Err(CPU_TRANSFORM_UNSUPPORTED_MODE.to_string());
        }
        self.mode = payload.mode;
        if let Some(a) = payload.affine {
            self.affine = a;
        }
        if let Some(c) = payload.corners {
            self.corners = c;
        }
        let new_bounds = self.compute_deformed_bounds();
        let old = self.deformed;
        self.mark_stale(old);
        self.mark_stale(new_bounds);
        self.deformed = new_bounds;
        Ok(self.snapshot())
    }

    fn base_tile<'a>(&'a self, layer: &'a SourceLayer, coord: TileCoord) -> Option<&'a Arc<TileData>> {
        if !self.from_selection {
            return None;
        }
        match layer.remainder.get(&coord) {
            Some(r) => r.as_ref(),
            None => layer.before.get(&coord),
        }
    }

    /// Bakes one output tile (full 256×256 RGBA8). `with_base` keeps the pixels that do not move.
    fn bake_tile(
        &self,
        layer: &SourceLayer,
        coord: TileCoord,
        map: Option<InverseMap>,
        with_base: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Vec<u8> {
        let tr = tile_rect(coord);
        let mut out = match self.base_tile(layer, coord).filter(|_| with_base) {
            Some(t) => tile_rgba8(t, scratch).map(Cow::into_owned).unwrap_or_else(|| vec![0u8; BYTES_32BIT]),
            None => vec![0u8; BYTES_32BIT],
        };
        let region = tr.intersect(self.deformed);
        let Some(map) = map else {
            return out;
        };
        if region.is_empty() {
            return out;
        }

        let sb = self.source_bounds;
        let (sw, sh) = (sb.width as f64, sb.height as f64);
        let to_src = |x: f64, y: f64| -> Option<(f64, f64)> {
            map.uv(x, y).map(|(u, v)| (sb.x as f64 + u * sw, sb.y as f64 + v * sh))
        };
        // Source area this tile can reach: the image of its corners (lines stay lines).
        let corners = [
            (region.x as f64, region.y as f64),
            (region.right() as f64, region.y as f64),
            (region.x as f64, region.bottom() as f64),
            (region.right() as f64, region.bottom() as f64),
        ];
        let mut reach: Option<(f64, f64, f64, f64)> = None;
        for (x, y) in corners {
            if let Some((sx, sy)) = to_src(x, y) {
                reach = Some(match reach {
                    None => (sx, sy, sx, sy),
                    Some((a, b, c, d)) => (a.min(sx), b.min(sy), c.max(sx), d.max(sy)),
                });
            }
        }
        let reach_rect = match reach {
            Some((x0, y0, x1, y1)) if corners.iter().all(|&(x, y)| to_src(x, y).is_some()) => {
                let c = |v: f64| v.clamp(-1.0e9, 1.0e9);
                let rx0 = c(x0).floor() as i32 - 2;
                let ry0 = c(y0).floor() as i32 - 2;
                let rx1 = c(x1).ceil() as i32 + 2;
                let ry1 = c(y1).ceil() as i32 + 2;
                RectI32::new(rx0, ry0, (rx1 - rx0).max(0) as u32, (ry1 - ry0).max(0) as u32)
            }
            // Part of the tile is beyond the horizon: allow the whole source.
            _ => sb,
        };
        let window = SourceWindow::new(&layer.source, sb, reach_rect, scratch);
        if window.tiles.iter().all(Option::is_none) {
            return out;
        }

        let margin_u = 1.5 / sw.max(1.0);
        let margin_v = 1.5 / sh.max(1.0);
        for y in region.y..region.bottom() {
            let ly = (y - tr.y) as usize;
            for x in region.x..region.right() {
                let Some((u, v)) = map.uv(x as f64 + 0.5, y as f64 + 0.5) else {
                    continue;
                };
                if u < -margin_u || v < -margin_v || u > 1.0 + margin_u || v > 1.0 + margin_v {
                    continue;
                }
                let s = window.sample(sb.x as f64 + u * sw - 0.5, sb.y as f64 + v * sh - 0.5);
                if s[3] <= 1.0 / 512.0 {
                    continue;
                }
                let o = (ly * TILE_SIZE + (x - tr.x) as usize) * 4;
                let da = out[o + 3] as f32 * (1.0 / 255.0);
                let keep = da * (1.0 - s[3]);
                let oa = s[3] + keep;
                let inv = 1.0 / oa;
                for c in 0..3 {
                    let d = out[o + c] as f32 * (1.0 / 255.0);
                    let v = (s[c] + d * keep) * inv;
                    out[o + c] = (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
                }
                out[o + 3] = (oa.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            }
        }
        out
    }

    /// Re-bakes stale tiles inside `only` (all of them when `None`) until `deadline`.
    /// Returns `true` while stale tiles remain inside `only`.
    pub fn bake(
        &mut self,
        doc: &mut Document,
        scratch: Option<&dyn ScratchBackend>,
        only: Option<RectI32>,
        deadline: Option<Instant>,
    ) -> bool {
        let map = self.inverse_map();
        let mut coords: Vec<TileCoord> = self
            .stale
            .iter()
            .copied()
            .filter(|c| only.is_none_or(|r| !tile_rect(*c).intersect(r).is_empty()))
            .collect();
        if coords.is_empty() {
            return false;
        }
        // Start from the middle of the area of interest so the visible center settles first.
        let focus = only.unwrap_or(self.deformed);
        let (fx, fy) = (
            (focus.x + focus.width as i32 / 2).div_euclid(TILE_SIZE_I32),
            (focus.y + focus.height as i32 / 2).div_euclid(TILE_SIZE_I32),
        );
        coords.sort_by_key(|c| (c.tx - fx).abs().max((c.ty - fy).abs()));

        let doc_rect = self.doc_rect();
        let mut wrote = false;
        let mut done = 0usize;
        for batch in coords.chunks(BAKE_BATCH_TILES) {
            let jobs: Vec<(usize, TileCoord)> = batch
                .iter()
                .flat_map(|&c| (0..self.layers.len()).map(move |li| (li, c)))
                .collect();
            let baked: Vec<BakedTile> = jobs
                .into_par_iter()
                .map(|(layer_idx, coord)| BakedTile {
                    layer_idx,
                    coord,
                    rgba: self.bake_tile(&self.layers[layer_idx], coord, map, true, scratch),
                })
                .collect();
            for t in baked {
                let ls = &self.layers[t.layer_idx];
                let Some(layer) = doc.layer_mut(&ls.layer_id) else {
                    continue;
                };
                let tr = tile_rect(t.coord);
                let clipped = if self.from_selection {
                    tr.intersect(doc_rect)
                } else {
                    tr
                };
                if clipped.is_empty() {
                    continue;
                }
                let buf: Cow<[u8]> = if clipped == tr {
                    Cow::Borrowed(&t.rgba)
                } else {
                    let w = clipped.width as usize;
                    let sx = (clipped.x - tr.x) as usize;
                    let sy = (clipped.y - tr.y) as usize;
                    let mut sub = Vec::with_capacity(w * clipped.height as usize * 4);
                    for row in 0..clipped.height as usize {
                        let o = ((sy + row) * TILE_SIZE + sx) * 4;
                        sub.extend_from_slice(&t.rgba[o..o + w * 4]);
                    }
                    Cow::Owned(sub)
                };
                if layer.grid.write_rgba8_rect(&buf, clipped, ls.mono_t, scratch).is_ok() {
                    wrote = true;
                }
            }
            for c in batch {
                self.stale.remove(c);
            }
            done += batch.len();
            if deadline.is_some_and(|d| Instant::now() >= d) {
                break;
            }
        }
        if wrote {
            doc.dirty_for_render = true;
        }
        done < coords.len()
    }

    /// Bakes the current result into new source pixels and resets the handles to its bounds
    /// (mode switches, like the GPU path).
    fn rebase(&mut self, doc: &mut Document, scratch: Option<&dyn ScratchBackend>) {
        self.bake(doc, scratch, None, None);
        let map = self.inverse_map();
        let bounds = self.deformed;
        let coords: Vec<TileCoord> = tiles_of(bounds).collect();
        for li in 0..self.layers.len() {
            let layer = &self.layers[li];
            let new_source: HashMap<TileCoord, Arc<TileData>> = coords
                .par_iter()
                .filter_map(|&c| {
                    let px = self.bake_tile(layer, c, map, false, scratch);
                    px.chunks_exact(4).any(|p| p[3] > 0).then(|| {
                        (c, Arc::new(TileData::from_raw_auto_compact(TileFormat::Color32Bit, TileKind::Raster, px)))
                    })
                })
                .collect();
            self.layers[li].source = new_source;
        }
        if !bounds.is_empty() {
            self.source_bounds = bounds;
        }
        self.affine = rest_affine(self.source_bounds);
        self.corners = rest_corners(self.source_bounds);
        self.deformed = self.source_bounds;
    }

    pub fn switch_mode(
        &mut self,
        doc: &mut Document,
        scratch: Option<&dyn ScratchBackend>,
        next_mode: TransformMode,
    ) -> Result<TransformSessionSnapshot, String> {
        if !cpu_supports_transform_mode(next_mode) {
            return Err(CPU_TRANSFORM_UNSUPPORTED_MODE.to_string());
        }
        if next_mode != self.mode {
            if doc.id == self.doc_id {
                self.rebase(doc, scratch);
            }
            self.mode = next_mode;
        }
        Ok(self.snapshot())
    }

    /// Bakes the rest, records one undo step and ends the session.
    pub fn commit(
        mut self,
        doc: &mut Document,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<TransformCommitResult, String> {
        if doc.id != self.doc_id {
            return Ok(TransformCommitResult {
                modified: false,
                layer_ids: Vec::new(),
                dirty_rect: RectI32::empty(),
            });
        }
        self.bake(doc, scratch, None, None);

        let mut deltas: Vec<CowTileDelta> = Vec::new();
        let mut modified: Vec<LayerId> = Vec::new();
        for ls in &self.layers {
            let Some(layer) = doc.layer(&ls.layer_id) else {
                continue;
            };
            let mut coords: HashSet<TileCoord> = ls.before.keys().copied().collect();
            coords.extend(layer.grid.tiles.keys().copied());
            let mut changed = false;
            for coord in coords {
                let before = ls.before.get(&coord).cloned();
                let after = layer.grid.tiles.get(&coord).cloned();
                let same = match (&before, &after) {
                    (None, None) => true,
                    (Some(a), Some(b)) => Arc::ptr_eq(a, b) || a.version == b.version,
                    _ => false,
                };
                if !same {
                    changed = true;
                    deltas.push(CowTileDelta {
                        layer_id: ls.layer_id.clone(),
                        coord,
                        kind: TileKind::Raster,
                        before,
                        after,
                        remote_epoch: layer.grid.remote_epochs.get(&coord).copied().unwrap_or(0),
                    });
                }
            }
            if changed {
                modified.push(ls.layer_id.clone());
            }
        }

        let dirty_rect = if deltas.is_empty() {
            RectI32::empty()
        } else {
            let primary = modified
                .first()
                .cloned()
                .or_else(|| doc.active_layer_id.clone())
                .unwrap_or_default();
            let label = match self.mode {
                TransformMode::Perspective => "Perspective Transform",
                _ => "Free Transform",
            };
            doc.record_stroke_deltas(&primary, "transform", label, deltas, None, None);
            doc.dirty_for_render = true;
            self.source_bounds.union(self.deformed).intersect(self.doc_rect())
        };
        Ok(TransformCommitResult {
            modified: !modified.is_empty(),
            layer_ids: modified,
            dirty_rect,
        })
    }

    /// Puts the original tiles back (no undo step).
    pub fn cancel(self, doc: Option<&mut Document>) {
        let Some(doc) = doc.filter(|d| d.id == self.doc_id) else {
            return;
        };
        for ls in self.layers {
            if let Some(layer) = doc.layer_mut(&ls.layer_id) {
                layer.grid.tiles = ls.before;
                layer.grid.mark_all_lods_dirty();
                layer.grid.bump_version();
            }
        }
        doc.dirty_for_render = true;
    }

    pub fn snapshot(&self) -> TransformSessionSnapshot {
        let b = self.source_bounds;
        let (x, y, w, h) = (b.x as f64, b.y as f64, b.width as f64, b.height as f64);
        let (cols, rows) = (3usize, 3usize);
        let points = (0..=rows)
            .flat_map(|r| {
                (0..=cols).map(move |c| Point2D {
                    x: x + (c as f64 / cols as f64) * w,
                    y: y + (r as f64 / rows as f64) * h,
                })
            })
            .collect();
        let cage = vec![
            Point2D { x: x - 12.0, y: y - 12.0 },
            Point2D { x: x + w + 12.0, y: y - 12.0 },
            Point2D { x: x + w + 12.0, y: y + h + 12.0 },
            Point2D { x: x - 12.0, y: y + h + 12.0 },
        ];
        TransformSessionSnapshot {
            active: true,
            doc_id: self.doc_id.clone(),
            mode: self.mode,
            target_layer_ids: self.layers.iter().map(|l| l.layer_id.clone()).collect(),
            source_bounds: b,
            affine: self.affine,
            corners: self.corners,
            mesh: MeshState { cols, rows, points },
            puppet: PuppetState {
                pins: Vec::new(),
                mesh_vertices: Vec::new(),
                mesh_triangles: Vec::new(),
            },
            cage: CageState {
                rest_points: cage.clone(),
                points: cage,
                closed: true,
            },
            show_mesh: true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{CanvasColorMode, CanvasDimensions, DocumentManager, LayerNodeMeta};
    use crate::memory::{InMemoryScratchBackend, MemoryBudgetConfig};
    use crate::selection::{SelectionCombineMode, SparseSelectionMask};
    use std::f64::consts::FRAC_PI_2;

    const RED: [u8; 4] = [255, 0, 0, 255];
    const GREEN: [u8; 4] = [0, 255, 0, 255];
    const BLUE: [u8; 4] = [0, 0, 255, 255];
    const YELLOW: [u8; 4] = [255, 255, 0, 255];
    /// Quadrant block: crosses the tile seams at x = 256 and y = 256.
    const BLOCK: (i32, i32, u32, u32) = (200, 180, 120, 80);

    fn make_doc(w: u32, h: u32) -> (DocumentManager, String) {
        let mut mgr =
            DocumentManager::new(MemoryBudgetConfig::default(), Arc::new(InMemoryScratchBackend::new()));
        mgr.create_document(
            "tr",
            "Transform",
            CanvasDimensions { width: w, height: h, dpi: 72 },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
        );
        let doc = mgr.get_document_mut("tr").unwrap();
        let added = doc.add_layer(LayerNodeMeta::new_raster("ink", "ink"), Some(0), true, false);
        (mgr, added.id)
    }

    /// Red / green / blue / yellow quadrants (TL, TR, BL, BR) in `BLOCK`.
    fn paint_quadrants(doc: &mut Document, layer_id: &str) {
        let (bx, by, bw, bh) = BLOCK;
        let mut buf = Vec::with_capacity((bw * bh * 4) as usize);
        for y in 0..bh {
            for x in 0..bw {
                let c = match (x < bw / 2, y < bh / 2) {
                    (true, true) => RED,
                    (false, true) => GREEN,
                    (true, false) => BLUE,
                    (false, false) => YELLOW,
                };
                buf.extend_from_slice(&c);
            }
        }
        let layer = doc.layer_mut(layer_id).unwrap();
        layer.grid.write_rgba8_rect(&buf, RectI32::new(bx, by, bw, bh), 128, None).unwrap();
    }

    fn px(doc: &Document, layer_id: &str, x: i32, y: i32) -> [u8; 4] {
        let rgba = doc
            .layer(layer_id)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
            .unwrap();
        [rgba[0], rgba[1], rgba[2], rgba[3]]
    }

    fn assert_px(doc: &Document, layer_id: &str, x: i32, y: i32, want: [u8; 4]) {
        let got = px(doc, layer_id, x, y);
        let close = got.iter().zip(want.iter()).all(|(a, b)| (*a as i32 - *b as i32).abs() <= 1);
        assert!(close, "pixel ({x}, {y}): got {got:?}, want {want:?}");
    }

    fn assert_clear(doc: &Document, layer_id: &str, x: i32, y: i32) {
        assert_eq!(px(doc, layer_id, x, y)[3], 0, "pixel ({x}, {y}) must be transparent");
    }

    fn affine_payload(a: AffineState) -> TransformUpdatePayload {
        TransformUpdatePayload {
            mode: TransformMode::Affine,
            affine: Some(a),
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: None,
        }
    }

    fn begin(doc: &Document, layer_id: &str, mode: TransformMode) -> CpuTransformSession {
        CpuTransformSession::begin(doc, mode, Some(&[layer_id.to_string()]), None).expect("begin")
    }

    #[test]
    fn begin_finds_opaque_bounds_and_leaves_pixels_alone() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let before = doc.layer(&lid).unwrap().grid.snapshot_all_cow(TileKind::Raster);
        let s = begin(doc, &lid, TransformMode::Affine);
        let (bx, by, bw, bh) = BLOCK;
        assert_eq!(s.snapshot().source_bounds, RectI32::new(bx, by, bw, bh));
        assert!(!s.has_stale());
        let now = &doc.layer(&lid).unwrap().grid.tiles;
        assert!(before.iter().all(|(c, t)| now.get(c).is_some_and(|n| Arc::ptr_eq(n, t))));
        // Whole-layer sessions keep the layer's own tile handles: no pixel copy at all.
        assert!(s.layers[0]
            .source
            .iter()
            .all(|(c, t)| before.get(c).is_some_and(|b| Arc::ptr_eq(b, t))));
    }

    #[test]
    fn move_is_pixel_exact_across_tile_seams() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let mut a = s.snapshot().affine;
        a.x += 250.0;
        a.y += 40.0;
        s.update(affine_payload(a)).unwrap();
        assert!(!s.bake(doc, None, None, None), "unbounded bake leaves nothing stale");
        assert!(!s.has_stale());
        // New block: x 450..570 (crosses x = 512), y 220..300 (crosses y = 256).
        assert_px(doc, &lid, 450, 220, RED);
        assert_px(doc, &lid, 569, 220, GREEN);
        assert_px(doc, &lid, 450, 299, BLUE);
        assert_px(doc, &lid, 569, 299, YELLOW);
        assert_px(doc, &lid, 509, 259, RED);
        assert_px(doc, &lid, 510, 260, YELLOW);
        assert_clear(doc, &lid, 449, 260);
        assert_clear(doc, &lid, 570, 260);
        assert_clear(doc, &lid, 500, 219);
        assert_clear(doc, &lid, 500, 300);
        // The old place is empty.
        assert_clear(doc, &lid, 210, 190);
        assert_clear(doc, &lid, 300, 250);
    }

    #[test]
    fn scale_doubles_the_block() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let mut a = s.snapshot().affine;
        a.width *= 2.0;
        a.height *= 2.0;
        s.update(affine_payload(a)).unwrap();
        s.bake(doc, None, None, None);
        // 200..440 × 180..340; quadrant split at x = 320, y = 260.
        assert_px(doc, &lid, 220, 200, RED);
        assert_px(doc, &lid, 310, 250, RED);
        assert_px(doc, &lid, 330, 200, GREEN);
        assert_px(doc, &lid, 220, 330, BLUE);
        assert_px(doc, &lid, 430, 330, YELLOW);
        assert_clear(doc, &lid, 445, 300);
        assert_clear(doc, &lid, 300, 345);
    }

    #[test]
    fn rotate_quarter_turn_moves_quadrants_clockwise() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let mut a = s.snapshot().affine;
        a.rotation = FRAC_PI_2;
        s.update(affine_payload(a)).unwrap();
        s.bake(doc, None, None, None);
        // Center (260, 220); the rotated block is 80 wide (220..300) and 120 tall (160..280).
        assert_px(doc, &lid, 280, 190, RED);
        assert_px(doc, &lid, 280, 250, GREEN);
        assert_px(doc, &lid, 240, 190, BLUE);
        assert_px(doc, &lid, 240, 250, YELLOW);
        assert!(px(doc, &lid, 260, 165)[3] == 255, "inside the rotated block");
        assert_clear(doc, &lid, 260, 155);
        assert_clear(doc, &lid, 210, 220);
        assert_clear(doc, &lid, 310, 220);
    }

    #[test]
    fn flip_and_skew_follow_the_handles() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let rest = s.snapshot().affine;
        let mut a = rest;
        a.flip_x = true;
        s.update(affine_payload(a)).unwrap();
        s.bake(doc, None, None, None);
        // Mirrored in place (200..320): red and green, blue and yellow swap sides.
        assert_px(doc, &lid, 200, 180, GREEN);
        assert_px(doc, &lid, 319, 180, RED);
        assert_px(doc, &lid, 205, 255, YELLOW);
        assert_px(doc, &lid, 315, 255, BLUE);

        // Horizontal skew 0.5: rows shift by half their distance from the center row (y = 220).
        let mut a = rest;
        a.skew_x = 0.5;
        s.update(affine_payload(a)).unwrap();
        s.bake(doc, None, None, None);
        // Top row (ly = -40) moves 20 px left, bottom row 20 px right.
        assert_px(doc, &lid, 182, 181, RED);
        assert_clear(doc, &lid, 178, 181);
        assert_px(doc, &lid, 338, 258, YELLOW);
        assert_clear(doc, &lid, 342, 258);
        assert_clear(doc, &lid, 205, 258);
        let res = s.commit(doc, None).unwrap();
        assert!(res.modified);
    }

    #[test]
    fn rotated_edges_are_antialiased() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let mut a = s.snapshot().affine;
        a.rotation = 0.5;
        s.update(affine_payload(a)).unwrap();
        s.bake(doc, None, None, None);
        let rgba = doc
            .layer(&lid)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(150, 100, 220, 240), false, None)
            .unwrap();
        let partial = rgba.chunks_exact(4).filter(|p| p[3] > 0 && p[3] < 255).count();
        let solid = rgba.chunks_exact(4).filter(|p| p[3] == 255).count();
        assert!(partial > 100, "bilinear edges expected, got {partial} partial pixels");
        assert!(solid > 8000, "the block interior stays opaque ({solid})");
    }

    #[test]
    fn visible_bake_rewrites_only_tiles_in_view() {
        // 4096² fully painted layer; only a 512² view is baked while dragging.
        let (mut mgr, lid) = make_doc(4096, 4096);
        let doc = mgr.get_document_mut("tr").unwrap();
        let mut raw = vec![0u8; BYTES_32BIT];
        for (i, p) in raw.chunks_exact_mut(4).enumerate() {
            let (x, y) = (i % TILE_SIZE, i / TILE_SIZE);
            p.copy_from_slice(&[(x * 3) as u8, (y * 5) as u8, (x ^ y) as u8, 255]);
        }
        let tile = Arc::new(TileData::from_raw_auto_compact(TileFormat::Color32Bit, TileKind::Raster, raw));
        {
            let layer = doc.layer_mut(&lid).unwrap();
            for ty in 0..16 {
                for tx in 0..16 {
                    layer.grid.set_tile(TileCoord::new(tx, ty), Arc::clone(&tile));
                }
            }
        }
        let want = px(doc, &lid, 1200 - 37, 1100 - 11);
        let want_far = px(doc, &lid, 3000 - 37, 2000 - 11);
        let before = doc.layer(&lid).unwrap().grid.snapshot_all_cow(TileKind::Raster);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let mut a = s.snapshot().affine;
        a.x += 37.0;
        a.y += 11.0;
        s.update(affine_payload(a)).unwrap();
        // 16×16 original tiles plus the preserved off-canvas overhang column/row (17×17 = 289).
        assert_eq!(s.stale.len(), 289);
        let view = RectI32::new(1024, 1024, 512, 512);
        assert!(!s.bake(doc, None, Some(view), None), "every tile in view is baked");
        assert!(s.has_stale());
        assert_eq!(s.stale.len(), 289 - 4, "only the 2×2 tiles in view are baked");
        let now = &doc.layer(&lid).unwrap().grid.tiles;
        for (c, t) in &before {
            let in_view = (4..6).contains(&c.tx) && (4..6).contains(&c.ty);
            assert_eq!(!Arc::ptr_eq(&now[c], t), in_view, "tile {c:?}");
        }
        assert_px(doc, &lid, 1200, 1100, want);
        // The commit bakes the rest.
        let res = s.commit(doc, None).unwrap();
        assert!(res.modified);
        assert_clear(doc, &lid, 20, 500);
        assert_clear(doc, &lid, 500, 5);
        assert_px(doc, &lid, 3000, 2000, want_far);
    }

    #[test]
    fn commit_is_one_undo_step() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let steps = doc.history.len();
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let mut a = s.snapshot().affine;
        a.x += 300.0;
        s.update(affine_payload(a)).unwrap();
        // No bake before the commit: the commit must bake everything itself.
        let res = s.commit(doc, None).unwrap();
        assert!(res.modified);
        assert_eq!(res.layer_ids, vec![lid.clone()]);
        assert_eq!(doc.history.len(), steps + 1);
        assert_px(doc, &lid, 510, 190, RED);
        assert_clear(doc, &lid, 210, 190);

        doc.undo();
        assert_px(doc, &lid, 210, 190, RED);
        assert_clear(doc, &lid, 510, 190);
        doc.redo();
        assert_px(doc, &lid, 510, 190, RED);
        assert_clear(doc, &lid, 210, 190);
    }

    #[test]
    fn cancel_restores_the_original_tiles() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let steps = doc.history.len();
        let before = doc.layer(&lid).unwrap().grid.snapshot_all_cow(TileKind::Raster);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let mut a = s.snapshot().affine;
        a.rotation = 1.0;
        a.x += 40.0;
        s.update(affine_payload(a)).unwrap();
        s.bake(doc, None, None, None);
        assert_clear(doc, &lid, 205, 185);
        s.cancel(Some(doc));
        let now = &doc.layer(&lid).unwrap().grid.tiles;
        assert_eq!(now.len(), before.len());
        assert!(before.iter().all(|(c, t)| now.get(c).is_some_and(|n| Arc::ptr_eq(n, t))));
        assert_eq!(doc.history.len(), steps, "cancel adds no undo step");
        assert_px(doc, &lid, 205, 185, RED);
    }

    #[test]
    fn selection_moves_only_selected_pixels() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        // Select the left half (red over blue).
        let mut sel = SparseSelectionMask::new_empty(1024, 768);
        sel.combine_rect(RectI32::new(200, 180, 60, 80), &vec![255u8; 60 * 80], SelectionCombineMode::Replace);
        doc.selection = Some(sel);
        let mut s = CpuTransformSession::begin(doc, TransformMode::Affine, Some(&[lid.clone()]), None).unwrap();
        assert_eq!(s.snapshot().source_bounds, RectI32::new(200, 180, 60, 80));
        let mut a = s.snapshot().affine;
        a.x += 200.0;
        s.update(affine_payload(a)).unwrap();
        s.commit(doc, None).unwrap();
        assert_px(doc, &lid, 405, 185, RED);
        assert_px(doc, &lid, 405, 255, BLUE);
        assert_clear(doc, &lid, 465, 185);
        assert_clear(doc, &lid, 205, 185);
        assert_clear(doc, &lid, 205, 255);
        // The unselected half stays.
        assert_px(doc, &lid, 300, 185, GREEN);
        assert_px(doc, &lid, 300, 255, YELLOW);
    }

    #[test]
    fn perspective_translation_and_trapezoid() {
        let (mut mgr, lid) = make_doc(1024, 768);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        let mut s = begin(doc, &lid, TransformMode::Affine);
        s.switch_mode(doc, None, TransformMode::Perspective).unwrap();
        let mut c = s.snapshot().corners;
        for p in &mut c {
            p.x += 100.0;
            p.y += 50.0;
        }
        let payload = |corners| TransformUpdatePayload {
            mode: TransformMode::Perspective,
            affine: None,
            corners: Some(corners),
            mesh: None,
            puppet_pins: None,
            cage: None,
        };
        s.update(payload(c)).unwrap();
        s.bake(doc, None, None, None);
        assert_px(doc, &lid, 305, 235, RED);
        assert_px(doc, &lid, 415, 305, YELLOW);
        assert_clear(doc, &lid, 295, 270);

        // Narrow the top edge by 40 px on each side.
        c[0].x += 40.0;
        c[1].x -= 40.0;
        s.update(payload(c)).unwrap();
        s.bake(doc, None, None, None);
        assert_clear(doc, &lid, 310, 232);
        assert_clear(doc, &lid, 410, 232);
        assert_px(doc, &lid, 355, 235, RED);
        assert_px(doc, &lid, 365, 235, GREEN);
        assert_px(doc, &lid, 305, 305, BLUE);
        let res = s.commit(doc, None).unwrap();
        assert!(res.modified);
        let label = doc.history.entries().last().map(|e| e.meta.label.clone());
        assert_eq!(label.as_deref(), Some("Perspective Transform"));
    }

    #[test]
    fn warp_modes_are_refused_with_a_clear_message() {
        let (mut mgr, lid) = make_doc(512, 512);
        let doc = mgr.get_document_mut("tr").unwrap();
        paint_quadrants(doc, &lid);
        for mode in [TransformMode::Mesh, TransformMode::Puppet, TransformMode::Cage] {
            let err = CpuTransformSession::begin(doc, mode, Some(&[lid.clone()]), None).err().unwrap();
            assert!(err.contains("CPU compatibility mode"), "{err}");
        }
        let mut s = begin(doc, &lid, TransformMode::Affine);
        let err = s.switch_mode(doc, None, TransformMode::Mesh).unwrap_err();
        assert!(err.contains("CPU compatibility mode"), "{err}");
        let mut p = affine_payload(s.snapshot().affine);
        p.mode = TransformMode::Cage;
        assert!(s.update(p).unwrap_err().contains("CPU compatibility mode"));
    }

    #[test]
    fn oversized_imported_image_preserves_off_canvas_pixels_and_scales_to_fit() {
        // 1000x1000 canvas with a 1200x1200 imported image centered at (-100, -100)
        // Outer 100px border is BLUE, inner 1000x1000 is RED.
        let (mut mgr, lid) = make_doc(1000, 1000);
        let doc = mgr.get_document_mut("tr").unwrap();
        let (img_w, img_h) = (1200u32, 1200u32);
        let mut rgba = vec![0u8; (img_w * img_h * 4) as usize];
        for y in 0..img_h {
            for x in 0..img_w {
                let is_border = x < 100 || x >= 1100 || y < 100 || y >= 1100;
                let px = if is_border { BLUE } else { RED };
                let off = ((y * img_w + x) * 4) as usize;
                rgba[off..off + 4].copy_from_slice(&px);
            }
        }
        doc.layer_mut(&lid)
            .unwrap()
            .grid
            .write_rgba8_rect(&rgba, RectI32::new(-100, -100, img_w, img_h), 128, None)
            .unwrap();

        // Even when a selection exists on canvas, ignore_selection=true transforms full uncropped bounds
        let mut sel = SparseSelectionMask::new_empty(1000, 1000);
        sel.combine_rect(
            RectI32::new(200, 200, 100, 100),
            &vec![255u8; 100 * 100],
            SelectionCombineMode::Replace,
        );
        doc.selection = Some(sel);

        let mut s = CpuTransformSession::begin_with_options(
            doc,
            TransformMode::Affine,
            Some(&[lid.clone()]),
            true,
            None,
        )
        .unwrap();
        assert_eq!(s.snapshot().source_bounds, RectI32::new(-100, -100, 1200, 1200));

        // Fit 1200x1200 down to 1000x1000 at (0, 0) -> outer BLUE border must now appear inside canvas edges!
        let mut a = s.snapshot().affine;
        a.x = 0.0;
        a.y = 0.0;
        a.width = 1000.0;
        a.height = 1000.0;
        s.update(affine_payload(a)).unwrap();
        s.commit(doc, None).unwrap();

        assert_px(doc, &lid, 20, 20, BLUE);
        assert_px(doc, &lid, 980, 980, BLUE);
        assert_px(doc, &lid, 500, 500, RED);
    }
}
