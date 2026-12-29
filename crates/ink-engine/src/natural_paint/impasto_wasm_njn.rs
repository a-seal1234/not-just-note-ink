//! [NJN] Seam #5 — WASM staging pool extracted from `impasto.rs`.
//!
//! Bounded free-list pool of reusable `MAP_READ` staging buffers for the
//! NaturalPaint async commit path. Declared as a child of
//! `crate::natural_paint::impasto` via `#[path]`; upstream `impasto.rs`
//! keeps only the `// [NJN]` mod decl + re-import.

use super::*;

/// WASM (TASK-214 perf): bounded free-list pool of reusable `MAP_READ` staging
/// buffers for the NaturalPaint async commit path. Mirrors the sparse-stroke
/// `WasmStagingPool`: acquire/release by size bucket, bounded per bucket, with
/// `created`/`reused` instrumentation counters.
#[cfg(target_arch = "wasm32")]
pub(super) struct NpStagingPool {
    free: Vec<Vec<wgpu::Buffer>>,
    created: u64,
    reused: u64,
}

#[cfg(target_arch = "wasm32")]
impl NpStagingPool {
    const MAX_PER_BUCKET: usize = 4;
    const NUM_BUCKETS: usize = crate::brush::sparse_stroke::STAGING_BUCKET_MAX + 1;

    pub(super) fn new() -> Self {
        Self {
            free: vec![Vec::new(); Self::NUM_BUCKETS],
            created: 0,
            reused: 0,
        }
    }

    /// Acquire a staging buffer of at least `size` bytes (recycled or fresh).
    pub(super) fn acquire(&mut self, device: &wgpu::Device, size: u64, label: &str) -> (wgpu::Buffer, usize) {
        let bucket = crate::brush::sparse_stroke::staging_bucket_for_size(size);
        if let Some(buf) = self.free[bucket].pop() {
            self.reused += 1;
            return (buf, bucket);
        }
        self.created += 1;
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: 1u64 << bucket,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        (buf, bucket)
    }

    /// Return a staging buffer to the pool after `unmap()` (destroys on overflow).
    pub(super) fn release(&mut self, buf: wgpu::Buffer, bucket: usize) {
        if self.free[bucket].len() < Self::MAX_PER_BUCKET {
            self.free[bucket].push(buf);
        } else {
            buf.destroy();
        }
    }
}