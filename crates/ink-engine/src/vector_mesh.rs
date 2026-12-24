//! Phase 2: Transient vector mesh storage for the GPU vector pass.
//!
//! The TS side triangulates `vectorStrokeGeometry` outlines into flat 2D
//! triangles and uploads them here via `EngineCommand::UpdateVectorMesh`.
//! The compositor draws these triangles in the Vector Layer's z-order slot
//! with a flat-color shader — crisp at viewport resolution, no doc-res
//! tile grid dependency.
//!
//! Runtime-only: never persisted to OPFS (schema shared with stable unchanged).

/// A triangulated vector mesh for a single layer (all strokes combined).
#[derive(Clone, Debug)]
pub struct VectorMeshData {
    /// Vertex positions: `[x, y, x, y, ...]` in document coordinates (f64).
    pub vertices: Vec<f64>,
    /// Triangle indices: `[i0, i1, i2, ...]` into the vertex array.
    pub indices: Vec<u32>,
    /// Flat fill color `[r, g, b, a]` (0–1 range).
    pub color: [f32; 4],
    /// Layer opacity multiplier (0–1).
    pub opacity: f32,
}