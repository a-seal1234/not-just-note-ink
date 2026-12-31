//! Phase 6 Native Interactive Tool & Collab Tauri Commands (`native_tools.rs`).
//!
//! Routes Selection Mask & Marching Ants, GPU Liquify, Direct Rust Flood/Smart Fill & Eyedropper,
//! 5-mode Interactive GPU Transform/Warp, Retouch, Gradients, Shapes/QuickShape, Live GPU Filters
//! & Tonal Corrections, Vector/Bézier Rasterization, Multiplayer Collab GPU Drafts & Binary Tile
//! Sync, and Zero-Canvas Image Export/Import straight to `ink-engine` with zero WebView2 canvases.

use crate::native_docs::{self, documents_handle};
use crate::native_engine;
use ink_engine::collab::{
    apply_layer_mask_packet, apply_tile_delta_packet, compute_document_checksum,
    encode_layer_mask_packet, encode_layer_tile_packets, AppliedTileDeltaInfo, RemoteStrokePoint,
    RemoteStrokeStartParams,
};
use ink_engine::document::DocumentMetaSnapshot;
use ink_engine::selection::ops::{
    commit_floating_selection, lift_floating_selection, move_floating_selection,
};
use ink_engine::selection::{
    clear_outside_selection, clear_selection_pixels, copy_selection, cut_selection,
    fill_selection_color, fill_selection_mask, move_selection_to_new_layer, paste_selection,
    select_lasso, select_layer_alpha, select_magic_wand, select_rect, MaskFillRegion,
    SelectionCombineMode, SelectionFillResult, SelectionMetaSnapshot, SparseSelectionMask, WandReferMode,
};
use ink_engine::tiles::{parse_hex_rgba8, RectI32, TileCoord};
use ink_engine::tools::{
    apply_image_op_to_document, commit_gradient_to_document, commit_shape_to_document,
    compute_layer_histogram, enclose_and_fill_document, flood_fill_document, lasso_fill_document,
    paint_unfilled_document, pick_color_document_for_layer_with_radius, rasterize_bezier_path,
    rasterize_vector_layer,
    recognize_quick_shape, render_gradient_rgba8, render_image_op_layer_preview_rgba, render_shape_rgba8,
    shape_bounds, BezierPathParams, EncloseFillParams, FillOutcome, FilterApplyResult,
    FloodFillParams, GradientCommitResult, GradientParams, ImageOpSpec, LassoFillParams,
    LayerHistogram, LiquifyStepParams, PaintUnfilledParams, PickedColorDto, QuickShapeResult,
    RetouchCommitResult, RetouchStepParams, ShapeCommitResult, ShapeParams, TransformCommitResult,
    TransformMode, TransformSessionSnapshot, TransformUpdatePayload, VectorRasterResult,
    VectorStrokePath,
};
use ink_engine::FlattenOptions;
use serde::{Deserialize, Serialize};
use tauri::Emitter;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiquifyCommitDto {
    pub layer_ids: Vec<String>,
    pub dirty_rect: RectI32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileCoordDto {
    pub tx: i32,
    pub ty: i32,
}

fn resolve_doc_id(doc_id: Option<&str>) -> Result<String, String> {
    if let Some(id) = doc_id {
        if !id.is_empty() {
            return Ok(id.to_string());
        }
    }
    let docs = documents_handle();
    let mgr = docs.read();
    mgr.active_document()
        .map(|d| d.id.clone())
        .ok_or_else(|| "No active native document".to_string())
}

fn emit_selection_event(app: &tauri::AppHandle, doc_id: String, selection: &SelectionMetaSnapshot) {
    let _ = app.emit(
        native_engine::EVENT_SELECTION_CHANGED,
        native_engine::NativeSelectionChangedPayload {
            doc_id,
            selection: selection.clone(),
        },
    );
}

/// Tells the UI about the selection a history step (undo, redo, jump) left behind.
pub(crate) fn emit_history_selection(
    app: &tauri::AppHandle,
    res: &native_docs::NativeHistoryMutationResult,
) {
    if let Some(selection) = &res.selection {
        emit_selection_event(app, res.doc.id.clone(), selection);
    }
}

/// Tells previews (Navigator) that `doc_id`'s pixels changed without a local history entry.
fn emit_doc_pixels_changed(app: &tauri::AppHandle, doc_id: &str, layer_ids: Vec<String>) {
    let _ = app.emit(
        native_engine::EVENT_DOC_PIXELS_CHANGED,
        native_engine::DocPixelsChangedPayload {
            doc_id: doc_id.to_string(),
            layer_ids,
        },
    );
}

/// Exact pixel change of one LOCAL non-brush operation, for collaborators
/// ([`native_engine::EVENT_COLLAB_LOCAL_PIXELS`]).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabLocalPixelsPayload {
    pub doc_id: String,
    /// Changed AND emptied tile coords per layer (emptied ones go out as tombstones). Layers the
    /// operation created are not listed: their tiles follow the layer-tree sync.
    pub changed_tiles: std::collections::HashMap<String, Vec<TileCoordDto>>,
    pub changed_mask_layer_ids: Vec<String>,
    /// CoW capture of `changed_tiles` taken under the operation's document lock.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collab_capture_id: Option<u64>,
}

/// Probes layers before a local mutation (`None` when no collaboration session is connected,
/// so solo editing pays nothing). Call while holding the document lock.
pub(crate) fn collab_probe(
    doc: &ink_engine::document::Document,
    layer_ids: Option<&[String]>,
) -> Option<ink_engine::collab::LayerPixelProbe> {
    ink_engine::collab::probe_layer_pixels_for_collab(doc, layer_ids)
}

/// Builds the wire payload of an exact local change and captures its tiles (CoW), still under
/// the operation's document lock. `None` when there is nothing to mirror.
pub(crate) fn collab_payload_from_change(
    doc_id: &str,
    doc: &ink_engine::document::Document,
    change: ink_engine::collab::LocalPixelChange,
) -> Option<CollabLocalPixelsPayload> {
    if change.is_empty() {
        return None;
    }
    let collab_capture_id = ink_engine::collab::capture_changed_tiles(doc, &change.changed_tiles);
    Some(CollabLocalPixelsPayload {
        doc_id: doc_id.to_string(),
        changed_tiles: change
            .changed_tiles
            .into_iter()
            .map(|(lid, coords)| {
                (
                    lid,
                    coords
                        .into_iter()
                        .map(|c| TileCoordDto { tx: c.tx, ty: c.ty })
                        .collect(),
                )
            })
            .collect(),
        changed_mask_layer_ids: change.changed_mask_layer_ids,
        collab_capture_id,
    })
}

/// Diffs the document against `probe` (optionally only the layers in `only`) and builds the
/// payload. Call under the same document lock as the mutation.
pub(crate) fn collab_finish(
    doc_id: &str,
    doc: &ink_engine::document::Document,
    probe: Option<ink_engine::collab::LayerPixelProbe>,
    only: Option<&[String]>,
) -> Option<CollabLocalPixelsPayload> {
    let probe = probe?;
    let change = ink_engine::collab::diff_layer_pixels(doc, &probe, only);
    collab_payload_from_change(doc_id, doc, change)
}

/// Emits [`native_engine::EVENT_COLLAB_LOCAL_PIXELS`] when there is something to mirror.
pub(crate) fn emit_collab_local_pixels(
    app: &tauri::AppHandle,
    payload: Option<CollabLocalPixelsPayload>,
) {
    if let Some(p) = payload {
        let _ = app.emit(native_engine::EVENT_COLLAB_LOCAL_PIXELS, p);
    }
}

/// Probe of an interactive engine session (Transform / Liquify), taken BEFORE `begin`: transform
/// begin already lifts the selected pixels off their layer, so a probe taken at commit time would
/// miss the tiles the lift emptied and peers would keep the old pixels there.
type SessionProbeSlot = std::sync::Mutex<Option<(String, ink_engine::collab::LayerPixelProbe)>>;
static TRANSFORM_SESSION_PROBE: SessionProbeSlot = std::sync::Mutex::new(None);
static LIQUIFY_SESSION_PROBE: SessionProbeSlot = std::sync::Mutex::new(None);

/// Probes the active document before an engine session begins (collab sessions only). An
/// already-stashed probe of the same document is kept: it predates every change of the session.
fn stash_session_probe(slot: &SessionProbeSlot) {
    let Ok(did) = resolve_doc_id(None) else {
        return;
    };
    let Ok(mut guard) = slot.lock() else {
        return;
    };
    if guard.as_ref().is_some_and(|(d, _)| *d == did) {
        return;
    }
    let docs = documents_handle();
    let mgr = docs.read();
    *guard = mgr
        .get_document(&did)
        .and_then(|d| collab_probe(d, None))
        .map(|p| (did, p));
}

fn drop_session_probe(slot: &SessionProbeSlot) {
    if let Ok(mut guard) = slot.lock() {
        *guard = None;
    }
}

/// Diffs the document against the session's begin-time probe, restricted to the layers the
/// commit wrote (so concurrent remote edits on other layers never echo back).
fn finish_session_probe(
    slot: &SessionProbeSlot,
    did: &str,
    written_layers: &[String],
) -> Option<CollabLocalPixelsPayload> {
    let (probe_doc, probe) = slot.lock().ok()?.take()?;
    if probe_doc != did || written_layers.is_empty() {
        return None;
    }
    let docs = documents_handle();
    let mgr = docs.read();
    let doc = mgr.get_document(did)?;
    collab_finish(did, doc, Some(probe), Some(written_layers))
}

fn notify_after_doc_mutation(app: &tauri::AppHandle, doc_id: &str, dirty_layer_ids: Vec<String>) {
    let history_opt = {
        let docs = documents_handle();
        let mgr = docs.read();
        mgr.get_document(doc_id).map(|d| d.history.snapshot())
    };
    if let Some(history) = history_opt {
        let _ = app.emit(
            native_engine::EVENT_HISTORY,
            native_engine::NativeHistoryEventPayload {
                doc_id: doc_id.to_string(),
                history,
            },
        );
    }
    native_engine::sync_active_document();
    if !dirty_layer_ids.is_empty() {
        native_docs::spawn_thumbnail_generation(app.clone(), doc_id.to_string(), dirty_layer_ids);
    }
}

/// Captures a cheap fingerprint of every layer's raster/mask versions plus selection version so
/// heavy tool operations can compute completely off `docs.write()` on a CoW snapshot and commit
/// atomically in microseconds when no concurrent mutation raced.
fn capture_doc_fingerprint(
    doc: &ink_engine::document::Document,
) -> (Vec<(String, u64, u64)>, Option<u64>) {
    let layers = doc
        .layers
        .iter()
        .map(|l| (l.meta.id.clone(), l.grid.layer_version, l.grid.mask_version))
        .collect();
    let sel = doc.selection.as_ref().map(|s| s.version);
    (layers, sel)
}

/// Runs a single-layer mutating tool operation (fill, gradient, shape, filter, vector raster)
/// off `docs.write()` on a CoW document snapshot (using the configured CPU worker pool), then
/// commits the modified layer grid + history entry under a microsecond write lock (falling back
/// to an in-place run only if a concurrent edit changed the document mid-compute).
///
/// Returns the collaborator payload of the exact tiles the commit replaced (collab sessions
/// only; computed under the same write lock as the commit).
fn run_off_lock_single_layer_op<R, F, M>(
    did: &str,
    op: F,
    extract_modified_layer: M,
) -> Result<(R, Option<CollabLocalPixelsPayload>), String>
where
    R: Send,
    F: Fn(&mut ink_engine::document::Document, Option<&dyn ink_engine::memory::ScratchBackend>) -> Result<R, String>
        + Send
        + Sync,
    M: Fn(&R) -> Option<&str>,
{
    native_engine::barrier_flush_active_stroke(true);
    let docs = documents_handle();
    let (mut snap, scratch, before_fp) = {
        let mgr = docs.read();
        let scratch = std::sync::Arc::clone(mgr.scratch_backend());
        let doc = mgr
            .get_document(did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let fp = capture_doc_fingerprint(doc);
        (doc.clone_cow_snapshot_for_tool(), scratch, fp)
    };

    let res = crate::system_perf::run_on_worker_pool(|| op(&mut snap, Some(scratch.as_ref())))?;
    let Some(target_lid) = extract_modified_layer(&res) else {
        return Ok((res, None));
    };
    let target_lid_owned = target_lid.to_string();
    let target_only = [target_lid_owned.clone()];

    let mut mgr = docs.write();
    let doc = mgr
        .get_document_mut(did)
        .ok_or_else(|| format!("Document not found: {did}"))?;
    if capture_doc_fingerprint(doc) == before_fp {
        let probe = if doc.layer(&target_lid_owned).is_some() {
            collab_probe(doc, Some(&target_only))
        } else {
            None
        };
        if let (Some(src_layer), Some(dst_layer)) = (
            snap.layers.into_iter().find(|l| l.meta.id == target_lid_owned),
            doc.layer_mut(&target_lid_owned),
        ) {
            dst_layer.grid = src_layer.grid;
            // The snapshot starts with an empty history, so its first push synthesized an
            // "initial" (New Document) base entry; only the tool's real entries belong in Undo.
            for entry in snap
                .history
                .entries()
                .iter()
                .filter(|e| e.meta.action_type != "initial")
            {
                doc.history.push(entry.clone());
            }
            doc.dirty_for_render = true;
            let collab = collab_finish(did, doc, probe, None);
            return Ok((res, collab));
        }
    }
    // Rare concurrent mutation while off-lock: re-run cleanly against the latest document state.
    let probe = collab_probe(doc, None);
    let res = op(doc, Some(scratch.as_ref()))?;
    let collab = match extract_modified_layer(&res) {
        Some(lid) => collab_finish(did, doc, probe, Some(&[lid.to_string()])),
        None => None,
    };
    Ok((res, collab))
}

// ============================================================================
// 1. Native Selection Mask & GPU Marching Ants
// ============================================================================

#[tauri::command]
pub async fn native_select_rect(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    mode: Option<SelectionCombineMode>,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let snap = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let s = select_rect(
                    doc,
                    RectI32::new(x, y, width, height),
                    mode.unwrap_or(SelectionCombineMode::Replace),
                );
                doc.dirty_for_render = true;
                s
            };
            Ok((did, snap))
        },
    )
    .await
    .map_err(|e| format!("Select rect worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_select_lasso(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    points: Vec<[f32; 2]>,
    anti_alias: Option<bool>,
    mode: Option<SelectionCombineMode>,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let poly: Vec<(f32, f32)> = points.into_iter().map(|p| (p[0], p[1])).collect();
            let snap = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let s = select_lasso(
                    doc,
                    &poly,
                    anti_alias.unwrap_or(true),
                    mode.unwrap_or(SelectionCombineMode::Replace),
                );
                doc.dirty_for_render = true;
                s
            };
            Ok((did, snap))
        },
    )
    .await
    .map_err(|e| format!("Select lasso worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn native_select_magic_wand(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    x: i32,
    y: i32,
    tolerance: Option<f32>,
    contiguous: Option<bool>,
    anti_alias: Option<bool>,
    refer_mode: Option<WandReferMode>,
    mode: Option<SelectionCombineMode>,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let docs = documents_handle();
            let (mut doc_snap, scratch, before_fp) = {
                let mgr = docs.read();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.clone_cow_snapshot_for_tool(), scratch, capture_doc_fingerprint(doc))
            };
            let s = crate::system_perf::run_on_worker_pool(|| {
                select_magic_wand(
                    &mut doc_snap,
                    x,
                    y,
                    tolerance.unwrap_or(32.0),
                    contiguous.unwrap_or(true),
                    anti_alias.unwrap_or(true),
                    refer_mode.unwrap_or(WandReferMode::Active),
                    mode.unwrap_or(SelectionCombineMode::Replace),
                    Some(scratch.as_ref()),
                )
            })?;
            let mut mgr = docs.write();
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let final_snap = if capture_doc_fingerprint(doc) == before_fp {
                doc.selection = doc_snap.selection;
                doc.dirty_for_render = true;
                s
            } else {
                let fresh = select_magic_wand(
                    doc,
                    x,
                    y,
                    tolerance.unwrap_or(32.0),
                    contiguous.unwrap_or(true),
                    anti_alias.unwrap_or(true),
                    refer_mode.unwrap_or(WandReferMode::Active),
                    mode.unwrap_or(SelectionCombineMode::Replace),
                    Some(scratch.as_ref()),
                )?;
                doc.dirty_for_render = true;
                fresh
            };
            Ok((did, final_snap))
        },
    )
    .await
    .map_err(|e| format!("Magic wand worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_select_layer_alpha(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: Option<String>,
    mode: Option<SelectionCombineMode>,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let docs = documents_handle();
            let (mut doc_snap, scratch, lid, before_fp) = {
                let mgr = docs.read();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let lid = layer_id
                    .or_else(|| doc.active_layer_id.clone())
                    .ok_or_else(|| "No active layer".to_string())?;
                (
                    doc.clone_cow_snapshot_for_tool(),
                    scratch,
                    lid,
                    capture_doc_fingerprint(doc),
                )
            };
            let s = crate::system_perf::run_on_worker_pool(|| {
                select_layer_alpha(
                    &mut doc_snap,
                    &lid,
                    mode.unwrap_or(SelectionCombineMode::Replace),
                    Some(scratch.as_ref()),
                )
            })?;
            let mut mgr = docs.write();
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let final_snap = if capture_doc_fingerprint(doc) == before_fp {
                doc.selection = doc_snap.selection;
                doc.dirty_for_render = true;
                s
            } else {
                let fresh = select_layer_alpha(
                    doc,
                    &lid,
                    mode.unwrap_or(SelectionCombineMode::Replace),
                    Some(scratch.as_ref()),
                )?;
                doc.dirty_for_render = true;
                fresh
            };
            Ok((did, final_snap))
        },
    )
    .await
    .map_err(|e| format!("Select layer alpha worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_select_all(
    app: tauri::AppHandle,
    doc_id: Option<String>,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let snap = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let sel = SparseSelectionMask::new_all(doc.dimensions.width, doc.dimensions.height);
                let s = sel.snapshot_meta();
                doc.selection = Some(sel);
                doc.dirty_for_render = true;
                s
            };
            Ok((did, snap))
        },
    )
    .await
    .map_err(|e| format!("Select all worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_deselect(
    app: tauri::AppHandle,
    doc_id: Option<String>,
) -> Result<SelectionMetaSnapshot, String> {
    let app_for_worker = app.clone();
    let did = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let mut dirty_layers = Vec::new();
        let mut collab = None;
        {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            if let Some(ref sel) = doc.selection {
                if let Some(ref fl) = sel.floating {
                    dirty_layers.push(fl.layer_id.clone());
                }
            }
            if !dirty_layers.is_empty() {
                let probe = collab_probe(doc, Some(&dirty_layers));
                let _ = commit_floating_selection(doc, Some(scratch.as_ref()));
                collab = collab_finish(&did, doc, probe, None);
            }
            doc.selection = None;
            doc.dirty_for_render = true;
        }
        notify_after_doc_mutation(&app_for_worker, &did, dirty_layers);
        emit_collab_local_pixels(&app_for_worker, collab);
        Ok(did)
    })
    .await
    .map_err(|e| format!("Deselect worker failed: {e}"))??;
    let empty = SelectionMetaSnapshot::empty();
    emit_selection_event(&app, did, &empty);
    Ok(empty)
}

#[tauri::command]
pub async fn native_selection_invert(
    app: tauri::AppHandle,
    doc_id: Option<String>,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let snap = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let w = doc.dimensions.width;
                let h = doc.dimensions.height;
                let sel = doc
                    .selection
                    .get_or_insert_with(|| SparseSelectionMask::new_empty(w, h));
                sel.invert();
                let s = if sel.is_empty() {
                    doc.selection = None;
                    SelectionMetaSnapshot::empty()
                } else {
                    sel.snapshot_meta()
                };
                doc.dirty_for_render = true;
                s
            };
            Ok((did, snap))
        },
    )
    .await
    .map_err(|e| format!("Selection invert worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_selection_expand(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    pixels: i32,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let docs = documents_handle();
            let (mut sel_opt, before_ver) = {
                let mgr = docs.read();
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.selection.clone(), doc.selection.as_ref().map(|s| s.version))
            };
            let Some(ref mut sel) = sel_opt else {
                return Ok((did, SelectionMetaSnapshot::empty()));
            };
            crate::system_perf::run_on_worker_pool(|| sel.expand_or_contract(pixels));
            let s = if sel.is_empty() {
                sel_opt = None;
                SelectionMetaSnapshot::empty()
            } else {
                sel.snapshot_meta()
            };
            let mut mgr = docs.write();
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let final_snap = if doc.selection.as_ref().map(|x| x.version) == before_ver {
                doc.selection = sel_opt;
                doc.dirty_for_render = true;
                s
            } else if let Some(ref mut cur) = doc.selection {
                cur.expand_or_contract(pixels);
                let snap = if cur.is_empty() {
                    doc.selection = None;
                    SelectionMetaSnapshot::empty()
                } else {
                    cur.snapshot_meta()
                };
                doc.dirty_for_render = true;
                snap
            } else {
                SelectionMetaSnapshot::empty()
            };
            Ok((did, final_snap))
        },
    )
    .await
    .map_err(|e| format!("Selection expand worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_selection_feather(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    radius: f32,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let docs = documents_handle();
            let (mut sel_opt, before_ver) = {
                let mgr = docs.read();
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.selection.clone(), doc.selection.as_ref().map(|s| s.version))
            };
            let Some(ref mut sel) = sel_opt else {
                return Ok((did, SelectionMetaSnapshot::empty()));
            };
            crate::system_perf::run_on_worker_pool(|| sel.feather(radius));
            let s = if sel.is_empty() {
                sel_opt = None;
                SelectionMetaSnapshot::empty()
            } else {
                sel.snapshot_meta()
            };
            let mut mgr = docs.write();
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let final_snap = if doc.selection.as_ref().map(|x| x.version) == before_ver {
                doc.selection = sel_opt;
                doc.dirty_for_render = true;
                s
            } else if let Some(ref mut cur) = doc.selection {
                cur.feather(radius);
                let snap = if cur.is_empty() {
                    doc.selection = None;
                    SelectionMetaSnapshot::empty()
                } else {
                    cur.snapshot_meta()
                };
                doc.dirty_for_render = true;
                snap
            } else {
                SelectionMetaSnapshot::empty()
            };
            Ok((did, final_snap))
        },
    )
    .await
    .map_err(|e| format!("Selection feather worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_selection_clear_pixels(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: Option<String>,
    target_mask: Option<bool>,
) -> Result<SelectionFillResult, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<SelectionFillResult, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let (res, lid, collab) = {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let lid = layer_id
                .or_else(|| doc.active_layer_id.clone())
                .ok_or_else(|| "No active layer".to_string())?;
            let probe = collab_probe(doc, Some(std::slice::from_ref(&lid)));
            let r = if target_mask.unwrap_or(false) {
                fill_selection_mask(
                    doc,
                    &lid,
                    0,
                    1.0,
                    MaskFillRegion::Inside,
                    "Clear Selection",
                    Some(scratch.as_ref()),
                )?
            } else {
                clear_selection_pixels(doc, &lid, Some(scratch.as_ref()))?
            };
            let collab = collab_finish(&did, doc, probe, None);
            (r, lid, collab)
        };
        if res.modified {
            notify_after_doc_mutation(&app, &did, vec![lid]);
        }
        emit_collab_local_pixels(&app, collab);
        Ok(res)
    })
    .await
    .map_err(|e| format!("Selection clear pixels worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_selection_clear_outside(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: Option<String>,
    target_mask: Option<bool>,
) -> Result<SelectionFillResult, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<SelectionFillResult, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let (res, lid, collab) = {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let lid = layer_id
                .or_else(|| doc.active_layer_id.clone())
                .ok_or_else(|| "No active layer".to_string())?;
            let probe = collab_probe(doc, Some(std::slice::from_ref(&lid)));
            let r = if target_mask.unwrap_or(false) {
                fill_selection_mask(
                    doc,
                    &lid,
                    0,
                    1.0,
                    MaskFillRegion::Outside,
                    "Delete Outside Selection",
                    Some(scratch.as_ref()),
                )?
            } else {
                clear_outside_selection(doc, &lid, Some(scratch.as_ref()))?
            };
            let collab = collab_finish(&did, doc, probe, None);
            (r, lid, collab)
        };
        if res.modified {
            notify_after_doc_mutation(&app, &did, vec![lid]);
        }
        emit_collab_local_pixels(&app, collab);
        Ok(res)
    })
    .await
    .map_err(|e| format!("Selection clear outside worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_selection_fill_color(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: Option<String>,
    color: String,
    opacity: Option<f32>,
    target_mask: Option<bool>,
) -> Result<SelectionFillResult, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<SelectionFillResult, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let rgba8 = parse_hex_rgba8(&color).unwrap_or([0, 0, 0, 255]);
        let (res, lid, collab) = {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let lid = layer_id
                .or_else(|| doc.active_layer_id.clone())
                .ok_or_else(|| "No active layer".to_string())?;
            let probe = collab_probe(doc, Some(std::slice::from_ref(&lid)));
            let r = if target_mask.unwrap_or(false) {
                // Masks store luminance, like brush strokes painted on them.
                let mut value = [0u8; 1];
                ink_engine::tiles::pack_rgba8_to_mask8(
                    &[rgba8[0], rgba8[1], rgba8[2], 255],
                    &mut value,
                );
                fill_selection_mask(
                    doc,
                    &lid,
                    value[0],
                    opacity.unwrap_or(1.0) * f32::from(rgba8[3]) / 255.0,
                    MaskFillRegion::Inside,
                    "Fill Selection",
                    Some(scratch.as_ref()),
                )?
            } else {
                fill_selection_color(
                    doc,
                    &lid,
                    rgba8,
                    opacity.unwrap_or(1.0),
                    Some(scratch.as_ref()),
                )?
            };
            let collab = collab_finish(&did, doc, probe, None);
            (r, lid, collab)
        };
        if res.modified {
            notify_after_doc_mutation(&app, &did, vec![lid]);
        }
        emit_collab_local_pixels(&app, collab);
        Ok(res)
    })
    .await
    .map_err(|e| format!("Selection fill color worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_selection_copy(
    doc_id: Option<String>,
    layer_id: Option<String>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let docs = documents_handle();
        let (doc_snap, scratch, lid) = {
            let mgr = docs.read();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let lid = layer_id
                .or_else(|| doc.active_layer_id.clone())
                .ok_or_else(|| "No active layer".to_string())?;
            (doc.clone_cow_snapshot_for_tool(), scratch, lid)
        };
        let clip = copy_selection(&doc_snap, &lid, Some(scratch.as_ref()))?;
        let ok = clip.is_some();
        if let Some(c) = clip {
            docs.write().clipboard = Some(c);
        }
        Ok(ok)
    })
    .await
    .map_err(|e| format!("Selection copy worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_selection_cut(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: Option<String>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let (ok, lid, collab) = {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let (clip, lid, collab) = {
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let lid = layer_id
                    .or_else(|| doc.active_layer_id.clone())
                    .ok_or_else(|| "No active layer".to_string())?;
                let probe = collab_probe(doc, Some(std::slice::from_ref(&lid)));
                let c = cut_selection(doc, &lid, Some(scratch.as_ref()))?;
                let collab = collab_finish(&did, doc, probe, None);
                (c, lid, collab)
            };
            let ok = clip.is_some();
            if let Some(c) = clip {
                mgr.clipboard = Some(c);
            }
            (ok, lid, collab)
        };
        if ok {
            notify_after_doc_mutation(&app, &did, vec![lid]);
        }
        emit_collab_local_pixels(&app, collab);
        Ok(ok)
    })
    .await
    .map_err(|e| format!("Selection cut worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_selection_paste(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    new_layer_id: String,
) -> Result<Option<DocumentMetaSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(
        move || -> Result<Option<DocumentMetaSnapshot>, String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let (snap, pasted_id) = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let Some(clip) = mgr.clipboard.clone() else {
                    return Ok(None);
                };
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let lid = paste_selection(doc, &clip, new_layer_id, Some(scratch.as_ref()))?;
                (Some(doc.snapshot_meta()), Some(lid))
            };
            if let Some(lid) = pasted_id {
                notify_after_doc_mutation(&app, &did, vec![lid]);
            }
            Ok(snap)
        },
    )
    .await
    .map_err(|e| format!("Selection paste worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_selection_move_to_new_layer(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    src_layer_id: Option<String>,
    new_layer_id: String,
) -> Result<Option<DocumentMetaSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(
        move || -> Result<Option<DocumentMetaSnapshot>, String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let (snap, dirty, collab) = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let src_id = src_layer_id
                    .or_else(|| doc.active_layer_id.clone())
                    .ok_or_else(|| "No active layer".to_string())?;
                // Only the source layer is mirrored as tiles: the new layer is announced by the
                // layer-tree sync, which then streams all of its tiles (no double send).
                let probe = collab_probe(doc, Some(std::slice::from_ref(&src_id)));
                let moved =
                    move_selection_to_new_layer(doc, &src_id, new_layer_id, Some(scratch.as_ref()))?;
                if let Some(new_id) = moved {
                    let collab = collab_finish(&did, doc, probe, None);
                    (Some(doc.snapshot_meta()), vec![src_id, new_id], collab)
                } else {
                    (None, Vec::new(), None)
                }
            };
            if !dirty.is_empty() {
                notify_after_doc_mutation(&app, &did, dirty);
            }
            emit_collab_local_pixels(&app, collab);
            Ok(snap)
        },
    )
    .await
    .map_err(|e| format!("Selection move to new layer worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_selection_lift_floating(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: Option<String>,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, (SelectionMetaSnapshot, Option<CollabLocalPixelsPayload>)), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let snap = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let lid = layer_id
                    .or_else(|| doc.active_layer_id.clone())
                    .ok_or_else(|| "No active layer".to_string())?;
                // Lifting cuts the selected pixels out of the layer; peers must see the hole
                // too, or the tiles the commit does not cover would keep the old pixels.
                let probe = collab_probe(doc, Some(std::slice::from_ref(&lid)));
                let s = lift_floating_selection(doc, &lid, Some(scratch.as_ref()))?;
                (s, collab_finish(&did, doc, probe, None))
            };
            Ok((did, snap))
        },
    )
    .await
    .map_err(|e| format!("Selection lift floating worker failed: {e}"))??;
    let (snap, collab) = snap;
    native_engine::sync_active_document();
    emit_collab_local_pixels(&app, collab);
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_selection_move_floating(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    x: i32,
    y: i32,
) -> Result<SelectionMetaSnapshot, String> {
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let snap = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                move_floating_selection(doc, x, y)
            };
            Ok((did, snap))
        },
    )
    .await
    .map_err(|e| format!("Selection move floating worker failed: {e}"))??;
    native_engine::sync_active_document();
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_selection_commit_floating(
    app: tauri::AppHandle,
    doc_id: Option<String>,
) -> Result<SelectionMetaSnapshot, String> {
    let app_for_worker = app.clone();
    let (did, snap) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, SelectionMetaSnapshot), String> {
            native_engine::barrier_flush_active_stroke(true);
            let did = resolve_doc_id(doc_id.as_deref())?;
            let (snap, dirty, collab) = {
                let docs = documents_handle();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                let fl_layer = doc
                    .selection
                    .as_ref()
                    .and_then(|s| s.floating.as_ref().map(|f| f.layer_id.clone()));
                let dirty = fl_layer.into_iter().collect::<Vec<_>>();
                let probe = if dirty.is_empty() { None } else { collab_probe(doc, Some(&dirty)) };
                let s = commit_floating_selection(doc, Some(scratch.as_ref()))?;
                let collab = collab_finish(&did, doc, probe, None);
                (s, dirty, collab)
            };
            notify_after_doc_mutation(&app_for_worker, &did, dirty);
            emit_collab_local_pixels(&app_for_worker, collab);
            Ok((did, snap))
        },
    )
    .await
    .map_err(|e| format!("Selection commit floating worker failed: {e}"))??;
    emit_selection_event(&app, did, &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn native_selection_get_state(
    doc_id: Option<String>,
) -> Result<SelectionMetaSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<SelectionMetaSnapshot, String> {
        let did = resolve_doc_id(doc_id.as_deref())?;
        let docs = documents_handle();
        let mgr = docs.read();
        let doc = mgr
            .get_document(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        Ok(doc
            .selection
            .as_ref()
            .map(|s| s.snapshot_meta())
            .unwrap_or_else(SelectionMetaSnapshot::empty))
    })
    .await
    .map_err(|e| format!("Selection get state worker failed: {e}"))?
}

// ============================================================================
// 2. Interactive DX12 GPU Liquify
// ============================================================================

#[tauri::command]
pub async fn native_liquify_begin(
    multi_layer: Option<bool>,
    layer_ids: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        native_engine::barrier_flush_active_stroke(true);
        stash_session_probe(&LIQUIFY_SESSION_PROBE);
        let res = native_engine::liquify_begin(multi_layer.unwrap_or(false), layer_ids);
        if res.is_err() {
            drop_session_probe(&LIQUIFY_SESSION_PROBE);
        }
        res
    })
    .await
    .map_err(|e| format!("Liquify begin worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_liquify_step_gpu(step: LiquifyStepParams) -> Result<RectI32, String> {
    tokio::task::spawn_blocking(move || native_engine::liquify_step(step))
        .await
        .map_err(|e| format!("Liquify GPU step worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_liquify_commit(
    app: tauri::AppHandle,
    doc_id: Option<String>,
) -> Result<LiquifyCommitDto, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_worker = did.clone();
    let (layer_ids, dirty_rect, collab) = tokio::task::spawn_blocking(move || {
        let (layer_ids, dirty_rect) = native_engine::liquify_commit()?;
        let collab = finish_session_probe(&LIQUIFY_SESSION_PROBE, &did_worker, &layer_ids);
        Ok::<_, String>((layer_ids, dirty_rect, collab))
    })
    .await
    .map_err(|e| format!("Liquify commit worker failed: {e}"))??;
    if !layer_ids.is_empty() {
        notify_after_doc_mutation(&app, &did, layer_ids.clone());
    }
    emit_collab_local_pixels(&app, collab);
    Ok(LiquifyCommitDto {
        layer_ids,
        dirty_rect,
    })
}

#[tauri::command]
pub fn native_liquify_cancel() {
    native_engine::liquify_cancel();
    drop_session_probe(&LIQUIFY_SESSION_PROBE);
}

// ============================================================================
// 3. Direct Rust Flood Fill, Lasso Fill, Smart Line Fill & Eyedropper
// ============================================================================

#[tauri::command]
pub async fn native_flood_fill_doc(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    params: FloodFillParams,
) -> Result<FillOutcome, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(FillOutcome, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| flood_fill_document(doc, &params, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Flood fill worker failed: {e}"))??;
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub async fn native_lasso_fill_doc(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    params: LassoFillParams,
) -> Result<FillOutcome, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(FillOutcome, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| lasso_fill_document(doc, &params, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Lasso fill worker failed: {e}"))??;
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub async fn native_enclose_fill_doc(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    params: EncloseFillParams,
) -> Result<FillOutcome, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(FillOutcome, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| enclose_and_fill_document(doc, &params, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Enclose fill worker failed: {e}"))??;
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub async fn native_paint_unfilled_doc(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    params: PaintUnfilledParams,
) -> Result<FillOutcome, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(FillOutcome, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| paint_unfilled_document(doc, &params, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Paint unfilled worker failed: {e}"))??;
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub async fn native_pick_color(
    doc_id: Option<String>,
    x: i32,
    y: i32,
    sample_all_layers: Option<bool>,
    layer_id: Option<String>,
    sample_radius: Option<u32>,
) -> Result<PickedColorDto, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<PickedColorDto, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let docs = documents_handle();
        let mgr = docs.read();
        let scratch = mgr.scratch_backend();
        let doc = mgr
            .get_document(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        Ok(pick_color_document_for_layer_with_radius(
            doc,
            x,
            y,
            sample_all_layers.unwrap_or(true),
            layer_id.as_deref(),
            sample_radius.unwrap_or(0),
            Some(scratch.as_ref()),
        ))
    })
    .await
    .map_err(|e| format!("Pick color worker failed: {e}"))?
}

// ============================================================================
// 4. Interactive 5-Mode GPU Transform & Warp
// ============================================================================

#[tauri::command]
pub async fn native_transform_begin(
    mode: TransformMode,
    layer_ids: Option<Vec<String>>,
    ignore_selection: Option<bool>,
) -> Result<TransformSessionSnapshot, String> {
    let ignore_sel = ignore_selection.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        native_engine::barrier_flush_active_stroke(true);
        stash_session_probe(&TRANSFORM_SESSION_PROBE);
        let res = native_engine::transform_begin(mode, layer_ids, ignore_sel);
        if res.is_err() {
            drop_session_probe(&TRANSFORM_SESSION_PROBE);
        }
        res
    })
    .await
    .map_err(|e| format!("Transform begin worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_transform_update(
    payload: TransformUpdatePayload,
) -> Result<TransformSessionSnapshot, String> {
    tokio::task::spawn_blocking(move || native_engine::transform_update(payload))
        .await
        .map_err(|e| format!("Transform update worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_transform_switch_mode(
    next_mode: TransformMode,
) -> Result<TransformSessionSnapshot, String> {
    tokio::task::spawn_blocking(move || native_engine::transform_switch_mode(next_mode))
        .await
        .map_err(|e| format!("Transform switch_mode worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_transform_commit(
    app: tauri::AppHandle,
    doc_id: Option<String>,
) -> Result<TransformCommitResult, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_worker = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || {
        let res = native_engine::transform_commit()?;
        let collab = if res.modified {
            finish_session_probe(&TRANSFORM_SESSION_PROBE, &did_worker, &res.layer_ids)
        } else {
            drop_session_probe(&TRANSFORM_SESSION_PROBE);
            None
        };
        Ok::<_, String>((res, collab))
    })
    .await
    .map_err(|e| format!("Transform commit worker failed: {e}"))??;
    if res.modified {
        notify_after_doc_mutation(&app, &did, res.layer_ids.clone());
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub fn native_transform_cancel() {
    native_engine::transform_cancel();
    drop_session_probe(&TRANSFORM_SESSION_PROBE);
}

// ============================================================================
// 5. Direct Rust Retouch (Clone Stamp, Heal, Dodge/Burn/Sponge, Smudge/Blur)
// ============================================================================

#[tauri::command]
pub async fn native_retouch_step(
    doc_id: Option<String>,
    params: RetouchStepParams,
) -> Result<RectI32, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let dirty = tokio::task::spawn_blocking(move || -> Result<RectI32, String> {
        native_engine::barrier_flush_active_stroke(true);
        let sess_arc = native_engine::retouch_session();
        let mut sess = sess_arc
            .lock()
            .map_err(|_| "Retouch session lock poisoned".to_string())?;
        let docs = documents_handle();
        let mut mgr = docs.write();
        let scratch = std::sync::Arc::clone(mgr.scratch_backend());
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let r = sess.apply_step(doc, &params, Some(scratch.as_ref()))?;
        doc.dirty_for_render = true;
        Ok(r)
    })
    .await
    .map_err(|e| format!("Retouch step worker failed: {e}"))??;
    native_engine::sync_active_document();
    Ok(dirty)
}

#[tauri::command]
pub async fn native_retouch_commit(
    app: tauri::AppHandle,
    doc_id: Option<String>,
) -> Result<RetouchCommitResult, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<RetouchCommitResult, String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref())?;
        let res = {
            let sess_arc = native_engine::retouch_session();
            let mut sess = sess_arc
                .lock()
                .map_err(|_| "Retouch session lock poisoned".to_string())?;
            let docs = documents_handle();
            let mut mgr = docs.write();
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let before_last = doc.history.entries().last().map(|e| e.meta.id.clone());
            let res = sess.commit(doc);
            let collab = if res.modified && ink_engine::collab::tile_capture_enabled() {
                doc.history
                    .entries()
                    .last()
                    .filter(|e| Some(&e.meta.id) != before_last.as_ref())
                    .map(|e| ink_engine::collab::local_change_from_history_entry(doc, e))
                    .and_then(|change| collab_payload_from_change(&did, doc, change))
            } else {
                None
            };
            (res, collab)
        };
        let (res, collab) = res;
        if res.modified {
            notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
        }
        emit_collab_local_pixels(&app, collab);
        Ok(res)
    })
    .await
    .map_err(|e| format!("Retouch commit worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_retouch_cancel(doc_id: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        native_engine::barrier_flush_active_stroke(true);
        let did = resolve_doc_id(doc_id.as_deref()).ok();
        let sess_arc = native_engine::retouch_session();
        let mut sess = sess_arc
            .lock()
            .map_err(|_| "Retouch session lock poisoned".to_string())?;
        let docs = documents_handle();
        let mut mgr = docs.write();
        let doc_opt = did.as_deref().and_then(|id| mgr.get_document_mut(id));
        sess.cancel(doc_opt);
        drop(mgr);
        native_engine::sync_active_document();
        Ok(())
    })
    .await
    .map_err(|e| format!("Retouch cancel worker failed: {e}"))?
}

// ============================================================================
// 6. Gradients, Shapes & QuickShape (Live GPU Preview + Commit)
// ============================================================================

#[tauri::command]
pub async fn native_gradient_preview(
    doc_id: Option<String>,
    params: GradientParams,
) -> Result<RectI32, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let (rect, rgba) = tokio::task::spawn_blocking(move || -> Result<(RectI32, Vec<u8>), String> {
        let (target, sel_clone) = {
            let docs = documents_handle();
            let mgr = docs.read();
            let doc = mgr
                .get_document(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
            let target = doc
                .selection
                .as_ref()
                .filter(|s| !s.is_empty())
                .map(|s| s.bounds.intersect(doc_rect))
                .filter(|r| !r.is_empty())
                .unwrap_or(doc_rect);
            let sel_clone = doc.selection.as_ref().filter(|s| !s.is_empty()).cloned();
            (target, sel_clone)
        };
        let mut rgba =
            crate::system_perf::run_on_worker_pool(|| render_gradient_rgba8(&params, target));
        if let Some(ref sel) = sel_clone {
            let mask = sel.read_rect(target);
            for (i, &m) in mask.iter().enumerate() {
                let a = (rgba[i * 4 + 3] as u32 * m as u32 + 127) / 255;
                rgba[i * 4 + 3] = a as u8;
            }
        }
        Ok((target, rgba))
    })
    .await
    .map_err(|e| format!("Gradient preview worker failed: {e}"))??;
    native_engine::set_tool_preview_rgba8(rect, rgba, 1.0, None);
    Ok(rect)
}

#[tauri::command]
pub async fn native_gradient_commit(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    params: GradientParams,
) -> Result<GradientCommitResult, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(GradientCommitResult, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| commit_gradient_to_document(doc, &params, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Gradient commit worker failed: {e}"))??;
    native_engine::clear_tool_preview();
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub async fn native_shape_preview(
    doc_id: Option<String>,
    params: ShapeParams,
) -> Result<RectI32, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let (rect, rgba) = tokio::task::spawn_blocking(move || -> Result<(RectI32, Vec<u8>), String> {
        let (w, h) = {
            let docs = documents_handle();
            let mgr = docs.read();
            let doc = mgr
                .get_document(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            (doc.dimensions.width, doc.dimensions.height)
        };
        let rect = shape_bounds(&params, w, h);
        if rect.is_empty() {
            return Ok((rect, Vec::new()));
        }
        let rgba = crate::system_perf::run_on_worker_pool(|| render_shape_rgba8(&params, rect));
        Ok((rect, rgba))
    })
    .await
    .map_err(|e| format!("Shape preview worker failed: {e}"))??;
    if rect.is_empty() {
        native_engine::clear_tool_preview();
    } else {
        native_engine::set_tool_preview_rgba8(rect, rgba, 1.0, None);
    }
    Ok(rect)
}

#[tauri::command]
pub async fn native_shape_commit(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    params: ShapeParams,
) -> Result<ShapeCommitResult, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(ShapeCommitResult, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| commit_shape_to_document(doc, &params, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Shape commit worker failed: {e}"))??;
    native_engine::clear_tool_preview();
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub fn native_recognize_quick_shape(points: Vec<[f32; 2]>) -> QuickShapeResult {
    recognize_quick_shape(&points)
}

#[tauri::command]
pub fn native_clear_tool_preview() {
    native_engine::clear_tool_preview();
}

// ============================================================================
// 7. Live GPU Filters, Tonal Corrections & Layer Histogram
// ============================================================================

#[tauri::command]
pub async fn native_image_op_preview(
    doc_id: Option<String>,
    layer_id: Option<String>,
    op: ImageOpSpec,
) -> Result<RectI32, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let (lid, rect, rgba, opacity) =
        tokio::task::spawn_blocking(move || -> Result<(String, RectI32, Vec<u8>, f32), String> {
            native_engine::barrier_flush_active_stroke(true);
            let (doc_snap, scratch) = {
                let docs = documents_handle();
                let mgr = docs.read();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.clone_cow_snapshot_for_tool(), scratch)
            };
            let (lid, rect, rgba) = crate::system_perf::run_on_worker_pool(|| {
                render_image_op_layer_preview_rgba(
                    &doc_snap,
                    layer_id.as_deref(),
                    &op,
                    Some(scratch.as_ref()),
                )
            })?;
            let op_val = doc_snap.layer(&lid).map(|l| l.meta.opacity).unwrap_or(1.0);
            Ok((lid, rect, rgba, op_val))
        })
        .await
        .map_err(|e| format!("Image op preview worker failed: {e}"))??;
    if rect.is_empty() {
        native_engine::clear_tool_preview();
    } else {
        native_engine::set_tool_preview_rgba8(rect, rgba, opacity, Some(lid));
    }
    Ok(rect)
}

#[tauri::command]
pub async fn native_image_op_apply(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: Option<String>,
    op: ImageOpSpec,
) -> Result<FilterApplyResult, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(FilterApplyResult, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| apply_image_op_to_document(doc, layer_id.as_deref(), &op, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Image op apply worker failed: {e}"))??;
    native_engine::clear_tool_preview();
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

#[tauri::command]
pub async fn native_layer_histogram(
    doc_id: Option<String>,
    layer_id: Option<String>,
) -> Result<LayerHistogram, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    tokio::task::spawn_blocking(move || -> Result<LayerHistogram, String> {
        native_engine::barrier_flush_active_stroke(true);
        let (doc_snap, scratch) = {
            let docs = documents_handle();
            let mgr = docs.read();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            (doc.clone_cow_snapshot(), scratch)
        };
        compute_layer_histogram(&doc_snap, layer_id.as_deref(), Some(scratch.as_ref()))
    })
    .await
    .map_err(|e| format!("Histogram worker failed: {e}"))?
}

// ============================================================================
// 8. Vector Layer & Bézier Pen Fast Rasterization
// ============================================================================

#[tauri::command]
pub async fn native_rasterize_vector_layer(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    layer_id: String,
    strokes: Vec<VectorStrokePath>,
    record_history: Option<bool>,
) -> Result<VectorRasterResult, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(VectorRasterResult, Option<CollabLocalPixelsPayload>), String> {
        let rec = record_history.unwrap_or(true);
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| rasterize_vector_layer(doc, &layer_id, &strokes, None, rec, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Vector raster worker failed: {e}"))??;
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    // Vector layers reach peers as `vectorStrokes` metadata and every peer rasterizes them
    // itself (this command also runs for remote vector strokes), so no tiles are mirrored.
    if let Some(id) = collab.and_then(|c| c.collab_capture_id) {
        ink_engine::collab::discard_tile_capture(id);
    }
    Ok(res)
}

#[tauri::command]
pub async fn native_rasterize_bezier(
    app: tauri::AppHandle,
    doc_id: Option<String>,
    params: BezierPathParams,
) -> Result<VectorRasterResult, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let did_clone = did.clone();
    let (res, collab) = tokio::task::spawn_blocking(move || -> Result<(VectorRasterResult, Option<CollabLocalPixelsPayload>), String> {
        run_off_lock_single_layer_op(
            &did_clone,
            |doc, scratch| rasterize_bezier_path(doc, &params, scratch),
            |r| r.modified.then_some(r.layer_id.as_str()),
        )
    })
    .await
    .map_err(|e| format!("Bezier raster worker failed: {e}"))??;
    if res.modified {
        notify_after_doc_mutation(&app, &did, vec![res.layer_id.clone()]);
    }
    emit_collab_local_pixels(&app, collab);
    Ok(res)
}

// ============================================================================
// 9. Multiplayer Collab GPU Draft Fast-Path & Direct Binary Tile Delta Sync
// ============================================================================

#[tauri::command]
pub fn native_collab_remote_stroke_start(params: RemoteStrokeStartParams) {
    native_engine::remote_stroke_start(params);
}

#[tauri::command]
pub fn native_collab_remote_stroke_chunk(
    peer_id: String,
    stroke_id: String,
    points: Vec<RemoteStrokePoint>,
) {
    native_engine::remote_stroke_chunk(peer_id, stroke_id, points);
}

/// The peer lifted the pen. The draft stays on screen until the stroke's tiles are applied
/// (`native_collab_apply_tile_deltas` with `x-dispose-strokes`) or a 10 s safety timeout.
#[tauri::command]
pub fn native_collab_remote_stroke_finish(peer_id: String, stroke_id: String) {
    native_engine::remote_stroke_finish(peer_id, stroke_id);
}

/// Drops every live draft on a layer (peer deleted / cleared it).
#[tauri::command]
pub fn native_collab_remote_layer_dispose(layer_id: String) {
    native_engine::remote_layer_dispose(layer_id);
}

/// Drops every live draft (document replaced by a sync, disconnected).
#[tauri::command]
pub fn native_collab_remote_drafts_clear() {
    native_engine::remote_drafts_clear();
}

#[tauri::command]
pub fn native_collab_remote_stroke_dispose(peer_id: String, stroke_id: String) {
    native_engine::remote_stroke_dispose(peer_id, stroke_id);
}

#[tauri::command]
pub fn native_collab_remote_peer_dispose(peer_id: String) {
    native_engine::remote_peer_dispose(peer_id);
}

/// Encodes selected (or all) tiles of a layer into a length-prefixed binary batch:
/// `[count: u32 LE, (len: u32 LE, tile_packet_bytes...)...]`, byte-for-byte compatible
/// with `src-tauri/src/server.rs` `CODE_TILE_DELTA`!
#[tauri::command]
pub async fn native_collab_encode_tiles(
    doc_id: Option<String>,
    layer_id: String,
    coords: Option<Vec<TileCoordDto>>,
    capture_id: Option<u64>,
) -> Result<tauri::ipc::Response, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let packed = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let coord_vec: Option<Vec<TileCoord>> =
            coords.map(|v| v.into_iter().map(|c| TileCoord::new(c.tx, c.ty)).collect());
        // Prefer the CoW capture taken inside the stroke commit / history step: it holds exactly
        // the tiles that operation produced, even if the document has moved on since.
        let captured =
            capture_id.and_then(|id| ink_engine::collab::take_captured_layer(id, &layer_id));
        let packets = if let Some(capture) = captured {
            let scratch = {
                let docs = documents_handle();
                let mgr = docs.read();
                std::sync::Arc::clone(mgr.scratch_backend())
            };
            ink_engine::collab::encode_captured_tile_packets(
                &capture,
                coord_vec.as_deref(),
                Some(scratch.as_ref()),
            )?
        } else {
            let (doc_snap, scratch) = {
                let docs = documents_handle();
                let mgr = docs.read();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.clone_cow_snapshot(), scratch)
            };
            encode_layer_tile_packets(
                &doc_snap,
                &layer_id,
                coord_vec.as_deref(),
                Some(scratch.as_ref()),
            )?
        };
        let total: usize = 4 + packets.iter().map(|p| 4 + p.len()).sum::<usize>();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(&(packets.len() as u32).to_le_bytes());
        for pkt in packets {
            out.extend_from_slice(&(pkt.len() as u32).to_le_bytes());
            out.extend_from_slice(&pkt);
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("Collab encode tiles worker failed: {e}"))??;
    Ok(tauri::ipc::Response::new(packed))
}

/// Applies a single binary `CODE_TILE_DELTA` packet directly into Rust's `SparseLayerGrid`,
/// notifies the DX12 GPU remote draft manager for zero-flicker handoff, and triggers redraw!
#[tauri::command]
pub async fn native_collab_apply_tile_delta(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<AppliedTileDeltaInfo, String> {
    // Android delivers raw-body invokes as a JSON envelope; the crate-root
    // helpers accept both the real IPC headers/body and that envelope.
    let doc_id_hdr = crate::header_opt_str(&request, "x-doc-id").filter(|s| !s.is_empty());
    let layer_id = crate::header_str(&request, "x-layer-id")?;
    let bump_epoch = crate::header_value(&request, "x-bump-epoch")
        .map(|s| s == "1" || s.eq_ignore_ascii_case("true"))
        .unwrap_or(true);
    let body = crate::raw_body(&request)?.into_owned();

    tauri::async_runtime::spawn_blocking(move || -> Result<AppliedTileDeltaInfo, String> {
        let did = resolve_doc_id(doc_id_hdr.as_deref())?;
        let info = {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            apply_tile_delta_packet(doc, &layer_id, &body, bump_epoch, Some(scratch.as_ref()))?
        };
        native_engine::sync_active_document();
        emit_doc_pixels_changed(&app, &did, vec![layer_id.clone()]);
        native_docs::spawn_thumbnail_generation(app, did, vec![layer_id]);
        Ok(info)
    })
    .await
    .map_err(|e| format!("Collab apply tile delta worker failed: {e}"))?
}

/// Applies an ordered batch of binary `CODE_TILE_DELTA` tile packets in ONE call.
///
/// Body layout: `[count: u32 LE] ([layer_id_len: u16 LE][layer_id utf8][pkt_len: u32 LE][pkt])*`.
///
/// Compared to one `native_collab_apply_tile_delta` invoke per tile this:
/// - preserves arrival order (concurrent per-tile `spawn_blocking` tasks could apply a SUBRECT
///   patch before the full tile it patches -> corrupted tiles on the receiver),
/// - takes the document write lock once per frame instead of once per tile, so remote strokes
///   no longer stall the local user's live stroke on lock contention,
/// - triggers a single document re-sync and NO per-tile thumbnail regeneration (the frontend
///   already requests debounced layer thumbnails after each applied batch).
///
/// Optional `x-dispose-strokes` header (percent-encoded JSON `[[peerId, strokeId], ...]`): the
/// live drafts of those finished strokes are dropped in the SAME engine step that re-syncs the
/// document (sent while the document write lock is still held), so the frame that first shows
/// the committed tiles no longer draws the draft — no flash, no double-darkening.
#[tauri::command]
pub async fn native_collab_apply_tile_deltas(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<u32, String> {
    // Android delivers raw-body invokes as a JSON envelope; the crate-root
    // helpers accept both the real IPC headers/body and that envelope.
    let doc_id_hdr = crate::header_opt_str(&request, "x-doc-id").filter(|s| !s.is_empty());
    let bump_epoch = crate::header_value(&request, "x-bump-epoch")
        .map(|s| s == "1" || s.eq_ignore_ascii_case("true"))
        .unwrap_or(true);
    let mut dispose_strokes: Vec<(String, String)> = crate::header_opt_str(&request, "x-dispose-strokes")
        .and_then(|s| serde_json::from_str::<Vec<(String, String)>>(&s).ok())
        .unwrap_or_default();
    let body = crate::raw_body(&request)?.into_owned();

    tauri::async_runtime::spawn_blocking(move || -> Result<u32, String> {
        let entries = parse_tile_delta_batch(&body)?;
        if entries.is_empty() {
            if !dispose_strokes.is_empty() {
                native_engine::remote_strokes_handoff(dispose_strokes);
            }
            return Ok(0);
        }
        let did = resolve_doc_id(doc_id_hdr.as_deref())?;
        let mut applied_layers: Vec<String> = Vec::new();
        let mut applied_count: u32 = 0;
        {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            for (layer_id, pkt) in &entries {
                match apply_tile_delta_packet(doc, layer_id, pkt, bump_epoch, Some(scratch.as_ref()))
                {
                    Ok(_) => {
                        applied_count += 1;
                        applied_layers.push(layer_id.to_string());
                    }
                    Err(e) => {
                        eprintln!("[collab] tile delta for layer '{layer_id}' rejected: {e}");
                    }
                }
            }
            // Still under the write lock: the engine cannot render the new tiles before it
            // has the handoff (draft drop + doc sync) queued.
            if !dispose_strokes.is_empty() {
                native_engine::remote_strokes_handoff(std::mem::take(&mut dispose_strokes));
            } else if applied_count > 0 {
                native_engine::sync_active_document();
            }
        }
        if applied_count > 0 {
            applied_layers.dedup();
            emit_doc_pixels_changed(&app, &did, applied_layers);
        }
        Ok(applied_count)
    })
    .await
    .map_err(|e| format!("Collab apply tile delta batch worker failed: {e}"))?
}

fn parse_tile_delta_batch(body: &[u8]) -> Result<Vec<(&str, &[u8])>, String> {
    if body.len() < 4 {
        return Ok(Vec::new());
    }
    let count = u32::from_le_bytes([body[0], body[1], body[2], body[3]]) as usize;
    let mut out = Vec::with_capacity(count.min(4096));
    let mut off = 4usize;
    for _ in 0..count {
        if off + 2 > body.len() {
            return Err("Truncated tile batch (layer id length)".to_string());
        }
        let id_len = u16::from_le_bytes([body[off], body[off + 1]]) as usize;
        off += 2;
        if id_len == 0 || off + id_len > body.len() {
            return Err("Truncated tile batch (layer id)".to_string());
        }
        let layer_id = std::str::from_utf8(&body[off..off + id_len])
            .map_err(|_| "Tile batch layer id is not UTF-8".to_string())?;
        off += id_len;
        if off + 4 > body.len() {
            return Err("Truncated tile batch (packet length)".to_string());
        }
        let pkt_len =
            u32::from_le_bytes([body[off], body[off + 1], body[off + 2], body[off + 3]]) as usize;
        off += 4;
        if off + pkt_len > body.len() {
            return Err("Truncated tile batch (packet)".to_string());
        }
        out.push((layer_id, &body[off..off + pkt_len]));
        off += pkt_len;
    }
    Ok(out)
}

#[tauri::command]
pub async fn native_collab_encode_mask(
    doc_id: Option<String>,
    layer_id: String,
) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let did = resolve_doc_id(doc_id.as_deref())?;
        let (doc_snap, scratch) = {
            let docs = documents_handle();
            let mgr = docs.read();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            (doc.clone_cow_snapshot(), scratch)
        };
        encode_layer_mask_packet(&doc_snap, &layer_id, Some(scratch.as_ref()))
    })
    .await
    .map_err(|e| format!("Collab encode mask worker failed: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn native_collab_apply_mask(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    // Android delivers raw-body invokes as a JSON envelope; the crate-root
    // helpers accept both the real IPC headers/body and that envelope.
    let doc_id_hdr = crate::header_opt_str(&request, "x-doc-id").filter(|s| !s.is_empty());
    let layer_id = crate::header_str(&request, "x-layer-id")?;
    let body = crate::raw_body(&request)?.into_owned();

    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let did = resolve_doc_id(doc_id_hdr.as_deref())?;
        {
            let docs = documents_handle();
            let mut mgr = docs.write();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document_mut(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            apply_layer_mask_packet(doc, &layer_id, &body, Some(scratch.as_ref()))?;
        }
        native_engine::sync_active_document();
        emit_doc_pixels_changed(&app, &did, vec![layer_id.clone()]);
        native_docs::spawn_thumbnail_generation(app, did, vec![layer_id]);
        Ok(())
    })
    .await
    .map_err(|e| format!("Collab apply mask worker failed: {e}"))?
}

/// Exact per-layer / per-tile state checksum for `STATE_CHECKSUM_AUDIT` (effectively visible
/// layers only, full-content FNV-1a tile digests cached by tile version).
#[tauri::command]
pub async fn native_collab_state_checksum(
    doc_id: Option<String>,
) -> Result<ink_engine::collab::DocumentStateChecksum, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    tokio::task::spawn_blocking(move || -> Result<_, String> {
        let (doc_snap, scratch) = {
            let docs = documents_handle();
            let mgr = docs.read();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            (doc.clone_cow_snapshot(), scratch)
        };
        Ok(ink_engine::collab::compute_document_state_checksum(
            &doc_snap,
            Some(scratch.as_ref()),
        ))
    })
    .await
    .map_err(|e| format!("Collab state checksum worker failed: {e}"))?
}

#[tauri::command]
pub async fn native_collab_checksum(doc_id: Option<String>) -> Result<String, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        let (doc_snap, scratch) = {
            let docs = documents_handle();
            let mgr = docs.read();
            let scratch = std::sync::Arc::clone(mgr.scratch_backend());
            let doc = mgr
                .get_document(&did)
                .ok_or_else(|| format!("Document not found: {did}"))?;
            (doc.clone_cow_snapshot(), scratch)
        };
        Ok(compute_document_checksum(&doc_snap, Some(scratch.as_ref())))
    })
    .await
    .map_err(|e| format!("Collab checksum worker failed: {e}"))?
}

// ============================================================================
// 10. Zero-Canvas Image Export, Import & Layer Read (for PNG/JPEG/WebP/PSD)
// ============================================================================

#[tauri::command]
pub async fn native_engine_export_image(
    doc_id: Option<String>,
    format: String,
    quality: Option<f32>,
    options: Option<FlattenOptions>,
) -> Result<tauri::ipc::Response, String> {
    let q = quality.unwrap_or(0.92);
    let opts = options.unwrap_or_default();
    let (_, _, encoded) = tokio::task::spawn_blocking(move || {
        native_engine::barrier_flush_active_stroke(true);
        native_docs::export_document_image_bytes(doc_id, &format, q, opts)
    })
    .await
    .map_err(|e| format!("Native image export worker failed: {e}"))??;
    Ok(tauri::ipc::Response::new(encoded))
}

#[tauri::command]
pub async fn native_engine_import_image_layer(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<DocumentMetaSnapshot, String> {
    let doc_id_hdr = request
        .headers()
        .get("x-doc-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| crate::percent_decode(s).ok())
        .filter(|s| !s.is_empty());
    let layer_id = request
        .headers()
        .get("x-layer-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| crate::percent_decode(s).ok())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing x-layer-id header".to_string())?;
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| crate::percent_decode(s).ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Imported Image".to_string());
    let offset_x = request
        .headers()
        .get("x-offset-x")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<i32>().ok());
    let offset_y = request
        .headers()
        .get("x-offset-y")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<i32>().ok());
    let record_history = request
        .headers()
        .get("x-record-history")
        .and_then(|v| v.to_str().ok())
        .map(|s| s != "0" && !s.eq_ignore_ascii_case("false"))
        .unwrap_or(true);
    let owned = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.to_vec(),
        _ => return Err("Expected raw binary image bytes".to_string()),
    };
    let did = resolve_doc_id(doc_id_hdr.as_deref())?;
    let did_for_emit = did.clone();
    let (snap, collab) = tokio::task::spawn_blocking(move || {
        native_docs::import_image_as_layer(
            &did,
            layer_id,
            name,
            &owned,
            offset_x,
            offset_y,
            record_history,
        )
    })
    .await
    .map_err(|e| format!("Image import worker failed: {e}"))??;
    if record_history {
        let _ = app.emit(
            native_engine::EVENT_HISTORY,
            native_engine::NativeHistoryEventPayload {
                doc_id: did_for_emit,
                history: snap.history.clone(),
            },
        );
    }
    emit_collab_local_pixels(&app, collab);
    Ok(snap)
}

/// Returns tight non-empty layer pixels as `[has: u8, x: i32 LE, y: i32 LE, w: u32 LE, h: u32 LE, rgba8...]`
/// so PSD export can pass `ImageData` straight to `ag-psd` without allocating any `<canvas>`.
#[tauri::command]
pub async fn native_engine_read_layer_rgba(
    doc_id: Option<String>,
    layer_id: String,
) -> Result<tauri::ipc::Response, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        native_engine::barrier_flush_active_stroke(true);
        let Some((x, y, w, h, rgba)) = native_docs::read_layer_bounds_rgba(&did, &layer_id)? else {
            return Ok(vec![0u8]);
        };
        let mut out = Vec::with_capacity(17 + rgba.len());
        out.push(1u8);
        out.extend_from_slice(&x.to_le_bytes());
        out.extend_from_slice(&y.to_le_bytes());
        out.extend_from_slice(&w.to_le_bytes());
        out.extend_from_slice(&h.to_le_bytes());
        out.extend_from_slice(&rgba);
        Ok(out)
    })
    .await
    .map_err(|e| format!("Read layer RGBA worker failed: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Returns layer mask as `[has: u8, default_val: u8, w: u32 LE, h: u32 LE, rgba8...]` for zero-canvas PSD export.
#[tauri::command]
pub async fn native_engine_read_layer_mask_rgba(
    doc_id: Option<String>,
    layer_id: String,
) -> Result<tauri::ipc::Response, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        native_engine::barrier_flush_active_stroke(true);
        let Some((w, h, def_val, rgba)) = native_docs::read_layer_mask_rgba(&did, &layer_id)? else {
            return Ok(vec![0u8]);
        };
        let mut out = Vec::with_capacity(10 + rgba.len());
        out.push(1u8);
        out.push(def_val);
        out.extend_from_slice(&w.to_le_bytes());
        out.extend_from_slice(&h.to_le_bytes());
        out.extend_from_slice(&rgba);
        Ok(out)
    })
    .await
    .map_err(|e| format!("Read layer mask worker failed: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

// ================= Phase 2 Hard Cutover: Rust-first vector runtime =================
// Bug #7 fix: all four commands now route through the engine (EngineCommand::VectorStroke*),
// which owns the in-flight stroke state and uses its LIVE CameraState for canvas→doc
// conversion. The old detached `ACTIVE_VECTOR_IN_FLIGHT` static + `CameraState::default()`
// camera are gone — the engine's real camera and in-flight state are the single source
// of truth, identical to the WASM path.

#[tauri::command]
pub fn native_engine_vector_begin(
    doc_id: Option<String>,
    layer_id: String,
    temp_id: String,
    style: ink_engine::vector::ActiveVectorToolStyle,
    sample: ink_engine::vector::RawPointerSample,
) -> Result<(), String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    native_engine::vector_stroke_begin(did, layer_id, temp_id, style, sample);
    Ok(())
}

#[tauri::command]
pub fn native_engine_vector_push_points(
    doc_id: Option<String>,
    layer_id: String,
    temp_id: String,
    samples: Vec<ink_engine::vector::RawPointerSample>,
) -> Result<(), String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    native_engine::vector_stroke_push_points(did, layer_id, temp_id, samples);
    Ok(())
}

#[tauri::command]
pub fn native_engine_vector_end(
    doc_id: Option<String>,
    layer_id: String,
    temp_id: String,
    defer_to_host: Option<bool>,
) -> Result<Option<ink_engine::vector::VectorStrokeEndResult>, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let defer = defer_to_host.unwrap_or(false);
    Ok(native_engine::vector_stroke_end(did, layer_id, temp_id, defer))
}

#[tauri::command]
pub fn native_engine_vector_cancel(
    doc_id: Option<String>,
    layer_id: String,
    temp_id: String,
) -> Result<(), String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    native_engine::vector_stroke_cancel(did, layer_id, temp_id);
    Ok(())
}

/// D2.1: Layer-wide brush swap for vector layers.
#[tauri::command]
pub fn native_engine_vector_set_layer_brush(
    doc_id: Option<String>,
    layer_id: String,
    brush_config: serde_json::Value,
    preset_key: Option<String>,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let (layer_brush_rev, preview_gen) = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let state = layer
            .meta
            .vector_strokes
            .get_or_insert_with(ink_engine::vector::VectorLayerState::new);
        // Derive layer-wide stroke defaults from the brush config.
        let defaults =
            serde_json::from_value::<ink_engine::vector::StrokeDefaultDynamics>(brush_config.clone())
                .unwrap_or_default();
        let brush_hash = ink_engine::io::content_store::stored_hash(&brush_config);
        doc.content_store.insert(
            brush_hash.clone(),
            ink_engine::io::content_store::StoredContent::Brush {
                config: brush_config.clone(),
                preset_key,
            },
        );
        let rev = state.set_layer_brush(Some(brush_hash.clone()), Some(defaults));
        layer.grid.bump_version();
        doc.command_log.append(
            ink_engine::io::command_log::DocOp::ChangeLayerBrush {
                layer_id: layer_id.clone(),
                brush_config,
                brush_hash: Some(brush_hash.clone()),
            },
        );
        doc.preview_gen = doc.preview_gen.wrapping_add(1);
        (rev, doc.preview_gen)
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({
        "layerBrushRev": layer_brush_rev,
        "previewGen": preview_gen,
    }))
}

#[tauri::command]
pub fn native_engine_vector_promote_pending(
    doc_id: Option<String>,
    layer_id: String,
    temp_id: String,
    vec_num: u64,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let promoted = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let state = layer
            .meta
            .vector_strokes
            .as_mut()
            .ok_or("Vector state missing")?;
        let promoted = state
            .promote_pending(&temp_id, vec_num)
            .map_err(|e| format!("promote_pending failed: {e:?}"))?;
        layer.grid.bump_version();
        promoted
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "vecNum": promoted.vec_num, "bounds": promoted.bounds, "rev": promoted.rev }))
}

#[tauri::command]
pub fn native_engine_vector_add_strokes(
    doc_id: Option<String>,
    layer_id: String,
    strokes: Vec<ink_engine::vector::VectorStroke>,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let vec_nums = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let state = layer
            .meta
            .vector_strokes
            .get_or_insert_with(ink_engine::vector::VectorLayerState::new);
        let nums = state.add_strokes(strokes);
        layer.grid.bump_version();
        nums
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "vecNums": vec_nums }))
}

#[tauri::command]
pub fn native_engine_vector_patch(
    doc_id: Option<String>,
    layer_id: String,
    vec_num: u64,
    patch: ink_engine::vector::VectorStrokePatch,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let rev = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let state = layer
            .meta
            .vector_strokes
            .as_mut()
            .ok_or("Vector state missing")?;
        let rev = state.patch_stroke(vec_num, patch);
        layer.grid.bump_version();
        rev
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "rev": rev }))
}

#[tauri::command]
pub fn native_engine_vector_transform(
    doc_id: Option<String>,
    layer_id: String,
    vec_num: u64,
    transform: [f64; 6],
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let rev = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let state = layer
            .meta
            .vector_strokes
            .as_mut()
            .ok_or("Vector state missing")?;
        let new_bounds = state
            .strokes
            .get(&vec_num)
            .map(|s| ink_engine::vector::compute_world_bounds(&s.knots, &transform, s.base_width))
            .unwrap_or_default();
        let rev = state.transform_stroke(vec_num, transform, new_bounds);
        layer.grid.bump_version();
        rev
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "rev": rev }))
}

#[tauri::command]
pub fn native_engine_vector_update_geometry(
    doc_id: Option<String>,
    layer_id: String,
    vec_num: u64,
    knots: Vec<ink_engine::vector::VectorKnot>,
    closed: bool,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let rev = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let state = layer
            .meta
            .vector_strokes
            .as_mut()
            .ok_or("Vector state missing")?;
        let new_bounds = state
            .strokes
            .get(&vec_num)
            .map(|s| ink_engine::vector::compute_world_bounds(&knots, &s.transform, s.base_width))
            .unwrap_or_default();
        let rev = state.update_geometry(vec_num, knots, closed, new_bounds);
        layer.grid.bump_version();
        rev
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "rev": rev }))
}

#[tauri::command]
pub fn native_engine_vector_delete(
    doc_id: Option<String>,
    layer_id: String,
    vec_num: u64,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let deleted = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let deleted = layer
            .meta
            .vector_strokes
            .as_mut()
            .and_then(|s| s.delete_stroke(vec_num))
            .is_some();
        if deleted {
            layer.grid.bump_version();
        }
        deleted
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "deleted": deleted }))
}

#[tauri::command]
pub fn native_engine_vector_reorder(
    doc_id: Option<String>,
    layer_id: String,
    vec_num: u64,
    to_index: usize,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let moved = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let moved = layer
            .meta
            .vector_strokes
            .as_mut()
            .is_some_and(|s| s.reorder_stroke(vec_num, to_index));
        if moved {
            layer.grid.bump_version();
        }
        moved
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "moved": moved }))
}

#[tauri::command]
pub fn native_engine_vector_undo(
    doc_id: Option<String>,
    layer_id: String,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let undone = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let undone = layer
            .meta
            .vector_strokes
            .as_mut()
            .and_then(|s| s.undo())
            .is_some();
        if undone {
            layer.grid.bump_version();
        }
        undone
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "undone": undone }))
}

#[tauri::command]
pub fn native_engine_vector_redo(
    doc_id: Option<String>,
    layer_id: String,
) -> Result<serde_json::Value, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let redone = {
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&did)
            .ok_or_else(|| format!("Document not found: {did}"))?;
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let redone = layer
            .meta
            .vector_strokes
            .as_mut()
            .and_then(|s| s.redo())
            .is_some();
        if redone {
            layer.grid.bump_version();
        }
        redone
    };
    native_engine::sync_active_document();
    Ok(serde_json::json!({ "redone": redone }))
}

#[tauri::command]
pub fn native_engine_vector_get_summary(
    doc_id: Option<String>,
    layer_id: String,
) -> Result<ink_engine::vector::VectorLayerSummary, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let mgr = docs.read();
    Ok(mgr
        .get_document(&did)
        .and_then(|d| d.layer(&layer_id))
        .and_then(|l| l.meta.vector_strokes.as_ref())
        .map(|s| s.summary())
        .unwrap_or_else(|| ink_engine::vector::VectorLayerState::default().summary()))
}

#[tauri::command]
pub fn native_engine_vector_get_stroke(
    doc_id: Option<String>,
    layer_id: String,
    vec_num: u64,
) -> Result<Option<ink_engine::vector::VectorStroke>, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let mgr = docs.read();
    Ok(mgr
        .get_document(&did)
        .and_then(|d| d.layer(&layer_id))
        .and_then(|l| l.meta.vector_strokes.as_ref())
        .and_then(|s| s.strokes.get(&vec_num))
        .map(|arc| (**arc).clone()))
}

#[tauri::command]
pub fn native_engine_vector_hit_test(
    doc_id: Option<String>,
    layer_id: String,
    doc_x: f64,
    doc_y: f64,
    tolerance: Option<f64>,
) -> Result<Option<u64>, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let tol = tolerance.unwrap_or(6.0);
    let docs = native_docs::documents_handle();
    let mgr = docs.read();
    Ok(mgr
        .get_document(&did)
        .and_then(|d| d.layer(&layer_id))
        .and_then(|l| l.meta.vector_strokes.as_ref())
        .and_then(|s| ink_engine::vector::hit_test_layer(s, doc_x, doc_y, tol)))
}

#[tauri::command]
pub fn native_engine_vector_export_layer(
    doc_id: Option<String>,
    layer_id: String,
) -> Result<ink_engine::vector::VectorLayerState, String> {
    let did = resolve_doc_id(doc_id.as_deref())?;
    let docs = native_docs::documents_handle();
    let mgr = docs.read();
    Ok(mgr
        .get_document(&did)
        .and_then(|d| d.layer(&layer_id))
        .and_then(|l| l.meta.vector_strokes.as_ref())
        .cloned()
        .unwrap_or_default())
}

// ── Upstream v2.4.0 command stubs ──

#[tauri::command]
pub async fn native_easy_fill_preview(_doc_id: Option<String>, _params: serde_json::Value, _options: serde_json::Value) -> Result<tauri::ipc::Response, String> {
    Err("native_easy_fill_preview: not yet ported".into())
}

#[tauri::command]
pub async fn native_easy_fill_doc(_app: tauri::AppHandle, _doc_id: Option<String>, _params: serde_json::Value) -> Result<serde_json::Value, String> {
    Err("native_easy_fill_doc: not yet ported".into())
}

#[tauri::command]
pub async fn native_collab_shadow(_op: String, _doc_id: Option<String>, _layer_id: Option<String>, _version: Option<u32>) -> Result<Vec<serde_json::Value>, String> {
    Err("native_collab_shadow: not yet ported".into())
}

#[tauri::command]
pub async fn native_engine_render_prores_frame(_doc_id: Option<String>, _options: Option<serde_json::Value>) -> Result<tauri::ipc::Response, String> {
    Err("native_engine_render_prores_frame: not yet ported".into())
}

#[tauri::command]
pub async fn native_engine_layer_content_bounds(_doc_id: Option<String>, _layer_ids: Vec<String>) -> Result<Option<ink_engine::tiles::RectI32>, String> {
    Err("native_engine_layer_content_bounds: not yet ported".into())
}

#[tauri::command]
pub async fn native_engine_painted_layers(_doc_id: Option<String>, _points: Vec<serde_json::Value>) -> Result<Vec<String>, String> {
    Err("native_engine_painted_layers: not yet ported".into())
}
