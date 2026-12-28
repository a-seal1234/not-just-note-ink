//! Multiplayer Collaboration GPU Draft Fast-Path & Direct Binary Tile Delta Sync (`collab/mod.rs`).
//!
//! 1. **Per-Peer GPU Draft Layers (`RemotePeerDraftManager`)**: Routes incoming remote peer
//!    live strokes directly into sparse `256×256` `Rgba16Float` GPU tiles on DX12 (zero DOM
//!    `<canvas>`, zero WebView2 raster decoding!) with zero-flicker handoff until committed
//!    tile deltas arrive.
//! 2. **Direct Binary Wire Codec (`encode_tile_delta_packet`, `apply_tile_delta_packet`,
//!    `encode_layer_mask_packet`, `apply_layer_mask_packet`)**: Exact byte-for-byte parity
//!    with `src-tauri/src/server.rs` (`EMPTY`, `RAW`, `LZ4`, `SOLID`, `SUBRECT_LZ4`), reading
//!    and writing directly on `Document`'s `SparseLayerGrid` without JS pixel/LZ4 round-trips!

use crate::document::{Document, LayerId};
use crate::memory::ScratchBackend;
use crate::tiles::{
    SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind, TileStorage, TILE_SIZE,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

pub const TILE_CODEC_EMPTY: u8 = 0;
pub const TILE_CODEC_RAW: u8 = 1;
pub const TILE_CODEC_LZ4: u8 = 2;
pub const TILE_CODEC_SOLID: u8 = 3;
pub const TILE_CODEC_SUBRECT_LZ4: u8 = 4;
pub const TILE_PACKET_HEADER_BYTES: usize = 14;
pub const TILE_SUBRECT_HEADER_BYTES: usize = 6;
pub const TILE_BYTES_1BIT: usize = 8192;
pub const TILE_BYTES_8BIT: usize = 65536;
pub const TILE_BYTES_32BIT: usize = 262_144;

mod drafts;
pub use drafts::*;
mod masks;
pub use masks::{MASK_AT, MASK_PACKET_HEADER_BYTES};
mod shadow;
pub use shadow::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedTileDeltaInfo {
    pub layer_id: LayerId,
    pub tx: i32,
    pub ty: i32,
    pub codec: u8,
    pub cleared: bool,
}

// ============================================================================
// Direct Binary Wire Tile Delta Codec (100% Parity with src-tauri/src/server.rs)
// ============================================================================

fn format_code_of(fmt: TileFormat) -> u8 {
    match fmt {
        TileFormat::Monochrome1Bit => 1,
        TileFormat::Grayscale8Bit => 2,
        TileFormat::Color32Bit | TileFormat::Rgba16Float | TileFormat::Height16Float => 4,
    }
}

fn format_from_code(code: u8) -> Option<TileFormat> {
    match code {
        1 => Some(TileFormat::Monochrome1Bit),
        2 => Some(TileFormat::Grayscale8Bit),
        4 => Some(TileFormat::Color32Bit),
        _ => None,
    }
}

fn expected_tile_bytes(code: u8) -> Option<usize> {
    match code {
        1 => Some(TILE_BYTES_1BIT),
        2 => Some(TILE_BYTES_8BIT),
        4 => Some(TILE_BYTES_32BIT),
        _ => None,
    }
}

/// Encodes one tile `(coord)` of `layer_id` straight into a wire-format `tilePacket`
/// (`14-byte header + body`: `EMPTY`, `SOLID`, `LZ4`, or `RAW`).
pub fn encode_tile_delta_packet(
    doc: &Document,
    layer_id: &str,
    coord: TileCoord,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let layer = doc
        .layer(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
    encode_tile_packet_for(
        coord,
        layer.grid.tiles.get(&coord).map(|t| t.as_ref()),
        layer.grid.format,
        scratch,
    )
}

/// Monotonic wire version for an outgoing tile packet.
///
/// The packet must NOT carry the tile's own `TileData::version`: undo/redo re-inserts an older
/// `Arc<TileData>` whose version is lower than the one peers last saw, and unsequenced relays
/// order tiles per sender by version, so the undo would be dropped. Every encode gets a fresh
/// process-wide version instead, which is strictly increasing per sender.
#[inline]
fn next_wire_tile_version() -> u32 {
    let v = (crate::tiles::allocate_tile_version() & 0xFFFF_FFFF) as u32;
    v.max(1)
}

/// Encodes one tile (`None` = empty) of a layer stored in `layer_format` into a wire packet.
pub fn encode_tile_packet_for(
    coord: TileCoord,
    tile: Option<&TileData>,
    layer_format: TileFormat,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let fmt_code = format_code_of(layer_format);

    let Some(tile) = tile else {
        let mut pkt = Vec::with_capacity(TILE_PACKET_HEADER_BYTES);
        pkt.extend_from_slice(&coord.tx.to_le_bytes());
        pkt.extend_from_slice(&coord.ty.to_le_bytes());
        pkt.push(fmt_code);
        pkt.extend_from_slice(&next_wire_tile_version().to_le_bytes());
        pkt.push(TILE_CODEC_EMPTY);
        return Ok(pkt);
    };

    let ver = next_wire_tile_version();
    let mut pkt = Vec::with_capacity(TILE_PACKET_HEADER_BYTES + 1024);
    pkt.extend_from_slice(&coord.tx.to_le_bytes());
    pkt.extend_from_slice(&coord.ty.to_le_bytes());
    pkt.push(fmt_code);
    pkt.extend_from_slice(&ver.to_le_bytes());

    match &tile.storage {
        TileStorage::SolidColor { rgba8, .. } => {
            if rgba8[3] == 0 {
                pkt.push(TILE_CODEC_EMPTY);
                return Ok(pkt);
            }
            pkt.push(TILE_CODEC_SOLID);
            match fmt_code {
                1 => pkt.push(if rgba8[3] >= 128 { 0xff } else { 0x00 }),
                2 => pkt.push(rgba8[3]),
                _ => pkt.extend_from_slice(rgba8),
            }
            Ok(pkt)
        }
        TileStorage::CompressedLz4 { compressed, .. } if tile.format == layer_format => {
            pkt.push(TILE_CODEC_LZ4);
            pkt.extend_from_slice(compressed);
            Ok(pkt)
        }
        _ => {
            let raw = match layer_format {
                TileFormat::Monochrome1Bit | TileFormat::Grayscale8Bit => {
                    if tile.format == layer_format {
                        tile.materialize_raw(scratch)?
                    } else {
                        tile.to_format_raw(layer_format, 128, false, scratch)?
                    }
                }
                _ => tile.to_rgba8(scratch, false)?,
            };
            // Fast solid check before LZ4
            if fmt_code == 4 && raw.len() == TILE_BYTES_32BIT {
                let first = &raw[0..4];
                if raw.as_chunks::<4>().0.iter().all(|px| px.as_slice() == first) {
                    if first[3] == 0 {
                        pkt.push(TILE_CODEC_EMPTY);
                    } else {
                        pkt.push(TILE_CODEC_SOLID);
                        pkt.extend_from_slice(first);
                    }
                    return Ok(pkt);
                }
            }
            let comp = lz4_flex::block::compress(&raw);
            if comp.len() < raw.len() {
                pkt.push(TILE_CODEC_LZ4);
                pkt.extend_from_slice(&comp);
            } else {
                pkt.push(TILE_CODEC_RAW);
                pkt.extend_from_slice(&raw);
            }
            Ok(pkt)
        }
    }
}

/// Encodes multiple tiles of `layer_id` in parallel (or all occupied tiles when `coords == None`).
pub fn encode_layer_tile_packets(
    doc: &Document,
    layer_id: &str,
    coords: Option<&[TileCoord]>,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<Vec<u8>>, String> {
    let layer = doc
        .layer(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
    let target_coords: Vec<TileCoord> = match coords {
        Some(list) => list.to_vec(),
        None => layer.grid.tiles.keys().copied().collect(),
    };
    target_coords
        .par_iter()
        .map(|&c| encode_tile_delta_packet(doc, layer_id, c, scratch))
        .collect()
}

// ============================================================================
// Ordered CoW tile captures (encode exactly the state an operation produced)
// ============================================================================
//
// Tile encoding for the wire runs asynchronously after a stroke commit or an undo. With
// `stroke → Ctrl+Z → stroke` in quick succession the encoder could otherwise read the document
// after the NEXT mutation and ship pixels that belong to a later operation (or tombstones that
// belong to an earlier one). Instead, the operation itself captures the `Arc<TileData>` of every
// tile it changed while it still holds the document write lock (O(touched tiles) pointer
// clones), and the encoder later serializes exactly that capture.

/// `Arc` snapshot of the tiles one operation changed on one layer (`None` = tile is empty).
#[derive(Debug, Clone)]
pub struct CollabTileCapture {
    pub layer_id: LayerId,
    pub format: TileFormat,
    pub tiles: Vec<(TileCoord, Option<Arc<TileData>>)>,
    /// Room version each tile was built on, see [`CollabShadow`] (parallel to `tiles`).
    pub bases: Vec<u32>,
}

struct CaptureStore {
    next_id: u64,
    entries: std::collections::VecDeque<(u64, Vec<CollabTileCapture>)>,
}

static CAPTURE_ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static CAPTURES: std::sync::Mutex<CaptureStore> = std::sync::Mutex::new(CaptureStore {
    next_id: 1,
    entries: std::collections::VecDeque::new(),
});
/// Captures not consumed by an encode are dropped oldest-first beyond this bound.
const MAX_PENDING_CAPTURES: usize = 256;

/// Turned on while a collaboration session is connected (no captures are kept otherwise).
pub fn set_tile_capture_enabled(enabled: bool) {
    CAPTURE_ENABLED.store(enabled, std::sync::atomic::Ordering::Release);
    if !enabled {
        if let Ok(mut store) = CAPTURES.lock() {
            store.entries.clear();
        }
    }
}

pub fn tile_capture_enabled() -> bool {
    CAPTURE_ENABLED.load(std::sync::atomic::Ordering::Acquire)
}

/// Captures the current tiles of `coords` on `layer_id` (call while holding the doc lock).
pub fn capture_layer_tiles(
    doc: &Document,
    layer_id: &str,
    coords: &[TileCoord],
) -> Option<CollabTileCapture> {
    let layer = doc.layer(layer_id)?;
    let bases = with_shadow(|s| match s {
        Some(s) => {
            s.note_local_edit(doc, layer_id, coords);
            coords.iter().map(|&c| s.base_of(layer_id, c)).collect()
        }
        None => vec![0; coords.len()],
    });
    Some(CollabTileCapture {
        bases,
        layer_id: layer_id.to_string(),
        format: layer.grid.format,
        tiles: coords
            .iter()
            .map(|&c| (c, layer.grid.tiles.get(&c).cloned()))
            .collect(),
    })
}

/// Stores captures and returns their id (`None` when capturing is off or nothing was captured).
pub fn store_tile_captures(captures: Vec<CollabTileCapture>) -> Option<u64> {
    if !tile_capture_enabled() || captures.iter().all(|c| c.tiles.is_empty()) {
        return None;
    }
    let mut store = CAPTURES.lock().ok()?;
    let id = store.next_id;
    store.next_id = store.next_id.wrapping_add(1).max(1);
    store.entries.push_back((id, captures));
    while store.entries.len() > MAX_PENDING_CAPTURES {
        store.entries.pop_front();
    }
    Some(id)
}

/// Captures every raster tile listed in `changed_tiles` (history undo/redo/jump results).
pub fn capture_changed_tiles(
    doc: &Document,
    changed_tiles: &HashMap<LayerId, Vec<TileCoord>>,
) -> Option<u64> {
    if !tile_capture_enabled() || changed_tiles.is_empty() {
        return None;
    }
    let captures = changed_tiles
        .iter()
        .filter_map(|(lid, coords)| capture_layer_tiles(doc, lid, coords))
        .collect();
    store_tile_captures(captures)
}

/// Removes and returns the capture of `layer_id` from capture `capture_id`.
pub fn take_captured_layer(capture_id: u64, layer_id: &str) -> Option<CollabTileCapture> {
    let mut store = CAPTURES.lock().ok()?;
    let pos = store.entries.iter().position(|(id, _)| *id == capture_id)?;
    let layers = &mut store.entries[pos].1;
    let li = layers.iter().position(|c| c.layer_id == layer_id)?;
    let cap = layers.swap_remove(li);
    if layers.is_empty() {
        store.entries.remove(pos);
    }
    Some(cap)
}

/// Drops a capture nobody will encode (keeps its tiles from being pinned until eviction).
pub fn discard_tile_capture(capture_id: u64) {
    if let Ok(mut store) = CAPTURES.lock() {
        store.entries.retain(|(id, _)| *id != capture_id);
    }
}

/// Encodes a capture (optionally only `coords` of it) into wire tile packets.
pub fn encode_captured_tile_packets(
    capture: &CollabTileCapture,
    coords: Option<&[TileCoord]>,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<Vec<u8>>, String> {
    let wanted: Option<std::collections::HashSet<TileCoord>> =
        coords.map(|c| c.iter().copied().collect());
    capture
        .tiles
        .par_iter()
        .filter(|(c, _)| wanted.as_ref().is_none_or(|w| w.contains(c)))
        .map(|(c, t)| encode_tile_packet_for(*c, t.as_deref(), capture.format, scratch))
        .collect()
}

// ============================================================================
// Local non-brush mutation probe (fill, shape, gradient, filters, liquify, transform,
// selection pixel ops, merges, background colour, local dirty-rect ingest)
// ============================================================================
//
// Brush strokes and history steps already know exactly which tiles they touched. Every other
// local tool mutates the document through its own code path, so instead of teaching each one to
// report coordinates, the caller takes a cheap `Arc` probe of the layers before the mutation
// (O(tiles) pointer clones, only while a collaboration session is connected) and diffs it after
// the mutation under the same document lock. Tiles are compared by `Arc` identity: the probe
// keeps every old tile alive, so a mutated tile always gets a new allocation (copy-on-write) and
// the diff is exact, including tiles the operation emptied (they must reach peers as
// `TILE_CODEC_EMPTY` tombstones).

#[derive(Debug, Clone)]
struct ProbedLayer {
    id: LayerId,
    tiles: HashMap<TileCoord, Arc<TileData>>,
    has_mask: bool,
    mask_default_value: u8,
    mask_tiles: HashMap<TileCoord, Arc<TileData>>,
}

/// `Arc` snapshot of layer raster/mask tile maps taken before a local mutation.
#[derive(Debug, Clone)]
pub struct LayerPixelProbe {
    layers: Vec<ProbedLayer>,
    /// The probe covers every layer of the document, so layers missing from it were created by
    /// the probed operation (their content reaches peers through the layer-tree sync instead).
    all_layers: bool,
}

/// Exact pixel change of one local operation, ready for the wire.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LocalPixelChange {
    /// Raster tiles per existing layer that changed or became empty (sorted by `(ty, tx)`).
    pub changed_tiles: HashMap<LayerId, Vec<TileCoord>>,
    /// Layers whose mask changed and that still have a mask (sorted).
    pub changed_mask_layer_ids: Vec<LayerId>,
    /// Layers the operation created (only known for whole-document probes; sorted).
    pub created_layer_ids: Vec<LayerId>,
    /// Probed layers the operation removed (sorted).
    pub removed_layer_ids: Vec<LayerId>,
}

impl LocalPixelChange {
    /// True when nothing has to be mirrored as tiles or masks.
    pub fn is_empty(&self) -> bool {
        self.changed_tiles.is_empty() && self.changed_mask_layer_ids.is_empty()
    }
}

/// Probes `layer_ids` (or every layer when `None`) of `doc`, regardless of the capture switch.
pub fn probe_layer_pixels(doc: &Document, layer_ids: Option<&[LayerId]>) -> LayerPixelProbe {
    let wanted: Option<std::collections::HashSet<&str>> =
        layer_ids.map(|ids| ids.iter().map(|s| s.as_str()).collect());
    let layers = doc
        .layers
        .iter()
        .filter(|l| wanted.as_ref().is_none_or(|w| w.contains(l.meta.id.as_str())))
        .map(|l| ProbedLayer {
            id: l.meta.id.clone(),
            tiles: l.grid.tiles.clone(),
            has_mask: l.grid.has_mask,
            mask_default_value: l.grid.mask_default_value,
            mask_tiles: if l.grid.has_mask {
                l.grid.mask_tiles.clone()
            } else {
                HashMap::new()
            },
        })
        .collect();
    LayerPixelProbe {
        layers,
        all_layers: layer_ids.is_none(),
    }
}

/// Like [`probe_layer_pixels`] but only while a collaboration session is connected, so solo
/// editing pays nothing.
pub fn probe_layer_pixels_for_collab(
    doc: &Document,
    layer_ids: Option<&[LayerId]>,
) -> Option<LayerPixelProbe> {
    tile_capture_enabled().then(|| probe_layer_pixels(doc, layer_ids))
}

fn diff_tile_maps(
    before: &HashMap<TileCoord, Arc<TileData>>,
    after: &HashMap<TileCoord, Arc<TileData>>,
) -> Vec<TileCoord> {
    let mut out: Vec<TileCoord> = before
        .iter()
        .filter(|(c, tb)| after.get(c).is_none_or(|ta| !Arc::ptr_eq(tb, ta)))
        .map(|(c, _)| *c)
        .collect();
    out.extend(after.keys().filter(|c| !before.contains_key(c)).copied());
    out.sort_unstable_by_key(|c| (c.ty, c.tx));
    out.dedup();
    out
}

/// Diffs `doc` against `probe`. With `only`, layers outside that list are ignored (used when the
/// operation reports which layers it wrote, so concurrent remote edits elsewhere never echo).
pub fn diff_layer_pixels(
    doc: &Document,
    probe: &LayerPixelProbe,
    only: Option<&[LayerId]>,
) -> LocalPixelChange {
    let only_set: Option<std::collections::HashSet<&str>> =
        only.map(|ids| ids.iter().map(|s| s.as_str()).collect());
    let in_scope = |id: &str| only_set.as_ref().is_none_or(|s| s.contains(id));
    let mut change = LocalPixelChange::default();
    let probed: HashMap<&str, &ProbedLayer> =
        probe.layers.iter().map(|l| (l.id.as_str(), l)).collect();

    for layer in &doc.layers {
        let id = layer.meta.id.as_str();
        if !in_scope(id) {
            continue;
        }
        let Some(before) = probed.get(id) else {
            if probe.all_layers {
                change.created_layer_ids.push(layer.meta.id.clone());
            }
            continue;
        };
        let coords = diff_tile_maps(&before.tiles, &layer.grid.tiles);
        if !coords.is_empty() {
            change.changed_tiles.insert(layer.meta.id.clone(), coords);
        }
        // A removed mask syncs through the layer tree (`hasMask`); re-sending it would make peers
        // grow a full opaque mask, so only layers that still have one are listed.
        let grid = &layer.grid;
        let mask_changed = grid.has_mask
            && (!before.has_mask
                || before.mask_default_value != grid.mask_default_value
                || !diff_tile_maps(&before.mask_tiles, &grid.mask_tiles).is_empty());
        if mask_changed {
            change.changed_mask_layer_ids.push(layer.meta.id.clone());
        }
    }
    let live: std::collections::HashSet<&str> =
        doc.layers.iter().map(|l| l.meta.id.as_str()).collect();
    change.removed_layer_ids = probe
        .layers
        .iter()
        .filter(|l| in_scope(&l.id) && !live.contains(l.id.as_str()))
        .map(|l| l.id.clone())
        .collect();
    change.changed_mask_layer_ids.sort();
    change.created_layer_ids.sort();
    change.removed_layer_ids.sort();
    change
}

/// Exact pixel change recorded by one history entry (raster deltas -> tiles, mask deltas ->
/// mask layers). Used for operations that mutate the document progressively and only record
/// their history entry at commit time (retouch).
pub fn local_change_from_history_entry(
    doc: &Document,
    entry: &crate::history::HistoryEntry,
) -> LocalPixelChange {
    let mut change = LocalPixelChange::default();
    let mut mask_ids: std::collections::BTreeSet<LayerId> = std::collections::BTreeSet::new();
    for delta in &entry.tile_deltas {
        match delta.kind {
            TileKind::Raster => change
                .changed_tiles
                .entry(delta.layer_id.clone())
                .or_default()
                .push(delta.coord),
            TileKind::Mask => {
                if doc.layer(&delta.layer_id).is_some_and(|l| l.grid.has_mask) {
                    mask_ids.insert(delta.layer_id.clone());
                }
            }
            TileKind::ImpastoHeight => {}
        }
    }
    change.changed_tiles.retain(|lid, coords| {
        coords.sort_unstable_by_key(|c| (c.ty, c.tx));
        coords.dedup();
        !coords.is_empty() && doc.layer(lid).is_some()
    });
    change.changed_mask_layer_ids = mask_ids.into_iter().collect();
    change
}

// ============================================================================
// Exact per-layer / per-tile state checksum (STATE_CHECKSUM_AUDIT)
// ============================================================================

/// Layers with more populated tiles than this send no per-tile digests (message size bound;
/// mirrors the receiver-side limit in `multiplayerService.ts`).
pub const MAX_CHECKSUM_TILE_DIGESTS: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LayerStateChecksum {
    pub layer_id: LayerId,
    pub hash: u32,
    pub tile_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tile_digests: Option<std::collections::BTreeMap<String, u32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentStateChecksum {
    pub doc_hash: u32,
    pub layers: Vec<LayerStateChecksum>,
}

const FNV32_OFFSET: u32 = 0x811c_9dc5;
const FNV32_PRIME: u32 = 0x0100_0193;

#[inline]
fn fnv32(mut h: u32, bytes: &[u8]) -> u32 {
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(FNV32_PRIME);
    }
    h
}

/// Digest cache keyed by `(Arc pointer, tile version)`: tiles are immutable once shared, so a
/// tile is hashed once, not on every audit.
static DIGEST_CACHE: std::sync::Mutex<Option<HashMap<(usize, u64), Option<u32>>>> =
    std::sync::Mutex::new(None);
const MAX_DIGEST_CACHE_ENTRIES: usize = 65_536;

/// Full-content FNV-1a digest of a tile in the layer's wire format (`None` = visually empty).
fn tile_digest(
    tile: &Arc<TileData>,
    layer_format: TileFormat,
    scratch: Option<&dyn ScratchBackend>,
) -> Option<u32> {
    let key = (Arc::as_ptr(tile) as usize, tile.version);
    if let Ok(guard) = DIGEST_CACHE.lock() {
        if let Some(hit) = guard.as_ref().and_then(|m| m.get(&key)) {
            return *hit;
        }
    }
    let wire_format = match layer_format {
        TileFormat::Monochrome1Bit | TileFormat::Grayscale8Bit => layer_format,
        _ => TileFormat::Color32Bit,
    };
    let raw = if wire_format == TileFormat::Color32Bit {
        tile.to_rgba8(scratch, false)
    } else {
        tile.to_format_raw(wire_format, 128, false, scratch)
    };
    let digest = match raw {
        Ok(raw) if !crate::tiles::is_raw_empty(wire_format, &raw) => {
            Some(fnv32(fnv32(FNV32_OFFSET, &[format_code_of(wire_format)]), &raw))
        }
        Ok(_) => None,
        // Unreadable tile: give it a digest that never matches so the audit resyncs it.
        Err(_) => Some(0),
    };
    if let Ok(mut guard) = DIGEST_CACHE.lock() {
        let map = guard.get_or_insert_with(HashMap::new);
        if map.len() >= MAX_DIGEST_CACHE_ENTRIES {
            map.clear();
        }
        map.insert(key, digest);
    }
    digest
}

/// Sorted full-content digests of the non-empty raster tiles.
pub(crate) fn raster_digests(
    grid: &SparseLayerGrid,
    scratch: Option<&dyn ScratchBackend>,
) -> Vec<(TileCoord, u32)> {
    let mut coords: Vec<(TileCoord, Arc<TileData>)> =
        grid.tiles.iter().map(|(c, t)| (*c, Arc::clone(t))).collect();
    coords.sort_by_key(|(c, _)| (c.ty, c.tx));
    coords
        .par_iter()
        .filter_map(|(c, t)| tile_digest(t, grid.format, scratch).map(|d| (*c, d)))
        .collect()
}

/// Exact per-layer checksum of every effectively visible layer: layer hash over metadata and
/// the sorted full-content digests of its non-empty tiles, plus `"tx:ty" -> digest` maps for
/// targeted tile-level self-healing (both host and guest compute this, so equal pixels always
/// give equal digests regardless of tile storage).
pub fn compute_document_state_checksum(
    doc: &Document,
    scratch: Option<&dyn ScratchBackend>,
) -> DocumentStateChecksum {
    let mut doc_hash = fnv32(FNV32_OFFSET, &doc.dimensions.width.to_le_bytes());
    doc_hash = fnv32(doc_hash, &doc.dimensions.height.to_le_bytes());
    let mut layers = Vec::new();
    for layer in &doc.layers {
        if !doc.is_layer_effectively_visible(&layer.meta.id) {
            continue;
        }
        let digests = raster_digests(&layer.grid, scratch);

        let mut h = fnv32(FNV32_OFFSET, layer.meta.id.as_bytes());
        let opacity_milli = (layer.meta.opacity.clamp(0.0, 1.0) * 1000.0).round() as u32;
        h = fnv32(h, &opacity_milli.to_le_bytes());
        for (c, d) in &digests {
            h = fnv32(h, &c.tx.to_le_bytes());
            h = fnv32(h, &c.ty.to_le_bytes());
            h = fnv32(h, &d.to_le_bytes());
        }
        let tile_digests = (digests.len() <= MAX_CHECKSUM_TILE_DIGESTS && !digests.is_empty())
            .then(|| {
                digests
                    .iter()
                    .filter(|(c, _)| c.tx >= 0 && c.ty >= 0)
                    .map(|(c, d)| (format!("{}:{}", c.tx, c.ty), *d))
                    .collect()
            });
        doc_hash = fnv32(doc_hash, layer.meta.id.as_bytes());
        doc_hash = fnv32(doc_hash, &h.to_le_bytes());
        layers.push(LayerStateChecksum {
            layer_id: layer.meta.id.clone(),
            hash: h,
            tile_count: digests.len() as u32,
            tile_digests,
        });
    }
    DocumentStateChecksum { doc_hash, layers }
}

/// Decodes a wire-format `tilePacket` (`14-byte header + body`: `EMPTY` / `RAW` / `LZ4` / `SOLID` /
/// `SUBRECT_LZ4`) directly into `Document`'s `SparseLayerGrid` and increments `remote_epochs`!
pub fn apply_tile_delta_packet(
    doc: &mut Document,
    layer_id: &str,
    tile_packet: &[u8],
    bump_remote_epoch: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<AppliedTileDeltaInfo, String> {
    if tile_packet.len() < TILE_PACKET_HEADER_BYTES {
        return Err("Tile packet shorter than 14-byte header".to_string());
    }
    let tx = i32::from_le_bytes([tile_packet[0], tile_packet[1], tile_packet[2], tile_packet[3]]);
    let ty = i32::from_le_bytes([tile_packet[4], tile_packet[5], tile_packet[6], tile_packet[7]]);
    let fmt_code = tile_packet[8];
    let _version = u32::from_le_bytes([
        tile_packet[9],
        tile_packet[10],
        tile_packet[11],
        tile_packet[12],
    ]);
    let codec = tile_packet[13];
    let body = &tile_packet[TILE_PACKET_HEADER_BYTES..];
    let coord = TileCoord::new(tx, ty);

    let tile_fmt =
        format_from_code(fmt_code).ok_or_else(|| format!("Unknown tile format code: {fmt_code}"))?;
    let expected_len = expected_tile_bytes(fmt_code).unwrap();

    let layer = doc
        .layer_mut(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;

    let cleared = match codec {
        TILE_CODEC_EMPTY => {
            layer.grid.remove_tile(coord);
            true
        }
        TILE_CODEC_SOLID => {
            let rgba = match fmt_code {
                1 => {
                    let b = *body.first().ok_or("Empty 1-bit solid body")?;
                    if b == 0 {
                        [0, 0, 0, 0]
                    } else {
                        [0, 0, 0, 255]
                    }
                }
                2 => {
                    let v = *body.first().ok_or("Empty 8-bit solid body")?;
                    [v, v, v, v]
                }
                4 => {
                    if body.len() < 4 {
                        return Err("Truncated 32-bit solid tile body".to_string());
                    }
                    [body[0], body[1], body[2], body[3]]
                }
                _ => return Err("Unsupported solid format".to_string()),
            };
            if rgba[3] == 0 {
                layer.grid.remove_tile(coord);
                true
            } else {
                let td = TileData::new_solid(tile_fmt, TileKind::Raster, rgba);
                layer.grid.set_tile(coord, Arc::new(td));
                false
            }
        }
        TILE_CODEC_RAW => {
            if body.len() != expected_len {
                return Err(format!(
                    "RAW tile size mismatch: got {}, expected {}",
                    body.len(),
                    expected_len
                ));
            }
            let td = TileData::from_raw_auto_compact(tile_fmt, TileKind::Raster, body.to_vec());
            if td.is_empty(scratch) {
                layer.grid.remove_tile(coord);
                true
            } else {
                layer.grid.set_tile(coord, Arc::new(td));
                false
            }
        }
        TILE_CODEC_LZ4 => {
            let raw = lz4_flex::block::decompress(body, expected_len)
                .map_err(|e| format!("LZ4 tile decompress failed: {e}"))?;
            if raw.len() != expected_len {
                return Err(format!(
                    "LZ4 tile size mismatch: got {}, expected {}",
                    raw.len(),
                    expected_len
                ));
            }
            let td = TileData::from_raw_auto_compact(tile_fmt, TileKind::Raster, raw);
            if td.is_empty(scratch) {
                layer.grid.remove_tile(coord);
                true
            } else {
                layer.grid.set_tile(coord, Arc::new(td));
                false
            }
        }
        TILE_CODEC_SUBRECT_LZ4 => {
            if body.len() < TILE_SUBRECT_HEADER_BYTES + 1 {
                return Err("Truncated SUBRECT_LZ4 header".to_string());
            }
            let rx = body[0] as usize;
            let ry = body[1] as usize;
            let rw = u16::from_le_bytes([body[2], body[3]]) as usize;
            let rh = u16::from_le_bytes([body[4], body[5]]) as usize;
            if rw == 0 || rh == 0 || rx + rw > TILE_SIZE || ry + rh > TILE_SIZE {
                return Err("Invalid SUBRECT_LZ4 bounds".to_string());
            }
            let (row_bytes, stride, col_off) = match fmt_code {
                1 => (rw >> 3, 32usize, rx >> 3),
                2 => (rw, 256usize, rx),
                4 => (rw * 4, 1024usize, rx * 4),
                _ => return Err("Unsupported subrect format".to_string()),
            };
            let expected_sub = row_bytes * rh;
            let sub_raw = lz4_flex::block::decompress(&body[TILE_SUBRECT_HEADER_BYTES..], expected_sub)
                .map_err(|e| format!("SUBRECT_LZ4 decompress failed: {e}"))?;
            if sub_raw.len() != expected_sub {
                return Err(format!(
                    "SUBRECT_LZ4 size mismatch: got {}, expected {}",
                    sub_raw.len(),
                    expected_sub
                ));
            }

            let mut base_raw = match layer.grid.tiles.get(&coord) {
                Some(t) => {
                    if t.format == tile_fmt {
                        t.materialize_raw(scratch)?
                    } else {
                        let rgba = t.to_rgba8(scratch, false)?;
                        crate::tiles::convert_tile_bytes(
                            &rgba,
                            TileFormat::Color32Bit,
                            tile_fmt,
                            layer.meta.mono_threshold.unwrap_or(128),
                            false,
                        )
                    }
                }
                None => vec![0u8; expected_len],
            };
            if base_raw.len() != expected_len {
                base_raw.resize(expected_len, 0);
            }
            for r in 0..rh {
                let dst_off = (ry + r) * stride + col_off;
                let src_off = r * row_bytes;
                base_raw[dst_off..dst_off + row_bytes]
                    .copy_from_slice(&sub_raw[src_off..src_off + row_bytes]);
            }
            let td = TileData::from_raw_auto_compact(tile_fmt, TileKind::Raster, base_raw);
            if td.is_empty(scratch) {
                layer.grid.remove_tile(coord);
                true
            } else {
                layer.grid.set_tile(coord, Arc::new(td));
                false
            }
        }
        other => return Err(format!("Unknown tile codec: {other}")),
    };

    if bump_remote_epoch {
        let ep = layer.grid.remote_epochs.entry(coord).or_insert(0);
        *ep = ep.saturating_add(1);
    }
    doc.dirty_for_render = true;

    Ok(AppliedTileDeltaInfo {
        layer_id: layer_id.to_string(),
        tx,
        ty,
        codec,
        cleared,
    })
}

/// Encodes a layer's non-destructive 8-bit mask as compact `[flags: u8, width: u32 LE, height: u32 LE, default: u8, lz4_bytes...]`.
pub fn encode_layer_mask_packet(
    doc: &Document,
    layer_id: &str,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let layer = doc
        .layer(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
    let w = doc.dimensions.width;
    let h = doc.dimensions.height;
    let rect = crate::tiles::RectI32::new(0, 0, w, h);
    let mask8 = layer.grid.read_mask8_rect(rect, scratch)?;
    let comp = lz4_flex::block::compress(&mask8);
    let mut out = Vec::with_capacity(10 + comp.len());
    out.push(0x01); // MASK_FLAG_FULL_REPLACE
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    out.push(layer.grid.mask_default_value);
    out.extend_from_slice(&comp);
    Ok(out)
}

/// Applies an encoded 8-bit layer mask packet directly onto `Document`'s sparse mask tiles!
pub fn apply_layer_mask_packet(
    doc: &mut Document,
    layer_id: &str,
    packet: &[u8],
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    if packet.len() < 10 {
        return Err("Layer mask packet too short".to_string());
    }
    let w = u32::from_le_bytes([packet[1], packet[2], packet[3], packet[4]]);
    let h = u32::from_le_bytes([packet[5], packet[6], packet[7], packet[8]]);
    let default_v = packet[9];
    let expected = (w as usize).saturating_mul(h as usize);
    let raw = lz4_flex::block::decompress(&packet[10..], expected)
        .map_err(|e| format!("Mask LZ4 decompress failed: {e}"))?;
    let layer = doc
        .layer_mut(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
    layer.meta.has_mask = true;
    layer.grid.has_mask = true;
    layer.grid.mask_default_value = default_v;
    layer.grid.mask_tiles.clear();
    let rect = crate::tiles::RectI32::new(0, 0, w, h);
    layer.grid.write_mask8_rect(&raw, rect, scratch)?;
    layer.meta.mask_version = Some(layer.grid.layer_version);
    doc.dirty_for_render = true;
    Ok(())
}

/// Deterministic document checksum for drift detection: hex of the exact full-content
/// [`compute_document_state_checksum`] (effectively visible layers only, every tile byte hashed).
pub fn compute_document_checksum(doc: &Document, scratch: Option<&dyn ScratchBackend>) -> String {
    let state = compute_document_state_checksum(doc, scratch);
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in state.doc_hash.to_le_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    for l in &state.layers {
        for b in l.hash.to_le_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    format!("{h:016x}")
}
