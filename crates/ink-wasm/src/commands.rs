//! TASK-208 — command mapping: `native_engine_*` (Tauri IPC names) → WASM engine ops.
//!
//! Core Drawing set replicated from `src-tauri/src/native_docs.rs` + `native_tools.rs`
//! handler logic against `EngineHandle::documents()` (the same shared `DocumentManager`
//! the native path uses). Collab probe/finish is native-only and skipped on Web.
//! Storage/IO + native-only groups return safe no-op values so the React UI never sees
//! an unhandled rejection (full OPFS persistence lands in TASK-209).

use super::app::WasmApp;
use crate::collab_args::{
    parse_dispose_strokes, parse_tile_delta_batch, percent_decode, remote_stroke_points,
    remote_stroke_start_params,
};
use ink_engine::collab::{
    apply_layer_mask_packet, apply_tile_delta_packet, compute_document_checksum,
    compute_document_state_checksum, encode_captured_tile_packets, encode_layer_mask_packet,
    encode_layer_tile_packets, set_tile_capture_enabled, take_captured_layer, RemoteStrokePoint,
    RemoteStrokeStartParams,
};
use ink_engine::types::{CameraState, EngineCommand, NativeInputSample, ViewportRect};
use ink_engine::TileCoord;
// [NJN] Seam #1: NJN command payload.
use ink_engine::NjnCommand;
use serde_json::{json, Value};

// ---- arg helpers (camelCase, Tauri IPC style) ----

fn f32_arg(args: &Value, key: &str, default: f32) -> f32 {
    args.get(key).and_then(Value::as_f64).unwrap_or(default as f64) as f32
}
fn u32_arg(args: &Value, key: &str, default: u32) -> u32 {
    args.get(key).and_then(Value::as_u64).unwrap_or(default as u64) as u32
}
fn u64_arg(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}
fn i32_arg(args: &Value, key: &str, default: i32) -> i32 {
    args.get(key).and_then(Value::as_i64).unwrap_or(default as i64) as i32
}
fn str_arg(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(|s| s.to_string())
}
fn bool_arg(args: &Value, key: &str, default: bool) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn doc_id_of(app: &WasmApp, args: &Value) -> String {
    str_arg(args, "docId").unwrap_or_else(|| app.doc_id.clone())
}

/// Active document id for a collab command: explicit `docId` arg, else the
/// `x-doc-id` raw-body header, else the DocumentManager's active document.
/// `WasmApp::doc_id` is only the initial wasm document and is never updated by
/// create/switch, so it must not be the fallback for a synced collab document.
fn collab_doc_id(
    app: &WasmApp,
    args: &Value,
    headers: Option<&serde_json::Map<String, Value>>,
) -> String {
    if let Some(id) = str_arg(args, "docId").filter(|s| !s.is_empty()) {
        return id;
    }
    if let Some(id) = headers.and_then(|h| h.get("x-doc-id")).and_then(Value::as_str) {
        let id = percent_decode(id);
        if !id.is_empty() {
            return id;
        }
    }
    app.handle
        .documents()
        .read()
        .active_document_id()
        .map(|s| s.to_string())
        .unwrap_or_else(|| app.doc_id.clone())
}

fn collab_header<'a>(
    headers: Option<&'a serde_json::Map<String, Value>>,
    key: &str,
) -> Option<&'a str> {
    headers.and_then(|h| h.get(key)).and_then(Value::as_str)
}

fn raw_body(args: &Value) -> Result<Vec<u8>, String> {
    typed_arg::<Vec<u8>>(args, "__rawBody")?.ok_or_else(|| "missing __rawBody".to_string())
}

/// Parse a required/optional typed arg out of the JSON args.
fn typed_arg<T: for<'de> serde::Deserialize<'de>>(args: &Value, key: &str) -> Result<Option<T>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => serde_json::from_value::<T>(v.clone())
            .map(Some)
            .map_err(|e| format!("{key}: {e}")),
    }
}

/// Snapshot a document as JSON.
fn snap_json(doc: &ink_engine::document::Document) -> Result<Value, String> {
    serde_json::to_value(doc.snapshot_meta()).map_err(|e| e.to_string())
}

/// barrier-flush (optional) → mutate via DocumentManager → sync, mirroring native_docs.
fn doc_mutation<T>(
    app: &mut WasmApp,
    args: &Value,
    barrier: bool,
    f: impl FnOnce(&mut ink_engine::document::Document) -> Result<T, String>,
) -> Result<T, String> {
    let doc_id = doc_id_of(app, args);
    if barrier {
        app.handle.barrier_flush_active_stroke(true);
    }
    let result = {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(&doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        f(doc)?
    };
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(result)
}

// ---- packed Float32Array sample parsing (phase-B hot path; no JSON) ----

/// Per-sample float layout: physX, physY, pressure, tiltX, tiltY, twist, timestampMs, phase, buttons.
pub const F32_SAMPLE_FLOATS: usize = 9;

/// Bake/raster ingest (TASK-208 web wiring): mirrors `native_docs::ingest_dirty_rect` —
/// barrier-flush active strokes, write raw bytes into the layer grid through the engine
/// Document API (tile writes + dirty-for-render + history handled engine-side), then sync
/// the active document so the compositor picks up the new pixels.
pub fn ingest_dirty_rect(
    app: &mut WasmApp,
    doc_id: &str,
    layer_id: &str,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    is_mask: bool,
    record_history: bool,
    action_type: &str,
    label: &str,
    peer_id: Option<String>,
    stroke_id: Option<String>,
    bytes: &[u8],
) -> Result<Value, String> {
    app.handle.barrier_flush_active_stroke(true);
    let result = {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let scratch = std::sync::Arc::clone(mgr.scratch_backend());
        let doc = mgr
            .get_document_mut(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        let rect = ink_engine::RectI32::new(x, y, width.max(0) as u32, height.max(0) as u32);
        doc.ingest_dirty_rect(
            layer_id,
            rect,
            bytes,
            is_mask,
            record_history,
            action_type,
            label,
            peer_id,
            stroke_id,
            Some(scratch.as_ref()),
        )?;
        snap_json(doc)
    };
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    result
}

/// Decoupled `PdfLinked` GPU quad upload (PR 6): writes transient RGBA8 bytes into a
/// layer's `base` or `lod` quad slot without touching `SparseLayerGrid` or recording history.
#[allow(clippy::too_many_arguments)]
pub fn set_layer_quad(
    app: &mut WasmApp,
    doc_id: &str,
    layer_id: &str,
    slot: &str,
    doc_rect: [f32; 4],
    width: u32,
    height: u32,
    bytes: &[u8],
) -> Result<Value, String> {
    let slot_enum = ink_engine::LayerQuadSlot::parse(slot)?;
    let version = {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        doc.set_layer_quad(layer_id, slot_enum, doc_rect, width, height, bytes.to_vec())?
    };
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(json!({ "version": version, "slot": slot_enum.as_str() }))
}

/// Clears one slot (`Some("base" | "lod")`) or both slots (`None`) of a layer's transient quad.
pub fn clear_layer_quad(
    app: &mut WasmApp,
    doc_id: &str,
    layer_id: &str,
    slot: Option<&str>,
) -> Result<Value, String> {
    let slot_enum = match slot {
        Some(s) if !s.is_empty() => Some(ink_engine::LayerQuadSlot::parse(s)?),
        _ => None,
    };
    {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        doc.clear_layer_quad(layer_id, slot_enum)?;
    }
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(json!({ "cleared": true }))
}

// ---------------------------------------------------------------------------
// Continuous Scroll — World-Space layout + neighbor ghost slots (Phase 1)
// ---------------------------------------------------------------------------

/// One neighbor ghost slot as passed from JS (serde-wasm-bindgen).
#[derive(serde::Deserialize)]
pub struct NeighborSlotArg {
    #[serde(rename = "pageId")]
    pub page_id: String,
    /// `[x, y, w, h]` in active-page-relative World-Space pixels.
    #[serde(rename = "worldRect")]
    pub world_rect: [f32; 4],
    /// Straight RGBA paper backdrop `[r, g, b, a]` (0..1).
    #[serde(rename = "backdrop")]
    pub backdrop: [f32; 4],
    pub opacity: f32,
}

/// Continuous Scroll — pushes the notebook's World-Space layout bounds (active-page-relative)
/// to the engine. Engine-level bookkeeping: the camera pan is re-clamped so scrolling flows
/// smoothly across all pages instead of the single-artboard bounds.
pub fn set_world_layout(
    app: &mut WasmApp,
    bounds: [f32; 4],
    active_rect: [f32; 4],
) -> Result<Value, String> {
    if bounds.iter().chain(active_rect.iter()).any(|v| !v.is_finite()) {
        return Err("World layout bounds must be finite".to_string());
    }
    app.handle
        .send_command(EngineCommand::Njn(NjnCommand::SetWorldLayout(Some(
            ink_engine::WorldLayoutBounds {
                bounds,
                active_rect,
            },
        ))));
    Ok(json!({ "applied": true }))
}

/// Continuous Scroll — clears the World-Space layout (back to single-page camera clamping).
pub fn clear_world_layout(app: &mut WasmApp) -> Result<Value, String> {
    app.handle.send_command(EngineCommand::Njn(NjnCommand::SetWorldLayout(None)));
    Ok(json!({ "cleared": true }))
}

/// Continuous Scroll — replaces the document's neighbor ghost slot list (display-only;
/// never serialized). Mirrors `set_layer_quad`'s zero-copy contract: geometry only —
/// pixel data arrives separately via [`set_neighbor_slot_texture`].
pub fn set_neighbor_page_slots(
    app: &mut WasmApp,
    doc_id: &str,
    slots: &[NeighborSlotArg],
) -> Result<Value, String> {
    let count = slots.len();
    let slots: Vec<ink_engine::NeighborPageSlot> = slots
        .iter()
        .map(|s| ink_engine::NeighborPageSlot {
            page_id: s.page_id.clone(),
            world_rect: s.world_rect,
            backdrop_rgba: s.backdrop,
            opacity: s.opacity,
        })
        .collect();
    {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        doc.set_neighbor_page_slots(slots)?;
    }
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(json!({ "slots": count }))
}

/// Continuous Scroll — uploads (or, with empty `bytes`, removes) the ghost preview texture
/// for one neighbor page. Mirrors `set_layer_quad`'s zero-copy `&[u8]` borrow + versioning.
pub fn set_neighbor_slot_texture(
    app: &mut WasmApp,
    doc_id: &str,
    page_id: &str,
    width: u32,
    height: u32,
    bytes: &[u8],
) -> Result<Value, String> {
    let version = {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        doc.set_neighbor_slot_texture(page_id, width, height, bytes.to_vec())?
    };
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(json!({ "version": version, "pageId": page_id }))
}

/// Continuous Scroll — clears all ghost slots + pixel data for the document.
pub fn clear_neighbor_page_slots(app: &mut WasmApp, doc_id: &str) -> Result<Value, String> {
    {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let doc = mgr
            .get_document_mut(doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        doc.clear_neighbor_page_slots();
    }
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(json!({ "cleared": true }))
}

pub fn parse_f32_samples(buf: &[f32], backend: u8) -> Result<Vec<NativeInputSample>, String> {
    if buf.len() % F32_SAMPLE_FLOATS != 0 {
        return Err(format!(
            "sample buffer length {} is not a multiple of {}",
            buf.len(),
            F32_SAMPLE_FLOATS
        ));
    }
    let count = buf.len() / F32_SAMPLE_FLOATS;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let s = &buf[i * F32_SAMPLE_FLOATS..(i + 1) * F32_SAMPLE_FLOATS];
        // Defensive sanitization (TASK-208 stylus follow-up): a NaN/Inf from a
        // flaky driver/WebView would propagate into spacing/radius math downstream,
        // and on wasm32 a panic there stalls the whole app mid-gesture. Drop
        // samples with non-finite coordinates; clamp the rest into safe ranges.
        let px = s[0];
        let py = s[1];
        if !px.is_finite() || !py.is_finite() {
            continue;
        }
        let finite = |v: f32, fallback: f32, min: f32, max: f32| -> f32 {
            if v.is_finite() {
                v.clamp(min, max)
            } else {
                fallback
            }
        };
        let ts = s[6];
        out.push(NativeInputSample {
            phys_x: px,
            phys_y: py,
            pressure: finite(s[2], 0.5, 0.0, 1.0),
            tilt_x: finite(s[3], 0.0, -90.0, 90.0),
            tilt_y: finite(s[4], 0.0, -90.0, 90.0),
            twist: finite(s[5], 0.0, 0.0, 360.0),
            timestamp_ms: if ts.is_finite() { ts as f64 } else { 0.0 },
            buttons: s[8] as u16,
            phase: s[7] as u8,
            backend,
        });
    }
    Ok(out)
}

// ---- JSON sample parsing (phase-A proof page compatibility) ----

pub fn parse_pen_samples(samples: &Value) -> Result<Vec<NativeInputSample>, String> {
    let arr = samples.as_array().ok_or("samples must be an array")?;
    let mut out = Vec::with_capacity(arr.len());
    for s in arr {
        out.push(NativeInputSample {
            phys_x: f32_arg(s, "physX", 0.0),
            phys_y: f32_arg(s, "physY", 0.0),
            pressure: f32_arg(s, "pressure", 0.5),
            tilt_x: f32_arg(s, "tiltX", 0.0),
            tilt_y: f32_arg(s, "tiltY", 0.0),
            twist: f32_arg(s, "twist", 0.0),
            timestamp_ms: s.get("timestampMs").and_then(Value::as_f64).unwrap_or(0.0),
            buttons: if s.get("phase").and_then(Value::as_u64) == Some(1) { 1 } else { 0 },
            phase: s.get("phase").and_then(Value::as_u64).unwrap_or(2) as u8,
            backend: 3, // WebView pointer (mouse/pen) — ring/backend the TASK-207 spike proved
        });
    }
    Ok(out)
}

pub fn parse_touch_samples(samples: &Value) -> Result<Vec<NativeInputSample>, String> {
    let arr = samples.as_array().ok_or("samples must be an array")?;
    let mut out = Vec::with_capacity(arr.len());
    for s in arr {
        out.push(NativeInputSample {
            phys_x: f32_arg(s, "physX", 0.0),
            phys_y: f32_arg(s, "physY", 0.0),
            pressure: f32_arg(s, "pressure", 0.5),
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: s.get("timestampMs").and_then(Value::as_f64).unwrap_or(0.0),
            buttons: 1,
            phase: s.get("phase").and_then(Value::as_u64).unwrap_or(2) as u8,
            backend: 4, // WebView finger touch → winink ring (mirrors the native bridge)
        });
    }
    Ok(out)
}

// ---- dispatch ----

pub fn dispatch(app: &mut WasmApp, cmd: &str, args: Value) -> Result<Value, String> {
    match cmd {
        // ================= viewport / camera / visibility =================
        "native_engine_set_viewport" => {
            let vp = ViewportRect {
                x_px: i32_arg(&args, "xPx", 0),
                y_px: i32_arg(&args, "yPx", 0),
                width_px: u32_arg(&args, "widthPx", 1),
                height_px: u32_arg(&args, "heightPx", 1),
                dpr: f32_arg(&args, "dpr", 1.0),
            };
            app.handle.send_command(EngineCommand::SetViewport(vp));
            Ok(json!(null))
        }
        "native_engine_set_camera" => {
            // Mirror the Tauri command shape (`native_engine_set_camera(camera: CameraState)`):
            // the bridge sends the camera NESTED under `camera` (camelCase CameraState).
            let cam = typed_arg::<CameraState>(&args, "camera")?
                .ok_or("camera required")?;
            app.handle.send_command(EngineCommand::SetCamera(cam));
            Ok(json!(null))
        }
        "native_engine_set_visible" => {
            app.handle
                .send_command(EngineCommand::SetVisible(bool_arg(&args, "visible", true)));
            Ok(json!(null))
        }
        "native_engine_set_occluded_rects" => {
            // Web occluders are the same UI rects the native path sends; forward when present.
            if let Some(rects) = typed_arg::<Vec<ink_engine::types::UiRect>>(&args, "rects")? {
                app.handle.send_command(EngineCommand::SetOccludedRects(rects));
            }
            Ok(json!(null))
        }
        "native_engine_set_show_checkerboard" => {
            app.handle.send_command(EngineCommand::SetShowCheckerboard(
                bool_arg(&args, "visible", false),
            ));
            Ok(json!(null))
        }
        "native_engine_set_background_color" => {
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let hex = str_arg(&args, "hex").ok_or("hex required")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, true, move |doc| {
                // Collab probe/finish is native-only → skipped on Web (TASK-208 stub).
                doc.set_background_color(&layer_id, &hex, record_history)
                    .map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }

        // ================= history =================
        "native_engine_undo" => history_mutation(app, &args, false),
        "native_engine_redo" => history_mutation(app, &args, true),
        "native_engine_jump_history" => {
            let target = u64_arg(&args, "targetIndex").unwrap_or(0) as usize;
            let doc_id = doc_id_of(app, &args);
            app.handle.barrier_flush_active_stroke(true);
            let result = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                let change = doc.jump_to_history_with_scratch(target, Some(scratch.as_ref()));
                history_result_json(doc, change)?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(result)
        }
        "native_engine_get_history" => {
            let doc_id = doc_id_of(app, &args);
            let docs = app.handle.documents();
            let mgr = docs.read();
            let doc = mgr
                .get_document(&doc_id)
                .ok_or_else(|| format!("Document not found: {doc_id}"))?;
            serde_json::to_value(doc.history.snapshot()).map_err(|e| e.to_string())
        }

        // ================= document state queries =================
        "native_engine_get_document_state" => {
            let doc_id = doc_id_of(app, &args);
            let docs = app.handle.documents();
            let mgr = docs.read();
            let Some(doc) = mgr.get_document(&doc_id).or_else(|| mgr.active_document()) else {
                return Err(format!("Document not found: {doc_id}"));
            };
            snap_json(doc)
        }
        "native_engine_get_status" | "native_engine_get_diagnostics" => {
            serde_json::to_value(app.handle.diagnostics()).map_err(|e| e.to_string())
        }
        "native_engine_is_active" => Ok(json!(true)),
        "native_engine_is_stroke_active" => Ok(json!(app.handle.is_stroke_active())),

        // ================= layers =================
        "native_engine_add_layer" => {
            // The bridge sends the layer meta under `layer` (Tauri IPC shape);
            // accept `meta` too for direct/test callers.
            let meta: ink_engine::document::types::LayerNodeMeta = typed_arg(&args, "layer")?
                .or(typed_arg(&args, "meta")?)
                .ok_or("layer meta required")?;
            let insert_index = args.get("insertIndex").and_then(Value::as_u64).map(|i| i as usize);
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, true, move |doc| {
                doc.add_layer(meta, insert_index, true, record_history);
                snap_json(doc)
            })
        }
        "native_engine_delete_layer" => {
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, true, move |doc| {
                doc.delete_layer(&layer_id, record_history).map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_duplicate_layer" => {
            let source = str_arg(&args, "sourceLayerId").ok_or("sourceLayerId required")?;
            let new_id = str_arg(&args, "newLayerId").ok_or("newLayerId required")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, true, move |doc| {
                doc.duplicate_layer(&source, &new_id, record_history)
                    .map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_reorder_layers" => {
            let ordered: Vec<String> = typed_arg(&args, "orderedIds")?.ok_or("orderedIds required")?;
            let parent_overrides: Option<std::collections::HashMap<String, Option<String>>> =
                typed_arg(&args, "parentOverrides")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, false, move |doc| {
                doc.reorder_layers(&ordered, parent_overrides.as_ref(), record_history)
                    .map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_update_layer" => {
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let patch: ink_engine::document::types::LayerPropsPatch =
                typed_arg(&args, "patch")?.ok_or("patch required")?;
            let doc_id = doc_id_of(app, &args);
            let result = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                doc.update_layer_props(&layer_id, patch, Some(scratch.as_ref()))
                    .map_err(|e| e.to_string())?;
                snap_json(doc)?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(result)
        }
        "native_engine_sync_layers" => {
            let layers: Vec<ink_engine::document::types::LayerNodeMeta> =
                typed_arg(&args, "layers")?.ok_or("layers required")?;
            let active_layer_id = str_arg(&args, "activeLayerId");
            let record_history = bool_arg(&args, "recordHistory", true);
            let history_label = str_arg(&args, "historyLabel");
            doc_mutation(app, &args, true, move |doc| {
                let before_layers = record_history
                    .then(|| doc.layers.iter().map(|l| l.meta.clone()).collect::<Vec<_>>());
                let before_active = record_history
                    .then(|| doc.active_layer_id.clone())
                    .flatten();
                let before_grids = if record_history {
                    let incoming: std::collections::HashSet<&str> =
                        layers.iter().map(|l| l.id.as_str()).collect();
                    doc.layers
                        .iter()
                        .filter(|l| !incoming.contains(l.meta.id.as_str()))
                        .map(|l| (l.meta.id.clone(), l.grid.clone_cow()))
                        .collect::<Vec<_>>()
                } else {
                    Vec::new()
                };
                doc.sync_layers_metadata(layers, active_layer_id);
                if let Some(bl) = before_layers {
                    let target_id = doc.active_layer_id.clone(); // already Option<String>
                    doc.record_tree_history(
                        "layer",
                        history_label.unwrap_or_else(|| "Update Layers".to_string()),
                        target_id,
                        bl,
                        before_active,
                        before_grids,
                        Vec::new(),
                        Vec::new(),
                        None,
                    );
                }
                snap_json(doc)
            })
        }
        "native_engine_set_active_layer" => {
            let layer_id = str_arg(&args, "layerId");
            doc_mutation(app, &args, true, move |doc| {
                let _changed = doc.set_active_layer(layer_id);
                Ok(json!(null))
            })
        }
        "native_engine_clear_layer" => {
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, true, move |doc| {
                doc.clear_layer(&layer_id, record_history).map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_merge_down" => {
            let src = str_arg(&args, "srcLayerId").ok_or("srcLayerId required")?;
            doc_mutation(app, &args, true, move |doc| {
                doc.merge_down(&src, None).map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_merge_folder" => {
            let folder = str_arg(&args, "folderId").ok_or("folderId required")?;
            let new_id = str_arg(&args, "newLayerId").ok_or("newLayerId required")?;
            doc_mutation(app, &args, true, move |doc| {
                doc.merge_folder(&folder, &new_id, None).map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_merge_visible_to_new_layer" => {
            // Needs the src-tauri flatten helper (GPU/CPU flatten + CoW insert); native-only
            // in TASK-208 — null mirrors the native Ok(None) "nothing visible" result.
            Ok(json!(null))
        }

        // ================= masks =================
        "native_engine_add_mask" => {
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let default_value = u32_arg(&args, "defaultValue", 255) as u8;
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, true, move |doc| {
                doc.add_layer_mask(&layer_id, default_value, record_history)
                    .map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_remove_mask" => {
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let apply_to_raster = bool_arg(&args, "applyToRaster", false);
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, true, move |doc| {
                doc.remove_layer_mask(&layer_id, apply_to_raster, record_history, None)
                    .map_err(|e| e.to_string())?;
                snap_json(doc)
            })
        }
        "native_engine_set_mask_mode" => {
            app.handle
                .send_command(EngineCommand::SetMaskMode(bool_arg(&args, "enabled", false)));
            Ok(json!(null))
        }

        // ================= documents =================
        "native_engine_create_document" => {
            let doc_id = str_arg(&args, "docId").unwrap_or_else(|| format!("doc-{}", app.frames));
            let name = str_arg(&args, "name").unwrap_or_else(|| "Untitled".to_string());
            // The bridge sends nested `dimensions: { width, height, dpi }` (Tauri IPC
            // shape); flat width/height also accepted for direct/test callers.
            let dims_node = args.get("dimensions").filter(|d| d.is_object());
            let dims_src = dims_node.unwrap_or(&args);
            let width = u32_arg(dims_src, "width", 800);
            let height = u32_arg(dims_src, "height", 600);
            let dpi = u32_arg(dims_src, "dpi", 300);
            let background_hex =
                str_arg(&args, "backgroundHex").unwrap_or_else(|| "#FFFFFF".into());
            let default_tone = f32_arg(&args, "defaultToneFrequency", 0.0);
            let color_mode: ink_engine::document::types::CanvasColorMode =
                typed_arg(&args, "colorMode")?.unwrap_or_default();
            // The bridge sends `canvasTexture` (camelCase CanvasTextureSettings) —
            // honor it at creation time so new canvases keep the selected surface
            // texture. The wasm build previously dropped this argument, leaving
            // web/GH Pages canvases without their background paper texture.
            // Sanitization happens inside `Document::new_blank_with_texture`.
            let canvas_texture: Option<ink_engine::document::types::CanvasTextureConfig> =
                typed_arg(&args, "canvasTexture")?;
            let snap = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let dimensions = ink_engine::document::types::CanvasDimensions {
                    width,
                    height,
                    dpi,
                };
                let snap = mgr.create_document_with_texture(
                    &doc_id,
                    &name,
                    dimensions,
                    color_mode,
                    &background_hex,
                    default_tone,
                    canvas_texture,
                );
                let _ = mgr.enforce_memory_budget();
                snap
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }
        "native_engine_switch_document" => {
            let doc_id = str_arg(&args, "docId").ok_or("docId required")?;
            let snap = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                mgr.switch_document(&doc_id)?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }
        "native_engine_close_document" => {
            let doc_id = str_arg(&args, "docId").ok_or("docId required")?;
            let closed = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                mgr.close_document(&doc_id)
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(json!(closed))
        }
        "native_engine_sync_document_meta" => {
            let doc_id = doc_id_of(app, &args);
            {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                if let Some(n) = str_arg(&args, "name") {
                    if !n.trim().is_empty() {
                        doc.name = n;
                    }
                }
                if let Some(wt) = u64_arg(&args, "workTimeMs") {
                    doc.work_time_ms = wt;
                }
            }
            Ok(json!(null))
        }
        "native_engine_resize_canvas" => {
            let new_dims: ink_engine::document::types::CanvasDimensions =
                typed_arg(&args, "newDims")?.ok_or("newDims required")?;
            let offset_x = i32_arg(&args, "offsetX", 0);
            let offset_y = i32_arg(&args, "offsetY", 0);
            let scale_content = bool_arg(&args, "scaleContent", false);
            let bg_hex = str_arg(&args, "bgHex").unwrap_or_else(|| "#FFFFFF".into());
            let record_history = bool_arg(&args, "recordHistory", true);
            let doc_id = doc_id_of(app, &args);
            app.handle.barrier_flush_active_stroke(true);
            let result = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                doc.resize_canvas(
                    new_dims,
                    offset_x,
                    offset_y,
                    scale_content,
                    &bg_hex,
                    record_history,
                    Vec::new(),
                    Some(scratch.as_ref()),
                )
                .map_err(|e| e.to_string())?;
                let _ = mgr.enforce_memory_budget();
                snap_json(mgr.get_document(&doc_id).ok_or("doc vanished")?)?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(result)
        }
        "native_engine_set_canvas_texture" => {
            let canvas_texture: Option<ink_engine::document::types::CanvasTextureConfig> =
                typed_arg(&args, "canvasTexture")?;
            let record_history = bool_arg(&args, "recordHistory", true);
            doc_mutation(app, &args, false, move |doc| {
                doc.set_canvas_texture_with_before(None, canvas_texture, record_history);
                snap_json(doc)
            })
        }

        // ================= canvas =================
        "native_engine_clear_canvas" => {
            app.handle.send_command(EngineCommand::ClearCanvas);
            Ok(json!(null))
        }

        // ================= brush / cursor / config =================
        "native_engine_set_brush" => {
            let params: ink_engine::types::BrushParams =
                typed_arg(&args, "params")?.ok_or("params required")?;
            app.handle.send_command(EngineCommand::SetBrushParams(params));
            Ok(json!(null))
        }
        "native_engine_set_full_brush" => {
            let cfg: Box<ink_engine::brush::NativeBrushConfig> =
                typed_arg(&args, "config")?.ok_or("config required")?;
            app.handle.send_command(EngineCommand::SetFullBrushConfig(cfg));
            Ok(json!(null))
        }
        "native_engine_set_cursor" => {
            let cfg: ink_engine::types::CursorConfig =
                typed_arg(&args, "config")?.ok_or("config required")?;
            app.handle.send_command(EngineCommand::SetCursorConfig(cfg));
            Ok(json!(null))
        }
        "native_engine_set_cursor_shape" => {
            let shape: Option<Box<ink_engine::types::CursorShape>> = typed_arg(&args, "shape")?;
            app.handle.send_command(EngineCommand::SetCursorShape(shape));
            Ok(json!(null))
        }
        "native_engine_set_pressure_curve" => {
            let curve: ink_engine::stroke::GlobalPressureCurve =
                typed_arg(&args, "curve")?.ok_or("curve required")?;
            app.handle.send_command(EngineCommand::SetGlobalPressureCurve(curve));
            Ok(json!(null))
        }
        "native_engine_set_display_config" => {
            let cfg: ink_engine::compositor::CompositorDisplayConfig =
                typed_arg(&args, "config")?.ok_or("config required")?;
            app.handle.send_command(EngineCommand::SetDisplayConfig(cfg));
            Ok(json!(null))
        }
        "native_engine_set_policy" => {
            let policy: ink_engine::types::InteractionPolicy =
                typed_arg(&args, "policy")?.ok_or("policy required")?;
            app.handle.send_command(EngineCommand::SetInteractionPolicy(policy));
            Ok(json!(null))
        }
        "native_engine_set_symmetry_ruler" => {
            let ruler: Option<ink_engine::stroke::SymmetryRulerConfig> =
                typed_arg(&args, "ruler")?;
            app.handle.send_command(EngineCommand::SetSymmetryRuler(ruler));
            Ok(json!(null))
        }
        "native_engine_set_stabilizer_mode" => {
            // Struct variant { mode, pull_string_radius_px } — only fire when the UI sent both.
            if let Some(mode) = typed_arg::<ink_engine::stroke::StabilizerMode>(&args, "mode")? {
                let radius = f32_arg(&args, "pullStringRadiusPx", 0.0);
                app.handle.send_command(EngineCommand::SetStabilizerMode {
                    mode,
                    pull_string_radius_px: radius,
                });
            }
            Ok(json!(null))
        }
        "native_engine_clean_dirty_brush" => {
            let preset = str_arg(&args, "presetId");
            app.handle.send_command(EngineCommand::CleanDirtyBrush(preset));
            Ok(json!(null))
        }

        // ================= misc engine commands =================
        "native_engine_sync_active_document" | "native_engine_sync_document" => {
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(json!(null))
        }
        "native_engine_invalidate_compositor_cache" => {
            app.handle.send_command(EngineCommand::InvalidateCompositorCache);
            Ok(json!(null))
        }
        "native_engine_flush_gpu_pool" => {
            app.handle.send_command(EngineCommand::FlushGpuPool);
            Ok(json!(null))
        }
        "native_engine_set_memory_budget" => {
            if let Some(bytes) =
                u64_arg(&args, "vramBudgetBytes").or_else(|| u64_arg(&args, "bytes"))
            {
                app.handle.send_command(EngineCommand::SetVramBudget(bytes));
            }
            Ok(json!(null))
        }
        "native_engine_request_repaint" => {
            app.handle.send_command(EngineCommand::RequestRepaint);
            Ok(json!(null))
        }
        "native_engine_notify_surface_invalidated" => {
            app.handle.send_command(EngineCommand::NotifySurfaceInvalidated);
            Ok(json!(null))
        }
        "native_engine_invalidate_document" => {
            if let Some(doc_id) = str_arg(&args, "docId") {
                app.handle.send_command(EngineCommand::InvalidateDocument(doc_id));
            }
            Ok(json!(null))
        }

        // Bake/raster ingest — JSON-args fallback. The bridge's web branch uses the
        // zero-copy `ingest_dirty_rect` binding (Uint8Array) instead; this arm keeps
        // direct/test callers working with a plain byte array.
        "native_engine_ingest_dirty_rect" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let bytes: Vec<u8> = typed_arg(&args, "bytes")?.ok_or("bytes required")?;
            ingest_dirty_rect(
                app,
                &doc_id,
                &layer_id,
                i32_arg(&args, "x", 0),
                i32_arg(&args, "y", 0),
                u32_arg(&args, "width", 0) as i32,
                u32_arg(&args, "height", 0) as i32,
                bool_arg(&args, "isMask", false),
                bool_arg(&args, "recordHistory", true),
                &str_arg(&args, "actionType").unwrap_or_else(|| "raster".to_string()),
                &str_arg(&args, "label").unwrap_or_else(|| "Edit Layer".to_string()),
                str_arg(&args, "peerId"),
                str_arg(&args, "strokeId"),
                &bytes,
            )
        }

        // Decoupled `PdfLinked` quad upload — JSON-args fallback (web uses zero-copy `set_layer_quad`).
        "native_engine_set_layer_quad" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let slot = str_arg(&args, "slot").ok_or("slot required")?;
            let doc_rect: [f32; 4] = typed_arg(&args, "docRect")?.ok_or("docRect required")?;
            let width = u32_arg(&args, "width", 0);
            let height = u32_arg(&args, "height", 0);
            let bytes: Vec<u8> = typed_arg(&args, "bytes")?.ok_or("bytes required")?;
            set_layer_quad(app, &doc_id, &layer_id, &slot, doc_rect, width, height, &bytes)
        }
        "native_engine_clear_layer_quad" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let slot = str_arg(&args, "slot");
            clear_layer_quad(app, &doc_id, &layer_id, slot.as_deref())
        }

        // Phase 2: Vector layer mesh upload (transient runtime mesh for GPU vector pass).
        // ================= Phase 2 Hard Cutover: Rust-first vector runtime =================
        "native_engine_vector_begin" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let temp_id = str_arg(&args, "tempId").ok_or("tempId required")?;
            let style: ink_engine::vector::ActiveVectorToolStyle =
                typed_arg(&args, "style")?.ok_or("style required")?;
            let sample: ink_engine::vector::RawPointerSample =
                typed_arg(&args, "sample")?.ok_or("sample required")?;
            app.handle.send_command(EngineCommand::Njn(NjnCommand::VectorStrokeBegin {
                doc_id,
                layer_id,
                temp_id,
                style,
                sample,
            }));
            Ok(json!(null))
        }
        "native_engine_vector_push_points" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let temp_id = str_arg(&args, "tempId").ok_or("tempId required")?;
            let samples: Vec<ink_engine::vector::RawPointerSample> =
                typed_arg(&args, "samples")?.ok_or("samples required")?;
            app.handle.send_command(EngineCommand::Njn(NjnCommand::VectorStrokePushPoints {
                doc_id,
                layer_id,
                temp_id,
                samples,
            }));
            Ok(json!(null))
        }
        "native_engine_vector_end" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let temp_id = str_arg(&args, "tempId").ok_or("tempId required")?;
            let defer_to_host = args
                .get("deferToHost")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let (reply_tx, reply_rx) = crossbeam_channel::bounded(1);
            app.handle.send_command(EngineCommand::Njn(NjnCommand::VectorStrokeEnd {
                doc_id,
                layer_id,
                temp_id,
                defer_to_host,
                reply: Some(reply_tx),
            }));
            #[cfg(target_arch = "wasm32")]
            {
                app.handle.wasm_drain_one();
            }
            let result = reply_rx.try_recv().ok();
            match result {
                Some(end_result) => serde_json::to_value(end_result).map_err(|e| e.to_string()),
                None => Ok(json!(null)),
            }
        }
        "native_engine_vector_cancel" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let temp_id = str_arg(&args, "tempId").ok_or("tempId required")?;
            app.handle.send_command(EngineCommand::Njn(NjnCommand::VectorStrokeCancel {
                doc_id,
                layer_id,
                temp_id,
            }));
            Ok(json!(null))
        }
        "native_engine_vector_set_layer_brush" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let brush_config = args
                .get("brushConfig")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let preset_key = args
                .get("presetKey")
                .and_then(|v| v.as_str())
                .map(String::from);
            let (reply_tx, reply_rx) = crossbeam_channel::bounded(1);
            app.handle.send_command(EngineCommand::Njn(NjnCommand::SetVectorLayerBrush {
                doc_id,
                layer_id,
                brush_config,
                preset_key,
                reply: Some(reply_tx),
            }));
            #[cfg(target_arch = "wasm32")]
            {
                app.handle.wasm_drain_one();
            }
            match reply_rx.try_recv() {
                Ok(Ok(result)) => serde_json::to_value(result).map_err(|e| e.to_string()),
                Ok(Err(e)) => Err(e),
                Err(_) => Ok(json!(null)),
            }
        }
        "native_engine_vector_promote_pending" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let temp_id = str_arg(&args, "tempId").ok_or("tempId required")?;
            let vec_num: u64 = typed_arg(&args, "vecNum")?.ok_or("vecNum required")?;
            let promoted = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "vecNum": promoted.vec_num, "bounds": promoted.bounds, "rev": promoted.rev }))
        }
        "native_engine_vector_add_strokes" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let strokes: Vec<ink_engine::vector::VectorStroke> =
                typed_arg(&args, "strokes")?.ok_or("strokes required")?;
            let vec_nums = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "vecNums": vec_nums }))
        }
        "native_engine_vector_patch" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let vec_num: u64 = typed_arg(&args, "vecNum")?.ok_or("vecNum required")?;
            let patch: ink_engine::vector::VectorStrokePatch =
                typed_arg(&args, "patch")?.ok_or("patch required")?;
            let rev = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            // Phase D: append EditStroke to command log.
            {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                if let Some(doc) = mgr.get_document_mut(&doc_id) {
                    if let Some(stroke) = doc.layer(&layer_id).and_then(|l| l.meta.vector_strokes.as_ref()).and_then(|s| s.strokes.get(&vec_num)) {
                        doc.command_log.append(ink_engine::io::command_log::DocOp::EditStroke {
                            layer_id: layer_id.clone(),
                            vec_num,
                            stroke: (**stroke).clone(),
                            brush_hash: stroke.brush_hash.clone(),
                            seed: stroke.seed,
                            draw_zoom: stroke.draw_zoom,
                            active_mask_hash: stroke.active_mask_hash.clone(),
                        });
                    }
                }
            }
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "rev": rev }))
        }
        "native_engine_vector_transform" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let vec_num: u64 = typed_arg(&args, "vecNum")?.ok_or("vecNum required")?;
            let transform: [f64; 6] =
                typed_arg(&args, "transform")?.ok_or("transform required")?;
            let rev = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            // D2.1 (Pitfall 4): append EditStroke (per-stroke) with post-transform snapshot
            // instead of layer-wide Transform (which carries no vec_num).
            {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                if let Some(doc) = mgr.get_document_mut(&doc_id) {
                    // Extract the post-transform stroke snapshot first (drops the layer borrow).
                    let snapshot = doc
                        .layer_mut(&layer_id)
                        .and_then(|layer| layer.meta.vector_strokes.as_ref())
                        .and_then(|state| state.strokes.get(&vec_num))
                        .map(|stroke_arc| {
                            (
                                (**stroke_arc).clone(),
                                stroke_arc.brush_hash.clone(),
                                stroke_arc.seed,
                                stroke_arc.draw_zoom,
                                stroke_arc.active_mask_hash.clone(),
                            )
                        });
                    if let Some((stroke, brush_hash, seed, draw_zoom, active_mask_hash)) = snapshot {
                        doc.command_log.append(
                            ink_engine::io::command_log::DocOp::EditStroke {
                                layer_id: layer_id.clone(),
                                vec_num,
                                stroke,
                                brush_hash,
                                seed,
                                draw_zoom,
                                active_mask_hash,
                            },
                        );
                    }
                }
            }
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "rev": rev }))
        }
        "native_engine_vector_update_geometry" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let vec_num: u64 = typed_arg(&args, "vecNum")?.ok_or("vecNum required")?;
            let knots: Vec<ink_engine::vector::VectorKnot> =
                typed_arg(&args, "knots")?.ok_or("knots required")?;
            let closed = args
                .get("closed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let rev = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "rev": rev }))
        }
        "native_engine_vector_delete" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let vec_num: u64 = typed_arg(&args, "vecNum")?.ok_or("vecNum required")?;
            let (deleted, snapshot) = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
                let layer = doc
                    .layer_mut(&layer_id)
                    .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
                // Phase D: capture snapshot before deletion for command log.
                let snapshot = layer
                    .meta
                    .vector_strokes
                    .as_ref()
                    .and_then(|s| s.strokes.get(&vec_num))
                    .map(|s| (**s).clone());
                let deleted = layer
                    .meta
                    .vector_strokes
                    .as_mut()
                    .and_then(|s| s.delete_stroke(vec_num))
                    .is_some();
                if deleted {
                    layer.grid.bump_version();
                }
                (deleted, snapshot)
            };
            // Phase D: append DeleteStroke to command log with snapshot.
            {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                if let Some(doc) = mgr.get_document_mut(&doc_id) {
                    doc.command_log.append(ink_engine::io::command_log::DocOp::DeleteStroke {
                        layer_id: layer_id.clone(),
                        vec_num,
                        snapshot,
                    });
                }
            }
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "deleted": deleted }))
        }
        "native_engine_vector_reorder" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let vec_num: u64 = typed_arg(&args, "vecNum")?.ok_or("vecNum required")?;
            let to_index: usize = typed_arg(&args, "toIndex")?.ok_or("toIndex required")?;
            let moved = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "moved": moved }))
        }
        "native_engine_vector_undo" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let undone = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "undone": undone }))
        }
        "native_engine_vector_redo" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let redone = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let doc = mgr
                    .get_document_mut(&doc_id)
                    .ok_or_else(|| format!("Document not found: {doc_id}"))?;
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
            app.handle.send_command(EngineCommand::Njn(NjnCommand::RebuildVectorMesh {
                doc_id,
                layer_id,
            }));
            Ok(json!({ "redone": redone }))
        }
        "native_engine_vector_get_summary" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let docs = app.handle.documents();
            let mgr = docs.read();
            let summary = mgr
                .get_document(&doc_id)
                .and_then(|d| d.layer(&layer_id))
                .and_then(|l| l.meta.vector_strokes.as_ref())
                .map(|s| s.summary())
                .unwrap_or_else(|| ink_engine::vector::VectorLayerState::default().summary());
            serde_json::to_value(summary).map_err(|e| e.to_string())
        }
        "native_engine_vector_get_stroke" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let vec_num: u64 = typed_arg(&args, "vecNum")?.ok_or("vecNum required")?;
            let docs = app.handle.documents();
            let mgr = docs.read();
            let stroke = mgr
                .get_document(&doc_id)
                .and_then(|d| d.layer(&layer_id))
                .and_then(|l| l.meta.vector_strokes.as_ref())
                .and_then(|s| s.strokes.get(&vec_num));
            match stroke {
                Some(arc) => serde_json::to_value(arc.as_ref()).map_err(|e| e.to_string()),
                None => Ok(json!(null)),
            }
        }
        "native_engine_vector_hit_test" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let doc_x: f64 = typed_arg(&args, "docX")?.ok_or("docX required")?;
            let doc_y: f64 = typed_arg(&args, "docY")?.ok_or("docY required")?;
            let tolerance = args
                .get("tolerance")
                .and_then(|v| v.as_f64())
                .unwrap_or(6.0);
            let docs = app.handle.documents();
            let mgr = docs.read();
            let hit = mgr
                .get_document(&doc_id)
                .and_then(|d| d.layer(&layer_id))
                .and_then(|l| l.meta.vector_strokes.as_ref())
                .and_then(|s| ink_engine::vector::hit_test_layer(s, doc_x, doc_y, tolerance));
            Ok(json!(hit))
        }
        "native_engine_vector_export_layer" => {
            let doc_id = doc_id_of(app, &args);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let docs = app.handle.documents();
            let mgr = docs.read();
            let state = mgr
                .get_document(&doc_id)
                .and_then(|d| d.layer(&layer_id))
                .and_then(|l| l.meta.vector_strokes.as_ref());
            match state {
                Some(s) => serde_json::to_value(s).map_err(|e| e.to_string()),
                None => serde_json::to_value(ink_engine::vector::VectorLayerState::default())
                    .map_err(|e| e.to_string()),
            }
        }

        // ================= collab web parity (NET-1) =================
        // Mirrors src-tauri's native_collab_* commands (§9 native_tools.rs) on the
        // shared engine: live remote drafts map to EngineCommand::RemoteStroke*,
        // committed tile/mask packets go through the same ink_engine::collab core.

        // ---- live remote stroke drafts ----
        "native_collab_remote_stroke_start" => {
            let params: RemoteStrokeStartParams = remote_stroke_start_params(&args)?;
            app.handle.send_command(EngineCommand::RemoteStrokeStart(params));
            Ok(json!(null))
        }
        "native_collab_remote_stroke_chunk" => {
            let peer_id = str_arg(&args, "peerId").ok_or("peerId required")?;
            let stroke_id = str_arg(&args, "strokeId").ok_or("strokeId required")?;
            let points: Vec<RemoteStrokePoint> = remote_stroke_points(&args)?;
            app.handle.send_command(EngineCommand::RemoteStrokeChunk {
                peer_id,
                stroke_id,
                points,
            });
            Ok(json!(null))
        }
        "native_collab_remote_stroke_finish" => {
            let peer_id = str_arg(&args, "peerId").ok_or("peerId required")?;
            let stroke_id = str_arg(&args, "strokeId").ok_or("strokeId required")?;
            app.handle
                .send_command(EngineCommand::RemoteStrokeFinish { peer_id, stroke_id });
            Ok(json!(null))
        }
        "native_collab_remote_stroke_dispose" => {
            let peer_id = str_arg(&args, "peerId").ok_or("peerId required")?;
            let stroke_id = str_arg(&args, "strokeId").ok_or("strokeId required")?;
            app.handle
                .send_command(EngineCommand::RemoteStrokeDispose { peer_id, stroke_id });
            Ok(json!(null))
        }
        "native_collab_remote_peer_dispose" => {
            let peer_id = str_arg(&args, "peerId").ok_or("peerId required")?;
            app.handle
                .send_command(EngineCommand::RemotePeerDispose { peer_id });
            Ok(json!(null))
        }
        "native_collab_remote_layer_dispose" => {
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            app.handle
                .send_command(EngineCommand::RemoteLayerDispose { layer_id });
            Ok(json!(null))
        }
        "native_collab_remote_drafts_clear" => {
            app.handle.send_command(EngineCommand::RemoteDraftsClear);
            Ok(json!(null))
        }

        // ---- collab point/tile capture toggle (was a false stub) ----
        "native_engine_set_collab_points_enabled" => {
            let enabled = bool_arg(&args, "enabled", false);
            // Same two effects as the native host: the engine flag (live point
            // events) and the CoW tile-capture switch used by stroke commits.
            set_tile_capture_enabled(enabled);
            app.handle.send_command(EngineCommand::SetCollabPointsEnabled(enabled));
            Ok(json!(null))
        }

        // ---- committed tile / mask encode + state checksums ----
        "native_collab_encode_tiles" => {
            let did = collab_doc_id(app, &args, None);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let coords: Option<Vec<TileCoord>> =
                args.get("coords").and_then(Value::as_array).map(|arr| {
                    arr.iter()
                        .map(|c| {
                            TileCoord::new(
                                c.get("tx").and_then(Value::as_i64).unwrap_or(0) as i32,
                                c.get("ty").and_then(Value::as_i64).unwrap_or(0) as i32,
                            )
                        })
                        .collect()
                });
            let capture_id = u64_arg(&args, "captureId");
            let captured = capture_id.and_then(|id| take_captured_layer(id, &layer_id));
            let packets = if let Some(capture) = captured {
                let scratch = {
                    let docs = app.handle.documents();
                    let mgr = docs.read();
                    std::sync::Arc::clone(mgr.scratch_backend())
                };
                encode_captured_tile_packets(&capture, coords.as_deref(), Some(scratch.as_ref()))?
            } else {
                let (doc_snap, scratch) = {
                    let docs = app.handle.documents();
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
                    coords.as_deref(),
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
            Ok(json!(out))
        }
        "native_collab_encode_mask" => {
            let did = collab_doc_id(app, &args, None);
            let layer_id = str_arg(&args, "layerId").ok_or("layerId required")?;
            let (doc_snap, scratch) = {
                let docs = app.handle.documents();
                let mgr = docs.read();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.clone_cow_snapshot(), scratch)
            };
            let bytes = encode_layer_mask_packet(&doc_snap, &layer_id, Some(scratch.as_ref()))?;
            Ok(json!(bytes))
        }
        "native_collab_checksum" => {
            let did = collab_doc_id(app, &args, None);
            let (doc_snap, scratch) = {
                let docs = app.handle.documents();
                let mgr = docs.read();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.clone_cow_snapshot(), scratch)
            };
            Ok(json!(compute_document_checksum(
                &doc_snap,
                Some(scratch.as_ref())
            )))
        }
        "native_collab_state_checksum" => {
            let did = collab_doc_id(app, &args, None);
            let (doc_snap, scratch) = {
                let docs = app.handle.documents();
                let mgr = docs.read();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                (doc.clone_cow_snapshot(), scratch)
            };
            serde_json::to_value(compute_document_state_checksum(
                &doc_snap,
                Some(scratch.as_ref()),
            ))
            .map_err(|e| e.to_string())
        }

        // ---- committed tile/mask apply (raw body + IPC headers) ----
        "native_collab_apply_tile_delta" => {
            let headers = args.get("__headers").and_then(Value::as_object);
            let did = collab_doc_id(app, &args, headers);
            let layer_id = collab_header(headers, "x-layer-id")
                .map(percent_decode)
                .ok_or("Missing x-layer-id header")?;
            let bump_epoch = collab_header(headers, "x-bump-epoch")
                .map(|s| s == "1" || s.eq_ignore_ascii_case("true"))
                .unwrap_or(true);
            let body = raw_body(&args)?;
            let info = {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                apply_tile_delta_packet(doc, &layer_id, &body, bump_epoch, Some(scratch.as_ref()))?
            };
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            serde_json::to_value(info).map_err(|e| e.to_string())
        }
        "native_collab_apply_tile_deltas" => {
            let headers = args.get("__headers").and_then(Value::as_object);
            let did = collab_doc_id(app, &args, headers);
            let bump_epoch = collab_header(headers, "x-bump-epoch")
                .map(|s| s == "1" || s.eq_ignore_ascii_case("true"))
                .unwrap_or(true);
            let mut dispose_strokes =
                parse_dispose_strokes(collab_header(headers, "x-dispose-strokes"));
            let body = raw_body(&args)?;
            let entries = parse_tile_delta_batch(&body)?;
            if entries.is_empty() {
                if !dispose_strokes.is_empty() {
                    app.handle.send_command(EngineCommand::RemoteStrokesHandoff {
                        strokes: std::mem::take(&mut dispose_strokes),
                    });
                }
                return Ok(json!(0));
            }
            let mut applied: u32 = 0;
            {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                for (layer_id, pkt) in &entries {
                    if apply_tile_delta_packet(
                        doc,
                        layer_id,
                        pkt,
                        bump_epoch,
                        Some(scratch.as_ref()),
                    )
                    .is_ok()
                    {
                        applied += 1;
                    }
                }
            }
            if !dispose_strokes.is_empty() {
                app.handle.send_command(EngineCommand::RemoteStrokesHandoff {
                    strokes: std::mem::take(&mut dispose_strokes),
                });
            } else if applied > 0 {
                app.handle.send_command(EngineCommand::SyncActiveDocument);
            }
            Ok(json!(applied))
        }
        "native_collab_apply_mask" => {
            let headers = args.get("__headers").and_then(Value::as_object);
            let did = collab_doc_id(app, &args, headers);
            let layer_id = collab_header(headers, "x-layer-id")
                .map(percent_decode)
                .ok_or("Missing x-layer-id header")?;
            let body = raw_body(&args)?;
            {
                let docs = app.handle.documents();
                let mut mgr = docs.write();
                let scratch = std::sync::Arc::clone(mgr.scratch_backend());
                let doc = mgr
                    .get_document_mut(&did)
                    .ok_or_else(|| format!("Document not found: {did}"))?;
                apply_layer_mask_packet(doc, &layer_id, &body, Some(scratch.as_ref()))?;
            }
            app.handle.send_command(EngineCommand::SyncActiveDocument);
            Ok(json!(null))
        }

        // ============ offscreen previews + Storage/IO + native-only =============
        // Safe no-op stubs (preview images have no Web delivery channel in TASK-208;
        // full OPFS persistence lands in TASK-209). Null mirrors native Ok(None).
        "native_engine_render_brush_preview"
        | "native_engine_render_scratchpad_preview"
        | "native_engine_save_ink"
        | "native_engine_save_ink_incremental"
        | "native_engine_save_ink_with_dialog"
        | "native_engine_open_file"
        | "native_engine_open_file_bytes"
        | "native_engine_export_image"
        | "native_engine_export_image_to_path"
        | "native_engine_recovery_checkpoint"
        | "native_engine_recovery_restore"
        | "native_engine_import_image_layer"
        | "native_engine_read_layer_rgba"
        | "native_engine_read_layer_mask_rgba"
        | "native_engine_capture_timelapse_frame"
        | "native_engine_purge_memory"
        | "native_engine_retry_gpu"
        | "native_engine_get_memory_stats"
        | "native_engine_upload_brush_texture"
        | "native_engine_register_tone_texture"
        | "native_engine_has_tone_texture"
        | "native_engine_render_navigator_preview"
        | "native_engine_render_tone_swatch"
        | "native_engine_set_stylus_only"
        | "native_engine_set_rulers"
        | "native_engine_reset_history"
        | "native_engine_push_history_meta"
        | "native_engine_selective_undo"
        | "native_engine_selective_redo" => Ok(stub_default(cmd)),

        // D4.1: Fetch content-store asset bytes by hash (for HTML widget payload).
        "native_engine_get_asset_bytes" => {
            let doc_id = args.get("docId").and_then(|v| v.as_str()).ok_or("missing docId")?;
            let hash = args.get("hash").and_then(|v| v.as_str()).ok_or("missing hash")?;
            let docs = app.handle.documents();
            let mgr = docs.read();
            let doc = mgr.get_document(doc_id).ok_or_else(|| format!("document not found: {doc_id}"))?;
            match doc.content_store.get(hash) {
                Some(ink_engine::io::content_store::StoredContent::Asset { bytes, .. }) => {
                    Ok(json!({ "bytes": bytes }))
                }
                _ => Err(format!("asset not found: {hash}")),
            }
        }

        _ => Err(format!("ink-wasm: command '{cmd}' not wired (TASK-208 scope)")),
    }
}

/// Safe no-op defaults for stubbed commands (keeps the React UI from seeing
/// unexpected rejections; shapes chosen to match the native success paths).
fn stub_default(cmd: &str) -> Value {
    match cmd {
        "native_engine_has_tone_texture" => json!(false),
        _ => json!(null),
    }
}

// ---- TASK-210 web `.ink` persistence bindings (serialize / open) ----

/// Serialize an open document to `.ink` v2 ZIP bytes (web save path).
///
/// Barrier-flushes the active stroke first so the snapshot includes the current
/// stroke (mirrors native `save_document_ink_streaming`), then delegates to the
/// pure-Rust core in `crate::storage` (CoW snapshot + `serialize_ink_document`
/// with `scratch = None` — wasm32 has L3 scratch paging disabled since TASK-207).
pub fn serialize_ink(app: &mut WasmApp, doc_id: &str) -> Result<Vec<u8>, String> {
    app.handle.barrier_flush_active_stroke(true);
    let docs = app.handle.documents();
    let mgr = docs.read();
    crate::storage::serialize_ink_from_manager(&mgr, doc_id)
}

/// Open `.ink` v2 ZIP bytes into the engine (web open path).
///
/// Delegates to the pure-Rust core in `crate::storage` (parse + collision-safe
/// insert/activate), then refreshes the viewport / tile textures / dirty flags
/// so the raster pixels actually display on the canvas.
pub fn open_ink_bytes(
    app: &mut WasmApp,
    doc_id: &str,
    file_name: &str,
    max_history_steps: Option<usize>,
    bytes: &[u8],
) -> Result<Value, String> {
    let max_history = max_history_steps.unwrap_or_else(|| {
        app.handle
            .documents()
            .read()
            .budget_config()
            .max_history_steps
    });
    let result = {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        crate::storage::open_ink_bytes_from_manager(
            &mut mgr,
            doc_id,
            file_name,
            max_history,
            bytes,
        )?
    };
    // Refresh active viewport + tile textures + dirty flags so the newly
    // hydrated raster pixels render on the next frame.
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    app.handle.send_command(EngineCommand::InvalidateCompositorCache);
    app.handle.send_command(EngineCommand::RequestRepaint);
    Ok(result)
}

/// barrier-flush → mutate → sync, mirroring native_docs::undo/redo.
fn history_mutation(app: &mut WasmApp, args: &Value, redo: bool) -> Result<Value, String> {
    let doc_id = doc_id_of(app, args);
    app.handle.barrier_flush_active_stroke(true);
    let result = {
        let docs = app.handle.documents();
        let mut mgr = docs.write();
        let scratch = std::sync::Arc::clone(mgr.scratch_backend());
        let doc = mgr
            .get_document_mut(&doc_id)
            .ok_or_else(|| format!("Document not found: {doc_id}"))?;
        let change = if redo {
            doc.redo_with_scratch(Some(scratch.as_ref()))
        } else {
            doc.undo_with_scratch(Some(scratch.as_ref()))
        };
        history_result_json(doc, change)?
    };
    app.handle.send_command(EngineCommand::SyncActiveDocument);
    Ok(result)
}

/// Mirrors the native `NativeHistoryMutationResult` (camelCase) so the React
/// history layer can apply undo/redo deltas, thumbnails and vector stroke-list
/// changes on the web build too.
fn history_result_json(
    doc: &ink_engine::document::Document,
    change: ink_engine::AppliedHistoryChange,
) -> Result<Value, String> {
    let mut changed_layer_ids: Vec<String> = change.changed_layer_ids.into_iter().collect();
    changed_layer_ids.sort();
    let mut changed_mask_layer_ids: Vec<String> =
        change.changed_mask_layer_ids.into_iter().collect();
    changed_mask_layer_ids.sort();
    let contested = change.contested_tile_count;
    let selection = change.selection_changed.then(|| {
        doc.selection.as_ref().map_or_else(
            ink_engine::selection::SelectionMetaSnapshot::empty,
            |sel| sel.snapshot_meta(),
        )
    });
    Ok(json!({
        "doc": snap_json(doc)?,
        "dimensionsChanged": change.dimensions_changed,
        "layersChanged": change.layers_changed,
        "changedLayerIds": changed_layer_ids,
        "documentStateDelta": change.document_state_delta,
        "changedTiles": change.changed_tiles,
        "changedMaskLayerIds": changed_mask_layer_ids,
        "strokeChanges": serde_json::to_value(&change.stroke_changes).map_err(|e| e.to_string())?,
        "contestedTileCount": contested,
        "preservedPeerEdits": contested > 0,
        "selection": selection,
    }))
}