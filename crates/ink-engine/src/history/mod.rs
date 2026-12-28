//! Copy-on-Write (`Arc<TileData>`) Undo/Redo & Collaborative Selective Undo Engine.
//!
//! All raster & mask tile snapshots live exclusively in Rust via `Arc<TileData>` so
//! untouched tiles cost O(1) memory and undo/redo swaps pointers instantaneously.
//! Only compact [`HistoryItemMeta`] structs are ever serialized to React.

pub mod merge;

use crate::document::types::{CanvasDimensions, ComicFrame, LayerId, LayerNodeMeta, LayerType};
use crate::selection::SparseSelectionMask;
use crate::tiles::{CowTileDelta, SparseLayerGrid, TileCoord, TileKind};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_HISTORY_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn next_history_id(prefix: &str, now_ms: u64) -> String {
    let seq = NEXT_HISTORY_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{now_ms}-{seq}")
}

/// Formats epoch milliseconds as `HH:MM:SS` (UTC-local compact label for History panel).
pub fn format_time_hms(timestamp_ms: u64) -> String {
    let total_secs = timestamp_ms / 1000;
    let secs = total_secs % 60;
    let mins = (total_secs / 60) % 60;
    let hours = (total_secs / 3600) % 24;
    format!("{hours:02}:{mins:02}:{secs:02}")
}

/// Current epoch timestamp in milliseconds.
pub fn unix_now_ms() -> u64 {
    #[cfg(target_arch = "wasm32")]
    {
        web_time::SystemTime::now()
            .duration_since(web_time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }
}

/// Compact history entry metadata sent across IPC to React (NEVER carries full-res pixel buffers!).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItemMeta {
    pub id: String,
    #[serde(rename = "type")]
    pub action_type: String,
    pub label: String,
    pub timestamp: u64,
    pub time_formatted: String,
    pub thumbnail_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<LayerId>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undone: bool,
}

/// Compact history state payload returned to React after any history mutation.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStateSnapshot {
    pub entries: Vec<HistoryItemMeta>,
    pub index: i32,
    pub can_undo: bool,
    pub can_redo: bool,
}

/// CoW snapshot of a layer tree mutation (add, delete, reorder, merge, properties, masks).
#[derive(Debug, Clone)]
pub struct LayerTreeMutation {
    pub before_layers: Vec<LayerNodeMeta>,
    pub after_layers: Vec<LayerNodeMeta>,
    pub before_active_layer_id: Option<LayerId>,
    pub after_active_layer_id: Option<LayerId>,
    /// O(1) CoW grid snapshots of layers removed or modified structurally before the op.
    pub before_grids: Vec<(LayerId, SparseLayerGrid)>,
    /// O(1) CoW grid snapshots of layers added or modified structurally after the op.
    pub after_grids: Vec<(LayerId, SparseLayerGrid)>,
    /// Optional key to coalesce rapid continuous slider edits (opacity, screentone, etc.)
    /// within an 800 ms window into a single undo entry.
    pub coalesce_key: Option<String>,
}

/// Atomic CoW delta for document-wide canvas resize/crop operations.
#[derive(Debug, Clone)]
pub struct CanvasResizeDelta {
    pub before_dimensions: CanvasDimensions,
    pub after_dimensions: CanvasDimensions,
    pub before_grids: Vec<(LayerId, SparseLayerGrid)>,
    pub after_grids: Vec<(LayerId, SparseLayerGrid)>,
    pub contents: Vec<ResizedContentDelta>,
}

/// Text, strokes and frames of a layer at their place on the resized canvas, as the app sends them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizedContent {
    pub layer_id: LayerId,
    pub text_data: Option<serde_json::Value>,
    pub vector_strokes: Option<Vec<serde_json::Value>>,
    pub comic_frames: Option<Vec<ComicFrame>>,
}

/// Content that a canvas resize moved, as (before, after).
#[derive(Debug, Clone)]
pub struct ResizedContentDelta {
    pub layer_id: LayerId,
    pub text: Option<(serde_json::Value, serde_json::Value)>,
    pub frames: Option<(Vec<ComicFrame>, Vec<ComicFrame>)>,
    pub strokes: Option<StrokeListDelta>,
    /// Full typed vector state before/after the resize, for a wholesale swap on undo/redo.
    pub strokes_state: Option<(Option<crate::vector::VectorLayerState>, Option<crate::vector::VectorLayerState>)>,
}

/// Selection mask before and after a step that moves it together with its pixels.
/// Mask tiles are `Arc`s, so this stays cheap.
#[derive(Debug, Clone)]
pub struct SelectionDelta {
    pub before: Option<SparseSelectionMask>,
    pub after: Option<SparseSelectionMask>,
}

/// Strokes a step added to or removed from a vector layer. A changed stroke is in both lists.
/// Only the difference is kept, so strokes that collaborators added in the meantime survive an undo.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StrokeListDelta {
    pub layer_id: LayerId,
    pub(crate) change: StrokeListChange,
}

impl StrokeListDelta {
    /// The added/removed strokes of this delta.
    pub fn change(&self) -> &StrokeListChange {
        &self.change
    }
}

/// The strokes of a [`StrokeListDelta`], as the app sends them (`strokeListChange` in
/// `vectorEngine.ts`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StrokeListChange {
    pub(crate) removed: Vec<ListedStroke>,
    pub(crate) added: Vec<ListedStroke>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ListedStroke {
    pub(crate) index: usize,
    pub(crate) key: StrokeKey,
    pub(crate) stroke: serde_json::Value,
}

/// Id of a stroke and how many strokes before it have the same one: ids can be missing or doubled.
type StrokeKey = (String, usize);

fn stroke_keys(strokes: &[serde_json::Value]) -> Vec<StrokeKey> {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    strokes
        .iter()
        .map(|s| {
            let id = s.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            let count = seen.entry(id).or_default();
            *count += 1;
            (id.to_string(), *count - 1)
        })
        .collect()
}

impl StrokeListDelta {
    /// `None` when nothing changed.
    pub fn new(layer_id: &str, change: StrokeListChange) -> Option<Self> {
        (!change.removed.is_empty() || !change.added.is_empty())
            .then(|| Self { layer_id: layer_id.to_string(), change })
    }

    /// `None` when both lists hold the same strokes.
    pub fn between(
        layer_id: &str,
        before: &[serde_json::Value],
        after: &[serde_json::Value],
    ) -> Option<Self> {
        let missing_in = |list: &[serde_json::Value], other: &[serde_json::Value]| {
            let others: HashMap<StrokeKey, &serde_json::Value> =
                stroke_keys(other).into_iter().zip(other).collect();
            stroke_keys(list)
                .into_iter()
                .zip(list)
                .enumerate()
                .filter(|(_, (key, stroke))| others.get(key) != Some(stroke))
                .map(|(index, (key, stroke))| ListedStroke { index, key, stroke: stroke.clone() })
                .collect::<Vec<_>>()
        };
        let change = StrokeListChange {
            removed: missing_in(before, after),
            added: missing_in(after, before),
        };
        Self::new(layer_id, change)
    }

    /// The change that takes this one back.
    pub fn inverse(&self) -> Self {
        let StrokeListChange { removed, added } = self.change.clone();
        let change = StrokeListChange { removed: added, added: removed };
        Self { layer_id: self.layer_id.clone(), change }
    }

    pub fn apply(&self, strokes: &mut Vec<serde_json::Value>, is_undo: bool) {
        let StrokeListChange { removed, added } = &self.change;
        let restored = if is_undo { removed } else { added };
        let touched: HashSet<&StrokeKey> =
            removed.iter().chain(added).map(|s| &s.key).collect();
        let mut keys = stroke_keys(strokes).into_iter();
        strokes.retain(|_| keys.next().is_none_or(|key| !touched.contains(&key)));
        for s in restored {
            strokes.insert(s.index.min(strokes.len()), s.stroke.clone());
        }
    }
}

/// What a layer is besides its pixels.
#[derive(Debug, Clone, PartialEq)]
pub struct LayerContent {
    pub name: String,
    pub layer_type: LayerType,
    pub text_data: Option<serde_json::Value>,
    pub vector_strokes: Option<serde_json::Value>,
}

/// Content of a layer before and after a text edit or rasterizing. Only this layer is kept, so
/// layers that collaborators added in the meantime survive an undo.
#[derive(Debug, Clone)]
pub struct ContentDelta {
    pub layer_id: LayerId,
    pub before: LayerContent,
    pub after: LayerContent,
    /// Digests of the raster tiles when the layer was rasterized. Empty for text edits.
    pub rasterized: Vec<(TileCoord, u32)>,
}

impl ContentDelta {
    pub fn is_rasterizing(&self) -> bool {
        self.after.layer_type == LayerType::Raster
    }
}

/// Full Rust-side CoW history entry (kept strictly in Rust memory; only `meta` crosses IPC).
#[derive(Debug, Clone)]
pub struct HistoryEntry {
    pub meta: HistoryItemMeta,
    pub tile_deltas: Vec<CowTileDelta>,
    pub layer_tree_delta: Option<LayerTreeMutation>,
    pub canvas_resize_delta: Option<CanvasResizeDelta>,
    /// Arbitrary non-raster document state delta (rulers, animation, selection) for UI sync.
    pub document_state_delta: Option<serde_json::Value>,
    pub selection_delta: Option<SelectionDelta>,
    pub stroke_list_delta: Option<StrokeListDelta>,
    pub content_delta: Option<ContentDelta>,
    pub peer_id: Option<String>,
    pub stroke_id: Option<String>,
    pub is_mask_edit: bool,
}

/// Result returned from collaborative selective undo/redo.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectiveUndoOutcome {
    pub applied: bool,
    pub stroke_id: Option<String>,
    pub layer_id: Option<LayerId>,
    pub contested_tile_count: usize,
    pub preserved_peer_edits: bool,
    pub history: HistoryStateSnapshot,
    /// Everything the step changed on the document (layers, exact raster tiles, masks,
    /// dimensions, document-state delta), so the host can mirror it to peers precisely.
    #[serde(skip)]
    pub change: AppliedHistoryChange,
}

/// Result of applying an undo/redo/jump step on a document.
#[derive(Debug, Clone, Default)]
pub struct AppliedHistoryChange {
    pub changed_layer_ids: HashSet<LayerId>,
    pub dimensions_changed: bool,
    pub layers_changed: bool,
    pub document_state_delta: Option<serde_json::Value>,
    /// Exact raster tile coords per layer that changed OR became empty (removed from the sparse
    /// grid). Sorted and deduplicated by [`Self::finalize`]. Empty tiles must still be sent to
    /// peers as `TILE_CODEC_EMPTY` tombstones, which is why they are listed here.
    pub changed_tiles: HashMap<LayerId, Vec<TileCoord>>,
    /// Layers whose non-destructive mask changed (mask tiles, `has_mask` or default value).
    pub changed_mask_layer_ids: HashSet<LayerId>,
    /// What changed in the stroke lists of vector layers, in the order it was applied.
    pub stroke_changes: Vec<StrokeListDelta>,
    /// Tiles where a peer's edits were kept (pixel-level 3-way merge or non-invertible skip).
    pub contested_tile_count: usize,
    /// The document's selection was changed (restored, or a floating one was settled).
    pub selection_changed: bool,
}

impl AppliedHistoryChange {
    pub fn add_tile(&mut self, layer_id: &str, coord: TileCoord) {
        self.changed_tiles
            .entry(layer_id.to_string())
            .or_default()
            .push(coord);
    }

    pub fn add_tiles(&mut self, layer_id: &str, coords: impl IntoIterator<Item = TileCoord>) {
        let list = self.changed_tiles.entry(layer_id.to_string()).or_default();
        list.extend(coords);
    }

    /// Folds a later step into this one (history jumps apply several entries in a row).
    pub fn merge(&mut self, other: AppliedHistoryChange) {
        self.changed_layer_ids.extend(other.changed_layer_ids);
        self.dimensions_changed |= other.dimensions_changed;
        self.layers_changed |= other.layers_changed;
        if other.document_state_delta.is_some() {
            self.document_state_delta = other.document_state_delta;
        }
        for (lid, coords) in other.changed_tiles {
            self.changed_tiles.entry(lid).or_default().extend(coords);
        }
        self.changed_mask_layer_ids.extend(other.changed_mask_layer_ids);
        self.stroke_changes.extend(other.stroke_changes);
        self.contested_tile_count += other.contested_tile_count;
        self.selection_changed |= other.selection_changed;
    }

    /// Sorts + deduplicates tile lists and drops empty ones.
    pub fn finalize(mut self) -> Self {
        self.changed_tiles.retain(|_, coords| {
            coords.sort_unstable_by_key(|c| (c.ty, c.tx));
            coords.dedup();
            !coords.is_empty()
        });
        self
    }

    pub fn is_empty(&self) -> bool {
        self.changed_layer_ids.is_empty()
            && !self.dimensions_changed
            && !self.layers_changed
            && self.document_state_delta.is_none()
            && self.changed_tiles.is_empty()
            && self.changed_mask_layer_ids.is_empty()
            && self.stroke_changes.is_empty()
            && !self.selection_changed
    }
}

/// Per-document Copy-on-Write Undo/Redo stack supporting linear history, slider coalescing,
/// and collaborative selective undo/redo tombstones.
#[derive(Debug, Clone)]
pub struct HistoryStack {
    entries: Vec<HistoryEntry>,
    index: isize,
    local_redo_stack: Vec<String>,
    max_steps: usize,
}

impl Default for HistoryStack {
    fn default() -> Self {
        Self::new(50)
    }
}

impl HistoryStack {
    pub fn new(max_steps: usize) -> Self {
        Self {
            entries: Vec::new(),
            index: -1,
            local_redo_stack: Vec::new(),
            max_steps: max_steps.clamp(10, 200),
        }
    }

    pub fn set_max_steps(&mut self, max_steps: usize) {
        self.max_steps = max_steps.clamp(10, 200);
        self.enforce_max_steps();
    }

    pub fn max_steps(&self) -> usize {
        self.max_steps
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn index(&self) -> isize {
        self.index
    }

    pub fn entries(&self) -> &[HistoryEntry] {
        &self.entries
    }

    pub fn entries_mut(&mut self) -> &mut [HistoryEntry] {
        &mut self.entries
    }

    /// Resets the history stack with a single `"initial"` baseline entry.
    pub fn reset_with_initial(
        &mut self,
        label: impl Into<String>,
        layer_id: Option<LayerId>,
        thumbnail_url: String,
    ) {
        let now = unix_now_ms();
        self.entries.clear();
        self.local_redo_stack.clear();
        self.entries.push(HistoryEntry {
            meta: HistoryItemMeta {
                id: next_history_id("hist-init", now),
                action_type: "initial".to_string(),
                label: label.into(),
                timestamp: now,
                time_formatted: format_time_hms(now),
                thumbnail_url,
                layer_id,
                undone: false,
            },
            tile_deltas: Vec::new(),
            layer_tree_delta: None,
            canvas_resize_delta: None,
            document_state_delta: None,
            selection_delta: None,
            stroke_list_delta: None,
            content_delta: None,
            peer_id: None,
            stroke_id: None,
            is_mask_edit: false,
        });
        self.index = 0;
    }

    /// Ensures an initial entry exists before pushing edits.
    pub fn ensure_initial(&mut self, layer_id: Option<LayerId>) {
        if self.entries.is_empty() {
            self.reset_with_initial("New Document", layer_id, String::new());
        }
    }

    /// Pushes a new CoW history entry, honoring slider `coalesce_key` (800ms window),
    /// linear redo-branch truncation for local edits, non-destructive append for remote peers,
    /// and `max_steps` eviction.
    pub fn push(&mut self, entry: HistoryEntry) {
        if self.entries.is_empty() && entry.meta.action_type != "initial" {
            self.ensure_initial(entry.meta.layer_id.clone());
        }

        let is_remote = entry
            .peer_id
            .as_deref()
            .map(|p| !p.is_empty() && p != "local")
            .unwrap_or(false);

        // Coalesce rapid continuous property slider edits (<= 800ms window)
        if !is_remote
            && entry.tile_deltas.is_empty()
            && entry.canvas_resize_delta.is_none()
            && self.index >= 0
            && (self.index as usize) + 1 == self.entries.len()
        {
            if let Some(ref incoming_tree) = entry.layer_tree_delta {
                if let Some(ref key) = incoming_tree.coalesce_key {
                    let top = &mut self.entries[self.index as usize];
                    let same_key = top
                        .layer_tree_delta
                        .as_ref()
                        .and_then(|t| t.coalesce_key.as_deref())
                        == Some(key.as_str());
                    if same_key
                        && top.tile_deltas.is_empty()
                        && entry.meta.timestamp.saturating_sub(top.meta.timestamp) <= 800
                    {
                        top.meta.label = entry.meta.label;
                        top.meta.timestamp = entry.meta.timestamp;
                        top.meta.time_formatted = entry.meta.time_formatted;
                        if let Some(ref mut top_tree) = top.layer_tree_delta {
                            top_tree.after_layers = incoming_tree.after_layers.clone();
                            top_tree.after_active_layer_id =
                                incoming_tree.after_active_layer_id.clone();
                            top_tree.after_grids = incoming_tree.after_grids.clone();
                        }
                        return;
                    }
                }
            }
        }

        if is_remote {
            // If the local user had linearly undone steps (`index < len - 1`), convert that
            // undone suffix into selective-undo tombstones BEFORE appending the remote step so
            // advancing `self.index` never silently re-marks already-undone steps as active!
            let tail_start = (self.index + 1).max(0) as usize;
            if tail_start < self.entries.len() {
                for i in (tail_start..self.entries.len()).rev() {
                    let e = &mut self.entries[i];
                    if !e.meta.undone {
                        e.meta.undone = true;
                        let is_local = e
                            .peer_id
                            .as_deref()
                            .map(|p| p.is_empty() || p == "local")
                            .unwrap_or(true);
                        if is_local && !self.local_redo_stack.contains(&e.meta.id) {
                            self.local_redo_stack.push(e.meta.id.clone());
                        }
                    }
                }
            }
            // Remote steps append without discarding local user's collaborative redo stack
            self.entries.push(entry);
            self.index = self.entries.len() as isize - 1;
        } else {
            self.local_redo_stack.clear();
            let keep_len = (self.index + 1).max(0) as usize;
            if keep_len < self.entries.len() {
                self.entries.truncate(keep_len);
            }
            // Drop any previously selectively-undone local tombstones when local user draws anew
            self.entries.retain(|it| {
                let is_local = it
                    .peer_id
                    .as_deref()
                    .map(|p| p.is_empty() || p == "local")
                    .unwrap_or(true);
                !(it.meta.undone && is_local)
            });
            self.entries.push(entry);
            self.index = self.entries.len() as isize - 1;
        }

        self.enforce_max_steps();
    }

    /// Puts the first content of a new text layer into the step that added the layer, so that one
    /// undo removes both and redo brings both back. `false` when there is no such step.
    pub(crate) fn complete_added_text_layer(
        &mut self,
        meta: &LayerNodeMeta,
        grid: &SparseLayerGrid,
    ) -> bool {
        if self.index + 1 != self.entries.len() as isize {
            return false;
        }
        // Strokes of collaborators on other layers can have come in between
        let Some(tree) = self
            .entries
            .iter_mut()
            .rev()
            .take_while(|e| {
                e.content_delta.is_none()
                    && e.canvas_resize_delta.is_none()
                    && e.tile_deltas.iter().all(|d| d.layer_id != meta.id)
            })
            .find_map(|e| e.layer_tree_delta.as_mut())
        else {
            return false;
        };
        if tree.before_layers.iter().any(|l| l.id == meta.id) {
            return false;
        }
        let Some(added) =
            tree.after_layers.iter_mut().find(|l| l.id == meta.id && l.text_data.is_none())
        else {
            return false;
        };
        *added = meta.clone();
        tree.after_grids.retain(|(id, _)| *id != meta.id);
        tree.after_grids.push((meta.id.clone(), grid.clone_cow()));
        true
    }

    fn enforce_max_steps(&mut self) {
        let mut evicted = false;
        while self.entries.len() > self.max_steps {
            let removed = self.entries.remove(0);
            evicted = true;
            if !self.local_redo_stack.is_empty() {
                self.local_redo_stack.retain(|id| id != &removed.meta.id);
            }
            self.index = (self.index - 1).max(0);
        }
        if self.entries.is_empty() {
            self.index = -1;
        } else {
            if self.index >= self.entries.len() as isize {
                self.index = self.entries.len() as isize - 1;
            }
            // `entries[0]` is the unreachable baseline (`undo()` stops at index 0 and never
            // restores `entries[0].before`). Release any dead `before` tiles/grids retained on
            // `entries[0]` after eviction so old pixel snapshots don't leak in RAM.
            if evicted {
                let base = &mut self.entries[0];
                for d in &mut base.tile_deltas {
                    d.before = None;
                }
                if let Some(ref mut lt) = base.layer_tree_delta {
                    lt.before_grids.clear();
                }
                if let Some(ref mut cr) = base.canvas_resize_delta {
                    cr.before_grids.clear();
                    cr.contents.clear();
                }
            }
        }
    }

    /// Returns true if a collaborative selective-undo tombstone or remote peer is present.
    fn has_selective_state(&self) -> bool {
        !self.local_redo_stack.is_empty()
            || self.entries.iter().any(|e| {
                e.meta.undone
                    || e.peer_id
                        .as_deref()
                        .map(|p| !p.is_empty() && p != "local")
                        .unwrap_or(false)
            })
    }

    /// Builds compact metadata snapshot for React UI (zero pixel buffers!).
    pub fn snapshot(&self) -> HistoryStateSnapshot {
        let len = self.entries.len();
        let idx = self.index;
        let (can_undo, can_redo) = if self.has_selective_state() {
            let max_i = idx.min(len as isize - 1);
            let has_undoable_local = if max_i >= 1 {
                (1..=max_i as usize).rev().any(|i| {
                    let e = &self.entries[i];
                    let is_local = e
                        .peer_id
                        .as_deref()
                        .map(|p| p.is_empty() || p == "local")
                        .unwrap_or(true);
                    e.meta.action_type != "initial" && !e.meta.undone && is_local
                })
            } else {
                false
            };
            let has_forward_local = idx >= 0
                && ((idx + 1) as usize) < len
                && self.entries[(idx + 1) as usize]
                    .peer_id
                    .as_deref()
                    .map(|p| p.is_empty() || p == "local")
                    .unwrap_or(true);
            (
                has_undoable_local,
                !self.local_redo_stack.is_empty() || has_forward_local,
            )
        } else {
            (idx > 0, idx >= 0 && ((idx + 1) as usize) < len)
        };

        HistoryStateSnapshot {
            entries: self.entries.iter().map(|e| e.meta.clone()).collect(),
            index: idx as i32,
            can_undo,
            can_redo,
        }
    }

    /// Advances or rewinds `index` to `target_index`, returning the ordered list of
    /// `(entry_index, is_undo)` transitions to apply to the document.
    pub fn plan_jump(&mut self, target_index: usize) -> Vec<(usize, bool)> {
        if self.entries.is_empty() || target_index >= self.entries.len() {
            return Vec::new();
        }
        let cur = self.index.max(0) as usize;
        if target_index == cur {
            return Vec::new();
        }
        let mut steps = Vec::new();
        if target_index < cur {
            for i in ((target_index + 1)..=cur).rev() {
                if !self.entries[i].meta.undone {
                    steps.push((i, true));
                }
            }
        } else {
            for i in (cur + 1)..=target_index {
                if !self.entries[i].meta.undone {
                    steps.push((i, false));
                }
            }
        }
        self.index = target_index as isize;
        steps
    }

    /// Finds the target entry index for collaborative selective undo without splicing it out.
    /// Marks the entry `undone = true` (tombstone) and records it on `local_redo_stack` if local.
    pub fn find_and_mark_selective_undo(
        &mut self,
        peer_id: Option<&str>,
        stroke_id: Option<&str>,
    ) -> Option<usize> {
        if self.entries.is_empty() || self.index < 1 {
            return None;
        }
        let max_i = (self.index as usize).min(self.entries.len() - 1);
        let is_local_req = peer_id.map(|p| p.is_empty() || p == "local").unwrap_or(true);

        let mut target_idx = None;
        // 1. Exact stroke_id match when provided
        if let Some(sid) = stroke_id {
            for i in (1..=max_i).rev() {
                let e = &self.entries[i];
                if e.meta.action_type != "initial"
                    && !e.meta.undone
                    && e.stroke_id.as_deref() == Some(sid)
                {
                    target_idx = Some(i);
                    break;
                }
            }
        }

        // 2. Fallback to most recent active step matching peer_id
        if target_idx.is_none() && stroke_id.is_none() {
            for i in (1..=max_i).rev() {
                let e = &self.entries[i];
                if e.meta.action_type == "initial" || e.meta.undone {
                    continue;
                }
                let matches = match peer_id {
                    None => true,
                    Some("local") | Some("") => e
                        .peer_id
                        .as_deref()
                        .map(|p| p.is_empty() || p == "local")
                        .unwrap_or(true),
                    Some(pid) => e.peer_id.as_deref() == Some(pid),
                };
                if matches {
                    target_idx = Some(i);
                    break;
                }
            }
        }

        let idx = target_idx?;
        self.entries[idx].meta.undone = true;
        if is_local_req {
            self.local_redo_stack.push(self.entries[idx].meta.id.clone());
        }
        Some(idx)
    }

    /// Finds and unmarks the most recent selectively-undone tombstone for `peer_id`.
    pub fn find_and_unmark_selective_redo(&mut self, peer_id: Option<&str>) -> Option<usize> {
        let is_local_req = peer_id.map(|p| p.is_empty() || p == "local").unwrap_or(true);
        if is_local_req {
            while let Some(candidate_id) = self.local_redo_stack.pop() {
                if let Some(idx) = self
                    .entries
                    .iter()
                    .position(|e| e.meta.id == candidate_id && e.meta.undone)
                {
                    self.entries[idx].meta.undone = false;
                    return Some(idx);
                }
            }
        }
        // Fallback scan for remote peer or unstacked tombstone
        let idx = self.entries.iter().rposition(|e| {
            if !e.meta.undone {
                return false;
            }
            match peer_id {
                None => true,
                Some("local") | Some("") => e
                    .peer_id
                    .as_deref()
                    .map(|p| p.is_empty() || p == "local")
                    .unwrap_or(true),
                Some(pid) => e.peer_id.as_deref() == Some(pid),
            }
        })?;
        self.entries[idx].meta.undone = false;
        Some(idx)
    }

    /// Updates the thumbnail URL on the most recent matching history entry (called asynchronously
    /// after background thumbnail generation).
    pub fn update_entry_thumbnail(&mut self, entry_id: &str, thumbnail_url: String) {
        if let Some(e) = self.entries.iter_mut().rev().find(|e| e.meta.id == entry_id) {
            e.meta.thumbnail_url = thumbnail_url;
        }
    }

    /// Collects references to every `Arc<TileData>` retained by this history stack (for accurate
    /// deduplicated memory accounting).
    pub fn collect_tile_refs<'a>(&'a self, out: &mut Vec<&'a std::sync::Arc<crate::tiles::TileData>>) {
        for e in &self.entries {
            for d in &e.tile_deltas {
                if let Some(ref b) = d.before {
                    out.push(b);
                }
                if let Some(ref a) = d.after {
                    out.push(a);
                }
            }
            if let Some(ref sd) = e.selection_delta {
                for mask in sd.before.iter().chain(sd.after.iter()) {
                    out.extend(mask.tiles.values());
                }
            }
            if let Some(ref lt) = e.layer_tree_delta {
                for (_, g) in lt.before_grids.iter().chain(lt.after_grids.iter()) {
                    out.extend(g.tiles.values());
                    out.extend(g.mask_tiles.values());
                    out.extend(g.impasto_tiles.values());
                }
            }
            if let Some(ref cr) = e.canvas_resize_delta {
                for (_, g) in cr.before_grids.iter().chain(cr.after_grids.iter()) {
                    out.extend(g.tiles.values());
                    out.extend(g.mask_tiles.values());
                    out.extend(g.impasto_tiles.values());
                }
            }
        }
    }

    /// Utility: returns whether a tile delta touches raster vs mask plane.
    pub fn delta_touches_mask(delta: &CowTileDelta) -> bool {
        delta.kind == TileKind::Mask
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tiles::{TileCoord, TileData, TileFormat};
    use std::sync::Arc;

    fn make_entry(id: &str, peer: Option<&str>) -> HistoryEntry {
        HistoryEntry {
            meta: HistoryItemMeta {
                id: id.to_string(),
                action_type: "brush".to_string(),
                label: id.to_string(),
                timestamp: 1,
                time_formatted: "00:00:00".to_string(),
                thumbnail_url: String::new(),
                layer_id: Some("l1".to_string()),
                undone: false,
            },
            tile_deltas: vec![CowTileDelta {
                layer_id: "l1".to_string(),
                coord: TileCoord::new(0, 0),
                kind: TileKind::Raster,
                before: Some(Arc::new(TileData::new_solid(
                    TileFormat::Color32Bit,
                    TileKind::Raster,
                    [10, 20, 30, 255],
                ))),
                after: Some(Arc::new(TileData::new_solid(
                    TileFormat::Color32Bit,
                    TileKind::Raster,
                    [40, 50, 60, 255],
                ))),
                remote_epoch: 0,
            }],
            layer_tree_delta: None,
            canvas_resize_delta: None,
            document_state_delta: None,
            selection_delta: None,
            stroke_list_delta: None,
            content_delta: None,
            peer_id: peer.map(ToString::to_string),
            stroke_id: Some(id.to_string()),
            is_mask_edit: false,
        }
    }

    #[test]
    fn remote_push_during_linear_undo_preserves_undone_state_and_redo_order() {
        let mut h = HistoryStack::new(20);
        h.reset_with_initial("Init", None, String::new());
        h.push(make_entry("local-1", Some("local")));
        h.push(make_entry("local-2", Some("local")));
        assert_eq!(h.index(), 2);

        // Linear undo twice -> index == 0 (both local-1 and local-2 are undone)
        let _ = h.plan_jump(0);
        assert_eq!(h.index(), 0);

        // Remote peer pushes a stroke while local user is at index 0
        h.push(make_entry("remote-1", Some("peer-B")));
        assert_eq!(h.index(), 3);

        // local-1 and local-2 MUST be marked undone tombstones, NOT silently re-activated!
        assert!(h.entries()[1].meta.undone);
        assert!(h.entries()[2].meta.undone);
        assert!(!h.entries()[3].meta.undone);

        // Local undo must find nothing local to undo; local redo must redo local-1 THEN local-2
        assert!(h.find_and_mark_selective_undo(Some("local"), None).is_none());
        let first_redo = h.find_and_unmark_selective_redo(Some("local"));
        assert_eq!(first_redo, Some(1));
        let second_redo = h.find_and_unmark_selective_redo(Some("local"));
        assert_eq!(second_redo, Some(2));
    }

    #[test]
    fn max_steps_eviction_clears_unreachable_baseline_before_tiles() {
        let mut h = HistoryStack::new(10);
        h.reset_with_initial("Init", None, String::new());
        for i in 1..=10 {
            h.push(make_entry(&format!("s{i}"), Some("local")));
        }
        assert_eq!(h.len(), 10);
        assert!(
            h.entries()[0].tile_deltas.iter().all(|d| d.before.is_none()),
            "Baseline entries[0] must release unreachable `before` tile Arcs"
        );
        assert!(
            h.entries()[1].tile_deltas.iter().all(|d| d.before.is_some()),
            "Reachable entries[1] must retain its `before` tile Arcs"
        );
    }
}
