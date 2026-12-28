//! Multi-tab `DocumentManager` keyed by `DocumentId` with instant O(1) tab switching
//! and cooperative L2 LZ4 RAM / L3 Scratch Disk memory budgeting across all open tabs.

use super::doc::Document;
use super::types::{
    CanvasColorMode, CanvasDimensions, CanvasTextureConfig, DocumentId, DocumentMetaSnapshot,
};
use crate::memory::tiered::{
    BudgetDemotionPlan, ExecutedDemotionBatch, ManagedTileSlot, ReadOnlyTileSlot,
};
use crate::memory::{
    EvictionContext, InMemoryScratchBackend, MemoryBudgetConfig, MemoryStats, ScratchBackend,
    TieredMemoryManager, ViewportFrustum,
};
use crate::tiles::{TileKind, TileStorage};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

fn collect_doc_managed_slots<'a>(
    doc_id: &'a str,
    doc: &'a mut Document,
    slots: &mut Vec<ManagedTileSlot<'a>>,
) {
    for layer in &mut doc.layers {
        let lid = layer.meta.id.as_str();
        for (&coord, tile) in &mut layer.grid.tiles {
            slots.push(ManagedTileSlot {
                doc_id,
                layer_id: lid,
                kind: TileKind::Raster,
                coord,
                tile,
                is_history: false,
            });
        }
        for (&coord, tile) in &mut layer.grid.mask_tiles {
            slots.push(ManagedTileSlot {
                doc_id,
                layer_id: lid,
                kind: TileKind::Mask,
                coord,
                tile,
                is_history: false,
            });
        }
        for (&coord, tile) in &mut layer.grid.impasto_tiles {
            slots.push(ManagedTileSlot {
                doc_id,
                layer_id: lid,
                kind: TileKind::ImpastoHeight,
                coord,
                tile,
                is_history: false,
            });
        }
    }

    // Include CoW undo/redo history tiles so shared Arcs are deduplicated accurately
    // and cold undo steps are LZ4-compressed and paged to scratch disk under budget pressure.
    for entry in doc.history.entries_mut() {
        for delta in &mut entry.tile_deltas {
            let lid = delta.layer_id.as_str();
            let kind = delta.kind;
            let coord = delta.coord;
            if let Some(ref mut before) = delta.before {
                slots.push(ManagedTileSlot {
                    doc_id,
                    layer_id: lid,
                    kind,
                    coord,
                    tile: before,
                    is_history: true,
                });
            }
            if let Some(ref mut after) = delta.after {
                slots.push(ManagedTileSlot {
                    doc_id,
                    layer_id: lid,
                    kind,
                    coord,
                    tile: after,
                    is_history: true,
                });
            }
        }
        if let Some(ref mut lt) = entry.layer_tree_delta {
            for (lid, grid) in lt
                .before_grids
                .iter_mut()
                .chain(lt.after_grids.iter_mut())
            {
                let lid = lid.as_str();
                for (&coord, tile) in &mut grid.tiles {
                    slots.push(ManagedTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Raster,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &mut grid.mask_tiles {
                    slots.push(ManagedTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Mask,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &mut grid.impasto_tiles {
                    slots.push(ManagedTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::ImpastoHeight,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
            }
        }
        if let Some(ref mut cr) = entry.canvas_resize_delta {
            for (lid, grid) in cr
                .before_grids
                .iter_mut()
                .chain(cr.after_grids.iter_mut())
            {
                let lid = lid.as_str();
                for (&coord, tile) in &mut grid.tiles {
                    slots.push(ManagedTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Raster,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &mut grid.mask_tiles {
                    slots.push(ManagedTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Mask,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &mut grid.impasto_tiles {
                    slots.push(ManagedTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::ImpastoHeight,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
            }
        }
    }
}

fn collect_doc_readonly_slots<'a>(
    doc_id: &'a str,
    doc: &'a Document,
    slots: &mut Vec<ReadOnlyTileSlot<'a>>,
) {
    for layer in &doc.layers {
        let lid = layer.meta.id.as_str();
        for (&coord, tile) in &layer.grid.tiles {
            slots.push(ReadOnlyTileSlot {
                doc_id,
                layer_id: lid,
                kind: TileKind::Raster,
                coord,
                tile,
                is_history: false,
            });
        }
        for (&coord, tile) in &layer.grid.mask_tiles {
            slots.push(ReadOnlyTileSlot {
                doc_id,
                layer_id: lid,
                kind: TileKind::Mask,
                coord,
                tile,
                is_history: false,
            });
        }
        for (&coord, tile) in &layer.grid.impasto_tiles {
            slots.push(ReadOnlyTileSlot {
                doc_id,
                layer_id: lid,
                kind: TileKind::ImpastoHeight,
                coord,
                tile,
                is_history: false,
            });
        }
    }

    for entry in doc.history.entries() {
        for delta in &entry.tile_deltas {
            let lid = delta.layer_id.as_str();
            let kind = delta.kind;
            let coord = delta.coord;
            if let Some(ref before) = delta.before {
                slots.push(ReadOnlyTileSlot {
                    doc_id,
                    layer_id: lid,
                    kind,
                    coord,
                    tile: before,
                    is_history: true,
                });
            }
            if let Some(ref after) = delta.after {
                slots.push(ReadOnlyTileSlot {
                    doc_id,
                    layer_id: lid,
                    kind,
                    coord,
                    tile: after,
                    is_history: true,
                });
            }
        }
        if let Some(ref lt) = entry.layer_tree_delta {
            for (lid, grid) in lt.before_grids.iter().chain(lt.after_grids.iter()) {
                let lid = lid.as_str();
                for (&coord, tile) in &grid.tiles {
                    slots.push(ReadOnlyTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Raster,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &grid.mask_tiles {
                    slots.push(ReadOnlyTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Mask,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &grid.impasto_tiles {
                    slots.push(ReadOnlyTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::ImpastoHeight,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
            }
        }
        if let Some(ref cr) = entry.canvas_resize_delta {
            for (lid, grid) in cr.before_grids.iter().chain(cr.after_grids.iter()) {
                let lid = lid.as_str();
                for (&coord, tile) in &grid.tiles {
                    slots.push(ReadOnlyTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Raster,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &grid.mask_tiles {
                    slots.push(ReadOnlyTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::Mask,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
                for (&coord, tile) in &grid.impasto_tiles {
                    slots.push(ReadOnlyTileSlot {
                        doc_id,
                        layer_id: lid,
                        kind: TileKind::ImpastoHeight,
                        coord,
                        tile,
                        is_history: true,
                    });
                }
            }
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPurgeOutcome {
    pub lz4_compressed_tiles: usize,
    pub disk_paged_tiles: usize,
    pub freed_bytes: u64,
    pub stats: MemoryStats,
}

/// Central Rust multi-tab document store — single source of truth for all open documents.
pub struct DocumentManager {
    documents: HashMap<DocumentId, Document>,
    active_doc_id: Option<DocumentId>,
    memory: TieredMemoryManager,
    frustum: Option<ViewportFrustum>,
    /// Shared cross-document RGBA8 selection clipboard (for Copy / Cut / Paste).
    pub clipboard: Option<crate::selection::SelectionClipboard>,
}

impl Default for DocumentManager {
    fn default() -> Self {
        Self::new(
            MemoryBudgetConfig::default(),
            Arc::new(InMemoryScratchBackend::new()),
        )
    }
}

impl DocumentManager {
    pub fn new(config: MemoryBudgetConfig, scratch: Arc<dyn ScratchBackend>) -> Self {
        Self {
            documents: HashMap::new(),
            active_doc_id: None,
            memory: TieredMemoryManager::new(config, scratch),
            frustum: None,
            clipboard: None,
        }
    }

    pub fn scratch_backend(&self) -> &Arc<dyn ScratchBackend> {
        self.memory.scratch()
    }

    pub fn scratch_ref(&self) -> &dyn ScratchBackend {
        self.memory.scratch_ref()
    }

    pub fn budget_config(&self) -> MemoryBudgetConfig {
        self.memory.config
    }

    pub fn set_memory_budget(&mut self, config: MemoryBudgetConfig) -> Result<MemoryStats, String> {
        self.memory.set_budget(config);
        for doc in self.documents.values_mut() {
            doc.history.set_max_steps(config.max_history_steps);
        }
        let _ = self.enforce_memory_budget()?;
        Ok(self.memory_stats())
    }

    pub fn set_viewport_frustum(&mut self, frustum: Option<ViewportFrustum>) {
        self.frustum = frustum;
    }

    pub fn active_document_id(&self) -> Option<&str> {
        self.active_doc_id.as_deref()
    }

    pub fn active_document(&self) -> Option<&Document> {
        let id = self.active_doc_id.as_deref()?;
        self.documents.get(id)
    }

    pub fn active_document_mut(&mut self) -> Option<&mut Document> {
        let id = self.active_doc_id.as_deref()?.to_string();
        self.documents.get_mut(&id)
    }

    pub fn get_document(&self, doc_id: &str) -> Option<&Document> {
        self.documents.get(doc_id)
    }

    pub fn get_document_mut(&mut self, doc_id: &str) -> Option<&mut Document> {
        self.documents.get_mut(doc_id)
    }

    pub fn document_ids(&self) -> Vec<DocumentId> {
        self.documents.keys().cloned().collect()
    }

    /// Creates a new blank document tab and activates it immediately.
    #[allow(clippy::too_many_arguments)]
    pub fn create_document(
        &mut self,
        doc_id: impl Into<String>,
        name: impl Into<String>,
        dimensions: CanvasDimensions,
        color_mode: CanvasColorMode,
        background_hex: &str,
        default_tone_frequency: f32,
    ) -> DocumentMetaSnapshot {
        self.create_document_with_texture(
            doc_id,
            name,
            dimensions,
            color_mode,
            background_hex,
            default_tone_frequency,
            None,
        )
    }

    /// Creates a new blank document tab with an optional canvas/paper surface texture overlay.
    #[allow(clippy::too_many_arguments)]
    pub fn create_document_with_texture(
        &mut self,
        doc_id: impl Into<String>,
        name: impl Into<String>,
        dimensions: CanvasDimensions,
        color_mode: CanvasColorMode,
        background_hex: &str,
        default_tone_frequency: f32,
        canvas_texture: Option<CanvasTextureConfig>,
    ) -> DocumentMetaSnapshot {
        let id = doc_id.into();
        let doc = Document::new_blank_with_texture(
            id.clone(),
            name,
            dimensions,
            color_mode,
            background_hex,
            default_tone_frequency,
            canvas_texture,
            self.memory.config.max_history_steps,
        );
        let snap = doc.snapshot_meta();
        self.documents.insert(id.clone(), doc);
        self.switch_document_internal(Some(&id));
        snap
    }

    /// Inserts an already-hydrated document (from `.ink` / `.clip` / `.psd` / crash recovery)
    /// and activates it immediately.
    pub fn insert_and_activate(&mut self, doc: Document) -> DocumentMetaSnapshot {
        let id = doc.id.clone();
        let snap = doc.snapshot_meta();
        self.documents.insert(id.clone(), doc);
        self.switch_document_internal(Some(&id));
        let _ = self.enforce_memory_budget();
        snap
    }

    /// Puts `doc` under `id` without opening it as a tab, so that the compositor can draw a
    /// picture of it. The caller removes it with [`Self::close_document`].
    pub fn insert_detached(&mut self, id: DocumentId, doc: Document) {
        self.documents.insert(id, doc);
    }

    /// Switches the active document tab in O(1) without clearing or re-uploading pixels.
    /// Optionally compresses the previous tab's raw tiles into L2 LZ4 RAM to save memory.
    pub fn switch_document(&mut self, doc_id: &str) -> Result<DocumentMetaSnapshot, String> {
        if !self.documents.contains_key(doc_id) {
            return Err(format!("Document not found: {doc_id}"));
        }
        self.switch_document_internal(Some(doc_id));
        let doc = self
            .documents
            .get_mut(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        doc.touch();
        doc.dirty_for_render = true;
        Ok(doc.snapshot_meta())
    }

    fn switch_document_internal(&mut self, next_id: Option<&str>) {
        let prev_id = self.active_doc_id.clone();
        if let Some(ref pid) = prev_id {
            if Some(pid.as_str()) != next_id && self.memory.config.offload_inactive_tabs {
                // Compress previous tab's raw tiles (including history) into L2 LZ4 RAM in-process
                if let Some(prev_doc) = self.documents.get_mut(pid) {
                    let mut slots = Vec::new();
                    collect_doc_managed_slots(pid.as_str(), prev_doc, &mut slots);
                    let _ = self.memory.compress_all_to_lz4(slots);
                }
            }
        }
        self.active_doc_id = next_id.map(|s| s.to_string());
    }

    /// Closes a document tab, freeing all its tiles and deleting its L3 scratch session.
    pub fn close_document(&mut self, doc_id: &str) -> bool {
        let removed = self.documents.remove(doc_id).is_some();
        if self.active_doc_id.as_deref() == Some(doc_id) {
            self.active_doc_id = self.documents.keys().next().cloned();
        }
        let _ = self.memory.scratch_ref().clear_session(doc_id);
        removed
    }

    /// Computes deduplicated live tiered memory statistics across all open documents, including
    /// active selection masks, lifted floating selection buffers, and the shared selection clipboard.
    pub fn memory_stats(&self) -> MemoryStats {
        let mut refs = Vec::new();
        let mut history_count = 0u64;
        let mut extra_raw_bytes = 0u64;
        for doc in self.documents.values() {
            doc.collect_all_tile_refs(&mut refs);
            history_count += doc.history.len() as u64;
            if let Some(ref sel) = doc.selection {
                refs.extend(sel.tiles.values());
                if let Some(ref fl) = sel.floating {
                    extra_raw_bytes = extra_raw_bytes.saturating_add(fl.rgba.len() as u64);
                    for tile in fl.before_tiles.values().flatten() {
                        refs.push(tile);
                    }
                }
            }
        }
        if let Some(ref clip) = self.clipboard {
            extra_raw_bytes = extra_raw_bytes.saturating_add(clip.rgba.len() as u64);
        }
        let mut stats = self
            .memory
            .compute_stats(refs, history_count, self.documents.len() as u32);
        stats.ram_raw_bytes = stats.ram_raw_bytes.saturating_add(extra_raw_bytes);
        stats.ram_total_bytes = stats.ram_raw_bytes.saturating_add(stats.ram_lz4_bytes);
        stats
    }

    /// RAM held by selection masks, lifted floating selections and the shared clipboard: counted
    /// against the RAM budget (see `memory_stats`) but never demotable by the tiered pager.
    fn non_demotable_ram_bytes(&self) -> u64 {
        let mut seen: HashSet<*const crate::tiles::TileData> = HashSet::new();
        let mut bytes = 0u64;
        for doc in self.documents.values() {
            if let Some(ref sel) = doc.selection {
                for tile in sel.tiles.values() {
                    if seen.insert(std::sync::Arc::as_ptr(tile)) {
                        bytes = bytes.saturating_add(tile.ram_bytes() as u64);
                    }
                }
                if let Some(ref fl) = sel.floating {
                    bytes = bytes.saturating_add(fl.rgba.len() as u64);
                }
            }
        }
        if let Some(ref clip) = self.clipboard {
            bytes = bytes.saturating_add(clip.rgba.len() as u64);
        }
        bytes
    }

    fn build_eviction_context(&self) -> EvictionContext {
        let mut hidden_layers: HashMap<String, HashSet<String>> = HashMap::new();
        for (doc_id, doc) in &self.documents {
            for layer in &doc.layers {
                if !doc.is_layer_effectively_visible(&layer.meta.id) {
                    hidden_layers
                        .entry(doc_id.clone())
                        .or_default()
                        .insert(layer.meta.id.clone());
                }
            }
        }
        let active_layer_id = self
            .active_document()
            .and_then(|d| d.active_layer_id.clone());
        EvictionContext {
            active_doc_id: self.active_doc_id.clone(),
            active_layer_id,
            frustum: self.frustum,
            hidden_layers,
        }
    }

    /// Collects all currently live `PagedToDisk` scratch keys per document session so orphaned
    /// history/overwritten versions can be garbage-collected back into the scratch arena free-list.
    pub fn collect_live_paged_keys(&self) -> HashMap<String, HashSet<(String, i32, i32, u64)>> {
        let mut by_session: HashMap<String, HashSet<(String, i32, i32, u64)>> = HashMap::new();
        let mut refs = Vec::new();
        for (doc_id, doc) in &self.documents {
            by_session.entry(doc_id.clone()).or_default();
            refs.clear();
            doc.collect_all_tile_refs(&mut refs);
            for tile in &refs {
                if let TileStorage::PagedToDisk {
                    session_id,
                    layer_key,
                    tx,
                    ty,
                    ..
                } = &tile.storage
                {
                    by_session
                        .entry(session_id.clone())
                        .or_default()
                        .insert((layer_key.clone(), *tx, *ty, tile.version));
                }
            }
        }
        by_session
    }

    /// Phase 1 (read-only lock): builds an off-lock memory budget demotion plan without mutating
    /// any document state or holding locks during LZ4 compression / scratch disk I/O.
    pub fn plan_memory_budget_demotions(&self) -> Option<BudgetDemotionPlan> {
        self.memory
            .set_pinned_overhead_bytes(self.non_demotable_ram_bytes());
        let ctx = self.build_eviction_context();
        let mut slots = Vec::new();
        for (doc_id, doc) in &self.documents {
            collect_doc_readonly_slots(doc_id.as_str(), doc, &mut slots);
        }
        self.memory.plan_budget_demotions(slots, &ctx)
    }

    /// Proactive idle L2 LZ4 scan (read-only lock): selects up to `max_batch` unshared raw tiles
    /// belonging solely to history, hidden layers, or inactive tabs for off-lock LZ4 compression.
    pub fn plan_idle_lz4_demotions(&self, max_batch: usize) -> Option<BudgetDemotionPlan> {
        let ctx = self.build_eviction_context();
        let mut slots = Vec::new();
        for (doc_id, doc) in &self.documents {
            collect_doc_readonly_slots(doc_id.as_str(), doc, &mut slots);
        }
        self.memory.plan_idle_lz4_demotions(slots, &ctx, max_batch)
    }

    /// Read-lock bookkeeping for an executed off-lock batch (call BEFORE deciding whether to
    /// take the write lock): records LZ4-incompressible tile versions so idle passes stop
    /// re-selecting them, and removes scratch arenas of documents closed while the batch was
    /// writing to disk (`init_session` would otherwise have re-created an orphaned `arena.bin`).
    /// Returns the number of newly recorded incompressible versions.
    pub fn finalize_executed_demotions(&self, batch: &ExecutedDemotionBatch) -> usize {
        let newly = self.memory.note_incompressible(&batch.incompressible_versions);
        for session_id in &batch.disk_sessions {
            if !self.documents.contains_key(session_id.as_str()) {
                let _ = self.memory.scratch_ref().clear_session(session_id);
            }
        }
        newly
    }

    /// Phase 3 (microsecond write lock): swaps off-lock demoted `Arc<TileData>`s wherever the
    /// original `Arc` pointer is still live and unmodified.
    pub fn apply_executed_demotions(
        &mut self,
        batch: ExecutedDemotionBatch,
    ) -> (usize, usize, u64) {
        let mut slots = Vec::new();
        for (doc_id, doc) in &mut self.documents {
            collect_doc_managed_slots(doc_id.as_str(), doc, &mut slots);
        }
        TieredMemoryManager::apply_executed_demotions(&mut slots, batch)
    }

    /// Enforces the shared CPU RAM budget across all open documents (live layers + undo history)
    /// and reclaims any orphaned L3 scratch arena blocks.
    pub fn enforce_memory_budget(&mut self) -> Result<(usize, usize, u64), String> {
        self.memory
            .set_pinned_overhead_bytes(self.non_demotable_ram_bytes());
        let ctx = self.build_eviction_context();
        let mut slots = Vec::new();
        for (doc_id, doc) in &mut self.documents {
            collect_doc_managed_slots(doc_id.as_str(), doc, &mut slots);
        }
        let outcome = self.memory.enforce_budget(slots, &ctx)?;
        let live_paged = self.collect_live_paged_keys();
        for (session_id, keys) in live_paged {
            let _ = self.memory.scratch_ref().retain_session_tiles(&session_id, &keys);
        }
        Ok(outcome)
    }

    /// Explicitly purges tile memory (compressing active tab to L2 LZ4 and offloading inactive
    /// tabs to L3 Scratch Disk).
    pub fn purge_memory(&mut self, include_active_to_disk: bool) -> Result<MemoryPurgeOutcome, String> {
        let active_id = self.active_doc_id.clone();
        let mut lz4_count = 0usize;
        let mut disk_count = 0usize;
        let mut freed = 0u64;

        for (doc_id, doc) in &mut self.documents {
            let is_active = active_id.as_deref() == Some(doc_id.as_str());
            let mut slots = Vec::new();
            collect_doc_managed_slots(doc_id.as_str(), doc, &mut slots);
            if !is_active || include_active_to_disk {
                let (d_cnt, d_freed) = self.memory.evict_all_to_disk(slots)?;
                disk_count += d_cnt;
                freed += d_freed;
            } else {
                let (c_cnt, c_freed) = self.memory.compress_all_to_lz4(slots);
                lz4_count += c_cnt;
                freed += c_freed;
            }
        }

        Ok(MemoryPurgeOutcome {
            lz4_compressed_tiles: lz4_count,
            disk_paged_tiles: disk_count,
            freed_bytes: freed,
            stats: self.memory_stats(),
        })
    }
}
