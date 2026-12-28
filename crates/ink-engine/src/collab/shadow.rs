//! What the room is known to hold, tile by tile, next to what this participant sees.
//!
//! Tiles travel whole. If the room simply kept the last one it received, two people drawing on
//! the same 256×256 tile at the same moment would erase each other's strokes. So every tile sent
//! names the room version it was built on (`base`), and the relay refuses a tile whose base is
//! no longer the newest one unless the newest one is the sender's own. The room's history of a
//! tile is therefore linear: each accepted version contains all the previous ones.
//!
//! [`CollabShadow`] is the client half. It keeps the newest known room version of every tile.
//! A peer's tile replaces the canvas where this participant has nothing unconfirmed; otherwise
//! the unconfirmed local edit is re-applied on top of it and sent again with the new base (the
//! copy already on its way is going to be refused). Edits made while the link was down simply
//! stay unconfirmed and are listed by [`CollabShadow::resume`] after the replay.

use super::masks::{rebase_mask_tile, RoomMasks, MASK_AT};
use super::{apply_tile_delta_packet, tile_digest, AppliedTileDeltaInfo};
use crate::document::{Document, LayerId, LayerNode, LayerType};
use crate::memory::ScratchBackend;
use crate::tiles::{
    CowTileDelta, SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind,
};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

pub(super) type Tile = Option<Arc<TileData>>;

/// Same pixels for sure (the memory pager swaps the `Arc` but keeps the version).
pub(super) fn same_tile(a: Option<&Arc<TileData>>, b: Option<&Arc<TileData>>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => Arc::ptr_eq(a, b) || a.version == b.version,
        _ => false,
    }
}

fn put_tile(grid: &mut SparseLayerGrid, coord: TileCoord, tile: &Tile) {
    match tile {
        Some(t) => grid.set_tile(coord, Arc::clone(t)),
        None => {
            grid.remove_tile(coord);
        }
    }
}

/// One channel of paint estimation: the least coverage that turns `b` into `m` (premultiplied).
#[inline]
fn min_coverage(b: f32, m: f32) -> f32 {
    // Rounding of straight-alpha bytes: smaller differences are not paint.
    const NOISE: f32 = 1.5 / 255.0;
    let d = m - b;
    if d > NOISE && b < 1.0 {
        d / (1.0 - b)
    } else if d < -NOISE {
        -d / b
    } else {
        0.0
    }
}

/// Colours the edit `base -> mine` was painted with, straight `0..1`. Paint on empty pixels shows
/// its colour as it is, and so does the solid middle of a stroke. Knowing the colour, the exact
/// coverage of a soft edge follows even over opaque paint.
fn stroke_colors(base: &[[u8; 4]], mine: &[[u8; 4]]) -> Vec<[f32; 3]> {
    const MAX_COLORS: usize = 6;
    const MIN_PIXELS: u32 = 8;
    let mut seen: HashMap<[u8; 3], (u32, [u32; 3])> = HashMap::new();
    for (b, m) in base.iter().zip(mine) {
        if m == b || m[3] < b[3] {
            continue;
        }
        let shows_color = if b[3] == 0 {
            m[3] >= 48
        } else {
            m[3] == 255
                && (0..3).any(|i| {
                    let ba = b[3] as f32 / 255.0;
                    min_coverage(b[i] as f32 / 255.0 * ba, m[i] as f32 / 255.0) >= 0.5
                })
        };
        if shows_color {
            let e = seen.entry([m[0] >> 3, m[1] >> 3, m[2] >> 3]).or_default();
            e.0 += 1;
            for i in 0..3 {
                e.1[i] += m[i] as u32;
            }
        }
    }
    let mut colors: Vec<_> = seen.into_iter().filter(|(_, (n, _))| *n >= MIN_PIXELS).collect();
    colors.sort_unstable_by_key(|(key, (n, _))| (std::cmp::Reverse(*n), *key));
    colors.truncate(MAX_COLORS);
    colors
        .into_iter()
        .map(|(_, (n, sum))| sum.map(|s| s as f32 / n as f32 / 255.0))
        .collect()
}

/// Coverage and colour of `base -> mine` (premultiplied, alpha last) if one of `colors` explains it.
fn known_paint(base: [f32; 4], mine: [f32; 4], colors: &[[f32; 3]]) -> Option<([f32; 3], f32)> {
    let mut best: Option<(f32, [f32; 3], f32)> = None;
    for &c in colors {
        let full = [c[0], c[1], c[2], 1.0];
        let (mut dot, mut len) = (0.0f32, 0.0f32);
        for i in 0..4 {
            let d = full[i] - base[i];
            dot += (mine[i] - base[i]) * d;
            len += d * d;
        }
        if len < 0.004 {
            continue; // the paint looks like what it covers
        }
        let a = (dot / len).clamp(0.0, 1.0);
        let off = (0..4)
            .map(|i| (base[i] + (full[i] - base[i]) * a - mine[i]).abs())
            .fold(0.0f32, f32::max);
        if off <= 3.0 / 255.0 && best.is_none_or(|(o, ..)| off < o) {
            best = Some((off, c, a));
        }
    }
    best.map(|(_, c, a)| (c, a))
}

/// Re-applies the edit `base -> mine` of one straight-alpha RGBA8 pixel onto `theirs`, as if it
/// had been painted there: strokes are composited over the peer's, erasing scales the peer's alpha.
/// `colors`: see [`stroke_colors`].
fn rebase_rgba8(base: [u8; 4], mine: [u8; 4], theirs: [u8; 4], colors: &[[f32; 3]]) -> [u8; 4] {
    let f = |p: [u8; 4]| -> ([f32; 3], f32) {
        let a = p[3] as f32 / 255.0;
        (
            [
                p[0] as f32 / 255.0 * a,
                p[1] as f32 / 255.0 * a,
                p[2] as f32 / 255.0 * a,
            ],
            a,
        )
    };
    let ((b, ba), (m, ma), (t, ta)) = (f(base), f(mine), f(theirs));
    if mine[3] < base[3] {
        let mut out = theirs;
        out[3] = (ta * (ma / ba) * 255.0).round() as u8;
        return if out[3] == 0 { [0; 4] } else { out };
    }
    let known = known_paint([b[0], b[1], b[2], ba], [m[0], m[1], m[2], ma], colors);
    if let Some((c, a)) = known {
        let out_a = a + ta * (1.0 - a);
        if out_a <= 0.0 {
            return theirs;
        }
        let mut out = [0u8; 4];
        for i in 0..3 {
            out[i] = ((c[i] * a + t[i] * (1.0 - a)) / out_a * 255.0).round().clamp(0.0, 255.0) as u8;
        }
        out[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
        return out;
    }
    let mut a = min_coverage(ba, ma);
    for i in 0..3 {
        a = a.max(min_coverage(b[i], m[i]));
    }
    let a = a.min(1.0);
    // Over opaque paint the true coverage is unknown and `a` is its lower bound: treat strong
    // changes as solid strokes (they win) and faint ones as soft edges (they blend).
    let a = a + (1.0 - a) * (a / 0.5).min(1.0).powi(4) * ba;
    let out_a = a + ta * (1.0 - a);
    if out_a <= 0.0 {
        return [0; 4];
    }
    let mut out = [0u8; 4];
    for i in 0..3 {
        let paint = (m[i] - b[i] * (1.0 - a)).clamp(0.0, a);
        out[i] = ((paint + t[i] * (1.0 - a)) / out_a * 255.0)
            .round()
            .clamp(0.0, 255.0) as u8;
    }
    out[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
    out
}

/// Coverage-only pixel (8-bit gray layers).
pub(super) fn rebase_gray(base: u8, mine: u8, theirs: u8) -> u8 {
    let (b, m, t) = (base as f32, mine as f32, theirs as f32);
    if m < b {
        (t * m / b).round() as u8
    } else {
        let a = (m - b) / (255.0 - b).max(1.0);
        (255.0 * a + t * (1.0 - a)).round().clamp(0.0, 255.0) as u8
    }
}

/// `theirs` with the edit `base -> mine` applied on top. Pixels only one side touched are taken
/// from that side unchanged; unreadable tiles fall back to `theirs`.
pub fn rebase_tile(
    layer_format: TileFormat,
    base: &Tile,
    mine: &Tile,
    theirs: &Tile,
    scratch: Option<&dyn ScratchBackend>,
) -> Tile {
    if same_tile(mine.as_ref(), base.as_ref()) || same_tile(mine.as_ref(), theirs.as_ref()) {
        return theirs.clone();
    }
    if same_tile(theirs.as_ref(), base.as_ref()) {
        return mine.clone();
    }
    let format = match layer_format {
        TileFormat::Monochrome1Bit | TileFormat::Grayscale8Bit => layer_format,
        _ => TileFormat::Color32Bit,
    };
    let raw = |t: &Tile| -> Option<Vec<u8>> {
        match t {
            None => Some(vec![0u8; format.byte_size()]),
            Some(t) if t.format == format => t.materialize_raw(scratch).ok(),
            Some(t) if format == TileFormat::Color32Bit => t.to_rgba8(scratch, false).ok(),
            Some(t) => t.to_format_raw(format, 128, false, scratch).ok(),
        }
    };
    let (Some(b), Some(m), Some(mut out)) = (raw(base), raw(mine), raw(theirs)) else {
        return theirs.clone();
    };
    if b.len() != out.len() || m.len() != out.len() {
        return theirs.clone();
    }
    match format {
        TileFormat::Monochrome1Bit => {
            for ((o, m), b) in out.iter_mut().zip(&m).zip(&b) {
                let changed = m ^ b;
                *o = (*o & !changed) | (m & changed);
            }
        }
        TileFormat::Grayscale8Bit => {
            for ((o, &m), &b) in out.iter_mut().zip(&m).zip(&b) {
                if m != b && m != *o {
                    *o = if *o == b { m } else { rebase_gray(b, m, *o) };
                }
            }
        }
        _ => {
            let (out_px, _) = out.as_chunks_mut::<4>();
            let (m, b) = (m.as_chunks::<4>().0, b.as_chunks::<4>().0);
            let mut colors: Option<Vec<[f32; 3]>> = None;
            for ((o, mine), base) in out_px.iter_mut().zip(m).zip(b) {
                if mine == base || mine == o {
                    continue;
                }
                *o = if o == base {
                    *mine
                } else {
                    let colors = colors.get_or_insert_with(|| stroke_colors(b, m));
                    rebase_rgba8(*base, *mine, *o, colors)
                };
            }
        }
    }
    if crate::tiles::is_raw_empty(format, &out) {
        return None;
    }
    Some(Arc::new(TileData::from_raw_auto_compact(
        format,
        TileKind::Raster,
        out,
    )))
}

// ============================================================================
// Local stroke in progress
// ============================================================================

/// Finishes a stroke whose tiles changed under the pen: `clean_now` holds, for every such tile,
/// the layer's current state without the stroke. The stroke was composited onto `painted_on`
/// (the state it started from), so it is moved onto the current state, and history records the
/// current state as "before" so undoing the stroke never takes the peer's work with it.
pub fn rebase_finished_stroke(
    grid: &mut SparseLayerGrid,
    deltas: &mut Vec<CowTileDelta>,
    cleared: &mut Vec<TileCoord>,
    clean_now: &HashMap<TileCoord, Tile>,
    painted_on: impl Fn(TileCoord) -> Tile,
    scratch: Option<&dyn ScratchBackend>,
) {
    if clean_now.is_empty() {
        return;
    }
    let format = grid.format;
    for (&coord, theirs) in clean_now {
        let Some(d) = deltas
            .iter_mut()
            .find(|d| d.kind == TileKind::Raster && d.coord == coord)
        else {
            // The stroke left nothing here: the tile is just the peer's.
            put_tile(grid, coord, theirs);
            cleared.retain(|c| *c != coord);
            continue;
        };
        let base = painted_on(coord);
        if !same_tile(base.as_ref(), theirs.as_ref()) {
            let merged = rebase_tile(format, &base, &d.after, theirs, scratch);
            put_tile(grid, coord, &merged);
            cleared.retain(|c| *c != coord);
            if merged.is_none() {
                cleared.push(coord);
            }
            d.after = merged;
        }
        d.before = theirs.clone();
    }
}

/// [`rebase_finished_stroke`] of a stroke on the layer mask.
pub fn rebase_finished_mask_stroke(
    grid: &mut SparseLayerGrid,
    deltas: &mut [CowTileDelta],
    clean_now: &HashMap<TileCoord, Tile>,
    painted_on: impl Fn(TileCoord) -> Tile,
    scratch: Option<&dyn ScratchBackend>,
) {
    let default = grid.mask_default_value;
    for (&coord, theirs) in clean_now {
        let mut result = theirs.clone();
        if let Some(d) = deltas
            .iter_mut()
            .find(|d| d.kind == TileKind::Mask && d.coord == coord)
        {
            result = rebase_mask_tile(default, &painted_on(coord), &d.after, theirs, scratch);
            d.after = result.clone();
            d.before = theirs.clone();
        }
        match result {
            Some(t) => grid.mask_tiles.insert(coord, t),
            None => grid.mask_tiles.remove(&coord),
        };
    }
}

// ============================================================================
// Layers in the hands of a modal tool
// ============================================================================

/// Transform, Liquify and Retouch start from the layer as it was when they began and write the
/// result back at the end. While one of them runs, the peers' tiles of its layers are kept aside
/// ([`CollabShadow::flush`]); then they arrive like any tile that crossed a local edit on its way.
#[derive(Debug)]
pub struct LayerHold(u64);

/// Hold id, document, layers.
static HOLDS: Mutex<Vec<(u64, String, Vec<LayerId>)>> = Mutex::new(Vec::new());

/// Document and layer of every tool that ended since the shadow last looked.
static RELEASED: Mutex<Vec<(String, LayerId)>> = Mutex::new(Vec::new());

impl LayerHold {
    pub fn new(doc_id: &str, layers: Vec<LayerId>) -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        HOLDS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((id, doc_id.to_string(), layers));
        Self(id)
    }
}

impl Drop for LayerHold {
    fn drop(&mut self) {
        let mut holds = HOLDS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = holds.iter().position(|(id, ..)| *id == self.0) {
            let (_, doc_id, layers) = holds.swap_remove(i);
            drop(holds);
            let mut released = RELEASED.lock().unwrap_or_else(|e| e.into_inner());
            for l in layers {
                let entry = (doc_id.clone(), l);
                if !released.contains(&entry) {
                    released.push(entry);
                }
            }
        }
    }
}

/// Whether a modal tool still has layers of this document.
pub fn has_layer_holds(doc_id: &str) -> bool {
    HOLDS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|(_, d, _)| d == doc_id)
}

/// Whether a modal tool has the layer, whichever document it is in.
pub fn is_layer_held(layer_id: &str) -> bool {
    HOLDS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|(_, _, layers)| layers.iter().any(|l| l == layer_id))
}

fn is_held(doc_id: &str, layer_id: &str) -> bool {
    HOLDS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|(_, d, layers)| d == doc_id && layers.iter().any(|l| l == layer_id))
}

/// A peer's tile waiting for the end of a modal tool.
struct WaitingTile {
    layer_id: LayerId,
    coord: TileCoord,
    packet: Vec<u8>,
    version: u32,
}

// ============================================================================
// Shadow of the room
// ============================================================================

/// One layer as the room holds it. A tile missing from `tiles` is empty since version `floor`.
#[derive(Default)]
struct RoomLayer {
    floor: u32,
    tiles: HashMap<TileCoord, (u32, Tile)>,
}

impl RoomLayer {
    fn of(grid: &SparseLayerGrid, version: u32) -> Self {
        Self {
            floor: version,
            tiles: grid
                .tiles
                .iter()
                .map(|(c, t)| (*c, (version, Some(Arc::clone(t)))))
                .collect(),
        }
    }

    fn get(&self, coord: TileCoord) -> (u32, Tile) {
        self.tiles.get(&coord).cloned().unwrap_or((self.floor, None))
    }
}

/// A tile on its way to the relay.
#[derive(Debug, Clone)]
pub struct OutgoingTile {
    pub coord: TileCoord,
    pub tile: Option<Arc<TileData>>,
    /// Room version the pixels were built on.
    pub base: u32,
    /// Names this very copy in the relay's verdict.
    pub token: u32,
}

struct OfflineEdit {
    layer_id: LayerId,
    coord: TileCoord,
    base: Tile,
    mine: Tile,
    remade: bool,
}

/// Tiles this participant must send (again) so the room matches the local canvas. [`MASK_AT`]
/// stands for the layer's mask.
pub type DirtyTiles = HashMap<LayerId, Vec<TileCoord>>;

#[derive(Default)]
pub struct CollabShadow {
    doc_id: String,
    layers: HashMap<LayerId, RoomLayer>,
    in_flight: HashMap<(LayerId, TileCoord), Vec<(u32, Tile)>>,
    next_token: u32,
    clears: Vec<(u32, LayerId)>,
    offline: Vec<OfflineEdit>,
    waiting: Vec<WaitingTile>,
    /// Layers left out of [`Self::dirty`] because a modal tool had them.
    unchecked: Vec<LayerId>,
    /// Unconfirmed tiles that Transform, Liquify or Retouch made. A peer's stroke that crossed
    /// them goes on top of the result; the other way round, moving the layer would cut it up.
    remade: HashSet<(LayerId, TileCoord)>,
    masks: RoomMasks,
}

/// Text and stroke-bearing vector layers are drawn by every participant from their own data
/// (fonts may differ), never from tiles, so their pixels are not merged.
fn is_drawn_by_peers(layer: &LayerNode) -> bool {
    match layer.meta.layer_type {
        LayerType::Text => true,
        LayerType::Vector => layer
            .meta
            .vector_strokes
            .as_ref()
            .and_then(|s| s.as_array())
            .is_some_and(|s| !s.is_empty()),
        _ => false,
    }
}

impl CollabShadow {
    /// `room_matches_doc`: the whole document is what the room holds (hosting starts). Otherwise
    /// layers are tracked as their first tile arrives or is drawn (a guest joining).
    pub fn new(doc: &Document, room_matches_doc: bool) -> Self {
        let mut s = Self {
            doc_id: doc.id.clone(),
            ..Self::default()
        };
        if room_matches_doc {
            for l in &doc.layers {
                s.layers.insert(l.meta.id.clone(), RoomLayer::of(&l.grid, 0));
            }
            s.masks.reset(doc, 0);
        }
        s.note_remade(doc);
        s.remade.clear();
        s
    }

    pub fn is_for(&self, doc_id: &str) -> bool {
        self.doc_id == doc_id
    }

    /// Marks what modal tools that ended since the last call left behind.
    fn note_remade(&mut self, doc: &Document) {
        let ended: Vec<LayerId> = {
            let mut released = RELEASED.lock().unwrap_or_else(|e| e.into_inner());
            if released.is_empty() {
                return;
            }
            released.extract_if(.., |(d, _)| *d == doc.id).map(|(_, l)| l).collect()
        };
        for id in ended {
            let Some(layer) = doc.layer(&id) else { continue };
            let known = self.layers.get(&id);
            let coords = layer.grid.tiles.keys().chain(known.iter().flat_map(|k| k.tiles.keys()));
            for &c in coords {
                let before = known.map(|k| k.get(c).1);
                if before.is_none_or(|b| !same_tile(b.as_ref(), layer.grid.tiles.get(&c))) {
                    self.remade.insert((id.clone(), c));
                }
            }
        }
    }

    /// Applies one mask packet of the room (see [`super::MASK_PACKET_HEADER_BYTES`]). `true` =
    /// the merged mask must be sent back.
    pub fn apply_remote_mask(
        &mut self,
        doc: &mut Document,
        layer_id: &str,
        packet: &[u8],
        version: u32,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<bool, String> {
        self.masks.apply_remote(doc, layer_id, packet, version, scratch)
    }

    /// The mask of `layer_id` was removed, or a new one was created in its place.
    pub fn forget_mask(&mut self, doc_id: &str, layer_id: &str) {
        if doc_id == self.doc_id {
            self.masks.forget(layer_id);
        }
    }

    /// Registers the layer's current mask for sending: `(token, base)`.
    pub fn prepare_mask(&mut self, doc: &Document, layer_id: &str) -> Option<(u32, u32)> {
        let grid = &doc.layer(layer_id).filter(|_| doc.id == self.doc_id)?.grid;
        self.next_token = self.next_token.wrapping_add(1);
        let base = self.masks.prepare_send(grid, layer_id, self.next_token)?;
        Some((self.next_token, base))
    }

    /// Room version the current pixels of `coord` are built on.
    pub fn base_of(&self, layer_id: &str, coord: TileCoord) -> u32 {
        self.layers.get(layer_id).map_or(0, |l| l.get(coord).0)
    }

    /// Applies one tile packet of the room. `true` = the tile now also holds local work the room
    /// does not have and must be sent back.
    pub fn apply_remote(
        &mut self,
        doc: &mut Document,
        layer_id: &str,
        packet: &[u8],
        version: u32,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(AppliedTileDeltaInfo, bool), String> {
        let bump_remote_epoch = true;
        let tracked = doc.id == self.doc_id
            && doc.layer(layer_id).is_some_and(|l| !is_drawn_by_peers(l));
        if !tracked || packet.len() < super::TILE_PACKET_HEADER_BYTES {
            let info = apply_tile_delta_packet(doc, layer_id, packet, bump_remote_epoch, scratch)?;
            return Ok((info, false));
        }
        let at = |o: usize| i32::from_le_bytes([packet[o], packet[o + 1], packet[o + 2], packet[o + 3]]);
        let coord = TileCoord::new(at(0), at(4));
        if is_held(&doc.id, layer_id) {
            // A partial tile patches the ones before it; any other replaces them.
            if packet[13] != super::TILE_CODEC_SUBRECT_LZ4 {
                self.waiting.retain(|w| w.coord != coord || w.layer_id != layer_id);
            }
            self.waiting.push(WaitingTile {
                layer_id: layer_id.to_string(),
                coord,
                packet: packet.to_vec(),
                version,
            });
            let info = AppliedTileDeltaInfo {
                layer_id: layer_id.to_string(),
                tx: coord.tx,
                ty: coord.ty,
                codec: packet[13],
                cleared: false,
            };
            return Ok((info, false));
        }
        self.note_remade(doc);
        let grid = &doc.layer(layer_id).expect("checked above").grid;
        let format = grid.format;
        let mine = grid.tiles.get(&coord).cloned();
        let known = self
            .layers
            .entry(layer_id.to_string())
            .or_insert_with(|| RoomLayer::of(grid, 0));
        let (known_version, base) = known.get(coord);
        if version < known_version {
            // Replayed after its author's verdict or a newer tile already got here.
            let info = AppliedTileDeltaInfo {
                layer_id: layer_id.to_string(),
                tx: coord.tx,
                ty: coord.ty,
                codec: packet[13],
                cleared: false,
            };
            return Ok((info, false));
        }
        let clean = same_tile(mine.as_ref(), base.as_ref());
        // Drawn while the link was down, over a tile the snapshot brings only now.
        let offline = self
            .offline
            .iter()
            .position(|e| clean && e.coord == coord && e.layer_id == layer_id)
            .map(|i| self.offline.swap_remove(i));
        if !clean {
            // Partial tiles patch what the room holds, not the local edit.
            put_tile(&mut doc.layer_mut(layer_id).expect("checked above").grid, coord, &base);
        }
        let applied = apply_tile_delta_packet(doc, layer_id, packet, bump_remote_epoch, scratch);
        let grid = &mut doc.layer_mut(layer_id).expect("checked above").grid;
        let info = match applied {
            Ok(info) => info,
            Err(e) => {
                put_tile(grid, coord, &mine);
                return Err(e);
            }
        };
        let theirs = grid.tiles.get(&coord).cloned();
        known.tiles.insert(coord, (version, theirs.clone()));
        let key = (layer_id.to_string(), coord);
        let (clean, base, mine) = match offline {
            Some(e) => {
                if e.remade {
                    self.remade.insert(key.clone());
                }
                (false, e.base, e.mine)
            }
            None => (clean, base, mine),
        };
        if clean {
            self.remade.remove(&key);
            return Ok((info, false));
        }
        let digest = |t: &Tile| t.as_ref().and_then(|t| tile_digest(t, format, scratch));
        let theirs_digest = digest(&theirs);
        // A tile sent before the link dropped comes back in the replay: that is its confirmation.
        let own = self
            .in_flight
            .get(&key)
            .is_some_and(|sent| sent.iter().any(|(_, t)| digest(t) == theirs_digest));
        let merged = if own {
            mine
        } else if self.remade.contains(&key) {
            rebase_tile(format, &base, &theirs, &mine, scratch)
        } else {
            rebase_tile(format, &base, &mine, &theirs, scratch)
        };
        let resend = !own && digest(&merged) != theirs_digest;
        put_tile(grid, coord, &merged);
        Ok((info, resend))
    }

    /// Applies the tiles that waited for a modal tool which has ended meanwhile. Returns the
    /// layers that changed and the tiles to send back.
    pub fn flush(
        &mut self,
        doc: &mut Document,
        scratch: Option<&dyn ScratchBackend>,
    ) -> (Vec<LayerId>, DirtyTiles) {
        let mut changed = Vec::new();
        let mut resend = DirtyTiles::new();
        if doc.id == self.doc_id {
            self.note_remade(doc);
        }
        if doc.id != self.doc_id || (self.waiting.is_empty() && self.unchecked.is_empty()) {
            return (changed, resend);
        }
        let (still, ready): (Vec<_>, Vec<_>) = std::mem::take(&mut self.waiting)
            .into_iter()
            .partition(|w| is_held(&doc.id, &w.layer_id));
        self.waiting = still;
        for w in ready {
            match self.apply_remote(doc, &w.layer_id, &w.packet, w.version, scratch) {
                Ok((_, send_back)) => {
                    if send_back {
                        let list = resend.entry(w.layer_id.clone()).or_default();
                        if !list.contains(&w.coord) {
                            list.push(w.coord);
                        }
                    }
                    if !changed.contains(&w.layer_id) {
                        changed.push(w.layer_id);
                    }
                }
                Err(e) => eprintln!("[collab] waiting tile rejected: {e}"),
            }
        }
        if self.unchecked.iter().any(|l| !is_held(&doc.id, l)) {
            let ready = std::mem::take(&mut self.unchecked);
            for (layer_id, coords) in self.dirty_tiles(doc, scratch) {
                if ready.contains(&layer_id) {
                    resend.insert(layer_id, coords);
                }
            }
        }
        (changed, resend)
    }

    /// Turns a copy of the document into what the room holds on layers a modal tool has: for a
    /// joining guest and for checksums, which must not see its half-finished state.
    pub fn show_room_state(&self, copy: &mut Document, scratch: Option<&dyn ScratchBackend>) {
        if copy.id != self.doc_id {
            return;
        }
        for (layer_id, known) in &self.layers {
            if !is_held(&copy.id, layer_id) {
                continue;
            }
            let Some(layer) = copy.layer_mut(layer_id).filter(|l| !is_drawn_by_peers(l)) else {
                continue;
            };
            layer.grid.tiles = known
                .tiles
                .iter()
                .filter_map(|(c, (_, t))| Some((*c, Arc::clone(t.as_ref()?))))
                .collect();
            for ((l, coord), sent) in &self.in_flight {
                if let (true, Some((_, tile))) = (l == layer_id, sent.last()) {
                    put_tile(&mut layer.grid, *coord, tile);
                }
            }
            for w in self.waiting.iter().filter(|w| w.layer_id == *layer_id) {
                let _ = apply_tile_delta_packet(copy, layer_id, &w.packet, false, scratch);
            }
        }
    }

    /// Prepares tiles for sending and remembers them until the relay's verdict. `captured` are
    /// the pixels one operation left behind with the version they were built on; a tile the room
    /// changed since then goes out in its current, already merged state instead.
    pub fn prepare_send(
        &mut self,
        doc: &Document,
        layer_id: &str,
        captured: Vec<(TileCoord, Tile, u32)>,
    ) -> Vec<OutgoingTile> {
        if doc.id == self.doc_id {
            self.note_remade(doc);
        }
        let grid = doc.layer(layer_id).map(|l| &l.grid);
        captured
            .into_iter()
            .map(|(coord, tile, base)| {
                let now = self.base_of(layer_id, coord);
                let tile = match grid {
                    Some(g) if now != base => g.tile_without_live_stroke(coord),
                    _ => tile,
                };
                self.next_token = self.next_token.wrapping_add(1);
                self.in_flight
                    .entry((layer_id.to_string(), coord))
                    .or_default()
                    .push((self.next_token, tile.clone()));
                OutgoingTile {
                    coord,
                    tile,
                    base: now,
                    token: self.next_token,
                }
            })
            .collect()
    }

    /// The relay accepted the copy `token` as room version `Some(version)`, or refused it
    /// (`None`): then a newer tile has arrived, or is about to, and carries the edit along.
    pub fn verdict(&mut self, layer_id: &str, coord: TileCoord, token: u32, accepted: Option<u32>) {
        if coord == MASK_AT {
            return self.masks.verdict(layer_id, token, accepted);
        }
        let key = (layer_id.to_string(), coord);
        let Some(sent) = self.in_flight.get_mut(&key) else {
            return;
        };
        let Some(i) = sent.iter().position(|(t, _)| *t == token) else {
            return;
        };
        let (_, tile) = sent.drain(..=i).next_back().expect("position is in range");
        if sent.is_empty() {
            self.in_flight.remove(&key);
            if accepted.is_some() {
                self.remade.remove(&key);
            }
        }
        if let Some(version) = accepted {
            self.layers
                .entry(key.0)
                .or_default()
                .tiles
                .insert(coord, (version, tile));
        }
    }

    /// This participant is about to empty the layer for everyone; `barrier` follows that message.
    pub fn track_cleared(&mut self, barrier: u32, layer_id: &str) {
        self.clears.push((barrier, layer_id.to_string()));
    }

    /// The relay has processed everything sent before `barrier`.
    pub fn barrier_passed(&mut self, barrier: u32, version: u32) {
        if let Some(i) = self.clears.iter().position(|(b, _)| *b == barrier) {
            let (_, layer) = self.clears.remove(i);
            self.layers.insert(
                layer,
                RoomLayer {
                    floor: version,
                    tiles: HashMap::new(),
                },
            );
        }
    }

    /// First local edit of a layer nobody has sent tiles for: everything else in it is shared.
    pub fn note_local_edit(&mut self, doc: &Document, layer_id: &str, coords: &[TileCoord]) {
        if doc.id != self.doc_id || self.layers.contains_key(layer_id) {
            return;
        }
        if let Some(l) = doc.layer(layer_id) {
            let mut known = RoomLayer::of(&l.grid, 0);
            for c in coords {
                known.tiles.remove(c);
            }
            self.layers.insert(layer_id.to_string(), known);
        }
    }

    /// The layer (or, with `None`, the whole document) was changed by an operation every
    /// participant performs identically (remote clear, canvas resize).
    pub fn reset(&mut self, doc: &Document, layer_id: Option<&str>, version: u32) {
        if doc.id != self.doc_id {
            return;
        }
        let affected = |id: &str| layer_id.is_none_or(|l| l == id);
        self.in_flight.retain(|(l, _), _| !affected(l));
        self.clears.retain(|(_, l)| !affected(l));
        self.remade.retain(|(l, _)| !affected(l));
        if layer_id.is_none() {
            self.masks.reset(doc, version);
        }
        self.layers.retain(|id, _| !affected(id));
        for l in doc.layers.iter().filter(|l| affected(&l.meta.id)) {
            self.layers
                .insert(l.meta.id.clone(), RoomLayer::of(&l.grid, version));
        }
    }

    fn dirty_tiles(&mut self, doc: &Document, scratch: Option<&dyn ScratchBackend>) -> DirtyTiles {
        let mut out = DirtyTiles::new();
        if doc.id != self.doc_id {
            return out;
        }
        for l in doc.layers.iter().filter(|l| !is_drawn_by_peers(l)) {
            let Some(known) = self.layers.get(&l.meta.id) else {
                continue;
            };
            if is_held(&doc.id, &l.meta.id) {
                if !self.unchecked.contains(&l.meta.id) {
                    self.unchecked.push(l.meta.id.clone());
                }
                continue;
            }
            let digest = |t: Option<&Arc<TileData>>| {
                t.and_then(|t| tile_digest(t, l.grid.format, scratch))
            };
            let mut coords: Vec<TileCoord> = known
                .tiles
                .keys()
                .chain(l.grid.tiles.keys().filter(|c| !known.tiles.contains_key(c)))
                .copied()
                .filter(|c| {
                    let (k, g) = (known.get(*c).1, l.grid.tiles.get(c));
                    !same_tile(k.as_ref(), g) && digest(k.as_ref()) != digest(g)
                })
                .collect();
            if !coords.is_empty() {
                coords.sort_unstable_by_key(|c| (c.ty, c.tx));
                out.insert(l.meta.id.clone(), coords);
            }
        }
        out
    }

    /// The document is about to be replaced by the room's snapshot: keeps the unconfirmed edits.
    pub fn stash_offline(&mut self, doc: &Document, scratch: Option<&dyn ScratchBackend>) {
        if doc.id == self.doc_id {
            self.note_remade(doc);
            self.masks.stash(doc, scratch);
        }
        for (layer_id, coords) in self.dirty_tiles(doc, scratch) {
            let known = &self.layers[&layer_id];
            let grid = &doc.layer(&layer_id).expect("dirty layer exists").grid;
            for coord in coords {
                self.offline.push(OfflineEdit {
                    coord,
                    base: known.get(coord).1,
                    mine: grid.tiles.get(&coord).cloned(),
                    remade: self.remade.contains(&(layer_id.clone(), coord)),
                    layer_id: layer_id.clone(),
                });
            }
        }
    }

    pub fn take_offline_from(&mut self, old: &mut CollabShadow) {
        self.offline.append(&mut old.offline);
        self.masks.take_offline_from(&mut old.masks);
    }

    /// The missed operations are applied: returns every tile where this participant is ahead of
    /// the room (drawn while the link was down, or lost on the way).
    pub fn resume(&mut self, doc: &mut Document, scratch: Option<&dyn ScratchBackend>) -> DirtyTiles {
        if doc.id != self.doc_id {
            return DirtyTiles::new();
        }
        // `in_flight` stays: a tile sent before the link dropped may still come back in the replay.
        self.clears.clear();
        for e in std::mem::take(&mut self.offline) {
            let Some(layer) = doc.layer_mut(&e.layer_id) else {
                continue;
            };
            let grid = &mut layer.grid;
            self.layers
                .entry(e.layer_id)
                .or_insert_with(|| RoomLayer::of(grid, 0));
            let theirs = grid.tiles.get(&e.coord).cloned();
            let merged = if e.remade {
                rebase_tile(grid.format, &e.base, &theirs, &e.mine, scratch)
            } else {
                rebase_tile(grid.format, &e.base, &e.mine, &theirs, scratch)
            };
            put_tile(grid, e.coord, &merged);
            doc.dirty_for_render = true;
        }
        let masks = self.masks.resume(doc, scratch);
        let mut out = self.dirty_tiles(doc, scratch);
        for layer_id in masks {
            out.entry(layer_id).or_default().push(MASK_AT);
        }
        out
    }
}

/// [`CollabShadow::flush`] of the current session.
pub fn flush_waiting_tiles(
    doc: &mut Document,
    scratch: Option<&dyn ScratchBackend>,
) -> (Vec<LayerId>, DirtyTiles) {
    with_shadow(|s| s.as_mut().map(|s| s.flush(doc, scratch)).unwrap_or_default())
}

/// [`CollabShadow::show_room_state`] of the current session.
pub fn show_room_state(copy: &mut Document, scratch: Option<&dyn ScratchBackend>) {
    with_shadow(|s| {
        if let Some(s) = s {
            s.show_room_state(copy, scratch);
        }
    });
}

static SHADOW: Mutex<Option<CollabShadow>> = Mutex::new(None);

/// Runs `f` on the session's shadow (`None` = no session, or a host that does not check tile versions).
/// Lock order: the document lock first, then this one.
pub fn with_shadow<R>(f: impl FnOnce(&mut Option<CollabShadow>) -> R) -> R {
    f(&mut SHADOW.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Applies a packet of the room under everything local that must survive it: unconfirmed edits
/// and the stroke currently being drawn. `true` = the tile must be sent back merged.
pub fn apply_room_tile(
    doc: &mut Document,
    layer_id: &str,
    packet: &[u8],
    version: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(AppliedTileDeltaInfo, bool), String> {
    // The CPU renderer keeps its unfinished stroke in the layer: merge below it.
    let covered = doc.layer_mut(layer_id).filter(|_| packet.len() >= 8).and_then(|layer| {
        let at = |o: usize| {
            i32::from_le_bytes([packet[o], packet[o + 1], packet[o + 2], packet[o + 3]])
        };
        let coord = TileCoord::new(at(0), at(4));
        let clean = layer.grid.live_clean.get(&coord).cloned()?;
        let shown = layer.grid.tiles.get(&coord).cloned();
        put_tile(&mut layer.grid, coord, &clean);
        Some((coord, clean, shown))
    });
    let result = with_shadow(|s| match s {
        Some(s) => s.apply_remote(doc, layer_id, packet, version, scratch),
        None => apply_tile_delta_packet(doc, layer_id, packet, true, scratch)
            .map(|i| (i, false)),
    });
    if let (Some((coord, clean, shown)), Some(layer)) = (covered, doc.layer_mut(layer_id)) {
        let now = layer.grid.tiles.get(&coord).cloned();
        let visible = rebase_tile(layer.grid.format, &clean, &shown, &now, scratch);
        put_tile(&mut layer.grid, coord, &visible);
        layer.grid.live_clean.insert(coord, now);
    }
    result
}
