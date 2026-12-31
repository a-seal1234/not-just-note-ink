//! macOS desktop host for `ink-engine` (AppKit + WKWebView), with the same public API as the
//! Windows and Linux hosts.
//!
//! Compositing: the canvas is its own layer-hosting `NSView` with a `CAMetalLayer`, a sibling
//! placed **below** the `WKWebView`, which draws no background. The page is opaque everywhere
//! but the canvas cutout; behind the whole view tree the window paints the theme matte, so
//! seams never show the desktop. The engine renders into the layer with Metal
//! (`SurfaceTarget::CoreAnimationLayer`). There is no CPU renderer presentation on macOS.
//!
//! AppKit objects live on the main thread only (`HOST`, `input`). IPC threads reach it through
//! `AppHandle::run_on_main_thread`. Input goes from a local `NSEvent` monitor ([`input`])
//! straight into the engine's rings; the DOM pen / touch bridge feeds the second tablet ring.
//!
//! Shutdown order: remove the event monitor and detach the rings -> stop and join the render
//! thread (drops the Metal surface) -> remove the canvas view and its layer.

use super::*;
use ink_engine::{EngineConfig, EngineEvent, EngineHandle, InputProducers, SurfaceTarget};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{msg_send, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{NSColor, NSScreen, NSView, NSWindow, NSWindowOrderingMode};
use objc2_foundation::{NSNumber, NSPoint, NSRect, NSSize, NSString};
use objc2_quartz_core::{CAMetalLayer, CATransaction};
use std::cell::RefCell;
use std::sync::atomic::AtomicU64;
use std::thread::JoinHandle;
use tauri::Emitter;

mod input;

/// Matte behind the web view until the frontend reports the theme colour.
const DEFAULT_MATTE_RGB: (f64, f64, f64) = (22.0 / 255.0, 22.0 / 255.0, 22.0 / 255.0);

struct NativeEngineRuntime {
    engine: Arc<EngineHandle>,
    composition_mode: String,
    event_thread: Option<JoinHandle<()>>,
    last_viewport: ViewportRect,
    ui_visible: bool,
    last_effective_viewport: ViewportRect,
    last_effective_visible: bool,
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
/// Serializes every viewport application (IPC + startup replay) and counts IPC-driven ones,
/// so the replay of a viewport queued before init never overwrites a fresher IPC viewport.
static VIEWPORT_APPLY_LOCK: parking_lot::Mutex<()> = parking_lot::const_mutex(());
static VIEWPORT_APPLY_SEQ: AtomicU64 = AtomicU64::new(0);
static ENGINE_ACTIVE: AtomicBool = AtomicBool::new(false);
static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);
static PENDING_VRAM_BUDGET_BYTES: AtomicU64 = AtomicU64::new(0);
static STROKE_ACTIVE_FLAG: LazyLock<parking_lot::RwLock<Option<Arc<AtomicBool>>>> =
    LazyLock::new(|| parking_lot::RwLock::new(None));
/// For `run_on_main_thread` from IPC and engine threads.
static APP_HANDLE: parking_lot::Mutex<Option<tauri::AppHandle>> = parking_lot::const_mutex(None);

const NOT_ACTIVE: &str = "Native engine is not active";

/// AppKit-side state of the host. Main thread only.
struct MacHost {
    window: Retained<NSWindow>,
    webview: Retained<NSView>,
    canvas: Retained<NSView>,
    layer: Retained<CAMetalLayer>,
}

thread_local! {
    static HOST: RefCell<Option<MacHost>> = const { RefCell::new(None) };
}

/// Runs `f` on the main thread: now if this is it, otherwise queued.
fn on_main_thread(f: impl FnOnce() + Send + 'static) {
    if MainThreadMarker::new().is_some() {
        f();
        return;
    }
    let app = APP_HANDLE.lock().clone();
    if let Some(app) = app {
        if let Err(e) = app.run_on_main_thread(f) {
            log_engine_line(&format!("macOS host: main thread dispatch failed: {e}"));
        }
    }
}

fn with_host<R>(f: impl FnOnce(&mut MacHost) -> R) -> Option<R> {
    HOST.with(|h| h.try_borrow_mut().ok().and_then(|mut g| g.as_mut().map(f)))
}

// ---------------------------------------------------------------------------------------
// Main-thread setup
// ---------------------------------------------------------------------------------------

struct HostSetup {
    layer_ptr: usize,
    largest_display_pixels: u64,
}

fn largest_screen_pixels(mtm: MainThreadMarker) -> u64 {
    NSScreen::screens(mtm)
        .iter()
        .map(|screen| {
            let size = screen.frame().size;
            let scale = screen.backingScaleFactor();
            ((size.width * scale).max(0.0) * (size.height * scale).max(0.0)) as u64
        })
        .max()
        .unwrap_or(0)
}

fn set_window_matte(window: &NSWindow, rgb: (f64, f64, f64)) {
    let color = NSColor::colorWithSRGBRed_green_blue_alpha(rgb.0, rgb.1, rgb.2, 1.0);
    window.setBackgroundColor(Some(&color));
}

/// # Safety
/// `webview_ptr` / `window_ptr` must be the live `WKWebView` and `NSWindow` of the main window.
unsafe fn setup_mac_host(
    webview_ptr: *mut std::ffi::c_void,
    window_ptr: *mut std::ffi::c_void,
    mtm: MainThreadMarker,
) -> Result<HostSetup, String> {
    let webview = unsafe { Retained::retain(webview_ptr.cast::<NSView>()) }
        .ok_or_else(|| "null WKWebView".to_string())?;
    let window = unsafe { Retained::retain(window_ptr.cast::<NSWindow>()) }
        .ok_or_else(|| "null NSWindow".to_string())?;
    let parent = unsafe { webview.superview() }.ok_or_else(|| "web view has no superview".to_string())?;

    // `transparent: true` already makes wry do this; set it here too so the cutout never
    // depends on that. `drawsBackground` is only reachable through key-value coding.
    let no = NSNumber::new_bool(false);
    let key = NSString::from_str("drawsBackground");
    let object: &AnyObject = &webview;
    let _: () = unsafe { msg_send![object, setValue: &*no, forKey: &*key] };

    // The window itself stays opaque: its matte shows wherever neither the page nor the canvas
    // paints.
    window.setOpaque(true);
    set_window_matte(&window, DEFAULT_MATTE_RGB);
    window.setAcceptsMouseMovedEvents(true);

    let layer = CAMetalLayer::new();
    layer.setContentsScale(window.backingScaleFactor());
    layer.setOpaque(true);
    let canvas = NSView::initWithFrame(NSView::alloc(mtm), NSRect::ZERO);
    // Layer first, then `wantsLayer`: a layer-hosting view that AppKit does not draw into.
    canvas.setLayer(Some(&layer));
    canvas.setWantsLayer(true);
    canvas.setHidden(true);
    parent.setWantsLayer(true);
    parent.addSubview_positioned_relativeTo(&canvas, NSWindowOrderingMode::Below, Some(&webview));

    let layer_ptr = Retained::as_ptr(&layer) as usize;
    HOST.with(|h| {
        *h.borrow_mut() = Some(MacHost { window, webview, canvas, layer });
    });
    Ok(HostSetup { layer_ptr, largest_display_pixels: largest_screen_pixels(mtm) })
}

/// Places the canvas view under the frontend's viewport. Main thread only.
fn apply_view_on_main(vp: ViewportRect, visible: bool) {
    with_host(|h| {
        let scale = h.window.backingScaleFactor().max(1.0);
        let (x, y) = (f64::from(vp.x_px) / scale, f64::from(vp.y_px) / scale);
        let (width, height) = (f64::from(vp.width_px) / scale, f64::from(vp.height_px) / scale);
        // The frontend measures from the top left; AppKit views may measure from the bottom.
        let y = if h.webview.isFlipped() { y } else { h.webview.bounds().size.height - y - height };
        let local = NSRect::new(NSPoint::new(x, y), NSSize::new(width, height));
        // SAFETY: reading the superview on the main thread; it outlives this call.
        let parent = unsafe { h.webview.superview() };
        let frame = h.webview.convertRect_toView(local, parent.as_deref());
        CATransaction::begin();
        // No implicit animation: the canvas must track the page's layout immediately.
        CATransaction::setDisableActions(true);
        if visible && !vp_is_empty(&vp) {
            h.canvas.setFrame(frame);
        }
        h.layer.setContentsScale(scale);
        h.canvas.setHidden(!visible || vp_is_empty(&vp));
        CATransaction::commit();
    });
}

fn vp_is_empty(vp: &ViewportRect) -> bool {
    vp.width_px == 0 || vp.height_px == 0
}

fn hide_canvas_on_main() {
    on_main_thread(|| apply_view_on_main(ViewportRect::default(), false));
}

// ---------------------------------------------------------------------------------------
// Engine start-up
// ---------------------------------------------------------------------------------------

fn fail_init(app_handle: &tauri::AppHandle, err: &str) {
    record_init_error(err);
    mark_init_finished();
    let _ = app_handle.emit(EVENT_READY, get_status());
}

pub fn init_for_main_window<F>(
    app_handle: tauri::AppHandle,
    main_window: &tauri::WebviewWindow,
    mut gpu_preferences: GpuInitPreferences,
    initial_vram_budget_bytes: u64,
    on_complete: F,
) -> Result<(), String>
where
    F: FnOnce(bool) + Send + 'static,
{
    SHUTDOWN_REQUESTED.store(false, Ordering::SeqCst);
    *APP_HANDLE.lock() = Some(app_handle.clone());
    clear_init_error();
    let init_started = std::time::Instant::now();
    reset_engine_log(&format!("=== InkStudio v{} Native Engine Log (macOS) ===", env!("CARGO_PKG_VERSION")));
    log_engine_line(&format!(
        "Starting native engine initialization (power_preference={:?}, force_software_adapter={}, force_cpu_renderer={})",
        gpu_preferences.power_preference, gpu_preferences.force_software_adapter, gpu_preferences.force_cpu_renderer
    ));
    if gpu_preferences.force_cpu_renderer {
        log_engine_line("The CPU compatibility renderer is not available on macOS; using Metal");
        gpu_preferences.force_cpu_renderer = false;
    }

    let app_for_setup = app_handle.clone();
    let setup_res = main_window.with_webview(move |platform_webview| {
        let setup = match MainThreadMarker::new() {
            // SAFETY: both pointers come from the live main window, on the main thread.
            Some(mtm) => unsafe { setup_mac_host(platform_webview.inner(), platform_webview.ns_window(), mtm) },
            None => Err("not on the main thread".to_string()),
        };
        match setup {
            Ok(setup) => {
                log_engine_line(&format!("macOS host ready (largest display {} px)", setup.largest_display_pixels));
                spawn_engine_init(app_for_setup, setup, gpu_preferences, initial_vram_budget_bytes, init_started, on_complete);
            }
            Err(e) => {
                let err = format!("macOS compositing host setup failed: {e}");
                fail_init(&app_for_setup, &err);
                on_complete(false);
            }
        }
    });
    if let Err(e) = setup_res {
        let err = format!("with_webview setup failed: {e}");
        fail_init(&app_handle, &err);
        return Err(err);
    }
    Ok(())
}

fn spawn_engine_init<F>(
    app_handle: tauri::AppHandle,
    setup: HostSetup,
    gpu_preferences: GpuInitPreferences,
    initial_vram_budget_bytes: u64,
    init_started: std::time::Instant,
    on_complete: F,
) where
    F: FnOnce(bool) + Send + 'static,
{
    let app_for_err = app_handle.clone();
    let spawn_res = std::thread::Builder::new()
        .name("inkstudio-engine-init".to_string())
        .stack_size(8 * 1024 * 1024)
        .spawn(move || {
            let HostSetup { layer_ptr, largest_display_pixels } = setup;
            let pending_vram = PENDING_VRAM_BUDGET_BYTES.load(Ordering::Acquire);
            let effective_vram = if pending_vram != 0 { pending_vram } else { initial_vram_budget_bytes }
                .clamp(64 * 1024 * 1024, 8192 * 1024 * 1024);
            let mut memory_budget = ink_engine::memory::MemoryBudgetConfig::default();
            memory_budget.vram_budget_bytes = effective_vram;
            let engine_cfg = EngineConfig {
                memory_budget,
                scratch_backend: Some(Arc::new(crate::native_docs::TauriScratchDiskBackend)),
                gpu_preferences,
                largest_display_pixels,
                ..EngineConfig::default()
            };
            let target = SurfaceTarget::CoreAnimationLayer { layer_ptr };
            let (engine, producers) = match EngineHandle::spawn(target, engine_cfg) {
                Ok(pair) => pair,
                Err(err) => {
                    hide_canvas_on_main();
                    fail_init(&app_handle, &err);
                    on_complete(false);
                    return;
                }
            };

            if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
                engine.shutdown();
                mark_init_finished();
                on_complete(false);
                return;
            }

            let init_diag = engine.diagnostics();
            log_engine_line(&format!(
                "Engine ready in {:.1} ms (adapter='{}', backend='{}', present='{}', composition='{}', vram_budget={} MB)",
                init_started.elapsed().as_secs_f64() * 1000.0,
                init_diag.adapter_name,
                init_diag.backend,
                init_diag.present_mode,
                init_diag.composition_mode,
                init_diag.gpu_vram_budget_bytes / (1024 * 1024),
            ));

            *STROKE_ACTIVE_FLAG.write() = Some(engine.stroke_active_flag());
            crate::native_docs::attach_engine_documents(engine.documents());
            attach_input(&app_handle, &engine, producers);

            let event_thread = spawn_event_bridge(app_handle.clone(), engine.events().clone());
            let engine_arc = Arc::new(engine);
            let composition_mode = init_diag.composition_mode.clone();
            let pending_startup = if let Ok(mut guard) = RUNTIME.lock() {
                *guard = Some(NativeEngineRuntime {
                    engine: Arc::clone(&engine_arc),
                    composition_mode,
                    event_thread,
                    last_viewport: ViewportRect::default(),
                    ui_visible: false,
                    last_effective_viewport: ViewportRect::default(),
                    last_effective_visible: false,
                });
                let latest_pending_vram = PENDING_VRAM_BUDGET_BYTES.load(Ordering::Acquire);
                if latest_pending_vram != 0 && latest_pending_vram != effective_vram {
                    engine_arc.send_command(EngineCommand::SetVramBudget(latest_pending_vram));
                }
                // Replay everything queued before the engine existed WHILE STILL HOLDING
                // `RUNTIME` (lock order RUNTIME -> PENDING_STARTUP), as on Windows.
                let pending = PENDING_STARTUP.lock().ok().map(|mut p| std::mem::take(&mut *p));
                let pending_viewport = pending.as_ref().and_then(|p| p.viewport);
                if let Some(pending) = pending {
                    replay_pending(&engine_arc, pending);
                }
                pending_viewport.map(|vp| (vp, VIEWPORT_APPLY_SEQ.load(Ordering::Acquire)))
            } else {
                None
            };
            if let Some(((vp, vis), seq_at_install)) = pending_startup {
                let _apply = VIEWPORT_APPLY_LOCK.lock();
                if VIEWPORT_APPLY_SEQ.load(Ordering::Acquire) == seq_at_install {
                    let _ = set_viewport_serialized(vp, vis);
                }
            }
            ENGINE_ACTIVE.store(true, Ordering::SeqCst);
            log_engine_line("Native engine active — signaling splash ready");
            mark_init_finished();
            let _ = app_handle.emit(EVENT_READY, get_status());
            on_complete(true);
        });
    if let Err(e) = spawn_res {
        let err = format!("Failed to spawn native engine init thread: {e}");
        fail_init(&app_for_err, &err);
    }
}

/// Bumped by every shutdown, so an input attach queued for an engine that is already gone
/// never runs.
static INPUT_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Hands the stylus and DOM rings to `tablet_input` now and the nav ring to [`input`] on the
/// main thread, where its event monitor lives.
fn attach_input(app_handle: &tauri::AppHandle, engine: &EngineHandle, producers: InputProducers) {
    let InputProducers { wintab, winink, nav } = producers;
    let hit_test = engine.hit_test();
    crate::tablet_input::attach_engine_rings(wintab, winink, hit_test.clone());
    let generation = INPUT_GENERATION.load(Ordering::Acquire);
    let app = app_handle.clone();
    on_main_thread(move || {
        if SHUTDOWN_REQUESTED.load(Ordering::Acquire) || INPUT_GENERATION.load(Ordering::Acquire) != generation {
            return;
        }
        let Some((webview, window)) = with_host(|h| (h.webview.clone(), h.window.clone())) else {
            return;
        };
        input::attach(app, webview, window, nav, hit_test);
        log_engine_line("macOS input attached (tablet / mouse / trackpad)");
    });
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

/// Forwards engine events to the web UI (same events and payloads as on Windows).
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
                    EngineEvent::AutoCreatedCel { doc_id, frame_index, layer, folder } => {
                        let _ = app_handle.emit(
                            EVENT_AUTO_CREATED_CEL,
                            NativeAutoCreatedCelPayload { doc_id, frame_index, layer, folder },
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

// ---------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------

pub fn shutdown() {
    SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
    ENGINE_ACTIVE.store(false, Ordering::SeqCst);
    PENDING_VRAM_BUDGET_BYTES.store(0, Ordering::Release);
    if let Ok(mut pending) = PENDING_STARTUP.lock() {
        *pending = PendingStartupCommands::default();
    }
    mark_init_finished();
    *STROKE_ACTIVE_FLAG.write() = None;
    crate::native_docs::detach_engine_documents();

    // 1. Detach input first: no event may reach a ring once the engine starts stopping.
    INPUT_GENERATION.fetch_add(1, Ordering::AcqRel);
    on_main_thread(input::detach);
    crate::tablet_input::detach_engine_rings();

    // 2. Stop and join the render thread (drops the Metal surface).
    let runtime = RUNTIME.lock().ok().and_then(|mut g| g.take());
    if let Some(mut rt) = runtime {
        rt.engine.shutdown();
        if let Some(ev_thread) = rt.event_thread.take() {
            let _ = ev_thread.join();
        }
    }

    // 3. Only now remove the view and layer the surface lived on (Exit runs on the main thread).
    on_main_thread(|| {
        if let Some(host) = HOST.with(|h| h.try_borrow_mut().ok().and_then(|mut g| g.take())) {
            host.canvas.removeFromSuperview();
        }
    });
}

pub fn is_active() -> bool {
    ENGINE_ACTIVE.load(Ordering::Acquire)
}

/// The render thread died: stop treating the engine as live, hide the frozen canvas, log
/// the cause and tell the UI once.
fn mark_engine_crashed(app_handle: &tauri::AppHandle, message: &str) {
    if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
        return;
    }
    if !ENGINE_ACTIVE.swap(false, Ordering::SeqCst) {
        return;
    }
    *STROKE_ACTIVE_FLAG.write() = None;
    log_engine_line(&format!("FATAL: native render thread stopped: {message}"));
    hide_canvas_on_main();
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

pub fn set_viewport(viewport: ViewportRect, visible: bool) -> Result<(), String> {
    let _apply = VIEWPORT_APPLY_LOCK.lock();
    set_viewport_serialized(viewport, visible)
}

/// `set_viewport` body; callers must hold `VIEWPORT_APPLY_LOCK`.
fn set_viewport_serialized(viewport: ViewportRect, visible: bool) -> Result<(), String> {
    let (engine, prev_vp, prev_visible) = {
        let mut guard = RUNTIME.lock().map_err(|_| "Native engine runtime lock poisoned".to_string())?;
        let Some(rt) = guard.as_mut() else {
            if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.viewport = Some((viewport, visible));
            }
            return Ok(());
        };
        rt.last_viewport = viewport;
        rt.ui_visible = visible;
        VIEWPORT_APPLY_SEQ.fetch_add(1, Ordering::AcqRel);
        (Arc::clone(&rt.engine), rt.last_effective_viewport, rt.last_effective_visible)
    };
    let (vp, vis) = (viewport, visible && !vp_is_empty(&viewport));
    if vp == prev_vp && vis == prev_visible {
        return Ok(());
    }
    if let Ok(mut guard) = RUNTIME.lock() {
        if let Some(rt) = guard.as_mut() {
            rt.last_effective_viewport = vp;
            rt.last_effective_visible = vis;
        }
    }
    // Hiding: stop rendering first, then hide the view. Showing: place the view first, then
    // render into it.
    if !vis {
        engine.send_command(EngineCommand::SetVisible(false));
    }
    if vp != prev_vp {
        engine.send_command(EngineCommand::SetViewport(vp));
    }
    on_main_thread(move || apply_view_on_main(vp, vis));
    if vis && vis != prev_visible {
        engine.send_command(EngineCommand::SetVisible(true));
    }
    Ok(())
}

fn last_effective_view() -> Option<(ViewportRect, bool)> {
    RUNTIME
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|rt| (rt.last_effective_viewport, rt.last_effective_visible)))
}

/// The window was resized or moved to a display with another scale: the canvas view's frame
/// depends on both even when the frontend's physical viewport did not change.
pub fn notify_window_resized() {
    on_main_thread(|| {
        if let Some((vp, vis)) = last_effective_view() {
            apply_view_on_main(vp, vis);
        }
    });
}

/// The window lost focus: key and button releases may never arrive.
pub fn notify_window_deactivated() {
    on_main_thread(input::reset);
}

pub fn notify_window_shown() {
    notify_window_resized();
    if let Some(engine) = engine() {
        engine.send_command(EngineCommand::NotifySurfaceInvalidated);
    }
}

pub fn notify_window_activated() {
    notify_window_resized();
    if let Some(engine) = engine() {
        engine.send_command(EngineCommand::RequestRepaint);
    }
}

// ---------------------------------------------------------------------------------------
// Forwarders (same behaviour as the Windows host)
// ---------------------------------------------------------------------------------------

fn engine() -> Option<Arc<EngineHandle>> {
    RUNTIME.lock().ok().and_then(|g| g.as_ref().map(|rt| Arc::clone(&rt.engine)))
}

fn send(cmd: EngineCommand) {
    if let Ok(guard) = RUNTIME.lock() {
        if let Some(rt) = guard.as_ref() {
            rt.engine.send_command(cmd);
        }
    }
}

/// Sends now, or (before the engine exists) records the value for the start-up replay.
/// Lock order RUNTIME -> PENDING_STARTUP, as in the replay.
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

/// Sends a request and waits for its reply without holding `RUNTIME`.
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
    let rgb = (
        f64::from(matte_rgba[0].clamp(0.0, 1.0)),
        f64::from(matte_rgba[1].clamp(0.0, 1.0)),
        f64::from(matte_rgba[2].clamp(0.0, 1.0)),
    );
    on_main_thread(move || {
        with_host(|h| set_window_matte(&h.window, rgb));
    });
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

/// Flattens a document that is not open in the document manager.
pub fn render_snapshot_flattened(doc: Arc<ink_engine::Document>, options: FlattenOptions) -> Result<(u32, u32, Vec<u8>), String> {
    request(120, "GPU page flatten", |reply| EngineCommand::RenderSnapshotFlattened { doc, options, reply })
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
    send_or_queue(policy, EngineCommand::SetInteractionPolicy, |p, v| p.policy = Some(v));
}

pub fn set_collab_points_enabled(enabled: bool) {
    send_or_queue(enabled, EngineCommand::SetCollabPointsEnabled, |p, v| p.collab_points_enabled = Some(v));
}

pub fn clear_canvas() {
    send(EngineCommand::ClearCanvas);
}

pub fn sync_active_document() {
    // Every native document mutation path funnels through here: journal its pixels.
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
            // The engine knows the live label (GPU vs CPU fallback); keep the start-up one only
            // if it has none.
            if diag.composition_mode.is_empty() {
                diag.composition_mode = rt.composition_mode.clone();
            }
            return diag;
        }
    }
    EngineDiagnostics::default()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_before_the_engine_exists_are_queued_for_replay() {
        // No engine in unit tests: values land in PENDING_STARTUP.
        set_document(640, 480, true);
        set_mask_mode(true);
        let pending = PENDING_STARTUP.lock().unwrap();
        assert_eq!(pending.document, Some((640, 480, true)));
        assert_eq!(pending.mask_mode, Some(true));
        drop(pending);
        assert!(!is_active());
        assert!(liquify_commit().is_err());
    }
}
