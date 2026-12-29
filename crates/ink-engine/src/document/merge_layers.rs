//! "Merge Selected Layers": turns several layers and folders into one raster layer.
//!
//! The pixels are drawn by the compositor that draws the canvas, so screentones, layer styles and
//! expression colors end up in the result. That takes three steps: [`Document::plan_merge_layers`]
//! decides what is merged and where the result goes, [`Document::merge_layers_source`] builds a
//! document holding only that, and [`Document::apply_merge_layers`] puts its picture in place of
//! the merged layers.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::{BlendMode, Document, ExpressionColor, LayerId, LayerNode, LayerNodeMeta, LayerType};
use crate::io::compositor_cpu;
use crate::tiles::{RectI32, SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind};
use crate::ScratchBackend;

/// Error codes, turned into messages by the app.
pub const MERGE_NEEDS_TWO: &str = "merge-layers:needs-two";
pub const MERGE_LOCKED: &str = "merge-layers:locked";
pub const MERGE_CLIP_BASE: &str = "merge-layers:clip-base";

const MAX_DEPTH: usize = 64;

#[derive(Debug, Clone, PartialEq)]
pub struct MergeLayersPlan {
    /// Layers that become the merged layer, folder contents included.
    removed: HashSet<LayerId>,
    /// `removed` and the folders between them and `parent_id`, which are drawn but stay.
    drawn: HashSet<LayerId>,
    /// Folder the merged layer goes into.
    parent_id: Option<LayerId>,
    /// The merged layer goes right above the layer at this index.
    insert_at: usize,
    /// Hidden layers clipped to a merged one. They move above the result and stay clipped to it.
    float_above: Vec<LayerId>,
    /// `(layer, base)`: layers clipped to a base that is not merged. The base's shape is cut into
    /// their pixels.
    cut_to_base: Vec<(LayerId, LayerId)>,
    /// All of them are clipped to the same base, so the result is clipped to it too.
    clipped: bool,
    blend_mode: BlendMode,
    top_id: LayerId,
}

/// Parent and clipping relations of a layer list (top to bottom).
struct Tree<'a> {
    layers: &'a [LayerNode],
    index: HashMap<&'a str, usize>,
}

impl<'a> Tree<'a> {
    fn new(layers: &'a [LayerNode]) -> Self {
        let index = layers
            .iter()
            .enumerate()
            .map(|(i, l)| (l.meta.id.as_str(), i))
            .collect();
        Self { layers, index }
    }

    fn parent(&self, i: usize) -> Option<usize> {
        let id = self.layers[i].meta.parent_id.as_deref()?;
        self.index.get(id).copied().filter(|&p| p != i)
    }

    /// Nearest first.
    fn ancestors(&self, i: usize) -> Vec<usize> {
        std::iter::successors(self.parent(i), |&p| self.parent(p))
            .take(MAX_DEPTH)
            .collect()
    }

    fn is_clipped(&self, i: usize) -> bool {
        self.layers[i].meta.clipped.unwrap_or(false)
    }

    fn is_shown(&self, i: usize) -> bool {
        let meta = &self.layers[i].meta;
        meta.visible && meta.opacity > 0.001
    }

    /// The layer that a clipped layer is clipped to.
    fn clip_base(&self, i: usize) -> Option<usize> {
        if !self.is_clipped(i) {
            return None;
        }
        let parent = self.parent(i);
        (i + 1..self.layers.len()).find(|&j| self.parent(j) == parent && !self.is_clipped(j))
    }

    /// The sibling right above.
    fn above(&self, i: usize) -> Option<usize> {
        let parent = self.parent(i);
        (0..i).rev().find(|&j| self.parent(j) == parent)
    }

    /// Deepest folder that holds all of `items`.
    fn common_parent(&self, items: &[usize]) -> Option<usize> {
        let (&first, rest) = items.split_first()?;
        let others: Vec<Vec<usize>> = rest.iter().map(|&i| self.ancestors(i)).collect();
        self.ancestors(first)
            .into_iter()
            .find(|a| others.iter().all(|o| o.contains(a)))
    }
}

impl Document {
    /// Works out what merging `selected` removes and creates. Hidden layers of the selection are
    /// left as they are. Layers clipped to a merged layer are merged with it, or the picture would
    /// change.
    pub fn plan_merge_layers(&self, selected: &[LayerId]) -> Result<MergeLayersPlan, String> {
        let tree = Tree::new(&self.layers);
        let id_of = |i: usize| self.layers[i].meta.id.clone();

        let picked: HashSet<usize> = selected
            .iter()
            .filter_map(|id| tree.index.get(id.as_str()).copied())
            .collect();
        let mut roots: Vec<usize> = picked
            .iter()
            .copied()
            .filter(|&i| !tree.ancestors(i).iter().any(|a| picked.contains(a)))
            .collect();
        roots.sort_unstable();

        let parent = tree.common_parent(&roots);
        roots.retain(|&i| {
            tree.is_shown(i)
                && tree
                    .ancestors(i)
                    .into_iter()
                    .take_while(|&a| Some(a) != parent)
                    .all(|a| tree.is_shown(a))
                && tree.clip_base(i).is_none_or(|b| tree.is_shown(b))
        });
        if roots.len() < 2 {
            return Err(MERGE_NEEDS_TWO.to_string());
        }

        let mut float_above = Vec::new();
        for base in roots.clone() {
            if tree.is_clipped(base) {
                continue;
            }
            let mut next = tree.above(base);
            while let Some(i) = next.filter(|&i| tree.is_clipped(i)) {
                if !tree.is_shown(i) {
                    float_above.push(i);
                } else if !roots.contains(&i) {
                    roots.push(i);
                }
                next = tree.above(i);
            }
        }
        roots.sort_unstable();
        float_above.sort_unstable();
        let parent = tree.common_parent(&roots);

        let removed: HashSet<usize> = (0..self.layers.len())
            .filter(|&i| roots.contains(&i) || tree.ancestors(i).iter().any(|a| roots.contains(a)))
            .collect();
        if !removed
            .iter()
            .any(|&i| self.layers[i].meta.layer_type.has_tiles())
        {
            return Err(MERGE_NEEDS_TWO.to_string());
        }

        let mut drawn = removed.clone();
        for &root in &roots {
            drawn.extend(
                tree.ancestors(root)
                    .into_iter()
                    .take_while(|&a| Some(a) != parent),
            );
        }
        let locked = |i: usize| self.layers[i].meta.locked;
        if removed.iter().any(|&i| locked(i))
            || roots
                .iter()
                .any(|&r| tree.ancestors(r).into_iter().any(locked))
        {
            return Err(MERGE_LOCKED.to_string());
        }

        let first_base = tree.clip_base(roots[0]);
        let clipped = first_base.is_some_and(|b| {
            !removed.contains(&b)
                && tree.parent(b) == parent
                && roots.iter().all(|&r| tree.clip_base(r) == Some(b))
        });

        let mut cut_to_base = Vec::new();
        if !clipped {
            let mut sorted: Vec<usize> = drawn.iter().copied().collect();
            sorted.sort_unstable();
            for i in sorted {
                let Some(base) = tree.clip_base(i).filter(|b| !removed.contains(b)) else {
                    continue;
                };
                if !self.layers[base].meta.layer_type.has_tiles() {
                    return Err(MERGE_CLIP_BASE.to_string());
                }
                cut_to_base.push((id_of(i), id_of(base)));
            }
        }

        // The folder member that holds each root; the topmost of them marks the position
        let mut insert_at = roots
            .iter()
            .filter_map(|&r| {
                std::iter::once(r)
                    .chain(tree.ancestors(r))
                    .find(|&i| tree.parent(i) == parent)
            })
            .min()
            .unwrap_or(roots[0]);
        if !clipped {
            // Never between a layer and the layers clipped to it
            while let Some(i) = tree.above(insert_at).filter(|&i| tree.is_clipped(i)) {
                insert_at = i;
            }
        }

        // A blend mode that all bottom-level parts share stays on the result
        let mut modes = drawn.iter().copied().filter_map(|i| {
            let meta = &self.layers[i].meta;
            let is_part = tree.parent(i) == parent
                && tree.is_shown(i)
                && meta.layer_type != LayerType::Adjustment
                && (clipped
                    || !tree.is_clipped(i)
                    || tree.clip_base(i).is_none_or(|b| !removed.contains(&b)));
            is_part.then_some(meta.blend_mode)
        });
        let blend_mode = match modes.next() {
            Some(mode) if mode != BlendMode::PassThrough && modes.all(|m| m == mode) => mode,
            _ => BlendMode::Normal,
        };

        Ok(MergeLayersPlan {
            removed: removed.into_iter().map(id_of).collect(),
            drawn: drawn.into_iter().map(id_of).collect(),
            parent_id: parent.map(id_of),
            insert_at,
            float_above: float_above.into_iter().map(id_of).collect(),
            cut_to_base,
            clipped,
            blend_mode,
            top_id: id_of(roots[0]),
        })
    }

    /// A document with only the merged layers in it, whose picture is the merged layer. Layers
    /// that get the shape of their clipping base cut into them are renamed after `new_id`, because
    /// the graphics card keeps tiles and masks by layer id.
    pub fn merge_layers_source(
        &self,
        plan: &MergeLayersPlan,
        new_id: &str,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Document, String> {
        let mut source = self.clone_cow_snapshot();
        // The paper is laid over the whole document, not into a layer
        source.canvas_texture = None;
        source.active_layer_id = None;

        let mut renamed: HashMap<LayerId, LayerId> = HashMap::new();
        for (id, base_id) in &plan.cut_to_base {
            let (Some(base), Some(layer)) = (
                self.layers.iter().find(|l| &l.meta.id == base_id),
                source.layers.iter_mut().find(|l| &l.meta.id == id),
            ) else {
                continue;
            };
            cut_to_shape(layer, base, scratch)?;
            renamed.insert(id.clone(), format!("{new_id}~{id}"));
        }

        source.layers.retain(|l| plan.drawn.contains(&l.meta.id));
        for layer in &mut source.layers {
            let meta = &mut layer.meta;
            if plan.clipped && meta.parent_id == plan.parent_id {
                meta.clipped = Some(false);
            }
            if let Some(new_name) = renamed.get(&meta.id) {
                meta.id = new_name.clone();
                meta.clipped = Some(false);
            }
            if meta.parent_id == plan.parent_id {
                meta.parent_id = None;
            } else if let Some(new_name) = meta.parent_id.as_ref().and_then(|p| renamed.get(p)) {
                meta.parent_id = Some(new_name.clone());
            }
            // Heights are merged on their own; lit here, the light would be applied twice
            layer.grid.impasto_tiles.clear();
        }
        Ok(source)
    }

    /// Replaces the merged layers with one raster layer holding `rgba` (straight RGBA8 of the
    /// whole canvas), as one undo step.
    pub fn apply_merge_layers(
        &mut self,
        plan: &MergeLayersPlan,
        new_id: impl Into<LayerId>,
        rgba: &[u8],
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<LayerNodeMeta, String> {
        let new_id = new_id.into();
        let dims = self.dimensions;
        let mut grid = SparseLayerGrid::new(TileFormat::Color32Bit);
        grid.write_rgba8_rect(
            rgba,
            RectI32::new(0, 0, dims.width, dims.height),
            128,
            scratch,
        )?;
        let impasto_light = self.merge_heights(plan, &mut grid, scratch)?;

        let top = self
            .layer(&plan.top_id)
            .ok_or_else(|| format!("Layer not found: {}", plan.top_id))?;
        let mut meta = LayerNodeMeta::new_raster(new_id.clone(), top.meta.name.clone());
        meta.color_label = top.meta.color_label;
        meta.parent_id = plan.parent_id.clone();
        meta.clipped = Some(plan.clipped);
        meta.blend_mode = plan.blend_mode;
        meta.impasto_light = impasto_light;
        let merged = || {
            self.layers
                .iter()
                .filter(|l| plan.removed.contains(&l.meta.id))
        };
        if merged().any(|l| l.meta.is_reference == Some(true)) {
            meta.is_reference = Some(true);
        }
        self.keep_shared_expression(plan, &mut meta);

        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();
        let removed_grids = merged()
            .map(|l| (l.meta.id.clone(), l.grid.clone_cow()))
            .collect();
        let after_grid = (new_id.clone(), grid.clone_cow());

        let mut nodes: Vec<Option<LayerNode>> = std::mem::take(&mut self.layers)
            .into_iter()
            .map(Some)
            .collect();
        let mut floated: Vec<LayerNode> = Vec::new();
        for slot in &mut nodes {
            if slot
                .as_ref()
                .is_some_and(|l| plan.float_above.contains(&l.meta.id))
            {
                floated.extend(slot.take());
            }
        }
        let mut new_node = Some(LayerNode {
            meta: meta.clone(),
            grid,
        });
        for (i, slot) in nodes.into_iter().enumerate() {
            if i == plan.insert_at {
                for mut layer in floated.drain(..) {
                    layer.meta.parent_id = plan.parent_id.clone();
                    self.layers.push(layer);
                }
                self.layers.extend(new_node.take());
            }
            if let Some(layer) = slot.filter(|l| !plan.removed.contains(&l.meta.id)) {
                self.layers.push(layer);
            }
        }
        self.active_layer_id = Some(new_id.clone());
        self.dirty_for_render = true;

        self.record_tree_history(
            "layer",
            "Merge Layers",
            Some(new_id),
            before_layers,
            before_active,
            removed_grids,
            vec![after_grid],
            Vec::new(),
            None,
        );
        Ok(meta)
    }

    /// Adds up the paint heights of the merged layers, bottom to top. Returns the light of the
    /// topmost layer that has any.
    fn merge_heights(
        &self,
        plan: &MergeLayersPlan,
        grid: &mut SparseLayerGrid,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Option<super::ImpastoLayerLight>, String> {
        let tree = Tree::new(&self.layers);
        let mut light = None;
        let mut heights: HashMap<TileCoord, Vec<u8>> = HashMap::new();
        for (i, layer) in self.layers.iter().enumerate().rev() {
            if !plan.removed.contains(&layer.meta.id) || layer.grid.impasto_tiles.is_empty() {
                continue;
            }
            let chain: Vec<usize> = std::iter::once(i)
                .chain(
                    tree.ancestors(i)
                        .into_iter()
                        .filter(|&a| plan.drawn.contains(&self.layers[a].meta.id)),
                )
                .collect();
            if !chain.iter().all(|&j| tree.is_shown(j)) {
                continue;
            }
            let opacity: f32 = chain
                .iter()
                .map(|&j| self.layers[j].meta.opacity.min(1.0))
                .product();
            light = layer.meta.impasto_light.or(light);
            for &coord in layer.grid.impasto_tiles.keys() {
                let Some(height) =
                    compositor_cpu::read_layer_impasto_tile_r16f(layer, coord, scratch)?
                else {
                    continue;
                };
                let mut color = compositor_cpu::read_layer_tile_rgba8(layer, coord, scratch)?;
                if let (Some(color), Some(mask)) = (
                    color.as_mut(),
                    compositor_cpu::read_layer_mask_tile_8bit(layer, coord, scratch)?,
                ) {
                    for (px, &m) in color.as_chunks_mut::<4>().0.iter_mut().zip(&mask) {
                        px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
                    }
                }
                let sum = heights
                    .entry(coord)
                    .or_insert_with(|| vec![0u8; height.len()]);
                compositor_cpu::blend_impasto_height_tile(sum, &height, color.as_deref(), opacity);
            }
        }
        for (coord, raw) in heights {
            if raw.iter().any(|&b| b != 0) {
                grid.set_impasto_tile(
                    coord,
                    Arc::new(TileData::from_raw_auto_compact(
                        TileFormat::Height16Float,
                        TileKind::ImpastoHeight,
                        raw,
                    )),
                );
            }
        }
        Ok(light)
    }

    /// Black-and-white or gray layers stay so when all merged layers are of that one kind and
    /// nothing baked into them would be lost by showing them that way again.
    fn keep_shared_expression(&self, plan: &MergeLayersPlan, meta: &mut LayerNodeMeta) {
        let kind = |m: &LayerNodeMeta| {
            (
                m.expression_color,
                m.mono_threshold,
                m.mono_express_black,
                m.mono_express_white,
            )
        };
        let mut shared = None;
        for layer in self
            .layers
            .iter()
            .filter(|l| plan.drawn.contains(&l.meta.id))
        {
            let m = &layer.meta;
            let plain = m.opacity >= 0.999
                && m.tone_enabled != Some(true)
                && m.layer_color_enabled != Some(true)
                && m.styles.is_none()
                && m.layer_type != LayerType::Adjustment;
            if !plain {
                return;
            }
            if m.layer_type.has_tiles() {
                if shared.is_some_and(|s| s != kind(m)) {
                    return;
                }
                shared = Some(kind(m));
            }
        }
        if let Some((color, threshold, black, white)) = shared {
            if matches!(
                color,
                Some(ExpressionColor::Gray | ExpressionColor::Monochrome)
            ) {
                meta.expression_color = color;
                meta.mono_threshold = threshold;
                meta.mono_express_black = black;
                meta.mono_express_white = white;
            }
        }
    }
}

/// Cuts the shape of `base` (its paint, mask and opacity) into the mask of `layer`.
fn cut_to_shape(
    layer: &mut LayerNode,
    base: &LayerNode,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    let mut mask_tiles = HashMap::new();
    let opacity = (base.meta.opacity.clamp(0.0, 1.0) * 255.0 + 0.5) as u32;
    for &coord in base.grid.tiles.keys() {
        let Some(color) = compositor_cpu::read_layer_tile_rgba8(base, coord, scratch)? else {
            continue;
        };
        let base_mask = compositor_cpu::read_layer_mask_tile_8bit(base, coord, scratch)?;
        let own_mask = compositor_cpu::read_layer_mask_tile_8bit(layer, coord, scratch)?;
        let shape: Vec<u8> = color
            .as_chunks::<4>()
            .0
            .iter()
            .enumerate()
            .map(|(i, px)| {
                let mut a = (u32::from(px[3]) * opacity + 127) / 255;
                for mask in [&base_mask, &own_mask].into_iter().flatten() {
                    a = (a * u32::from(mask[i]) + 127) / 255;
                }
                a as u8
            })
            .collect();
        mask_tiles.insert(
            coord,
            Arc::new(TileData::from_raw_auto_compact(
                TileFormat::Grayscale8Bit,
                TileKind::Mask,
                shape,
            )),
        );
    }
    layer.grid.has_mask = true;
    layer.grid.mask_default_value = 0;
    layer.grid.mask_tiles = mask_tiles;
    layer.meta.has_mask = true;
    layer.meta.mask_enabled = Some(true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{CanvasColorMode, CanvasDimensions};
    use crate::io::compositor_cpu::composite_document_full_rgba;

    const SIZE: u32 = 16;

    fn blank() -> Document {
        let dims = CanvasDimensions {
            width: SIZE,
            height: SIZE,
            dpi: 72,
        };
        let mut doc = Document::new_blank(
            "doc",
            "Doc",
            dims,
            CanvasColorMode::Color,
            "#00000000",
            60.0,
            20,
        );
        doc.layers.clear();
        doc
    }

    /// Adds a layer below the others, filled with `color` in `x0..x1`.
    fn add(
        doc: &mut Document,
        id: &str,
        color: [u8; 4],
        x0: i32,
        x1: i32,
        edit: fn(&mut LayerNodeMeta),
    ) {
        let mut meta = LayerNodeMeta::new_raster(id, id);
        edit(&mut meta);
        doc.add_layer(meta, Some(doc.layers.len()), false, false);
        let width = (x1 - x0) as u32;
        let pixels = color.repeat((width * SIZE) as usize);
        doc.layer_mut(id)
            .unwrap()
            .grid
            .write_rgba8_rect(&pixels, RectI32::new(x0, 0, width, SIZE), 128, None)
            .unwrap();
    }

    fn ids(list: &[&str]) -> Vec<LayerId> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn order(doc: &Document) -> Vec<&str> {
        doc.layers.iter().map(|l| l.meta.id.as_str()).collect()
    }

    fn picture(doc: &Document) -> Vec<u8> {
        composite_document_full_rgba(doc, None).unwrap()
    }

    fn merge(doc: &mut Document, selected: &[&str]) -> Result<LayerNodeMeta, String> {
        let plan = doc.plan_merge_layers(&ids(selected))?;
        let source = doc.merge_layers_source(&plan, "merged", None)?;
        let rgba = picture(&source);
        doc.apply_merge_layers(&plan, "merged", &rgba, None)
    }

    fn assert_same_picture(a: &[u8], b: &[u8]) {
        for (i, (x, y)) in a.iter().zip(b).enumerate() {
            assert!(
                x.abs_diff(*y) <= 2,
                "byte {i} (x {}): {x} != {y}",
                (i / 4) % SIZE as usize
            );
        }
    }

    #[test]
    fn merges_separate_layers_at_the_topmost_and_undoes_in_one_step() {
        let mut doc = blank();
        add(&mut doc, "top", [255, 0, 0, 128], 0, 8, |_| {});
        add(&mut doc, "between", [0, 255, 0, 255], 12, 16, |_| {});
        add(&mut doc, "hidden", [9, 9, 9, 255], 0, 16, |m| {
            m.visible = false
        });
        add(&mut doc, "bottom", [0, 0, 255, 255], 4, 12, |_| {});
        let before = picture(&doc);

        let meta = merge(&mut doc, &["top", "hidden", "bottom"]).unwrap();

        assert_eq!(meta.name, "top");
        assert_eq!(meta.opacity, 1.0);
        assert_eq!(order(&doc), ["merged", "between", "hidden"]);
        assert_same_picture(&before, &picture(&doc));

        doc.undo();
        assert_eq!(order(&doc), ["top", "between", "hidden", "bottom"]);
        assert_same_picture(&before, &picture(&doc));
    }

    #[test]
    fn layers_clipped_to_a_merged_layer_go_with_it() {
        let mut doc = blank();
        add(&mut doc, "line", [0, 0, 0, 255], 0, 2, |_| {});
        add(&mut doc, "shade", [0, 0, 0, 100], 0, 16, |m| {
            m.clipped = Some(true)
        });
        add(&mut doc, "flat", [200, 100, 50, 255], 4, 12, |_| {});
        let before = picture(&doc);

        merge(&mut doc, &["line", "flat"]).unwrap();

        assert_eq!(order(&doc), ["merged"]);
        assert_same_picture(&before, &picture(&doc));
    }

    #[test]
    fn clipped_layers_of_one_base_stay_clipped_and_keep_their_blend_mode() {
        let mut doc = blank();
        let shade = |m: &mut LayerNodeMeta| {
            m.clipped = Some(true);
            m.blend_mode = BlendMode::Multiply;
        };
        add(&mut doc, "a", [128, 128, 255, 255], 0, 10, shade);
        add(&mut doc, "b", [255, 128, 128, 255], 6, 16, shade);
        add(&mut doc, "flat", [200, 200, 200, 255], 4, 12, |_| {});
        let before = picture(&doc);

        let meta = merge(&mut doc, &["a", "b"]).unwrap();

        assert_eq!(meta.clipped, Some(true));
        assert_eq!(meta.blend_mode, BlendMode::Multiply);
        assert_eq!(order(&doc), ["merged", "flat"]);
        assert_same_picture(&before, &picture(&doc));
    }

    #[test]
    fn a_clipped_layer_merged_without_its_base_keeps_the_base_shape() {
        let mut doc = blank();
        add(&mut doc, "shade", [255, 0, 0, 255], 0, 16, |m| {
            m.clipped = Some(true)
        });
        add(&mut doc, "flat", [0, 255, 0, 255], 4, 8, |_| {});
        add(&mut doc, "other", [0, 0, 255, 255], 12, 16, |_| {});
        let before = picture(&doc);

        let meta = merge(&mut doc, &["shade", "other"]).unwrap();

        assert_eq!(meta.clipped, Some(false));
        assert_eq!(order(&doc), ["merged", "flat"]);
        assert_same_picture(&before, &picture(&doc));
    }

    #[test]
    fn merges_a_folder_with_a_layer_outside_it() {
        let mut doc = blank();
        add(&mut doc, "loose", [255, 0, 0, 255], 0, 4, |_| {});
        let mut folder = LayerNodeMeta::new_folder("folder", "Folder");
        folder.opacity = 0.5;
        doc.add_layer(folder, Some(doc.layers.len()), false, false);
        add(&mut doc, "child", [0, 0, 255, 255], 2, 12, |m| {
            m.parent_id = Some("folder".into())
        });
        let before = picture(&doc);

        merge(&mut doc, &["loose", "folder"]).unwrap();

        assert_eq!(order(&doc), ["merged"]);
        assert_same_picture(&before, &picture(&doc));
    }

    #[test]
    fn refuses_locked_layers_and_single_layers() {
        let mut doc = blank();
        add(&mut doc, "a", [1, 1, 1, 255], 0, 4, |_| {});
        add(&mut doc, "b", [2, 2, 2, 255], 0, 4, |m| m.locked = true);
        assert_eq!(merge(&mut doc, &["a", "b"]).unwrap_err(), MERGE_LOCKED);
        assert_eq!(merge(&mut doc, &["a"]).unwrap_err(), MERGE_NEEDS_TWO);
        assert_eq!(order(&doc), ["a", "b"]);
    }
}
