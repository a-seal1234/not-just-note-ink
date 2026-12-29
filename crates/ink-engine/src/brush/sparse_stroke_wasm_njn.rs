//! [NJN] Seam #5 — WASM staging pool extracted from `sparse_stroke.rs`.
//!
//! Bounded free-list pool of reusable `MAP_READ` staging buffers for the
//! tile-commit readback path. Declared as a child of
//! `crate::brush::sparse_stroke` via `#[path]`; upstream `sparse_stroke.rs`
//! keeps only the `// [NJN]` mod decl + re-import.

use super::*;

/// WASM (TASK-214 perf): bounded free-list pool of reusable `MAP_READ` staging
/// buffers. Replaces the per-chunk `device.create_buffer` + `destroy` cycle with
/// acquire/release by size bucket: consecutive commits of similar tile counts
/// recycle buffers instead of allocating/freeing GPU memory every stroke.
///
/// Invariants:
/// - A buffer is only handed out when it sits in the free list (never double-
///   mapped); it is returned immediately after `unmap()` in the drain path.
/// - Each bucket is capped at [`WasmStagingPool::MAX_PER_BUCKET`]; overflow
///   buffers are destroyed (bounded memory, no unbounded growth).
/// - `created` / `reused` are instrumentation counters proving reuse.
#[cfg(target_arch = "wasm32")]
pub(super) struct WasmStagingPool {
    /// Free buffers indexed by size bucket (bucket `i` holds `2^i`-byte buffers).
    free: Vec<Vec<wgpu::Buffer>>,
    /// Total buffers ever created (instrumentation).
    created: u64,
    /// Total buffers handed out from the free list (instrumentation).
    reused: u64,
}

#[cfg(target_arch = "wasm32")]
impl WasmStagingPool {
    /// Max pooled buffers per size bucket (bounded pool).
    const MAX_PER_BUCKET: usize = 4;
    /// Number of size buckets (0..=31; 2^31 = 2 GiB, far beyond any chunk).
    const NUM_BUCKETS: usize = STAGING_BUCKET_MAX + 1;

    pub(super) fn new() -> Self {
        Self {
            free: vec![Vec::new(); Self::NUM_BUCKETS],
            created: 0,
            reused: 0,
        }
    }

    /// Acquire a staging buffer of at least `size` bytes. Recycles from the
    /// free list when available; otherwise creates a new `2^bucket`-byte buffer.
    pub(super) fn acquire(&mut self, device: &wgpu::Device, size: u64) -> (wgpu::Buffer, usize) {
        let bucket = staging_bucket_for_size(size);
        if let Some(buf) = self.free[bucket].pop() {
            self.reused += 1;
            return (buf, bucket);
        }
        self.created += 1;
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ink-tile-commit-rgba8-wasm-readback"),
            size: 1u64 << bucket,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        (buf, bucket)
    }

    /// Return a staging buffer to the pool after `unmap()`. Destroys it when
    /// the bucket is full (bounded pool).
    pub(super) fn release(&mut self, buf: wgpu::Buffer, bucket: usize) {
        if self.free[bucket].len() < Self::MAX_PER_BUCKET {
            self.free[bucket].push(buf);
        } else {
            buf.destroy();
        }
    }
}