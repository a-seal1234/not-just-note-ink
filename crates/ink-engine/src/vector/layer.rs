//! Typed `VectorLayerState` (schema v2) with `Arc<VectorStroke>` CoW storage,
//! deterministic `BTreeMap` layout, Host-assigned `VecNum`, pending promotion,
//! and bounded op-log Undo/Redo.

use super::cache::VectorGeometryCache;
use super::widths::StrokeDefaultDynamics;
use super::input::{VectorLayerSummary, VectorStrokeSummaryItem};
use super::runtime::compute_world_bounds;
use super::widths::stroke_world_bounds;
use super::stroke::{
    Bounds, BrushOverrides, TempId, VecNum, VectorCapStyle, VectorJoinStyle, VectorKnot,
    VectorNodeId, VectorStroke,
};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;

/// Default maximum number of op-log entries retained in `VectorLayerState::history`.
pub const DEFAULT_MAX_VECTOR_HISTORY: usize = 100;

#[inline]
const fn default_next_vec_num() -> VecNum {
    1
}

/// Custom deserializer for `Option<Option<T>>`:
/// - Missing field in JSON (handled by `#[serde(default)]`) -> `None`
/// - Explicit `null` in JSON -> `Some(None)`
/// - Explicit value `v` in JSON -> `Some(Some(v))`
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Partial style/metadata patch for `VectorOp::Patch` (collab-friendly delta payload).
///
/// For nullable fields (`Option<Option<T>>`):
/// - `None`: field omitted / unchanged
/// - `Some(None)`: explicitly cleared to `null`
/// - `Some(Some(v))`: updated to `v`
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStrokePatch {
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub name: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_id: Option<Option<VectorNodeId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub fill_color: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cap_style: Option<VectorCapStyle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_style: Option<VectorJoinStyle>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub miter_limit: Option<Option<f32>>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub brush_id: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub brush_overrides: Option<Option<BrushOverrides>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorOrderMove {
    pub vec_num: VecNum,
    pub from_index: usize,
    pub to_index: usize,
}

/// Append-only op-log entry for Undo/Redo.
/// Stores both `before` and `after` (or `Arc<VectorStroke>` snapshot on `Add`/`Delete`)
/// so undo/redo is symmetric and O(1) without deep-cloning knots.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum VectorOp {
    Add {
        vec_num: VecNum,
        order_index: usize,
        snapshot: Arc<VectorStroke>,
    },
    Patch {
        vec_num: VecNum,
        before: VectorStrokePatch,
        after: VectorStrokePatch,
        prev_rev: u64,
        next_rev: u64,
    },
    Transform {
        vec_num: VecNum,
        before: [f64; 6],
        after: [f64; 6],
        prev_rev: u64,
        next_rev: u64,
    },
    /// Updates `knots`, `closed`, and recomputed world-space `bounds` (Pen tool edits).
    Geometry {
        vec_num: VecNum,
        before_knots: Arc<Vec<VectorKnot>>,
        after_knots: Arc<Vec<VectorKnot>>,
        before_closed: bool,
        after_closed: bool,
        before_bounds: Bounds,
        after_bounds: Bounds,
        prev_rev: u64,
        next_rev: u64,
    },
    Reorder {
        moves: Vec<VectorOrderMove>,
    },
    /// Hard-removed from `strokes` + `order` immediately; snapshot lives here until evicted.
    /// Evicting this op permanently drops the stroke WITHOUT reusing `vec_num`.
    Delete {
        vec_num: VecNum,
        order_index: usize,
        snapshot: Arc<VectorStroke>,
    },
    /// Layer-wide brush swap (non-destructive). Records before/after hash + defaults so
    /// undo/redo restores the previous brush and invalidates cached geometry via
    /// `layer_brush_rev`.
    SetLayerBrush {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_defaults: Option<StrokeDefaultDynamics>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_defaults: Option<StrokeDefaultDynamics>,
    },
}

impl VectorOp {
    pub fn kind(&self) -> VectorOpKind {
        match self {
            Self::Add { .. } => VectorOpKind::Add,
            Self::Patch { .. } => VectorOpKind::Patch,
            Self::Transform { .. } => VectorOpKind::Transform,
            Self::Geometry { .. } => VectorOpKind::Geometry,
            Self::Reorder { .. } => VectorOpKind::Reorder,
            Self::Delete { .. } => VectorOpKind::Delete,
            Self::SetLayerBrush { .. } => VectorOpKind::SetLayerBrush,
        }
    }

    fn max_vec_num(&self) -> VecNum {
        match self {
            Self::Add { vec_num, .. }
            | Self::Patch { vec_num, .. }
            | Self::Transform { vec_num, .. }
            | Self::Geometry { vec_num, .. }
            | Self::Delete { vec_num, .. } => *vec_num,
            Self::Reorder { moves } => moves.iter().map(|m| m.vec_num).max().unwrap_or(0),
            Self::SetLayerBrush { .. } => 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VectorOpKind {
    Add,
    Patch,
    Transform,
    Geometry,
    Reorder,
    Delete,
    SetLayerBrush,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingPromoteError {
    MissingTempId(TempId),
    DuplicateVecNum(VecNum),
    InvalidVecNum(VecNum),
}

/// Runtime-only spatial index placeholder (`#[serde(skip)]`).
#[derive(Debug, Default)]
pub struct VectorSpatialIndex {
    pub dirty: bool,
    // Phase 2: R-tree / BVH keyed by `VecNum` using world-space `Bounds`.
}

/// On-disk wire representation of `VectorLayerState` (schema v2) used for deserialization.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorLayerStateWire {
    #[serde(default = "default_next_vec_num")]
    pub next_vec_num: VecNum,
    #[serde(default)]
    pub strokes: BTreeMap<VecNum, Arc<VectorStroke>>,
    #[serde(default)]
    pub order: Vec<VecNum>,
    #[serde(default)]
    pub history: VecDeque<VectorOp>,
    /// Phase C: content hash of the layer's active brush snapshot (persists across
    /// save/reload). `None` for legacy files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_brush_hash: Option<String>,
}

/// Borrowed serialization helper so `Serialize` never clones `strokes`, `order`, or `history`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VectorLayerStateRef<'a> {
    next_vec_num: VecNum,
    strokes: &'a BTreeMap<VecNum, Arc<VectorStroke>>,
    order: &'a [VecNum],
    history: &'a VecDeque<VectorOp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    layer_brush_hash: &'a Option<String>,
}

/// Source of truth for a single Vector Layer inside `ink-engine` (schema v2).
#[derive(Debug, Deserialize)]
#[serde(from = "VectorLayerStateWire")]
pub struct VectorLayerState {
    // --- Persisted ---
    pub next_vec_num: VecNum,
    pub strokes: BTreeMap<VecNum, Arc<VectorStroke>>,
    pub order: Vec<VecNum>,
    pub history: VecDeque<VectorOp>,
    /// Phase C persisted layer-level brush content hash (brush swap for the whole layer).
    pub layer_brush_hash: Option<String>,

    // --- Runtime-only (never serialized to `.ink`/`.noteink`/OPFS) ---
    pub pending_strokes: HashMap<TempId, VectorStroke>,
    pub pending_order: Vec<TempId>,
    pub spatial_index: VectorSpatialIndex,
    pub mesh_dirty: bool,
    pub redo_stack: VecDeque<VectorOp>,
    pub max_history_len: usize,
    /// Bumped whenever the layer's brush defaults change -> invalidates cached geometry.
    pub layer_brush_rev: u64,
    /// Per-stroke RAM geometry cache keyed by `(stroke.rev, layer_brush_rev)`.
    pub geometry_cache: VectorGeometryCache,
    /// Active brush width defaults used to evaluate non-baked strokes in this layer.
    pub layer_brush_defaults: Option<std::sync::Arc<StrokeDefaultDynamics>>,
}

impl Default for VectorLayerState {
    fn default() -> Self {
        Self {
            next_vec_num: 1,
            strokes: BTreeMap::new(),
            order: Vec::new(),
            history: VecDeque::new(),
            layer_brush_hash: None,
            pending_strokes: HashMap::new(),
            pending_order: Vec::new(),
            spatial_index: VectorSpatialIndex { dirty: true },
            mesh_dirty: true,
            redo_stack: VecDeque::new(),
            max_history_len: DEFAULT_MAX_VECTOR_HISTORY,
            layer_brush_rev: 0,
            geometry_cache: VectorGeometryCache::new(),
            layer_brush_defaults: None,
        }
    }
}

impl PartialEq for VectorLayerState {
    fn eq(&self, other: &Self) -> bool {
        self.next_vec_num == other.next_vec_num
            && self.strokes == other.strokes
            && self.order == other.order
            && self.history == other.history
    }
}

/// CoW clone: clones `Arc` pointers in O(N) without copying knot arrays, and resets
/// runtime caches so the snapshot stays clean and lightweight.
impl Clone for VectorLayerState {
    fn clone(&self) -> Self {
        Self {
            next_vec_num: self.next_vec_num,
            strokes: self.strokes.clone(),
            order: self.order.clone(),
            history: self.history.clone(),
            layer_brush_hash: self.layer_brush_hash.clone(),
            pending_strokes: HashMap::new(),
            pending_order: Vec::new(),
            spatial_index: VectorSpatialIndex { dirty: true },
            mesh_dirty: true,
            redo_stack: VecDeque::new(),
            max_history_len: self.max_history_len,
            layer_brush_rev: self.layer_brush_rev,
            geometry_cache: VectorGeometryCache::new(),
            layer_brush_defaults: self.layer_brush_defaults.clone(),
        }
    }
}

impl Serialize for VectorLayerState {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let view = VectorLayerStateRef {
            next_vec_num: self.next_vec_num,
            strokes: &self.strokes,
            order: &self.order,
            history: &self.history,
            layer_brush_hash: &self.layer_brush_hash,
        };
        view.serialize(serializer)
    }
}

impl From<VectorLayerStateWire> for VectorLayerState {
    fn from(w: VectorLayerStateWire) -> Self {
        let max_in_strokes = w.strokes.keys().copied().max().unwrap_or(0);
        let max_in_history = w
            .history
            .iter()
            .map(VectorOp::max_vec_num)
            .max()
            .unwrap_or(0);
        let max_seen = max_in_strokes.max(max_in_history);
        let next_vec_num = w.next_vec_num.max(max_seen.saturating_add(1)).max(1);

        // Sanitize `order`: drop duplicates and dangling vec_nums not present in `strokes`.
        let mut seen = HashSet::with_capacity(w.order.len());
        let mut order = Vec::with_capacity(w.order.len());
        for num in w.order {
            if w.strokes.contains_key(&num) && seen.insert(num) {
                order.push(num);
            }
        }
        // Any stroke present in `strokes` but missing from `order` is appended in deterministic order.
        for &num in w.strokes.keys() {
            if seen.insert(num) {
                order.push(num);
            }
        }

        let mut history = w.history;
        while history.len() > DEFAULT_MAX_VECTOR_HISTORY {
            history.pop_front();
        }

        Self {
            next_vec_num,
            strokes: w.strokes,
            order,
            history,
            layer_brush_hash: w.layer_brush_hash.filter(|h| !h.is_empty()),
            pending_strokes: HashMap::new(),
            pending_order: Vec::new(),
            spatial_index: VectorSpatialIndex { dirty: true },
            mesh_dirty: true,
            redo_stack: VecDeque::new(),
            max_history_len: DEFAULT_MAX_VECTOR_HISTORY,
            layer_brush_rev: 0,
            geometry_cache: VectorGeometryCache::new(),
            layer_brush_defaults: None,
        }
    }
}

impl VectorLayerState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_max_history(max_history_len: usize) -> Self {
        Self {
            max_history_len,
            ..Self::default()
        }
    }

    /// Sets the layer's persisted brush content hash and bumps `layer_brush_rev` so the
    /// geometry cache re-evaluates non-baked strokes against the new brush defaults.
    pub fn set_layer_brush_hash(&mut self, hash: Option<String>) {
        let normalized = hash.filter(|h| !h.is_empty());
        if self.layer_brush_hash != normalized {
            self.layer_brush_hash = normalized;
            self.bump_layer_brush_rev();
        }
    }

    /// Allocates the next monotonic `VecNum` (never reused).
    pub fn allocate_vec_num(&mut self) -> VecNum {
        let num = self.next_vec_num.max(1);
        self.next_vec_num = num.saturating_add(1);
        num
    }

    /// Stores a stroke temporarily while waiting for the Host to assign a `VecNum`.
    pub fn add_pending(&mut self, temp_id: TempId, stroke: VectorStroke) {
        if !self.pending_strokes.contains_key(&temp_id) {
            self.pending_order.push(temp_id.clone());
        }
        self.pending_strokes.insert(temp_id, stroke);
        self.mesh_dirty = true;
    }

    /// Atomically promotes a pending stroke (`temp_id`) into `strokes` + `order` using
    /// the Host-assigned `vec_num`. Records `VectorOp::Add` and clears redo stack.
    pub fn promote_pending(
        &mut self,
        temp_id: &str,
        vec_num: VecNum,
    ) -> Result<Arc<VectorStroke>, PendingPromoteError> {
        if vec_num == 0 {
            return Err(PendingPromoteError::InvalidVecNum(vec_num));
        }
        if self.strokes.contains_key(&vec_num) {
            return Err(PendingPromoteError::DuplicateVecNum(vec_num));
        }
        let mut stroke = self
            .pending_strokes
            .remove(temp_id)
            .ok_or_else(|| PendingPromoteError::MissingTempId(temp_id.to_string()))?;
        self.pending_order.retain(|id| id != temp_id);

        stroke.vec_num = vec_num;
        if vec_num >= self.next_vec_num {
            self.next_vec_num = vec_num.saturating_add(1);
        }

        let arc = Arc::new(stroke);
        let order_index = self.order.len();
        self.strokes.insert(vec_num, Arc::clone(&arc));
        self.order.push(vec_num);
        self.push_op(VectorOp::Add {
            vec_num,
            order_index,
            snapshot: Arc::clone(&arc),
        });
        self.mark_dirty();
        Ok(arc)
    }

    /// Inserts a committed stroke directly (local / Host path) with a fresh `VecNum`.
    pub fn insert_stroke(&mut self, mut stroke: VectorStroke) -> VecNum {
        let vec_num = self.allocate_vec_num();
        stroke.vec_num = vec_num;
        let arc = Arc::new(stroke);
        let order_index = self.order.len();
        self.strokes.insert(vec_num, Arc::clone(&arc));
        self.order.push(vec_num);
        self.push_op(VectorOp::Add {
            vec_num,
            order_index,
            snapshot: arc,
        });
        self.mark_dirty();
        vec_num
    }

    /// Bulk-inserts strokes (e.g. SVG import / collab hydrate), allocating fresh `VecNum`s
    /// for any stroke whose `vec_num == 0`.
    pub fn add_strokes(&mut self, incoming: Vec<VectorStroke>) -> Vec<VecNum> {
        let mut assigned = Vec::with_capacity(incoming.len());
        for mut stroke in incoming {
            let num = if stroke.vec_num == 0 || self.strokes.contains_key(&stroke.vec_num) {
                self.allocate_vec_num()
            } else {
                if stroke.vec_num >= self.next_vec_num {
                    self.next_vec_num = stroke.vec_num.saturating_add(1);
                }
                stroke.vec_num
            };
            stroke.vec_num = num;
            let arc = Arc::new(stroke);
            let order_index = self.order.len();
            self.strokes.insert(num, Arc::clone(&arc));
            self.order.push(num);
            self.push_op(VectorOp::Add {
                vec_num: num,
                order_index,
                snapshot: arc,
            });
            assigned.push(num);
        }
        if !assigned.is_empty() {
            self.mark_dirty();
        }
        assigned
    }

    /// Applies a partial style/metadata patch and records `VectorOp::Patch`.
    pub fn patch_stroke(&mut self, vec_num: VecNum, patch: VectorStrokePatch) -> Option<u64> {
        let stroke_arc = self.strokes.get_mut(&vec_num)?;
        let before = capture_inverse_patch(stroke_arc, &patch);
        let prev_rev = stroke_arc.rev;
        let next_rev = prev_rev.saturating_add(1);
        let s = Arc::make_mut(stroke_arc);
        apply_patch(s, &patch);
        s.rev = next_rev;
        self.push_op(VectorOp::Patch {
            vec_num,
            before,
            after: patch,
            prev_rev,
            next_rev,
        });
        self.mark_dirty();
        Some(next_rev)
    }

    /// Updates a stroke's 2D affine `transform` and recomputed world-space `bounds`.
    pub fn transform_stroke(
        &mut self,
        vec_num: VecNum,
        after: [f64; 6],
        after_bounds: Bounds,
    ) -> Option<u64> {
        let stroke_arc = self.strokes.get_mut(&vec_num)?;
        let before = stroke_arc.transform;
        let prev_rev = stroke_arc.rev;
        let next_rev = prev_rev.saturating_add(1);
        let s = Arc::make_mut(stroke_arc);
        s.transform = after;
        s.bounds = after_bounds;
        s.rev = next_rev;
        self.push_op(VectorOp::Transform {
            vec_num,
            before,
            after,
            prev_rev,
            next_rev,
        });
        self.mark_dirty();
        Some(next_rev)
    }

    /// Updates `knots`, `closed`, and recomputed world-space `bounds` (Pen tool edits).
    pub fn update_geometry(
        &mut self,
        vec_num: VecNum,
        knots: Vec<VectorKnot>,
        closed: bool,
        after_bounds: Bounds,
    ) -> Option<u64> {
        let stroke_arc = self.strokes.get_mut(&vec_num)?;
        let before_knots = Arc::new(stroke_arc.knots.clone());
        let after_knots = Arc::new(knots.clone());
        let before_closed = stroke_arc.closed;
        let before_bounds = stroke_arc.bounds;
        let prev_rev = stroke_arc.rev;
        let next_rev = prev_rev.saturating_add(1);
        let s = Arc::make_mut(stroke_arc);
        s.knots = knots;
        s.closed = closed;
        s.bounds = after_bounds;
        s.rev = next_rev;
        self.push_op(VectorOp::Geometry {
            vec_num,
            before_knots,
            after_knots,
            before_closed,
            after_closed: closed,
            before_bounds,
            after_bounds,
            prev_rev,
            next_rev,
        });
        self.mark_dirty();
        Some(next_rev)
    }

    /// Lightweight per-layer summary without `knots` for Vector Object View / Selection UI.
    pub fn summary(&self) -> VectorLayerSummary {
        let items = self
            .order
            .iter()
            .filter_map(|num| {
                let s = self.strokes.get(num)?;
                Some(VectorStrokeSummaryItem {
                    vec_num: s.vec_num,
                    name: s.name.clone(),
                    parent_id: s.parent_id.clone(),
                    visible: s.visible,
                    locked: s.locked,
                    tool: s.tool,
                    color: s.color.clone(),
                    fill_color: s.fill_color.clone(),
                    base_width: s.base_width,
                    opacity: s.opacity,
                    closed: s.closed,
                    bounds: s.bounds,
                    rev: s.rev,
                })
            })
            .collect();
        VectorLayerSummary {
            next_vec_num: self.next_vec_num,
            order: self.order.clone(),
            items,
            can_undo: !self.history.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    /// Hard-deletes a stroke from `strokes` + `order`, keeping an `Arc` snapshot inside
    /// `VectorOp::Delete` until it is evicted from `history`. Never reuses `vec_num`.
    pub fn delete_stroke(&mut self, vec_num: VecNum) -> Option<Arc<VectorStroke>> {
        let order_index = self.order.iter().position(|&n| n == vec_num)?;
        let snapshot = self.strokes.remove(&vec_num)?;
        self.order.remove(order_index);
        self.geometry_cache.remove(vec_num);
        self.push_op(VectorOp::Delete {
            vec_num,
            order_index,
            snapshot: Arc::clone(&snapshot),
        });
        self.mark_dirty();
        Some(snapshot)
    }

    /// Restores strokes hard-deleted during an in-progress eraser drag: for each `vec_num`,
    /// the most recent matching `VectorOp::Delete` snapshot is reinserted into `strokes`
    /// and `order` (at its recorded position), and that Delete op is removed from `history`
    /// so the cancelled drag leaves no ghost undo entry. Returns the number restored.
    pub fn cancel_erased(&mut self, erased: &[VecNum]) -> usize {
        // Each Delete op recorded `order_index` in the order state at deletion time, so
        // restoring in reverse deletion order reconstructs the original positions.
        let mut restores: Vec<(usize, VecNum, usize, Arc<VectorStroke>)> = Vec::new();
        for &vec_num in erased {
            if self.strokes.contains_key(&vec_num) {
                continue;
            }
            let found = self
                .history
                .iter()
                .enumerate()
                .rev()
                .find_map(|(pos, op)| match op {
                    VectorOp::Delete {
                        vec_num: v,
                        order_index,
                        snapshot,
                    } if *v == vec_num => Some((pos, vec_num, *order_index, Arc::clone(snapshot))),
                    _ => None,
                });
            if let Some(found) = found {
                restores.push(found);
            }
        }
        restores.sort_by(|a, b| b.0.cmp(&a.0));
        // Remove ops from the back so earlier indices stay valid.
        restores.dedup_by_key(|r| r.0);
        let mut removed_positions: Vec<usize> = restores.iter().map(|r| r.0).collect();
        removed_positions.sort_unstable();
        for &pos in removed_positions.iter().rev() {
            self.history.remove(pos);
        }
        let mut restored = 0usize;
        for (_, vec_num, order_index, snapshot) in restores {
            self.strokes.insert(vec_num, snapshot);
            let idx = order_index.min(self.order.len());
            self.order.insert(idx, vec_num);
            restored += 1;
        }
        if restored > 0 {
            self.mark_dirty();
        }
        restored
    }

    /// Moves a stroke in `order` without modifying `strokes` data.
    pub fn reorder_stroke(&mut self, vec_num: VecNum, to_index: usize) -> bool {
        let Some(from_index) = self.order.iter().position(|&n| n == vec_num) else {
            return false;
        };
        let clamped_to = to_index.min(self.order.len().saturating_sub(1));
        if from_index == clamped_to {
            return false;
        }
        let item = self.order.remove(from_index);
        self.order.insert(clamped_to, item);
        self.push_op(VectorOp::Reorder {
            moves: vec![VectorOrderMove {
                vec_num,
                from_index,
                to_index: clamped_to,
            }],
        });
        self.mesh_dirty = true;
        true
    }

    /// Appends an op to `history`, clearing `redo_stack` and evicting oldest ops past
    /// `max_history_len` (permanently dropping evicted `Delete` snapshots without reusing `vec_num`).
    pub fn push_op(&mut self, op: VectorOp) {
        self.redo_stack.clear();
        if self.max_history_len == 0 {
            return;
        }
        self.history.push_back(op);
        while self.history.len() > self.max_history_len {
            self.history.pop_front();
        }
    }

    /// Undoes the most recent op in `history` and pushes it onto `redo_stack`.
    pub fn undo(&mut self) -> Option<VectorOpKind> {
        let op = self.history.pop_back()?;
        let kind = op.kind();
        let brush_defaults = self.brush_defaults();
        match &op {
            VectorOp::Add { vec_num, .. } => {
                self.strokes.remove(vec_num);
                self.order.retain(|n| n != vec_num);
                self.geometry_cache.remove(*vec_num);
            }
            VectorOp::Delete {
                vec_num,
                order_index,
                snapshot,
            } => {
                self.strokes.insert(*vec_num, Arc::clone(snapshot));
                let idx = (*order_index).min(self.order.len());
                self.order.insert(idx, *vec_num);
            }
            VectorOp::Patch {
                vec_num,
                before,
                prev_rev,
                ..
            } => {
                if let Some(stroke_arc) = self.strokes.get_mut(vec_num) {
                    let s = Arc::make_mut(stroke_arc);
                    apply_patch(s, before);
                    s.rev = *prev_rev;
                }
            }
            VectorOp::Transform {
                vec_num,
                before,
                prev_rev,
                ..
            } => {
                if let Some(stroke_arc) = self.strokes.get_mut(vec_num) {
                    let s = Arc::make_mut(stroke_arc);
                    s.transform = *before;
                    // Recompute bounds from the restored transform + knots via evaluated widths
                    // (baked strokes use knot.width; non-baked derive pressure/taper).
                    s.bounds = if s.baked_widths {
                        compute_world_bounds(&s.knots, &s.transform, s.base_width)
                    } else {
                        stroke_world_bounds(s, &brush_defaults)
                    };
                    s.rev = *prev_rev;
                }
            }
            VectorOp::Geometry {
                vec_num,
                before_knots,
                before_closed,
                before_bounds,
                prev_rev,
                ..
            } => {
                if let Some(stroke_arc) = self.strokes.get_mut(vec_num) {
                    let s = Arc::make_mut(stroke_arc);
                    s.knots = (**before_knots).clone();
                    s.closed = *before_closed;
                    s.bounds = *before_bounds;
                    s.rev = *prev_rev;
                }
            }
            VectorOp::Reorder { moves } => {
                for m in moves.iter().rev() {
                    if let Some(pos) = self.order.iter().position(|&n| n == m.vec_num) {
                        let item = self.order.remove(pos);
                        let target = m.from_index.min(self.order.len());
                        self.order.insert(target, item);
                    }
                }
            }
            VectorOp::SetLayerBrush { before_hash, before_defaults, .. } => {
                self.layer_brush_hash = before_hash.clone();
                self.layer_brush_defaults = before_defaults.clone().map(std::sync::Arc::new);
                self.bump_layer_brush_rev();
            }
        }
        self.redo_stack.push_back(op);
        self.mark_dirty();
        Some(kind)
    }

    /// Redoes the most recently undone op from `redo_stack`.
    pub fn redo(&mut self) -> Option<VectorOpKind> {
        let op = self.redo_stack.pop_back()?;
        let kind = op.kind();
        let brush_defaults = self.brush_defaults();
        match &op {
            VectorOp::Add {
                vec_num,
                order_index,
                snapshot,
            } => {
                self.strokes.insert(*vec_num, Arc::clone(snapshot));
                let idx = (*order_index).min(self.order.len());
                self.order.insert(idx, *vec_num);
            }
            VectorOp::Delete { vec_num, .. } => {
                self.strokes.remove(vec_num);
                self.order.retain(|n| n != vec_num);
                self.geometry_cache.remove(*vec_num);
            }
            VectorOp::Patch {
                vec_num,
                after,
                next_rev,
                ..
            } => {
                if let Some(stroke_arc) = self.strokes.get_mut(vec_num) {
                    let s = Arc::make_mut(stroke_arc);
                    apply_patch(s, after);
                    s.rev = *next_rev;
                }
            }
            VectorOp::Transform {
                vec_num,
                after,
                next_rev,
                ..
            } => {
                if let Some(stroke_arc) = self.strokes.get_mut(vec_num) {
                    let s = Arc::make_mut(stroke_arc);
                    s.transform = *after;
                    // Recompute bounds from the applied transform + knots via evaluated widths.
                    s.bounds = if s.baked_widths {
                        compute_world_bounds(&s.knots, &s.transform, s.base_width)
                    } else {
                        stroke_world_bounds(s, &brush_defaults)
                    };
                    s.rev = *next_rev;
                }
            }
            VectorOp::Geometry {
                vec_num,
                after_knots,
                after_closed,
                after_bounds,
                next_rev,
                ..
            } => {
                if let Some(stroke_arc) = self.strokes.get_mut(vec_num) {
                    let s = Arc::make_mut(stroke_arc);
                    s.knots = (**after_knots).clone();
                    s.closed = *after_closed;
                    s.bounds = *after_bounds;
                    s.rev = *next_rev;
                }
            }
            VectorOp::Reorder { moves } => {
                for m in moves {
                    if let Some(pos) = self.order.iter().position(|&n| n == m.vec_num) {
                        let item = self.order.remove(pos);
                        let target = m.to_index.min(self.order.len());
                        self.order.insert(target, item);
                    }
                }
            }
            VectorOp::SetLayerBrush { after_hash, after_defaults, .. } => {
                self.layer_brush_hash = after_hash.clone();
                self.layer_brush_defaults = after_defaults.clone().map(std::sync::Arc::new);
                self.bump_layer_brush_rev();
            }
        }
        self.history.push_back(op);
        self.mark_dirty();
        Some(kind)
    }

    /// Returns the layer's current brush width defaults (or neutral defaults).
    pub fn brush_defaults(&self) -> StrokeDefaultDynamics {
        self.layer_brush_defaults
            .as_deref()
            .cloned()
            .unwrap_or_default()
    }

    /// Replaces the layer's brush width defaults and bumps `layer_brush_rev` (invalidating
    /// every cached stroke geometry).
    pub fn set_layer_brush_defaults(&mut self, defaults: StrokeDefaultDynamics) {
        if self
            .layer_brush_defaults
            .as_deref()
            .is_some_and(|cur| *cur == defaults)
        {
            return;
        }
        self.layer_brush_defaults = Some(std::sync::Arc::new(defaults));
        self.bump_layer_brush_rev();
    }

    /// D2.1: Layer-wide brush swap with undo/redo support. Captures `before_hash` /
    /// `before_defaults`, applies the new hash + defaults, records `VectorOp::SetLayerBrush`
    /// in history (clearing redo), and bumps `layer_brush_rev` so cached geometry misses.
    /// Returns the new `layer_brush_rev`.
    pub fn set_layer_brush(
        &mut self,
        hash: Option<String>,
        defaults: Option<StrokeDefaultDynamics>,
    ) -> u64 {
        let before_hash = self.layer_brush_hash.clone();
        let before_defaults = self.layer_brush_defaults.as_deref().cloned();
        self.layer_brush_hash = hash.filter(|h| !h.is_empty());
        self.layer_brush_defaults = defaults.map(std::sync::Arc::new);
        self.push_op(VectorOp::SetLayerBrush {
            before_hash,
            after_hash: self.layer_brush_hash.clone(),
            before_defaults,
            after_defaults: self.layer_brush_defaults.as_deref().cloned(),
        });
        self.bump_layer_brush_rev();
        self.layer_brush_rev
    }

    /// Bumps the layer-wide brush-defaults revision, invalidating every cached stroke's
    /// evaluated geometry (widths/bounds/paths) at the next access.
    pub fn bump_layer_brush_rev(&mut self) {
        self.layer_brush_rev = self.layer_brush_rev.wrapping_add(1);
        self.mark_dirty();
    }

    #[inline]
    fn mark_dirty(&mut self) {
        self.spatial_index.dirty = true;
        self.mesh_dirty = true;
    }
}

fn capture_inverse_patch(stroke: &VectorStroke, patch: &VectorStrokePatch) -> VectorStrokePatch {
    VectorStrokePatch {
        name: patch.name.as_ref().map(|_| stroke.name.clone()),
        parent_id: patch.parent_id.as_ref().map(|_| stroke.parent_id.clone()),
        visible: patch.visible.map(|_| stroke.visible),
        locked: patch.locked.map(|_| stroke.locked),
        color: patch.color.as_ref().map(|_| stroke.color.clone()),
        fill_color: patch.fill_color.as_ref().map(|_| stroke.fill_color.clone()),
        base_width: patch.base_width.map(|_| stroke.base_width),
        opacity: patch.opacity.map(|_| stroke.opacity),
        cap_style: patch.cap_style.map(|_| stroke.cap_style),
        join_style: patch.join_style.map(|_| stroke.join_style),
        miter_limit: patch.miter_limit.as_ref().map(|_| stroke.miter_limit),
        brush_id: patch.brush_id.as_ref().map(|_| stroke.brush_id.clone()),
        brush_overrides: patch
            .brush_overrides
            .as_ref()
            .map(|_| stroke.brush_overrides.clone()),
    }
}

fn apply_patch(stroke: &mut VectorStroke, patch: &VectorStrokePatch) {
    if let Some(v) = &patch.name {
        stroke.name = v.clone();
    }
    if let Some(v) = &patch.parent_id {
        stroke.parent_id = v.clone();
    }
    if let Some(v) = patch.visible {
        stroke.visible = v;
    }
    if let Some(v) = patch.locked {
        stroke.locked = v;
    }
    if let Some(v) = &patch.color {
        stroke.color = v.clone();
    }
    if let Some(v) = &patch.fill_color {
        stroke.fill_color = v.clone();
    }
    if let Some(v) = patch.base_width {
        stroke.base_width = v;
    }
    if let Some(v) = patch.opacity {
        stroke.opacity = v;
    }
    if let Some(v) = patch.cap_style {
        stroke.cap_style = v;
    }
    if let Some(v) = patch.join_style {
        stroke.join_style = v;
    }
    if let Some(v) = &patch.miter_limit {
        stroke.miter_limit = *v;
    }
    if let Some(v) = &patch.brush_id {
        stroke.brush_id = v.clone();
    }
    if let Some(v) = &patch.brush_overrides {
        stroke.brush_overrides = v.clone();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vector::stroke::{identity_transform, Bounds, VectorKnot, VectorTool};

    fn sample_stroke(color: &str) -> VectorStroke {
        VectorStroke {
            vec_num: 0,
            layer_id: "layer-1".to_string(),
            parent_id: None,
            name: Some("Ink".to_string()),
            visible: true,
            locked: false,
            tool: VectorTool::Brush,
            curve_type: Default::default(),
            closed: false,
            color: color.to_string(),
            fill_color: None,
            base_width: 4.0,
            opacity: 1.0,
            cap_style: Default::default(),
            join_style: Default::default(),
            miter_limit: Some(4.0),
            brush_id: Some("g-pen".to_string()),
            brush_hash: None,
            asset_hash: None,
            active_mask_hash: None,
            brush_overrides: None,
            seed: Some(42),
            draw_zoom: None,
            baked_widths: true,
            knots: vec![VectorKnot {
                x: 10.0,
                y: 20.0,
                pressure: 0.8,
                width: 3.2,
                timestamp: 100.0,
                angle: None,
                handle_in: None,
                handle_out: None,
                handle_type: None,
                tilt_x: Some(0.1),
                tilt_y: None,
                twist: None,

                velocity: None,
            }],
            transform: identity_transform(),
            bounds: Bounds {
                min_x: 10.0,
                min_y: 20.0,
                max_x: 10.0,
                max_y: 20.0,
            },
            rev: 0,
        }
    }

    #[test]
    fn default_starts_at_one_with_dirty_flags() {
        let state = VectorLayerState::default();
        assert_eq!(state.next_vec_num, 1);
        assert!(state.mesh_dirty);
        assert!(state.spatial_index.dirty);
        assert!(state.strokes.is_empty());
        assert!(state.order.is_empty());
    }

    #[test]
    fn svg_fill_only_stroke_deserializes_with_defaults() {
        let json = r##"{
            "closed": true,
            "fillColor": "#ff0000",
            "knots": [{ "x": 1.0, "y": 2.0 }]
        }"##;
        let stroke: VectorStroke = serde_json::from_str(json).unwrap();
        assert!(stroke.closed);
        assert_eq!(stroke.fill_color.as_deref(), Some("#ff0000"));
        assert_eq!(stroke.color, "");
        assert_eq!(stroke.base_width, 0.0);
        assert!(stroke.visible);
        assert_eq!(stroke.opacity, 1.0);
        assert_eq!(stroke.transform, identity_transform());
        assert_eq!(stroke.knots[0].pressure, 0.0);
        assert_eq!(stroke.knots[0].width, 0.0);
        assert_eq!(stroke.knots[0].timestamp, 0.0);
    }

    #[test]
    fn patch_distinguishes_missing_key_from_explicit_null() {
        let json = r#"{
            "fillColor": null,
            "name": "Renamed"
        }"#;
        let patch: VectorStrokePatch = serde_json::from_str(json).unwrap();
        assert_eq!(patch.fill_color, Some(None)); // explicitly cleared
        assert_eq!(patch.name, Some(Some("Renamed".to_string())));
        assert_eq!(patch.brush_id, None); // omitted / unchanged
        assert_eq!(patch.miter_limit, None);
    }

    #[test]
    fn wire_deser_scans_history_and_sanitizes_order() {
        let json = r##"{
            "nextVecNum": 1,
            "strokes": {
                "2": { "color": "#000", "knots": [] },
                "5": { "color": "#111", "knots": [] }
            },
            "order": [99, 5, 5, 2, 123],
            "history": [
                {
                    "op": "delete",
                    "vecNum": 12,
                    "orderIndex": 0,
                    "snapshot": { "vecNum": 12, "color": "#222", "knots": [] }
                }
            ]
        }"##;
        let state: VectorLayerState = serde_json::from_str(json).unwrap();
        assert_eq!(state.next_vec_num, 13); // scanned from history delete vecNum 12
        assert_eq!(state.order, vec![5, 2]); // dropped duplicates & dangling ids
        assert!(state.mesh_dirty);
        assert!(state.spatial_index.dirty);

        // Serializes without cloning via borrowed ref struct and preserves camelCase fields.
        let out = serde_json::to_value(&state).unwrap();
        assert_eq!(out["nextVecNum"], 13);
        assert_eq!(out["order"], serde_json::json!([5, 2]));
        assert_eq!(out["history"][0]["op"], "delete");
        assert_eq!(out["history"][0]["vecNum"], 12);
        assert_eq!(out["history"][0]["orderIndex"], 0);
        assert!(out.get("pendingStrokes").is_none());
        assert!(out.get("spatialIndex").is_none());
        assert!(out.get("meshDirty").is_none());
    }

    #[test]
    fn add_delete_undo_redo_and_eviction_never_reuse_vec_num() {
        let mut state = VectorLayerState::with_max_history(2);
        let v1 = state.insert_stroke(sample_stroke("#000000"));
        let v2 = state.insert_stroke(sample_stroke("#111111"));
        assert_eq!((v1, v2), (1, 2));
        assert_eq!(state.order, vec![1, 2]);

        // Delete v1 -> removed immediately, snapshot kept in history.
        let deleted = state.delete_stroke(v1).unwrap();
        assert_eq!(deleted.vec_num, 1);
        assert!(!state.strokes.contains_key(&1));
        assert_eq!(state.order, vec![2]);

        // Undo delete -> restores v1 at original index 0.
        assert_eq!(state.undo(), Some(VectorOpKind::Delete));
        assert!(state.strokes.contains_key(&1));
        assert_eq!(state.order, vec![1, 2]);

        // Redo delete -> removes v1 again.
        assert_eq!(state.redo(), Some(VectorOpKind::Delete));
        assert!(!state.strokes.contains_key(&1));
        assert_eq!(state.order, vec![2]);

        // Push 2 more ops to evict v1's Delete snapshot from history (max_history_len = 2).
        let v3 = state.insert_stroke(sample_stroke("#222222"));
        let v4 = state.insert_stroke(sample_stroke("#333333"));
        assert_eq!((v3, v4), (3, 4));
        assert_eq!(state.history.len(), 2);
        assert_eq!(state.next_vec_num, 5);
        assert!(!state.strokes.contains_key(&1));
    }

    #[test]
    fn pending_stroke_promotes_atomically_with_host_vec_num() {
        let mut state = VectorLayerState::new();
        state.add_pending("tmp-1".to_string(), sample_stroke("#ff0000"));
        assert!(state.pending_strokes.contains_key("tmp-1"));
        assert_eq!(state.pending_order, vec!["tmp-1"]);
        assert!(state.strokes.is_empty());

        let promoted = state.promote_pending("tmp-1", 7).unwrap();
        assert_eq!(promoted.vec_num, 7);
        assert!(state.pending_strokes.is_empty());
        assert!(state.pending_order.is_empty());
        assert_eq!(state.order, vec![7]);
        assert!(state.strokes.contains_key(&7));
        assert_eq!(state.next_vec_num, 8);
    }

    #[test]
    fn reorder_leaves_stroke_data_intact() {
        let mut state = VectorLayerState::new();
        let v1 = state.insert_stroke(sample_stroke("#111111"));
        let v2 = state.insert_stroke(sample_stroke("#222222"));
        let v3 = state.insert_stroke(sample_stroke("#333333"));
        let v1_ptr = Arc::as_ptr(state.strokes.get(&v1).unwrap());

        assert!(state.reorder_stroke(v1, 2));
        assert_eq!(state.order, vec![v2, v3, v1]);
        assert_eq!(Arc::as_ptr(state.strokes.get(&v1).unwrap()), v1_ptr);

        assert_eq!(state.undo(), Some(VectorOpKind::Reorder));
        assert_eq!(state.order, vec![v1, v2, v3]);
    }

    #[test]
    fn clone_shares_arc_pointers_and_resets_runtime_state() {
        let mut state = VectorLayerState::new();
        let v1 = state.insert_stroke(sample_stroke("#abcdef"));
        state.add_pending("tmp-x".to_string(), sample_stroke("#000000"));
        state.mesh_dirty = false;

        let cloned = state.clone();
        assert!(Arc::ptr_eq(
            state.strokes.get(&v1).unwrap(),
            cloned.strokes.get(&v1).unwrap()
        ));
        assert!(cloned.pending_strokes.is_empty());
        assert!(cloned.pending_order.is_empty());
        assert!(cloned.mesh_dirty);
        assert!(cloned.spatial_index.dirty);
    }

    #[test]
    fn cancel_erased_restores_strokes_and_order_without_ghost_delete_history() {
        let mut state = VectorLayerState::new();
        let a = state.insert_stroke(sample_stroke("#111111"));
        let b = state.insert_stroke(sample_stroke("#222222"));
        let c = state.insert_stroke(sample_stroke("#333333"));
        assert_eq!(state.order, vec![a, b, c]);

        // Erase the middle then the last stroke.
        assert!(state.delete_stroke(b).is_some());
        assert!(state.delete_stroke(c).is_some());
        assert_eq!(state.order, vec![a]);
        assert!(!state.strokes.contains_key(&b));
        assert!(!state.strokes.contains_key(&c));
        let delete_ops_before = state
            .history
            .iter()
            .filter(|op| matches!(op, VectorOp::Delete { vec_num, .. } if *vec_num == b || *vec_num == c))
            .count();
        assert_eq!(delete_ops_before, 2);

        let restored = state.cancel_erased(&[b, c]);
        assert_eq!(restored, 2);
        assert_eq!(state.order, vec![a, b, c]);
        assert!(state.strokes.contains_key(&b));
        assert!(state.strokes.contains_key(&c));
        assert_eq!(
            state
                .history
                .iter()
                .filter(|op| matches!(op, VectorOp::Delete { .. }))
                .count(),
            0,
            "cancelled erase must leave no ghost Delete op in history"
        );
        // Restoring again is a no-op (strokes already present).
        assert_eq!(state.cancel_erased(&[b, c]), 0);
        // Missing vec_num is skipped.
        assert_eq!(state.cancel_erased(&[999]), 0);

        // Undo now pops the latest Add (the last inserted stroke), not a stale Delete.
        assert_eq!(state.undo(), Some(crate::vector::layer::VectorOpKind::Add));
    }
}
