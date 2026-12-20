//! TASK-208 — WASM app bindings for the Ink Studio React UI (wasm32 inner impl).
//!
//! JS surface (all names stable for the phase-B TS transport):
//!   - `init_app(canvas, configJson)`  → Promise<{docId, doc}>  (spawns EngineHandle::spawn_wasm)
//!   - `tick()`                        → bool (step + drain engine events into native-engine://*)
//!   - `dispatch_command(cmd, argsJson)` → result JSON (throws on error)
//!   - `push_pen_samples(samplesJson)` / `push_touch_samples(samplesJson)` → bool
//!   - `push_pen_samples_f32(buf)` / `push_touch_samples_f32(buf)` → bool (Float32Array hot path)
//!
//! Events arrive as `CustomEvent`s on `window` named `native-engine://*` with
//! camelCase JSON details — identical shapes to the Tauri IPC path.

#[path = "app.rs"]
mod app;
#[path = "commands.rs"]
mod commands;
#[path = "events.rs"]
mod events;

use app::{set_app, set_producers, try_with_app, try_with_producers, WasmApp};
use ink_engine::types::WasmCanvas;
use ink_engine::{EngineConfig, EngineHandle};
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;

/// Convert a serde_json value to a JsValue object via JSON round-trip.
/// (`serde_wasm_bindgen::to_value` on `serde_json::Value` yields an empty object here.)
fn value_to_js(v: &Value) -> Result<JsValue, JsValue> {
    let s = serde_json::to_string(v).map_err(|e| JsValue::from_str(&e.to_string()))?;
    js_sys::JSON::parse(&s).map_err(|e| JsValue::from_str(&format!("{e:?}")))
}

/// Spawn the engine on `canvas` and initialize the app slot.
/// `configJson`: `{ docWidth?: number, docHeight?: number }` (defaults 800×600).
#[wasm_bindgen]
pub async fn init_app(
    canvas: web_sys::HtmlCanvasElement,
    config_json: JsValue,
) -> Result<JsValue, JsValue> {
    console_error_panic_hook::set_once();

    let cfg: Value = serde_wasm_bindgen::from_value(config_json)
        .map_err(|e| JsValue::from_str(&format!("init_app config: {e}") ))?;
    let doc_width = cfg.get("docWidth").and_then(Value::as_u64).unwrap_or(800) as u32;
    let doc_height = cfg.get("docHeight").and_then(Value::as_u64).unwrap_or(600) as u32;

    let config = EngineConfig {
        doc_width,
        doc_height,
        ..Default::default()
    };
    let wasm_canvas = WasmCanvas(canvas);

    let (handle, producers) = EngineHandle::spawn_wasm(wasm_canvas, config)
        .await
        .map_err(|e| JsValue::from_str(&e))?;

    // spawn_wasm creates the blank document up front; keep its id as the active doc.
    let doc_id = handle
        .documents()
        .read()
        .active_document_id()
        .unwrap_or("wasm-doc")
        .to_string();

    let initial_doc = {
        let docs = handle.documents();
        let mgr = docs.read();
        mgr.active_document()
            .and_then(|d| serde_json::to_value(d.snapshot_meta()).ok())
    };

    set_app(WasmApp {
        handle,
        doc_id: doc_id.clone(),
        frames: 0,
    });
    // Input rings live in their own slot so pushes never contend with the
    // app-slot borrow (tablet cascade follow-up).
    set_producers(producers);

    // Gate for the TS transport (mirrors Tauri's `native-engine://ready`).
    events::emit_ready(&doc_id);

    value_to_js(&json!({ "docId": doc_id, "doc": initial_doc }))
}

/// Drive one frame: engine step + event drain. Call from `requestAnimationFrame`.
///
/// Two-phase to stay re-entrancy safe: the app-slot borrow is held only while
/// stepping and COLLECTING engine events (no JS calls in between), then dropped
/// before events are dispatched to `window`. Synchronous JS listeners may
/// therefore call back into wasm (`dispatch_command`, `push_*_samples`, even
/// `tick`) without hitting "RefCell already borrowed" — the tablet stylus
/// repro panicked exactly there. A re-entrant `tick` (slot still borrowed)
/// skips the frame via `try_with_app` instead of panicking.
#[wasm_bindgen]
pub fn tick() -> bool {
    let phase = try_with_app(|a| {
        let stepped = a.handle.step();
        let events = events::drain_events(a);
        a.frames += 1;
        (stepped, events)
    });
    let Some((stepped, events)) = phase else {
        // Not initialized, or re-entrant call — skip this frame safely.
        return false;
    };
    // Borrow is dropped: dispatch to JS listeners (they may re-enter wasm).
    events::dispatch_events(&events);
    stepped || !events.is_empty()
}

/// Dispatch one `native_engine_*` command with camelCase JSON args.
#[wasm_bindgen]
pub fn dispatch_command(cmd: &str, args_json: JsValue) -> Result<JsValue, JsValue> {
    let args: Value =
        serde_wasm_bindgen::from_value(args_json).unwrap_or_else(|_| json!({}));
    match try_with_app(|app| commands::dispatch(app, cmd, args)) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Push WebView pen/mouse samples (camelCase, bridge `NativeWebviewPenSample` shape).
#[wasm_bindgen]
pub fn push_pen_samples(samples_json: JsValue) -> Result<bool, JsValue> {
    let samples: Value = serde_wasm_bindgen::from_value(samples_json)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    // Parse outside any slot borrow; push under the producers slot only.
    let parsed = commands::parse_pen_samples(&samples).map_err(|e| JsValue::from_str(&e))?;
    let ok = try_with_producers(|producers| {
        let mut pushed = 0usize;
        for sample in parsed {
            if producers.wintab.push(sample) {
                pushed += 1;
            }
        }
        pushed > 0
    });
    // Slot empty / busy / poisoned → safe skip (no panic cascade on wasm32).
    Ok(ok.unwrap_or(false))
}

/// Push WebView finger-touch samples (camelCase, bridge `NativeWebviewTouchSample` shape).
#[wasm_bindgen]
pub fn push_touch_samples(samples_json: JsValue) -> Result<bool, JsValue> {
    let samples: Value = serde_wasm_bindgen::from_value(samples_json)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    let parsed = commands::parse_touch_samples(&samples).map_err(|e| JsValue::from_str(&e))?;
    let ok = try_with_producers(|producers| {
        let mut pushed = 0usize;
        for sample in parsed {
            if producers.winink.push(sample) {
                pushed += 1;
            }
        }
        pushed > 0
    });
    Ok(ok.unwrap_or(false))
}

/// Push packed pen/mouse samples as a `Float32Array` (phase-B hot path — no JSON).
///
/// Layout: 9 floats per sample — physX, physY, pressure, tiltX, tiltY, twist,
/// timestampMs, phase, buttons. `timestampMs` must be in the page's performance
/// timeline domain (the engine compares against its own monotonic clock).
#[wasm_bindgen]
pub fn push_pen_samples_f32(buf: &[f32]) -> Result<bool, JsValue> {
    let parsed = commands::parse_f32_samples(buf, 3).map_err(|e| JsValue::from_str(&e))?; // backend 3 = WebView pointer
    let ok = try_with_producers(|producers| {
        let mut pushed = 0usize;
        for sample in parsed {
            if producers.wintab.push(sample) {
                pushed += 1;
            }
        }
        pushed > 0
    });
    Ok(ok.unwrap_or(false))
}

/// Bake/raster ingest hot path (TASK-208 web): raw `Uint8Array` RGBA8/mask bytes
/// are borrowed as `&[u8]` (no JSON bloat) and written into the document layer,
/// mirroring native `native_engine_ingest_dirty_rect` (raw-body + headers IPC).
#[wasm_bindgen]
pub fn ingest_dirty_rect(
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
) -> Result<JsValue, JsValue> {
    match try_with_app(|app| {
        commands::ingest_dirty_rect(
            app,
            doc_id,
            layer_id,
            x,
            y,
            width,
            height,
            is_mask,
            record_history,
            action_type,
            label,
            peer_id,
            stroke_id,
            bytes,
        )
    }) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Zero-copy decoupled `PdfLinked` quad upload (PR 6): borrows `Uint8Array` as `&[u8]`
/// and stores it in the layer's transient `base` or `lod` slot (never `SparseLayerGrid`).
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn set_layer_quad(
    doc_id: &str,
    layer_id: &str,
    slot: &str,
    rect_x: f32,
    rect_y: f32,
    rect_w: f32,
    rect_h: f32,
    width: u32,
    height: u32,
    bytes: &[u8],
) -> Result<JsValue, JsValue> {
    match try_with_app(|app| {
        commands::set_layer_quad(
            app,
            doc_id,
            layer_id,
            slot,
            [rect_x, rect_y, rect_w, rect_h],
            width,
            height,
            bytes,
        )
    }) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Clears one slot (`Some("base" | "lod")`) or both slots (`None`) of a layer's transient quad.
#[wasm_bindgen]
pub fn clear_layer_quad(
    doc_id: &str,
    layer_id: &str,
    slot: Option<String>,
) -> Result<JsValue, JsValue> {
    match try_with_app(|app| {
        commands::clear_layer_quad(app, doc_id, layer_id, slot.as_deref())
    }) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

// ---------------------------------------------------------------------------
// Continuous Scroll — World-Space layout + neighbor ghost slots (Phase 1)
// ---------------------------------------------------------------------------

/// Continuous Scroll — pushes the notebook's World-Space layout bounds (active-page-relative)
/// to the engine so camera panning flows smoothly across all pages.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn set_world_layout(
    bounds_x: f32,
    bounds_y: f32,
    bounds_w: f32,
    bounds_h: f32,
    active_x: f32,
    active_y: f32,
    active_w: f32,
    active_h: f32,
) -> Result<JsValue, JsValue> {
    match try_with_app(|app| {
        commands::set_world_layout(
            app,
            [bounds_x, bounds_y, bounds_w, bounds_h],
            [active_x, active_y, active_w, active_h],
        )
    }) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Continuous Scroll — clears the World-Space layout (back to single-page camera clamping).
#[wasm_bindgen]
pub fn clear_world_layout() -> Result<JsValue, JsValue> {
    match try_with_app(commands::clear_world_layout) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Continuous Scroll — replaces the neighbor ghost slot list (display-only; never serialized).
/// `slots` is a JS array of `{ pageId, worldRect: [x, y, w, h], backdrop: [r, g, b, a], opacity }`.
#[wasm_bindgen]
pub fn set_neighbor_page_slots(doc_id: &str, slots: JsValue) -> Result<JsValue, JsValue> {
    match try_with_app(|app| {
        let slots: Vec<commands::NeighborSlotArg> = serde_wasm_bindgen::from_value(slots)
            .map_err(|e| format!("invalid neighbor slots: {e}"))?;
        commands::set_neighbor_page_slots(app, doc_id, &slots)
    }) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Continuous Scroll — zero-copy ghost preview texture upload for one neighbor page
/// (borrows `Uint8Array` as `&[u8]`; empty bytes removes the texture).
#[wasm_bindgen]
pub fn set_neighbor_slot_texture(
    doc_id: &str,
    page_id: &str,
    width: u32,
    height: u32,
    bytes: &[u8],
) -> Result<JsValue, JsValue> {
    match try_with_app(|app| {
        commands::set_neighbor_slot_texture(app, doc_id, page_id, width, height, bytes)
    }) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Continuous Scroll — clears all ghost slots + pixel data for the document.
#[wasm_bindgen]
pub fn clear_neighbor_page_slots(doc_id: &str) -> Result<JsValue, JsValue> {
    match try_with_app(|app| commands::clear_neighbor_page_slots(app, doc_id)) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// Push packed finger-touch samples as a `Float32Array` (same 9-float layout;
/// `pressure`/`tilt*` may be zero — the parser defaults apply). backend 4 = winink.
#[wasm_bindgen]
pub fn push_touch_samples_f32(buf: &[f32]) -> Result<bool, JsValue> {
    let parsed = commands::parse_f32_samples(buf, 4).map_err(|e| JsValue::from_str(&e))?;
    let ok = try_with_producers(|producers| {
        let mut pushed = 0usize;
        for sample in parsed {
            if producers.winink.push(sample) {
                pushed += 1;
            }
        }
        pushed > 0
    });
    Ok(ok.unwrap_or(false))
}

/// TASK-210 — serialize an open document to `.ink` v2 ZIP bytes (web save path).
///
/// Returns a fresh `Uint8Array` (wasm-bindgen converts `Vec<u8>`). The caller owns
/// the buffer; the web storage layer transfers it straight into the OPFS worker so
/// no lingering copy is kept in JS after the hand-off.
#[wasm_bindgen]
pub fn serialize_ink(doc_id: &str) -> Result<Vec<u8>, JsValue> {
    match try_with_app(|app| commands::serialize_ink(app, doc_id)) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(bytes)) => Ok(bytes),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}

/// TASK-210 — open `.ink` v2 ZIP bytes into the engine (web open path).
///
/// `bytes` is borrowed as `&[u8]` (no JSON bloat). `maxHistorySteps` is optional
/// (falls back to the engine's configured budget). Returns the same JSON shape as
/// native `native_engine_open_file_bytes`: `{ doc, previewDataUrl, sourceFormat,
/// fileSizeBytes }`. Colliding `docId`s are replaced cleanly (open = replace).
#[wasm_bindgen]
pub fn open_ink_bytes(
    doc_id: &str,
    file_name: &str,
    max_history_steps: Option<u32>,
    bytes: &[u8],
) -> Result<JsValue, JsValue> {
    match try_with_app(|app| {
        commands::open_ink_bytes(
            app,
            doc_id,
            file_name,
            max_history_steps.map(|v| v as usize),
            bytes,
        )
    }) {
        None => Err(JsValue::from_str(
            "ink-wasm: engine not initialized (or app slot busy)",
        )),
        Some(Ok(v)) => value_to_js(&v),
        Some(Err(e)) => Err(JsValue::from_str(&e)),
    }
}