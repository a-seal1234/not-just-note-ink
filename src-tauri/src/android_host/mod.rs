//! Android host for `ink-engine` (TASK-197).
//!
//! The Tauri Android Activity owns a fullscreen `SurfaceView` UNDER the
//! transparent WebView (TASK-196). This module turns the proven TASK-195
//! spike host into the app's REAL native engine on Android:
//! - The Kotlin/JNI bridge (cpp/native-lib.cpp) forwards the SurfaceView's
//!   `ANativeWindow*` here via [`surface_created`] instead of spawning a
//!   separate spike engine with its own hardcoded document.
//! - [`init_for_main_window`] only records the AppHandle + prefs and waits
//!   for that first surface; the engine spawns on
//!   `SurfaceTarget::AndroidNdk` (Vulkan, Adreno) exactly like the spike,
//!   then attaches its `DocumentManager` as THE app document store
//!   (`native_docs::attach_engine_documents`), replays every command React
//!   queued before init, sets `ENGINE_ACTIVE`, emits
//!   `native-engine://ready`, and calls `on_complete(true)` — the same
//!   signals the Windows DX12 and Linux Vulkan hosts emit. React therefore
//!   opens the `data-native-canvas` cutout and the canvas under the
//!   WebView becomes visible with strokes landing in the active document.
//! - Stylus samples forwarded from `dispatchTouchEvent` (TASK-196) enter
//!   through [`pointer`] into the engine's winink ring (`backend = 2`),
//!   identical to the spike host mapping.
//! - Surface loss detaches (parks) the engine keeping the document
//!   (TASK-195), and the next `surfaceCreated` re-attaches or respawns.
//!
//! Public API mirrors `linux_host`/`win_host` exactly so `lib.rs` setup and
//! every `native_engine_*` command work unchanged on Android.

use super::*;
use ink_engine::{EngineConfig, EngineEvent, EngineHandle, InputProducers, SurfaceTarget};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::thread::JoinHandle;
use tauri::Emitter;

struct NativeEngineRuntime {
    engine: Arc<EngineHandle>,
    composition_mode: String,
    event_thread: Option<JoinHandle<()>>,
    last_viewport: ViewportRect,
    ui_visible: bool,
}

#[derive(Default)]
struct PendingStartupCommands {
    viewport: Option<(ViewportRect, bool)>,
    occluded_rects: Option<Vec<UiRect>>,
    document: Option<(u32, u32, bool)>,
    appearance: Option<([f32; 4], bool)>,
    display_config: Option<CompositorDisplayConfig>,
    camera: Option<CameraState>,
    cursor_config: Option<CursorConfig>,
    cursor_shape: Option<Option<ink_engine::CursorShape>>,
    brush_params: Option<BrushParams>,
    full_brush: Option<NativeBrushConfig>,
    mask_mode: Option<bool>,
    pressure_curve: Option<GlobalPressureCurve>,
    rulers: Option<(Option<StraightRulerConfig>, Option<PerspectiveRulerConfig>)>,
    symmetry_ruler: Option<Option<SymmetryRulerConfig>>,
    stabilizer_mode: Option<(StabilizerMode, f32)>,
    cursor_pro_options: Option<CursorProConfig>,
    policy: Option<InteractionPolicy>,
    collab_points_enabled: Option<bool>,
    brush_textures: Vec<(String, BrushTextureKind, bool, u32, u32, Vec<u8>)>,
}

static RUNTIME: LazyLock<Mutex<Option<NativeEngineRuntime>>> = LazyLock::new(|| Mutex::new(None));
static PENDING_STARTUP: LazyLock<Mutex<PendingStartupCommands>> =
    LazyLock::new(|| Mutex::new(PendingStartupCommands::default()));
static ENGINE_ACTIVE: AtomicBool = AtomicBool::new(false);
static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);
static PENDING_VRAM_BUDGET_BYTES: AtomicU64 = AtomicU64::new(0);
static STROKE_ACTIVE_FLAG: LazyLock<parking_lot::RwLock<Option<Arc<AtomicBool>>>> =
    LazyLock::new(|| parking_lot::RwLock::new(None));
static SURFACE_W_PX: AtomicU32 = AtomicU32::new(0);
static SURFACE_H_PX: AtomicU32 = AtomicU32::new(0);
/// Window/size of a surface that arrived BEFORE init_for_main_window
/// recorded its params (the Activity creates its SurfaceView before
/// Tauri setup runs). Consumed by init_for_main_window to spawn at once.
static PENDING_SURFACE: LazyLock<Mutex<Option<(usize, u32, u32)>>> =
    LazyLock::new(|| Mutex::new(None));
static ENGINE_POINTER_EVENTS: AtomicU64 = AtomicU64::new(0);

/// Init parameters captured at `init_for_main_window`, consumed when the
/// first SurfaceView surface arrives from the Activity.
struct PendingInit {
    app: tauri::AppHandle,
    gpu_preferences: GpuInitPreferences,
    initial_vram_budget_bytes: u64,
    on_complete: Option<Box<dyn FnOnce(bool) + Send>>,
}
static PENDING_INIT: LazyLock<Mutex<Option<PendingInit>>> = LazyLock::new(|| Mutex::new(None));

const NOT_ACTIVE: &str = "Native engine is not active";

/// TASK-200: stashed AppHandle so JNI entry points (gesture keys, barrel
/// rotation) can emit Tauri events to React before/after engine spawn.
static APP_HANDLE: LazyLock<Mutex<Option<tauri::AppHandle>>> =
    LazyLock::new(|| Mutex::new(None));

pub const EVENT_STYLUS_GESTURE: &str = "native-engine://stylus-gesture";
pub const EVENT_STYLUS_ROTATION: &str = "native-engine://stylus-rotation";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StylusGesturePayload {
    /// Android key code: 194 squeeze, 195 double-press, 196 slide-up, 197 slide-down.
    pub key_code: i32,
    /// KeyEvent action: 0 = DOWN, 1 = UP.
    pub action: i32,
    pub repeat_count: i32,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StylusRotationPayload {
    /// Barrel roll in degrees, -180..180 (float since TASK-203).
    pub degrees: f32,
}

fn fail_init(app_handle: &tauri::AppHandle, err: &str) {
    record_init_error(err);
    mark_init_finished();
    let _ = app_handle.emit(EVENT_READY, get_status());
}

fn complete_init(ok: bool) {
    let pending = PENDING_INIT.lock().ok().and_then(|mut g| g.take());
    if let Some(mut p) = pending {
        if let Some(cb) = p.on_complete.take() {
            cb(ok);
        }
    }
    mark_init_finished();
}

pub fn init_for_main_window<F>(
    app_handle: tauri::AppHandle,
    _main_window: &tauri::WebviewWindow,
    gpu_preferences: GpuInitPreferences,
    initial_vram_budget_bytes: u64,
    on_complete: F,
) -> Result<(), String>
where
    F: FnOnce(bool) + Send + 'static,
{
    SHUTDOWN_REQUESTED.store(false, Ordering::SeqCst);
    // TASK-200: stash for JNI gesture/rotation emits.
    if let Ok(mut guard) = APP_HANDLE.lock() {
        *guard = Some(app_handle.clone());
    }
    clear_init_error();
    reset_engine_log(&format!(
        "=== InkStudio v{} Native Engine Log (Android) ===",
        env!("CARGO_PKG_VERSION")
    ));
    log_engine_line(&format!(
        "Android host init recorded (power_preference={:?}, force_cpu_renderer={}); waiting for SurfaceView surface",
        gpu_preferences.power_preference, gpu_preferences.force_cpu_renderer
    ));
    if let Ok(mut guard) = PENDING_INIT.lock() {
        *guard = Some(PendingInit {
            app: app_handle,
            gpu_preferences,
            initial_vram_budget_bytes,
            on_complete: Some(Box::new(on_complete)),
        });
    }
    // Surface may already exist (Activity creates it before Tauri setup):
    // spawn now instead of waiting for a surfaceCreated that won't repeat.
    let stashed = PENDING_SURFACE.lock().ok().and_then(|mut g| g.take());
    if let Some((w, sw, sh)) = stashed {
        log_engine_line(&format!("Android init: spawning on stashed surface {sw}x{sh}"));
        let _ = spawn_on_surface(w, sw, sh);
    }
    Ok(())
}

struct SurfaceTargetAndroid {
    window: usize,
}

fn android_target(window: usize) -> SurfaceTarget {
    SurfaceTarget::AndroidNdk {
        native_window: window,
        on_resize: Arc::new(|w: u32, h: u32| {
            log_engine_line(&format!("Android surface resize {w}x{h}"));
        }),
    }
}

/// Called from JNI (`ink_spike_probe_init`) when the overlay SurfaceView is
/// created. Spawns the real engine on first surface; on later surfaces
/// re-attaches the parked engine (keeping the document) or respawns if the
/// previous engine died.
pub fn surface_created(window: usize, width: u32, height: u32) -> i32 {
    SURFACE_W_PX.store(width, Ordering::Release);
    SURFACE_H_PX.store(height, Ordering::Release);
    // Already running: if parked (detached), re-attach to the new window.
    let existing = {
        let guard = RUNTIME.lock().unwrap();
        guard.as_ref().map(|rt| Arc::clone(&rt.engine))
    };
    if let Some(engine) = existing {
        if ENGINE_ACTIVE.load(Ordering::Acquire) {
            // Surface recreated while active is not expected (destroy always
            // detaches first); re-assert the React cutout viewport (engine
            // coords), not a fullscreen rect — a fullscreen reset here is
            // exactly the TASK-198 canvas-offset bug.
            if let Some((vp, vp_vis)) = last_cutout_viewport() {
                let (ev, ev_vis) = effective_engine_viewport(vp, 0, 0, width, height);
                engine.send_command(EngineCommand::SetViewport(ev));
                engine.send_command(EngineCommand::SetVisible(vp_vis && ev_vis));
            }
            return 0;
        }
        let (tx, rx) = crossbeam_channel::bounded::<Result<(), String>>(1);
        engine.send_command(EngineCommand::Njn(NjnCommand::AttachSurface {
            target: android_target(window),
            done: tx,
        }));
        return match rx.recv_timeout(std::time::Duration::from_secs(10)) {
            Ok(Ok(())) => {
                ENGINE_ACTIVE.store(true, Ordering::SeqCst);
                // Re-assert the React cutout (engine coords). If React has
                // not sent one yet, notify_window_shown/React's next viewport
                // push will set it; never fall back to fullscreen dpr=1.
                if let Some((vp, vp_vis)) = last_cutout_viewport() {
                    let (ev, ev_vis) = effective_engine_viewport(vp, 0, 0, width, height);
                    engine.send_command(EngineCommand::SetViewport(ev));
                    engine.send_command(EngineCommand::SetVisible(vp_vis && ev_vis));
                }
                log_engine_line(&format!("Android surface re-attached {width}x{height} (document kept)"));
                0
            }
            Ok(Err(e)) => {
                log_engine_line(&format!("Android surface re-attach failed: {e}"));
                4
            }
            Err(e) => {
                log_engine_line(&format!("Android re-attach ack timeout: {e}"));
                5
            }
        };
    }
    spawn_on_surface(window, width, height)
}

fn spawn_on_surface(window: usize, width: u32, height: u32) -> i32 {
    let pending = PENDING_INIT.lock().ok().and_then(|mut g| g.take());
    let Some(pending) = pending else {
        // Surface arrived before Tauri setup recorded init params: stash
        // window+size; init_for_main_window spawns the moment it lands.
        if let Ok(mut g) = PENDING_SURFACE.lock() {
            *g = Some((window, width, height));
        }
        log_engine_line("Android surface before init_for_main_window; stashed for setup");
        return 6;
    };
    let PendingInit {
        app,
        gpu_preferences,
        initial_vram_budget_bytes,
        on_complete,
    } = pending;
    let init_started = std::time::Instant::now();
    let effective_vram = {
        let pending_vram = PENDING_VRAM_BUDGET_BYTES.load(Ordering::Acquire);
        if pending_vram != 0 { pending_vram } else { initial_vram_budget_bytes }
            .clamp(64 * 1024 * 1024, 8192 * 1024 * 1024)
    };
    let mut memory_budget = ink_engine::memory::MemoryBudgetConfig::default();
    memory_budget.vram_budget_bytes = effective_vram;
    let engine_cfg = EngineConfig {
        memory_budget,
        scratch_backend: Some(Arc::new(crate::native_docs::TauriScratchDiskBackend)),
        gpu_preferences,
        largest_display_pixels: (width as u64) * (height as u64),
        ..EngineConfig::default()
    };
    if !gpu_preferences.force_cpu_renderer {
        crate::gpu_guard::arm();
    }
    let (engine, producers) = match EngineHandle::spawn(android_target(window), engine_cfg) {
        Ok(pair) => pair,
        Err(err) => {
            crate::gpu_guard::disarm();
            fail_init(&app, &err);
            if let Some(cb) = on_complete {
                cb(false);
            }
            mark_init_finished();
            return 1;
        }
    };
    if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
        crate::gpu_guard::disarm();
        engine.shutdown();
        mark_init_finished();
        if let Some(cb) = on_complete {
            cb(false);
        }
        return 7;
    }
    let diag = engine.diagnostics();
    log_engine_line(&format!(
        "Android engine ready in {:.1} ms (adapter='{}', backend='{}', present='{}', composition='{}', surface={}x{})",
        init_started.elapsed().as_secs_f64() * 1000.0,
        diag.adapter_name,
        diag.backend,
        diag.present_mode,
        diag.composition_mode,
        width,
        height,
    ));
    *STROKE_ACTIVE_FLAG.write() = Some(engine.stroke_active_flag());
    crate::native_docs::attach_engine_documents(engine.documents());
    attach_input(&engine, producers);

    let event_thread = spawn_event_bridge(app.clone(), engine.events().clone());
    let engine_arc = Arc::new(engine);
    let composition_mode = diag.composition_mode.clone();
    {
        let mut guard = RUNTIME.lock().unwrap();
        *guard = Some(NativeEngineRuntime {
            engine: Arc::clone(&engine_arc),
            composition_mode,
            event_thread,
            last_viewport: ViewportRect {
                x_px: 0,
                y_px: 0,
                width_px: width,
                height_px: height,
                dpr: 1.0,
            },
            ui_visible: false,
        });
        let pending = PENDING_STARTUP.lock().ok().map(|mut p| std::mem::take(&mut *p));
        if let Some(p) = pending {
            // Capture the queued React viewport BEFORE replay so the initial
            // engine viewport is the cutout React measured (physical px +
            // real DPR). Replaying and then overwriting with a fullscreen
            // dpr=1 rect — the old code — shifted the canvas up-left behind
            // the panels until the next viewport push (TASK-198).
            let queued_viewport = p.viewport;
            replay_pending(&engine_arc, p);
            if let Some((vp, vis)) = queued_viewport {
                let (ev, ev_vis) = effective_engine_viewport(vp, 0, 0, width, height);
                engine_arc.send_command(EngineCommand::SetViewport(ev));
                engine_arc.send_command(EngineCommand::SetVisible(vis && ev_vis));
            }
        }
    }
    ENGINE_ACTIVE.store(true, Ordering::SeqCst);
    log_engine_line("Android native engine active — signaling ready (cutout opens)");
    mark_init_finished();
    let _ = app.emit(EVENT_READY, get_status());
    if let Some(cb) = on_complete {
        cb(true);
    }
    0
}

fn attach_input(engine: &EngineHandle, producers: InputProducers) {
    let InputProducers { wintab, winink, nav } = producers;
    let hit_test = engine.hit_test();
    // SPSC producers cannot be cloned: this host owns the winink ring
    // outright (JNI pushes straight in via pointer(), and the WebView
    // pen bridge pushes through the same stashed producer — TASK-204).
    if let Ok(mut g) = ANDROID_WININK_PRODUCER.lock() {
        *g = Some(winink);
    }
    drop(wintab);
    crate::tablet_input::attach_engine_rings_android(hit_test);
    // TASK-203: back to keepalive. Hover went the standard Android way
    // (Kotlin observes for the lockout, WebView/Chromium renders the
    // preview via pointer events), so nothing pushes nav Hover anymore;
    // the producer just stays alive in the static so its channel is not
    // dropped while the engine runs. (Finger nav also stays in Chromium.)
    if let Ok(mut g) = ANDROID_NAV_PRODUCER.lock() {
        *g = Some(nav);
    }
    let _ = hit_test;
}

/// JNI pointer entry (`ink_spike_probe_pointer`): same mapping as the
/// TASK-195 spike host — every stylus sample (incl. historical) into the
/// winink ring (`backend = 2`).
pub fn pointer(
    action: i32,
    _pointer_id: i32,
    tool_type: i32,
    x: f32,
    y: f32,
    pressure: f32,
    _size: f32,
    tilt: f32,
    _orientation: f32,
    _down_time_ms: i64,
    _event_time_ms: i64,
    _tool_major: f32,
    _tool_minor: f32,
    _source: i32,
    _display_id: i32,
    button_state: i32,
) -> i32 {
    let (phase, buttons): (u8, u16) = match action {
        0 => (1, 1),
        2 => (2, if pressure > 0.0 { 1 } else { 0 }),
        1 => (3, 0),
        3 => (3, 0),
        5 => (1, 1),
        6 => (3, 0),
        // TASK-203: Android hover actions (ENTER=7, MOVE=8, EXIT=9) are no
        // longer consumed here — Kotlin falls them through to the standard
        // WebView path (see MainActivity). If one ever reaches this entry
        // point anyway, map it to engine hover/leave phases (0/4) rather
        // than a phantom stroke move, and drop it (no ring/nav push).
        7 | 8 => (0, 0),
        9 => (4, 0),
        _ => (2, 0),
    };
    let is_stylus = tool_type == 2 || tool_type == 4;
    // TASK-198 second line of defense: with Stylus-only on, never let a
    // finger/mouse sample into the engine ring (Kotlin gates first).
    if !is_stylus && is_stylus_only() {
        return 0;
    }
    // TASK-199 defense in depth: when React says the active tool is not a
    // native-stroke tool (Lasso/Transform/Liquify/Retouch/modal), Kotlin
    // releases the stylus to the WebView and nothing should reach the ring
    // from this path either.
    if is_stylus && !NATIVE_STROKE_ENABLED.load(Ordering::Acquire) {
        return 0;
    }
    let mut buttons = buttons;
    if tool_type == 4 {
        buttons |= 8;
    }
    // TASK-200: Android MotionEvent buttonState uses BUTTON_STYLUS_PRIMARY
    // (32) / BUTTON_STYLUS_SECONDARY (64); the engine expects bit1/barrel1
    // (2) and bit2/barrel2 (4) — the same bits the WININK desktop path sets.
    // The tip bit (1) is already derived from action/pressure above, so a
    // held barrel button with the tip down now reaches the engine as
    // buttons=1|2|4 exactly like on desktop.
    if button_state & 32 != 0 {
        buttons |= 2;
    }
    if button_state & 64 != 0 {
        buttons |= 4;
    }
    // TASK-198/205: JNI coords are window physical px; the engine viewport
    // is surface-local @0,0 (see effective_engine_viewport). Subtract the
    // last React cutout origin (cutout_origin_phys) so point tests/camera
    // conversion line up 1:1 with the rendered canvas. Before any cutout
    // arrives, fall back to raw px.
    let (margin_x, margin_y) = cutout_origin_phys();
    let sample_now_ms = ink_engine::clock::now_ms();
    // TASK-204 proof: throttled log of the twist actually stamped, so
    // "rotation arrives but never reaches samples" is distinguishable
    // from "rotation never arrives".
    let stamped_twist = current_sample_twist(sample_now_ms).unwrap_or(0.0);
    static TWIST_STAMP_COUNT: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);
    if is_stylus && stamped_twist.abs() > 0.01 {
        let m = TWIST_STAMP_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
        if m == 1 || m % 120 == 0 {
            log_engine_line(&format!(
                "Android sample twist stamp #{m} twist={stamped_twist:.2} phase={phase}"
            ));
        }
    }
    let sample = ink_engine::NativeInputSample {
        phys_x: x - margin_x,
        phys_y: y - margin_y,
        pressure: if phase == 3 { 0.0 } else { pressure.clamp(0.0, 1.0) },
        tilt_x: tilt,
        tilt_y: 0.0,
        // TASK-201/203: vendor barrel roll (0..360) once the posture
        // stream has reported; 0.0 before that (pre-TASK-201 behaviour).
        // TASK-203 interpolates between the last two posture stamps at
        // the sample time (see current_sample_twist) instead of stamping
        // the latest value piecewise-constant. The engine's stabilizer
        // circular-smooths twist and transforms it into document space
        // for Twist-mode brushes / Twist cursor source.
        twist: stamped_twist,
        timestamp_ms: sample_now_ms,
        buttons,
        phase,
        backend: if is_stylus { 2 } else { 3 },
    };
    ENGINE_POINTER_EVENTS.fetch_add(1, Ordering::Relaxed);
    // TASK-204: hover phases (0/4) DO enter the ring now. The engine
    // treats phase 0 as hover (tablet_input.rs convention) and phase 4
    // as leave; dropping them (TASK-203) left the preview with no
    // engine-bound path. Kotlin still falls hover through to the WebView
    // (standard Android delivery); this entry point is only reached when
    // Kotlin forwards (fast-path tools) — and the WebView bridge below
    // pushes the same phases for the other tools.
    // Push straight into the engine's winink ring stashed at spawn
    // (identical route to the TASK-195 spike host).
    if let Ok(mut guard) = ANDROID_WININK_PRODUCER.lock() {
        if let Some(tx) = guard.as_mut() {
            tx.push(sample);
            return 0;
        }
    }
    3
}

/// JNI surface-changed entry: re-assert the React cutout viewport in the
/// new surface size (engine coords). Never reset to fullscreen dpr=1.
pub fn surface_changed(width: u32, height: u32) -> i32 {
    SURFACE_W_PX.store(width, Ordering::Release);
    SURFACE_H_PX.store(height, Ordering::Release);
    if let Some(engine) = engine() {
        if let Some((vp, vp_vis)) = last_cutout_viewport() {
            let (ev, ev_vis) = effective_engine_viewport(vp, 0, 0, width, height);
            engine.send_command(EngineCommand::SetViewport(ev));
            engine.send_command(EngineCommand::SetVisible(vp_vis && ev_vis));
        }
    }
    0
}

/// JNI surface-destroyed entry: blocking detach (park, keep document).
/// Returns 0 once the render thread acked dropping its wgpu surface, so
/// JNI may then release the ANativeWindow reference.
pub fn surface_destroyed() -> i32 {
    let Some(engine) = engine() else {
        return 0;
    };
    let (tx, rx) = crossbeam_channel::bounded::<Result<(), String>>(1);
    engine.send_command(EngineCommand::Njn(NjnCommand::DetachSurface { done: tx }));
    match rx.recv_timeout(std::time::Duration::from_secs(5)) {
        Ok(Ok(())) => {
            ENGINE_ACTIVE.store(false, Ordering::SeqCst);
            log_engine_line("Android surface detached (engine parked, document kept)");
            0
        }
        Ok(Err(e)) => {
            log_engine_line(&format!("Android detach failed: {e}"));
            4
        }
        Err(e) => {
            log_engine_line(&format!("Android detach ack timeout: {e}"));
            5
        }
    }
}

fn replay_pending(engine: &EngineHandle, pending: PendingStartupCommands) {
    if let Some((w, h, cb)) = pending.document {
        engine.send_command(EngineCommand::SetDocumentSize { width: w, height: h, show_checkerboard: cb });
    }
    if let Some((matte, cb)) = pending.appearance {
        engine.send_command(EngineCommand::SetMatteColor(matte));
        engine.send_command(EngineCommand::SetShowCheckerboard(cb));
    }
    if let Some(cfg) = pending.display_config {
        engine.send_command(EngineCommand::SetDisplayConfig(cfg));
    }
    if let Some(cam) = pending.camera {
        engine.send_command(EngineCommand::SetCamera(cam));
    }
    if let Some(rects) = pending.occluded_rects {
        engine.send_command(EngineCommand::SetOccludedRects(rects));
    }
    if let Some(cursor) = pending.cursor_config {
        engine.send_command(EngineCommand::SetCursorConfig(cursor));
    }
    if let Some(shape) = pending.cursor_shape {
        engine.send_command(EngineCommand::SetCursorShape(shape.map(Box::new)));
    }
    if let Some(params) = pending.brush_params {
        engine.send_command(EngineCommand::SetBrushParams(params));
    }
    if let Some(full) = pending.full_brush {
        engine.send_command(EngineCommand::SetFullBrushConfig(Box::new(full)));
    }
    if let Some(mask_mode) = pending.mask_mode {
        engine.send_command(EngineCommand::SetMaskMode(mask_mode));
    }
    if let Some(curve) = pending.pressure_curve {
        engine.send_command(EngineCommand::SetGlobalPressureCurve(curve));
    }
    if let Some((straight, perspective)) = pending.rulers {
        engine.send_command(EngineCommand::SetRulers { straight, perspective });
    }
    if let Some(sym) = pending.symmetry_ruler {
        engine.send_command(EngineCommand::SetSymmetryRuler(sym));
    }
    if let Some((mode, radius)) = pending.stabilizer_mode {
        engine.send_command(EngineCommand::SetStabilizerMode { mode, pull_string_radius_px: radius });
    }
    if let Some(opts) = pending.cursor_pro_options {
        engine.send_command(EngineCommand::SetCursorProOptions(opts.into()));
    }
    if let Some(policy) = pending.policy {
        engine.send_command(EngineCommand::SetInteractionPolicy(policy));
    }
    if let Some(enabled) = pending.collab_points_enabled {
        engine.send_command(EngineCommand::SetCollabPointsEnabled(enabled));
    }
    for (hash, kind, is_png, width, height, data) in pending.brush_textures {
        engine.send_command(EngineCommand::UploadBrushTexture { hash, kind, is_png, width, height, data });
    }
}

fn spawn_event_bridge(
    app_handle: tauri::AppHandle,
    event_rx: crossbeam_channel::Receiver<EngineEvent>,
) -> Option<JoinHandle<()>> {
    std::thread::Builder::new()
        .name("inkstudio-engine-events".to_string())
        .spawn(move || {
            let mut logged_first_present = false;
            loop {
                let Ok(evt) = event_rx.recv() else {
                    if !SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
                        let diag = get_diagnostics();
                        log_engine_line(&format!(
                            "Render thread stopped unexpectedly (frames={}, recoveries={}, last_device_lost_reason='{}')",
                            diag.total_frames_rendered, diag.device_lost_recoveries, diag.last_device_lost_reason
                        ));
                    }
                    mark_engine_crashed(&app_handle, "engine event channel closed");
                    break;
                };
                match evt {
                    EngineEvent::CameraChanged { camera, commit } => {
                        let _ = app_handle.emit(
                            EVENT_CAMERA,
                            NativeCameraEventPayload {
                                pan_x: camera.pan_x,
                                pan_y: camera.pan_y,
                                zoom: camera.zoom,
                                rotation: camera.rotation,
                                flip_x: camera.flip_x,
                                flip_y: camera.flip_y,
                                commit,
                            },
                        );
                    }
                    EngineEvent::Diagnostics(diag) => {
                        if !logged_first_present && diag.total_frames_rendered > 0 {
                            logged_first_present = true;
                            crate::gpu_guard::disarm();
                            log_engine_line(&format!(
                                "First frame presented (size={}x{}, adapter='{}', composition='{}')",
                                diag.swapchain_width, diag.swapchain_height, diag.adapter_name, diag.composition_mode
                            ));
                        }
                        let _ = app_handle.emit(EVENT_DIAGNOSTICS, diag);
                    }
                    EngineEvent::PointerStat { doc_x, doc_y, pressure } => {
                        let _ = app_handle.emit(EVENT_POINTER_STAT, NativePointerStatPayload { doc_x, doc_y, pressure });
                    }
                    EngineEvent::HistoryChanged { doc_id, history } => {
                        crate::raster_journal::notify_history_changed();
                        let _ = app_handle.emit(EVENT_HISTORY, NativeHistoryEventPayload { doc_id, history });
                    }
                    EngineEvent::ThumbnailsUpdated { doc_id, updates } => {
                        let _ = app_handle.emit(EVENT_THUMBNAILS, NativeThumbnailsEventPayload { doc_id, updates });
                    }
                    EngineEvent::StrokeCommitted {
                        doc_id,
                        layer_id,
                        entry_id,
                        dirty_rect,
                        history,
                        points,
                        stroke_id,
                        is_mask,
                        touched_coords,
                        collab_capture_id,
                    } => {
                        crate::raster_journal::notify_history_changed();
                        let _ = app_handle.emit(
                            EVENT_STROKE_COMMITTED,
                            NativeStrokeCommittedEventPayload {
                                doc_id,
                                layer_id,
                                entry_id,
                                dirty_rect,
                                history,
                                points,
                                stroke_id,
                                is_mask,
                                touched_coords,
                                collab_capture_id,
                            },
                        );
                    }
                    EngineEvent::CollabLiveStrokeStart { doc_id, layer_id, stroke_id, first_point, symmetry_ruler } => {
                        let _ = app_handle.emit(
                            EVENT_COLLAB_LIVE_STROKE_START,
                            NativeCollabLiveStrokePayload {
                                doc_id,
                                layer_id,
                                stroke_id,
                                first_point: Some(first_point),
                                symmetry_ruler,
                                points: Vec::new(),
                            },
                        );
                    }
                    EngineEvent::CollabLiveStrokeChunk { doc_id, layer_id, stroke_id, points } => {
                        let _ = app_handle.emit(
                            EVENT_COLLAB_LIVE_STROKE_CHUNK,
                            NativeCollabLiveStrokePayload {
                                doc_id,
                                layer_id,
                                stroke_id,
                                first_point: None,
                                symmetry_ruler: None,
                                points,
                            },
                        );
                    }
                    EngineEvent::CollabLiveStrokeCancel { doc_id, layer_id, stroke_id } => {
                        let _ = app_handle.emit(
                            EVENT_COLLAB_LIVE_STROKE_CANCEL,
                            NativeCollabLiveStrokePayload {
                                doc_id,
                                layer_id,
                                stroke_id,
                                first_point: None,
                                symmetry_ruler: None,
                                points: Vec::new(),
                            },
                        );
                    }
                    EngineEvent::SelectionChanged { doc_id, selection } => {
                        let _ = app_handle.emit(EVENT_SELECTION_CHANGED, NativeSelectionChangedPayload { doc_id, selection });
                    }
                    EngineEvent::AutoCreatedCel { doc_id, frame_index, layer, insert_index } => {
                        let _ = app_handle.emit(
                            EVENT_AUTO_CREATED_CEL,
                            NativeAutoCreatedCelPayload { doc_id, frame_index, layer, insert_index },
                        );
                    }
                    EngineEvent::ViewportInvalidated => {
                        let _ = app_handle.emit(EVENT_VIEWPORT_INVALIDATED, ());
                    }
                    EngineEvent::DeviceRecovered => {
                        let reason = get_diagnostics().last_device_lost_reason;
                        log_engine_line(&format!(
                            "GPU device recovered after a surface/device reset (reason: {})",
                            if reason.is_empty() { "unknown" } else { reason.as_str() }
                        ));
                        let _ = app_handle.emit(EVENT_DEVICE_RECOVERED, ());
                    }
                    EngineEvent::BrushTexturesEvicted(hashes) => {
                        if !hashes.is_empty() {
                            let _ = app_handle.emit(EVENT_BRUSH_TEXTURES_EVICTED, hashes);
                        }
                    }
                    EngineEvent::EngineCrashed { message } => {
                        mark_engine_crashed(&app_handle, &message);
                    }
                }
            }
        })
        .ok()
}

pub fn shutdown() {
    SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
    crate::gpu_guard::disarm();
    ENGINE_ACTIVE.store(false, Ordering::SeqCst);
    PENDING_VRAM_BUDGET_BYTES.store(0, Ordering::Release);
    if let Ok(mut pending) = PENDING_STARTUP.lock() {
        *pending = PendingStartupCommands::default();
    }
    mark_init_finished();
    *STROKE_ACTIVE_FLAG.write() = None;
    crate::native_docs::detach_engine_documents();
    crate::tablet_input::detach_engine_rings_android();
    let runtime = RUNTIME.lock().ok().and_then(|mut g| g.take());
    if let Some(mut rt) = runtime {
        rt.engine.shutdown();
        if let Some(ev_thread) = rt.event_thread.take() {
            let _ = ev_thread.join();
        }
    }
}

pub fn is_active() -> bool {
    ENGINE_ACTIVE.load(Ordering::Acquire)
}

fn mark_engine_crashed(app_handle: &tauri::AppHandle, message: &str) {
    if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
        return;
    }
    if !ENGINE_ACTIVE.swap(false, Ordering::SeqCst) {
        return;
    }
    *STROKE_ACTIVE_FLAG.write() = None;
    log_engine_line(&format!("FATAL: native render thread stopped: {message}"));
    let _ = app_handle.emit(EVENT_ENGINE_CRASHED, message.to_string());
}

pub fn is_stroke_active() -> bool {
    STROKE_ACTIVE_FLAG.read().as_ref().is_some_and(|flag| flag.load(Ordering::Acquire))
}

pub fn barrier_flush_active_stroke(commit: bool) {
    if let Some(engine) = engine() {
        engine.barrier_flush_active_stroke(commit);
    }
}

/// TASK-198: the React cutout rect (`viewport`) is in window physical px at
/// the WebView's DPR. The ink-engine, however, treats `ViewportRect` as
/// SURFACE-LOCAL: `acquire_frame_target` resizes the swapchain to
/// `width_px × height_px` and the camera math assumes the surface's (0,0) is
/// the cutout origin (`phys_to_local_css` subtracts x_px/y_px only for point
/// tests). On desktop this works because the host moves/resizes the actual
/// window/surface to the cutout. Android's SurfaceView is always fullscreen
/// and cannot be moved under the WebView, so forwarding `x_px/y_px` verbatim
/// rendered the canvas shifted up-left by exactly that offset (hidden behind
/// the Sub Tool panel) while the Nav minimap (CSS-space camera) stayed
/// correct. Fix: send the engine a surface-local rect (origin 0,0, size =
/// cutout size clamped to the surface, DPR preserved) and keep the original
/// cutout margins so `pointer()` can map window px → surface px for the
/// engine's point tests by subtracting the same margins. `dpr` is forwarded
/// unchanged — React already multiplied CSS px by it; the engine divides by
/// it back to CSS, so no second conversion may happen here.
fn effective_engine_viewport(
    cutout: ViewportRect,
    _margin_x: i32,
    _margin_y: i32,
    surface_w: u32,
    surface_h: u32,
) -> (ViewportRect, bool) {
    if cutout.width_px == 0 || cutout.height_px == 0 {
        return (
            ViewportRect {
                x_px: 0,
                y_px: 0,
                width_px: 0,
                height_px: 0,
                dpr: cutout.dpr,
            },
            false,
        );
    }
    // TASK-199: the SurfaceView now sits exactly on the cutout (Kotlin
    // moves it in onCutoutChanged), so surface size == cutout size in
    // steady state. The engine buffer must equal the VIEW size or
    // SurfaceFlinger stretches it (non-uniform scale => ellipses). The old
    // code clamped the WINDOW-space cutout rect into the now-cutout-sized
    // surface, double-applying the origin offset (1768x1881 cutout at
    // x=728 against a 1768x1881 surface -> bogus 1040x1703 buffer).
    // Prefer the measured surface size; fall back to the cutout size
    // before the first surfaceChanged lands.
    let (w, h) = if surface_w > 0 && surface_h > 0 {
        (surface_w, surface_h)
    } else {
        (cutout.width_px, cutout.height_px)
    };
    (
        ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: w,
            height_px: h,
            dpr: cutout.dpr,
        },
        w > 0 && h > 0,
    )
}

/// TASK-205: cutout origin in window physical px — the same origin JNI
/// samples subtract, so WebView-bridge samples land in the same
/// surface-local space the engine viewport tests (`contains_phys`).
/// React bridge coords are window/client physical px (clientX × dpr);
/// without this conversion they fall outside the @0,0 engine rect and
/// the hover cursor is cleared every sample.
pub fn cutout_origin_phys() -> (f32, f32) {
    last_cutout_viewport()
        .map(|(vp, _)| (vp.x_px as f32, vp.y_px as f32))
        .unwrap_or((0.0, 0.0))
}

fn last_cutout_viewport() -> Option<(ViewportRect, bool)> {
    RUNTIME
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|rt| (rt.last_viewport, rt.ui_visible)))
}

pub fn set_viewport(viewport: ViewportRect, visible: bool) -> Result<(), String> {
    let mut guard = RUNTIME.lock().map_err(|_| "Native engine runtime lock poisoned".to_string())?;
    let Some(rt) = guard.as_mut() else {
        if let Ok(mut pending) = PENDING_STARTUP.lock() {
            pending.viewport = Some((viewport, visible));
        }
        return Ok(());
    };
    rt.last_viewport = viewport;
    rt.ui_visible = visible;
    let engine = Arc::clone(&rt.engine);
    drop(guard);
    // TASK-198: mirror the cutout into Kotlin so dispatchTouchEvent knows
    // canvas vs UI areas (Focus Mode changes land here automatically).
    notify_kotlin_cutout(&viewport);
    let surface_w = SURFACE_W_PX.load(Ordering::Acquire);
    let surface_h = SURFACE_H_PX.load(Ordering::Acquire);
    let (ev, ev_vis) = effective_engine_viewport(viewport, viewport.x_px, viewport.y_px, surface_w, surface_h);
    log_engine_line(&format!(
        "Android viewport cutout x={} y={} {}x{} dpr={} visible={} -> engine {}x{} @0,0 equiv_vis={} (surface {}x{})",
        viewport.x_px, viewport.y_px, viewport.width_px, viewport.height_px, viewport.dpr, visible,
        ev.width_px, ev.height_px, ev_vis, surface_w, surface_h
    ));
    engine.send_command(EngineCommand::SetViewport(ev));
    engine.send_command(EngineCommand::SetVisible(visible && ev_vis));
    Ok(())
}

pub fn notify_window_shown() {
    if let Some(engine) = engine() {
        if let Some((vp, vis)) = last_cutout_viewport() {
            let surface_w = SURFACE_W_PX.load(Ordering::Acquire);
            let surface_h = SURFACE_H_PX.load(Ordering::Acquire);
            let (ev, ev_vis) = effective_engine_viewport(vp, vp.x_px, vp.y_px, surface_w, surface_h);
            engine.send_command(EngineCommand::SetViewport(ev));
            engine.send_command(EngineCommand::SetVisible(vis && ev_vis));
        }
        engine.send_command(EngineCommand::NotifySurfaceInvalidated);
    }
}

pub fn notify_window_activated() {
    if let Some(engine) = engine() {
        engine.send_command(EngineCommand::RequestRepaint);
    }
}

fn engine() -> Option<Arc<EngineHandle>> {
    RUNTIME.lock().ok().and_then(|g| g.as_ref().map(|rt| Arc::clone(&rt.engine)))
}

fn send(cmd: EngineCommand) {
    if let Some(engine) = engine() {
        engine.send_command(cmd);
    }
}

fn send_or_queue<T>(
    value: T,
    cmd: impl FnOnce(T) -> EngineCommand,
    queue: impl FnOnce(&mut PendingStartupCommands, T),
) {
    if let Ok(guard) = RUNTIME.lock() {
        if let Some(rt) = guard.as_ref() {
            rt.engine.send_command(cmd(value));
        } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
            queue(&mut pending, value);
        }
    }
}

fn request<T>(
    timeout_secs: u64,
    what: &str,
    make: impl FnOnce(crossbeam_channel::Sender<Result<T, String>>) -> EngineCommand,
) -> Result<T, String> {
    let rx = {
        let guard = RUNTIME.lock().map_err(|_| "Native engine runtime lock poisoned".to_string())?;
        let Some(rt) = guard.as_ref() else {
            return Err(NOT_ACTIVE.to_string());
        };
        let (tx, rx) = crossbeam_channel::bounded(1);
        rt.engine.send_command(make(tx));
        rx
    };
    rx.recv_timeout(std::time::Duration::from_secs(timeout_secs))
        .map_err(|_| format!("Timed out waiting for {what}"))?
}

pub fn set_occluded_rects(rects: Vec<UiRect>) {
    // TASK-205: React sends window/client physical px; the Android engine
    // viewport (and hit-test points) are surface-local @0,0. Convert
    // occluders by the cutout origin too, or every hover point reads as
    // occluded/outside and the preview is suppressed engine-side.
    let (ox, oy) = cutout_origin_phys();
    let rects: Vec<UiRect> = rects
        .into_iter()
        .map(|r| UiRect {
            x: r.x - ox,
            y: r.y - oy,
            width: r.width,
            height: r.height,
        })
        .collect();
    send_or_queue(rects, EngineCommand::SetOccludedRects, |p, v| p.occluded_rects = Some(v));
}

pub fn set_document(width: u32, height: u32, show_checkerboard: bool) {
    send_or_queue(
        (width, height, show_checkerboard),
        |(width, height, show_checkerboard)| EngineCommand::SetDocumentSize { width, height, show_checkerboard },
        |p, v| p.document = Some(v),
    );
}

pub fn set_appearance(matte_rgba: [f32; 4], show_checkerboard: bool) {
    if let Ok(guard) = RUNTIME.lock() {
        if let Some(rt) = guard.as_ref() {
            rt.engine.send_command(EngineCommand::SetMatteColor(matte_rgba));
            rt.engine.send_command(EngineCommand::SetShowCheckerboard(show_checkerboard));
        } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
            pending.appearance = Some((matte_rgba, show_checkerboard));
        }
    }
}

pub fn set_display_config(config: CompositorDisplayConfig) {
    send_or_queue(config, EngineCommand::SetDisplayConfig, |p, v| p.display_config = Some(v));
}

pub fn invalidate_compositor_cache() {
    send(EngineCommand::InvalidateCompositorCache);
}

pub fn invalidate_document(doc_id: String) {
    send(EngineCommand::InvalidateDocument(doc_id));
}

pub fn render_document_flattened(doc_id: Option<String>, options: FlattenOptions) -> Result<(u32, u32, Vec<u8>), String> {
    request(30, "GPU document flatten", |reply| EngineCommand::RenderDocumentFlattened { doc_id, options, reply })
}

pub fn render_layer_thumbnail_gpu(doc_id: Option<String>, layer_id: String, max_dim: u32) -> Result<(u32, u32, Vec<u8>), String> {
    request(10, "GPU layer thumbnail", |reply| EngineCommand::RenderLayerThumbnail { doc_id, layer_id, max_dim, reply })
}

pub fn set_camera(camera: CameraState) {
    send_or_queue(camera, EngineCommand::SetCamera, |p, v| p.camera = Some(v));
}

pub fn set_cursor(config: CursorConfig) {
    send_or_queue(config, EngineCommand::SetCursorConfig, |p, v| p.cursor_config = Some(v));
}

pub fn set_cursor_shape(shape: Option<ink_engine::CursorShape>) {
    send_or_queue(shape, |s| EngineCommand::SetCursorShape(s.map(Box::new)), |p, v| p.cursor_shape = Some(v));
}

pub fn set_brush(params: BrushParams) {
    send_or_queue(params, EngineCommand::SetBrushParams, |p, v| p.brush_params = Some(v));
}

pub fn set_full_brush(config: NativeBrushConfig) {
    send_or_queue(config, |c| EngineCommand::SetFullBrushConfig(Box::new(c)), |p, v| p.full_brush = Some(v));
}

pub fn clean_dirty_brush(preset_key: Option<String>) {
    send(EngineCommand::CleanDirtyBrush(preset_key));
}

pub fn set_mask_mode(enabled: bool) {
    send_or_queue(enabled, EngineCommand::SetMaskMode, |p, v| p.mask_mode = Some(v));
}

pub fn render_brush_preview(brush: NativeBrushConfig, width: u32, height: u32) -> Result<(u32, u32, Vec<u8>), String> {
    request(5, "GPU brush preview", |reply| EngineCommand::RenderBrushPreview { brush: Box::new(brush), width, height, reply })
}

pub fn render_scratchpad_preview(
    brush: NativeBrushConfig,
    strokes: Vec<ScratchpadStrokeInput>,
    width: u32,
    height: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    request(5, "GPU scratchpad preview", |reply| EngineCommand::RenderScratchpadPreview {
        brush: Box::new(brush),
        strokes,
        width,
        height,
        reply,
    })
}

pub fn set_pressure_curve(curve: GlobalPressureCurve) {
    send_or_queue(curve, EngineCommand::SetGlobalPressureCurve, |p, v| p.pressure_curve = Some(v));
}

pub fn set_rulers(straight: Option<StraightRulerConfig>, perspective: Option<PerspectiveRulerConfig>) {
    send_or_queue(
        (straight, perspective),
        |(straight, perspective)| EngineCommand::SetRulers { straight, perspective },
        |p, v| p.rulers = Some(v),
    );
}

pub fn set_symmetry_ruler(config: Option<SymmetryRulerConfig>) {
    send_or_queue(config, EngineCommand::SetSymmetryRuler, |p, v| p.symmetry_ruler = Some(v));
}

pub fn set_stabilizer_mode(mode: StabilizerMode, pull_string_radius_px: f32) {
    send_or_queue(
        (mode, pull_string_radius_px),
        |(mode, pull_string_radius_px)| EngineCommand::SetStabilizerMode { mode, pull_string_radius_px },
        |p, v| p.stabilizer_mode = Some(v),
    );
}

pub fn set_cursor_pro_options(options: CursorProConfig) {
    send_or_queue(options, |o| EngineCommand::SetCursorProOptions(o.into()), |p, v| p.cursor_pro_options = Some(v));
}

pub fn upload_brush_texture(hash: String, kind: BrushTextureKind, is_png: bool, width: u32, height: u32, data: Vec<u8>) {
    if let Ok(guard) = RUNTIME.lock() {
        if let Some(rt) = guard.as_ref() {
            rt.engine.send_command(EngineCommand::UploadBrushTexture { hash, kind, is_png, width, height, data });
        } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
            if pending.brush_textures.len() < 64 {
                pending.brush_textures.push((hash, kind, is_png, width, height, data));
            }
        }
    }
}

pub fn set_policy(policy: InteractionPolicy) {
    // TASK-199: derive the Kotlin fast-path gate from the same fields the
    // engine uses. Liquify/Retouch/Other tools and any modal must reach the
    // WebView, so their stylus events are released in dispatchTouchEvent.
    let fast_path = policy.active_tool.is_native_stroke_tool()
        && policy.native_stroke_enabled
        && !policy.modal_open;
    NATIVE_STROKE_ENABLED.store(fast_path, Ordering::SeqCst);
    notify_kotlin_native_stroke(fast_path);
    send_or_queue(policy, EngineCommand::SetInteractionPolicy, |p, v| p.policy = Some(v));
}

pub fn set_collab_points_enabled(enabled: bool) {
    send_or_queue(enabled, EngineCommand::SetCollabPointsEnabled, |p, v| p.collab_points_enabled = Some(v));
}

pub fn clear_canvas() {
    send(EngineCommand::ClearCanvas);
}

pub fn sync_active_document() {
    crate::raster_journal::notify_history_changed();
    send(EngineCommand::SyncActiveDocument);
}

pub fn set_vram_budget(budget_bytes: u64) {
    PENDING_VRAM_BUDGET_BYTES.store(budget_bytes, Ordering::Release);
    send(EngineCommand::SetVramBudget(budget_bytes));
}

pub fn flush_gpu_pool() {
    send(EngineCommand::FlushGpuPool);
}

pub fn gpu_pool_stats() -> GpuPoolStats {
    engine().map(|e| e.gpu_pool_stats()).unwrap_or_default()
}

pub fn get_diagnostics() -> EngineDiagnostics {
    if let Ok(guard) = RUNTIME.lock() {
        if let Some(rt) = guard.as_ref() {
            let mut diag = rt.engine.diagnostics();
            if diag.composition_mode.is_empty() {
                diag.composition_mode = rt.composition_mode.clone();
            }
            return diag;
        }
    }
    let mut diag = EngineDiagnostics::default();
    // Before the first surface the engine does not exist yet; report the
    // Android Vulkan identity so status consumers never see an empty backend.
    diag.backend = "Vulkan".to_string();
    diag.composition_mode = "Android Surface (Vulkan)".to_string();
    diag
}

pub fn retouch_session() -> Arc<Mutex<RetouchSession>> {
    engine().map(|e| e.retouch_session()).unwrap_or_else(|| Arc::clone(&FALLBACK_RETOUCH_SESSION))
}

pub fn liquify_begin(multi_layer: bool, layer_ids: Option<Vec<String>>) -> Result<Vec<String>, String> {
    request(10, "LiquifyBegin", |reply| EngineCommand::LiquifyBegin { multi_layer, layer_ids, reply })
}

pub fn liquify_step(step: LiquifyStepParams) -> Result<RectI32, String> {
    request(10, "LiquifyStep", |reply| EngineCommand::LiquifyStep { step, reply })
}

pub fn liquify_commit() -> Result<(Vec<String>, RectI32), String> {
    request(20, "LiquifyCommit", |reply| EngineCommand::LiquifyCommit { reply })
}

pub fn liquify_cancel() {
    send(EngineCommand::LiquifyCancel);
}

pub fn transform_begin(
    mode: TransformMode,
    layer_ids: Option<Vec<String>>,
    ignore_selection: bool,
) -> Result<TransformSessionSnapshot, String> {
    request(15, "TransformBegin", |reply| EngineCommand::TransformBegin {
        mode,
        layer_ids,
        ignore_selection,
        reply,
    })
}

pub fn transform_update(payload: TransformUpdatePayload) -> Result<TransformSessionSnapshot, String> {
    request(10, "TransformUpdate", |reply| EngineCommand::TransformUpdate { payload, reply })
}

pub fn transform_switch_mode(next_mode: TransformMode) -> Result<TransformSessionSnapshot, String> {
    request(15, "TransformSwitchMode", |reply| EngineCommand::TransformSwitchMode { next_mode, reply })
}

pub fn transform_commit() -> Result<TransformCommitResult, String> {
    request(20, "TransformCommit", |reply| EngineCommand::TransformCommit { reply })
}

pub fn transform_cancel() {
    send(EngineCommand::TransformCancel);
}

pub fn set_tool_preview_rgba8(rect: RectI32, rgba: Vec<u8>, opacity: f32, replaced_layer_id: Option<String>) {
    send(EngineCommand::SetToolPreviewRgba8 { rect, rgba, opacity, replaced_layer_id });
}

pub fn clear_tool_preview() {
    send(EngineCommand::ClearToolPreview);
}

pub fn remote_stroke_start(params: RemoteStrokeStartParams) {
    send(EngineCommand::RemoteStrokeStart(params));
}

pub fn remote_stroke_chunk(peer_id: String, stroke_id: String, points: Vec<RemoteStrokePoint>) {
    send(EngineCommand::RemoteStrokeChunk { peer_id, stroke_id, points });
}

pub fn remote_stroke_finish(peer_id: String, stroke_id: String) {
    send(EngineCommand::RemoteStrokeFinish { peer_id, stroke_id });
}

pub fn remote_stroke_dispose(peer_id: String, stroke_id: String) {
    send(EngineCommand::RemoteStrokeDispose { peer_id, stroke_id });
}

pub fn remote_peer_dispose(peer_id: String) {
    send(EngineCommand::RemotePeerDispose { peer_id });
}

pub fn remote_strokes_handoff(strokes: Vec<(String, String)>) {
    send(EngineCommand::RemoteStrokesHandoff { strokes });
}

pub fn remote_layer_dispose(layer_id: String) {
    send(EngineCommand::RemoteLayerDispose { layer_id });
}

pub fn remote_drafts_clear() {
    send(EngineCommand::RemoteDraftsClear);
}

/// Phase 2 Hard Cutover: raw-pointer vector stroke forwarders (engine owns in-flight state
/// and uses its live camera for canvas→doc conversion).
pub fn vector_stroke_begin(
    doc_id: String,
    layer_id: String,
    temp_id: String,
    style: ink_engine::vector::ActiveVectorToolStyle,
    sample: ink_engine::vector::RawPointerSample,
) {
    send(EngineCommand::Njn(NjnCommand::VectorStrokeBegin {
        doc_id,
        layer_id,
        temp_id,
        style,
        sample,
    }));
}

pub fn vector_stroke_push_points(
    doc_id: String,
    layer_id: String,
    temp_id: String,
    samples: Vec<ink_engine::vector::RawPointerSample>,
) {
    send(EngineCommand::Njn(NjnCommand::VectorStrokePushPoints {
        doc_id,
        layer_id,
        temp_id,
        samples,
    }));
}

pub fn vector_stroke_end(
    doc_id: String,
    layer_id: String,
    temp_id: String,
    defer_to_host: bool,
) -> Option<ink_engine::vector::VectorStrokeEndResult> {
    let rx = {
        let guard = RUNTIME.lock().ok()?;
        let rt = guard.as_ref()?;
        let (tx, rx) = crossbeam_channel::bounded(1);
        rt.engine.send_command(EngineCommand::Njn(NjnCommand::VectorStrokeEnd {
            doc_id,
            layer_id,
            temp_id,
            defer_to_host,
            reply: Some(tx),
        }));
        rx
    };
    rx.recv_timeout(std::time::Duration::from_secs(5)).ok().flatten()
}

pub fn vector_stroke_cancel(doc_id: String, layer_id: String, temp_id: String) {
    send(EngineCommand::Njn(NjnCommand::VectorStrokeCancel {
        doc_id,
        layer_id,
        temp_id,
    }));
}

// ---------------------------------------------------------------------------------------
// JNI entry points used by cpp/native-lib.cpp (the TASK-196 overlay bridge).
// Kept as free C ABI symbols so the bridge needs no engine-specific code.
// ---------------------------------------------------------------------------------------

/// Stashes the engine's winink ring producer for direct JNI pushes.
/// Set once at spawn (called from `attach_input`).
pub static ANDROID_WININK_PRODUCER: LazyLock<Mutex<Option<ink_engine::TabletRingProducer>>> =
    LazyLock::new(|| Mutex::new(None));

/// TASK-202/203: engine nav ring producer keepalive. TASK-202 wired it for
/// Hover pushes; TASK-203 moved hover to the standard Android path, so it
/// is keepalive-only again (channel must stay open while the engine runs).
pub static ANDROID_NAV_PRODUCER: LazyLock<Mutex<Option<ink_engine::NavRingProducer>>> =
    LazyLock::new(|| Mutex::new(None));


#[no_mangle]
pub extern "C" fn ink_android_surface_created(window: *mut c_void, width: i32, height: i32) -> i32 {
    if window.is_null() || width <= 0 || height <= 0 { return 1; }
    surface_created(window as usize, width as u32, height as u32)
}

#[no_mangle]
pub extern "C" fn ink_android_pointer(
    action: i32, pointer_id: i32, tool_type: i32,
    x: f32, y: f32, pressure: f32, size: f32, tilt: f32, orientation: f32,
    down_time_ms: i64, event_time_ms: i64,
    tool_major: f32, tool_minor: f32, source: i32, display_id: i32,
    button_state: i32,
) -> i32 {
    pointer(action, pointer_id, tool_type, x, y, pressure, size, tilt, orientation,
            down_time_ms, event_time_ms, tool_major, tool_minor, source, display_id, button_state)
}

#[no_mangle]
pub extern "C" fn ink_android_surface_changed(width: i32, height: i32) -> i32 {
    if width <= 0 || height <= 0 { return 1; }
    surface_changed(width as u32, height as u32)
}

#[no_mangle]
pub extern "C" fn ink_android_surface_destroyed() -> i32 { surface_destroyed() }

/// TASK-198: React Settings `Stylus-only drawing` switch. Kotlin keeps the
/// flag too (for dispatchTouchEvent gating); Rust stores it here so the
/// engine ring is a second line of defense — finger samples never reach
/// ink-engine when enabled, whatever path produced them.
static STYLUS_ONLY: AtomicBool = AtomicBool::new(true);

/// TASK-199: mirrors the React-derived fast-path decision (see set_policy).
/// Defaults to true so brush drawing works before the first policy sync;
/// Kotlin holds the same default and is corrected on the first set_policy.
static NATIVE_STROKE_ENABLED: AtomicBool = AtomicBool::new(true);

pub fn set_stylus_only(enabled: bool) {
    STYLUS_ONLY.store(enabled, Ordering::SeqCst);
    log_engine_line(&format!("Android stylus-only drawing = {enabled}"));
    notify_kotlin_stylus_only(enabled);
}

pub fn is_stylus_only() -> bool {
    STYLUS_ONLY.load(Ordering::Acquire)
}

#[no_mangle]
pub extern "C" fn ink_android_set_stylus_only(enabled: i32) {
    set_stylus_only(enabled != 0);
}

// TASK-198: Rust → Kotlin callbacks. The C++ bridge (libinkoverlay.so)
// owns the JNIEnv/JavaVM; it exports these two C symbols which call
// MainActivity.onCutoutChanged / onStylusOnlyChanged. Resolved lazily via
// dlsym on libinkoverlay.so so Rust needs no jni crate and no link dep.
// Callbacks are best-effort: missing bridge = Kotlin keeps defaults.
type CutoutChangedFn = unsafe extern "C" fn(i32, i32, i32, i32);
type StylusOnlyChangedFn = unsafe extern "C" fn(i32);

fn bridge_cutout_fn() -> Option<CutoutChangedFn> {
    static FN: LazyLock<Mutex<Option<usize>>> = LazyLock::new(|| Mutex::new(None));
    if let Ok(guard) = FN.lock() {
        if let Some(addr) = *guard {
            return Some(unsafe { std::mem::transmute::<usize, CutoutChangedFn>(addr) });
        }
    }
    // Resolve outside the lock to avoid holding it across dlsym.
    let addr = unsafe {
        let name = b"ink_android_cutout_changed\0";
        let handle = libc::dlopen(b"libinkoverlay.so\0".as_ptr() as *const libc::c_char, libc::RTLD_NOW);
        if handle.is_null() {
            std::ptr::null()
        } else {
            libc::dlsym(handle, name.as_ptr() as *const libc::c_char)
        }
    };
    if addr.is_null() {
        return None;
    }
    if let Ok(mut guard) = FN.lock() {
        *guard = Some(addr as usize);
    }
    Some(unsafe { std::mem::transmute::<usize, CutoutChangedFn>(addr as usize) })
}

fn bridge_stylus_only_fn() -> Option<StylusOnlyChangedFn> {
    static FN: LazyLock<Mutex<Option<usize>>> = LazyLock::new(|| Mutex::new(None));
    if let Ok(guard) = FN.lock() {
        if let Some(addr) = *guard {
            return Some(unsafe { std::mem::transmute::<usize, StylusOnlyChangedFn>(addr) });
        }
    }
    let addr = unsafe {
        let name = b"ink_android_stylus_only_changed\0";
        let handle = libc::dlopen(b"libinkoverlay.so\0".as_ptr() as *const libc::c_char, libc::RTLD_NOW);
        if handle.is_null() {
            std::ptr::null()
        } else {
            libc::dlsym(handle, name.as_ptr() as *const libc::c_char)
        }
    };
    if addr.is_null() {
        return None;
    }
    if let Ok(mut guard) = FN.lock() {
        *guard = Some(addr as usize);
    }
    Some(unsafe { std::mem::transmute::<usize, StylusOnlyChangedFn>(addr as usize) })
}

fn notify_kotlin_cutout(vp: &ViewportRect) {
    if let Some(f) = bridge_cutout_fn() {
        unsafe {
            f(
                vp.x_px,
                vp.y_px,
                vp.width_px as i32,
                vp.height_px as i32,
            )
        };
    }
}

fn notify_kotlin_stylus_only(enabled: bool) {
    if let Some(f) = bridge_stylus_only_fn() {
        unsafe { f(if enabled { 1 } else { 0 }) };
    }
}

// TASK-199: Rust -> Kotlin stylus routing. React already syncs
// InteractionPolicy (active_tool + native_stroke_enabled + modal_open) via
// native_engine_set_policy; mirror the derived fast-path decision into
// Kotlin so dispatchTouchEvent only intercepts stylus for tools the
// ink-engine ring actually handles (Brush/Decoration/Eraser/SelectPen/
// SelectEraser with native stroke enabled and no modal). Everything else
// (Lasso rect/wand, Transform, Liquify, Retouch, fill/text/shape, modals)
// falls through to the WebView PointerEvent handlers.
type NativeStrokeChangedFn = unsafe extern "C" fn(i32);

fn bridge_native_stroke_fn() -> Option<NativeStrokeChangedFn> {
    static FN: LazyLock<Mutex<Option<usize>>> = LazyLock::new(|| Mutex::new(None));
    if let Ok(guard) = FN.lock() {
        if let Some(addr) = *guard {
            return Some(unsafe { std::mem::transmute::<usize, NativeStrokeChangedFn>(addr) });
        }
    }
    let addr = unsafe {
        let name = b"ink_android_native_stroke_changed\0";
        let handle = libc::dlopen(b"libinkoverlay.so\0".as_ptr() as *const libc::c_char, libc::RTLD_NOW);
        if handle.is_null() {
            std::ptr::null()
        } else {
            libc::dlsym(handle, name.as_ptr() as *const libc::c_char)
        }
    };
    if addr.is_null() {
        return None;
    }
    if let Ok(mut guard) = FN.lock() {
        *guard = Some(addr as usize);
    }
    Some(unsafe { std::mem::transmute::<usize, NativeStrokeChangedFn>(addr as usize) })
}

fn notify_kotlin_native_stroke(enabled: bool) {
    if let Some(f) = bridge_native_stroke_fn() {
        unsafe { f(if enabled { 1 } else { 0 }) };
    }
}

/// TASK-200: vendor gesture key from Kotlin (194..197). Emitted verbatim;
/// React owns the mapping to actions and repeat filtering. Throttled log:
/// squeeze auto-repeats while held, so only boundary presses log.
pub fn stylus_gesture(key_code: i32, action: i32, repeat_count: i32) {
    if action == 0 && repeat_count == 0 {
        log_engine_line(&format!(
            "Android pen gesture key={key_code} action={action} repeat={repeat_count}"
        ));
    }
    if let Ok(guard) = APP_HANDLE.lock() {
        if let Some(app) = guard.as_ref() {
            let _ = app.emit(
                EVENT_STYLUS_GESTURE,
                StylusGesturePayload { key_code, action, repeat_count },
            );
        }
    }
}

/// TASK-201/203: latest vendor barrel rotation, kept as float degrees
/// (-180..180, axis17*360) with the host clock time it arrived. Stamped
/// onto pointer samples in `pointer()` (0..360 for the engine); brushes
/// whose angle dynamics is Twist follow it, everything else ignores it.
struct RotationStamp {
    deg: f32,
    at_ms: f64,
}
static LAST_ROTATION: parking_lot::Mutex<(Option<RotationStamp>, Option<RotationStamp>)> =
    parking_lot::Mutex::new((None, None));

/// Smallest signed delta from `a` to `b` in degrees, in (-180, 180].
fn wrap_delta_deg(from: f32, to: f32) -> f32 {
    let d = (to - from).rem_euclid(360.0);
    if d > 180.0 { d - 360.0 } else { d }
}

/// Engine twist (degrees, 0..360) for a sample at `now_ms`, or `None`
/// before the vendor stream has reported anything (samples then keep the
/// historical 0.0, identical to pre-TASK-201 behaviour).
///
/// TASK-204 smoothness: posture events arrive on their own cadence while
/// pointer samples run at digitizer rate, so stamping the latest value
/// makes twist piecewise-constant. TASK-203 extrapolated *forward* from
/// the latest stamp (`latest + delta*t`), which runs ahead of the
/// physical pen and reads as reversed/ahead — Krita instead reads the
/// latest stored value directly at dab time. Correct shape: interpolate
/// **between** prev→latest along the wrapped shortest-path delta,
/// clamped to that interval by sample time (samples after `latest`'s
/// timestamp keep `latest`; samples before `prev` keep prev-side value).
/// The engine stabilizer's 6 ms circular EMA then only cleans noise.
pub fn current_sample_twist(now_ms: f64) -> Option<f32> {
    let guard = LAST_ROTATION.lock();
    let (prev, last) = (&guard.0, &guard.1);
    let last = last.as_ref()?;
    let latest = last.deg;
    let prev = match prev {
        Some(p) => p,
        None => return Some(latest.rem_euclid(360.0)),
    };
    let dt = (last.at_ms - prev.at_ms).max(1.0);
    let t = (((now_ms - prev.at_ms) / dt).clamp(0.0, 1.0)) as f32;
    let delta = wrap_delta_deg(prev.deg, latest);
    Some((prev.deg + delta * t).rem_euclid(360.0))
}

/// TASK-200/201/203: barrel rotation degrees (-180..180, float) from the
/// vendor posture stream. Stores the timestamped value for `pointer()`
/// and emits per decoded event; React throttles/handles the rest.
pub fn stylus_rotation(degrees: f32) {
    let now_ms = ink_engine::clock::now_ms();
    // TASK-204 proof: count arrivals so a silently-dead JNI path (e.g.
    // signature mismatch after the float change) is visible in logcat
    // instead of looking identical to "user isn't rolling".
    static ROTATION_IN_COUNT: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);
    let n = ROTATION_IN_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
    if n == 1 || n % 60 == 0 {
        log_engine_line(&format!(
            "Android pen rotation IN #{n} deg={degrees:.2} (throttled)"
        ));
    }
    {
        let mut guard = LAST_ROTATION.lock();
        guard.0 = guard.1.take();
        guard.1 = Some(RotationStamp {
            deg: degrees,
            at_ms: now_ms,
        });
    }
    if let Ok(guard) = APP_HANDLE.lock() {
        if let Some(app) = guard.as_ref() {
            let _ = app.emit(
                EVENT_STYLUS_ROTATION,
                StylusRotationPayload { degrees },
            );
        }
    }
}

#[no_mangle]
pub extern "C" fn ink_android_stylus_gesture(key_code: i32, action: i32, repeat_count: i32) {
    stylus_gesture(key_code, action, repeat_count);
}

#[no_mangle]
pub extern "C" fn ink_android_stylus_rotation(degrees: f32) {
    stylus_rotation(degrees);
}

#[no_mangle]
pub extern "C" fn ink_android_status() -> *const std::ffi::c_char {
    let text = format!(
        "android-host active={} ptr={} surface={}x{}",
        is_active(),
        ENGINE_POINTER_EVENTS.load(Ordering::Relaxed),
        SURFACE_W_PX.load(Ordering::Relaxed),
        SURFACE_H_PX.load(Ordering::Relaxed),
    );
    let c = std::ffi::CString::new(text)
        .unwrap_or_else(|_| std::ffi::CString::new("android-host <bad utf8>").unwrap());
    c.into_raw()
}
