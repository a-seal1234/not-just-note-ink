//! Layers drawn somewhere else than their pixels are: moved, scaled and turned by an animation.
//!
//! Scaling and turning a layer looks the same as looking at it with another camera, so a posed
//! layer is drawn from its own pixels at full sharpness and nothing has to be resampled first.

use super::layer_tree::{build_layer_tree, LayerTreeNode};
use super::stack_cache::Fnv1a64;
use crate::camera::doc_to_viewport_css;
use crate::document::{CanvasDimensions, LayerNode};
use crate::types::CameraState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::hash::Hash;

/// Where a layer or folder is drawn, relative to where its pixels are.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerPose {
    /// Offset in canvas pixels
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    /// Degrees, clockwise
    pub rotation: f64,
    /// Canvas point that the layer is scaled and turned around
    pub pivot_x: f64,
    pub pivot_y: f64,
}

/// `p -> scale · rotate(degrees) · p + (x, y)`
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Placement {
    scale: f64,
    degrees: f64,
    x: f64,
    y: f64,
}

impl Placement {
    /// `None` for a layer that stays in place, or a pose that makes no sense.
    fn from_pose(pose: &LayerPose) -> Option<Self> {
        let LayerPose { x, y, scale, rotation, pivot_x, pivot_y } = *pose;
        let is_valid = [x, y, scale, rotation, pivot_x, pivot_y].iter().all(|v| v.is_finite());
        let is_still = x == 0.0 && y == 0.0 && scale == 1.0 && rotation % 360.0 == 0.0;
        if !is_valid || scale <= 0.0 || is_still {
            return None;
        }
        let turned = Self { scale, degrees: rotation, x: 0.0, y: 0.0 };
        let (px, py) = turned.apply(pivot_x, pivot_y);
        Some(Self { x: pivot_x + x - px, y: pivot_y + y - py, ..turned })
    }

    fn apply(&self, x: f64, y: f64) -> (f64, f64) {
        let (sin, cos) = self.degrees.to_radians().sin_cos();
        (
            self.scale * (x * cos - y * sin) + self.x,
            self.scale * (x * sin + y * cos) + self.y,
        )
    }

    /// First `inner`, then `self`.
    fn after(&self, inner: &Self) -> Self {
        let (x, y) = self.apply(inner.x, inner.y);
        Self { scale: self.scale * inner.scale, degrees: self.degrees + inner.degrees, x, y }
    }

    pub(crate) fn scale(&self) -> f32 {
        self.scale as f32
    }

    /// Moved by whole pixels at most, so that pixels stay pixels.
    pub(crate) fn is_pixel_aligned(&self) -> bool {
        let is_whole = |v: f64| (v - v.round()).abs() < 1e-3;
        (self.scale - 1.0).abs() < 1e-6
            && self.degrees % 360.0 == 0.0
            && is_whole(self.x)
            && is_whole(self.y)
    }

    /// The camera that sees the layer where it is like `camera` sees the posed layer.
    pub(crate) fn camera(&self, camera: &CameraState, canvas: CanvasDimensions) -> CameraState {
        // A camera places the center of the canvas and turns everything around it
        let (w, h) = (canvas.width as f32, canvas.height as f32);
        let (x, y) = self.apply(f64::from(w) * 0.5, f64::from(h) * 0.5);
        let (pan_x, pan_y) = doc_to_viewport_css(x as f32, y as f32, w, h, camera);
        let is_mirrored = camera.flip_x != camera.flip_y;
        let turn = if is_mirrored { -self.degrees } else { self.degrees };
        CameraState {
            pan_x,
            pan_y,
            zoom: camera.zoom * self.scale as f32,
            rotation: ((f64::from(camera.rotation) + turn) % 360.0) as f32,
            ..*camera
        }
    }
}

/// Placements by index in `Document::layers`; layers that stay in place are left out.
#[derive(Debug, Default)]
pub(crate) struct LayerPlacements(HashMap<usize, Placement>);

impl LayerPlacements {
    /// Folders take their layers along, and a layer takes along what is clipped to it.
    pub(crate) fn resolve(layers: &[LayerNode], poses: &HashMap<String, LayerPose>) -> Self {
        let mut placements = Self::default();
        if !poses.is_empty() {
            placements.visit(&build_layer_tree(layers), None, layers, poses);
        }
        placements
    }

    fn visit(
        &mut self,
        top_to_bottom: &[LayerTreeNode],
        folder: Option<Placement>,
        layers: &[LayerNode],
        poses: &HashMap<String, LayerPose>,
    ) {
        // Same pairing as `group_tree_nodes_for_compositing`
        let mut clip_base: Option<Option<Placement>> = None;
        for node in top_to_bottom.iter().rev() {
            let Some(layer) = layers.get(node.layer_index) else {
                continue;
            };
            let base = clip_base.filter(|_| layer.meta.clipped.unwrap_or(false));
            let outer = base.unwrap_or(folder);
            let own = poses.get(&layer.meta.id).and_then(Placement::from_pose);
            let placement = match (outer, own) {
                (Some(outer), Some(own)) => Some(outer.after(&own)),
                (outer, own) => outer.or(own),
            };
            if base.is_none() {
                clip_base = Some(placement);
            }
            if let Some(placement) = placement {
                self.0.insert(node.layer_index, placement);
            }
            self.visit(&node.children, placement, layers, poses);
        }
    }

    /// Whether the layer is drawn somewhere else, so that a pen on the canvas would miss it.
    pub(crate) fn is_moved(
        layers: &[LayerNode],
        poses: &HashMap<String, LayerPose>,
        layer_id: &str,
    ) -> bool {
        let placements = Self::resolve(layers, poses);
        layers.iter().position(|l| l.meta.id == layer_id).is_some_and(|i| placements.get(i).is_some())
    }

    pub(crate) fn get(&self, layer_index: usize) -> Option<&Placement> {
        self.0.get(&layer_index)
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (usize, &Placement)> {
        self.0.iter().map(|(index, placement)| (*index, placement))
    }

    pub(crate) fn hash_layer(&self, h: &mut Fnv1a64, layer_index: usize) {
        let placement = self.get(layer_index);
        placement.is_some().hash(h);
        if let Some(p) = placement {
            for value in [p.scale, p.degrees, p.x, p.y] {
                h.write_f64(value);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{LayerNodeMeta, LayerType};
    use crate::tiles::{SparseLayerGrid, TileFormat};

    const CANVAS: CanvasDimensions = CanvasDimensions { width: 400, height: 300, dpi: 72 };

    fn pose(x: f64, y: f64, scale: f64, rotation: f64, pivot: (f64, f64)) -> LayerPose {
        LayerPose { x, y, scale, rotation, pivot_x: pivot.0, pivot_y: pivot.1 }
    }

    fn layer(id: &str, parent: Option<&str>, setup: impl Fn(&mut LayerNodeMeta)) -> LayerNode {
        let mut meta = LayerNodeMeta::new_raster(id, id);
        meta.parent_id = parent.map(str::to_string);
        setup(&mut meta);
        LayerNode { meta, grid: SparseLayerGrid::new(TileFormat::Color32Bit) }
    }

    fn assert_near(actual: (f64, f64), expected: (f64, f64)) {
        let distance = (actual.0 - expected.0).hypot(actual.1 - expected.1);
        assert!(distance < 0.01, "{actual:?} instead of {expected:?}");
    }

    #[test]
    fn turns_and_scales_around_the_pivot() {
        let p = Placement::from_pose(&pose(10.0, 5.0, 2.0, 90.0, (100.0, 50.0))).unwrap();
        assert_near(p.apply(100.0, 50.0), (110.0, 55.0));
        // To the right of the pivot turns clockwise to below it
        assert_near(p.apply(110.0, 50.0), (110.0, 75.0));
    }

    #[test]
    fn a_camera_sees_the_posed_layer_where_it_belongs() {
        let p = Placement::from_pose(&pose(-30.0, 12.0, 1.7, 33.0, (80.0, 220.0))).unwrap();
        for (flip_x, flip_y) in [(false, false), (true, false), (false, true), (true, true)] {
            let camera =
                CameraState { pan_x: 70.0, pan_y: -20.0, zoom: 0.8, rotation: 25.0, flip_x, flip_y };
            let layer_camera = p.camera(&camera, CANVAS);
            for (x, y) in [(0.0, 0.0), (400.0, 0.0), (123.0, 250.0)] {
                let (px, py) = p.apply(x, y);
                let on_screen = |x: f64, y: f64, cam: &CameraState| {
                    let (sx, sy) = doc_to_viewport_css(x as f32, y as f32, 400.0, 300.0, cam);
                    (f64::from(sx), f64::from(sy))
                };
                assert_near(on_screen(x, y, &layer_camera), on_screen(px, py, &camera));
            }
        }
    }

    #[test]
    fn folders_and_clip_bases_take_layers_along() {
        // Top to bottom
        let layers = [
            layer("shade", Some("f"), |m| m.clipped = Some(true)),
            layer("line", Some("f"), |_| {}),
            layer("still", Some("f"), |_| {}),
            layer("f", None, |m| m.layer_type = LayerType::Folder),
            layer("paper", None, |_| {}),
        ];
        let poses = HashMap::from([
            ("f".to_string(), pose(100.0, 0.0, 2.0, 0.0, (0.0, 0.0))),
            ("line".to_string(), pose(0.0, 10.0, 1.0, 0.0, (0.0, 0.0))),
        ]);
        let placements = LayerPlacements::resolve(&layers, &poses);
        let at = |index: usize| placements.get(index).unwrap().apply(1.0, 1.0);
        assert_near(at(0), (102.0, 22.0));
        assert_near(at(1), (102.0, 22.0));
        assert_near(at(2), (102.0, 2.0));
        assert_near(at(3), (102.0, 2.0));
        assert!(placements.get(4).is_none());
        assert_eq!(LayerPlacements::resolve(&layers, &HashMap::new()).iter().count(), 0);
    }

    #[test]
    fn ignores_broken_and_resting_poses() {
        assert!(Placement::from_pose(&pose(0.0, 0.0, 1.0, 720.0, (9.0, 9.0))).is_none());
        for broken in [f64::NAN, f64::INFINITY] {
            assert!(Placement::from_pose(&pose(broken, 0.0, 1.0, 0.0, (0.0, 0.0))).is_none());
        }
        assert!(Placement::from_pose(&pose(0.0, 0.0, 0.0, 0.0, (0.0, 0.0))).is_none());
    }
}
