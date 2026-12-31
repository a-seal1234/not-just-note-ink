//! Per-stroke RAM-only geometry cache (Phase B).
//!
//! Keyed by `(stroke.rev, layer_brush_rev)`, never serialized. Caches the evaluated
//! widths, world-space bounds, and display paths (variable-width outline / uniform
//! centerline) so taper + Catmull-Rom are not recomputed every frame.
//!
//! `layer_brush_rev` bumps whenever the active brush defaults change, invalidating
//! every cached stroke in the layer at once (strokes with self-contained overrides
//! still re-key on their own `rev`).

use super::stroke::Bounds;
use kurbo::BezPath;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;

/// Cached geometry for a single committed stroke.
#[derive(Debug, Clone)]
pub struct CachedStrokeGeometry {
    pub stroke_rev: u64,
    pub layer_brush_rev: u64,
    /// Evaluated per-knot widths (same order as `stroke.knots`).
    pub widths: Vec<f32>,
    /// World-space bounds derived from the evaluated widths.
    pub bounds: Bounds,
    /// Variable-width outline in local stroke space (present when widths vary).
    pub outline: Option<BezPath>,
    /// Uniform-width Catmull-Rom centerline (present when widths are constant).
    pub centerline: Option<BezPath>,
}

impl CachedStrokeGeometry {
    #[inline]
    pub fn matches(&self, stroke_rev: u64, layer_brush_rev: u64) -> bool {
        self.stroke_rev == stroke_rev && self.layer_brush_rev == layer_brush_rev
    }
}

/// Runtime-only cache container stored on `VectorLayerState`.
#[derive(Debug, Default)]
pub struct VectorGeometryCache {
    entries: Mutex<HashMap<u64, Arc<CachedStrokeGeometry>>>,
}

impl VectorGeometryCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the cached entry for `vec_num` if it matches both keys.
    pub fn get(
        &self,
        vec_num: u64,
        stroke_rev: u64,
        layer_brush_rev: u64,
    ) -> Option<Arc<CachedStrokeGeometry>> {
        let entries = self.entries.lock();
        entries
            .get(&vec_num)
            .filter(|e| e.matches(stroke_rev, layer_brush_rev))
            .cloned()
    }

    pub fn insert(&self, vec_num: u64, entry: Arc<CachedStrokeGeometry>) {
        self.entries.lock().insert(vec_num, entry);
    }

    /// Drops every cached entry (used when stroke sets are replaced wholesale).
    pub fn clear(&self) {
        self.entries.lock().clear();
    }

    /// Drops entries for deleted strokes (keeps memory bounded as history grows).
    pub fn remove(&self, vec_num: u64) {
        self.entries.lock().remove(&vec_num);
    }

    pub fn len(&self) -> usize {
        self.entries.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.lock().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vector::render::build_stroke_geometry_cache;
    use crate::vector::stroke::{
        identity_transform, Bounds, VectorKnot, VectorStroke, VectorTool,
    };
    use crate::vector::widths::StrokeDefaultDynamics;

    fn knot(x: f64, w: f32) -> VectorKnot {
        VectorKnot {
            x,
            y: 0.0,
            pressure: 1.0,
            width: w,
            timestamp: 0.0,
            angle: None,
            handle_in: None,
            handle_out: None,
            handle_type: None,
            tilt_x: None,
            tilt_y: None,
            twist: None,
            velocity: None,
        }
    }

    fn stroke(rev: u64) -> VectorStroke {
        VectorStroke {
            vec_num: 1,
            layer_id: "l".into(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: VectorTool::Brush,
            curve_type: Default::default(),
            closed: false,
            color: "#000".into(),
            fill_color: None,
            base_width: 10.0,
            opacity: 1.0,
            cap_style: Default::default(),
            join_style: Default::default(),
            miter_limit: None,
            brush_id: None,
            brush_hash: None,
            asset_hash: None,
            active_mask_hash: None,
            brush_overrides: None,
            seed: None,
            draw_zoom: None,
            baked_widths: true,
            knots: vec![knot(0.0, 6.0), knot(10.0, 14.0), knot(20.0, 8.0)],
            transform: identity_transform(),
            bounds: Bounds::default(),
            rev,
        }
    }

    #[test]
    fn cache_entry_invalidates_on_stroke_rev_and_brush_rev() {
        let cache = VectorGeometryCache::new();
        let s = stroke(3);
        let entry = Arc::new(build_stroke_geometry_cache(&s, &StrokeDefaultDynamics::default(), s.rev, 7));
        cache.insert(1, entry);

        assert!(cache.get(1, 3, 7).is_some(), "matching keys hit");
        assert!(cache.get(1, 4, 7).is_none(), "stroke rev change invalidates");
        assert!(cache.get(1, 3, 8).is_none(), "layer brush rev change invalidates");
        assert!(cache.get(2, 3, 7).is_none(), "different stroke misses");
    }

    #[test]
    fn cache_stores_widths_bounds_outline_and_centerline() {
        let s = stroke(1);
        let entry = build_stroke_geometry_cache(&s, &StrokeDefaultDynamics::default(), 1, 2);
        assert_eq!(entry.widths, vec![6.0, 14.0, 8.0]);
        assert!(entry.bounds.max_x >= 27.0, "bounds include half width");
        assert!(entry.outline.is_some(), "variable widths => outline");
        assert!(entry.centerline.is_none());

        let mut uniform = stroke(2);
        for k in &mut uniform.knots {
            k.width = 10.0;
        }
        let entry = build_stroke_geometry_cache(&uniform, &StrokeDefaultDynamics::default(), 2, 2);
        assert!(entry.outline.is_none());
        assert!(entry.centerline.is_some(), "uniform widths => centerline");
    }

    #[test]
    fn cache_remove_prunes_entries() {
        let cache = VectorGeometryCache::new();
        let s = stroke(1);
        cache.insert(1, Arc::new(build_stroke_geometry_cache(&s, &StrokeDefaultDynamics::default(), 1, 0)));
        assert_eq!(cache.len(), 1);
        cache.remove(1);
        assert!(cache.is_empty());
    }
}
