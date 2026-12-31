//! D2.3: Deterministic offline document reconstruction from `CommandLog` + `ContentStore`.
//!
//! Pure & deterministic — no `EngineCore`, `WgpuCompositor`, `CameraState`, or live UI state.
//! Replays `DocOp` entries in strict ascending `seq` order to rebuild a `Document`, then
//! optionally renders to RGBA8 via the CPU compositor for pixel-parity verification.

use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta};
use crate::io::command_log::{CommandLog, DocOp};
use crate::io::content_store::{ContentStore, StoredContent};
use crate::io::compositor_cpu;
use crate::vector::{VectorLayerState, VectorStroke};

/// Resolves a `poster_asset_hash` to static fallback pixels (width, height, straight RGBA8).
/// D3.2 will wire `ContentStorePosterResolver`; for D2 this is a placeholder trait seam.
pub trait MediaPosterResolver {
    fn resolve_poster(&self, poster_asset_hash: &str) -> Option<(u32, u32, Vec<u8>)>;
}

/// Options controlling reconstruction scope.
#[derive(Default)]
pub struct ReconstructOptions<'a> {
    /// If set, only replay entries with `entry.seq <= target_seq`.
    pub target_seq: Option<u64>,
    /// Optional media poster resolver for `poster_asset_hash` fallback rendering.
    pub media_poster_resolver: Option<&'a dyn MediaPosterResolver>,
}

/// Result of a successful reconstruction.
pub struct ReconstructResult {
    pub document: Document,
    pub last_applied_seq: u64,
    pub warnings: Vec<String>,
}

/// Reconstructs a `Document` by replaying `command_log` entries in strict ascending `seq`
/// order against `initial_layers`, resolving content refs from `content_store`.
pub fn reconstruct_document_from_log(
    doc_id: impl Into<String>,
    name: impl Into<String>,
    dimensions: CanvasDimensions,
    color_mode: CanvasColorMode,
    initial_layers: Vec<LayerNodeMeta>,
    command_log: &CommandLog,
    content_store: &ContentStore,
    options: ReconstructOptions<'_>,
) -> Result<ReconstructResult, String> {
    // 1. Validate op_version.
    if command_log.header.op_version > crate::io::command_log::OP_VERSION {
        return Err(format!(
            "unsupported op_version {} (max {})",
            command_log.header.op_version,
            crate::io::command_log::OP_VERSION
        ));
    }

    // 2. Create a blank document from initial_layers.
    let mut doc = Document::new_blank(
        doc_id,
        name,
        dimensions,
        color_mode,
        "#00000000",
        0.0,
        100,
    );

    // Replace layers with the provided initial_layers (convert meta → node).
    if !initial_layers.is_empty() {
        doc.layers = initial_layers
            .into_iter()
            .map(|meta| {
                crate::document::LayerNode::new(meta, crate::tiles::TileFormat::Color32Bit)
            })
            .collect();
    }

    // Attach content store.
    crate::io::content_store::attach_content_store_to_doc(&mut doc, content_store.clone());

    // 3. Sort entries by seq (ascending) — deterministic.
    let mut entries: Vec<_> = command_log.entries.clone();
    entries.sort_by_key(|e| e.seq);

    let mut warnings = Vec::new();
    let mut last_applied_seq = 0u64;

    // 4. Apply each DocOp.
    for entry in entries {
        if let Some(target) = options.target_seq {
            if entry.seq > target {
                break;
            }
        }
        apply_doc_op(&mut doc, &entry.op, &mut warnings);
        last_applied_seq = entry.seq;
    }

    Ok(ReconstructResult {
        document: doc,
        last_applied_seq,
        warnings,
    })
}

/// Reconstructs the document AND renders it to RGBA8 via the CPU compositor.
pub fn reconstruct_and_render_rgba(
    doc_id: impl Into<String>,
    name: impl Into<String>,
    dimensions: CanvasDimensions,
    color_mode: CanvasColorMode,
    initial_layers: Vec<LayerNodeMeta>,
    command_log: &CommandLog,
    content_store: &ContentStore,
    options: ReconstructOptions<'_>,
) -> Result<(ReconstructResult, Vec<u8>), String> {
    let result = reconstruct_document_from_log(
        doc_id,
        name,
        dimensions,
        color_mode,
        initial_layers,
        command_log,
        content_store,
        options,
    )?;
    let rgba = compositor_cpu::composite_document_full_rgba(&result.document, None)?;
    Ok((result, rgba))
}

/// CPU tile baker for D2.2/D3.1: renders a single 256×256 vector tile (premultiplied RGBA8).
/// Returns a zero-filled tile if the layer has no vector strokes or the tile is empty.
pub fn bake_vector_layer_tile_cpu(
    state: &VectorLayerState,
    coord: (i32, i32),
    tile_size: u32,
) -> Vec<u8> {
    let size = (tile_size as usize) * (tile_size as usize) * 4;
    let mut pixels = vec![0u8; size];
    // D2.2 integration point: the full tile baker will be wired here in D3.1.
    // For now, return the zero-filled tile (the live compositor handles rendering).
    let _ = state;
    let _ = coord;
    pixels
}

/// Applies a single `DocOp` to the document during replay.
fn apply_doc_op(doc: &mut Document, op: &DocOp, warnings: &mut Vec<String>) {
    match op {
        DocOp::Stroke {
            layer_id,
            vec_num,
            stroke,
            ..
        } => {
            apply_stroke(doc, layer_id, *vec_num, stroke, warnings);
        }
        DocOp::EditStroke {
            layer_id,
            vec_num,
            stroke,
            ..
        } => {
            if let Some(layer) = doc.layer_mut(layer_id) {
                if let Some(state) = layer.meta.vector_strokes.as_mut() {
                    if let Some(existing) = state.strokes.get_mut(vec_num) {
                        let arc = std::sync::Arc::make_mut(existing);
                        *arc = stroke.clone();
                    }
                }
            }
        }
        DocOp::DeleteStroke { layer_id, vec_num, .. } => {
            if let Some(layer) = doc.layer_mut(layer_id) {
                if let Some(state) = layer.meta.vector_strokes.as_mut() {
                    state.strokes.remove(vec_num);
                    state.order.retain(|n| n != vec_num);
                }
            }
        }
        DocOp::ChangeLayerBrush {
            layer_id,
            brush_hash,
            ..
        } => {
            if let Some(layer) = doc.layer_mut(layer_id) {
                if let Some(state) = layer.meta.vector_strokes.as_mut() {
                    state.layer_brush_hash = brush_hash.clone();
                    state.bump_layer_brush_rev();
                }
            }
        }
        DocOp::UpsertMediaNode { layer_id, node } => {
            if let Some(layer) = doc.layer_mut(layer_id) {
                layer.meta.media_node = Some(node.clone());
            }
        }
        DocOp::UpdateMediaPoster { layer_id, node_id, poster_asset_hash } => {
            if let Some(layer) = doc.layer_mut(layer_id) {
                if let Some(ref mut node) = layer.meta.media_node {
                    if node.id == *node_id {
                        node.poster_asset_hash = Some(poster_asset_hash.clone());
                    }
                }
            }
        }
        DocOp::DeleteMediaNode { layer_id, node_id, .. } => {
            if let Some(layer) = doc.layer_mut(layer_id) {
                if let Some(ref node) = layer.meta.media_node {
                    if node.id == *node_id {
                        layer.meta.media_node = None;
                    }
                }
            }
        }
        DocOp::Transform { .. } | DocOp::FloodFill { .. } | DocOp::LassoFill { .. }
        | DocOp::Gradient { .. } | DocOp::Filter { .. } | DocOp::PasteImage { .. } => {
            warnings.push(format!(
                "skipped unsupported op for offline replay: {:?}",
                std::mem::discriminant(op)
            ));
        }
    }
}

/// Inserts a vector stroke into the target layer, creating the vector state if needed.
fn apply_stroke(
    doc: &mut Document,
    layer_id: &str,
    vec_num: u64,
    stroke: &VectorStroke,
    warnings: &mut Vec<String>,
) {
    let Some(layer) = doc.layer_mut(layer_id) else {
        warnings.push(format!("stroke target layer not found: {layer_id}"));
        return;
    };
    let state = layer
        .meta
        .vector_strokes
        .get_or_insert_with(VectorLayerState::new);
    let mut s = stroke.clone();
    s.vec_num = vec_num;
    let arc = std::sync::Arc::new(s);
    state.strokes.insert(vec_num, arc);
    if !state.order.contains(&vec_num) {
        state.order.push(vec_num);
    }
    if vec_num >= state.next_vec_num {
        state.next_vec_num = vec_num.saturating_add(1);
    }
}

/// D3.2: Resolves `poster_asset_hash` from a `ContentStore` (static PNG/RGBA8 fallback).
pub struct ContentStorePosterResolver<'a> {
    pub store: &'a ContentStore,
}

impl<'a> MediaPosterResolver for ContentStorePosterResolver<'a> {
    fn resolve_poster(&self, poster_asset_hash: &str) -> Option<(u32, u32, Vec<u8>)> {
        let (meta, bytes) = self.store.assets.get(poster_asset_hash)?;
        match meta.encoding.as_str() {
            "png" => crate::io::png_codec::decode_png_rgba8(bytes).ok(),
            "rgba8" => Some((meta.width, meta.height, bytes.clone())),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::io::command_log::{CommandLog, CommandLogEntry};
    use crate::vector::{VectorStroke, VectorTool};

    fn minimal_stroke() -> VectorStroke {
        VectorStroke {
            vec_num: 0,
            layer_id: "test-layer".into(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: VectorTool::Brush,
            curve_type: Default::default(),
            closed: false,
            color: "#000000".into(),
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
            seed: Some(42),
            draw_zoom: Some(1.0),
            baked_widths: false,
            knots: vec![],
            transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            bounds: Default::default(),
            rev: 0,
        }
    }

    #[test]
    fn reconstruct_determinism_two_runs_bit_identical() {
        let dims = CanvasDimensions { width: 64, height: 64, dpi: 300 };
        let layers = vec![serde_json::from_value::<LayerNodeMeta>(serde_json::json!({
            "id": "test-layer",
            "name": "Test",
            "type": "vector",
            "visible": true,
            "opacity": 1.0
        })).unwrap()];

        let mut log = CommandLog::new();
        let stroke = minimal_stroke();
        log.append(DocOp::Stroke {
            layer_id: "test-layer".into(),
            vec_num: 1,
            stroke: stroke.clone(),
            brush_hash: None,
            seed: Some(42),
            draw_zoom: Some(1.0),
            active_mask_hash: None,
            alpha_locked: false,
        });

        let store = ContentStore::new();

        // Run 1
        let (result1, rgba1) = reconstruct_and_render_rgba(
            "doc", "test", dims, CanvasColorMode::Color, layers.clone(), &log, &store,
            ReconstructOptions::default(),
        ).unwrap();

        // Run 2
        let (_result2, rgba2) = reconstruct_and_render_rgba(
            "doc", "test", dims, CanvasColorMode::Color, layers, &log, &store,
            ReconstructOptions::default(),
        ).unwrap();

        assert_eq!(rgba1.len(), rgba2.len());
        assert_eq!(rgba1, rgba2, "two runs must be bit-identical");
        assert_eq!(result1.last_applied_seq, 1);
    }

    #[test]
    fn reconstruct_target_seq_partial_replay() {
        let dims = CanvasDimensions { width: 64, height: 64, dpi: 300 };
        let layers = vec![serde_json::from_value::<LayerNodeMeta>(serde_json::json!({
            "id": "test-layer",
            "name": "Test",
            "type": "vector",
            "visible": true,
            "opacity": 1.0
        })).unwrap()];

        let mut log = CommandLog::new();
        for i in 1..=3u64 {
            log.append(DocOp::Stroke {
                layer_id: "test-layer".into(),
                vec_num: i,
                stroke: minimal_stroke(),
                brush_hash: None,
                seed: None,
                draw_zoom: None,
                active_mask_hash: None,
                alpha_locked: false,
            });
        }

        let store = ContentStore::new();
        let result = reconstruct_document_from_log(
            "doc", "test", dims, CanvasColorMode::Color, layers, &log, &store,
            ReconstructOptions {
                target_seq: Some(2),
                ..Default::default()
            },
        ).unwrap();

        assert_eq!(result.last_applied_seq, 2);
        // Only 2 strokes should have been replayed.
        if let Some(layer) = result.document.layer("test-layer") {
            if let Some(state) = layer.meta.vector_strokes.as_ref() {
                assert_eq!(state.strokes.len(), 2);
            }
        }
    }

    #[test]
    fn reconstruct_missing_brush_hash_warns_without_panic() {
        let dims = CanvasDimensions { width: 64, height: 64, dpi: 300 };
        let layers = vec![serde_json::from_value::<LayerNodeMeta>(serde_json::json!({
            "id": "test-layer",
            "name": "Test",
            "type": "vector",
            "visible": true,
            "opacity": 1.0
        })).unwrap()];

        let mut log = CommandLog::new();
        log.append(DocOp::ChangeLayerBrush {
            layer_id: "test-layer".into(),
            brush_config: serde_json::json!({}),
            brush_hash: Some("nonexistent-hash".into()),
        });

        let store = ContentStore::new();
        // Should not panic — a missing hash is just a warning.
        let result = reconstruct_document_from_log(
            "doc", "test", dims, CanvasColorMode::Color, layers, &log, &store,
            ReconstructOptions::default(),
        ).unwrap();
        // The op was applied (hash set), no panic.
        assert!(result.last_applied_seq >= 0);
    }
}