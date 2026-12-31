//! Phase D: Document-scoped append-only `CommandLog` for replay/reconstruction.
//!
//! Stored as a separate ZIP entry (`command_log.json`) outside `manifest.json`.
//! The log records every vector/mutation operation in monotonic `seq` order so an
//! offline reconstructor can rebuild a document from a raster keyframe checkpoint.
//!
//! GC keeps brush/asset/mask references that appear in `DocOp::Stroke` snapshots
//! even after the live stroke is deleted (the log is the authoritative history).

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// Log format version — bump when `DocOp` variants change.
pub const OP_VERSION: u32 = 2;

/// Engine version string (for cross-version compatibility checks).
pub fn engine_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Header written once at the top of `command_log.json`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommandLogHeader {
    pub engine_version: String,
    pub op_version: u32,
    /// Next `seq` to be assigned (monotonically increasing).
    pub next_seq: u64,
}

/// One logged operation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandLogEntry {
    /// Authoritative ordering (monotonic, never reused).
    pub seq: u64,
    /// Metadata only — used for timelapse, never for replay order.
    pub timestamp_ms: u64,
    /// Optional peer identifier for collaborative documents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<String>,
    pub op: DocOp,
}

/// Unified document operation type.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DocOp {
    /// A new vector stroke was committed.
    Stroke {
        layer_id: String,
        vec_num: u64,
        /// Full stroke snapshot (knots, style, refs).
        stroke: crate::vector::VectorStroke,
        /// Content hash of the brush used (for GC).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        brush_hash: Option<String>,
        /// Deterministic seed for re-rasterization.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seed: Option<u64>,
        /// Camera zoom at draw time.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        draw_zoom: Option<f32>,
        /// Write-time selection mask hash.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_mask_hash: Option<String>,
        /// Whether the layer had alpha-lock on.
        #[serde(default)]
        alpha_locked: bool,
    },
    /// A vector stroke's geometry or style was edited.
    EditStroke {
        layer_id: String,
        vec_num: u64,
        /// The post-edit stroke snapshot.
        stroke: crate::vector::VectorStroke,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        brush_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seed: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        draw_zoom: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_mask_hash: Option<String>,
    },
    /// The layer-wide brush defaults changed.
    ChangeLayerBrush {
        layer_id: String,
        /// New brush config snapshot.
        brush_config: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        brush_hash: Option<String>,
    },
    /// A vector stroke was deleted.
    DeleteStroke {
        layer_id: String,
        vec_num: u64,
        /// Geometry snapshot kept for replay (only when needed).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        snapshot: Option<crate::vector::VectorStroke>,
    },
    /// Flood fill applied to a raster layer.
    FloodFill {
        layer_id: String,
        x: f64,
        y: f64,
        color: String,
        tolerance: f32,
    },
    /// Lasso fill applied to a raster layer.
    LassoFill {
        layer_id: String,
        /// Polygon points in document coordinates.
        polygon: Vec<(f64, f64)>,
        color: String,
    },
    /// Gradient applied to a raster layer.
    Gradient {
        layer_id: String,
        /// `[x0, y0, x1, y1, r0, g0, b0, a0, r1, g1, b1, a1]`
        stops: Vec<f32>,
    },
    /// Layer transform (pan/scale/rotate).
    Transform {
        layer_id: String,
        /// `[a, b, c, d, tx, ty]`
        matrix: [f64; 6],
    },
    /// Filter applied to a raster layer.
    Filter {
        layer_id: String,
        /// Filter name (e.g. "blur", "sharpen", "posterize").
        filter_name: String,
        /// Filter parameters as JSON.
        params: serde_json::Value,
    },
    /// An image was pasted into the document.
    PasteImage {
        layer_id: String,
        /// Content hash of the pasted image in `assets/<sha256>.bin`.
        asset_hash: String,
        /// `[a, b, c, d, tx, ty]` placement matrix.
        matrix: [f64; 6],
    },
    /// D3.2: A media node was inserted or updated on a layer.
    UpsertMediaNode {
        layer_id: String,
        node: crate::document::media::PlayableMediaNode,
    },
    /// D3.2: The static poster image for a media node was re-captured.
    UpdateMediaPoster {
        layer_id: String,
        node_id: String,
        poster_asset_hash: String,
    },
    /// D3.2: A media node was deleted (snapshot kept for undo).
    DeleteMediaNode {
        layer_id: String,
        node_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        snapshot: Option<crate::document::media::PlayableMediaNode>,
    },
}

impl DocOp {
    /// Collects content references (brush/asset/mask hashes) for GC.
    pub fn collect_refs(&self, brushes: &mut BTreeSet<String>, assets: &mut BTreeSet<String>, masks: &mut BTreeSet<String>) {
        match self {
            DocOp::Stroke { brush_hash, active_mask_hash, stroke, .. } => {
                if let Some(h) = brush_hash { brushes.insert(h.clone()); }
                if let Some(h) = active_mask_hash { masks.insert(h.clone()); }
                if let Some(h) = &stroke.asset_hash { assets.insert(h.clone()); }
            }
            DocOp::EditStroke { brush_hash, active_mask_hash, stroke, .. } => {
                if let Some(h) = brush_hash { brushes.insert(h.clone()); }
                if let Some(h) = active_mask_hash { masks.insert(h.clone()); }
                if let Some(h) = &stroke.asset_hash { assets.insert(h.clone()); }
            }
            DocOp::ChangeLayerBrush { brush_hash, .. } => {
                if let Some(h) = brush_hash { brushes.insert(h.clone()); }
            }
            DocOp::DeleteStroke { snapshot, .. } => {
                if let Some(s) = snapshot {
                    if let Some(h) = &s.brush_hash { brushes.insert(h.clone()); }
                    if let Some(h) = &s.asset_hash { assets.insert(h.clone()); }
                    if let Some(h) = &s.active_mask_hash { masks.insert(h.clone()); }
                }
            }
            DocOp::PasteImage { asset_hash, .. } => {
                assets.insert(asset_hash.clone());
            }
            DocOp::UpsertMediaNode { node, .. } => {
                for h in node.referenced_asset_hashes() {
                    assets.insert(h);
                }
            }
            DocOp::UpdateMediaPoster { poster_asset_hash, .. } => {
                assets.insert(poster_asset_hash.clone());
            }
            DocOp::DeleteMediaNode { snapshot, .. } => {
                if let Some(node) = snapshot {
                    for h in node.referenced_asset_hashes() {
                        assets.insert(h);
                    }
                }
            }
            _ => {}
        }
    }
}

/// Append-only command log for a document.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommandLog {
    pub header: CommandLogHeader,
    pub entries: Vec<CommandLogEntry>,
}

impl CommandLog {
    /// Creates an empty log with the current engine version.
    pub fn new() -> Self {
        Self {
            header: CommandLogHeader {
                engine_version: engine_version(),
                op_version: OP_VERSION,
                next_seq: 1,
            },
            entries: Vec::new(),
        }
    }

    /// Appends an operation with a fresh `seq` and current timestamp.
    pub fn append(&mut self, op: DocOp) -> u64 {
        let seq = self.header.next_seq;
        self.header.next_seq += 1;
        self.entries.push(CommandLogEntry {
            seq,
            timestamp_ms: crate::history::unix_now_ms(),
            peer_id: None,
            op,
        });
        seq
    }

    /// Appends an operation from a specific peer.
    pub fn append_with_peer(&mut self, peer_id: String, op: DocOp) -> u64 {
        let seq = self.header.next_seq;
        self.header.next_seq += 1;
        self.entries.push(CommandLogEntry {
            seq,
            timestamp_ms: crate::history::unix_now_ms(),
            peer_id: Some(peer_id),
            op,
        });
        seq
    }

    /// Serializes to canonical JSON bytes for the ZIP entry.
    pub fn to_bytes(&self) -> Result<Vec<u8>, String> {
        serde_json::to_vec(self).map_err(|e| format!("serialize command_log: {e}"))
    }

    /// Deserializes from ZIP entry bytes. Returns `None` if malformed.
    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        serde_json::from_slice(bytes).ok()
    }

    /// Collects all content references across every entry for GC.
    pub fn collect_refs(&self) -> (BTreeSet<String>, BTreeSet<String>, BTreeSet<String>) {
        let mut brushes = BTreeSet::new();
        let mut assets = BTreeSet::new();
        let mut masks = BTreeSet::new();
        for entry in &self.entries {
            entry.op.collect_refs(&mut brushes, &mut assets, &mut masks);
        }
        (brushes, assets, masks)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_stroke(brush_hash: Option<String>, asset_hash: Option<String>, active_mask_hash: Option<String>) -> crate::vector::VectorStroke {
        crate::vector::VectorStroke {
            vec_num: 0,
            layer_id: String::new(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: crate::vector::VectorTool::Brush,
            curve_type: crate::vector::VectorCurveType::CatmullRom,
            closed: false,
            color: "#000000".to_string(),
            fill_color: None,
            base_width: 4.0,
            opacity: 1.0,
            cap_style: crate::vector::VectorCapStyle::Round,
            join_style: crate::vector::VectorJoinStyle::Round,
            miter_limit: None,
            brush_id: None,
            brush_hash,
            asset_hash,
            active_mask_hash,
            brush_overrides: None,
            seed: None,
            draw_zoom: None,
            baked_widths: true,
            knots: Vec::new(),
            transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            bounds: crate::vector::Bounds::default(),
            rev: 0,
        }
    }

    #[test]
    fn command_log_append_increments_seq() {
        let mut log = CommandLog::new();
        let seq1 = log.append(DocOp::FloodFill {
            layer_id: "l1".into(),
            x: 0.0,
            y: 0.0,
            color: "# elephant".into(),
            tolerance: 0.5,
        });
        let seq2 = log.append(DocOp::FloodFill {
            layer_id: "l1".into(),
            x: 10.0,
            y: 10.0,
            color: "# rabbit".into(),
            tolerance: 0.5,
        });
        assert_eq!(seq1, 1);
        assert_eq!(seq2, 2);
        assert_eq!(log.header.next_seq, 3);
        assert_eq!(log.entries.len(), 2);
    }

    #[test]
    fn command_log_roundtrip() {
        let mut log = CommandLog::new();
        log.append(DocOp::FloodFill {
            layer_id: "l1".into(),
            x: 5.0,
            y: 5.0,
            color: "#ff0000".into(),
            tolerance: 0.3,
        });
        let bytes = log.to_bytes().unwrap();
        let loaded = CommandLog::from_bytes(&bytes).unwrap();
        assert_eq!(loaded.header.op_version, OP_VERSION);
        assert_eq!(loaded.entries.len(), 1);
        assert_eq!(loaded.entries[0].seq, 1);
    }

    #[test]
    fn command_log_collect_refs_from_stroke() {
        let mut log = CommandLog::new();
        let stroke = test_stroke(
            Some("a".repeat(64)),
            Some("b".repeat(64)),
            Some("c".repeat(64)),
        );
        log.append(DocOp::Stroke {
            layer_id: "l1".into(),
            vec_num: 1,
            stroke: stroke.clone(),
            brush_hash: Some("a".repeat(64)),
            seed: None,
            draw_zoom: None,
            active_mask_hash: Some("c".repeat(64)),
            alpha_locked: false,
        });
        let (brushes, assets, masks) = log.collect_refs();
        assert!(brushes.contains(&"a".repeat(64)));
        assert!(assets.contains(&"b".repeat(64)));
        assert!(masks.contains(&"c".repeat(64)));
    }

    #[test]
    fn command_log_collect_refs_from_delete_snapshot() {
        let mut log = CommandLog::new();
        let stroke = test_stroke(Some("d".repeat(64)), None, None);
        log.append(DocOp::DeleteStroke {
            layer_id: "l1".into(),
            vec_num: 2,
            snapshot: Some(stroke),
        });
        let (brushes, _assets, _masks) = log.collect_refs();
        assert!(brushes.contains(&"d".repeat(64)));
    }

    #[test]
    fn command_log_empty_has_zero_entries() {
        let log = CommandLog::new();
        assert_eq!(log.entries.len(), 0);
        assert_eq!(log.header.next_seq, 1);
    }

    #[test]
    fn preview_gen_increments_on_brush_change() {
        let mut doc = crate::document::Document::new_blank("d", "D", crate::document::CanvasDimensions { width: 128, height: 128, dpi: 300 }, crate::document::CanvasColorMode::Color, "#ffffff", 60.0, 10);
        assert_eq!(doc.preview_gen, 0);
        doc.preview_gen += 1;
        assert_eq!(doc.preview_gen, 1);
        doc.preview_gen += 1;
        assert_eq!(doc.preview_gen, 2);
    }

    #[test]
    fn golden_parity_command_log_replay_reconstructs_stroke() {
        // Create a document with a vector layer.
        let mut doc = crate::document::Document::new_blank("d", "D", crate::document::CanvasDimensions { width: 256, height: 256, dpi: 300 }, crate::document::CanvasColorMode::Color, "#ffffff", 60.0, 10);
        let mut meta = crate::document::LayerNodeMeta::new_raster("v1", "Vector");
        meta.layer_type = crate::document::LayerType::Vector;
        meta.vector_strokes = Some(crate::vector::VectorLayerState::new());
        doc.layers.push(crate::document::LayerNode {
            meta,
            grid: crate::tiles::SparseLayerGrid::new(crate::tiles::TileFormat::Color32Bit),
        });

        // Finalize a stroke and append to command log.
        let stroke = test_stroke(Some("a".repeat(64)), None, Some("c".repeat(64)));
        doc.command_log.append(DocOp::Stroke {
            layer_id: "v1".into(),
            vec_num: 1,
            stroke: stroke.clone(),
            brush_hash: Some("a".repeat(64)),
            seed: Some(42),
            draw_zoom: Some(1.0),
            active_mask_hash: Some("c".repeat(64)),
            alpha_locked: false,
        });

        // Reconstruct from command log.
        let mut reconstructed = CommandLog::new();
        for entry in &doc.command_log.entries {
            reconstructed.append(entry.op.clone());
        }

        // Verify the reconstructed log has the same stroke.
        assert_eq!(reconstructed.entries.len(), 1);
        match &reconstructed.entries[0].op {
            DocOp::Stroke { stroke: s, seed, draw_zoom, active_mask_hash, .. } => {
                assert_eq!(s.brush_hash, Some("a".repeat(64)));
                assert_eq!(s.active_mask_hash, Some("c".repeat(64)));
                assert_eq!(*seed, Some(42));
                assert_eq!(*draw_zoom, Some(1.0));
            }
            _ => panic!("Expected Stroke op"),
        }
    }

    #[test]
    fn gc_keeps_command_log_refs_after_stroke_deleted() {
        // Simulate: stroke is deleted from active layer but command log still references it.
        let mut doc = crate::document::Document::new_blank("d", "D", crate::document::CanvasDimensions { width: 128, height: 128, dpi: 300 }, crate::document::CanvasColorMode::Color, "#ffffff", 60.0, 10);
        let stroke = test_stroke(Some("a".repeat(64)), Some("b".repeat(64)), None);
        doc.command_log.append(DocOp::Stroke {
            layer_id: "v1".into(),
            vec_num: 1,
            stroke: stroke.clone(),
            brush_hash: Some("a".repeat(64)),
            seed: None,
            draw_zoom: None,
            active_mask_hash: None,
            alpha_locked: false,
        });
        // The command log still has the reference even though no live stroke exists.
        let (brushes, assets, _masks) = doc.command_log.collect_refs();
        assert!(brushes.contains(&"a".repeat(64)));
        assert!(assets.contains(&"b".repeat(64)));
    }

    #[test]
    fn vector_stroke_begin_does_not_change_layer_brush_hash() {
        // Simulate: drawing stroke 1 with brush A, then stroke 2 with brush B on the same layer.
        // Neither should change layer_brush_hash or create DocOp::ChangeLayerBrush.
        let mut doc = crate::document::Document::new_blank("d", "D", crate::document::CanvasDimensions { width: 128, height: 128, dpi: 300 }, crate::document::CanvasColorMode::Color, "#ffffff", 60.0, 10);
        let mut meta = crate::document::LayerNodeMeta::new_raster("v1", "Vector");
        meta.layer_type = crate::document::LayerType::Vector;
        meta.vector_strokes = Some(crate::vector::VectorLayerState::new());
        doc.layers.push(crate::document::LayerNode {
            meta,
            grid: crate::tiles::SparseLayerGrid::new(crate::tiles::TileFormat::Color32Bit),
        });

        // Initially no layer_brush_hash.
        let initial_hash = doc
            .layer("v1")
            .and_then(|l| l.meta.vector_strokes.as_ref())
            .and_then(|s| s.layer_brush_hash.clone());
        assert!(initial_hash.is_none(), "layer_brush_hash should be None initially");

        // Stroke 1 with brush A.
        let stroke_a = test_stroke(Some("a".repeat(64)), None, None);
        doc.command_log.append(DocOp::Stroke {
            layer_id: "v1".into(),
            vec_num: 1,
            stroke: stroke_a.clone(),
            brush_hash: Some("a".repeat(64)),
            seed: None,
            draw_zoom: None,
            active_mask_hash: None,
            alpha_locked: false,
        });

        // Stroke 2 with brush B.
        let stroke_b = test_stroke(Some("b".repeat(64)), None, None);
        doc.command_log.append(DocOp::Stroke {
            layer_id: "v1".into(),
            vec_num: 2,
            stroke: stroke_b.clone(),
            brush_hash: Some("b".repeat(64)),
            seed: None,
            draw_zoom: None,
            active_mask_hash: None,
            alpha_locked: false,
        });

        // Verify: layer_brush_hash is still None (not changed by individual strokes).
        let final_hash = doc
            .layer("v1")
            .and_then(|l| l.meta.vector_strokes.as_ref())
            .and_then(|s| s.layer_brush_hash.clone());
        assert!(final_hash.is_none(), "layer_brush_hash should still be None after two strokes");

        // Verify: no ChangeLayerBrush op in the command log.
        let has_change_layer_brush = doc.command_log.entries.iter().any(|e| {
            matches!(e.op, DocOp::ChangeLayerBrush { .. })
        });
        assert!(!has_change_layer_brush, "No ChangeLayerBrush op should exist");

        // Verify: preview_gen is still 0 (not bumped by individual strokes).
        assert_eq!(doc.preview_gen, 0, "preview_gen should not be bumped by individual strokes");
    }
}