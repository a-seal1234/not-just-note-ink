//! D2.2: Runtime-only baked vector tile cache for zero-flicker pen-up re-bake.
//!
//! This module is NOT persisted (runtime-only, `#[serde(skip)]` semantics).
//! It tracks which tiles need re-baking after a stroke commits and provides
//! a commit guard that prevents the live preview from being cleared until
//! all pending tiles have been swapped atomically.

use std::collections::{BTreeSet, HashMap};

/// A single baked vector tile: premultiplied RGBA8, 256×256 pixels.
#[derive(Debug, Clone)]
pub struct BakedVectorTile {
    pub pixels_premul_rgba8: Vec<u8>,
    pub tile_gen: u64,
    pub layer_version: u64,
    pub layer_brush_rev: u64,
    pub lod: u8,
}

/// Tile coordinate in document space (each tile is 256×256 doc px).
pub type TileCoord = (i32, i32);

/// Runtime cache of baked vector tiles + dirty-tile tracking.
#[derive(Debug, Default)]
pub struct BakedVectorTileCache {
    pub tiles: HashMap<(TileCoord, u8), BakedVectorTile>,
    pub dirty_tiles: BTreeSet<TileCoord>,
}

impl BakedVectorTileCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks a tile as needing re-bake.
    pub fn mark_dirty(&mut self, coord: TileCoord) {
        self.dirty_tiles.insert(coord);
    }

    /// Commits a freshly baked tile, replacing any previous version.
    pub fn commit_tile(&mut self, key: (TileCoord, u8), tile: BakedVectorTile) {
        self.tiles.insert(key, tile);
        self.dirty_tiles.remove(&key.0);
    }

    /// Returns true if there are pending dirty tiles.
    pub fn has_pending(&self) -> bool {
        !self.dirty_tiles.is_empty()
    }

    /// Number of tiles awaiting re-bake.
    pub fn pending_count(&self) -> usize {
        self.dirty_tiles.len()
    }
}

/// Guard that keeps the live preview overlay visible until all tiles touched by
/// a committing stroke have been re-baked and swapped atomically.
#[derive(Debug, Clone)]
pub struct CommittingStrokeGuard {
    pub doc_id: String,
    pub layer_id: String,
    pub vec_num: u64,
    pub target_layer_version: u64,
    pub pending_tiles: BTreeSet<TileCoord>,
}

impl CommittingStrokeGuard {
    /// Creates a new guard for a stroke that just committed.
    pub fn new(
        doc_id: impl Into<String>,
        layer_id: impl Into<String>,
        vec_num: u64,
        target_layer_version: u64,
        pending_tiles: BTreeSet<TileCoord>,
    ) -> Self {
        Self {
            doc_id: doc_id.into(),
            layer_id: layer_id.into(),
            vec_num,
            target_layer_version,
            pending_tiles,
        }
    }

    /// Returns true when all pending tiles have been re-baked (the guard can be released).
    pub fn is_complete(&self, cache: &BakedVectorTileCache) -> bool {
        self.pending_tiles
            .iter()
            .all(|coord| !cache.dirty_tiles.contains(coord))
    }

    /// Removes a tile from the pending set (called when a tile is successfully baked).
    pub fn mark_tile_baked(&mut self, coord: TileCoord) {
        self.pending_tiles.remove(&coord);
    }
}

/// Computes the set of tile coordinates that a stroke's world-space bounds touch.
/// Each tile is 256×256 in document space.
pub fn bounds_to_tile_coords(
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
    tile_size: f64,
) -> BTreeSet<TileCoord> {
    let mut coords = BTreeSet::new();
    if tile_size <= 0.0 {
        return coords;
    }
    let tx_min = (min_x / tile_size).floor() as i32;
    let tx_max = (max_x / tile_size).floor() as i32;
    let ty_min = (min_y / tile_size).floor() as i32;
    let ty_max = (max_y / tile_size).floor() as i32;
    for tx in tx_min..=tx_max {
        for ty in ty_min..=ty_max {
            coords.insert((tx, ty));
        }
    }
    coords
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds_to_tile_coords_maps_bounds_to_tiles() {
        let coords = bounds_to_tile_coords(0.0, 0.0, 255.0, 255.0, 256.0);
        assert_eq!(coords.len(), 1);
        assert!(coords.contains(&(0, 0)));
    }

    #[test]
    fn bounds_to_tile_coords_crosses_multiple_tiles() {
        let coords = bounds_to_tile_coords(0.0, 0.0, 600.0, 300.0, 256.0);
        // x: 0..=2 (3 tiles), y: 0..=1 (2 tiles) = 6 tiles
        assert_eq!(coords.len(), 6);
    }

    #[test]
    fn cache_mark_and_commit() {
        let mut cache = BakedVectorTileCache::new();
        cache.mark_dirty((0, 0));
        assert!(cache.has_pending());
        assert_eq!(cache.pending_count(), 1);
        cache.commit_tile(
            ((0, 0), 0),
            BakedVectorTile {
                pixels_premul_rgba8: vec![0u8; 256 * 256 * 4],
                tile_gen: 1,
                layer_version: 1,
                layer_brush_rev: 0,
                lod: 0,
            },
        );
        assert!(!cache.has_pending());
    }

    #[test]
    fn committing_guard_completes_when_all_tiles_baked() {
        let mut cache = BakedVectorTileCache::new();
        let mut guard = CommittingStrokeGuard::new("doc", "layer", 1, 0, [(0, 0)].into_iter().collect());
        assert!(!guard.is_complete(&cache));
        cache.mark_dirty((0, 0));
        cache.commit_tile(
            ((0, 0), 0),
            BakedVectorTile {
                pixels_premul_rgba8: vec![0u8; 256 * 256 * 4],
                tile_gen: 1,
                layer_version: 1,
                layer_brush_rev: 0,
                lod: 0,
            },
        );
        guard.mark_tile_baked((0, 0));
        assert!(guard.is_complete(&cache));
    }
}
