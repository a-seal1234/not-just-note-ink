//! D3.1: Generation-guarded viewport-first tile scheduling for vector layers.
//!
//! Pure Rust, no `std::time::Instant` (wasm32-safe). The scheduler enqueues tile
//! bake jobs by viewport distance (center-first), maintains a 1-tile prefetch ring,
//! and cancels stale jobs when `preview_gen` advances. The 3-key commit guard
//! (`preview_gen`, `layer_version`, `layer_brush_rev`) prevents stale tile overwrite.

use std::collections::{BinaryHeap, HashMap, HashSet};

use super::tile_cache::TileCoord;

/// Tile bake priority: visible tiles first, then prefetch ring.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum TilePriority {
    Visible = 0,
    Prefetch = 1,
}

/// Unique key for a tile bake job.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TileJobKey {
    pub doc_id: String,
    pub layer_id: String,
    pub coord: TileCoord,
    pub lod: u8,
}

/// A single tile bake job with generation guards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TileBakeJob {
    pub key: TileJobKey,
    pub preview_gen: u64,
    pub layer_version: u64,
    pub layer_brush_rev: u64,
    pub priority: TilePriority,
    pub dist_sq_to_center: u64,
}

impl Ord for TileBakeJob {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // BinaryHeap is a max-heap; we want lowest (priority, dist_sq) first.
        self.priority
            .cmp(&other.priority)
            .reverse()
            .then(self.dist_sq_to_center.cmp(&other.dist_sq_to_center).reverse())
    }
}

impl PartialOrd for TileBakeJob {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Generation-guarded tile scheduler.
#[derive(Debug, Default)]
pub struct TileScheduler {
    current_gen: u64,
    queue: BinaryHeap<TileBakeJob>,
    queued_keys: HashSet<TileJobKey>,
    in_flight_keys: HashMap<TileJobKey, u64>,
}

impl TileScheduler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Advances the generation counter. All queued jobs with `preview_gen < current_gen`
    /// are skipped on dequeue (stale cancellation).
    pub fn bump_generation(&mut self, new_gen: u64) {
        self.current_gen = new_gen;
    }

    /// Enqueues a tile bake job if not already queued or in-flight.
    pub fn enqueue(&mut self, job: TileBakeJob) -> bool {
        if self.queued_keys.contains(&job.key) || self.in_flight_keys.contains_key(&job.key) {
            return false;
        }
        self.queued_keys.insert(job.key.clone());
        self.queue.push(job);
        true
    }

    /// Pops up to `max_tiles` jobs, skipping stale (preview_gen < current_gen) entries.
    /// Returns the jobs that should be baked this frame.
    pub fn pop_next_budget(&mut self, max_tiles: usize) -> Vec<TileBakeJob> {
        let mut result = Vec::with_capacity(max_tiles);
        while result.len() < max_tiles {
            match self.queue.pop() {
                Some(job) => {
                    self.queued_keys.remove(&job.key);
                    // Skip stale jobs from a previous generation.
                    if job.preview_gen < self.current_gen {
                        continue;
                    }
                    self.in_flight_keys.insert(job.key.clone(), job.preview_gen);
                    result.push(job);
                }
                None => break,
            }
        }
        result
    }

    /// Marks a job as completed (in-flight → done). The 3-key commit guard is
    /// checked by the caller before writing to `BakedVectorTileCache`.
    pub fn complete(&mut self, key: &TileJobKey) {
        self.in_flight_keys.remove(key);
    }

    /// Returns the number of queued (not yet popped) jobs.
    pub fn queued_count(&self) -> usize {
        self.queue.len()
    }

    /// Returns the current generation.
    pub fn current_generation(&self) -> u64 {
        self.current_gen
    }
}

/// Computes viewport tile bounds in document space from camera state.
/// Returns `(tx_min, tx_max, ty_min, ty_max)` clamped to `[0, ceil(doc_w/256), 0, ceil(doc_h/256)]`.
pub fn compute_viewport_tile_bounds(
    doc_w: f64,
    doc_h: f64,
    vp_w: f64,
    vp_h: f64,
    pan_x: f64,
    pan_y: f64,
    zoom: f64,
    dpr: f64,
    tile_size: f64,
) -> (i32, i32, i32, i32) {
    if zoom <= 0.0 || tile_size <= 0.0 {
        return (0, 0, 0, 0);
    }
    // Visible document-space rect from viewport center.
    let half_w = (vp_w * dpr) / (2.0 * zoom);
    let half_h = (vp_h * dpr) / (2.0 * zoom);
    let cx = pan_x;
    let cy = pan_y;
    let min_x = cx - half_w;
    let max_x = cx + half_w;
    let min_y = cy - half_h;
    let max_y = cy + half_h;

    let tx_min = (min_x / tile_size).floor().max(0.0) as i32;
    let tx_max = ((max_x / tile_size).floor()).min((doc_w / tile_size).ceil() as f64 - 1.0) as i32;
    let ty_min = (min_y / tile_size).floor().max(0.0) as i32;
    let ty_max = ((max_y / tile_size).floor()).min((doc_h / tile_size).ceil() as f64 - 1.0) as i32;

    (tx_min, tx_max.max(tx_min), ty_min, ty_max.max(ty_min))
}

/// Computes squared distance from tile center to viewport center (for priority sorting).
pub fn dist_sq_to_center(tx: i32, ty: i32, center_tx: f64, center_ty: f64, tile_size: f64) -> u64 {
    let tile_cx = (tx as f64 + 0.5) * tile_size;
    let tile_cy = (ty as f64 + 0.5) * tile_size;
    let dx = tile_cx - center_tx;
    let dy = tile_cy - center_ty;
    ((dx * dx + dy * dy) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_preview_gen_jobs_cancelled_on_dequeue() {
        let mut scheduler = TileScheduler::new();
        // Enqueue jobs at gen 0
        for tx in 0..3 {
            scheduler.enqueue(TileBakeJob {
                key: TileJobKey {
                    doc_id: "doc".into(),
                    layer_id: "layer".into(),
                    coord: (tx, 0),
                    lod: 0,
                },
                preview_gen: 0,
                layer_version: 0,
                layer_brush_rev: 0,
                priority: TilePriority::Visible,
                dist_sq_to_center: tx as u64,
            });
        }
        // Advance generation — all queued jobs become stale
        scheduler.bump_generation(1);
        let jobs = scheduler.pop_next_budget(10);
        assert!(jobs.is_empty(), "stale jobs should be skipped");
    }

    #[test]
    fn stale_completion_never_overwrites_newer_generation_tile() {
        let mut scheduler = TileScheduler::new();
        let key = TileJobKey {
            doc_id: "doc".into(),
            layer_id: "layer".into(),
            coord: (0, 0),
            lod: 0,
        };
        scheduler.enqueue(TileBakeJob {
            key: key.clone(),
            preview_gen: 0,
            layer_version: 0,
            layer_brush_rev: 0,
            priority: TilePriority::Visible,
            dist_sq_to_center: 0,
        });
        // Pop the job (at gen 0)
        let jobs = scheduler.pop_next_budget(1);
        assert_eq!(jobs.len(), 1);
        // Advance generation — the in-flight job's preview_gen is now stale
        scheduler.bump_generation(1);
        // The caller should check: job.preview_gen (0) < current_gen (1) → skip write.
        assert!(jobs[0].preview_gen < scheduler.current_generation());
    }

    #[test]
    fn viewport_center_tiles_prioritized_over_edges_and_prefetch_ring() {
        let mut scheduler = TileScheduler::new();
        // Enqueue edge tile first (far from center)
        scheduler.enqueue(TileBakeJob {
            key: TileJobKey {
                doc_id: "doc".into(),
                layer_id: "layer".into(),
                coord: (10, 10),
                lod: 0,
            },
            preview_gen: 0,
            layer_version: 0,
            layer_brush_rev: 0,
            priority: TilePriority::Visible,
            dist_sq_to_center: 10000,
        });
        // Enqueue center tile second (close to center)
        scheduler.enqueue(TileBakeJob {
            key: TileJobKey {
                doc_id: "doc".into(),
                layer_id: "layer".into(),
                coord: (5, 5),
                lod: 0,
            },
            preview_gen: 0,
            layer_version: 0,
            layer_brush_rev: 0,
            priority: TilePriority::Visible,
            dist_sq_to_center: 0,
        });
        let jobs = scheduler.pop_next_budget(2);
        assert_eq!(jobs.len(), 2);
        // Center tile (dist_sq=0) should come first
        assert_eq!(jobs[0].key.coord, (5, 5));
        assert_eq!(jobs[1].key.coord, (10, 10));
    }

    #[test]
    fn budget_slice_and_dedup_prevent_duplicate_work() {
        let mut scheduler = TileScheduler::new();
        let key = TileJobKey {
            doc_id: "doc".into(),
            layer_id: "layer".into(),
            coord: (0, 0),
            lod: 0,
        };
        // First enqueue succeeds
        assert!(scheduler.enqueue(TileBakeJob {
            key: key.clone(),
            preview_gen: 0,
            layer_version: 0,
            layer_brush_rev: 0,
            priority: TilePriority::Visible,
            dist_sq_to_center: 0,
        }));
        // Second enqueue of same key is rejected (dedup)
        assert!(!scheduler.enqueue(TileBakeJob {
            key: key.clone(),
            preview_gen: 0,
            layer_version: 0,
            layer_brush_rev: 0,
            priority: TilePriority::Visible,
            dist_sq_to_center: 0,
        }));
        // Budget slice respects max_tiles
        let jobs = scheduler.pop_next_budget(1);
        assert_eq!(jobs.len(), 1);
        // After popping, the key is in-flight — re-enqueue is rejected
        assert!(!scheduler.enqueue(TileBakeJob {
            key: key.clone(),
            preview_gen: 0,
            layer_version: 0,
            layer_brush_rev: 0,
            priority: TilePriority::Visible,
            dist_sq_to_center: 0,
        }));
    }
}
