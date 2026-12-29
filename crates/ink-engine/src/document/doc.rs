//! Single InkStudio Document owning its layer tree, sparse raster/mask tile grids,
//! and Copy-on-Write Undo/Redo stack.

use super::types::{
    BlendMode, CanvasColorMode, CanvasDimensions, CanvasTextureConfig, ComicFrame, DocumentId,
    DocumentMetaSnapshot, ExpressionColor, LayerId, LayerNodeMeta, LayerPropsPatch, LayerType,
};
use crate::history::{
    format_time_hms, next_history_id, unix_now_ms, AppliedHistoryChange, CanvasResizeDelta,
    ContentDelta, HistoryEntry, HistoryItemMeta, HistoryStack, LayerContent, LayerTreeMutation,
    ResizedContent, ResizedContentDelta, SelectiveUndoOutcome, StrokeListDelta,
};
use crate::io::compositor_cpu;
use crate::io::png_codec;
use crate::memory::ScratchBackend;
use crate::tiles::{
    convert_tile_bytes, is_raw_empty, parse_hex_rgba8, CowTileDelta, RectI32, SparseLayerGrid,
    TileCoord, TileData, TileFormat, TileKind, BYTES_32BIT, BYTES_R16F,
};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

static NEXT_QUAD_VERSION: AtomicU64 = AtomicU64::new(1);

/// Identifies one of the two transient RGBA8 texture slots for a decoupled `PdfLinked` quad.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LayerQuadSlot {
    /// Full-page low-resolution base render (~108 DPI), uploaded immediately on page open/switch.
    Base,
    /// High-resolution viewport sub-rect render uploaded after zoom/pan settles.
    Lod,
}

impl LayerQuadSlot {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "base" => Ok(Self::Base),
            "lod" => Ok(Self::Lod),
            other => Err(format!(
                "Invalid layer quad slot '{other}' (expected 'base' or 'lod')"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Base => "base",
            Self::Lod => "lod",
        }
    }
}

/// Transient RGBA8 quad buffer attached to a `LayerType::PdfLinked` layer.
/// Never serialized into `.ink`/`.noteink`, WAL, or collab packets.
#[derive(Debug, Clone)]
pub struct LayerQuadBuffer {
    /// Document-space destination rect `[x, y, width, height]`.
    pub doc_rect: [f32; 4],
    /// Pixel width of `rgba`.
    pub width: u32,
    /// Pixel height of `rgba`.
    pub height: u32,
    /// Tightly packed straight RGBA8 bytes (`width * height * 4`).
    pub rgba: Arc<[u8]>,
    /// Monotonic version counter bumped on every upload (for GPU sync & stack-cache hashing).
    pub version: u64,
}

/// Two-slot transient quad storage (`base` + optional `lod`) for a single `PdfLinked` layer.
#[derive(Debug, Clone, Default)]
pub struct LayerQuads {
    pub base: Option<LayerQuadBuffer>,
    pub lod: Option<LayerQuadBuffer>,
}

/// Transient RGBA8 preview texture for one Continuous-Scroll neighbor ghost page, keyed by
/// [`NeighborPageSlot::page_id`] in [`Document::neighbor_textures`]. Mirrors [`LayerQuadBuffer`]
/// (straight RGBA8 + monotonic version for GPU sync) but never attached to a layer.
/// Never serialized into `.ink`/`.noteink`, WAL, or collab packets.
#[derive(Debug, Clone)]
pub struct NeighborSlotTexture {
    /// Pixel width of `rgba`.
    pub width: u32,
    /// Pixel height of `rgba`.
    pub height: u32,
    /// Tightly packed straight RGBA8 bytes (`width * height * 4`).
    pub rgba: Arc<[u8]>,
    /// Monotonic version counter bumped on every upload (for GPU sync & ghost-signature hashing).
    pub version: u64,
}

/// World-Space placement of one neighbor notebook page rendered as a lightweight "ghost"
/// around the active page (Continuous Scroll Phase 1). Coordinates live in ACTIVE-document
/// pixel space and may sit outside `[0..doc_width] x [0..doc_height]` — the ghost pass
/// projects them with the same camera as the active page, so they lock 1:1 to live tiles.
/// Display-only: never serialized into `.ink`/`.noteink`, WAL, or collab packets.
#[derive(Debug, Clone)]
pub struct NeighborPageSlot {
    /// Stable notebook page id; links to [`Document::neighbor_textures`] for pixel data.
    pub page_id: String,
    /// World-Space rect `[x, y, width, height]` in active-document pixels.
    pub world_rect: [f32; 4],
    /// Straight RGBA paper backdrop (0..1); premultiplied by `opacity` in the ghost shader.
    pub backdrop_rgba: [f32; 4],
    /// Ghost opacity (0..1).
    pub opacity: f32,
}

impl LayerQuads {
    pub fn is_empty(&self) -> bool {
        self.base.is_none() && self.lod.is_none()
    }

    pub fn get(&self, slot: LayerQuadSlot) -> Option<&LayerQuadBuffer> {
        match slot {
            LayerQuadSlot::Base => self.base.as_ref(),
            LayerQuadSlot::Lod => self.lod.as_ref(),
        }
    }

    pub fn set(&mut self, slot: LayerQuadSlot, buf: LayerQuadBuffer) {
        match slot {
            LayerQuadSlot::Base => self.base = Some(buf),
            LayerQuadSlot::Lod => self.lod = Some(buf),
        }
    }

    pub fn clear(&mut self, slot: Option<LayerQuadSlot>) {
        match slot {
            Some(LayerQuadSlot::Base) => self.base = None,
            Some(LayerQuadSlot::Lod) => self.lod = None,
            None => {
                self.base = None;
                self.lod = None;
            }
        }
    }

    /// Sample straight RGBA8 at a document-space point (prefers `lod` over `base`).
    pub fn sample_doc_rgba8(&self, doc_x: f32, doc_y: f32) -> Option<[u8; 4]> {
        if let Some(lod) = &self.lod {
            if let Some(px) = sample_quad_bilinear(lod, doc_x, doc_y) {
                return Some(px);
            }
        }
        if let Some(base) = &self.base {
            return sample_quad_bilinear(base, doc_x, doc_y);
        }
        None
    }
}

fn sample_quad_bilinear(buf: &LayerQuadBuffer, doc_x: f32, doc_y: f32) -> Option<[u8; 4]> {
    let [rx, ry, rw, rh] = buf.doc_rect;
    if rw <= 0.0 || rh <= 0.0 || buf.width == 0 || buf.height == 0 {
        return None;
    }
    if doc_x < rx || doc_y < ry || doc_x > rx + rw || doc_y > ry + rh {
        return None;
    }
    let u = ((doc_x - rx) / rw).clamp(0.0, 1.0);
    let v = ((doc_y - ry) / rh).clamp(0.0, 1.0);
    let fx = (u * buf.width as f32 - 0.5).clamp(0.0, (buf.width - 1) as f32);
    let fy = (v * buf.height as f32 - 0.5).clamp(0.0, (buf.height - 1) as f32);
    let x0 = fx.floor() as u32;
    let y0 = fy.floor() as u32;
    let x1 = (x0 + 1).min(buf.width - 1);
    let y1 = (y0 + 1).min(buf.height - 1);
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;
    let w = buf.width as usize;
    let p = |x: u32, y: u32| -> [f32; 4] {
        let idx = ((y as usize) * w + (x as usize)) * 4;
        [
            buf.rgba[idx] as f32,
            buf.rgba[idx + 1] as f32,
            buf.rgba[idx + 2] as f32,
            buf.rgba[idx + 3] as f32,
        ]
    };
    let c00 = p(x0, y0);
    let c10 = p(x1, y0);
    let c01 = p(x0, y1);
    let c11 = p(x1, y1);
    let mut out = [0u8; 4];
    for ch in 0..4 {
        let top = c00[ch] + (c10[ch] - c00[ch]) * tx;
        let bot = c01[ch] + (c11[ch] - c01[ch]) * tx;
        out[ch] = (top + (bot - top) * ty).round().clamp(0.0, 255.0) as u8;
    }
    Some(out)
}

/// A single layer node in the document tree combining metadata + sparse raster/mask tiles.
#[derive(Debug, Clone)]
pub struct LayerNode {
    pub meta: LayerNodeMeta,
    pub grid: SparseLayerGrid,
}

impl LayerNode {
    pub fn new(meta: LayerNodeMeta, format: TileFormat) -> Self {
        let mut grid = SparseLayerGrid::new(format);
        grid.has_mask = meta.has_mask;
        Self { meta, grid }
    }

    /// O(1) Copy-on-Write clone (duplicates metadata + shares `Arc<TileData>` tile refs).
    pub fn clone_cow(&self, new_id: impl Into<String>, new_name: impl Into<String>) -> Self {
        let mut meta = self.meta.clone();
        meta.id = new_id.into();
        meta.name = new_name.into();
        Self {
            meta,
            grid: self.grid.clone_cow(),
        }
    }
}

/// Complete in-memory document state inside `ink-engine`.
#[derive(Debug)]
pub struct Document {
    pub id: DocumentId,
    pub name: String,
    pub dimensions: CanvasDimensions,
    pub color_mode: CanvasColorMode,
    pub default_tone_frequency: f32,
    /// Top-to-bottom ordered layer stack matching React `layers: LayerItem[]`.
    pub layers: Vec<LayerNode>,
    pub active_layer_id: Option<LayerId>,
    pub history: HistoryStack,
    pub perspective_ruler: Option<serde_json::Value>,
    pub straight_ruler: Option<serde_json::Value>,
    pub animation_timeline: Option<serde_json::Value>,
    pub timelapse: Option<serde_json::Value>,
    /// Non-destructive canvas/paper surface texture overlay rendered above all layers (hidden from Layers).
    pub canvas_texture: Option<CanvasTextureConfig>,
    pub work_time_ms: u64,
    pub preview_data_url: Option<String>,
    /// Active sparse `R8Unorm` selection mask (and optional floating selection pixels).
    pub selection: Option<crate::selection::SparseSelectionMask>,
    /// Transient decoupled RGBA8 quad textures (`base` + optional `lod`) keyed by layer id.
    /// Used by `LayerType::PdfLinked` so PDF pages stay razor-sharp without touching
    /// `SparseLayerGrid` or the `Rgba16Float` tile pool. Never serialized into `.ink`/`.noteink`,
    /// WAL, or collab packets.
    pub layer_quads: HashMap<LayerId, LayerQuads>,
    /// Transient World-Space ghost slots for neighbor notebook pages (Continuous Scroll).
    /// Empty (the default) in single-page mode => zero render overhead. Never serialized
    /// into `.ink`/`.noteink`, WAL, or collab packets.
    pub neighbor_slots: Vec<NeighborPageSlot>,
    /// Pixel data for ghost slots keyed by [`NeighborPageSlot::page_id`]. Never serialized.
    pub neighbor_textures: HashMap<String, NeighborSlotTexture>,
    pub dirty_for_render: bool,
    pub last_accessed_ms: u64,
}

impl Document {
    /// Creates a brand new blank document with `Layer 1` (empty, 0 tiles!) and `Background`
    /// (zero-allocation `SolidColor` tiles when non-transparent).
    pub fn new_blank(
        id: impl Into<String>,
        name: impl Into<String>,
        dimensions: CanvasDimensions,
        color_mode: CanvasColorMode,
        background_hex: &str,
        default_tone_frequency: f32,
        max_history_steps: usize,
    ) -> Self {
        Self::new_blank_with_texture(
            id,
            name,
            dimensions,
            color_mode,
            background_hex,
            default_tone_frequency,
            None,
            max_history_steps,
        )
    }

    /// Creates a brand new blank document with an optional top-level canvas/paper surface texture overlay.
    #[allow(clippy::too_many_arguments)]
    pub fn new_blank_with_texture(
        id: impl Into<String>,
        name: impl Into<String>,
        dimensions: CanvasDimensions,
        color_mode: CanvasColorMode,
        background_hex: &str,
        default_tone_frequency: f32,
        canvas_texture: Option<CanvasTextureConfig>,
        max_history_steps: usize,
    ) -> Self {
        let doc_id_str = id.into();
        let now = unix_now_ms();
        let bg_id = format!("layer-bg-{doc_id_str}");
        let top_id = format!("layer-1-{doc_id_str}");

        let top_expr = match color_mode {
            CanvasColorMode::Monochrome => ExpressionColor::Monochrome,
            CanvasColorMode::Grayscale => ExpressionColor::Gray,
            CanvasColorMode::Color => ExpressionColor::Color,
        };
        let top_fmt = TileFormat::Color32Bit;

        let mut top_meta = LayerNodeMeta::new_raster(&top_id, "Layer 1");
        top_meta.tone_frequency = Some(default_tone_frequency.clamp(20.0, 85.0));
        top_meta.expression_color = Some(top_expr);
        let top_node = LayerNode::new(top_meta, top_fmt);

        let mut bg_meta = LayerNodeMeta::new_raster(&bg_id, "Background");
        bg_meta.locked = true;
        bg_meta.expression_color = None;
        bg_meta.mono_threshold = None;
        bg_meta.mono_express_black = None;
        bg_meta.mono_express_white = None;
        let parsed_bg = parse_hex_rgba8(background_hex);
        bg_meta.background_color = Some(match parsed_bg {
            Some([_, _, _, 0]) => "transparent".to_string(),
            Some([r, g, b, _]) => format!("#{r:02x}{g:02x}{b:02x}"),
            None => "#ffffff".to_string(),
        });
        let mut bg_node = LayerNode::new(bg_meta, TileFormat::Color32Bit);

        if let Some(bg_rgba) = parsed_bg {
            if bg_rgba[3] > 0 {
                bg_node
                    .grid
                    .fill_solid_layer(dimensions.width, dimensions.height, bg_rgba);
            }
        } else {
            bg_node
                .grid
                .fill_solid_layer(dimensions.width, dimensions.height, [255, 255, 255, 255]);
        }

        let mut doc = Self {
            id: doc_id_str,
            name: name.into(),
            dimensions,
            color_mode,
            default_tone_frequency: default_tone_frequency.clamp(20.0, 85.0),
            layers: vec![top_node, bg_node],
            active_layer_id: Some(top_id.clone()),
            history: HistoryStack::new(max_history_steps),
            perspective_ruler: None,
            straight_ruler: None,
            animation_timeline: None,
            timelapse: None,
            canvas_texture: canvas_texture.and_then(|c| c.sanitized()),
            work_time_ms: 0,
            preview_data_url: None,
            selection: None,
            layer_quads: HashMap::new(),
            neighbor_slots: Vec::new(),
            neighbor_textures: HashMap::new(),
            dirty_for_render: true,
            last_accessed_ms: now,
        };

        // Generate tiny 64×64 PNG thumbnail for the background layer immediately
        if let Ok(bg_thumb) = doc.generate_layer_thumbnail_data_url(&bg_id, 64, 64, None) {
            if let Some(bg) = doc.layer_mut(&bg_id) {
                bg.meta.thumbnail_url = Some(bg_thumb);
            }
        }
        doc.history
            .reset_with_initial("New Document", Some(top_id), String::new());
        doc
    }

    /// Creates a document hydrated from already-assembled layers (e.g. `.ink`, `.clip`, `.psd`).
    #[allow(clippy::too_many_arguments)]
    pub fn from_layers(
        id: impl Into<String>,
        name: impl Into<String>,
        dimensions: CanvasDimensions,
        color_mode: CanvasColorMode,
        layers: Vec<LayerNode>,
        active_layer_id: Option<LayerId>,
        max_history_steps: usize,
    ) -> Self {
        let now = unix_now_ms();
        let resolved_active = active_layer_id.or_else(|| {
            layers
                .iter()
                .find(|l| l.meta.layer_type == LayerType::Raster)
                .or_else(|| layers.first())
                .map(|l| l.meta.id.clone())
        });
        let mut history = HistoryStack::new(max_history_steps);
        history.reset_with_initial("Open Document", resolved_active.clone(), String::new());
        Self {
            id: id.into(),
            name: name.into(),
            dimensions,
            color_mode,
            default_tone_frequency: 60.0,
            layers,
            active_layer_id: resolved_active,
            history,
            perspective_ruler: None,
            straight_ruler: None,
            animation_timeline: None,
            timelapse: None,
            canvas_texture: None,
            work_time_ms: 0,
            preview_data_url: None,
            selection: None,
            layer_quads: HashMap::new(),
            neighbor_slots: Vec::new(),
            neighbor_textures: HashMap::new(),
            dirty_for_render: true,
            last_accessed_ms: now,
        }
    }

    /// Updates the document's non-destructive canvas/paper surface texture overlay.
    /// Does not modify `self.layers`, so the texture remains invisible in the Layers panel.
    pub fn set_canvas_texture(
        &mut self,
        next: Option<CanvasTextureConfig>,
        record_history: bool,
    ) -> bool {
        self.set_canvas_texture_with_before(None, next, record_history)
    }

    /// Updates the document's canvas texture overlay, optionally supplying the pre-preview
    /// `before_override` state when committing a live-preview modal edit without a 1-frame flash.
    pub fn set_canvas_texture_with_before(
        &mut self,
        before_override: Option<Option<CanvasTextureConfig>>,
        next: Option<CanvasTextureConfig>,
        record_history: bool,
    ) -> bool {
        let sanitized = next.and_then(|c| c.sanitized());
        let before = match before_override {
            Some(b) => b.and_then(|c| c.sanitized()),
            None => self.canvas_texture.clone(),
        };
        let state_changed = self.canvas_texture != sanitized;
        let history_changed = before != sanitized;
        if !state_changed && !(record_history && history_changed) {
            return false;
        }
        self.canvas_texture = sanitized.clone();
        self.dirty_for_render = true;

        if record_history && history_changed {
            let now = unix_now_ms();
            let label = match sanitized.as_ref() {
                Some(cfg) => format!("Canvas Texture ({})", cfg.texture_id),
                None => "Remove Canvas Texture".to_string(),
            };
            let delta_val = serde_json::json!({
                "beforeCanvasTexture": before,
                "afterCanvasTexture": sanitized,
            });
            self.history.push(HistoryEntry {
                meta: HistoryItemMeta {
                    id: next_history_id("hist", now),
                    action_type: "canvas-texture".to_string(),
                    label,
                    timestamp: now,
                    time_formatted: format_time_hms(now),
                    thumbnail_url: String::new(),
                    layer_id: self.active_layer_id.clone(),
                    undone: false,
                },
                tile_deltas: Vec::new(),
                layer_tree_delta: None,
                content_delta: None,
                stroke_list_delta: None,
                canvas_resize_delta: None,
                document_state_delta: Some(delta_val),
                selection_delta: None,
                peer_id: None,
                stroke_id: None,
                is_mask_edit: false,
            });
        }

        true
    }

    #[inline]
    pub fn touch(&mut self) {
        self.last_accessed_ms = unix_now_ms();
    }

    pub fn layer(&self, layer_id: &str) -> Option<&LayerNode> {
        self.layers.iter().find(|l| l.meta.id == layer_id)
    }

    pub fn layer_mut(&mut self, layer_id: &str) -> Option<&mut LayerNode> {
        self.layers.iter_mut().find(|l| l.meta.id == layer_id)
    }

    pub fn layer_index(&self, layer_id: &str) -> Option<usize> {
        self.layers.iter().position(|l| l.meta.id == layer_id)
    }

    pub fn active_layer(&self) -> Option<&LayerNode> {
        let id = self.active_layer_id.as_deref()?;
        self.layer(id)
    }

    pub fn is_background_layer_id(layer_id: &str) -> bool {
        layer_id == "layer-bg" || layer_id.starts_with("layer-bg-")
    }

    /// Computes effective visibility walking up the folder parent chain.
    pub fn is_layer_effectively_visible(&self, layer_id: &str) -> bool {
        let mut cur_id = Some(layer_id);
        let mut depth = 0usize;
        while let Some(id) = cur_id {
            if depth > 64 {
                break;
            }
            depth += 1;
            let Some(node) = self.layer(id) else {
                break;
            };
            if !node.meta.visible {
                return false;
            }
            cur_id = node.meta.parent_id.as_deref();
        }
        true
    }

    /// Computes effective opacity walking up the folder parent chain.
    pub fn effective_opacity(&self, layer_id: &str) -> f32 {
        let mut alpha = 1.0f32;
        let mut cur_id = Some(layer_id);
        let mut depth = 0usize;
        while let Some(id) = cur_id {
            if depth > 64 {
                break;
            }
            depth += 1;
            let Some(node) = self.layer(id) else {
                break;
            };
            alpha *= node.meta.opacity.clamp(0.0, 1.0);
            cur_id = node.meta.parent_id.as_deref();
        }
        alpha
    }

    /// Sets the active layer ID if valid (or clears it when `None`), marking the compositor dirty.
    pub fn set_active_layer(&mut self, layer_id: Option<LayerId>) -> bool {
        let next = match layer_id {
            Some(ref id) if self.layer(id).is_some() => Some(id.clone()),
            None => None,
            _ => return false,
        };
        if self.active_layer_id == next {
            return false;
        }
        self.active_layer_id = next;
        self.dirty_for_render = true;
        true
    }

    /// Builds a compact metadata snapshot for React (ZERO full-res pixel buffers!).
    pub fn snapshot_meta(&self) -> DocumentMetaSnapshot {
        DocumentMetaSnapshot {
            id: self.id.clone(),
            name: self.name.clone(),
            dimensions: self.dimensions,
            color_mode: self.color_mode,
            default_tone_frequency: self.default_tone_frequency,
            layers: self.layers.iter().map(|l| l.meta.clone()).collect(),
            active_layer_id: self.active_layer_id.clone(),
            history: self.history.snapshot(),
            preview_data_url: self.preview_data_url.clone(),
            perspective_ruler: self.perspective_ruler.clone(),
            straight_ruler: self.straight_ruler.clone(),
            animation_timeline: self.animation_timeline.clone(),
            timelapse: self.timelapse.clone(),
            canvas_texture: self.canvas_texture.clone(),
            work_time_ms: self.work_time_ms,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_tree_history(
        &mut self,
        action_type: &str,
        label: impl Into<String>,
        target_layer_id: Option<LayerId>,
        before_layers: Vec<LayerNodeMeta>,
        before_active: Option<LayerId>,
        before_grids: Vec<(LayerId, SparseLayerGrid)>,
        after_grids: Vec<(LayerId, SparseLayerGrid)>,
        tile_deltas: Vec<CowTileDelta>,
        coalesce_key: Option<String>,
    ) {
        let now = unix_now_ms();
        let after_layers: Vec<LayerNodeMeta> = self.layers.iter().map(|l| l.meta.clone()).collect();
        let after_active = self.active_layer_id.clone();
        self.history.push(HistoryEntry {
            meta: HistoryItemMeta {
                id: next_history_id("hist", now),
                action_type: action_type.to_string(),
                label: label.into(),
                timestamp: now,
                time_formatted: format_time_hms(now),
                thumbnail_url: target_layer_id
                    .as_deref()
                    .and_then(|id| self.layer(id))
                    .and_then(|l| l.meta.thumbnail_url.clone())
                    .unwrap_or_default(),
                layer_id: target_layer_id,
                undone: false,
            },
            tile_deltas,
            layer_tree_delta: Some(LayerTreeMutation {
                before_layers,
                after_layers,
                before_active_layer_id: before_active,
                after_active_layer_id: after_active,
                before_grids,
                after_grids,
                coalesce_key,
            }),
            content_delta: None,
            stroke_list_delta: None,
            canvas_resize_delta: None,
            document_state_delta: None,
            selection_delta: None,
            peer_id: None,
            stroke_id: None,
            is_mask_edit: false,
        });
    }

    /// Adds a new layer (raster, folder, frame-folder, vector, text, balloon, adjustment)
    /// and records an atomic CoW undo step.
    pub fn add_layer(
        &mut self,
        layer_meta: LayerNodeMeta,
        insert_index: Option<usize>,
        select_new: bool,
        record_history: bool,
    ) -> LayerNodeMeta {
        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let fmt = TileFormat::Color32Bit;
        let id = layer_meta.id.clone();
        let node = LayerNode::new(layer_meta.clone(), fmt);

        let idx = insert_index
            .unwrap_or_else(|| {
                self.active_layer_id
                    .as_deref()
                    .and_then(|aid| self.layer_index(aid))
                    .unwrap_or(0)
            })
            .min(self.layers.len());

        if let Some(existing_idx) = self.layer_index(&id) {
            self.layers[existing_idx].meta = layer_meta.clone();
        } else {
            self.layers.insert(idx, node);
        }

        if select_new {
            self.active_layer_id = Some(id.clone());
        }
        self.dirty_for_render = true;

        if record_history {
            self.record_tree_history(
                "layer",
                format!("Add {}", layer_meta.name),
                Some(id),
                before_layers,
                before_active,
                Vec::new(),
                Vec::new(),
                Vec::new(),
                None,
            );
        }
        layer_meta
    }

    /// Returns true if the layer itself or any ancestor folder is locked.
    pub fn is_layer_effectively_locked(&self, layer_id: &str) -> bool {
        let mut cur_id: Option<&str> = Some(layer_id);
        let mut depth = 0usize;
        while let Some(id) = cur_id {
            if depth >= 64 {
                break;
            }
            let Some(node) = self.layer(id) else {
                break;
            };
            if node.meta.locked {
                return true;
            }
            cur_id = node.meta.parent_id.as_deref();
            depth += 1;
        }
        false
    }

    /// Returns true if the layer cannot be deleted because it, any ancestor folder,
    /// or any descendant inside it is locked.
    pub fn is_layer_protected_from_delete(&self, layer_id: &str) -> bool {
        if self.is_layer_effectively_locked(layer_id) {
            return true;
        }
        let subtree = self.collect_subtree_ids(layer_id);
        subtree
            .iter()
            .any(|id| self.layer(id).is_some_and(|l| l.meta.locked))
    }

    /// Deletes a layer (and any descendant layers if it is a folder), retaining O(1) CoW grid
    /// snapshots in history so Undo restores every pixel instantaneously.
    pub fn delete_layer(&mut self, layer_id: &str, record_history: bool) -> Result<Vec<LayerId>, String> {
        let Some(_) = self.layer_index(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };
        if self.is_layer_protected_from_delete(layer_id) {
            return Err("Target layer is locked".to_string());
        }
        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let to_remove = self.collect_subtree_ids(layer_id);
        let remove_set: HashSet<&str> = to_remove.iter().map(|s| s.as_str()).collect();
        let mut removed_grids = Vec::new();
        for l in &self.layers {
            if remove_set.contains(l.meta.id.as_str()) {
                removed_grids.push((l.meta.id.clone(), l.grid.clone_cow()));
            }
        }
        let target_name = self
            .layer(layer_id)
            .map(|l| l.meta.name.clone())
            .unwrap_or_else(|| "Layer".to_string());

        self.layers.retain(|l| !remove_set.contains(l.meta.id.as_str()));
        for id in &to_remove {
            self.layer_quads.remove(id);
        }

        if self
            .active_layer_id
            .as_deref()
            .map(|aid| remove_set.contains(aid))
            .unwrap_or(true)
        {
            self.active_layer_id = self
                .layers
                .iter()
                .find(|l| l.meta.layer_type == LayerType::Raster)
                .or_else(|| self.layers.first())
                .map(|l| l.meta.id.clone());
        }
        self.dirty_for_render = true;

        if record_history {
            self.record_tree_history(
                "layer",
                format!("Delete {target_name}"),
                self.active_layer_id.clone(),
                before_layers,
                before_active,
                removed_grids,
                Vec::new(),
                Vec::new(),
                None,
            );
        }
        Ok(to_remove)
    }

    /// O(1) Copy-on-Write layer duplication (untouched tiles share `Arc<TileData>`!).
    pub fn duplicate_layer(
        &mut self,
        src_layer_id: &str,
        new_layer_id: impl Into<String>,
        record_history: bool,
    ) -> Result<LayerNodeMeta, String> {
        let Some(idx) = self.layer_index(src_layer_id) else {
            return Err(format!("Source layer not found: {src_layer_id}"));
        };
        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let new_id = new_layer_id.into();
        let new_name = format!("{} Copy", self.layers[idx].meta.name);
        let cloned = self.layers[idx].clone_cow(new_id.clone(), new_name);
        let after_grid = (new_id.clone(), cloned.grid.clone_cow());
        let cloned_meta = cloned.meta.clone();

        self.layers.insert(idx, cloned);
        self.active_layer_id = Some(new_id.clone());
        self.dirty_for_render = true;

        if record_history {
            self.record_tree_history(
                "layer",
                format!("Duplicate {}", cloned_meta.name),
                Some(new_id),
                before_layers,
                before_active,
                Vec::new(),
                vec![after_grid],
                Vec::new(),
                None,
            );
        }
        Ok(cloned_meta)
    }

    /// Applies a partial property update (opacity, visibility, blend mode, clipping, screentone,
    /// layer color, expression color, mask flags, etc.) with optional slider `coalesce_key`.
    pub fn update_layer_props(
        &mut self,
        layer_id: &str,
        patch: LayerPropsPatch,
        _scratch: Option<&dyn ScratchBackend>,
    ) -> Result<LayerNodeMeta, String> {
        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let Some(node) = self.layer_mut(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };

        let tile_deltas = Vec::new();
        let mut visual_changed = false;

        if let Some(name) = patch.name {
            node.meta.name = name;
        }
        if let Some(v) = patch.visible {
            node.meta.visible = v;
            visual_changed = true;
        }
        if let Some(op) = patch.opacity {
            node.meta.opacity = op.clamp(0.0, 1.0);
            visual_changed = true;
        }
        if let Some(bm) = patch.blend_mode {
            node.meta.blend_mode = bm;
            visual_changed = true;
        }
        if let Some(l) = patch.locked {
            node.meta.locked = l;
        }
        if let Some(al) = patch.alpha_locked {
            node.meta.alpha_locked = Some(al);
        }
        if let Some(cl) = patch.clipped {
            node.meta.clipped = Some(cl);
            visual_changed = true;
        }
        if let Some(col) = patch.collapsed {
            node.meta.collapsed = Some(col);
        }
        if let Some(pid) = patch.parent_id {
            node.meta.parent_id = pid;
            visual_changed = true;
        }
        if let Some(r) = patch.is_reference {
            node.meta.is_reference = Some(r);
        }
        if let Some(lbl) = patch.color_label {
            node.meta.color_label = Some(lbl);
        }
        if let Some(v) = patch.is_tone_layer {
            node.meta.is_tone_layer = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_enabled {
            node.meta.tone_enabled = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_frequency {
            node.meta.tone_frequency = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_angle {
            node.meta.tone_angle = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_dot_shape {
            node.meta.tone_dot_shape = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_density {
            node.meta.tone_density = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_density_type {
            node.meta.tone_density_type = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_noise_size {
            node.meta.tone_noise_size = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_noise_factor {
            node.meta.tone_noise_factor = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_offset_x {
            node.meta.tone_offset_x = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_offset_y {
            node.meta.tone_offset_y = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_texture_id {
            node.meta.tone_texture_id = if v.trim().is_empty() { None } else { Some(v) };
            visual_changed = true;
        }
        if let Some(v) = patch.tone_texture_scale {
            node.meta.tone_texture_scale = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_texture_mix {
            node.meta.tone_texture_mix = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_texture_invert {
            node.meta.tone_texture_invert = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.tone_reflect_opacity {
            node.meta.tone_reflect_opacity = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.layer_color_enabled {
            node.meta.layer_color_enabled = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.layer_color {
            node.meta.layer_color = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.layer_sub_color {
            node.meta.layer_sub_color = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.mono_threshold {
            node.meta.mono_threshold = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.mono_express_black {
            node.meta.mono_express_black = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.mono_express_white {
            node.meta.mono_express_white = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.mask_enabled {
            node.meta.mask_enabled = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.mask_linked {
            node.meta.mask_linked = Some(v);
        }
        if let Some(v) = patch.adjustment_data {
            node.meta.adjustment_data = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.styles {
            node.meta.styles = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.comic_frames {
            node.meta.comic_frames = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.text_data {
            node.meta.text_data = Some(v);
            visual_changed = true;
        }
        if let Some(v) = patch.vector_strokes {
            node.meta.vector_strokes = Some(v);
            node.grid.bump_version();
            visual_changed = true;
        }
        if let Some(light) = patch.impasto_light {
            node.meta.impasto_light = Some(light);
            visual_changed = true;
        }
        let before_grids = Vec::new();
        let after_grids = Vec::new();
        if let Some(expr) = patch.expression_color {
            // Keep raster tiles in lossless Color32Bit RGBA8 and evaluate expression_color
            // non-destructively on the GPU (matching CSP so switching Gray/Monochrome never
            // destroys black ink, white ink, or anti-aliased alpha until explicitly baked).
            node.meta.expression_color = Some(expr);
            visual_changed = true;
        }

        let updated_meta = node.meta.clone();
        if visual_changed {
            self.dirty_for_render = true;
        }

        if patch.record_history.unwrap_or(true) {
            let label = patch
                .history_label
                .unwrap_or_else(|| format!("Update {}", updated_meta.name));
            self.record_tree_history(
                "layer",
                label,
                Some(layer_id.to_string()),
                before_layers,
                before_active,
                before_grids,
                after_grids,
                tile_deltas,
                patch.coalesce_key,
            );
        }

        Ok(updated_meta)
    }

    /// Reorders layers (and optionally updates `parent_id`s) to match `ordered_ids`.
    pub fn reorder_layers(
        &mut self,
        ordered_ids: &[LayerId],
        parent_overrides: Option<&HashMap<LayerId, Option<LayerId>>>,
        record_history: bool,
    ) -> Result<(), String> {
        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let mut by_id: HashMap<LayerId, LayerNode> = self
            .layers
            .drain(..)
            .map(|l| (l.meta.id.clone(), l))
            .collect();

        let mut reordered = Vec::with_capacity(by_id.len());
        for id in ordered_ids {
            if let Some(mut node) = by_id.remove(id) {
                if let Some(overrides) = parent_overrides {
                    if let Some(new_parent) = overrides.get(id) {
                        node.meta.parent_id = new_parent.clone();
                    }
                }
                reordered.push(node);
            }
        }
        // Preserve any remaining layers not mentioned in ordered_ids safely at the end
        for (_, node) in by_id {
            reordered.push(node);
        }
        self.layers = reordered;
        self.dirty_for_render = true;

        if record_history {
            self.record_tree_history(
                "layer",
                "Reorder Layers",
                self.active_layer_id.clone(),
                before_layers,
                before_active,
                Vec::new(),
                Vec::new(),
                Vec::new(),
                None,
            );
        }
        Ok(())
    }

    /// Synchronizes full layer metadata list from React (preserving existing Rust `SparseLayerGrid`
    /// tile stores for every matching layer ID!). Used when complex React tree ops (grouping,
    /// collab sync, special layer updates) mutate layer structure.
    pub fn sync_layers_metadata(
        &mut self,
        incoming_layers: Vec<LayerNodeMeta>,
        active_layer_id: Option<LayerId>,
    ) {
        let mut existing_grids: HashMap<LayerId, SparseLayerGrid> = self
            .layers
            .drain(..)
            .map(|l| (l.meta.id, l.grid))
            .collect();

        self.layers = incoming_layers
            .into_iter()
            .map(|meta| {
                let fmt = TileFormat::Color32Bit;
                let mut grid = existing_grids
                    .remove(&meta.id)
                    .unwrap_or_else(|| SparseLayerGrid::new(fmt));
                if meta.has_mask && !grid.has_mask {
                    grid.init_mask(255);
                }
                LayerNode { meta, grid }
            })
            .collect();

        if let Some(aid) = active_layer_id {
            self.active_layer_id = Some(aid);
        }
        self.dirty_for_render = true;
    }

    /// Clears a raster layer (or fills solid white for background layers) with atomic CoW undo.
    pub fn clear_layer(&mut self, layer_id: &str, record_history: bool) -> Result<(), String> {
        let is_bg = Self::is_background_layer_id(layer_id);
        let dims = self.dimensions;
        if self.is_layer_effectively_locked(layer_id) {
            return Err("Target layer is locked".to_string());
        }
        let Some(node) = self.layer_mut(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };
        let before_snap = node.grid.snapshot_all_cow(TileKind::Raster);
        let before_impasto_snap = node.grid.snapshot_all_cow(TileKind::ImpastoHeight);
        // Capture the stroke list before clearing so the history can bring it back on undo.
        let removed_strokes_json = if node.meta.layer_type == LayerType::Vector {
            node.meta.vector_strokes.as_ref().map(vector_state_to_json_list).unwrap_or_default()
        } else {
            Vec::new()
        };
        if is_bg {
            node.grid
                .fill_solid_layer(dims.width, dims.height, [255, 255, 255, 255]);
            node.meta.background_color = Some("#ffffff".to_string());
        } else {
            node.grid.clear_raster();
            if node.meta.layer_type == LayerType::Vector {
                if let Some(vstate) = node.meta.vector_strokes.as_mut() {
                    vstate.strokes.clear();
                    vstate.order.clear();
                    vstate.pending_strokes.clear();
                    vstate.pending_order.clear();
                    vstate.mesh_dirty = true;
                    vstate.spatial_index.dirty = true;
                    node.grid.bump_version();
                }
            }
        }
        let mut deltas = node
            .grid
            .diff_from_full_snapshot(layer_id, TileKind::Raster, &before_snap);
        deltas.extend(node.grid.diff_from_full_snapshot(
            layer_id,
            TileKind::ImpastoHeight,
            &before_impasto_snap,
        ));
        self.layer_quads.remove(layer_id);
        self.dirty_for_render = true;

        // A cleared vector layer must also lose its stroke list in the history, so undo brings
        // the strokes back together with their pixels.
        let stroke_delta = if removed_strokes_json.is_empty() {
            None
        } else {
            StrokeListDelta::between(layer_id, &removed_strokes_json, &[])
        };

        if record_history && (!deltas.is_empty() || stroke_delta.is_some()) {
            let now = unix_now_ms();
            self.history.push(HistoryEntry {
                meta: HistoryItemMeta {
                    id: next_history_id("hist", now),
                    action_type: "clear".to_string(),
                    label: "Clear Layer".to_string(),
                    timestamp: now,
                    time_formatted: format_time_hms(now),
                    thumbnail_url: String::new(),
                    layer_id: Some(layer_id.to_string()),
                    undone: false,
                },
                tile_deltas: deltas,
                layer_tree_delta: None,
                content_delta: None,
                stroke_list_delta: stroke_delta,
                canvas_resize_delta: None,
                document_state_delta: None,
                selection_delta: None,
                peer_id: None,
                stroke_id: None,
                is_mask_edit: false,
            });
        }
        Ok(())
    }

    /// Quickly fills the document's Background layer with a solid color (or transparent),
    /// even while the Background layer remains locked, recording atomic CoW undo history
    /// and refreshing the layer's thumbnail immediately.
    pub fn set_background_color(
        &mut self,
        layer_id: &str,
        hex: &str,
        record_history: bool,
    ) -> Result<String, String> {
        let is_bg = Self::is_background_layer_id(layer_id);
        let dims = self.dimensions;
        let Some(rgba) = parse_hex_rgba8(hex) else {
            return Err(format!("Invalid background color: {hex}"));
        };
        let normalized_hex = if rgba[3] == 0 {
            "transparent".to_string()
        } else {
            format!("#{:02x}{:02x}{:02x}", rgba[0], rgba[1], rgba[2])
        };

        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let (before_grid, after_grid) = {
            let Some(node) = self.layer_mut(layer_id) else {
                return Err(format!("Layer not found: {layer_id}"));
            };
            if !is_bg && node.meta.locked {
                return Err("Target layer is locked".to_string());
            }
            if !node.meta.layer_type.has_tiles() {
                return Err("Target layer does not support solid fill".to_string());
            }

            let before_grid = (layer_id.to_string(), node.grid.clone_cow());
            if rgba[3] == 0 {
                node.grid.clear_raster();
            } else {
                node.grid.fill_solid_layer(
                    dims.width,
                    dims.height,
                    [rgba[0], rgba[1], rgba[2], 255],
                );
            }
            node.grid.impasto_tiles.clear();
            node.meta.background_color = Some(normalized_hex.clone());
            let after_grid = (layer_id.to_string(), node.grid.clone_cow());
            (before_grid, after_grid)
        };

        self.dirty_for_render = true;

        if let Ok(thumb) = self.generate_layer_thumbnail_data_url(layer_id, 64, 64, None) {
            if let Some(node) = self.layer_mut(layer_id) {
                node.meta.thumbnail_url = Some(thumb);
            }
        }

        if record_history {
            self.record_tree_history(
                "fill",
                "Background Color",
                Some(layer_id.to_string()),
                before_layers,
                before_active,
                vec![before_grid],
                vec![after_grid],
                Vec::new(),
                Some(format!("bg-color:{layer_id}")),
            );
        }

        Ok(normalized_hex)
    }

    /// Attaches a non-destructive 8-bit layer mask (zero tiles allocated for default reveal-all!).
    pub fn add_layer_mask(
        &mut self,
        layer_id: &str,
        default_value: u8,
        record_history: bool,
    ) -> Result<LayerNodeMeta, String> {
        self.add_layer_mask_with(layer_id, default_value, None, record_history, None)
    }

    /// Attaches a layer mask that reveals the active selection and hides the rest (the other way
    /// round when `invert`). Without a selection the mask is uniform: reveal all, or hide all
    /// when `invert`.
    pub fn add_layer_mask_from_selection(
        &mut self,
        layer_id: &str,
        invert: bool,
        record_history: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<LayerNodeMeta, String> {
        let doc_rect = RectI32::new(0, 0, self.dimensions.width, self.dimensions.height);
        let content = self.selection.as_ref().and_then(|sel| {
            let rect = sel.bounds.intersect(doc_rect);
            if rect.is_empty() {
                return None;
            }
            let mut mask8 = sel.read_rect(rect);
            if invert {
                mask8.iter_mut().for_each(|m| *m = 255 - *m);
            }
            Some((rect, mask8))
        });
        // Outside the selection: hidden, unless inverted. No selection: revealed, unless inverted.
        let default_value = if content.is_some() == invert { 255 } else { 0 };
        self.add_layer_mask_with(layer_id, default_value, content, record_history, scratch)
    }

    fn add_layer_mask_with(
        &mut self,
        layer_id: &str,
        default_value: u8,
        content: Option<(RectI32, Vec<u8>)>,
        record_history: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<LayerNodeMeta, String> {
        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let Some(node) = self.layer_mut(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };
        let before_grid = (layer_id.to_string(), node.grid.clone_cow());
        node.grid.init_mask(default_value);
        if let Some((rect, mask8)) = content {
            node.grid.write_mask8_rect(&mask8, rect, scratch)?;
        }
        node.meta.has_mask = true;
        node.meta.mask_enabled = Some(true);
        node.meta.mask_linked = Some(true);
        node.meta.mask_version = Some(node.grid.mask_version);
        let after_grid = (layer_id.to_string(), node.grid.clone_cow());
        let updated = node.meta.clone();
        self.dirty_for_render = true;

        if record_history {
            self.record_tree_history(
                "layer",
                "Add Layer Mask",
                Some(layer_id.to_string()),
                before_layers,
                before_active,
                vec![before_grid],
                vec![after_grid],
                Vec::new(),
                None,
            );
        }
        Ok(updated)
    }

    /// Removes (or permanently applies) a layer's non-destructive 8-bit mask.
    pub fn remove_layer_mask(
        &mut self,
        layer_id: &str,
        apply_to_raster: bool,
        record_history: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<LayerNodeMeta, String> {
        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();
        let dims = self.dimensions;

        if self.is_layer_effectively_locked(layer_id) {
            return Err("Target layer is locked".to_string());
        }
        let Some(node) = self.layer_mut(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };
        let before_grid = (layer_id.to_string(), node.grid.clone_cow());

        if apply_to_raster && node.grid.has_mask {
            let mut rgba = node.grid.read_rgba8_rect(
                RectI32::new(0, 0, dims.width, dims.height),
                false,
                scratch,
            )?;
            let mask = node.grid.read_mask8_rect(
                RectI32::new(0, 0, dims.width, dims.height),
                scratch,
            )?;
            for (px, &m) in rgba.chunks_exact_mut(4).zip(mask.iter()) {
                px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
            }
            let thresh = node.meta.mono_threshold.unwrap_or(128);
            node.grid.write_rgba8_rect(
                &rgba,
                RectI32::new(0, 0, dims.width, dims.height),
                thresh,
                scratch,
            )?;
        }

        node.grid.remove_mask();
        node.meta.has_mask = false;
        node.meta.mask_enabled = None;
        node.meta.mask_linked = None;
        node.meta.mask_thumbnail_url = None;
        let after_grid = (layer_id.to_string(), node.grid.clone_cow());
        let updated = node.meta.clone();
        self.dirty_for_render = true;

        if record_history {
            self.record_tree_history(
                "layer",
                if apply_to_raster {
                    "Apply Layer Mask"
                } else {
                    "Delete Layer Mask"
                },
                Some(layer_id.to_string()),
                before_layers,
                before_active,
                vec![before_grid],
                vec![after_grid],
                Vec::new(),
                None,
            );
        }
        Ok(updated)
    }

    fn write_rgba8_tile_to_grid(
        grid: &mut SparseLayerGrid,
        coord: TileCoord,
        rgba8: Vec<u8>,
        mono_threshold: u8,
    ) {
        let raw = if grid.format == TileFormat::Color32Bit {
            rgba8
        } else {
            convert_tile_bytes(
                &rgba8,
                TileFormat::Color32Bit,
                grid.format,
                mono_threshold,
                false,
            )
        };
        if is_raw_empty(grid.format, &raw) {
            grid.remove_tile(coord);
        } else {
            grid.set_tile(
                coord,
                Arc::new(TileData::from_raw_auto_compact(
                    grid.format,
                    TileKind::Raster,
                    raw,
                )),
            );
        }
    }

    fn write_impasto_tile_to_grid(grid: &mut SparseLayerGrid, coord: TileCoord, r16f: Vec<u8>) {
        if is_raw_empty(TileFormat::Height16Float, &r16f) {
            grid.remove_impasto_tile(coord);
        } else {
            grid.set_impasto_tile(
                coord,
                Arc::new(TileData::from_raw_auto_compact(
                    TileFormat::Height16Float,
                    TileKind::ImpastoHeight,
                    r16f,
                )),
            );
        }
    }

    /// Merges `src_layer_id` down onto the nearest raster layer below it in Rust using
    /// sparse tile-chunked compositing (zero full-canvas RGBA8 allocation), preserving
    /// clipping masks, layer masks, layer color tint, adjustment layers, and impasto heightfields,
    /// while recording atomic CoW undo deltas for both removed and destination layers.
    pub fn merge_down(
        &mut self,
        src_layer_id: &str,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(LayerId, LayerId), String> {
        let Some(src_idx) = self.layer_index(src_layer_id) else {
            return Err(format!("Layer not found: {src_layer_id}"));
        };
        let src_type = self.layers[src_idx].meta.layer_type;
        if (!matches!(src_type, LayerType::Raster | LayerType::Adjustment))
            || self.layers[src_idx].meta.locked
        {
            return Err("Source layer cannot be merged down".to_string());
        }
        let dst_idx = ((src_idx + 1)..self.layers.len())
            .find(|&i| self.layers[i].meta.layer_type == LayerType::Raster)
            .ok_or_else(|| "No raster layer below to merge into".to_string())?;
        if self.layers[dst_idx].meta.locked {
            return Err("Destination layer is locked".to_string());
        }

        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        let src_id = self.layers[src_idx].meta.id.clone();
        let dst_id = self.layers[dst_idx].meta.id.clone();
        let src_before_grid = (src_id.clone(), self.layers[src_idx].grid.clone_cow());
        let dst_before_raster = self.layers[dst_idx].grid.snapshot_all_cow(TileKind::Raster);
        let dst_before_impasto = self.layers[dst_idx]
            .grid
            .snapshot_all_cow(TileKind::ImpastoHeight);

        let src_visible = self.layers[src_idx].meta.visible;
        let src_opacity = self.layers[src_idx].meta.opacity.clamp(0.0, 1.0);
        let blend_mode = self.layers[src_idx].meta.blend_mode;
        let dst_thresh = self.layers[dst_idx].meta.mono_threshold.unwrap_or(128);

        if src_visible && src_opacity > 0.001 {
            if src_type == LayerType::Adjustment {
                if let Some(adj) =
                    compositor_cpu::CompiledAdjustment::from_meta(&self.layers[src_idx].meta)
                {
                    let dst_coords: Vec<TileCoord> =
                        self.layers[dst_idx].grid.tiles.keys().copied().collect();
                    for coord in dst_coords {
                        let Some(mut dst_rgba) = compositor_cpu::read_layer_tile_rgba8(
                            &self.layers[dst_idx],
                            coord,
                            scratch,
                        )?
                        else {
                            continue;
                        };
                        let mask = compositor_cpu::read_layer_mask_tile_8bit(
                            &self.layers[src_idx],
                            coord,
                            scratch,
                        )?;
                        adj.apply_to_tile(
                            &mut dst_rgba,
                            src_opacity,
                            blend_mode,
                            mask.as_deref(),
                            None,
                        );
                        Self::write_rgba8_tile_to_grid(
                            &mut self.layers[dst_idx].grid,
                            coord,
                            dst_rgba,
                            dst_thresh,
                        );
                    }
                }
            } else if !self.layers[src_idx].grid.tiles.is_empty()
                || !self.layers[src_idx].grid.impasto_tiles.is_empty()
            {
                let clip_to_dst = self.layers[src_idx].meta.clipped.unwrap_or(false)
                    && !self.layers[dst_idx].meta.clipped.unwrap_or(false);
                let src_tint = compositor_cpu::extract_layer_tint(&self.layers[src_idx]);
                let src_impasto_light = self.layers[src_idx].meta.impasto_light;
                let src_has_impasto = !self.layers[src_idx].grid.impasto_tiles.is_empty();

                let mut candidate_coords: HashSet<TileCoord> = self.layers[src_idx]
                    .grid
                    .tiles
                    .keys()
                    .copied()
                    .collect();
                candidate_coords.extend(self.layers[src_idx].grid.impasto_tiles.keys().copied());

                for coord in candidate_coords {
                    if clip_to_dst && !self.layers[dst_idx].grid.tiles.contains_key(&coord) {
                        continue;
                    }
                    let mut src_rgba = compositor_cpu::read_layer_tile_rgba8(
                        &self.layers[src_idx],
                        coord,
                        scratch,
                    )?;
                    let mut dst_rgba = compositor_cpu::read_layer_tile_rgba8(
                        &self.layers[dst_idx],
                        coord,
                        scratch,
                    )?
                    .unwrap_or_else(|| vec![0u8; BYTES_32BIT]);

                    if let Some(ref mut s) = src_rgba {
                        if let Some(tint) = src_tint {
                            compositor_cpu::apply_layer_color_tint_tile(s, tint);
                        }
                        if let Some(mask) = compositor_cpu::read_layer_mask_tile_8bit(
                            &self.layers[src_idx],
                            coord,
                            scratch,
                        )? {
                            for (px, &m) in s.as_chunks_mut::<4>().0.iter_mut().zip(mask.iter()) {
                                px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
                            }
                        }
                        if clip_to_dst {
                            // True Porter-Duff source-atop: preserves semi-transparent dst alpha
                            // without bloating alpha or washing out clipped RGB (matching GPU compositor).
                            compositor_cpu::blend_rgba8_atop(
                                &mut dst_rgba,
                                s,
                                src_opacity,
                                blend_mode,
                            );
                            // Modulate s[3] by dst alpha AFTER color blending so clipped-out
                            // impasto heightfield pixels stay 0 without corrupting color blend!
                            for (spx, dpx) in s
                                .as_chunks_mut::<4>()
                                .0
                                .iter_mut()
                                .zip(dst_rgba.as_chunks::<4>().0.iter())
                            {
                                spx[3] = ((u32::from(spx[3]) * u32::from(dpx[3]) + 127) / 255) as u8;
                            }
                        } else {
                            compositor_cpu::blend_rgba8_over(
                                &mut dst_rgba,
                                s,
                                src_opacity,
                                blend_mode,
                            );
                        }
                        Self::write_rgba8_tile_to_grid(
                            &mut self.layers[dst_idx].grid,
                            coord,
                            dst_rgba,
                            dst_thresh,
                        );
                    }

                    if let Some(src_imp) = compositor_cpu::read_layer_impasto_tile_r16f(
                        &self.layers[src_idx],
                        coord,
                        scratch,
                    )? {
                        let mut dst_imp = compositor_cpu::read_layer_impasto_tile_r16f(
                            &self.layers[dst_idx],
                            coord,
                            scratch,
                        )?
                        .unwrap_or_else(|| vec![0u8; BYTES_R16F]);
                        compositor_cpu::blend_impasto_height_tile(
                            &mut dst_imp,
                            &src_imp,
                            src_rgba.as_deref(),
                            src_opacity,
                        );
                        Self::write_impasto_tile_to_grid(
                            &mut self.layers[dst_idx].grid,
                            coord,
                            dst_imp,
                        );
                    }
                }

                if src_has_impasto
                    && self.layers[dst_idx].meta.impasto_light.is_none()
                    && src_impasto_light.is_some()
                {
                    self.layers[dst_idx].meta.impasto_light = src_impasto_light;
                }
            }
        }

        let mut dst_deltas = self.layers[dst_idx].grid.diff_from_full_snapshot(
            &dst_id,
            TileKind::Raster,
            &dst_before_raster,
        );
        dst_deltas.extend(self.layers[dst_idx].grid.diff_from_full_snapshot(
            &dst_id,
            TileKind::ImpastoHeight,
            &dst_before_impasto,
        ));

        self.layers.remove(src_idx);
        self.active_layer_id = Some(dst_id.clone());
        self.dirty_for_render = true;

        self.record_tree_history(
            "layer",
            "Merge Down",
            Some(dst_id.clone()),
            before_layers,
            before_active,
            vec![src_before_grid],
            Vec::new(),
            dst_deltas,
            None,
        );
        Ok((dst_id, src_id))
    }

    /// Flattens a folder layer and all of its descendants into a single raster layer in-place
    /// using sparse tile-chunked compositing (zero full-canvas RGBA8 allocation), preserving
    /// clipping masks, layer masks, nested subfolder masks, layer color tint, adjustment layers,
    /// and impasto heightfields with an atomic CoW undo step.
    pub fn merge_folder(
        &mut self,
        folder_id: &str,
        new_layer_id: impl Into<LayerId>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<LayerNodeMeta, String> {
        let Some(folder_idx) = self.layer_index(folder_id) else {
            return Err(format!("Folder not found: {folder_id}"));
        };
        if !matches!(
            self.layers[folder_idx].meta.layer_type,
            LayerType::Folder | LayerType::FrameFolder
        ) {
            return Err(format!("Layer {folder_id} is not a folder"));
        }

        let before_layers: Vec<LayerNodeMeta> =
            self.layers.iter().map(|l| l.meta.clone()).collect();
        let before_active = self.active_layer_id.clone();

        // Collect folder + all recursive descendants
        let mut to_remove = HashSet::new();
        to_remove.insert(folder_id.to_string());
        let mut changed = true;
        while changed {
            changed = false;
            for l in &self.layers {
                if !to_remove.contains(&l.meta.id) {
                    if let Some(ref pid) = l.meta.parent_id {
                        if to_remove.contains(pid) {
                            to_remove.insert(l.meta.id.clone());
                            changed = true;
                        }
                    }
                }
            }
        }

        let folder_meta = self.layers[folder_idx].meta.clone();

        struct MergeChildPlan {
            layer_idx: usize,
            sub_opacity: f32,
            is_adjustment: bool,
            clipped: bool,
            tint: Option<([u8; 4], [u8; 4])>,
            adjustment: Option<compositor_cpu::CompiledAdjustment>,
            ancestor_mask_indices: Vec<usize>,
        }

        // Collect visible active descendants bottom-to-top and union all populated TileCoords.
        let mut child_plans: Vec<MergeChildPlan> = Vec::new();
        let mut populated_coords: HashSet<TileCoord> = HashSet::new();
        let mut merged_impasto_light = None;

        for (idx, layer) in self.layers.iter().enumerate().rev() {
            if !to_remove.contains(&layer.meta.id) || layer.meta.id == folder_id {
                continue;
            }
            let is_adjustment = layer.meta.layer_type == LayerType::Adjustment;
            if !layer.meta.layer_type.has_tiles() && !is_adjustment {
                continue;
            }
            if !layer.meta.visible {
                continue;
            }
            let mut sub_visible = true;
            let mut sub_opacity = layer.meta.opacity.clamp(0.0, 1.0);
            let mut ancestor_mask_indices = Vec::new();
            let mut cur_parent = layer.meta.parent_id.as_deref();
            let mut depth = 0usize;
            while let Some(pid) = cur_parent {
                if pid == folder_id || depth > 64 {
                    break;
                }
                depth += 1;
                if let Some(pidx) = self.layer_index(pid) {
                    let pnode = &self.layers[pidx];
                    if !pnode.meta.visible {
                        sub_visible = false;
                        break;
                    }
                    sub_opacity *= pnode.meta.opacity.clamp(0.0, 1.0);
                    if pnode.grid.has_mask && pnode.meta.mask_enabled.unwrap_or(true) {
                        ancestor_mask_indices.push(pidx);
                    }
                    cur_parent = pnode.meta.parent_id.as_deref();
                } else {
                    break;
                }
            }
            if !sub_visible || sub_opacity <= 0.001 {
                continue;
            }

            let adjustment = if is_adjustment {
                compositor_cpu::CompiledAdjustment::from_meta(&layer.meta)
            } else {
                None
            };
            if is_adjustment && adjustment.is_none() {
                continue;
            }

            if !is_adjustment {
                populated_coords.extend(layer.grid.tiles.keys().copied());
                populated_coords.extend(layer.grid.impasto_tiles.keys().copied());
                if !layer.grid.impasto_tiles.is_empty() && layer.meta.impasto_light.is_some() {
                    // Bottom-to-top iteration: overwrite so topmost impasto layer wins.
                    merged_impasto_light = layer.meta.impasto_light;
                }
            }

            child_plans.push(MergeChildPlan {
                layer_idx: idx,
                sub_opacity,
                is_adjustment,
                clipped: layer.meta.clipped.unwrap_or(false),
                tint: compositor_cpu::extract_layer_tint(layer),
                adjustment,
                ancestor_mask_indices,
            });
        }

        // Sparse tile-by-tile compositing over ONLY populated TileCoords
        let mut new_grid = SparseLayerGrid::new(TileFormat::Color32Bit);
        let mut sorted_coords: Vec<TileCoord> = populated_coords.into_iter().collect();
        sorted_coords.sort();

        for coord in sorted_coords {
            let mut merged_rgba = vec![0u8; BYTES_32BIT];
            let mut merged_impasto: Option<Vec<u8>> = None;

            let read_combined_mask = |plan: &MergeChildPlan| -> Result<Option<Vec<u8>>, String> {
                let layer = &self.layers[plan.layer_idx];
                let mut combined_mask =
                    compositor_cpu::read_layer_mask_tile_8bit(layer, coord, scratch)?;
                for &anc_idx in &plan.ancestor_mask_indices {
                    if let Some(anc_m) = compositor_cpu::read_layer_mask_tile_8bit(
                        &self.layers[anc_idx],
                        coord,
                        scratch,
                    )? {
                        match combined_mask {
                            Some(ref mut cur) => {
                                for (c, &a) in cur.iter_mut().zip(anc_m.iter()) {
                                    *c = ((u32::from(*c) * u32::from(a) + 127) / 255) as u8;
                                }
                            }
                            None => combined_mask = Some(anc_m),
                        }
                    }
                }
                Ok(combined_mask)
            };

            let mut idx = 0usize;
            while idx < child_plans.len() {
                let plan = &child_plans[idx];
                // Skip orphan clipped layers with no preceding unclipped base
                if plan.clipped {
                    idx += 1;
                    continue;
                }

                let layer = &self.layers[plan.layer_idx];
                let combined_mask = read_combined_mask(plan)?;

                if plan.is_adjustment {
                    if let Some(ref adj) = plan.adjustment {
                        adj.apply_to_tile(
                            &mut merged_rgba,
                            plan.sub_opacity,
                            layer.meta.blend_mode,
                            combined_mask.as_deref(),
                            None,
                        );
                    }
                    idx += 1;
                    continue;
                }

                // Group this unclipped base with any contiguous clipped descendants right above it
                let mut chain_end = idx + 1;
                while chain_end < child_plans.len() && child_plans[chain_end].clipped {
                    chain_end += 1;
                }

                let src_rgba_opt = compositor_cpu::read_layer_tile_rgba8(layer, coord, scratch)?;
                let Some(mut base_rgba) = src_rgba_opt else {
                    idx = chain_end;
                    continue;
                };

                if let Some(tint) = plan.tint {
                    compositor_cpu::apply_layer_color_tint_tile(&mut base_rgba, tint);
                }
                if let Some(ref mask) = combined_mask {
                    for (px, &m) in base_rgba.as_chunks_mut::<4>().0.iter_mut().zip(mask.iter()) {
                        px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
                    }
                }

                if let Some(src_imp) =
                    compositor_cpu::read_layer_impasto_tile_r16f(layer, coord, scratch)?
                {
                    let dst_imp = merged_impasto.get_or_insert_with(|| vec![0u8; BYTES_R16F]);
                    compositor_cpu::blend_impasto_height_tile(
                        dst_imp,
                        &src_imp,
                        Some(&base_rgba),
                        plan.sub_opacity,
                    );
                }

                // When clipped children follow this base, composite them onto isolated `base_rgba`
                // with true `source-atop` (matching GPU `compositor/renderer.rs:4680`) so semi-
                // transparent base alpha never bloats and clipped color never washes out!
                for clip_plan in &child_plans[idx + 1..chain_end] {
                    let clip_layer = &self.layers[clip_plan.layer_idx];
                    let clip_mask = read_combined_mask(clip_plan)?;
                    if clip_plan.is_adjustment {
                        if let Some(ref adj) = clip_plan.adjustment {
                            adj.apply_to_tile(
                                &mut base_rgba,
                                clip_plan.sub_opacity,
                                clip_layer.meta.blend_mode,
                                clip_mask.as_deref(),
                                None,
                            );
                        }
                        continue;
                    }
                    let Some(mut clip_rgba) =
                        compositor_cpu::read_layer_tile_rgba8(clip_layer, coord, scratch)?
                    else {
                        continue;
                    };
                    if let Some(tint) = clip_plan.tint {
                        compositor_cpu::apply_layer_color_tint_tile(&mut clip_rgba, tint);
                    }
                    if let Some(ref mask) = clip_mask {
                        for (px, &m) in clip_rgba.as_chunks_mut::<4>().0.iter_mut().zip(mask.iter())
                        {
                            px[3] = ((u32::from(px[3]) * u32::from(m) + 127) / 255) as u8;
                        }
                    }
                    compositor_cpu::blend_rgba8_atop(
                        &mut base_rgba,
                        &clip_rgba,
                        clip_plan.sub_opacity,
                        clip_layer.meta.blend_mode,
                    );
                    if let Some(src_imp) =
                        compositor_cpu::read_layer_impasto_tile_r16f(clip_layer, coord, scratch)?
                    {
                        // Modulate clipped impasto by base alpha after color blending
                        for (cpx, bpx) in clip_rgba
                            .as_chunks_mut::<4>()
                            .0
                            .iter_mut()
                            .zip(base_rgba.as_chunks::<4>().0.iter())
                        {
                            cpx[3] = ((u32::from(cpx[3]) * u32::from(bpx[3]) + 127) / 255) as u8;
                        }
                        let dst_imp = merged_impasto.get_or_insert_with(|| vec![0u8; BYTES_R16F]);
                        compositor_cpu::blend_impasto_height_tile(
                            dst_imp,
                            &src_imp,
                            Some(&clip_rgba),
                            clip_plan.sub_opacity * plan.sub_opacity,
                        );
                    }
                }

                compositor_cpu::blend_rgba8_over(
                    &mut merged_rgba,
                    &base_rgba,
                    plan.sub_opacity,
                    layer.meta.blend_mode,
                );
                idx = chain_end;
            }

            Self::write_rgba8_tile_to_grid(&mut new_grid, coord, merged_rgba, 128);
            if let Some(imp) = merged_impasto {
                Self::write_impasto_tile_to_grid(&mut new_grid, coord, imp);
            }
        }

        // Preserve folder mask if present
        if self.layers[folder_idx].grid.has_mask {
            new_grid.has_mask = true;
            new_grid.mask_default_value = self.layers[folder_idx].grid.mask_default_value;
            new_grid.mask_tiles = self.layers[folder_idx].grid.mask_tiles.clone();
            new_grid.mask_version = self.layers[folder_idx].grid.mask_version;
        }

        let new_id = new_layer_id.into();
        let mut new_meta = LayerNodeMeta::new_raster(new_id.clone(), folder_meta.name.clone());
        new_meta.visible = folder_meta.visible;
        new_meta.opacity = folder_meta.opacity;
        new_meta.blend_mode = if folder_meta.blend_mode == BlendMode::PassThrough {
            BlendMode::Normal
        } else {
            folder_meta.blend_mode
        };
        new_meta.clipped = folder_meta.clipped;
        new_meta.parent_id = folder_meta.parent_id.clone();
        new_meta.has_mask = folder_meta.has_mask;
        new_meta.mask_enabled = folder_meta.mask_enabled;
        new_meta.mask_linked = folder_meta.mask_linked;
        if !new_grid.impasto_tiles.is_empty() {
            new_meta.impasto_light = merged_impasto_light;
        }

        let mut removed_grids = Vec::new();
        for l in &self.layers {
            if to_remove.contains(&l.meta.id) {
                removed_grids.push((l.meta.id.clone(), l.grid.clone_cow()));
            }
        }
        let after_grid = (new_id.clone(), new_grid.clone_cow());
        let new_node = LayerNode {
            meta: new_meta.clone(),
            grid: new_grid,
        };

        // Replace folder position and remove all descendants
        let mut next_layers = Vec::with_capacity(self.layers.len() - to_remove.len() + 1);
        for (i, l) in self.layers.drain(..).enumerate() {
            if i == folder_idx {
                next_layers.push(new_node.clone_cow(new_id.clone(), new_meta.name.clone()));
            }
            if !to_remove.contains(&l.meta.id) {
                next_layers.push(l);
            }
        }
        self.layers = next_layers;
        self.active_layer_id = Some(new_id.clone());
        self.dirty_for_render = true;

        self.record_tree_history(
            "layer",
            format!("Merge Folder {}", folder_meta.name),
            Some(new_id),
            before_layers,
            before_active,
            removed_grids,
            vec![after_grid],
            Vec::new(),
            None,
        );
        Ok(new_meta)
    }

    /// Stores a transient RGBA8 quad buffer (`base` or `lod`) for a layer without touching
    /// `SparseLayerGrid` or recording history. Never serialized into `.ink`/`.noteink`/WAL/collab.
    pub fn set_layer_quad(
        &mut self,
        layer_id: &str,
        slot: LayerQuadSlot,
        doc_rect: [f32; 4],
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    ) -> Result<u64, String> {
        if self.layer_index(layer_id).is_none() {
            return Err(format!("Layer not found: {layer_id}"));
        }
        if width == 0 || height == 0 {
            return Err("Quad texture dimensions must be positive".to_string());
        }
        if doc_rect.iter().any(|v| !v.is_finite()) || doc_rect[2] <= 0.0 || doc_rect[3] <= 0.0 {
            return Err(format!(
                "Invalid quad doc_rect [{}, {}, {}, {}]",
                doc_rect[0], doc_rect[1], doc_rect[2], doc_rect[3]
            ));
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "Quad buffer size overflow".to_string())?;
        if rgba.len() != expected {
            return Err(format!(
                "Quad RGBA length mismatch: expected {expected}, got {}",
                rgba.len()
            ));
        }
        let version = NEXT_QUAD_VERSION.fetch_add(1, Ordering::Relaxed);
        let entry = self.layer_quads.entry(layer_id.to_string()).or_default();
        entry.set(
            slot,
            LayerQuadBuffer {
                doc_rect,
                width,
                height,
                rgba: Arc::from(rgba),
                version,
            },
        );
        self.dirty_for_render = true;
        Ok(version)
    }

    /// Clears one slot (`Some(Base)` / `Some(Lod)`) or both slots (`None`) of a layer's
    /// transient quad storage.
    pub fn clear_layer_quad(
        &mut self,
        layer_id: &str,
        slot: Option<LayerQuadSlot>,
    ) -> Result<(), String> {
        if self.layer_index(layer_id).is_none() {
            return Err(format!("Layer not found: {layer_id}"));
        }
        if let Some(entry) = self.layer_quads.get_mut(layer_id) {
            entry.clear(slot);
            if entry.is_empty() {
                self.layer_quads.remove(layer_id);
            }
            self.dirty_for_render = true;
        }
        Ok(())
    }

    /// Returns the transient quad storage attached to `layer_id`, if any.
    pub fn layer_quad(&self, layer_id: &str) -> Option<&LayerQuads> {
        self.layer_quads.get(layer_id)
    }

    /// Replaces the Continuous-Scroll neighbor ghost slot list (display-only; never
    /// serialized). Slots reference pixel data by `page_id` in [`Self::neighbor_textures`],
    /// so geometry updates never re-send bytes. Multiple slots MAY share one
    /// `page_id` (Phase 2A `cross` arms repeat pages) — the texture map dedups
    /// pixel data per `page_id`, so shared references cost one GPU texture.
    /// Validates every slot before committing.
    pub fn set_neighbor_page_slots(&mut self, slots: Vec<NeighborPageSlot>) -> Result<(), String> {
        for slot in &slots {
            if slot.page_id.is_empty() {
                return Err("Neighbor slot page_id must not be empty".to_string());
            }
            if slot.world_rect.iter().any(|v| !v.is_finite())
                || slot.world_rect[2] <= 0.0
                || slot.world_rect[3] <= 0.0
            {
                return Err(format!(
                    "Invalid neighbor world_rect [{}, {}, {}, {}]",
                    slot.world_rect[0], slot.world_rect[1], slot.world_rect[2], slot.world_rect[3]
                ));
            }
            if slot.backdrop_rgba.iter().any(|v| !v.is_finite()) {
                return Err(format!(
                    "Invalid neighbor backdrop [{}, {}, {}, {}]",
                    slot.backdrop_rgba[0], slot.backdrop_rgba[1], slot.backdrop_rgba[2],
                    slot.backdrop_rgba[3]
                ));
            }
            if !slot.opacity.is_finite() {
                return Err(format!("Invalid neighbor opacity {}", slot.opacity));
            }
        }
        self.neighbor_slots = slots;
        self.dirty_for_render = true;
        Ok(())
    }

    /// Uploads (or, with empty `rgba`, removes) the ghost preview texture for `page_id`.
    /// Mirrors [`Self::set_layer_quad`]'s validation + versioning contract.
    pub fn set_neighbor_slot_texture(
        &mut self,
        page_id: &str,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    ) -> Result<u64, String> {
        if page_id.is_empty() {
            return Err("Neighbor slot page_id must not be empty".to_string());
        }
        if rgba.is_empty() {
            self.neighbor_textures.remove(page_id);
            self.dirty_for_render = true;
            return Ok(0);
        }
        if width == 0 || height == 0 {
            return Err("Neighbor texture dimensions must be positive".to_string());
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "Neighbor buffer size overflow".to_string())?;
        if rgba.len() != expected {
            return Err(format!(
                "Neighbor RGBA length mismatch: expected {expected}, got {}",
                rgba.len()
            ));
        }
        let version = NEXT_QUAD_VERSION.fetch_add(1, Ordering::Relaxed);
        self.neighbor_textures.insert(
            page_id.to_string(),
            NeighborSlotTexture {
                width,
                height,
                rgba: Arc::from(rgba),
                version,
            },
        );
        self.dirty_for_render = true;
        Ok(version)
    }

    /// Clears all Continuous-Scroll ghost slots and their pixel data (display-only).
    pub fn clear_neighbor_page_slots(&mut self) {
        if !self.neighbor_slots.is_empty() || !self.neighbor_textures.is_empty() {
            self.neighbor_slots.clear();
            self.neighbor_textures.clear();
            self.dirty_for_render = true;
        }
    }

    /// Returns the ghost preview texture attached to `page_id`, if any.
    pub fn neighbor_slot_texture(&self, page_id: &str) -> Option<&NeighborSlotTexture> {
        self.neighbor_textures.get(page_id)
    }

    /// Ingests raw RGBA8 (or 8-bit mask) dirty rectangle bytes directly into a layer's sparse tiles
    /// (for UI-edited layers such as text, speech balloons, 3D bakes, or vector re-renders).
    #[allow(clippy::too_many_arguments)]
    pub fn ingest_dirty_rect(
        &mut self,
        layer_id: &str,
        rect: RectI32,
        bytes: &[u8],
        is_mask: bool,
        record_history: bool,
        action_type: &str,
        label: &str,
        peer_id: Option<String>,
        stroke_id: Option<String>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Vec<TileCoord>, String> {
        let Some(node) = self.layer_mut(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };
        let kind = if is_mask {
            TileKind::Mask
        } else {
            TileKind::Raster
        };
        let before_snap = node.grid.snapshot_all_cow(kind);
        let touched = if is_mask {
            // Accept either 1-byte/px alpha or 4-byte/px RGBA8 mask buffers transparently
            let px_count = (rect.width as usize) * (rect.height as usize);
            if bytes.len() == px_count {
                node.grid.write_mask8_rect(bytes, rect, scratch)?
            } else if bytes.len() == px_count * 4 {
                let mut mask8 = vec![0u8; px_count];
                crate::tiles::pack_rgba8_to_mask8(bytes, &mut mask8);
                node.grid.write_mask8_rect(&mask8, rect, scratch)?
            } else {
                return Err(format!(
                    "Mask dirty rect length mismatch: expected {px_count} or {}, got {}",
                    px_count * 4,
                    bytes.len()
                ));
            }
        } else {
            let thresh = node.meta.mono_threshold.unwrap_or(128);
            node.grid.write_rgba8_rect(bytes, rect, thresh, scratch)?
        };

        if is_mask {
            node.meta.has_mask = true;
            node.meta.mask_version = Some(node.grid.mask_version);
        }

        // Bump remote_epoch on tiles mutated by remote collaboration peers
        let is_remote = peer_id
            .as_deref()
            .map(|p| !p.is_empty() && p != "local")
            .unwrap_or(false);
        if is_remote {
            for &c in &touched {
                let ep = node.grid.remote_epochs.entry(c).or_insert(0);
                *ep = ep.saturating_add(1);
            }
        }

        let deltas = node.grid.diff_from_full_snapshot(layer_id, kind, &before_snap);
        self.dirty_for_render = true;

        if record_history && !deltas.is_empty() {
            let now = unix_now_ms();
            self.history.push(HistoryEntry {
                meta: HistoryItemMeta {
                    id: next_history_id("hist", now),
                    action_type: action_type.to_string(),
                    label: label.to_string(),
                    timestamp: now,
                    time_formatted: format_time_hms(now),
                    thumbnail_url: String::new(),
                    layer_id: Some(layer_id.to_string()),
                    undone: false,
                },
                tile_deltas: deltas,
                layer_tree_delta: None,
                content_delta: None,
                stroke_list_delta: None,
                canvas_resize_delta: None,
                document_state_delta: None,
                selection_delta: None,
                peer_id,
                stroke_id,
                is_mask_edit: is_mask,
            });
        }
        Ok(touched)
    }

    /// Commits a batch of already-computed CoW tile deltas (e.g. from a live native DX12 brush stroke)
    /// into the history stack and returns the new history entry ID.
    pub fn record_stroke_deltas(
        &mut self,
        layer_id: &str,
        action_type: &str,
        label: &str,
        tile_deltas: Vec<CowTileDelta>,
        peer_id: Option<String>,
        stroke_id: Option<String>,
    ) -> Option<String> {
        if tile_deltas.is_empty() {
            return None;
        }
        let now = unix_now_ms();
        let entry_id = next_history_id("hist", now);
        self.history.push(HistoryEntry {
            meta: HistoryItemMeta {
                id: entry_id.clone(),
                action_type: action_type.to_string(),
                label: label.to_string(),
                timestamp: now,
                time_formatted: format_time_hms(now),
                thumbnail_url: String::new(),
                layer_id: Some(layer_id.to_string()),
                undone: false,
            },
            tile_deltas,
            layer_tree_delta: None,
            content_delta: None,
            stroke_list_delta: None,
            canvas_resize_delta: None,
            document_state_delta: None,
            selection_delta: None,
            peer_id,
            stroke_id,
            is_mask_edit: false,
        });
        self.dirty_for_render = true;
        Some(entry_id)
    }

    /// Resizes or crops the entire document across all layers with an atomic CoW undo step.
    #[allow(clippy::too_many_arguments)]
    pub fn resize_canvas(
        &mut self,
        new_dims: CanvasDimensions,
        offset_x: i32,
        offset_y: i32,
        scale_content: bool,
        bg_hex: &str,
        record_history: bool,
        contents: Vec<ResizedContent>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(), String> {
        if new_dims.width == 0 || new_dims.height == 0 {
            return Err("Invalid target canvas dimensions".to_string());
        }
        let old_dims = self.dimensions;
        let bg_rgba = parse_hex_rgba8(bg_hex);

        let before_grids: Vec<(LayerId, SparseLayerGrid)> = self
            .layers
            .iter()
            .map(|l| (l.meta.id.clone(), l.grid.clone_cow()))
            .collect();

        for node in &mut self.layers {
            if !node.meta.layer_type.has_tiles() && !node.grid.has_mask {
                continue;
            }
            let bg_fill = if Self::is_background_layer_id(&node.meta.id) {
                bg_rgba
            } else {
                None
            };
            node.grid.resize_and_crop(
                old_dims.width,
                old_dims.height,
                new_dims.width,
                new_dims.height,
                offset_x,
                offset_y,
                scale_content,
                bg_fill,
                scratch,
            )?;
        }

        let contents = contents.into_iter().filter_map(|c| self.set_resized_content(c)).collect();

        let after_grids: Vec<(LayerId, SparseLayerGrid)> = self
            .layers
            .iter()
            .map(|l| (l.meta.id.clone(), l.grid.clone_cow()))
            .collect();

        self.dimensions = new_dims;
        self.selection = None;
        self.dirty_for_render = true;

        if record_history {
            let now = unix_now_ms();
            let label = if scale_content {
                format!("Resize Canvas ({} × {})", new_dims.width, new_dims.height)
            } else {
                format!("Crop / Resize Canvas ({} × {})", new_dims.width, new_dims.height)
            };
            self.history.push(HistoryEntry {
                meta: HistoryItemMeta {
                    id: next_history_id("hist", now),
                    action_type: "canvas-resize".to_string(),
                    label,
                    timestamp: now,
                    time_formatted: format_time_hms(now),
                    thumbnail_url: String::new(),
                    layer_id: self.active_layer_id.clone(),
                    undone: false,
                },
                tile_deltas: Vec::new(),
                layer_tree_delta: None,
                content_delta: None,
                stroke_list_delta: None,
                canvas_resize_delta: Some(CanvasResizeDelta {
                    before_dimensions: old_dims,
                    after_dimensions: new_dims,
                    before_grids,
                    after_grids,
                    contents,
                }),
                document_state_delta: None,
                selection_delta: None,
                peer_id: None,
                stroke_id: None,
                is_mask_edit: false,
            });
        }

        Ok(())
    }

    /// Performs linear Undo by 1 step.
    pub fn undo(&mut self) -> AppliedHistoryChange {
        self.undo_with_scratch(None)
    }

    /// Linear Undo by 1 step; `scratch` lets contested tiles that are paged to disk be merged.
    pub fn undo_with_scratch(&mut self, scratch: Option<&dyn ScratchBackend>) -> AppliedHistoryChange {
        let settled = self.settle_floating_selection(scratch);
        let cur = self.history.index();
        if cur <= 0 {
            return settled.finalize();
        }
        self.jump_from_settled(settled, (cur - 1) as usize, scratch)
    }

    /// Performs linear Redo by 1 step.
    pub fn redo(&mut self) -> AppliedHistoryChange {
        self.redo_with_scratch(None)
    }

    /// Linear Redo by 1 step (see [`Self::undo_with_scratch`]).
    pub fn redo_with_scratch(&mut self, scratch: Option<&dyn ScratchBackend>) -> AppliedHistoryChange {
        let settled = self.settle_floating_selection(scratch);
        let cur = self.history.index();
        if cur < 0 || ((cur + 1) as usize) >= self.history.len() {
            return settled.finalize();
        }
        self.jump_from_settled(settled, (cur + 1) as usize, scratch)
    }

    /// Jumps to an arbitrary history index applying CoW tile & layer tree deltas in O(touched tiles).
    pub fn jump_to_history(&mut self, target_index: usize) -> AppliedHistoryChange {
        self.jump_to_history_with_scratch(target_index, None)
    }

    /// History jump that stays conflict-aware: a tile a collaborator changed after an entry was
    /// recorded is merged per pixel instead of being swapped back wholesale. Without peers no
    /// tile ever has a `remote_epoch`, so this is exactly the plain O(1) pointer swap.
    pub fn jump_to_history_with_scratch(
        &mut self,
        target_index: usize,
        scratch: Option<&dyn ScratchBackend>,
    ) -> AppliedHistoryChange {
        let settled = self.settle_floating_selection(scratch);
        self.jump_from_settled(settled, target_index, scratch)
    }

    /// Ends a floating selection before the history moves. Its pixels are cut out of the layer
    /// without a history step, so stepping over it would bring the cut pixels back from older
    /// tiles while the lifted copy still floats on top. A moved one becomes a regular
    /// "Move Selection" step (undo then returns it, redo moves it again); an unmoved one is
    /// put back with no step at all.
    fn settle_floating_selection(&mut self, scratch: Option<&dyn ScratchBackend>) -> AppliedHistoryChange {
        let Some(fl) = self.selection.as_ref().and_then(|s| s.floating.as_ref()) else {
            return AppliedHistoryChange::default();
        };
        // Someone painted on the hole meanwhile: only a commit keeps that.
        let hole_intact = self.layer(&fl.layer_id).is_some_and(|node| {
            fl.lift_deltas.iter().all(|d| match (node.grid.tiles.get(&d.coord), &d.after) {
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                (None, None) => true,
                _ => false,
            })
        });
        let mut change = AppliedHistoryChange { selection_changed: true, ..Default::default() };

        if (fl.x, fl.y) == (fl.orig_x, fl.orig_y) && hole_intact {
            let Some(fl) = self.selection.as_mut().and_then(|s| {
                let fl = s.floating.take()?;
                s.version = fl.mask_version;
                Some(fl)
            }) else {
                return change;
            };
            if let Some(node) = self.layer_mut(&fl.layer_id) {
                for delta in &fl.lift_deltas {
                    node.grid.apply_delta(delta, true);
                    Self::record_delta_change(&mut change, delta);
                }
            }
        } else {
            let last_id = self.history.entries().last().map(|e| e.meta.id.clone());
            if let Err(err) = crate::selection::ops::commit_floating_selection(self, scratch) {
                eprintln!("[history] floating selection commit failed: {err}");
            }
            if let Some(entry) = self.history.entries().last().filter(|e| Some(&e.meta.id) != last_id.as_ref()) {
                for delta in &entry.tile_deltas {
                    Self::record_delta_change(&mut change, delta);
                }
            }
        }
        self.dirty_for_render = true;
        change
    }

    fn jump_from_settled(
        &mut self,
        settled: AppliedHistoryChange,
        target_index: usize,
        scratch: Option<&dyn ScratchBackend>,
    ) -> AppliedHistoryChange {
        let steps = self.history.plan_jump(target_index);
        let mut change = settled;

        for (entry_idx, is_undo) in steps {
            let entry = self.history_step(entry_idx, is_undo, scratch);
            let sub = self.apply_history_entry(&entry, is_undo, true, scratch);
            change.merge(sub);
        }

        if !change.is_empty() {
            self.dirty_for_render = true;
        }
        change.finalize()
    }

    /// Collaborative selective undo: marks matching peer/stroke entry as an `undone` tombstone
    /// without splicing out other peers' strokes. Tiles whose `remote_epoch` advanced after the
    /// stroke was recorded are merged per pixel so the peers' pixels survive.
    pub fn selective_undo(
        &mut self,
        peer_id: Option<&str>,
        stroke_id: Option<&str>,
    ) -> SelectiveUndoOutcome {
        self.selective_undo_with_scratch(peer_id, stroke_id, None)
    }

    pub fn selective_undo_with_scratch(
        &mut self,
        peer_id: Option<&str>,
        stroke_id: Option<&str>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> SelectiveUndoOutcome {
        let mut change = self.settle_floating_selection(scratch);
        let Some(idx) = self.history.find_and_mark_selective_undo(peer_id, stroke_id) else {
            return SelectiveUndoOutcome {
                applied: false,
                stroke_id: stroke_id.map(|s| s.to_string()),
                layer_id: None,
                contested_tile_count: 0,
                preserved_peer_edits: false,
                history: self.history.snapshot(),
                change: change.finalize(),
            };
        };

        let entry = self.history_step(idx, true, scratch);
        change.merge(self.apply_history_entry(&entry, true, true, scratch));
        let change = change.finalize();
        self.dirty_for_render = true;
        let contested = change.contested_tile_count;

        SelectiveUndoOutcome {
            applied: true,
            stroke_id: entry.stroke_id.clone(),
            layer_id: entry.meta.layer_id.clone(),
            contested_tile_count: contested,
            preserved_peer_edits: contested > 0,
            history: self.history.snapshot(),
            change,
        }
    }

    /// Collaborative selective redo: unmarks the most recent undone tombstone for `peer_id`
    /// and reapplies it (contested tiles merged per pixel).
    pub fn selective_redo(&mut self, peer_id: Option<&str>) -> SelectiveUndoOutcome {
        self.selective_redo_with_scratch(peer_id, None)
    }

    pub fn selective_redo_with_scratch(
        &mut self,
        peer_id: Option<&str>,
        scratch: Option<&dyn ScratchBackend>,
    ) -> SelectiveUndoOutcome {
        let mut change = self.settle_floating_selection(scratch);
        let Some(idx) = self.history.find_and_unmark_selective_redo(peer_id) else {
            return SelectiveUndoOutcome {
                applied: false,
                stroke_id: None,
                layer_id: None,
                contested_tile_count: 0,
                preserved_peer_edits: false,
                history: self.history.snapshot(),
                change: change.finalize(),
            };
        };

        let entry = self.history_step(idx, false, scratch);
        change.merge(self.apply_history_entry(&entry, false, true, scratch));
        let change = change.finalize();
        self.dirty_for_render = true;
        let contested = change.contested_tile_count;

        SelectiveUndoOutcome {
            applied: true,
            stroke_id: entry.stroke_id.clone(),
            layer_id: entry.meta.layer_id.clone(),
            contested_tile_count: contested,
            preserved_peer_edits: contested > 0,
            history: self.history.snapshot(),
            change,
        }
    }

    /// Raster coords whose tile differs between two grids (pointer inequality or presence).
    fn diff_raster_coords(a: &SparseLayerGrid, b: &SparseLayerGrid) -> Vec<TileCoord> {
        let mut out = Vec::new();
        for (c, ta) in &a.tiles {
            match b.tiles.get(c) {
                Some(tb) if Arc::ptr_eq(ta, tb) => {}
                _ => out.push(*c),
            }
        }
        for c in b.tiles.keys() {
            if !a.tiles.contains_key(c) {
                out.push(*c);
            }
        }
        out
    }

    fn mask_differs(a: &SparseLayerGrid, b: &SparseLayerGrid) -> bool {
        if a.has_mask != b.has_mask {
            return true;
        }
        if !a.has_mask {
            return false;
        }
        if a.mask_default_value != b.mask_default_value || a.mask_tiles.len() != b.mask_tiles.len() {
            return true;
        }
        a.mask_tiles
            .iter()
            .any(|(c, ta)| b.mask_tiles.get(c).is_none_or(|tb| !Arc::ptr_eq(ta, tb)))
    }

    fn record_delta_change(change: &mut AppliedHistoryChange, delta: &CowTileDelta) {
        change.changed_layer_ids.insert(delta.layer_id.clone());
        match delta.kind {
            TileKind::Raster => change.add_tile(&delta.layer_id, delta.coord),
            TileKind::Mask => {
                change.changed_mask_layer_ids.insert(delta.layer_id.clone());
            }
            TileKind::ImpastoHeight => {}
        }
    }

    /// The step at `idx`. Rasterizing about to be redone first takes the content as it is now:
    /// a collaborator can have changed the text or strokes since the undo.
    fn history_step(&mut self, idx: usize, is_undo: bool, scratch: Option<&dyn ScratchBackend>) -> HistoryEntry {
        let Self { history, layers, .. } = self;
        let entry = &mut history.entries_mut()[idx];
        if let Some(delta) = entry.content_delta.as_mut().filter(|d| !is_undo && d.is_rasterizing()) {
            let live = layers
                .iter()
                .find(|l| l.meta.id == delta.layer_id && l.meta.layer_type == delta.before.layer_type);
            if let Some(node) = live {
                delta.before = node.content();
                delta.after.name = node.meta.name.clone();
                delta.rasterized = crate::collab::raster_digests(&node.grid, scratch);
            }
        }
        entry.clone()
    }

    fn apply_history_entry(
        &mut self,
        entry: &HistoryEntry,
        is_undo: bool,
        conflict_aware: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> AppliedHistoryChange {
        let mut change = AppliedHistoryChange {
            document_state_delta: entry.document_state_delta.clone(),
            ..AppliedHistoryChange::default()
        };

        // 1. Canvas resize / crop restoration
        if let Some(ref cr) = entry.canvas_resize_delta {
            self.dimensions = if is_undo {
                cr.before_dimensions
            } else {
                cr.after_dimensions
            };
            let grids = if is_undo {
                &cr.before_grids
            } else {
                &cr.after_grids
            };
            // A newer text of a collaborator stays as it is, with its drawing
            let newer_texts: HashSet<&LayerId> = cr
                .contents
                .iter()
                .filter(|c| c.text.is_some() && !self.has_text_of_resize(c, is_undo))
                .map(|c| &c.layer_id)
                .collect();
            for (lid, grid_snap) in grids {
                if let Some(node) = self.layer_mut(lid) {
                    let mut restored = grid_snap.clone_cow();
                    if node.meta.layer_type == LayerType::Text && newer_texts.contains(lid) {
                        restored.tiles = node.grid.tiles.clone();
                    }
                    let coords = Self::diff_raster_coords(&node.grid, &restored);
                    let mask_changed = Self::mask_differs(&node.grid, &restored);
                    node.grid = restored;
                    node.grid.mark_all_lods_dirty();
                    change.changed_layer_ids.insert(lid.clone());
                    change.add_tiles(lid, coords);
                    if mask_changed {
                        change.changed_mask_layer_ids.insert(lid.clone());
                    }
                }
            }
            // Content that the resize moved: text, vector strokes and comic frames, conditionally
            // so that a collaborator's newer edits survive.
            for content in &cr.contents {
                let is_text = self.has_text_of_resize(content, is_undo);
                let Some(node) = self.layer_mut(&content.layer_id) else { continue };
                if let Some((before, after)) = content.text.as_ref().filter(|_| is_text) {
                    node.meta.text_data = Some(if is_undo { before } else { after }.clone());
                    change.layers_changed = true;
                }
                if let Some((before, after)) = &content.frames {
                    let (from, to) = if is_undo { (after, before) } else { (before, after) };
                    if node.meta.comic_frames.as_ref() == Some(from) {
                        node.meta.comic_frames = Some(to.clone());
                        change.layers_changed = true;
                    }
                }
                if let Some((before_state, after_state)) = &content.strokes_state {
                    if let Some(node) = self.layer_mut(&content.layer_id) {
                        let expected_order = if is_undo { after_state.as_ref().map(|s| &s.order) } else { before_state.as_ref().map(|s| &s.order) };
                        let current_order = node.meta.vector_strokes.as_ref().map(|s| &s.order);
                        // A collaborator's newer stroke list stays as it is (the resize is superseded).
                        if expected_order.is_none() || current_order == expected_order {
                            node.meta.vector_strokes = if is_undo { before_state.clone() } else { after_state.clone() };
                            change.layers_changed = true;
                        }
                    }
                }
                if let Some(delta) = &content.strokes {
                    change.stroke_changes.push(delta.clone());
                }
                change.changed_layer_ids.insert(content.layer_id.clone());
            }
            change.dimensions_changed = true;
        }

        // 2. Layer tree mutation restoration (add, delete, reorder, properties, merge, masks)
        if let Some(ref lt) = entry.layer_tree_delta {
            let target_metas = if is_undo {
                &lt.before_layers
            } else {
                &lt.after_layers
            };
            let restored_grids_map: HashMap<&str, &SparseLayerGrid> = (if is_undo {
                &lt.before_grids
            } else {
                &lt.after_grids
            })
            .iter()
            .map(|(id, g)| (id.as_str(), g))
            .collect();

            let mut existing_grids: HashMap<LayerId, SparseLayerGrid> = self
                .layers
                .drain(..)
                .map(|l| (l.meta.id, l.grid))
                .collect();

            let mut restored_layers = Vec::with_capacity(target_metas.len());
            for meta in target_metas {
                let existing = existing_grids.remove(&meta.id);
                let grid = if let Some(snap) = restored_grids_map.get(meta.id.as_str()) {
                    let mut g = snap.clone_cow();
                    g.mark_all_lods_dirty();
                    let empty = SparseLayerGrid::new(g.format);
                    let prev = existing.as_ref().unwrap_or(&empty);
                    change.add_tiles(&meta.id, Self::diff_raster_coords(prev, &g));
                    if Self::mask_differs(prev, &g) {
                        change.changed_mask_layer_ids.insert(meta.id.clone());
                    }
                    g
                } else if let Some(existing) = existing {
                    existing
                } else {
                    SparseLayerGrid::new(TileFormat::Color32Bit)
                };
                change.changed_layer_ids.insert(meta.id.clone());
                restored_layers.push(LayerNode {
                    meta: meta.clone(),
                    grid,
                });
            }
            self.layers = restored_layers;

            self.active_layer_id = if is_undo {
                lt.before_active_layer_id.clone()
            } else {
                lt.after_active_layer_id.clone()
            };
            change.layers_changed = true;
        }

        // Content of a layer goes with its pixels: a newer text of a collaborator keeps both. It is
        // theirs when the tiles were redrawn too. Other text data alone is no edit: the app
        // rewrites 50.0 as 50. A rasterized layer whose pixels they changed stays one: drawing its
        // text or strokes again would wipe theirs.
        let content_step = entry.content_delta.as_ref().map(|delta| {
            if is_undo { (delta, &delta.after, &delta.before) } else { (delta, &delta.before, &delta.after) }
        });
        let is_content_replaced = content_step.is_some_and(|(delta, from, _)| {
            let words = |data: &Option<serde_json::Value>| data.as_ref().and_then(|d| d.get("text").cloned());
            self.layer(&delta.layer_id).is_some_and(|n| {
                let is_redrawn = || entry.tile_deltas.iter().any(|d| {
                    let left = if is_undo { &d.after } else { &d.before };
                    match (n.grid.tile_map(d.kind).get(&d.coord), left) {
                        (Some(live), Some(left)) => !Arc::ptr_eq(live, left),
                        (live, left) => live.is_some() != left.is_some(),
                    }
                });
                n.meta.layer_type != from.layer_type
                    || (conflict_aware
                        && is_undo
                        && delta.is_rasterizing()
                        && crate::collab::raster_digests(&n.grid, scratch) != delta.rasterized)
                    || (conflict_aware
                        && n.meta.text_data != from.text_data
                        && (words(&n.meta.text_data) != words(&from.text_data) || is_redrawn()))
            })
        });

        // 3. CoW raster & mask tile deltas
        let non_invertible = crate::history::merge::is_non_invertible_action(&entry.meta.action_type);
        for delta in entry.tile_deltas.iter().filter(|_| !is_content_replaced) {
            let Some(node) = self.layer_mut(&delta.layer_id) else {
                continue;
            };
            let live_epoch = node
                .grid
                .remote_epochs
                .get(&delta.coord)
                .copied()
                .unwrap_or(0);
            let contested = conflict_aware && live_epoch > delta.remote_epoch;
            let (source, target) = if is_undo {
                (&delta.after, &delta.before)
            } else {
                (&delta.before, &delta.after)
            };
            let current = node.grid.tile_map(delta.kind).get(&delta.coord).cloned();
            let untouched_since = match (&current, source) {
                (Some(c), Some(s)) => Arc::ptr_eq(c, s),
                (None, None) => true,
                _ => false,
            };

            if !contested || untouched_since {
                node.grid.apply_delta(delta, is_undo);
                if delta.kind == TileKind::Mask {
                    node.meta.mask_version = Some(node.grid.mask_version);
                }
                Self::record_delta_change(&mut change, delta);
                continue;
            }

            // A peer edited this tile after the entry was recorded: merge per pixel.
            let (format, empty_value) = match delta.kind {
                TileKind::Raster => (node.grid.format, 0u8),
                TileKind::Mask => (TileFormat::Grayscale8Bit, node.grid.mask_default_value),
                TileKind::ImpastoHeight => (TileFormat::Height16Float, 0u8),
            };
            let merged = crate::history::merge::merge_contested_tile(
                format,
                delta.kind,
                empty_value,
                source.as_ref(),
                target.as_ref(),
                current.as_ref(),
                non_invertible,
                scratch,
            );
            let result = match merged {
                Ok(r) => r,
                Err(err) => {
                    // Pixels unreadable (e.g. paged out with no scratch backend): fall back
                    // to the plain tile swap rather than silently ignoring the undo.
                    eprintln!("[history] contested tile merge failed, swapping tile: {err}");
                    node.grid.apply_delta(delta, is_undo);
                    if delta.kind == TileKind::Mask {
                        node.meta.mask_version = Some(node.grid.mask_version);
                    }
                    Self::record_delta_change(&mut change, delta);
                    continue;
                }
            };
            if result.peer_pixels > 0 {
                change.contested_tile_count += 1;
            }
            let crate::history::merge::MergeOutcome::Replace(new_tile) = result.outcome else {
                continue;
            };
            match (delta.kind, new_tile) {
                (TileKind::Raster, Some(t)) => node.grid.set_tile(delta.coord, t),
                (TileKind::Raster, None) => {
                    node.grid.remove_tile(delta.coord);
                }
                (TileKind::Mask, Some(t)) => node.grid.set_mask_tile(delta.coord, t),
                (TileKind::Mask, None) => {
                    node.grid.remove_mask_tile(delta.coord);
                }
                (TileKind::ImpastoHeight, Some(t)) => node.grid.set_impasto_tile(delta.coord, t),
                (TileKind::ImpastoHeight, None) => {
                    node.grid.remove_impasto_tile(delta.coord);
                }
            }
            if delta.kind == TileKind::Mask {
                node.meta.mask_version = Some(node.grid.mask_version);
            }
            Self::record_delta_change(&mut change, delta);
        }

        // 4. Vector strokes of the layer, in step with its pixels
        if let Some(ref delta) = entry.stroke_list_delta {
            self.apply_stroke_step(delta, is_undo, &mut change);
        }

        // 5. Content of the layer, in step with its pixels
        if let Some((delta, from, to)) = content_step.filter(|_| !is_content_replaced) {
            if let Some(node) = self.layer_mut(&delta.layer_id) {
                let mut content = to.clone();
                if conflict_aware && node.meta.name != from.name {
                    content.name = node.meta.name.clone();
                }
                node.set_content(content);
                change.changed_layer_ids.insert(delta.layer_id.clone());
                change.layers_changed = true;
            }
        }

        // 6. Document-level canvas texture overlay restoration
        if let Some(ref doc_delta) = entry.document_state_delta {
            if let Some(obj) = doc_delta.as_object() {
                let key = if is_undo {
                    "beforeCanvasTexture"
                } else {
                    "afterCanvasTexture"
                };
                if let Some(val) = obj.get(key) {
                    if val.is_null() {
                        self.canvas_texture = None;
                    } else if let Ok(cfg) =
                        serde_json::from_value::<CanvasTextureConfig>(val.clone())
                    {
                        self.canvas_texture = cfg.sanitized();
                    }
                    self.dirty_for_render = true;
                }
            }
        }

        // 5. The selection that moved with its pixels. Only while it is still the current one:
        // selecting is not a history step, so a newer selection belongs to the user.
        if let Some(ref sd) = entry.selection_delta {
            let (expected, target) = if is_undo {
                (&sd.after, &sd.before)
            } else {
                (&sd.before, &sd.after)
            };
            let version = |s: &Option<crate::selection::SparseSelectionMask>| s.as_ref().map(|m| m.version);
            let fits = target.as_ref().is_none_or(|m| {
                (m.doc_width, m.doc_height) == (self.dimensions.width, self.dimensions.height)
            });
            if fits && version(&self.selection) == version(expected) {
                self.selection = target.clone();
                self.dirty_for_render = true;
                change.selection_changed = true;
            }
        }

        change
    }

    pub fn collect_subtree_ids(&self, root_id: &str) -> Vec<LayerId> {
        let mut out = vec![root_id.to_string()];
        let mut idx = 0;
        while idx < out.len() {
            let parent = out[idx].clone();
            for l in &self.layers {
                if l.meta.parent_id.as_deref() == Some(parent.as_str())
                    && !out.contains(&l.meta.id)
                {
                    out.push(l.meta.id.clone());
                }
            }
            idx += 1;
        }
        out
    }

    /// Generates a 64×64 (or custom size) RGBA8 PNG thumbnail data URL directly from Rust tiles.
    pub fn generate_layer_thumbnail_data_url(
        &self,
        layer_id: &str,
        max_w: u32,
        max_h: u32,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<String, String> {
        let Some(node) = self.layer(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };
        let (tw, th, rgba) = compositor_cpu::render_layer_thumbnail_rgba(
            node,
            self.dimensions.width,
            self.dimensions.height,
            max_w,
            max_h,
            scratch,
        )?;
        let png = png_codec::encode_rgba8_to_png(tw, th, &rgba)?;
        Ok(png_codec::png_bytes_to_data_url(&png))
    }

    /// Generates a 64×64 PNG thumbnail data URL for a layer's non-destructive 8-bit mask.
    pub fn generate_mask_thumbnail_data_url(
        &self,
        layer_id: &str,
        max_w: u32,
        max_h: u32,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Option<String>, String> {
        let Some(node) = self.layer(layer_id) else {
            return Err(format!("Layer not found: {layer_id}"));
        };
        if !node.grid.has_mask {
            return Ok(None);
        }
        let (tw, th, rgba) = compositor_cpu::render_mask_thumbnail_rgba(
            node,
            self.dimensions.width,
            self.dimensions.height,
            max_w,
            max_h,
            scratch,
        )?;
        let png = png_codec::encode_rgba8_to_png(tw, th, &rgba)?;
        Ok(Some(png_codec::png_bytes_to_data_url(&png)))
    }

    /// Renders a flattened preview PNG of all visible layers (used for `.ink` `preview.png`,
    /// Recent Documents, crash recovery thumbnails, and timelapse frame capture!).
    pub fn render_flattened_png(
        &self,
        max_dim: u32,
        fill_white_bg: bool,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let (w, h, rgba) = compositor_cpu::composite_document_downscaled_rgba(
            self,
            max_dim,
            fill_white_bg,
            scratch,
        )?;
        let png = png_codec::encode_rgba8_to_png(w, h, &rgba)?;
        Ok((w, h, png))
    }

    /// Zero-copy Copy-on-Write snapshot of document metadata and `Arc<TileData>` grids for
    /// lock-free background I/O (recovery checkpoints, `.ink` ZIP serialization, GPU/CPU flatten).
    /// Runs in microseconds under a brief `docs.read()` guard so the guard can be dropped
    /// immediately before any DEFLATE/ZIP/PNG/GPU readback work begins.
    pub fn clone_cow_snapshot(&self) -> Self {
        let layers = self
            .layers
            .iter()
            .map(|l| LayerNode {
                meta: l.meta.clone(),
                grid: SparseLayerGrid {
                    format: l.grid.format,
                    tiles: l.grid.tiles.clone(),
                    has_mask: l.grid.has_mask,
                    mask_default_value: l.grid.mask_default_value,
                    mask_tiles: l.grid.mask_tiles.clone(),
                    impasto_tiles: l.grid.impasto_tiles.clone(),
                    dirty_lods: crate::tiles::per_lod(),
                    layer_version: l.grid.layer_version,
                    mask_version: l.grid.mask_version,
                    live_clean: HashMap::new(),
                    live_clean_mask: HashMap::new(),
                    remote_epochs: HashMap::new(),
                },
            })
            .collect();
        Self {
            id: self.id.clone(),
            name: self.name.clone(),
            dimensions: self.dimensions,
            color_mode: self.color_mode,
            default_tone_frequency: self.default_tone_frequency,
            layers,
            active_layer_id: self.active_layer_id.clone(),
            history: HistoryStack::new(0),
            perspective_ruler: self.perspective_ruler.clone(),
            straight_ruler: self.straight_ruler.clone(),
            animation_timeline: self.animation_timeline.clone(),
            timelapse: self.timelapse.clone(),
            canvas_texture: self.canvas_texture.clone(),
            work_time_ms: self.work_time_ms,
            preview_data_url: None,
            selection: None,
            layer_quads: self.layer_quads.clone(),
            neighbor_slots: self.neighbor_slots.clone(),
            neighbor_textures: self.neighbor_textures.clone(),
            dirty_for_render: false,
            last_accessed_ms: self.last_accessed_ms,
        }
    }

    /// Creates a CoW snapshot suitable for running heavy read-only or single-layer tool
    /// computations (magic wand, flood fill, filters, histograms) completely off `docs.write()`,
    /// preserving the active `selection`, `remote_epochs`, and `dirty_lods` with a fresh
    /// history buffer that captures only the tool's resulting entry.
    pub fn clone_cow_snapshot_for_tool(&self) -> Self {
        let mut snap = self.clone_cow_snapshot();
        for (dst, src) in snap.layers.iter_mut().zip(self.layers.iter()) {
            dst.grid.dirty_lods = src.grid.dirty_lods.clone();
            dst.grid.remote_epochs = src.grid.remote_epochs.clone();
        }
        snap.selection = self.selection.clone();
        snap
    }

    /// Collects all `Arc<TileData>` references in this document (layers + history).
    pub fn collect_all_tile_refs<'a>(&'a self, out: &mut Vec<&'a Arc<TileData>>) {
        for l in &self.layers {
            out.extend(l.grid.tiles.values());
            out.extend(l.grid.mask_tiles.values());
            out.extend(l.grid.impasto_tiles.values());
        }
        self.history.collect_tile_refs(out);
    }

    /// Helper: returns the active layer's blend mode or Normal.
    pub fn active_blend_mode(&self) -> BlendMode {
        self.active_layer()
            .map(|l| l.meta.blend_mode)
            .unwrap_or(BlendMode::Normal)
    }
}

#[cfg(test)]
mod background_color_tests {
    use super::*;

    #[test]
    fn set_background_color_works_on_locked_bg_and_supports_undo_redo() {
        let dims = CanvasDimensions {
            width: 64,
            height: 64,
            dpi: 300,
        };
        let mut doc = Document::new_blank_with_texture(
            "doc-bg-test",
            "BgTest",
            dims,
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
            None,
            20,
        );
        let bg_id = "layer-bg-doc-bg-test";
        let top_id = "layer-1-doc-bg-test";
        assert!(doc.layer(bg_id).unwrap().meta.locked);
        assert_eq!(
            doc.layer(bg_id).unwrap().meta.background_color.as_deref(),
            Some("#ffffff")
        );

        let normalized = doc.set_background_color(bg_id, "#1a2B3c", true).unwrap();
        assert_eq!(normalized, "#1a2b3c");
        assert_eq!(doc.active_layer_id.as_deref(), Some(top_id));
        assert_eq!(
            doc.layer(bg_id).unwrap().meta.background_color.as_deref(),
            Some("#1a2b3c")
        );
        let px = doc
            .layer(bg_id)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(0, 0, 1, 1), false, None)
            .unwrap();
        assert_eq!(&px[..4], &[0x1a, 0x2b, 0x3c, 255]);

        // Undo restores white tiles & #ffffff metadata
        let undo_change = doc.undo();
        assert!(undo_change.layers_changed);
        assert_eq!(
            doc.layer(bg_id).unwrap().meta.background_color.as_deref(),
            Some("#ffffff")
        );
        let px_undo = doc
            .layer(bg_id)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(0, 0, 1, 1), false, None)
            .unwrap();
        assert_eq!(&px_undo[..4], &[255, 255, 255, 255]);

        // Redo restores #1a2b3c tiles & metadata
        let redo_change = doc.redo();
        assert!(redo_change.layers_changed);
        assert_eq!(
            doc.layer(bg_id).unwrap().meta.background_color.as_deref(),
            Some("#1a2b3c")
        );
        let px_redo = doc
            .layer(bg_id)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(0, 0, 1, 1), false, None)
            .unwrap();
        assert_eq!(&px_redo[..4], &[0x1a, 0x2b, 0x3c, 255]);

        // Transparent clears raster tiles cleanly
        let transp = doc.set_background_color(bg_id, "transparent", true).unwrap();
        assert_eq!(transp, "transparent");
        assert_eq!(
            doc.layer(bg_id).unwrap().meta.background_color.as_deref(),
            Some("transparent")
        );
        let px_transp = doc
            .layer(bg_id)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(0, 0, 1, 1), false, None)
            .unwrap();
        assert_eq!(&px_transp[..4], &[0, 0, 0, 0]);
    }
}

// ── Text / rasterize / stroke-list history (ported from upstream v2.4.0, NJN-adapted) ──

/// Numeric JSON comparison with floating-point tolerance ("50.1 != 50.1e0" must match).
fn same_json(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    use serde_json::Value::{Array, Number, Object};
    match (a, b) {
        (Number(a), Number(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(a), Some(b)) => (a - b).abs() <= 1e-12 * a.abs().max(b.abs()),
            _ => a == b,
        },
        (Array(a), Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b)),
        (Object(a), Object(b)) => {
            a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| same_json(v, w)))
        }
        _ => a == b,
    }
}

/// Serializes a typed vector layer's strokes to the app's JSON list form (`id` + `vecNum`).
fn vector_state_to_json_list(state: &crate::vector::VectorLayerState) -> Vec<serde_json::Value> {
    state
        .order
        .iter()
        .filter_map(|&n| {
            state.strokes.get(&n).map(|s| {
                serde_json::json!({
                    "id": s.name.as_deref().unwrap_or(""),
                    "vecNum": n,
                })
            })
        })
        .collect()
}

/// Shifts the top-level `x`/`y` numeric fields of a JSON object by an offset, rounding to
/// integer pixels ("50.0 as 50" — the app rewrites floats as integers).
fn shift_json_xy(value: &mut serde_json::Value, dx: i32, dy: i32) {
    if let Some(obj) = value.as_object_mut() {
        for key in ["x", "y"] {
            if let Some(num) = obj.get(key).and_then(|v| v.as_f64()) {
                let off = if key == "x" { dx as f64 } else { dy as f64 };
                obj.insert(key.to_string(), serde_json::json!((num + off).round() as i64));
            }
        }
    }
}

/// Builds a typed `VectorStroke` from the app's JSON stroke value (`{"id": ..., ...}`).
fn typed_stroke_from_json(value: &serde_json::Value) -> crate::vector::VectorStroke {
    let mut obj = value.as_object().cloned().unwrap_or_default();
    if let Some(id) = obj.get("id").and_then(|x| x.as_str()) {
        obj.insert("name".to_string(), serde_json::json!(id));
    }
    serde_json::from_value::<crate::vector::VectorStroke>(serde_json::Value::Object(obj))
        .unwrap_or_else(|_| {
            // Fall back to a minimal stroke carrying just the identity.
            let id = value.get("id").and_then(|x| x.as_str()).unwrap_or("");
            serde_json::from_value(serde_json::json!({ "name": id }))
                .expect("VectorStroke fields all have serde defaults")
        })
}

impl LayerNode {
    /// Gives an empty vector layer its stroke list. Older files and recovery logs leave the list
    /// out, which otherwise marks a layer that has only pixels and takes no strokes.
    pub(crate) fn restore_stroke_list(&mut self) {
        if self.meta.layer_type == LayerType::Vector
            && self.meta.vector_strokes.is_none()
            && self.grid.tiles.is_empty()
        {
            self.meta.vector_strokes = Some(crate::vector::VectorLayerState::default());
        }
    }

    fn content(&self) -> LayerContent {
        LayerContent {
            name: self.meta.name.clone(),
            layer_type: self.meta.layer_type,
            text_data: self.meta.text_data.clone(),
            vector_strokes: self.meta.vector_strokes.as_ref().and_then(|s| serde_json::to_value(s).ok()),
        }
    }

    /// Sets the content and returns the one from before. Bridges JSON ↔ typed `VectorLayerState`.
    fn set_content(&mut self, content: LayerContent) -> LayerContent {
        let old_typed = std::mem::replace(
            &mut self.meta.vector_strokes,
            content.vector_strokes.and_then(|v| serde_json::from_value(v).ok()),
        );
        LayerContent {
            name: std::mem::replace(&mut self.meta.name, content.name),
            layer_type: std::mem::replace(&mut self.meta.layer_type, content.layer_type),
            text_data: std::mem::replace(&mut self.meta.text_data, content.text_data),
            vector_strokes: old_typed.and_then(|s| serde_json::to_value(s).ok()),
        }
    }
}

impl Document {
    pub(crate) fn record_layer_step(
        &mut self,
        layer_id: &str,
        action_type: &str,
        label: &str,
        tile_deltas: Vec<CowTileDelta>,
        stroke_list_delta: Option<StrokeListDelta>,
        peer_id: Option<String>,
        stroke_id: Option<String>,
    ) -> String {
        let now = unix_now_ms();
        let entry_id = next_history_id("hist", now);
        self.history.push(HistoryEntry {
            meta: HistoryItemMeta {
                id: entry_id.clone(),
                action_type: action_type.to_string(),
                label: label.to_string(),
                timestamp: now,
                time_formatted: format_time_hms(now),
                thumbnail_url: String::new(),
                layer_id: Some(layer_id.to_string()),
                undone: false,
            },
            tile_deltas,
            layer_tree_delta: None,
            canvas_resize_delta: None,
            document_state_delta: None,
            selection_delta: None,
            stroke_list_delta,
            content_delta: None,
            peer_id,
            stroke_id,
            is_mask_edit: false,
        });
        self.dirty_for_render = true;
        entry_id
    }

    /// Adds and removes the strokes of `delta` in the current list. `false` when its layer is gone
    /// or was rasterized. On a forward apply, stamps each added stroke with its assigned
    /// `vecNum` so a later redo can restore the exact identity.
    pub fn apply_stroke_list_delta(&mut self, delta: &mut StrokeListDelta, is_undo: bool) -> bool {
        let Some(node) =
            self.layer_mut(&delta.layer_id).filter(|n| n.meta.layer_type == LayerType::Vector)
        else {
            return false;
        };
        let state = node.meta.vector_strokes.get_or_insert_with(Default::default);
        let touched: HashSet<String> = delta
            .change()
            .removed
            .iter()
            .chain(delta.change().added.iter())
            .filter_map(|s| s.stroke.get("id").and_then(|v| v.as_str()).map(String::from))
            .collect();
        // Remove every stroke the change touches, then re-insert the restored ones in order.
        state.strokes.retain(|_, s| {
            !s.name.as_deref().is_some_and(|name| touched.contains(name))
        });
        state.order.retain(|n| {
            state.strokes.get(n).map_or(false, |s| {
                !s.name.as_deref().is_some_and(|name| touched.contains(name))
            })
        });
        let restored: &mut Vec<crate::history::ListedStroke> =
            if is_undo { &mut delta.change.removed } else { &mut delta.change.added };
        for s in restored.iter_mut() {
            let mut stroke = typed_stroke_from_json(&s.stroke);
            let vec_num = s
                .stroke
                .get("vecNum")
                .and_then(|v| v.as_u64())
                .unwrap_or_else(|| {
                    let n = state.next_vec_num;
                    state.next_vec_num += 1;
                    n
                });
            stroke.vec_num = vec_num;
            state.strokes.insert(vec_num, Arc::new(stroke));
            let idx = s.index.min(state.order.len());
            state.order.insert(idx, vec_num);
            // Stamp the assigned identity back into the delta so a redo can reuse it.
            if !is_undo {
                s.stroke["vecNum"] = serde_json::json!(vec_num);
            }
        }
        true
    }

    fn apply_stroke_step(
        &mut self,
        delta: &StrokeListDelta,
        is_undo: bool,
        change: &mut AppliedHistoryChange,
    ) {
        let mut delta = delta.clone();
        if self.apply_stroke_list_delta(&mut delta, is_undo) {
            change.changed_layer_ids.insert(delta.layer_id.clone());
            change.stroke_changes.push(if is_undo { delta.inverse() } else { delta.clone() });
        }
    }

    /// Replaces the stroke list of a vector layer and returns the difference for the history.
    pub(crate) fn set_stroke_list(
        &mut self,
        layer_id: &str,
        strokes: Vec<serde_json::Value>,
    ) -> Option<StrokeListDelta> {
        let node = self.layer_mut(layer_id)?;
        let before = node.meta.vector_strokes.take();
        let before_json = before.as_ref().and_then(|s| serde_json::to_value(s).ok());
        let before_list = before_json
            .as_ref()
            .and_then(|v| v.get("order").and_then(|o| o.as_array()).cloned())
            .unwrap_or_default();
        let delta = StrokeListDelta::between(layer_id, &before_list, &strokes);
        let mut state = before.unwrap_or_default();
        // Rebuild the typed state from the JSON list the app sent.
        state.strokes.clear();
        state.order.clear();
        state.next_vec_num = 1;
        for v in &strokes {
            let stroke = Arc::new(typed_stroke_from_json(v));
            let vec_num = state.next_vec_num;
            state.next_vec_num += 1;
            let mut stroke = (*stroke).clone();
            stroke.vec_num = vec_num;
            state.strokes.insert(vec_num, Arc::new(stroke));
            state.order.push(vec_num);
        }
        node.meta.vector_strokes = Some(state);
        delta
    }

    /// Replaces the text and the pixels of a text layer in one undo step. `rects` hold the drawn
    /// text as RGBA8; everything else on the layer becomes empty.
    pub fn commit_text_layer(
        &mut self,
        layer_id: &str,
        name: &str,
        text_data: &serde_json::Value,
        rects: &[(RectI32, &[u8])],
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(), String> {
        let node = self
            .layer_mut(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        if node.meta.layer_type != LayerType::Text {
            return Err(format!("Not a text layer: {layer_id}"));
        }
        if node.meta.locked {
            return Err("Target layer is locked".to_string());
        }

        let mut grid = node.grid.clone_cow();
        grid.clear_raster();
        let threshold = node.meta.mono_threshold.unwrap_or(128);
        for (rect, bytes) in rects {
            grid.write_rgba8_rect(bytes, *rect, threshold, scratch)?;
        }
        let before = node.grid.snapshot_all_cow(TileKind::Raster);
        let tile_deltas = grid.diff_from_full_snapshot(layer_id, TileKind::Raster, &before);
        node.grid = grid;
        let after = LayerContent {
            name: name.to_string(),
            layer_type: LayerType::Text,
            text_data: Some(text_data.clone()),
            vector_strokes: node.meta.vector_strokes.as_ref().and_then(|s| serde_json::to_value(s).ok()),
        };
        let content_delta = ContentDelta {
            layer_id: layer_id.to_string(),
            rasterized: Vec::new(),
            before: node.set_content(after.clone()),
            after,
        };
        self.dirty_for_render = true;

        let Self { history, layers, .. } = self;
        let completed = layers
            .iter()
            .find(|l| l.meta.id == layer_id)
            .is_some_and(|l| history.complete_added_text_layer(&l.meta, &l.grid));
        if !completed {
            self.record_layer_step(layer_id, "text", "Edit Text Layer", tile_deltas, None, None, None);
            if let Some(entry) = self.history.entries_mut().last_mut() {
                entry.content_delta = Some(content_delta);
            }
        } else if let Some(entry) = self.history.entries_mut().last_mut() {
            // The add step already will the pixels via its tree delta; attach the content to it.
            entry.content_delta = Some(content_delta);
        }
        Ok(())
    }

    /// Turns a text or vector layer into a raster layer with the same pixels, as one undo step.
    /// Does nothing to other layers.
    pub fn rasterize_layer(
        &mut self,
        layer_id: &str,
        _record_history: bool,
    ) -> Result<(), String> {
        let node = self
            .layer_mut(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        if !matches!(node.meta.layer_type, LayerType::Text | LayerType::Vector) {
            return Ok(());
        }
        let after = LayerContent {
            name: node.meta.name.clone(),
            layer_type: LayerType::Raster,
            text_data: None,
            vector_strokes: None,
        };
        let content_delta = ContentDelta {
            layer_id: layer_id.to_string(),
            rasterized: crate::collab::raster_digests(&node.grid, None),
            before: node.set_content(after.clone()),
            after,
        };
        self.record_layer_step(layer_id, "layer", "Rasterize Layer", Vec::new(), None, None, None);
        if let Some(entry) = self.history.entries_mut().last_mut() {
            entry.content_delta = Some(content_delta);
        }
        Ok(())
    }

    /// Puts lifted art back on its layer in a snapshot that is about to be saved or exported: a
    /// file has no selection, so the lifted pixels would be missing from it. Take the snapshot with
    /// [`Self::clone_cow_snapshot_for_tool`], which keeps the selection, and call this after the
    /// document lock is released: a large selection takes a while.
    pub fn settle_snapshot_for_saving(&mut self, scratch: Option<&dyn ScratchBackend>) -> Result<(), String> {
        self.settle_floating_selection(scratch);
        self.selection = None;
        Ok(())
    }

    /// Like [`Self::settle_snapshot_for_saving`] for crash recovery: lifted art goes back to where
    /// it was before the lift. The journal adds only what a move changes compared to that, so a
    /// copy at another place would never be removed.
    pub fn settle_snapshot_before_lift(&mut self, scratch: Option<&dyn ScratchBackend>) {
        if let Some(fl) = self.selection.as_mut().and_then(|s| s.floating.as_mut()) {
            (fl.x, fl.y) = (fl.orig_x, fl.orig_y);
        }
        let _ = self.settle_snapshot_for_saving(scratch);
    }

    /// Puts content at its new place. `None` when the layer is gone or no longer of that type.
    fn set_resized_content(&mut self, content: ResizedContent) -> Option<ResizedContentDelta> {
        let ResizedContent { layer_id, text_data, vector_strokes, comic_frames } = content;
        let node = self.layer_mut(&layer_id)?;
        let layer_type = node.meta.layer_type;
        let text = text_data
            .filter(|_| layer_type == LayerType::Text && node.meta.text_data.is_some())
            .and_then(|after| Some((node.meta.text_data.replace(after.clone())?, after)));
        let frames = comic_frames
            .filter(|_| node.meta.comic_frames.is_some())
            .and_then(|after| Some((node.meta.comic_frames.replace(after.clone())?, after)));
        let strokes_state = if vector_strokes.is_some() && layer_type == LayerType::Vector {
            let before = { node.meta.vector_strokes.clone() };
            let delta = self.set_stroke_list(&layer_id, vector_strokes.unwrap());
            let after = self.layer(&layer_id).and_then(|n| n.meta.vector_strokes.clone());
            Some((before, after, delta))
        } else {
            None
        };
        let strokes = strokes_state.as_ref().and_then(|(_, _, d)| d.clone());
        (text.is_some() || frames.is_some() || strokes.is_some())
            .then_some(ResizedContentDelta { layer_id, text, frames, strokes, strokes_state: strokes_state.map(|(b, a, _)| (b, a)) })
    }

    /// Whether the text layer still has the text that the resize step left, on that side of it.
    fn has_text_of_resize(&self, delta: &ResizedContentDelta, is_undo: bool) -> bool {
        let Some((before, after)) = &delta.text else { return false };
        self.layer(&delta.layer_id)
            .filter(|n| n.meta.layer_type == LayerType::Text)
            .and_then(|n| n.meta.text_data.as_ref())
            .is_some_and(|live| same_json(live, if is_undo { after } else { before }))
    }
}
