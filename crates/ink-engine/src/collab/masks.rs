//! Layer masks next to what the room holds (the mask half of [`super::CollabShadow`]).
//!
//! A mask travels whole and names the room version it was built on, exactly like a tile. The
//! relay refuses an outdated one, and its author merges the edit onto the newer mask pixel by
//! pixel and sends the result.

use super::shadow::{rebase_gray, same_tile, Tile};
use crate::document::{Document, LayerId};
use crate::memory::ScratchBackend;
use crate::tiles::{
    RectI32, SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind, BYTES_8BIT, TILE_SIZE,
};
use std::collections::HashMap;
use std::sync::Arc;

/// The mask of a layer in lists of tiles and in the relay's verdicts.
pub const MASK_AT: TileCoord = TileCoord { tx: i32::MIN + 1, ty: 0 };

/// `[full: u8][solid: u8][x, y, width, height: u32 LE]`, then the pixels (one byte if solid).
pub const MASK_PACKET_HEADER_BYTES: usize = 18;

fn mask_raw(
    tile: Option<&Arc<TileData>>,
    default: u8,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<Vec<u8>> {
    match tile {
        None => Some(vec![default; BYTES_8BIT]),
        Some(t) => t.materialize_raw(scratch).ok().filter(|r| r.len() == BYTES_8BIT),
    }
}

fn mask_tile(raw: Vec<u8>, default: u8) -> Tile {
    (raw.iter().any(|&v| v != default)).then(|| {
        Arc::new(TileData::from_raw_auto_compact(
            TileFormat::Grayscale8Bit,
            TileKind::Mask,
            raw,
        ))
    })
}

/// `theirs` with the edit `base -> mine` applied on top.
fn rebase_mask_raw(base: &[u8], mine: &[u8], theirs: &mut [u8]) {
    for ((t, &m), &b) in theirs.iter_mut().zip(mine).zip(base) {
        if m != b && m != *t {
            *t = if *t == b { m } else { rebase_gray(b, m, *t) };
        }
    }
}

/// [`super::rebase_tile`] for mask tiles: a missing tile is filled with `default`.
pub(super) fn rebase_mask_tile(
    default: u8,
    base: &Tile,
    mine: &Tile,
    theirs: &Tile,
    scratch: Option<&dyn ScratchBackend>,
) -> Tile {
    if same_tile(mine.as_ref(), base.as_ref()) {
        return theirs.clone();
    }
    if same_tile(theirs.as_ref(), base.as_ref()) {
        return mine.clone();
    }
    let raw = |t: &Tile| mask_raw(t.as_ref(), default, scratch);
    let (Some(b), Some(m), Some(mut out)) = (raw(base), raw(mine), raw(theirs)) else {
        return theirs.clone();
    };
    rebase_mask_raw(&b, &m, &mut out);
    mask_tile(out, default)
}

#[derive(Clone)]
struct MaskImage {
    default: u8,
    tiles: HashMap<TileCoord, Arc<TileData>>,
}

impl MaskImage {
    fn blank(default: u8) -> Self {
        Self { default, tiles: HashMap::new() }
    }

    /// The layer's mask without a CPU stroke in progress.
    fn of(grid: &SparseLayerGrid) -> Option<Self> {
        if !grid.has_mask {
            return None;
        }
        let mut tiles = grid.mask_tiles.clone();
        for (c, clean) in &grid.live_clean_mask {
            match clean {
                Some(t) => tiles.insert(*c, Arc::clone(t)),
                None => tiles.remove(c),
            };
        }
        Some(Self { default: grid.mask_default_value, tiles })
    }

    fn raw(&self, c: TileCoord, scratch: Option<&dyn ScratchBackend>) -> Option<Vec<u8>> {
        mask_raw(self.tiles.get(&c), self.default, scratch)
    }

    fn same_at(&self, o: &Self, c: TileCoord, scratch: Option<&dyn ScratchBackend>) -> bool {
        let (a, b) = (self.tiles.get(&c), o.tiles.get(&c));
        (same_tile(a, b) && (a.is_some() || self.default == o.default))
            || self.raw(c, scratch) == o.raw(c, scratch)
    }

    fn same(&self, o: &Self, canvas: (u32, u32), scratch: Option<&dyn ScratchBackend>) -> bool {
        coords_of(&[self, o], canvas)
            .into_iter()
            .all(|c| self.same_at(o, c, scratch))
    }
}

/// Every tile where the images may differ.
fn coords_of(images: &[&MaskImage], canvas: (u32, u32)) -> Vec<TileCoord> {
    let mut out: Vec<TileCoord> = images.iter().flat_map(|i| i.tiles.keys().copied()).collect();
    if images.iter().any(|i| i.default != images[0].default) {
        let tiles = |px: u32| px.div_ceil(TILE_SIZE as u32) as i32;
        for ty in 0..tiles(canvas.1) {
            out.extend((0..tiles(canvas.0)).map(|tx| TileCoord::new(tx, ty)));
        }
    }
    out.sort_unstable_by_key(|c| (c.ty, c.tx));
    out.dedup();
    out
}

/// Puts `theirs` with the edit `base -> mine` on top into the layer, below a CPU stroke in
/// progress. Returns whether the result differs from `theirs`.
fn merge_into(
    grid: &mut SparseLayerGrid,
    base: &MaskImage,
    mine: &MaskImage,
    theirs: &MaskImage,
    canvas: (u32, u32),
    scratch: Option<&dyn ScratchBackend>,
) -> bool {
    let now = MaskImage::of(grid);
    let default = now.as_ref().map_or(theirs.default, |n| n.default);
    let now = now.unwrap_or_else(|| MaskImage::blank(default));
    grid.has_mask = true;
    grid.mask_default_value = default;
    let mut ahead = false;
    for c in coords_of(&[&now, base, mine, theirs], canvas) {
        let Some(t) = theirs.raw(c, scratch) else {
            continue;
        };
        let mut merged = t.clone();
        if !mine.same_at(base, c, scratch) {
            if let (Some(b), Some(m)) = (base.raw(c, scratch), mine.raw(c, scratch)) {
                rebase_mask_raw(&b, &m, &mut merged);
            }
        }
        ahead |= merged != t;
        if now.raw(c, scratch).as_ref() == Some(&merged) {
            continue;
        }
        let merged = mask_tile(merged, default);
        let visible = match grid.live_clean_mask.get(&c).cloned() {
            Some(clean) => {
                let shown = grid.mask_tiles.get(&c).cloned();
                grid.live_clean_mask.insert(c, merged.clone());
                rebase_mask_tile(default, &clean, &shown, &merged, scratch)
            }
            None => merged,
        };
        match visible {
            Some(t) => grid.mask_tiles.insert(c, t),
            None => grid.mask_tiles.remove(&c),
        };
        *grid.remote_epochs.entry(c).or_insert(0) += 1;
    }
    grid.bump_mask_version();
    grid.bump_version();
    ahead
}

struct RoomMask {
    version: u32,
    image: MaskImage,
}

struct OfflineMask {
    layer_id: LayerId,
    base: MaskImage,
    mine: MaskImage,
}

#[derive(Default)]
pub(super) struct RoomMasks {
    room: HashMap<LayerId, RoomMask>,
    in_flight: HashMap<LayerId, Vec<(u32, MaskImage)>>,
    offline: Vec<OfflineMask>,
}

impl RoomMasks {
    /// The masks of the document are what the room holds as `version`.
    pub fn reset(&mut self, doc: &Document, version: u32) {
        self.in_flight.clear();
        self.room = doc
            .layers
            .iter()
            .filter_map(|l| {
                let image = MaskImage::of(&l.grid)?;
                Some((l.meta.id.clone(), RoomMask { version, image }))
            })
            .collect();
    }

    /// Applies a mask of the room. `true` = the layer's mask now also holds local work the room
    /// does not have and must be sent back.
    pub fn apply_remote(
        &mut self,
        doc: &mut Document,
        layer_id: &str,
        packet: &[u8],
        version: u32,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<bool, String> {
        if packet.len() <= MASK_PACKET_HEADER_BYTES {
            return Err("Mask packet too short".to_string());
        }
        let at = |i: usize| {
            let o = 2 + i * 4;
            u32::from_le_bytes([packet[o], packet[o + 1], packet[o + 2], packet[o + 3]])
        };
        let (full, solid) = (packet[0] != 0, packet[1] != 0);
        let canvas = (doc.dimensions.width, doc.dimensions.height);
        // Nothing outside the canvas is worth memory, whatever the packet claims.
        let (x, y, w, h) = (at(0), at(1), at(2), at(3));
        if w == 0 || h == 0 || x >= canvas.0 || y >= canvas.1 {
            return Err("Mask packet outside the canvas".to_string());
        }
        let layer = doc
            .layer_mut(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let known = self.room.get(layer_id);
        if known.is_some_and(|k| version < k.version) {
            return Ok(false);
        }
        let local = MaskImage::of(&layer.grid);
        let body = &packet[MASK_PACKET_HEADER_BYTES..];
        let (cw, ch) = (w.min(canvas.0 - x), h.min(canvas.1 - y));
        let pixels: Vec<u8> = if solid {
            vec![body[0]; cw as usize * ch as usize]
        } else {
            if (w as usize).checked_mul(h as usize) != Some(body.len()) {
                return Err("Mask packet size mismatch".to_string());
            }
            body.chunks_exact(w as usize)
                .take(ch as usize)
                .flat_map(|row| &row[..cw as usize])
                .copied()
                .collect()
        };
        let mut theirs = SparseLayerGrid::new(TileFormat::Color32Bit);
        theirs.init_mask(local.as_ref().map_or(255, |l| l.default));
        if !full {
            if let Some(before) = known.map(|k| &k.image).or(local.as_ref()) {
                theirs.mask_default_value = before.default;
                theirs.mask_tiles = before.tiles.clone();
            }
        }
        theirs.write_mask8_rect(&pixels, RectI32::new(x as i32, y as i32, cw, ch), scratch)?;
        let mut theirs = MaskImage::of(&theirs).expect("initialized above");
        if let Some(k) = known {
            // Unchanged tiles stay the same objects, so later comparisons are free.
            for (c, t) in theirs.tiles.iter_mut() {
                if let Some(old) = k.image.tiles.get(c) {
                    if mask_raw(Some(old), 0, scratch) == mask_raw(Some(t), 0, scratch) {
                        *t = Arc::clone(old);
                    }
                }
            }
        }

        let offline = self
            .offline
            .iter()
            .position(|e| e.layer_id == layer_id)
            .map(|i| self.offline.swap_remove(i));
        // A mask sent before the link dropped comes back in the replay: its confirmation.
        let own = offline.is_none()
            && local.is_some()
            && self
                .in_flight
                .get(layer_id)
                .is_some_and(|s| s.iter().any(|(_, i)| i.same(&theirs, canvas, scratch)));
        let ahead = if own {
            false
        } else {
            let (base, mine) = match (offline, local) {
                (Some(e), _) => (e.base, e.mine),
                (None, Some(mine)) => {
                    let base = known.map(|k| k.image.clone());
                    (base.unwrap_or_else(|| MaskImage::blank(mine.default)), mine)
                }
                (None, None) => (theirs.clone(), theirs.clone()),
            };
            let ahead = merge_into(&mut layer.grid, &base, &mine, &theirs, canvas, scratch);
            layer.meta.has_mask = true;
            layer.meta.mask_version = Some(layer.grid.mask_version);
            doc.dirty_for_render = true;
            ahead
        };
        self.room
            .insert(layer_id.to_string(), RoomMask { version, image: theirs });
        Ok(ahead)
    }

    /// Remembers the mask that goes out as `token`; returns the version it was built on.
    pub fn prepare_send(&mut self, grid: &SparseLayerGrid, layer_id: &str, token: u32) -> Option<u32> {
        let image = MaskImage::of(grid)?;
        self.in_flight
            .entry(layer_id.to_string())
            .or_default()
            .push((token, image));
        Some(self.room.get(layer_id).map_or(0, |k| k.version))
    }

    pub fn verdict(&mut self, layer_id: &str, token: u32, accepted: Option<u32>) {
        let Some(sent) = self.in_flight.get_mut(layer_id) else {
            return;
        };
        let Some(i) = sent.iter().position(|(t, _)| *t == token) else {
            return;
        };
        let (_, image) = sent.drain(..=i).next_back().expect("position is in range");
        if sent.is_empty() {
            self.in_flight.remove(layer_id);
        }
        if let Some(version) = accepted {
            self.room
                .insert(layer_id.to_string(), RoomMask { version, image });
        }
    }

    /// Layers whose mask is ahead of the room. A mask the room never told about counts only if
    /// it was already sent: a joining guest has blank ones until the snapshot arrives.
    pub fn dirty(&self, doc: &Document, scratch: Option<&dyn ScratchBackend>) -> Vec<LayerId> {
        let canvas = (doc.dimensions.width, doc.dimensions.height);
        doc.layers
            .iter()
            .filter(|l| {
                let id = &l.meta.id;
                MaskImage::of(&l.grid).is_some_and(|mine| match self.room.get(id) {
                    Some(k) => !mine.same(&k.image, canvas, scratch),
                    None => self.in_flight.contains_key(id),
                })
            })
            .map(|l| l.meta.id.clone())
            .collect()
    }

    /// The document is about to be replaced: keeps the masks the room does not have.
    pub fn stash(&mut self, doc: &Document, scratch: Option<&dyn ScratchBackend>) {
        for layer_id in self.dirty(doc, scratch) {
            let mine = doc.layer(&layer_id).and_then(|l| MaskImage::of(&l.grid));
            let Some(mine) = mine else { continue };
            let base = self.room.get(&layer_id).map(|k| k.image.clone());
            self.offline.retain(|e| e.layer_id != layer_id);
            self.offline.push(OfflineMask {
                base: base.unwrap_or_else(|| MaskImage::blank(mine.default)),
                layer_id,
                mine,
            });
        }
    }

    /// The layer's mask was removed or starts anew: the next one has nothing to do with it.
    /// The version stays, the relay still compares with it.
    pub fn forget(&mut self, layer_id: &str) {
        self.in_flight.remove(layer_id);
        self.offline.retain(|e| e.layer_id != layer_id);
        if let Some(k) = self.room.get_mut(layer_id) {
            k.image = MaskImage::blank(255);
        }
    }

    pub fn take_offline_from(&mut self, old: &mut RoomMasks) {
        self.offline.append(&mut old.offline);
    }

    /// Every missed operation is applied: returns the layers whose mask must be sent.
    pub fn resume(&mut self, doc: &mut Document, scratch: Option<&dyn ScratchBackend>) -> Vec<LayerId> {
        let canvas = (doc.dimensions.width, doc.dimensions.height);
        let mut merged = Vec::new();
        for e in std::mem::take(&mut self.offline) {
            // Without a mask in the room's document a peer removed it meanwhile.
            let Some(layer) = doc.layer_mut(&e.layer_id) else { continue };
            let Some(theirs) = MaskImage::of(&layer.grid) else { continue };
            if merge_into(&mut layer.grid, &e.base, &e.mine, &theirs, canvas, scratch) {
                merged.push(e.layer_id);
            }
            layer.meta.mask_version = Some(layer.grid.mask_version);
            doc.dirty_for_render = true;
        }
        let mut out = self.dirty(doc, scratch);
        out.extend(merged.into_iter().filter(|l| !out.contains(l)).collect::<Vec<_>>());
        out
    }
}
