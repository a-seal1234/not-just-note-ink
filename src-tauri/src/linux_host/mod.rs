//! Linux desktop host for `ink-engine` (GTK3 + WebKitGTK), with the same public API as the
//! Windows host.
//!
//! Compositing tiers (see [`geometry::choose_tier`]):
//! - **Wayland**: the canvas is its own `wl_surface`, a desync subsurface below the transparent
//!   toplevel ([`wayland`]). The engine renders into it with Vulkan (`SurfaceTarget::RawWindow`)
//!   or, on the CPU renderer, `wl_shm` buffers.
//! - **X11 / fallback**: the web view sits in a `GtkOverlay` above a `GtkDrawingArea`; the
//!   engine hands finished frames to a sink that repaints only the changed area ([`overlay`]).
//!
//! GTK objects live on the GTK main thread only (`HOST`, `overlay::OVERLAY`). IPC threads
//! talk to it through `glib::MainContext::invoke`. Input goes straight from GTK into the
//! engine's rings: `crate::linux_input` (GDK events, nav ring) and `crate::tablet_input`
//! (stylus and DOM fallback rings).
//!
//! Shutdown order: detach the input handlers and rings -> detach the other GTK handlers ->
//! stop and join the render thread -> destroy the
//! `wp_viewport`, `wl_subsurface` and canvas `wl_surface` -> detach the frame sink.

use super::*;
use gtk::glib;
use gtk::prelude::*;
use ink_engine::{
    EngineConfig, EngineEvent, EngineHandle, InputProducers, LinuxRawSurfaceHandles, SurfaceTarget,
};
use std::cell::RefCell;
use std::sync::atomic::{AtomicI32, AtomicU32, AtomicU64};
use std::thread::JoinHandle;
use tauri::Emitter;

pub mod capture;
pub mod geometry;
pub mod overlay;
pub mod wayland;
pub mod webkit;

use geometry::{CompositionTier, LogicalRect};

struct NativeEngineRuntime {
    engine: Arc<EngineHandle>,
    composition_mode: String,
    event_thread: Option<JoinHandle<()>>,
    sink: Option<Arc<overlay::OverlaySink>>,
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
/// Web view size in physical pixels (main thread writes on size-allocate).
static VIEW_W_PX: AtomicU32 = AtomicU32::new(0);
static VIEW_H_PX: AtomicU32 = AtomicU32::new(0);
static WINDOW_MAPPED: AtomicBool = AtomicBool::new(false);
static WINDOW_ICONIFIED: AtomicBool = AtomicBool::new(false);
/// Coalesces `window.queue_draw()` notifications triggered when the render thread updates
/// the Wayland subsurface's `wp_viewport` destination size.
static TOPLEVEL_DRAW_QUEUED: AtomicBool = AtomicBool::new(false);
/// GDK scale of `main`, shared with the Wayland canvas's `set_destination` callback. Written
/// on the GTK main thread as soon as GTK reports a new scale, which is before WebKit (and so
/// the frontend) sees it: a `SetViewport` measured at the new scale never meets a stale one.
static WINDOW_SCALE: LazyLock<Arc<AtomicI32>> = LazyLock::new(|| Arc::new(AtomicI32::new(1)));

const NOT_ACTIVE: &str = "Native engine is not active";

/// GTK-side state of the host. Main thread only.
struct GtkHost {
    tier: CompositionTier,
    window: gtk::Window,
    webview: gtk::Widget,
    canvas: Option<wayland::WaylandCanvas>,
    handlers: Vec<(glib::Object, glib::SignalHandlerId)>,
    dispatch_timer: Option<glib::SourceId>,
    /// Whether `paint_toplevel` has been connected (deferred past tao's `WireUpEvents`).
    draw_handler_connected: bool,
    /// Canvas cutout in toplevel coordinates (Wayland tier); `None` = canvas hidden.
    cutout: Option<LogicalRect>,
    /// Active theme matte RGB used to paint the toplevel outside the canvas cutout.
    matte_rgb: (f64, f64, f64),
}

thread_local! {
    static HOST: RefCell<Option<GtkHost>> = const { RefCell::new(None) };
}

/// Runs `f` on the GTK main thread: now if this is it, otherwise queued.
fn on_main_thread(f: impl FnOnce() + Send + 'static) {
    glib::MainContext::default().invoke(f);
}

// ---------------------------------------------------------------------------------------
// Main-thread setup
// ---------------------------------------------------------------------------------------

struct HostSetup {
    target: SurfaceTarget,
    sink: Option<Arc<overlay::OverlaySink>>,
    largest_display_pixels: u64,
    tier_label: &'static str,
}

fn wayland_display_ptr(display: &gtk::gdk::Display) -> usize {
    use gtk::glib::translate::ToGlibPtr;
    if display.type_().name() != "GdkWaylandDisplay" {
        return 0;
    }
    let raw: *mut gtk::gdk::ffi::GdkDisplay = display.to_glib_none().0;
    // SAFETY: `display` is a GdkWaylandDisplay (checked above).
    unsafe { gdk_wayland_sys::gdk_wayland_display_get_wl_display(raw as *mut _) as usize }
}

fn toplevel_wl_surface(window: &gtk::Window) -> usize {
    use gtk::glib::translate::ToGlibPtr;
    let Some(gdk_window) = window.window() else {
        return 0;
    };
    if gdk_window.type_().name() != "GdkWaylandWindow" {
        return 0;
    }
    let raw: *mut gtk::gdk::ffi::GdkWindow = gdk_window.to_glib_none().0;
    // SAFETY: a realized GdkWaylandWindow; NULL before map and after hide.
    unsafe { gdk_wayland_sys::gdk_wayland_window_get_wl_surface(raw as *mut _) as usize }
}

fn monitor_pixels(display: &gtk::gdk::Display) -> u64 {
    let monitors: Vec<(i32, i32, i32)> = (0..display.n_monitors())
        .filter_map(|i| display.monitor(i))
        .map(|m| {
            let g = m.geometry();
            (g.width(), g.height(), m.scale_factor())
        })
        .collect();
    geometry::largest_monitor_pixels(&monitors)
}

fn setup_gtk_host(webview: &webkit2gtk::WebView, app_handle: tauri::AppHandle) -> Result<HostSetup, String> {
    webkit::configure_webview(webview);
    let widget: gtk::Widget = webview.clone().upcast();
    let window = widget
        .toplevel()
        .and_then(|t| t.downcast::<gtk::Window>().ok())
        .ok_or_else(|| "web view has no toplevel GtkWindow".to_string())?;
    let container = widget
        .parent()
        .and_then(|p| p.downcast::<gtk::Box>().ok())
        .ok_or_else(|| "web view is not packed in a GtkBox".to_string())?;
    let display = WidgetExt::display(&window);
    let largest_display_pixels = monitor_pixels(&display);
    let wl_display = wayland_display_ptr(&display);
    let caps = wayland::probe_caps(wl_display);
    let env_override = std::env::var("INK_LINUX_COMPOSITION").ok();
    let mut tier = geometry::choose_tier(wl_display != 0, caps.subcompositor, caps.viewporter, env_override.as_deref());
    log_engine_line(&format!(
        "Linux host: display={} wl_subcompositor={} wp_viewporter={} override={:?} -> {:?}",
        if wl_display != 0 { "Wayland" } else { "X11" },
        caps.subcompositor,
        caps.viewporter,
        env_override,
        tier
    ));

    let mut canvas = None;
    if tier == CompositionTier::WaylandSubsurface {
        WINDOW_SCALE.store(geometry::sanitize_scale(window.scale_factor()), Ordering::Release);
        match wayland::WaylandCanvas::new(wl_display, Arc::clone(&WINDOW_SCALE)) {
            Ok(c) => canvas = Some(c),
            Err(e) => {
                log_engine_line(&format!("Wayland canvas surface failed ({e}); using the GTK overlay"));
                tier = CompositionTier::GtkOverlay;
            }
        }
    }

    let (target, sink, tier_label) = match (tier, canvas.as_ref()) {
        (CompositionTier::WaylandSubsurface, Some(c)) => {
            let on_dest_changed: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {
                if !TOPLEVEL_DRAW_QUEUED.swap(true, Ordering::AcqRel) {
                    on_main_thread(|| {
                        TOPLEVEL_DRAW_QUEUED.store(false, Ordering::Release);
                        with_host(|h| {
                            h.window.queue_draw();
                        });
                    });
                }
            });
            (
                SurfaceTarget::RawWindow {
                    handles: LinuxRawSurfaceHandles { wl_display, wl_surface: c.surface_ptr() },
                    on_resize: c.resize_callback(on_dest_changed),
                },
                None,
                "Wayland subsurface",
            )
        }
        _ => {
            let (store, queued) = overlay::OverlayUi::install(&container, &widget)?;
            let sink = Arc::new(overlay::OverlaySink::new(store, queued));
            (
                SurfaceTarget::ExternalFrame { sink: sink.clone(), width: 1, height: 1 },
                Some(sink),
                "GTK overlay",
            )
        }
    };

    let mut handlers = Vec::new();
    let win_obj: glib::Object = window.clone().upcast();
    let view_obj: glib::Object = widget.clone().upcast();

    handlers.push((
        view_obj.clone(),
        widget.connect_size_allocate(|w, alloc| {
            let s = geometry::sanitize_scale(w.scale_factor()) as u32;
            let nw = alloc.width().max(0) as u32 * s;
            let nh = alloc.height().max(0) as u32 * s;
            let w_changed = VIEW_W_PX.swap(nw, Ordering::AcqRel) != nw;
            let h_changed = VIEW_H_PX.swap(nh, Ordering::AcqRel) != nh;
            let changed = w_changed || h_changed;
            if changed {
                reapply_last_viewport();
            }
        }),
    ));
    handlers.push((
        win_obj.clone(),
        // `map` after GtkWindow's own handler, not `map-event`: GDK_MAP is an X11 notion
        // that GTK3 on Wayland does not deliver reliably, while after GtkWindow::map the
        // GdkWindow is shown and its wl_surface exists.
        window.connect_local("map", true, |_| {
            WINDOW_MAPPED.store(true, Ordering::Release);
            WINDOW_ICONIFIED.store(false, Ordering::Release);
            ensure_toplevel_draw_handler();
            rebind_canvas_parent();
            reapply_last_viewport();
            None
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_scale_factor_notify(move |w| {
            let scale = geometry::sanitize_scale(w.scale_factor());
            on_scale_factor_changed(scale);
            // The web view converts CSS to physical pixels with this scale; without the
            // event it keeps sending viewports sized for the scale the window started with.
            let _ = app_handle.emit(EVENT_WINDOW_SCALE_CHANGED, scale);
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_unmap(|_| {
            WINDOW_MAPPED.store(false, Ordering::Release);
            // GTK destroys the toplevel wl_surface right after this: drop only the role.
            with_host(|h| {
                if let Some(c) = h.canvas.as_mut() {
                    c.unbind_parent();
                }
            });
            reapply_last_viewport();
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_window_state_event(|_, ev| {
            let iconified = ev.new_window_state().contains(gtk::gdk::WindowState::ICONIFIED);
            if WINDOW_ICONIFIED.swap(iconified, Ordering::AcqRel) != iconified {
                reapply_last_viewport();
            }
            glib::Propagation::Proceed
        }),
    ));
    handlers.push((
        win_obj.clone(),
        window.connect_focus_in_event(|w, _| {
            if w.is_mapped() {
                WINDOW_MAPPED.store(true, Ordering::Release);
                let was_iconified = WINDOW_ICONIFIED.swap(false, Ordering::AcqRel);
                rebind_canvas_parent();
                if was_iconified {
                    reapply_last_viewport();
                }
            }
            glib::Propagation::Proceed
        }),
    ));
    let mut dispatch_timer = None;
    if tier == CompositionTier::WaylandSubsurface {
        // Defer connecting `paint_toplevel` until idle so it registers strictly AFTER
        // tao's `WindowRequest::WireUpEvents` `connect_draw` handler (which runs on the
        // GLib main loop at `Priority::DEFAULT` and clears the toplevel to transparent)
        // while still running BEFORE `GtkWindow::draw` paints child widgets.
        glib::idle_add_local_once(ensure_toplevel_draw_handler);
        dispatch_timer = Some(glib::timeout_add_local(std::time::Duration::from_millis(500), || {
            with_host(|h| {
                if let Some(c) = h.canvas.as_mut() {
                    c.dispatch_pending();
                }
            });
            glib::ControlFlow::Continue
        }));
    }

    WINDOW_MAPPED.store(window.is_mapped(), Ordering::Release);
    HOST.with(|h| {
        *h.borrow_mut() = Some(GtkHost {
            tier,
            window: window.clone(),
            webview: widget.clone(),
            canvas,
            handlers,
            dispatch_timer,
            draw_handler_connected: false,
            cutout: None,
            matte_rgb: overlay::MATTE_RGB,
        });
    });
    if window.is_mapped() {
        rebind_canvas_parent();
    }
    Ok(HostSetup { target, sink, largest_display_pixels, tier_label })
}

/// Connects `paint_toplevel` once on the Wayland subsurface tier, strictly after tao's
/// `WireUpEvents` transparent clear handler. Main thread only.
fn ensure_toplevel_draw_handler() {
    with_host(|h| {
        if h.tier != CompositionTier::WaylandSubsurface || h.draw_handler_connected {
            return;
        }
        let id = h.window.connect_draw(|w, cr| {
            paint_toplevel(w, cr);
            glib::Propagation::Proceed
        });
        h.handlers.push((h.window.clone().upcast(), id));
        h.draw_handler_connected = true;
        h.window.queue_draw();
    });
}

fn with_host<R>(f: impl FnOnce(&mut GtkHost) -> R) -> Option<R> {
    HOST.with(|h| h.try_borrow_mut().ok().and_then(|mut g| g.as_mut().map(f)))
}

/// Gives the canvas its subsurface role on the current toplevel `wl_surface` (new after
/// every hide/show) and repaints the toplevel so the role state is committed.
fn rebind_canvas_parent() {
    let rebound = with_host(|h| {
        let parent = toplevel_wl_surface(&h.window);
        let scale = h.window.scale_factor();
        if let Some(c) = h.canvas.as_mut() {
            c.set_scale(scale);
            if parent == 0 {
                return false;
            }
            match c.bind_parent(parent) {
                Ok(true) => {
                    c.invalidate_destination();
                    log_engine_line("Wayland canvas subsurface bound to the toplevel surface");
                    h.window.queue_draw();
                    h.webview.queue_draw();
                    return true;
                }
                Ok(false) => {}
                Err(e) => log_engine_line(&format!("Wayland subsurface bind failed: {e}")),
            }
        }
        false
    })
    .unwrap_or(false);
    if rebound {
        if let Some(engine) = engine() {
            engine.send_command(EngineCommand::NotifySurfaceInvalidated);
        }
    }
}

fn paint_toplevel(window: &gtk::Window, cr: &gtk::cairo::Context) {
    use gtk::cairo;
    let win_alloc = window.allocation();
    let child_alloc = window.child().map(|c| c.allocation()).unwrap_or(win_alloc);
    let fill_w = win_alloc.width().max(child_alloc.x() + child_alloc.width()).max(0);
    let fill_h = win_alloc.height().max(child_alloc.y() + child_alloc.height()).max(0);
    let (cutout, matte) = with_host(|h| {
        let presented = h.canvas.as_ref().and_then(|c| c.last_destination_size());
        let effective = h.cutout.and_then(|c| geometry::clamp_cutout_to_presented(c, presented));
        (effective, h.matte_rgb)
    })
    .unwrap_or((None, overlay::MATTE_RGB));
    let _ = cr.save();
    cr.set_operator(cairo::Operator::Source);
    cr.set_source_rgb(matte.0, matte.1, matte.2);
    cr.rectangle(0.0, 0.0, f64::from(fill_w), f64::from(fill_h));
    let _ = cr.fill();
    if let Some(c) = cutout {
        cr.set_operator(cairo::Operator::Clear);
        cr.rectangle(f64::from(c.x), f64::from(c.y), f64::from(c.width), f64::from(c.height));
        let _ = cr.fill();
    }
    let _ = cr.restore();
    // Opaque everywhere but the effective cutout, so the compositor never blends desktop
    // wallpaper through window seams, margins, or unpresented canvas strips. GTK resets
    // the opaque region on size-allocate, so every paint sets it again.
    if let Some(gdk_window) = window.window() {
        let region = cairo::Region::create();
        for band in geometry::opaque_bands(fill_w, fill_h, cutout) {
            let _ = region.union_rectangle(&cairo::RectangleInt::new(band.x, band.y, band.width, band.height));
        }
        gdk_window.set_opaque_region(Some(&region));
    }
}

/// The window moved to a monitor with another scale (or the scale setting changed). Main
/// thread only. The buffer may keep its size, so the canvas's logical destination, the
/// cutout and the web view's physical size are all redone, and the engine re-presents.
fn on_scale_factor_changed(scale: i32) {
    let scale = geometry::sanitize_scale(scale);
    WINDOW_SCALE.store(scale, Ordering::Release);
    with_host(|h| {
        if let Some(c) = h.canvas.as_ref() {
            c.set_scale(scale);
        }
        let a = h.webview.allocation();
        VIEW_W_PX.store(a.width().max(0) as u32 * scale as u32, Ordering::Release);
        VIEW_H_PX.store(a.height().max(0) as u32 * scale as u32, Ordering::Release);
    });
    log_engine_line(&format!("Window scale changed to {scale}"));
    reapply_last_viewport();
    // The logical cutout / frame position changed even if the physical viewport did not.
    let last = RUNTIME
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|rt| (rt.last_effective_viewport, rt.last_effective_visible)));
    if let Some((vp, vis)) = last {
        apply_view_on_main(vp, vis);
    }
    if let Some(engine) = engine() {
        // Re-render and re-present: the next commit carries the new `set_destination`.
        engine.send_command(EngineCommand::NotifySurfaceInvalidated);
    }
}

/// Applies an effective viewport on the GTK side. Main thread only.
fn apply_view_on_main(vp: ViewportRect, visible: bool) {
    ensure_toplevel_draw_handler();
    let mut needs_surface_invalidate = false;
    let tier = with_host(|h| {
        if h.tier == CompositionTier::WaylandSubsurface {
            let scale = h.window.scale_factor();
            let offset = h.webview.translate_coordinates(&h.window, 0, 0).unwrap_or((0, 0));
            let r = geometry::viewport_in_window(&vp, scale, offset);
            let mut changed = false;
            let parent = toplevel_wl_surface(&h.window);
            if let Some(c) = h.canvas.as_mut() {
                c.set_scale(scale);
                if visible && !c.has_role() && parent != 0 {
                    if let Ok(true) = c.bind_parent(parent) {
                        c.invalidate_destination();
                        changed = true;
                        needs_surface_invalidate = true;
                    }
                }
                changed |= c.set_position(r.x, r.y);
            }
            let cutout = if visible && !r.is_empty() { Some(r) } else { None };
            let visibility_toggled = cutout.is_some() != h.cutout.is_some();
            changed |= cutout != h.cutout;
            h.cutout = cutout;
            if changed {
                h.window.queue_draw();
            }
            if visibility_toggled {
                // Force WebKitGTK to repaint/clear the entire cutout when transitioning
                // between Home (opaque) and Workspace (transparent cutout).
                h.webview.queue_draw();
            }
        }
        h.tier
    });
    if needs_surface_invalidate {
        if let Some(engine) = engine() {
            engine.send_command(EngineCommand::NotifySurfaceInvalidated);
        }
    }
    if tier == Some(CompositionTier::GtkOverlay) {
        overlay::OVERLAY.with(|o| {
            if let Ok(o) = o.try_borrow() {
                if let Some(ui) = o.as_ref() {
                    ui.set_view(vp, visible);
                }
            }
        });
    }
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
    gpu_preferences: GpuInitPreferences,
    initial_vram_budget_bytes: u64,
    on_complete: F,
) -> Result<(), String>
where
    F: FnOnce(bool) + Send + 'static,
{
    SHUTDOWN_REQUESTED.store(false, Ordering::SeqCst);
    clear_init_error();
    let init_started = std::time::Instant::now();
    reset_engine_log(&format!("=== InkStudio v{} Native Engine Log (Linux) ===", env!("CARGO_PKG_VERSION")));
    log_engine_line(&format!(
        "Starting native engine initialization (power_preference={:?}, force_software_adapter={}, force_cpu_renderer={})",
        gpu_preferences.power_preference, gpu_preferences.force_software_adapter, gpu_preferences.force_cpu_renderer
    ));
    if crate::gpu_guard::crash_fallback_active() {
        log_engine_line(&format!(
            "The previous launch closed while the GPU was starting (guard file {}); using the CPU compatibility renderer. That launch's log: {}",
            crate::gpu_guard::guard_path().display(),
            previous_engine_log_path().display()
        ));
    }

    let app_for_setup = app_handle.clone();
    let setup_res = main_window.with_webview(move |platform_webview| {
        let webview = platform_webview.inner();
        match setup_gtk_host(&webview, app_for_setup.clone()) {
            Ok(setup) => {
                log_engine_line(&format!(
                    "Linux host ready ({}, largest display {} px)",
                    setup.tier_label, setup.largest_display_pixels
                ));
                spawn_engine_init(app_for_setup, setup, gpu_preferences, initial_vram_budget_bytes, init_started, on_complete);
            }
            Err(e) => {
                let err = format!("Linux compositing host setup failed: {e}");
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
            let HostSetup { target, sink, largest_display_pixels, tier_label } = setup;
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
            // A driver fault from here to the first frame kills the process outright: the guard
            // file then tells the next launch to start on the CPU renderer.
            if !gpu_preferences.force_cpu_renderer {
                crate::gpu_guard::arm();
            }
            let (engine, producers) = match EngineHandle::spawn(target, engine_cfg) {
                Ok(pair) => pair,
                Err(err) => {
                    crate::gpu_guard::disarm();
                    if let Some(s) = &sink {
                        s.detach();
                    }
                    hide_canvas_on_main();
                    fail_init(&app_handle, &err);
                    on_complete(false);
                    return;
                }
            };

            if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
                crate::gpu_guard::disarm();
                engine.shutdown();
                mark_init_finished();
                on_complete(false);
                return;
            }

            let init_diag = engine.diagnostics();
            log_engine_line(&format!(
                "Engine ready in {:.1} ms (adapter='{}', backend='{}', present='{}', composition='{}', host='{}', vram_budget={} MB)",
                init_started.elapsed().as_secs_f64() * 1000.0,
                init_diag.adapter_name,
                init_diag.backend,
                init_diag.present_mode,
                init_diag.composition_mode,
                tier_label,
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
                    sink,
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

/// Hands the stylus and DOM rings to `tablet_input` now and the nav ring to `linux_input` on
/// the GTK main thread, where its handlers live.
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
        crate::linux_input::attach(app, webview, window, nav, hit_test);
        log_engine_line("Linux input attached (GDK stylus / mouse / touchpad)");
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
    crate::gpu_guard::disarm();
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
    if glib::MainContext::default().is_owner() {
        crate::linux_input::detach();
    } else {
        on_main_thread(crate::linux_input::detach);
    }
    crate::tablet_input::detach_engine_rings();

    // 2. Detach the other GTK handlers (Exit runs on the GTK main thread).
    let host = if glib::MainContext::default().is_owner() {
        HOST.with(|h| h.try_borrow_mut().ok().and_then(|mut g| g.take()))
    } else {
        None
    };
    let mut canvas = None;
    if let Some(mut host) = host {
        for (obj, id) in host.handlers.drain(..) {
            obj.disconnect(id);
        }
        if let Some(timer) = host.dispatch_timer.take() {
            timer.remove();
        }
        canvas = host.canvas.take();
    }

    // 3. Stop and join the render thread (drops the swapchain / shm buffers).
    let runtime = RUNTIME.lock().ok().and_then(|mut g| g.take());
    let mut sink = None;
    if let Some(mut rt) = runtime {
        rt.engine.shutdown();
        if let Some(ev_thread) = rt.event_thread.take() {
            let _ = ev_thread.join();
        }
        sink = rt.sink.take();
    }

    // 4. Only now destroy the Wayland objects the swapchain lived on.
    if let Some(canvas) = canvas {
        canvas.destroy();
    }
    // 5. Detach the frame sink.
    if let Some(sink) = sink {
        sink.detach();
    }
    overlay::OVERLAY.with(|o| {
        if let Ok(mut o) = o.try_borrow_mut() {
            o.take();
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

fn effective_view(viewport: ViewportRect, visible: bool) -> (ViewportRect, bool) {
    let (clamped, has_area) = geometry::clamp_viewport_to_view(
        viewport,
        VIEW_W_PX.load(Ordering::Acquire),
        VIEW_H_PX.load(Ordering::Acquire),
    );
    let shown = WINDOW_MAPPED.load(Ordering::Acquire) && !WINDOW_ICONIFIED.load(Ordering::Acquire);
    (clamped, visible && shown && has_area)
}

/// `set_viewport` body; callers must hold `VIEWPORT_APPLY_LOCK`. On Wayland the canvas's
/// scale is not set here: it is the shared [`WINDOW_SCALE`], already current when a viewport
/// measured at a new scale arrives, so the render thread's `set_destination` for the
/// resized buffer (and every later present) uses the right scale.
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
    let (vp, vis) = effective_view(viewport, visible);
    if vp == prev_vp && vis == prev_visible {
        return Ok(());
    }
    if let Ok(mut guard) = RUNTIME.lock() {
        if let Some(rt) = guard.as_mut() {
            rt.last_effective_viewport = vp;
            rt.last_effective_visible = vis;
        }
    }
    // Hiding: stop rendering first, then let the toplevel cover the canvas. Showing: move
    // the cutout first, then render into it.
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

/// Re-runs the last frontend viewport through the window state (size, map, iconify).
fn reapply_last_viewport() {
    let last = RUNTIME.lock().ok().and_then(|g| g.as_ref().map(|rt| (rt.last_viewport, rt.ui_visible)));
    if let Some((vp, vis)) = last {
        // Never block the GTK main thread on an IPC thread holding the apply lock.
        if let Some(_apply) = VIEWPORT_APPLY_LOCK.try_lock() {
            let _ = set_viewport_serialized(vp, vis);
        } else {
            std::thread::spawn(move || {
                let _apply = VIEWPORT_APPLY_LOCK.lock();
                let _ = set_viewport_serialized(vp, vis);
            });
        }
    }
}

/// `main` was shown (or re-shown): bind the canvas to the new toplevel surface, re-sync the
/// viewport and have the engine re-configure its surface and repaint.
pub fn notify_window_shown() {
    on_main_thread(|| {
        WINDOW_MAPPED.store(with_host(|h| h.window.is_mapped()).unwrap_or(false), Ordering::Release);
        rebind_canvas_parent();
        let snapshot = RUNTIME.lock().ok().and_then(|g| g.as_ref().map(|rt| (Arc::clone(&rt.engine), rt.last_viewport, rt.ui_visible)));
        let Some((engine, vp, vis)) = snapshot else {
            return;
        };
        let (cvp, cvis) = effective_view(vp, vis);
        if let Ok(mut guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_mut() {
                rt.last_effective_viewport = cvp;
                rt.last_effective_visible = cvis;
            }
        }
        apply_view_on_main(cvp, cvis);
        engine.send_command(EngineCommand::SetViewport(cvp));
        engine.send_command(EngineCommand::SetVisible(cvis));
        engine.send_command(EngineCommand::NotifySurfaceInvalidated);
    });
}

pub fn notify_window_activated() {
    on_main_thread(|| {
        let mapped = with_host(|h| h.window.is_mapped()).unwrap_or(false);
        if mapped {
            WINDOW_MAPPED.store(true, Ordering::Release);
            // Wayland compositors (notably KWin) do not always clear GDK's ICONIFIED
            // bit promptly when restoring a window; clear it on activation so the canvas
            // never stays stuck hidden.
            WINDOW_ICONIFIED.store(false, Ordering::Release);
            ensure_toplevel_draw_handler();
            rebind_canvas_parent();
            reapply_last_viewport();
        }
    });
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
        with_host(|h| {
            if h.matte_rgb != rgb {
                h.matte_rgb = rgb;
                h.window.queue_draw();
            }
        });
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_before_the_engine_exists_are_queued_for_replay() {
        // No engine in unit tests: values land in PENDING_STARTUP.
        set_document(640, 480, true);
        set_mask_mode(true);
        set_camera(CameraState { zoom: 2.0, ..Default::default() });
        for i in 0..70 {
            upload_brush_texture(format!("h{i}"), BrushTextureKind::Tip, false, 1, 1, vec![0; 4]);
        }
        let pending = PENDING_STARTUP.lock().unwrap();
        assert_eq!(pending.document, Some((640, 480, true)));
        assert_eq!(pending.mask_mode, Some(true));
        assert_eq!(pending.camera.map(|c| c.zoom), Some(2.0));
        assert_eq!(pending.brush_textures.len(), 64, "texture queue is bounded");
        drop(pending);
        assert!(!is_active());
        assert!(liquify_commit().is_err());
    }

    #[test]
    fn hidden_or_unmapped_windows_never_show_the_canvas() {
        VIEW_W_PX.store(800, Ordering::Release);
        VIEW_H_PX.store(600, Ordering::Release);
        let vp = ViewportRect { x_px: 100, y_px: 50, width_px: 900, height_px: 400, dpr: 1.0 };
        WINDOW_MAPPED.store(false, Ordering::Release);
        assert!(!effective_view(vp, true).1, "unmapped");
        WINDOW_MAPPED.store(true, Ordering::Release);
        WINDOW_ICONIFIED.store(true, Ordering::Release);
        assert!(!effective_view(vp, true).1, "iconified");
        WINDOW_ICONIFIED.store(false, Ordering::Release);
        let (c, vis) = effective_view(vp, true);
        assert!(vis);
        assert_eq!((c.width_px, c.height_px), (700, 400), "clipped to the web view");
        assert!(!effective_view(vp, false).1, "UI asked to hide (Welcome screen)");
    }
}
