//! Drawing order of the layer stack for the CPU compositors (document preview, full image and
//! viewport tiles). Folders and clipping groups are drawn as pictures of their own first and put
//! onto the layers below as one, like in the GPU compositor.

use super::compositor_cpu::{blend_normal_atop, blend_normal_straight, blend_rgba8_atop, blend_rgba8_over, CompiledAdjustment};
use crate::compositor::layer_tree::{
    build_layer_tree, folder_is_true_pass_through, group_tree_nodes_for_compositing,
    layer_has_active_mask, LayerTreeNode,
};
use crate::document::{BlendMode, Document, LayerNode, LayerType};

/// How a layer or finished picture goes onto the current picture.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Paint {
    pub opacity: f32,
    pub blend: BlendMode,
    /// Only where the current picture already has pixels.
    pub atop: bool,
}

/// One step from bottom to top. Indices refer to `Document::layers`.
pub(crate) enum LayerStep {
    Layer { index: usize, paint: Paint },
    Adjust { index: usize, adjustment: CompiledAdjustment, paint: Paint },
    /// Background of the comic frame folder `index`. The layers up to its `FrameEnd` are clipped to it.
    FrameStart { index: usize },
    /// Clips the layers since `FrameStart` and draws the border.
    FrameEnd { index: usize },
    /// Starts an empty picture on top of the current one.
    Open,
    /// Puts the finished picture onto the one before, through the mask of the folder `mask`.
    Close { mask: Option<usize>, paint: Paint },
}

/// What to do with a picture for a comic frame folder.
pub(crate) enum FramePart<'a> {
    Background,
    /// Keep the picture only inside the frames, `before` elsewhere.
    Clip { before: &'a [u8] },
    Border,
}

/// The pixels a compositor works on, all pictures having the same size.
pub(crate) trait LayerPixels {
    /// Calls `draw` with the straight RGBA8 pixels of a layer, tinted and masked. Skips the call
    /// where the layer is empty.
    fn color(&mut self, index: usize, draw: &mut dyn FnMut(&[u8])) -> Result<(), String>;
    /// Calls `draw` with the mask of a layer or folder, `None` where it hides nothing.
    fn mask(&mut self, index: usize, draw: &mut dyn FnMut(Option<&[u8]>)) -> Result<(), String>;
    /// Draws a part of a comic frame folder. Not called without `with_frames`.
    fn frame(&mut self, _index: usize, _picture: &mut [u8], _part: FramePart<'_>) {}
}

/// Lists the steps for all visible layers that `has_content` finds worth drawing. Comic frames are
/// drawn `with_frames` only, otherwise their folders are plain folders.
pub(crate) fn layer_steps(
    doc: &Document,
    has_content: &dyn Fn(&LayerNode) -> bool,
    with_frames: bool,
) -> Vec<LayerStep> {
    let mut steps = Vec::new();
    let builder = Builder { layers: &doc.layers, has_content, with_frames };
    builder.siblings(&build_layer_tree(&doc.layers), &mut steps);
    steps
}

struct Builder<'a> {
    layers: &'a [LayerNode],
    has_content: &'a dyn Fn(&LayerNode) -> bool,
    with_frames: bool,
}

impl Builder<'_> {
    fn siblings(&self, top_to_bottom: &[LayerTreeNode], steps: &mut Vec<LayerStep>) {
        let bottom_to_top = top_to_bottom.iter().rev().cloned().collect();
        for group in group_tree_nodes_for_compositing(bottom_to_top, self.layers) {
            if !self.is_drawn(&group.base_node) {
                continue;
            }
            let base = &self.layers[group.base_node.layer_index].meta;
            if !group.clipped_nodes.iter().any(|node| self.is_drawn(node)) {
                self.node(&group.base_node, false, false, steps);
                continue;
            }
            // The base is the bottom of the group, its blend mode counts for the whole group
            let mut picture = Vec::new();
            self.node(&group.base_node, false, true, &mut picture);
            match picture.last_mut() {
                Some(LayerStep::Layer { paint, .. } | LayerStep::Close { paint, .. }) => {
                    paint.blend = BlendMode::Normal;
                }
                // Nothing to clip to
                _ => continue,
            }
            steps.push(LayerStep::Open);
            steps.append(&mut picture);
            for node in &group.clipped_nodes {
                self.node(node, true, true, steps);
            }
            let paint = Paint { opacity: 1.0, blend: base.blend_mode, atop: false };
            steps.push(LayerStep::Close { mask: None, paint });
        }
    }

    fn is_drawn(&self, node: &LayerTreeNode) -> bool {
        let meta = &self.layers[node.layer_index].meta;
        meta.visible && meta.opacity > 0.001
    }

    fn node(&self, node: &LayerTreeNode, atop: bool, isolated: bool, steps: &mut Vec<LayerStep>) {
        if !self.is_drawn(node) {
            return;
        }
        let index = node.layer_index;
        let layer = &self.layers[index];
        let paint = Paint { opacity: layer.meta.opacity.min(1.0), blend: layer.meta.blend_mode, atop };
        if layer.meta.layer_type == LayerType::Adjustment {
            if let Some(adjustment) = CompiledAdjustment::from_meta(&layer.meta) {
                steps.push(LayerStep::Adjust { index, adjustment, paint });
            }
        } else if layer.meta.layer_type.is_folder_like() {
            let is_frame = self.with_frames
                && layer.meta.layer_type == LayerType::FrameFolder
                && layer.meta.comic_frames.as_ref().is_some_and(|f| !f.is_empty());
            let mut children = Vec::new();
            if is_frame {
                children.push(LayerStep::FrameStart { index });
            }
            self.siblings(&node.children, &mut children);
            if is_frame {
                children.push(LayerStep::FrameEnd { index });
            }
            if !isolated && folder_is_true_pass_through(layer) {
                steps.append(&mut children);
                return;
            }
            if children.is_empty() {
                return;
            }
            steps.push(LayerStep::Open);
            steps.append(&mut children);
            let mask = layer_has_active_mask(layer).then_some(index);
            steps.push(LayerStep::Close { mask, paint });
        } else if (self.has_content)(layer) {
            steps.push(LayerStep::Layer { index, paint });
        }
    }
}

/// Draws `steps` into a picture of `len` bytes straight RGBA8. An empty result is transparent.
pub(crate) fn draw_layers(
    steps: &[LayerStep],
    pixels: &mut dyn LayerPixels,
    len: usize,
) -> Result<Vec<u8>, String> {
    let mut below: Vec<Vec<u8>> = Vec::new();
    let mut current = Vec::new();
    let mut before_frame: Vec<Vec<u8>> = Vec::new();
    for step in steps {
        match step {
            LayerStep::Layer { index, paint } => {
                pixels.color(*index, &mut |src| put(&mut current, src, *paint, len))?;
            }
            LayerStep::Adjust { index, adjustment, paint } => {
                if !current.is_empty() {
                    pixels.mask(*index, &mut |mask| {
                        adjustment.apply_to_tile(&mut current, paint.opacity, paint.blend, mask, None);
                    })?;
                }
            }
            LayerStep::FrameStart { index } => {
                current.resize(len, 0);
                pixels.frame(*index, &mut current, FramePart::Background);
                before_frame.push(current.clone());
            }
            LayerStep::FrameEnd { index } => {
                let before = before_frame.pop().unwrap_or_default();
                pixels.frame(*index, &mut current, FramePart::Clip { before: &before });
                pixels.frame(*index, &mut current, FramePart::Border);
            }
            LayerStep::Open => below.push(std::mem::take(&mut current)),
            LayerStep::Close { mask, paint } => {
                let mut top = std::mem::replace(&mut current, below.pop().unwrap_or_default());
                if top.is_empty() {
                    continue;
                }
                if let Some(index) = mask {
                    pixels.mask(*index, &mut |mask| {
                        if let Some(mask) = mask {
                            apply_mask(&mut top, mask);
                        }
                    })?;
                }
                if current.is_empty() && !paint.atop && paint.opacity >= 0.999 {
                    current = top;
                } else {
                    put(&mut current, &top, *paint, len);
                }
            }
        }
    }
    Ok(current)
}

fn put(picture: &mut Vec<u8>, src: &[u8], paint: Paint, len: usize) {
    let is_normal = matches!(paint.blend, BlendMode::Normal | BlendMode::PassThrough);
    if paint.atop {
        if is_normal {
            blend_normal_atop(picture, src, paint.opacity);
        } else {
            blend_rgba8_atop(picture, src, paint.opacity, paint.blend);
        }
        return;
    }
    if picture.is_empty() {
        picture.resize(len, 0);
    }
    if is_normal {
        blend_normal_straight(picture, src, paint.opacity);
    } else {
        blend_rgba8_over(picture, src, paint.opacity, paint.blend);
    }
}

/// Multiplies the alpha of straight RGBA8 pixels with an 8-bit mask.
pub(crate) fn apply_mask(rgba: &mut [u8], mask: &[u8]) {
    for (px, &m) in rgba.as_chunks_mut::<4>().0.iter_mut().zip(mask) {
        px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
    }
}
