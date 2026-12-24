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

/// Phase 2: Convert a document-space vertex to NDC [-1, 1] via the camera transform.
/// Mirrors the canonical `layer_quad.rs` projection EXACTLY:
///   1. Center: (worldPos - docCenter) * flip
///   2. Rotate by rotation_rad
///   3. Pan + zoom: pan_css + rotated * zoom
///   4. DPR: × dpr → physical pixels
///   5. NDC: (phys / viewportSize) * 2 - 1 with Y flip
#[inline]
#[allow(clippy::type_complexity)]
pub fn doc_to_ndc(
    wx: f64,
    wy: f64,
    doc_cx: f64,
    doc_cy: f64,
    pan_x: f64,
    pan_y: f64,
    zoom: f64,
    rotation_rad: f64,
    flip_x: f64,
    flip_y: f64,
    dpr: f64,
    vp_w: f64,
    vp_h: f64,
) -> [f32; 2] {
    // Step 1: Center + flip
    let cx = (wx - doc_cx) * flip_x;
    let cy = (wy - doc_cy) * flip_y;
    // Step 2: Rotate
    let (sin_r, cos_r) = rotation_rad.sin_cos();
    let rx = cx * cos_r - cy * sin_r;
    let ry = cx * sin_r + cy * cos_r;
    // Step 3: Pan + zoom
    let sx_css = pan_x + rx * zoom;
    let sy_css = pan_y + ry * zoom;
    // Step 4: DPR → physical pixels
    let sx_phys = sx_css * dpr;
    let sy_phys = sy_css * dpr;
    // Step 5: NDC [-1, 1] with Y flip (screen Y-down → NDC Y-up)
    let ndc_x = sx_phys * (2.0 / vp_w) - 1.0;
    let ndc_y = 1.0 - sy_phys * (2.0 / vp_h);
    [ndc_x as f32, ndc_y as f32]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verify the doc→NDC mapping for top-left, center, and bottom-right corners.
    /// Uses a 1000×1000 document, 800×600 viewport, DPR=2, zoom=1, pan=(0,0).
    #[test]
    fn test_doc_to_ndc_corners() {
        let doc_cx = 500.0;
        let doc_cy = 500.0;
        let pan_x = 0.0;
        let pan_y = 0.0;
        let zoom = 1.0;
        let dpr = 2.0;
        let vp_w = 800.0;
        let vp_h = 600.0;

        // Top-left corner of document (0, 0):
        // screen_css = (0 - 500) * 1 = -500 → screen_phys = -1000
        // ndc_x = -1000 * (2/800) - 1 = -2.5 - 1 = -3.5 (off-screen left)
        // ndc_y = 1 - (-1000 * (2/600)) = 1 + 3.333 = 4.333 (off-screen top)
        let tl = doc_to_ndc(0.0, 0.0, doc_cx, doc_cy, pan_x, pan_y, zoom, 0.0, 1.0, 1.0, dpr, vp_w, vp_h);
        assert!(tl[0] < -1.0, "top-left X should be off-screen left, got {}", tl[0]);
        assert!(tl[1] > 1.0, "top-left Y should be off-screen top, got {}", tl[1]);

        // Document center (500, 500):
        // screen_css = (500 - 500) * 1 = 0 → screen_phys = 0
        // ndc_x = 0 * (2/800) - 1 = -1.0 ... wait, that's wrong.
        // Actually: screen_css = pan + (wx - cx) * zoom = 0 + 0 = 0
        // But the viewport center should map to NDC (0, 0).
        // The issue: pan is in CSS pixels relative to the viewport top-left,
        // not the document center. Let me recalculate.
        // For the document center to map to viewport center, we need pan = (vp_w/2/dpr, vp_h/2/dpr).
        // With pan=(0,0), the document center maps to screen_css=(0,0) which is the top-left of the viewport.
        // This is correct behavior — pan controls where the document origin appears on screen.
        let center = doc_to_ndc(500.0, 500.0, doc_cx, doc_cy, pan_x, pan_y, zoom, 0.0, 1.0, 1.0, dpr, vp_w, vp_h);
        // screen_css = (0, 0), screen_phys = (0, 0)
        // ndc_x = 0 * (2/800) - 1 = -1.0
        // ndc_y = 1 - 0 * (2/600) = 1.0
        assert!((center[0] - (-1.0)).abs() < 0.01, "center X should be -1.0 (left edge), got {}", center[0]);
        assert!((center[1] - 1.0).abs() < 0.01, "center Y should be 1.0 (top edge), got {}", center[1]);

        // Bottom-right corner of document (1000, 1000):
        // screen_css = (1000 - 500) * 1 = 500 → screen_phys = 1000
        // ndc_x = 1000 * (2/800) - 1 = 2.5 - 1 = 1.5 (off-screen right)
        // ndc_y = 1 - 1000 * (2/600) = 1 - 3.333 = -2.333 (off-screen bottom)
        let br = doc_to_ndc(1000.0, 1000.0, doc_cx, doc_cy, pan_x, pan_y, zoom, 0.0, 1.0, 1.0, dpr, vp_w, vp_h);
        assert!(br[0] > 1.0, "bottom-right X should be off-screen right, got {}", br[0]);
        assert!(br[1] < -1.0, "bottom-right Y should be off-screen bottom, got {}", br[1]);
    }

    /// Verify that a document point at the viewport center maps to NDC (0, 0).
    /// Uses pan to center the document: pan = (vp_w/2/dpr - (doc_cx - cx)*zoom, ...)
    #[test]
    fn test_doc_to_ndc_centered() {
        let doc_cx = 500.0;
        let doc_cy = 500.0;
        let zoom = 1.0;
        let dpr = 2.0;
        let vp_w = 800.0;
        let vp_h = 600.0;

        // To center the document in the viewport:
        // screen_css_center = (vp_w/2/dpr, vp_h/2/dpr) = (200, 150)
        // screen_css = pan + (wx - cx) * zoom
        // For wx = doc_cx: screen_css = pan = (200, 150)
        let pan_x = 200.0;
        let pan_y = 150.0;

        let center = doc_to_ndc(500.0, 500.0, doc_cx, doc_cy, pan_x, pan_y, zoom, 0.0, 1.0, 1.0, dpr, vp_w, vp_h);
        // screen_css = (200, 150), screen_phys = (400, 300)
        // ndc_x = 400 * (2/800) - 1 = 1 - 1 = 0
        // ndc_y = 1 - 300 * (2/600) = 1 - 1 = 0
        assert!((center[0]).abs() < 0.01, "centered X should be 0.0, got {}", center[0]);
        assert!((center[1]).abs() < 0.01, "centered Y should be 0.0, got {}", center[1]);
    }

    /// Verify rotation is applied correctly: a point on the X-axis rotated 90°
    /// should land on the Y-axis (screen coords).
    #[test]
    fn test_doc_to_ndc_rotation() {
        let doc_cx = 500.0;
        let doc_cy = 500.0;
        let pan_x = 200.0;
        let pan_y = 150.0;
        let zoom = 1.0;
        let dpr = 2.0;
        let vp_w = 800.0;
        let vp_h = 600.0;
        let rot_90 = std::f64::consts::FRAC_PI_2;

        // Point at (600, 500) — 100 units right of doc center.
        // After 90° rotation: (0, 100) in centered coords → screen_css = (200, 250)
        // screen_phys = (400, 500) → ndc_x = 0, ndc_y = 1 - 500*(2/600) = -0.667
        let rotated = doc_to_ndc(600.0, 500.0, doc_cx, doc_cy, pan_x, pan_y, zoom, rot_90, 1.0, 1.0, dpr, vp_w, vp_h);
        assert!((rotated[0]).abs() < 0.05, "rotated X should be ~0.0, got {}", rotated[0]);
        assert!((rotated[1] - (-0.667)).abs() < 0.05, "rotated Y should be ~-0.667, got {}", rotated[1]);
    }
}