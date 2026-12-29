//! Tauri desktop host integration for `ink-engine` on Windows 10/11.
//!
//! Responsibilities:
//! - Initializes [`DCompHost`] on the top-level `main` HWND (`topmost = false`) and configures
//!   WebView2's transparent background (`COREWEBVIEW2_COLOR { A: 0, R: 0, G: 0, B: 0 }`).
//! - Spawns `ink-engine`'s dedicated DX12 render thread targeting `canvas_visual`.
//! - Attaches the lock-free `rtrb` SPSC tablet rings directly to `tablet_input.rs`.
//! - Installs a `main_hwnd` Win32 lifecycle subclass (`WM_SIZE`, `WM_DPICHANGED`,
//!   `WM_DISPLAYCHANGE`, `WM_DESTROY`) for minimize/restore and DPI invalidation.
//! - Runs a lightweight, high-priority `WH_MOUSE_LL` hook thread (`inkstudio-native-mouse`)
//!   that pushes mouse hover, wheel zoom/scroll, middle-click pan, Space+drag pan/rotate/zoom,
//!   and mouse PoC draw events directly into `ink-engine`'s lock-free `nav` SPSC ring
//!   (zero JS/IPC round-trips during camera navigation and hover cursor tracking).
//! - Bridges throttled `EngineEvent`s (`CameraChanged`, `Diagnostics`, `PointerStat`) back
//!   to React via Tauri app events.
//! - Guarantees strict ordered shutdown: detach input hooks -> join `ink-engine` (drops
//!   `wgpu::Surface` & DXGI swapchain) -> clear & drop `DCompHost`.

use ink_engine::collab::{RemoteStrokePoint, RemoteStrokeStartParams};
use ink_engine::tools::{
    LiquifyStepParams, RetouchSession, TransformCommitResult, TransformMode,
    TransformSessionSnapshot, TransformUpdatePayload,
};
use ink_engine::{
    BrushParams, BrushTextureKind, CameraState, CommittedStrokePoint, CompositorDisplayConfig,
    CursorConfig, CursorProConfig, EngineCommand, EngineDiagnostics, FlattenOptions,
    GlobalPressureCurve, GpuInitPreferences, GpuPoolStats, GpuPowerPreference,
    HistoryStateSnapshot, InteractionPolicy, ModifierAction, NativeBrushConfig, NjnCommand,
    PerspectiveRulerConfig, RectI32, ScratchpadStrokeInput, SelectionMetaSnapshot, StabilizerMode,
    StraightRulerConfig, SymmetryRulerConfig, ThumbnailUpdate, UiRect, ViewportRect,
};
use serde::Serialize;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCameraEventPayload {
    pub pan_x: f32,
    pub pan_y: f32,
    pub zoom: f32,
    pub rotation: f32,
    pub flip_x: bool,
    pub flip_y: bool,
    pub commit: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePointerStatPayload {
    pub doc_x: Option<i32>,
    pub doc_y: Option<i32>,
    pub pressure: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeHistoryEventPayload {
    pub doc_id: String,
    pub history: HistoryStateSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeThumbnailsEventPayload {
    pub doc_id: String,
    pub updates: Vec<ThumbnailUpdate>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStrokeCommittedEventPayload {
    pub doc_id: String,
    pub layer_id: String,
    pub entry_id: String,
    pub dirty_rect: RectI32,
    pub history: HistoryStateSnapshot,
    pub points: Vec<CommittedStrokePoint>,
    /// Real history stroke id (`stroke-<seed>`), same as the Rust history entry's.
    pub stroke_id: String,
    pub is_mask: bool,
    /// Exact raster tile coords changed by the stroke (incl. tiles that became empty).
    pub touched_coords: Vec<ink_engine::tiles::TileCoord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collab_capture_id: Option<u64>,
}

/// Collaboration live stroke (author side) — start / chunk / cancel share one payload shape.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCollabLiveStrokePayload {
    pub doc_id: String,
    pub layer_id: String,
    pub stroke_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_point: Option<CommittedStrokePoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symmetry_ruler: Option<ink_engine::stroke::SymmetryRulerConfig>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub points: Vec<CommittedStrokePoint>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSelectionChangedPayload {
    pub doc_id: String,
    pub selection: SelectionMetaSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAutoCreatedCelPayload {
    pub doc_id: String,
    pub frame_index: u32,
    pub layer: ink_engine::LayerNodeMeta,
    pub folder: Option<ink_engine::CelFolder>,
}

pub const EVENT_CAMERA: &str = "native-engine://camera";
pub const EVENT_DIAGNOSTICS: &str = "native-engine://diagnostics";
pub const EVENT_POINTER_STAT: &str = "native-engine://pointer-stat";
pub const EVENT_HISTORY: &str = "native-engine://history";
pub const EVENT_THUMBNAILS: &str = "native-engine://thumbnails";
pub const EVENT_STROKE_COMMITTED: &str = "native-engine://stroke-committed";
pub const EVENT_SELECTION_CHANGED: &str = "native-engine://selection-changed";
pub const EVENT_COLLAB_LIVE_STROKE_START: &str = "native-engine://collab-live-stroke-start";
pub const EVENT_COLLAB_LIVE_STROKE_CHUNK: &str = "native-engine://collab-live-stroke-chunk";
pub const EVENT_COLLAB_LIVE_STROKE_CANCEL: &str = "native-engine://collab-live-stroke-cancel";
pub const EVENT_AUTO_CREATED_CEL: &str = "native-engine://auto-created-cel";
pub const EVENT_VIEWPORT_INVALIDATED: &str = "native-engine://viewport-invalidated";
pub const EVENT_DEVICE_RECOVERED: &str = "native-engine://device-recovered";
pub const EVENT_READY: &str = "native-engine://ready";
pub const EVENT_ENGINE_CRASHED: &str = "native-engine://engine-crashed";
pub const EVENT_BRUSH_TEXTURES_EVICTED: &str = "native-engine://brush-textures-evicted";
/// Linux only: the toplevel's GTK scale factor changed (the window entered a monitor with
/// another scale). tao never emits `ScaleFactorChanged` on GTK, so the web view would keep
/// converting CSS to physical pixels with the startup scale. Payload: the new integer scale.
pub const EVENT_WINDOW_SCALE_CHANGED: &str = "native-engine://window-scale-changed";
/// Document pixels changed outside local strokes / history (e.g. collaborators' tile deltas),
/// so previews such as the Navigator must refresh. Payload: [`DocPixelsChangedPayload`].
pub const EVENT_DOC_PIXELS_CHANGED: &str = "native-engine://doc-pixels-changed";
/// A LOCAL non-brush tool (fill, shape, gradient, filter, liquify, transform, selection pixel
/// op, merge, background colour, local dirty-rect ingest) changed pixels while a collaboration
/// session is connected. Payload: `native_tools::CollabLocalPixelsPayload` (exact tile coords
/// incl. emptied tiles, changed masks, CoW capture id). Never emitted for remote edits, brush
/// strokes (`EVENT_STROKE_COMMITTED`) or history steps (synced from their command results).
pub const EVENT_COLLAB_LOCAL_PIXELS: &str = "native-engine://collab-local-pixels";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocPixelsChangedPayload {
    pub doc_id: String,
    pub layer_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEngineStatusPayload {
    pub active: bool,
    pub initializing: bool,
    pub init_error: Option<String>,
    pub adapter_name: String,
    pub backend: String,
    pub composition_mode: String,
    pub log_path: String,
    /// Log of the launch before this one, kept so a crash's last lines survive the restart.
    pub previous_log_path: String,
    /// The canvas runs on the CPU renderer because an earlier launch died while DX12 started.
    pub gpu_crash_fallback: bool,
}

static FALLBACK_RETOUCH_SESSION: LazyLock<Arc<Mutex<RetouchSession>>> =
    LazyLock::new(|| Arc::new(Mutex::new(RetouchSession::default())));

static ENGINE_INIT_DONE: LazyLock<tokio::sync::watch::Sender<bool>> =
    LazyLock::new(|| tokio::sync::watch::channel(false).0);
static INIT_COMPLETED_FLAG: AtomicBool = AtomicBool::new(false);
static LAST_INIT_ERROR: LazyLock<parking_lot::RwLock<Option<String>>> =
    LazyLock::new(|| parking_lot::RwLock::new(None));
static ENGINE_LOG_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

pub fn engine_log_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local_app_data)
                .join("com.inkstudio.app")
                .join("engine.log");
        }
    }
    // Linux: next to `performance.json` in the XDG data folder, so the log and the GPU crash
    // guard (`gpu_guard::guard_dir`) survive reboots and are never shared through `/tmp`.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        crate::system_perf::get_startup_config_path().with_file_name("engine.log")
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        std::env::temp_dir()
            .join("inkstudio_config")
            .join("engine.log")
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod unix_log_path_tests {
    #[test]
    fn engine_log_and_gpu_guard_live_next_to_performance_json() {
        let config_dir = crate::system_perf::get_startup_config_path()
            .parent()
            .unwrap()
            .to_path_buf();
        let log = super::engine_log_path();
        assert_eq!(log.parent().unwrap(), config_dir);
        assert_eq!(log.file_name().unwrap(), "engine.log");
        assert_eq!(crate::gpu_guard::guard_path().parent().unwrap(), config_dir);
        if std::env::var_os("HOME").is_some() {
            let tmp = std::env::temp_dir();
            assert!(!log.starts_with(&tmp), "engine.log {log:?} is under {tmp:?}");
            assert!(!crate::gpu_guard::guard_path().starts_with(&tmp));
        }
    }
}

/// The previous launch's `engine.log`, moved aside by [`reset_engine_log`].
pub fn previous_engine_log_path() -> PathBuf {
    engine_log_path().with_file_name("engine.prev.log")
}

pub fn reset_engine_log(header: &str) {
    ink_engine::gpu_log::set_sink(log_engine_line);
    let path = engine_log_path();
    let _guard = ENGINE_LOG_LOCK.lock();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // Keep the last launch's log: after a hard crash it holds the only trace of what happened.
    if path.exists() {
        let _ = std::fs::rename(&path, previous_engine_log_path());
    }
    if let Ok(mut f) = std::fs::File::create(&path) {
        let _ = writeln!(f, "{header}");
    }
}

static LAUNCHED_AT: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// Starts the clock for the times in `engine.log`. Called first thing in `run`.
pub fn mark_launch() {
    let _ = LAUNCHED_AT.set(std::time::Instant::now());
}

/// Appends one line to `engine.log`, with the milliseconds since launch in front.
pub fn log_engine_line(message: &str) {
    let ms = LAUNCHED_AT.get_or_init(std::time::Instant::now).elapsed().as_millis();
    let message = format!("[{ms:>6} ms] {message}");
    eprintln!("[native_engine] {message}");
    let path = engine_log_path();
    let _guard = ENGINE_LOG_LOCK.lock();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{message}");
    }
}

pub fn record_init_error(err: &str) {
    *LAST_INIT_ERROR.write() = Some(err.to_string());
    log_engine_line(&format!("INIT ERROR: {err}"));
}

pub fn clear_init_error() {
    *LAST_INIT_ERROR.write() = None;
}

/// Maps `StartupPerformanceConfig` into native `ink-engine` DX12 adapter preferences.
/// `crash_fallback` forces the CPU renderer after a launch that died while DX12 was starting
/// (see [`crate::gpu_guard`]); `INK_ENGINE_BACKEND` still overrides it for diagnostics.
pub fn gpu_prefs_from_startup_config(
    cfg: &crate::system_perf::StartupPerformanceConfig,
    crash_fallback: bool,
) -> GpuInitPreferences {
    let power_preference = match cfg.gpu_power_preference.as_str() {
        "low-power" => GpuPowerPreference::LowPower,
        "default" => GpuPowerPreference::Default,
        _ => GpuPowerPreference::HighPerformance,
    };
    // `engine_software_adapter` is the software-mode switch (Preferences → Performance →
    // "CPU (compatibility)"); a "warp" interface API (older builds wrote it for software mode)
    // means the same. Both run the CPU compatibility renderer instead of the slow WARP adapter;
    // WARP itself is only reachable for debugging via `INK_ENGINE_BACKEND=warp`.
    let force_cpu_renderer =
        cfg.engine_software_adapter || cfg.desktop_graphics_api == "warp" || crash_fallback;
    GpuInitPreferences {
        power_preference,
        force_software_adapter: false,
        force_cpu_renderer,
    }
    .with_env_backend_override()
}

/// Returns a non-blocking snapshot of native DX12 engine initialization & adapter status.
pub fn get_status() -> NativeEngineStatusPayload {
    let active = is_active();
    let init_done = INIT_COMPLETED_FLAG.load(Ordering::Acquire);
    // Keep reading the last known diagnostics even after a mid-session crash (when `active`
    // flips false) so the recovery banner and copied diagnostics still report the real adapter
    // and backend (and know when the engine was already in CPU compatibility mode).
    let diag = get_diagnostics();
    let init_error = LAST_INIT_ERROR.read().clone();
    NativeEngineStatusPayload {
        active,
        initializing: !init_done,
        init_error,
        adapter_name: diag.adapter_name,
        backend: diag.backend,
        composition_mode: diag.composition_mode,
        log_path: engine_log_path().to_string_lossy().into_owned(),
        previous_log_path: previous_engine_log_path().to_string_lossy().into_owned(),
        gpu_crash_fallback: crate::gpu_guard::crash_fallback_active(),
    }
}

/// Signals that background DX12 / DirectComposition initialization has completed
/// (successfully or via fallback) so awaiting startup IPC commands can proceed.
pub fn mark_init_finished() {
    INIT_COMPLETED_FLAG.store(true, Ordering::Release);
    // `send_replace`, NOT `send`: `watch::Sender::send` fails *without storing the value* when no
    // receiver currently exists (the initial receiver is dropped in `ENGINE_INIT_DONE`'s init).
    // If no IPC command happened to be awaiting `wait_for_init()` at this exact moment (common
    // under `tauri dev`, where the Vite-served frontend loads after DX12 init finishes), the flag
    // would stay `false` forever and every later `wait_for_init()` — `native_engine_is_active`,
    // `native_engine_create_document`, … — would hang, leaving new canvases with no native
    // document (transparent checkerboard instead of the white Background layer).
    ENGINE_INIT_DONE.send_replace(true);
}

/// Asynchronously waits until `init_for_main_window` finishes background DX12 startup.
/// Returns immediately once initialization is complete.
pub async fn wait_for_init() {
    if INIT_COMPLETED_FLAG.load(Ordering::Acquire) {
        return;
    }
    let mut rx = ENGINE_INIT_DONE.subscribe();
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

#[cfg(target_os = "windows")]
mod win_host {
    use super::*;
    use crate::dcomp_host::DCompHost;
    use crate::tablet_input;
    use ink_engine::{
        EngineConfig, EngineEvent, EngineHandle, NativeNavEvent, NativeNavGesture, NavRingProducer,
        SharedHitTest, SurfaceTarget, WheelNavMode,
    };
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicBool, AtomicI32, AtomicIsize, AtomicU32, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, LazyLock, Mutex};
    use std::thread::JoinHandle;
    use tauri::Emitter;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, ScreenToClient};
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_LBUTTON, VK_MBUTTON, VK_MENU, VK_RBUTTON, VK_SHIFT,
        VK_SPACE,
    };
    use windows_sys::Win32::UI::Shell::{
        DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetAncestor, GetClientRect, GetForegroundWindow,
        GetMessageW, GetSystemMetrics, GetWindow, GetWindowLongW, GetWindowRect, IsIconic,
        IsWindow, IsWindowVisible, PostThreadMessageW, SetWindowsHookExW, TranslateMessage,
        UnhookWindowsHookEx, GA_ROOT, GA_ROOTOWNER, GWL_EXSTYLE, GW_HWNDPREV, HHOOK, MSG,
        MSLLHOOKSTRUCT, SC_KEYMENU, SIZE_MINIMIZED, SM_SWAPBUTTON, WA_INACTIVE, WH_MOUSE_LL,
        WM_ACTIVATE, WM_ACTIVATEAPP, WM_APP, WM_CANCELMODE, WM_CAPTURECHANGED, WM_DISPLAYCHANGE,
        WM_DPICHANGED, WM_ENDSESSION, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP,
        WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_MOVE, WM_NCDESTROY, WM_QUIT, WM_SIZE,
        WM_SYSCOMMAND, WM_WINDOWPOSCHANGED, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOPMOST,
        WS_EX_TRANSPARENT,
    };

    const LIFECYCLE_SUBCLASS_ID: usize = 0x494E_4B45; // "INKE"
    const WM_APP_RESET_MOUSE_STATE: u32 = WM_APP + 1;
    const WM_DWMCOMPOSITIONCHANGED_MSG: u32 = 0x031E;
    const WM_POWERBROADCAST_MSG: u32 = 0x0218;
    const WM_DEVICECHANGE_MSG: u32 = 0x0219;
    const DBT_DEVNODES_CHANGED_PARAM: usize = 0x0007;
    const PBT_APMRESUMESUSPEND_PARAM: usize = 0x0007;
    const PBT_APMRESUMEAUTOMATIC_PARAM: usize = 0x0012;
    const MI_WP_SIGNATURE: usize = 0xFF51_5700;
    const MI_WP_MASK: usize = 0xFFFF_FF00;
    const MI_WP_TOUCH_BIT: usize = 0x0000_0080;
    const LLMHF_INJECTED: u32 = 0x0000_0001;
    const WHEEL_DELTA_NORM: f32 = 100.0 / 120.0;

    struct NativeEngineRuntime {
        dcomp: Arc<DCompHost>,
        engine: Arc<EngineHandle>,
        main_window: tauri::WebviewWindow,
        main_hwnd: isize,
        composition_mode: String,
        event_thread: Option<JoinHandle<()>>,
        mouse_hook_thread: Option<JoinHandle<()>>,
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

    static RUNTIME: LazyLock<Mutex<Option<NativeEngineRuntime>>> =
        LazyLock::new(|| Mutex::new(None));
    static PENDING_STARTUP: LazyLock<Mutex<PendingStartupCommands>> =
        LazyLock::new(|| Mutex::new(PendingStartupCommands::default()));
    /// Serializes every viewport application (IPC + startup replay) and counts IPC-driven ones,
    /// so the replay of a viewport queued before init never overwrites a fresher IPC viewport.
    static VIEWPORT_APPLY_LOCK: parking_lot::Mutex<()> = parking_lot::const_mutex(());
    static VIEWPORT_APPLY_SEQ: AtomicU64 = AtomicU64::new(0);
    static ENGINE_ACTIVE: AtomicBool = AtomicBool::new(false);
    static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);
    static PENDING_VRAM_BUDGET_BYTES: AtomicU64 = AtomicU64::new(0);
    static MAIN_HWND_RAW: AtomicIsize = AtomicIsize::new(0);
    static WINDOW_MINIMIZED: AtomicBool = AtomicBool::new(false);
    static WINDOW_INACTIVE: AtomicBool = AtomicBool::new(false);
    static MOUSE_HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static MOUSE_HOOK_RUNNING: AtomicBool = AtomicBool::new(false);
    static MOUSE_STATE_RESET_REQUESTED: AtomicBool = AtomicBool::new(false);

    // Lock-free cached client area in physical screen coordinates + foreign always-on-top occluders
    // refreshed off the WH_MOUSE_LL thread so `ll_mouse_proc` NEVER invokes synchronous
    // cross-process `WindowFromPoint` (`WM_NCHITTEST`) on 1000–8000 Hz gaming mice.
    static CLIENT_RECT_LEFT: AtomicI32 = AtomicI32::new(0);
    static CLIENT_RECT_TOP: AtomicI32 = AtomicI32::new(0);
    static CLIENT_RECT_RIGHT: AtomicI32 = AtomicI32::new(0);
    static CLIENT_RECT_BOTTOM: AtomicI32 = AtomicI32::new(0);
    static CLIENT_RECT_VALID: AtomicBool = AtomicBool::new(false);
    /// Seqlock over the 4 `CLIENT_RECT_*` coordinates + `CLIENT_RECT_VALID` (odd = write in
    /// progress) so the mouse hook never observes a torn rect mixing two window positions.
    static CLIENT_RECT_SEQ: AtomicU32 = AtomicU32::new(0);
    /// Serializes the (rare, off-hook) seqlock writers.
    static CLIENT_RECT_WRITE_LOCK: parking_lot::Mutex<()> = parking_lot::const_mutex(());
    static FOREIGN_OCCLUDERS: LazyLock<parking_lot::RwLock<Vec<(i32, i32, i32, i32)>>> =
        LazyLock::new(|| parking_lot::RwLock::new(Vec::new()));

    const LIFECYCLE_BIT_MINIMIZED: u32 = 1 << 0;
    const LIFECYCLE_BIT_RESTORED: u32 = 1 << 1;
    const LIFECYCLE_BIT_SURFACE_INVALIDATED: u32 = 1 << 2;
    const LIFECYCLE_BIT_REPAINT: u32 = 1 << 3;
    const LIFECYCLE_BIT_DEACTIVATED: u32 = 1 << 4;
    const LIFECYCLE_BIT_ACTIVATED: u32 = 1 << 5;

    static LIFECYCLE_PENDING_BITS: AtomicU32 = AtomicU32::new(0);
    static LIFECYCLE_RESTORE_HWND: AtomicIsize = AtomicIsize::new(0);
    static LIFECYCLE_NOTIFY_TX: LazyLock<
        parking_lot::RwLock<Option<crossbeam_channel::Sender<()>>>,
    > = LazyLock::new(|| parking_lot::RwLock::new(None));

    // Non-blocking handles mirrored for the dedicated WH_MOUSE_LL hook thread & background tasks
    static HOOK_HIT_TEST: LazyLock<Mutex<Option<SharedHitTest>>> =
        LazyLock::new(|| Mutex::new(None));
    static STROKE_ACTIVE_FLAG: LazyLock<parking_lot::RwLock<Option<Arc<AtomicBool>>>> =
        LazyLock::new(|| parking_lot::RwLock::new(None));

    /// Restores WebView2 keyboard/pointer focus (`MoveFocus(PROGRAMMATIC)`) on the UI thread
    /// whenever the main window returns to the foreground (taskbar restore, Alt+Tab, app switch,
    /// splash reveal, or single-instance reopen). Without this, `wry`'s `WM_SETFOCUS` handler can
    /// miss taskbar/restore transitions and leave cross-process `Chrome_RenderWidgetHostHWND`
    /// unfocused until the user clicks the canvas with a mouse.
    fn focus_webview2_if_foreground(main_window: &tauri::WebviewWindow, main_hwnd: isize) {
        if main_hwnd == 0 {
            return;
        }
        let win = main_window.clone();
        let _ = main_window.run_on_main_thread(move || {
            let hwnd = main_hwnd as HWND;
            let should_focus = unsafe {
                IsWindow(hwnd) != 0 && IsIconic(hwnd) == 0 && is_main_window_foreground(hwnd)
            };
            if !should_focus {
                return;
            }
            let _ = win.with_webview(|webview| {
                use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC;
                unsafe {
                    let _ = webview
                        .controller()
                        .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                }
            });
        });
    }

    #[inline]
    fn enqueue_lifecycle_signal(bit: u32, restore_hwnd: Option<isize>) {
        if let Some(h) = restore_hwnd {
            LIFECYCLE_RESTORE_HWND.store(h, Ordering::Release);
        }
        // Clear mutually-exclusive minimize/restore and deactivate/activate bits so rapid
        // transitions always retain the latest state.
        let mut clear_mask = 0u32;
        if (bit & LIFECYCLE_BIT_MINIMIZED) != 0 {
            clear_mask |= LIFECYCLE_BIT_RESTORED | LIFECYCLE_BIT_ACTIVATED;
        } else if (bit & LIFECYCLE_BIT_RESTORED) != 0 {
            clear_mask |= LIFECYCLE_BIT_MINIMIZED | LIFECYCLE_BIT_DEACTIVATED;
        }
        if (bit & LIFECYCLE_BIT_DEACTIVATED) != 0 {
            clear_mask |= LIFECYCLE_BIT_ACTIVATED;
        } else if (bit & LIFECYCLE_BIT_ACTIVATED) != 0 {
            clear_mask |= LIFECYCLE_BIT_DEACTIVATED;
        }
        if clear_mask != 0 {
            LIFECYCLE_PENDING_BITS.fetch_and(!clear_mask, Ordering::AcqRel);
        }
        LIFECYCLE_PENDING_BITS.fetch_or(bit, Ordering::Release);
        if let Some(guard) = LIFECYCLE_NOTIFY_TX.try_read() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.try_send(());
            }
        }
    }

    fn drain_pending_lifecycle_signals() {
        let bits = LIFECYCLE_PENDING_BITS.swap(0, Ordering::AcqRel);
        if bits == 0 {
            return;
        }
        let runtime_snapshot = RUNTIME.lock().ok().and_then(|guard| {
            guard.as_ref().map(|rt| {
                (
                    Arc::clone(&rt.dcomp),
                    Arc::clone(&rt.engine),
                    rt.main_window.clone(),
                    rt.last_viewport,
                    rt.ui_visible,
                    rt.main_hwnd,
                )
            })
        });
        let Some((dcomp, engine, main_window, last_viewport, ui_visible, main_hwnd)) =
            runtime_snapshot
        else {
            return;
        };

        let mut did_activate = false;
        let mut did_surface_refresh = false;

        if (bits & LIFECYCLE_BIT_MINIMIZED) != 0 {
            if let Ok(mut guard) = RUNTIME.lock() {
                if let Some(rt) = guard.as_mut() {
                    rt.last_effective_visible = false;
                }
            }
            let _ = dcomp.stage_canvas_viewport(0, 0, 0, 0, false);
            engine.send_command(EngineCommand::ResetActiveInteractions);
            engine.send_command(EngineCommand::SetVisible(false));
            tablet_input::notify_window_deactivated();
        } else if (bits & LIFECYCLE_BIT_RESTORED) != 0 {
            let hwnd_raw = LIFECYCLE_RESTORE_HWND.load(Ordering::Acquire);
            let hwnd = if hwnd_raw != 0 { hwnd_raw } else { main_hwnd } as HWND;
            let (clamped_vp, non_empty) = clamp_viewport_to_client_rect(hwnd, last_viewport);
            let vis = ui_visible && non_empty;
            if let Ok(mut guard) = RUNTIME.lock() {
                if let Some(rt) = guard.as_mut() {
                    rt.last_effective_viewport = clamped_vp;
                    rt.last_effective_visible = vis;
                }
            }
            dcomp.reassert_viewport();
            let _ = dcomp.stage_canvas_viewport(
                clamped_vp.x_px,
                clamped_vp.y_px,
                clamped_vp.width_px,
                clamped_vp.height_px,
                vis,
            );
            engine.send_command(EngineCommand::SetViewport(clamped_vp));
            engine.send_command(EngineCommand::SetVisible(vis));
            engine.send_command(EngineCommand::NotifySurfaceInvalidated);
            refresh_foreign_occluders(main_hwnd as HWND);
            tablet_input::notify_window_activated();
            focus_webview2_if_foreground(&main_window, main_hwnd);
            did_activate = true;
            did_surface_refresh = true;
        } else if (bits & LIFECYCLE_BIT_SURFACE_INVALIDATED) != 0 {
            dcomp.reassert_viewport();
            refresh_foreign_occluders(main_hwnd as HWND);
            engine.send_command(EngineCommand::NotifySurfaceInvalidated);
            did_surface_refresh = true;
        }

        if (bits & LIFECYCLE_BIT_MINIMIZED) == 0 {
            if (bits & LIFECYCLE_BIT_DEACTIVATED) != 0 && !did_activate {
                engine.send_command(EngineCommand::ResetActiveInteractions);
                tablet_input::notify_window_deactivated();
            } else if (bits & LIFECYCLE_BIT_ACTIVATED) != 0 && !did_activate {
                refresh_foreign_occluders(main_hwnd as HWND);
                tablet_input::notify_window_activated();
                focus_webview2_if_foreground(&main_window, main_hwnd);
            }
            if (bits & LIFECYCLE_BIT_REPAINT) != 0 && !did_surface_refresh {
                engine.send_command(EngineCommand::RequestRepaint);
            }
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum ActiveNavButton {
        None,
        Middle,
        LeftSpaceNav,
    }

    struct MouseHookLocal {
        nav_tx: Option<NavRingProducer>,
        hit_test: Option<SharedHitTest>,
        nav_button: ActiveNavButton,
        nav_down_ms: f64,
        nav_saw_vk_down: bool,
        mouse_drawing: bool,
        mouse_down_ms: f64,
        last_mouse_phys: (f32, f32),
        was_hovering_canvas: bool,
    }

    thread_local! {
        static MOUSE_HOOK_LOCAL: RefCell<MouseHookLocal> = const {
            RefCell::new(MouseHookLocal {
                nav_tx: None,
                hit_test: None,
                nav_button: ActiveNavButton::None,
                nav_down_ms: 0.0,
                nav_saw_vk_down: false,
                mouse_drawing: false,
                mouse_down_ms: 0.0,
                last_mouse_phys: (0.0, 0.0),
                was_hovering_canvas: false,
            })
        };
    }

    /// Evaluates whether an active swallowed `WH_MOUSE_LL` navigation button (`Middle` or
    /// `LeftSpaceNav`) missed its release event.
    ///
    /// Because `ll_mouse_proc` consumes `WM_LBUTTONDOWN` / `WM_MBUTTONDOWN` by returning `1`,
    /// Windows drops the event BEFORE updating `GetAsyncKeyState`, so `vk_down` stays `false`
    /// throughout the entire drag! Only treat `!vk_down` as a missed release if `vk_down` was
    /// previously observed `true` during this gesture; otherwise rely on global `WM_LBUTTONUP` /
    /// `WM_MBUTTONUP`, focus loss, and cancel/capture hooks.
    #[inline]
    pub(super) fn should_trigger_nav_missed_release(
        elapsed_ms: f64,
        vk_down: bool,
        saw_vk_down: &mut bool,
    ) -> bool {
        if vk_down {
            *saw_vk_down = true;
            return false;
        }
        *saw_vk_down && elapsed_ms > 50.0
    }

    #[inline]
    fn is_vk_pressed(vk: u16) -> bool {
        unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
    }

    #[inline]
    fn is_primary_mouse_button_down() -> bool {
        unsafe {
            let vk = if GetSystemMetrics(SM_SWAPBUTTON) != 0 {
                VK_RBUTTON
            } else {
                VK_LBUTTON
            };
            (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0
        }
    }

    fn request_mouse_hook_state_reset() {
        MOUSE_STATE_RESET_REQUESTED.store(true, Ordering::Release);
        let tid = MOUSE_HOOK_THREAD_ID.load(Ordering::Acquire);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_APP_RESET_MOUSE_STATE, 0, 0);
            }
        }
    }

    fn flush_reset_mouse_hook_local() {
        MOUSE_HOOK_LOCAL.with(|cell| {
            let mut st = cell.borrow_mut();
            let now_ms = ink_engine::clock::now_ms();
            let (px, py) = st.last_mouse_phys;
            if st.mouse_drawing {
                st.mouse_drawing = false;
                if let Some(nav_tx) = st.nav_tx.as_mut() {
                    nav_tx.push(NativeNavEvent::MouseDraw {
                        phys_x: px,
                        phys_y: py,
                        phase: 3,
                        shift_held: false,
                        alt_held: false,
                        timestamp_ms: now_ms,
                    });
                }
            }
            if st.nav_button != ActiveNavButton::None {
                st.nav_button = ActiveNavButton::None;
                st.nav_saw_vk_down = false;
                if let Some(nav_tx) = st.nav_tx.as_mut() {
                    nav_tx.push(NativeNavEvent::GestureEnd {
                        timestamp_ms: now_ms,
                    });
                }
            }
            if st.was_hovering_canvas {
                st.was_hovering_canvas = false;
                if let Some(nav_tx) = st.nav_tx.as_mut() {
                    nav_tx.push(NativeNavEvent::HoverLeave);
                }
            }
        });
    }

    #[inline]
    fn is_main_window_foreground(main_hwnd: HWND) -> bool {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.is_null() {
                return false;
            }
            fg == main_hwnd || GetAncestor(fg, GA_ROOT) == main_hwnd
        }
    }

    /// Refreshes the cached physical screen-space client rect of `main_hwnd` using fast
    /// non-messaging `GetClientRect` + `ClientToScreen`. Called on window move/size/DPI/viewport
    /// updates — never inside `WH_MOUSE_LL`.
    fn invalidate_cached_client_rect() {
        let _w = CLIENT_RECT_WRITE_LOCK.lock();
        CLIENT_RECT_SEQ.fetch_add(1, Ordering::AcqRel);
        CLIENT_RECT_VALID.store(false, Ordering::Relaxed);
        CLIENT_RECT_SEQ.fetch_add(1, Ordering::Release);
    }

    fn store_cached_client_rect(l: i32, t: i32, r: i32, b: i32) {
        let _w = CLIENT_RECT_WRITE_LOCK.lock();
        CLIENT_RECT_SEQ.fetch_add(1, Ordering::AcqRel);
        CLIENT_RECT_LEFT.store(l, Ordering::Relaxed);
        CLIENT_RECT_TOP.store(t, Ordering::Relaxed);
        CLIENT_RECT_RIGHT.store(r, Ordering::Relaxed);
        CLIENT_RECT_BOTTOM.store(b, Ordering::Relaxed);
        CLIENT_RECT_VALID.store(r > l && b > t, Ordering::Relaxed);
        CLIENT_RECT_SEQ.fetch_add(1, Ordering::Release);
    }

    /// Consistent snapshot of the cached client rect: `Some(Some(rect))` when valid,
    /// `Some(None)` when known invalid, `None` when a writer kept it busy (caller fails closed).
    #[inline]
    fn load_cached_client_rect() -> Option<Option<(i32, i32, i32, i32)>> {
        for _ in 0..8 {
            let s1 = CLIENT_RECT_SEQ.load(Ordering::Acquire);
            if s1 & 1 != 0 {
                std::hint::spin_loop();
                continue;
            }
            let valid = CLIENT_RECT_VALID.load(Ordering::Relaxed);
            let rect = (
                CLIENT_RECT_LEFT.load(Ordering::Relaxed),
                CLIENT_RECT_TOP.load(Ordering::Relaxed),
                CLIENT_RECT_RIGHT.load(Ordering::Relaxed),
                CLIENT_RECT_BOTTOM.load(Ordering::Relaxed),
            );
            std::sync::atomic::fence(Ordering::Acquire);
            if CLIENT_RECT_SEQ.load(Ordering::Relaxed) == s1 {
                return Some(valid.then_some(rect));
            }
        }
        None
    }

    fn refresh_cached_client_screen_rect(main_hwnd: HWND) {
        if main_hwnd.is_null() {
            invalidate_cached_client_rect();
            return;
        }
        unsafe {
            if IsWindow(main_hwnd) == 0 || IsIconic(main_hwnd) != 0 {
                invalidate_cached_client_rect();
                return;
            }
            let mut rc: RECT = std::mem::zeroed();
            if GetClientRect(main_hwnd, &mut rc) == 0 {
                return;
            }
            let mut tl = POINT {
                x: rc.left,
                y: rc.top,
            };
            let mut br = POINT {
                x: rc.right,
                y: rc.bottom,
            };
            if ClientToScreen(main_hwnd, &mut tl) == 0 || ClientToScreen(main_hwnd, &mut br) == 0 {
                return;
            }
            store_cached_client_rect(tl.x, tl.y, br.x, br.y);
        }
    }

    /// True for windows DWM keeps "cloaked" (UWP apps on other virtual desktops, suspended
    /// Store apps, shell placeholders): visible to `IsWindowVisible` yet never on screen.
    fn is_window_cloaked(hwnd: HWND) -> bool {
        use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
        let mut cloaked: u32 = 0;
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED as u32,
                (&mut cloaked as *mut u32).cast(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        hr >= 0 && cloaked != 0
    }

    /// Scans visible foreign `WS_EX_TOPMOST` windows strictly above `main_hwnd` in Z-order
    /// off the mouse-hook thread (`event_thread` on activation/restore and periodic low-rate tick).
    /// Uses pure kernel USER queries (`GetWindow` / `GetWindowRect` / `GetWindowLongW`) with
    /// ZERO `WM_NCHITTEST` message sends.
    fn refresh_foreign_occluders(main_hwnd: HWND) {
        if main_hwnd.is_null() {
            return;
        }
        refresh_cached_client_screen_rect(main_hwnd);
        let Some(Some((cl, ct, cr, cb))) = load_cached_client_rect() else {
            FOREIGN_OCCLUDERS.write().clear();
            return;
        };

        // Win11 keeps hundreds of hidden / cloaked UWP & shell windows in the Z-order above an
        // app, so a small step cap never reached the real topmost occluders (PiP, Task Manager).
        // Invisible windows cost only a couple of message-free USER calls, so walk far enough to
        // cover any realistic desktop; the expensive checks run only for visible topmost ones.
        const MAX_ZORDER_STEPS: usize = 8192;
        let mut next: Vec<(i32, i32, i32, i32)> = Vec::new();
        unsafe {
            let mut cur = GetWindow(main_hwnd, GW_HWNDPREV);
            let mut steps = 0usize;
            while !cur.is_null() && steps < MAX_ZORDER_STEPS {
                steps += 1;
                if cur != main_hwnd && IsWindowVisible(cur) != 0 && IsIconic(cur) == 0 {
                    let ex = GetWindowLongW(cur, GWL_EXSTYLE) as u32;
                    let is_topmost = (ex & WS_EX_TOPMOST) != 0;
                    let is_clickthrough = (ex & WS_EX_TRANSPARENT) != 0;
                    let is_shell_helper =
                        (ex & WS_EX_LAYERED) != 0 && (ex & WS_EX_NOACTIVATE) != 0;
                    if is_topmost
                        && !is_clickthrough
                        && !is_shell_helper
                        && GetAncestor(cur, GA_ROOT) != main_hwnd
                        && GetAncestor(cur, GA_ROOTOWNER) != main_hwnd
                        && !is_window_cloaked(cur)
                    {
                        let mut wr: RECT = std::mem::zeroed();
                        if GetWindowRect(cur, &mut wr) != 0
                            && wr.right > wr.left
                            && wr.bottom > wr.top
                            && wr.right > cl
                            && wr.left < cr
                            && wr.bottom > ct
                            && wr.top < cb
                        {
                            next.push((wr.left, wr.top, wr.right, wr.bottom));
                            if next.len() >= 16 {
                                break;
                            }
                        }
                    }
                }
                cur = GetWindow(cur, GW_HWNDPREV);
            }
        }
        // Only take the write lock on an actual change: the mouse hook `try_read`s this list and
        // fails closed while a writer holds it.
        if *FOREIGN_OCCLUDERS.read() != next {
            *FOREIGN_OCCLUDERS.write() = next;
        }
    }

    /// Lock-free, zero-`WM_NCHITTEST` hit-check for `WH_MOUSE_LL`: verifies `screen_pt` lies
    /// inside our cached screen client rect and outside any cached foreign topmost occluders.
    #[inline]
    fn is_point_over_main_window(_main_hwnd: HWND, screen_pt: POINT) -> bool {
        // Fail CLOSED: an unknown / invalid client rect or a busy occluder list means we cannot
        // prove the click is ours, so leave it to the OS (the WebView2 DOM path still sees it).
        let Some(Some((l, t, r, b))) = load_cached_client_rect() else {
            return false;
        };
        if screen_pt.x < l || screen_pt.x >= r || screen_pt.y < t || screen_pt.y >= b {
            return false;
        }
        let Some(occluders) = FOREIGN_OCCLUDERS.try_read() else {
            return false;
        };
        for &(ol, ot, or, ob) in occluders.iter() {
            if screen_pt.x >= ol && screen_pt.x < or && screen_pt.y >= ot && screen_pt.y < ob {
                return false;
            }
        }
        true
    }

    #[inline]
    fn screen_to_client_phys(main_hwnd: HWND, screen_pt: POINT) -> (f32, f32) {
        unsafe {
            let mut pt = screen_pt;
            ScreenToClient(main_hwnd, &mut pt);
            (pt.x as f32, pt.y as f32)
        }
    }

    #[inline]
    fn is_pen_or_touch_synthesized(extra_info: usize, flags: u32) -> bool {
        // Filter OS-synthesized Windows Ink / Touch mouse echoes (`MI_WP_SIGNATURE`), active
        // physical stylus contact, active WinTab proximity (including stationary hover > 100 ms),
        // AND recent stylus hover/activity across WinTab / Win32 Ink / WebView2 pen bridge:
        // Tablet drivers (e.g. XP-Pen Deco 01 v2) often emit `WM_LBUTTONDOWN` with
        // `dwExtraInfo == 0` BEFORE async WebView2 pen IPC or WinTab `WT_PACKET` sets
        // `STYLUS_IN_CONTACT = true`, which would otherwise start a 100%-pressure `MouseDraw`
        // stroke! Injected driver clicks (`LLMHF_INJECTED`) use a wider window than physical mice.
        if (extra_info & MI_WP_MASK) == MI_WP_SIGNATURE {
            return true;
        }
        if tablet_input::is_stylus_in_contact() || tablet_input::is_wintab_in_proximity_recently() {
            return true;
        }
        let window_ms = if (flags & LLMHF_INJECTED) != 0 {
            600.0
        } else {
            150.0
        };
        tablet_input::is_stylus_recently_active(window_ms)
    }

    /// Clamps a physical viewport rect strictly inside `main_hwnd`'s current client rect.
    /// Returns `(clamped_viewport, has_nonempty_client_area)`.
    fn clamp_viewport_to_client_rect(main_hwnd: HWND, vp: ViewportRect) -> (ViewportRect, bool) {
        if main_hwnd.is_null() {
            return (vp, vp.width_px > 0 && vp.height_px > 0);
        }
        let mut rc: RECT = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetClientRect(main_hwnd, &mut rc) } != 0;
        if !ok {
            return (vp, vp.width_px > 0 && vp.height_px > 0);
        }
        refresh_cached_client_screen_rect(main_hwnd);
        let client_w = (rc.right - rc.left).max(0);
        let client_h = (rc.bottom - rc.top).max(0);
        if client_w == 0 || client_h == 0 || vp.width_px == 0 || vp.height_px == 0 {
            return (
                ViewportRect {
                    x_px: 0,
                    y_px: 0,
                    width_px: 0,
                    height_px: 0,
                    dpr: vp.dpr,
                },
                false,
            );
        }
        let x0 = vp.x_px.clamp(0, client_w);
        let y0 = vp.y_px.clamp(0, client_h);
        let x1 = vp.x_px.saturating_add(vp.width_px as i32).clamp(x0, client_w);
        let y1 = vp.y_px.saturating_add(vp.height_px as i32).clamp(y0, client_h);
        let w = (x1 - x0).max(0) as u32;
        let h = (y1 - y0).max(0) as u32;
        (
            ViewportRect {
                x_px: x0,
                y_px: y0,
                width_px: w,
                height_px: h,
                dpr: vp.dpr,
            },
            w > 0 && h > 0,
        )
    }

    /// Low-level mouse hook callback running on dedicated high-priority `inkstudio-native-mouse`
    /// thread. Strictly non-blocking (`try_read` + wait-free SPSC `rtrb` push) and returns in
    /// nanoseconds. NEVER swallows `WM_MOUSEMOVE` so the OS cursor stays smooth.
    unsafe extern "system" fn ll_mouse_proc(
        n_code: i32,
        w_param: WPARAM,
        l_param: LPARAM,
    ) -> LRESULT {
        if n_code < 0 || !ENGINE_ACTIVE.load(Ordering::Relaxed) {
            return CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param);
        }

        let consume = std::panic::catch_unwind(|| -> bool {
            if MOUSE_STATE_RESET_REQUESTED.swap(false, Ordering::AcqRel) {
                flush_reset_mouse_hook_local();
            }

            let main_raw = MAIN_HWND_RAW.load(Ordering::Relaxed);
            if main_raw == 0 || l_param == 0 || WINDOW_MINIMIZED.load(Ordering::Relaxed) {
                return false;
            }
            let main_hwnd = main_raw as HWND;
            let ms = &*(l_param as *const MSLLHOOKSTRUCT);
            let msg = w_param as u32;

            MOUSE_HOOK_LOCAL.with(|cell| {
                let mut st_ref = cell.borrow_mut();
                let MouseHookLocal {
                    nav_tx,
                    hit_test,
                    nav_button,
                    nav_down_ms,
                    nav_saw_vk_down,
                    mouse_drawing,
                    mouse_down_ms,
                    last_mouse_phys,
                    was_hovering_canvas,
                } = &mut *st_ref;
                let (Some(nav_tx), Some(hit_test)) = (nav_tx.as_mut(), hit_test.as_ref()) else {
                    return false;
                };

                let has_active_capture = *nav_button != ActiveNavButton::None || *mouse_drawing;
                if !has_active_capture && !is_main_window_foreground(main_hwnd) {
                    if *was_hovering_canvas {
                        *was_hovering_canvas = false;
                        nav_tx.push(NativeNavEvent::HoverLeave);
                    }
                    return false;
                }

                let now_ms = ink_engine::clock::now_ms();
                let prev_mouse_phys = *last_mouse_phys;
                let (px, py) = screen_to_client_phys(main_hwnd, ms.pt);
                *last_mouse_phys = (px, py);

                match msg {
                    WM_MOUSEMOVE => {
                        if *nav_button != ActiveNavButton::None {
                            let focus_lost = !is_main_window_foreground(main_hwnd);
                            let vk_down = match *nav_button {
                                ActiveNavButton::Middle => is_vk_pressed(VK_MBUTTON),
                                ActiveNavButton::LeftSpaceNav => is_primary_mouse_button_down(),
                                ActiveNavButton::None => false,
                            };
                            let missed_release = should_trigger_nav_missed_release(
                                now_ms - *nav_down_ms,
                                vk_down,
                                nav_saw_vk_down,
                            );
                            if focus_lost || missed_release {
                                *nav_button = ActiveNavButton::None;
                                *nav_saw_vk_down = false;
                                nav_tx.push(NativeNavEvent::GestureEnd {
                                    timestamp_ms: now_ms,
                                });
                                return false;
                            }
                            let mk = hit_test.try_modifier_keys();
                            nav_tx.push(NativeNavEvent::GestureMove {
                                phys_x: px,
                                phys_y: py,
                                // Alt or Ctrl snaps rotation to 15° (matching useCanvasNavigation.ts),
                                // unless that modifier itself is bound to trigger Rotate (e.g. Alt+Space).
                                snap_15_deg: mk.should_snap_rotation_15_deg(
                                    is_vk_pressed(VK_SPACE),
                                    is_vk_pressed(VK_CONTROL),
                                    is_vk_pressed(VK_MENU),
                                ),
                                timestamp_ms: now_ms,
                            });
                            return false;
                        }
                        if *mouse_drawing {
                            let focus_lost = !is_main_window_foreground(main_hwnd);
                            let stylus_took_over = tablet_input::is_stylus_in_contact()
                                || (ms.dwExtraInfo & MI_WP_MASK) == MI_WP_SIGNATURE;
                            let missed_release =
                                (now_ms - *mouse_down_ms) > 50.0 && !is_primary_mouse_button_down();
                            if focus_lost || missed_release || stylus_took_over {
                                *mouse_drawing = false;
                                nav_tx.push(NativeNavEvent::MouseDraw {
                                    phys_x: px,
                                    phys_y: py,
                                    phase: 3,
                                    shift_held: false,
                                    alt_held: false,
                                    timestamp_ms: now_ms,
                                });
                                return false;
                            }
                            nav_tx.push(NativeNavEvent::MouseDraw {
                                phys_x: px,
                                phys_y: py,
                                phase: 2,
                                shift_held: is_vk_pressed(VK_SHIFT),
                                alt_held: is_vk_pressed(VK_MENU),
                                timestamp_ms: now_ms,
                            });
                            return false;
                        }

                        // Hover tracking for 120–240 Hz GPU brush cursor:
                        // - Always skip touch-synthesized moves (`MI_WP_SIGNATURE` with `0x80` bit).
                        // - Skip while stylus is in contact, or while WinTab / native Win32 WM_POINTER*
                        //   is actively streaming hover packets directly (< 100 ms ago).
                        // - Allow pen-synthesized `WM_MOUSEMOVE` (Windows Ink over cross-process WebView2)
                        //   so the GPU brush tip follows the hovering stylus at full 120–240 Hz just like a mouse!
                        let is_synth = (ms.dwExtraInfo & MI_WP_MASK) == MI_WP_SIGNATURE;
                        let is_touch_synth = is_synth && (ms.dwExtraInfo & MI_WP_TOUCH_BIT) != 0;
                        let is_pen_synth = is_synth && (ms.dwExtraInfo & MI_WP_TOUCH_BIT) == 0;
                        if !is_touch_synth
                            && tablet_input::is_stylus_in_contact()
                            && (px, py) != prev_mouse_phys
                            && !is_primary_mouse_button_down()
                        {
                            // Cursor is actively moving with no button down while no stylus
                            // packet arrived for >= 500 ms: release any orphaned contact lock.
                            let _ = tablet_input::try_release_stale_stylus_contact_nonblocking();
                        }
                        if is_touch_synth
                            || tablet_input::is_stylus_in_contact()
                            || tablet_input::is_wintab_feeding_hover_recently()
                            || (is_pen_synth && tablet_input::is_native_win32_ink_active_recently())
                        {
                            return false;
                        }
                        // Foreground already verified above when !has_active_capture.
                        // Check lock-free `hit_test` + cached screen rect & topmost occluders
                        // (zero synchronous `WindowFromPoint` / `WM_NCHITTEST` inside WH_MOUSE_LL).
                        let over_unoccluded = hit_test.try_is_unoccluded_canvas_point(px, py)
                            && is_point_over_main_window(main_hwnd, ms.pt);
                        if over_unoccluded {
                            *was_hovering_canvas = true;
                            nav_tx.push(NativeNavEvent::Hover {
                                phys_x: px,
                                phys_y: py,
                                timestamp_ms: now_ms,
                            });
                        } else if *was_hovering_canvas {
                            *was_hovering_canvas = false;
                            nav_tx.push(NativeNavEvent::HoverLeave);
                        }
                        false
                    }
                    WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
                        if has_active_capture && !is_main_window_foreground(main_hwnd) {
                            return false;
                        }
                        // Ignore OS-synthesized Windows Ink Pen Panning / DirectManipulation
                        // wheel events while stylus is in contact so they never zoom/scroll mid-pan.
                        if (ms.dwExtraInfo & MI_WP_MASK) != MI_WP_SIGNATURE
                            && (ms.flags & LLMHF_INJECTED) == 0
                            && tablet_input::is_stylus_in_contact()
                        {
                            let _ = tablet_input::try_release_stale_stylus_contact_nonblocking();
                        }
                        if is_pen_or_touch_synthesized(ms.dwExtraInfo, ms.flags) {
                            return false;
                        }
                        if hit_test.try_wheel_mode() == WheelNavMode::BrushSize {
                            // Let React handle brush-size wheel stepping
                            return false;
                        }
                        if !hit_test.try_should_capture_native_nav(px, py) {
                            return false;
                        }
                        if !is_point_over_main_window(main_hwnd, ms.pt) {
                            return false;
                        }
                        let raw_delta = ((ms.mouseData >> 16) as u16) as i16 as f32;
                        if raw_delta == 0.0 {
                            return false;
                        }
                        // Cleanly commit any active mouse stroke before wheel zoom/scroll so it
                        // never resumes spuriously after navigation.
                        if *mouse_drawing {
                            *mouse_drawing = false;
                            nav_tx.push(NativeNavEvent::MouseDraw {
                                phys_x: px,
                                phys_y: py,
                                phase: 3,
                                shift_held: false,
                                alt_held: false,
                                timestamp_ms: now_ms,
                            });
                        }
                        let (delta_x, delta_y) = if msg == WM_MOUSEWHEEL {
                            (0.0, -raw_delta * WHEEL_DELTA_NORM)
                        } else {
                            (raw_delta * WHEEL_DELTA_NORM, 0.0)
                        };
                        nav_tx.push(NativeNavEvent::Wheel {
                            phys_x: px,
                            phys_y: py,
                            delta_x,
                            delta_y,
                            ctrl_held: is_vk_pressed(VK_CONTROL),
                            shift_held: is_vk_pressed(VK_SHIFT),
                            timestamp_ms: now_ms,
                        });
                        true
                    }
                    WM_MBUTTONDOWN => {
                        if has_active_capture && !is_main_window_foreground(main_hwnd) {
                            return false;
                        }
                        if *nav_button == ActiveNavButton::None
                            && !hit_test.try_should_capture_native_nav(px, py)
                        {
                            return false;
                        }
                        if !is_point_over_main_window(main_hwnd, ms.pt) {
                            return false;
                        }
                        if *nav_button != ActiveNavButton::None {
                            // A fresh WM_MBUTTONDOWN proves any prior Middle nav missed its up;
                            // only LeftSpaceNav can legitimately still be active.
                            let still_held = match *nav_button {
                                ActiveNavButton::LeftSpaceNav => {
                                    !*nav_saw_vk_down || is_primary_mouse_button_down()
                                }
                                ActiveNavButton::Middle | ActiveNavButton::None => false,
                            };
                            if still_held {
                                return true;
                            }
                            *nav_button = ActiveNavButton::None;
                            *nav_saw_vk_down = false;
                            nav_tx.push(NativeNavEvent::GestureEnd {
                                timestamp_ms: now_ms,
                            });
                            if !hit_test.try_should_capture_native_nav(px, py) {
                                return false;
                            }
                        }
                        let mk = hit_test.try_modifier_keys();
                        let Some(base_gesture) = mk.middle_click.to_nav_gesture() else {
                            // User remapped middle-click away from navigation: let React handle it
                            return false;
                        };
                        if *mouse_drawing {
                            *mouse_drawing = false;
                            nav_tx.push(NativeNavEvent::MouseDraw {
                                phys_x: px,
                                phys_y: py,
                                phase: 3,
                                shift_held: false,
                                alt_held: false,
                                timestamp_ms: now_ms,
                            });
                        }
                        let gesture = if is_vk_pressed(VK_SHIFT) {
                            NativeNavGesture::Rotate
                        } else if is_vk_pressed(VK_CONTROL) {
                            NativeNavGesture::ZoomDrag
                        } else {
                            base_gesture
                        };
                        *nav_button = ActiveNavButton::Middle;
                        *nav_down_ms = now_ms;
                        *nav_saw_vk_down = false;
                        nav_tx.push(NativeNavEvent::GestureStart {
                            gesture,
                            phys_x: px,
                            phys_y: py,
                            timestamp_ms: now_ms,
                        });
                        true
                    }
                    WM_MBUTTONUP => {
                        if *nav_button == ActiveNavButton::Middle {
                            *nav_button = ActiveNavButton::None;
                            *nav_saw_vk_down = false;
                            nav_tx.push(NativeNavEvent::GestureEnd {
                                timestamp_ms: now_ms,
                            });
                            return true;
                        }
                        false
                    }
                    WM_LBUTTONDOWN => {
                        if has_active_capture && !is_main_window_foreground(main_hwnd) {
                            return false;
                        }
                        if *nav_button == ActiveNavButton::None
                            && !hit_test.try_is_unoccluded_canvas_point(px, py)
                        {
                            return false;
                        }
                        if !is_point_over_main_window(main_hwnd, ms.pt) {
                            return false;
                        }
                        if *nav_button != ActiveNavButton::None {
                            // A fresh WM_LBUTTONDOWN proves any prior LeftSpaceNav missed its up;
                            // only Middle nav can legitimately still be active.
                            let still_held = match *nav_button {
                                ActiveNavButton::Middle => {
                                    !*nav_saw_vk_down || is_vk_pressed(VK_MBUTTON)
                                }
                                ActiveNavButton::LeftSpaceNav | ActiveNavButton::None => false,
                            };
                            if still_held {
                                return true;
                            }
                            *nav_button = ActiveNavButton::None;
                            *nav_saw_vk_down = false;
                            nav_tx.push(NativeNavEvent::GestureEnd {
                                timestamp_ms: now_ms,
                            });
                        }
                        if (ms.dwExtraInfo & MI_WP_MASK) != MI_WP_SIGNATURE
                            && (ms.flags & LLMHF_INJECTED) == 0
                            && tablet_input::is_stylus_in_contact()
                        {
                            let _ = tablet_input::try_release_stale_stylus_contact_nonblocking();
                        }
                        if (ms.dwExtraInfo & MI_WP_MASK) != MI_WP_SIGNATURE {
                            // May be a pen whose WinTab stream stalled, not a mouse.
                            tablet_input::note_canvas_click_for_wintab();
                        }
                        if is_pen_or_touch_synthesized(ms.dwExtraInfo, ms.flags) {
                            return false;
                        }
                        let mk = hit_test.try_modifier_keys();
                        let space = is_vk_pressed(VK_SPACE);
                        let ctrl = is_vk_pressed(VK_CONTROL);
                        let shift = is_vk_pressed(VK_SHIFT);
                        let alt = is_vk_pressed(VK_MENU);
                        let kbd_action = if hit_test.try_text_input_focused() {
                            ModifierAction::None
                        } else {
                            mk.resolve_keyboard_chord(space, ctrl, shift, alt)
                        };

                        // Configured modifier + Left Drag -> native Pan / Rotate / ZoomDrag
                        if let Some(gesture) = kbd_action.to_nav_gesture() {
                            if hit_test.try_should_capture_native_nav(px, py) {
                                if *mouse_drawing {
                                    *mouse_drawing = false;
                                    nav_tx.push(NativeNavEvent::MouseDraw {
                                        phys_x: px,
                                        phys_y: py,
                                        phase: 3,
                                        shift_held: false,
                                        alt_held: false,
                                        timestamp_ms: now_ms,
                                    });
                                }
                                *nav_button = ActiveNavButton::LeftSpaceNav;
                                *nav_down_ms = now_ms;
                                *nav_saw_vk_down = false;
                                nav_tx.push(NativeNavEvent::GestureStart {
                                    gesture,
                                    phys_x: px,
                                    phys_y: py,
                                    timestamp_ms: now_ms,
                                });
                                return true;
                            }
                        }

                        // Mouse stroke on unoccluded canvas (skip any configured blocking modifier
                        // like default Alt Eyedropper / Ctrl+Alt brush resize; pass `alt_held` so
                        // remapped Alt or mid-stroke Alt overrides Straight/Perspective rulers!).
                        if !kbd_action.blocks_native_stroke()
                            && hit_test.try_should_capture_native_stroke(px, py)
                        {
                            if *mouse_drawing {
                                *mouse_drawing = false;
                                nav_tx.push(NativeNavEvent::MouseDraw {
                                    phys_x: px,
                                    phys_y: py,
                                    phase: 3,
                                    shift_held: false,
                                    alt_held: false,
                                    timestamp_ms: now_ms,
                                });
                            }
                            *mouse_drawing = true;
                            *mouse_down_ms = now_ms;
                            nav_tx.push(NativeNavEvent::MouseDraw {
                                phys_x: px,
                                phys_y: py,
                                phase: 1,
                                shift_held: shift,
                                alt_held: alt,
                                timestamp_ms: now_ms,
                            });
                            // Do NOT swallow WM_LBUTTONDOWN here so DOM focus/blur & non-modal
                            // menu dismissal keep working normally; React skips JS brush stroke
                            // dispatch when native canvas owns Brush/Eraser.
                        }
                        false
                    }
                    WM_LBUTTONUP => {
                        if *nav_button == ActiveNavButton::LeftSpaceNav {
                            *nav_button = ActiveNavButton::None;
                            *nav_saw_vk_down = false;
                            nav_tx.push(NativeNavEvent::GestureEnd {
                                timestamp_ms: now_ms,
                            });
                            return true;
                        } else if *mouse_drawing {
                            *mouse_drawing = false;
                            nav_tx.push(NativeNavEvent::MouseDraw {
                                phys_x: px,
                                phys_y: py,
                                phase: 3,
                                shift_held: false,
                                alt_held: false,
                                timestamp_ms: now_ms,
                            });
                        }
                        false
                    }
                    _ => false,
                }
            })
        })
        .unwrap_or(false);

        if consume {
            1
        } else {
            CallNextHookEx(std::ptr::null_mut(), n_code, w_param, l_param)
        }
    }

    fn spawn_mouse_hook_thread(
        nav_tx: NavRingProducer,
        hit_test: SharedHitTest,
    ) -> Result<JoinHandle<()>, String> {
        if let Ok(mut guard) = HOOK_HIT_TEST.lock() {
            *guard = Some(hit_test.clone());
        }
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let handle = std::thread::Builder::new()
            .name("inkstudio-native-mouse".to_string())
            .spawn(move || unsafe {
                SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
                let tid = GetCurrentThreadId();
                MOUSE_HOOK_THREAD_ID.store(tid, Ordering::SeqCst);

                MOUSE_HOOK_LOCAL.with(|cell| {
                    let mut st = cell.borrow_mut();
                    st.nav_tx = Some(nav_tx);
                    st.hit_test = Some(hit_test);
                    st.nav_button = ActiveNavButton::None;
                    st.nav_down_ms = 0.0;
                    st.nav_saw_vk_down = false;
                    st.mouse_drawing = false;
                    st.mouse_down_ms = 0.0;
                    st.last_mouse_phys = (0.0, 0.0);
                    st.was_hovering_canvas = false;
                });

                let hook: HHOOK =
                    SetWindowsHookExW(WH_MOUSE_LL, Some(ll_mouse_proc), std::ptr::null_mut(), 0);
                if hook.is_null() {
                    MOUSE_HOOK_THREAD_ID.store(0, Ordering::SeqCst);
                    let _ = ready_tx.send(Err("Failed to install WH_MOUSE_LL hook".to_string()));
                    return;
                }

                MOUSE_HOOK_RUNNING.store(true, Ordering::SeqCst);
                let _ = ready_tx.send(Ok(()));

                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    if msg.message == WM_APP_RESET_MOUSE_STATE {
                        MOUSE_STATE_RESET_REQUESTED.store(false, Ordering::Release);
                        flush_reset_mouse_hook_local();
                        continue;
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                UnhookWindowsHookEx(hook);
                MOUSE_HOOK_RUNNING.store(false, Ordering::SeqCst);
                MOUSE_HOOK_THREAD_ID.store(0, Ordering::SeqCst);
                MOUSE_STATE_RESET_REQUESTED.store(false, Ordering::SeqCst);
                MOUSE_HOOK_LOCAL.with(|cell| {
                    let mut st = cell.borrow_mut();
                    st.nav_tx = None;
                    st.hit_test = None;
                    st.nav_button = ActiveNavButton::None;
                    st.nav_down_ms = 0.0;
                    st.nav_saw_vk_down = false;
                    st.mouse_drawing = false;
                    st.mouse_down_ms = 0.0;
                    st.last_mouse_phys = (0.0, 0.0);
                    st.was_hovering_canvas = false;
                });
            })
            .map_err(|e| format!("Failed to spawn native mouse hook thread: {e}"))?;

        match ready_rx.recv_timeout(std::time::Duration::from_secs(2)) {
            Ok(Ok(())) => Ok(handle),
            Ok(Err(err)) => {
                let _ = handle.join();
                Err(err)
            }
            Err(_) => {
                let _ = handle.join();
                Err("Native mouse hook thread initialization timed out".to_string())
            }
        }
    }

    fn stop_mouse_hook_thread(handle: Option<JoinHandle<()>>) {
        let tid = MOUSE_HOOK_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, 0, 0);
            }
        }
        if let Some(h) = handle {
            let _ = h.join();
        }
        if let Ok(mut guard) = HOOK_HIT_TEST.lock() {
            *guard = None;
        }
    }

    /// Top-level `main_hwnd` Win32 lifecycle subclass: handles minimize/restore (`WM_SIZE`),
    /// monitor DPI change (`WM_DPICHANGED`), display mode change (`WM_DISPLAYCHANGE`),
    /// and window teardown (`WM_NCDESTROY`).
    unsafe extern "system" fn lifecycle_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        uid_subclass: usize,
        _dw_ref_data: usize,
    ) -> LRESULT {
        // Suppress the Windows System Menu (Restore/Move/Size/Minimize/Maximize/Close) on
        // Alt+Space so Ink Studio can use Alt+Space as a canvas modifier (e.g. Rotate/Zoom)
        // or Animation Timeline Play/Pause without popping up the Win32 window menu.
        if msg == WM_SYSCOMMAND
            && (wparam & 0xFFF0) == SC_KEYMENU as usize
            && (lparam == VK_SPACE as isize || is_vk_pressed(VK_SPACE))
        {
            return 0;
        }

        let _ = std::panic::catch_unwind(|| match msg {
            WM_MOVE | WM_WINDOWPOSCHANGED => {
                refresh_cached_client_screen_rect(hwnd);
            }
            WM_SIZE => {
                refresh_cached_client_screen_rect(hwnd);
                let client_w = (lparam & 0xFFFF) as u32;
                let client_h = ((lparam >> 16) & 0xFFFF) as u32;
                let minimized =
                    wparam == SIZE_MINIMIZED as usize || client_w == 0 || client_h == 0;
                let prev = WINDOW_MINIMIZED.swap(minimized, Ordering::SeqCst);
                if minimized && !prev {
                    WINDOW_INACTIVE.store(true, Ordering::Release);
                    request_mouse_hook_state_reset();
                    tablet_input::notify_window_deactivated();
                    // Lock-free atomic lifecycle queue: NEVER `RUNTIME.try_lock()` and drop!
                    enqueue_lifecycle_signal(LIFECYCLE_BIT_MINIMIZED, None);
                } else if !minimized && prev {
                    if is_main_window_foreground(hwnd) {
                        WINDOW_INACTIVE.store(false, Ordering::Release);
                    }
                    enqueue_lifecycle_signal(LIFECYCLE_BIT_RESTORED, Some(hwnd as isize));
                }
                // Note: during normal non-minimized drag resizes, do NOT force-reconfigure
                // the swapchain with stale old dimensions on every WM_SIZE pixel; React's
                // ResizeObserver drives `set_viewport` with exact new physical bounds once/frame.
            }
            WM_CAPTURECHANGED | WM_CANCELMODE => {
                request_mouse_hook_state_reset();
            }
            // Windows is shutting down or logging off and may end the process without the app's
            // normal exit path: that is not a graphics driver crash.
            WM_ENDSESSION if wparam != 0 => {
                crate::gpu_guard::disarm();
            }
            WM_ACTIVATE => {
                let active_state = (wparam & 0xFFFF) as u32;
                let minimized_flag = ((wparam >> 16) & 0xFFFF) != 0;
                if active_state == WA_INACTIVE {
                    let other_hwnd = lparam as HWND;
                    let same_window = !other_hwnd.is_null()
                        && (other_hwnd == hwnd || GetAncestor(other_hwnd, GA_ROOT) == hwnd);
                    if !same_window {
                        WINDOW_INACTIVE.store(true, Ordering::Release);
                        request_mouse_hook_state_reset();
                        tablet_input::notify_window_deactivated();
                        enqueue_lifecycle_signal(LIFECYCLE_BIT_DEACTIVATED, None);
                    }
                } else if !minimized_flag
                    && !WINDOW_MINIMIZED.load(Ordering::Acquire)
                    && WINDOW_INACTIVE.swap(false, Ordering::AcqRel)
                {
                    // Lightweight repaint + WebView2/tablet reactivation on foreground return so
                    // Windows 11 DWM/MPO resumes cleanly and pen input works before any mouse click.
                    enqueue_lifecycle_signal(
                        LIFECYCLE_BIT_ACTIVATED | LIFECYCLE_BIT_REPAINT,
                        None,
                    );
                }
            }
            WM_ACTIVATEAPP => {
                if wparam == 0 {
                    WINDOW_INACTIVE.store(true, Ordering::Release);
                    request_mouse_hook_state_reset();
                    tablet_input::notify_window_deactivated();
                    enqueue_lifecycle_signal(LIFECYCLE_BIT_DEACTIVATED, None);
                } else if !WINDOW_MINIMIZED.load(Ordering::Acquire)
                    && WINDOW_INACTIVE.swap(false, Ordering::AcqRel)
                {
                    enqueue_lifecycle_signal(
                        LIFECYCLE_BIT_ACTIVATED | LIFECYCLE_BIT_REPAINT,
                        None,
                    );
                }
            }
            WM_DPICHANGED | WM_DISPLAYCHANGE | WM_DWMCOMPOSITIONCHANGED_MSG => {
                refresh_cached_client_screen_rect(hwnd);
                tablet_input::notify_display_metrics_changed();
                enqueue_lifecycle_signal(LIFECYCLE_BIT_SURFACE_INVALIDATED, None);
            }
            WM_DEVICECHANGE_MSG if wparam == DBT_DEVNODES_CHANGED_PARAM => {
                tablet_input::notify_devices_changed();
            }
            WM_POWERBROADCAST_MSG => {
                if wparam == PBT_APMRESUMESUSPEND_PARAM || wparam == PBT_APMRESUMEAUTOMATIC_PARAM {
                    enqueue_lifecycle_signal(LIFECYCLE_BIT_SURFACE_INVALIDATED, None);
                }
            }
            WM_NCDESTROY => {
                invalidate_cached_client_rect();
                RemoveWindowSubclass(hwnd, Some(lifecycle_subclass_proc), uid_subclass);
                let _ = MAIN_HWND_RAW.compare_exchange(
                    hwnd as isize,
                    0,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
            }
            _ => {}
        });

        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// Opens this launch's `engine.log`. The early start and the engine both call it; only the
    /// first call clears the old log.
    fn start_engine_log() {
        static STARTED: AtomicBool = AtomicBool::new(false);
        if !STARTED.swap(true, Ordering::SeqCst) {
            reset_engine_log(&format!(
                "=== InkStudio v{} Native DX12 Engine Log ===",
                env!("CARGO_PKG_VERSION")
            ));
        }
    }

    /// Starts the graphics device while Tauri is still creating the windows, so the engine does
    /// not have to begin from zero once they exist. Only call it when this process is the running
    /// instance: a second launch exits right away and must not leave the crash guard behind.
    pub fn start_gpu_early(gpu_preferences: GpuInitPreferences) {
        if gpu_preferences.force_cpu_renderer || gpu_preferences.force_software_adapter {
            return;
        }
        start_engine_log();
        log_engine_line("Starting the graphics device while the windows are created");
        crate::gpu_guard::arm();
        ink_engine::start_gpu_early(gpu_preferences);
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
        start_engine_log();
        log_engine_line(&format!(
            "Starting native DX12 initialization (power_preference={:?}, force_software_adapter={}, force_cpu_renderer={})",
            gpu_preferences.power_preference,
            gpu_preferences.force_software_adapter,
            gpu_preferences.force_cpu_renderer
        ));
        if crate::gpu_guard::crash_fallback_active() {
            log_engine_line(&format!(
                "The previous launch closed while DX12 was starting (guard file {}); using the CPU compatibility renderer. That launch's log: {}",
                crate::gpu_guard::guard_path().display(),
                previous_engine_log_path().display()
            ));
        }

        let hwnd = match main_window.hwnd() {
            Ok(h) => h,
            Err(e) => {
                let err = format!("Failed to acquire main window HWND: {e}");
                record_init_error(&err);
                mark_init_finished();
                let _ = app_handle.emit(EVENT_READY, get_status());
                return Err(err);
            }
        };
        let main_hwnd_raw = hwnd.0 as isize;
        MAIN_HWND_RAW.store(main_hwnd_raw, Ordering::SeqCst);
        refresh_cached_client_screen_rect(main_hwnd_raw as HWND);

        let dcomp = match DCompHost::new(main_hwnd_raw) {
            Ok(d) => {
                if d.using_child_hwnd_fallback() {
                    log_engine_line(
                        "DirectComposition bound via click-through child-HWND underlay fallback (main HWND already composed by another overlay/process)",
                    );
                } else {
                    log_engine_line("DirectComposition bound directly to main HWND (underlay)");
                }
                Arc::new(d)
            }
            Err(e) => {
                record_init_error(&e);
                mark_init_finished();
                let _ = app_handle.emit(EVENT_READY, get_status());
                return Err(e);
            }
        };
        let dcomp_for_webview = Arc::clone(&dcomp);
        let initial_comp_label = if dcomp.using_child_hwnd_fallback() {
            "DirectComposition (Child HWND Underlay)"
        } else {
            "DirectComposition (Underlay)"
        };
        let composition_mode_cell = Arc::new(Mutex::new(initial_comp_label.to_string()));
        let mode_clone = Arc::clone(&composition_mode_cell);

        // Fast main-thread WebView2 transparent background + accelerator key setup
        if let Err(e) = main_window.with_webview(move |webview| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2Settings3, ICoreWebView2Settings5, ICoreWebView2Settings6,
            };
            use windows_core::Interface;

            let controller = webview.controller();
            let mode = dcomp_for_webview.configure_webview2_controller(&controller);
            if let Ok(mut g) = mode_clone.lock() {
                *g = mode;
            }

            unsafe {
                if let Ok(core) = controller.CoreWebView2() {
                    if let Ok(settings) = core.Settings() {
                        if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                            let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                        }
                        if let Ok(settings5) = settings.cast::<ICoreWebView2Settings5>() {
                            let _ = settings5.SetIsPinchZoomEnabled(false);
                        }
                        if let Ok(settings6) = settings.cast::<ICoreWebView2Settings6>() {
                            let _ = settings6.SetIsSwipeNavigationEnabled(false);
                        }
                    }
                }
            }
        }) {
            let err = format!("with_webview setup failed: {e}");
            dcomp.clear_content();
            record_init_error(&err);
            mark_init_finished();
            let _ = app_handle.emit(EVENT_READY, get_status());
            return Err(err);
        }

        let composition_mode = composition_mode_cell
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| initial_comp_label.to_string());

        let visual_raw = match dcomp.canvas_visual_raw() {
            Ok(ptr) => ptr as usize,
            Err(e) => {
                dcomp.clear_content();
                record_init_error(&e);
                mark_init_finished();
                let _ = app_handle.emit(EVENT_READY, get_status());
                return Err(e);
            }
        };

        // Install lock-free lifecycle wake channel & Win32 subclass on the main UI thread
        let (lifecycle_tx, lifecycle_rx) = crossbeam_channel::bounded::<()>(16);
        LIFECYCLE_PENDING_BITS.store(0, Ordering::SeqCst);
        LIFECYCLE_RESTORE_HWND.store(0, Ordering::SeqCst);
        *LIFECYCLE_NOTIFY_TX.write() = Some(lifecycle_tx);

        // DirectComposition recovery must create / move its fallback child HWND on the UI thread.
        {
            let ui_window = main_window.clone();
            crate::dcomp_host::set_ui_thread_dispatcher(Box::new(move |job| {
                ui_window.run_on_main_thread(job).is_ok()
            }));
        }

        let subclass_hwnd = main_hwnd_raw;
        let _ = main_window.run_on_main_thread(move || unsafe {
            let _ = SetWindowSubclass(
                subclass_hwnd as HWND,
                Some(lifecycle_subclass_proc),
                LIFECYCLE_SUBCLASS_ID,
                0,
            );
        });

        let main_window_bg = main_window.clone();
        let app_handle_for_ready = app_handle.clone();
        // Run heavy DX12 device / WGSL pipeline compilation off the UI thread so the splash
        // screen paints and stays responsive while graphics & WebView2 initialize in parallel.
        let spawn_res = std::thread::Builder::new()
            .name("inkstudio-engine-init".to_string())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let dcomp_commit = Arc::clone(&dcomp);
                let dcomp_recover = Arc::clone(&dcomp);
                let target = unsafe {
                    SurfaceTarget::from_composition_visual_with_recovery(
                        visual_raw as *mut std::ffi::c_void,
                        Arc::new(move || dcomp_commit.commit()),
                        Arc::new(move || match dcomp_recover.recreate_if_device_lost() {
                            Ok(ptr) => Some(ptr as usize),
                            Err(err) => {
                                log_engine_line(&format!(
                                    "DirectComposition recovery failed: {err}"
                                ));
                                None
                            }
                        }),
                    )
                };

                let pending_vram = PENDING_VRAM_BUDGET_BYTES.load(Ordering::Acquire);
                let effective_vram = if pending_vram != 0 {
                    pending_vram
                } else {
                    initial_vram_budget_bytes
                }
                .clamp(64 * 1024 * 1024, 8192 * 1024 * 1024);
                let mut memory_budget = ink_engine::memory::MemoryBudgetConfig::default();
                memory_budget.vram_budget_bytes = effective_vram;
                let engine_cfg = EngineConfig {
                    memory_budget,
                    scratch_backend: Some(Arc::new(crate::native_docs::TauriScratchDiskBackend)),
                    gpu_preferences,
                    ..EngineConfig::default()
                };
                // A driver fault from here to the first frame kills the process outright: the
                // guard file then tells the next launch to start on the CPU renderer.
                if !gpu_preferences.force_cpu_renderer {
                    crate::gpu_guard::arm();
                }
                let (engine, producers) = match EngineHandle::spawn(target, engine_cfg) {
                    Ok(pair) => pair,
                    Err(err) => {
                        crate::gpu_guard::disarm();
                        record_init_error(&err);
                        dcomp.clear_content();
                        mark_init_finished();
                        let _ = app_handle_for_ready.emit(EVENT_READY, get_status());
                        on_complete(false);
                        return;
                    }
                };

                if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
                    crate::gpu_guard::disarm();
                    engine.shutdown();
                    dcomp.clear_content();
                    mark_init_finished();
                    on_complete(false);
                    return;
                }

                let init_diag = engine.diagnostics();
                let elapsed_ms = init_started.elapsed().as_secs_f64() * 1000.0;
                log_engine_line(&format!(
                    "DX12 engine ready in {:.1} ms (adapter='{}', present_mode='{}', composition='{}', vram_budget={} MB)",
                    elapsed_ms,
                    init_diag.adapter_name,
                    init_diag.present_mode,
                    composition_mode,
                    init_diag.gpu_vram_budget_bytes / (1024 * 1024),
                ));

                *STROKE_ACTIVE_FLAG.write() = Some(engine.stroke_active_flag());
                crate::native_docs::attach_engine_documents(engine.documents());
                let hit_test = engine.hit_test();

                // Wire lock-free SPSC WinTab & Windows Ink rings (driver probing & WTOpenW are
                // launched asynchronously AFTER `mark_init_finished()` so slow/buggy OEM tablet
                // drivers never stall splash handoff or `ShowWindow` on the main UI thread).
                tablet_input::attach_engine_rings(
                    producers.wintab,
                    producers.winink,
                    hit_test.clone(),
                );

                // Spawn dedicated high-priority WH_MOUSE_LL zero-IPC nav & hover hook thread
                let mouse_hook_thread = match spawn_mouse_hook_thread(producers.nav, hit_test) {
                    Ok(h) => {
                        log_engine_line("WH_MOUSE_LL native mouse hook thread started");
                        Some(h)
                    }
                    Err(err) => {
                        log_engine_line(&format!("WH_MOUSE_LL hook unavailable: {err}"));
                        None
                    }
                };

                // Bridge throttled & lossless EngineEvents back to React AND drain lifecycle signals
                let event_rx = engine.events().clone();
                let mode_for_events = composition_mode.clone();
                let main_hwnd_for_events = main_hwnd_raw;
                let event_thread = std::thread::Builder::new()
                    .name("inkstudio-engine-events".to_string())
                    .spawn(move || {
                        let mut logged_first_present = false;
                        let occluder_tick =
                            crossbeam_channel::tick(std::time::Duration::from_millis(200));
                        loop {
                            // Always drain any pending lock-free lifecycle bits promptly
                            if LIFECYCLE_PENDING_BITS.load(Ordering::Acquire) != 0 {
                                drain_pending_lifecycle_signals();
                            }
                            crossbeam_channel::select! {
                                recv(occluder_tick) -> _ => {
                                    if ENGINE_ACTIVE.load(Ordering::Relaxed)
                                        && !WINDOW_MINIMIZED.load(Ordering::Relaxed)
                                        && !WINDOW_INACTIVE.load(Ordering::Relaxed)
                                    {
                                        refresh_foreign_occluders(main_hwnd_for_events as HWND);
                                    }
                                }
                                recv(lifecycle_rx) -> msg => {
                                    if msg.is_ok() {
                                        while lifecycle_rx.try_recv().is_ok() {}
                                        drain_pending_lifecycle_signals();
                                    } else {
                                        break;
                                    }
                                }
                                recv(event_rx) -> msg => {
                                    let Ok(evt) = msg else {
                                        if !SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
                                            let diag = get_diagnostics();
                                            log_engine_line(&format!(
                                                "DX12 render thread stopped unexpectedly (frames={}, recoveries={}, last_device_lost_reason='{}')",
                                                diag.total_frames_rendered,
                                                diag.device_lost_recoveries,
                                                diag.last_device_lost_reason
                                            ));
                                        }
                                        mark_engine_crashed(
                                            &app_handle,
                                            "engine event channel closed",
                                        );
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
                                        EngineEvent::Diagnostics(mut diag) => {
                                            diag.composition_mode = mode_for_events.clone();
                                            if !logged_first_present && diag.total_frames_rendered > 0 {
                                                logged_first_present = true;
                                                crate::gpu_guard::disarm();
                                                log_engine_line(&format!(
                                                    "First DX12 frame presented (swapchain={}x{}, adapter='{}')",
                                                    diag.swapchain_width,
                                                    diag.swapchain_height,
                                                    diag.adapter_name
                                                ));
                                            }
                                            let _ = app_handle.emit(EVENT_DIAGNOSTICS, diag);
                                        }
                                        EngineEvent::PointerStat {
                                            doc_x,
                                            doc_y,
                                            pressure,
                                        } => {
                                            let _ = app_handle.emit(
                                                EVENT_POINTER_STAT,
                                                NativePointerStatPayload {
                                                    doc_x,
                                                    doc_y,
                                                    pressure,
                                                },
                                            );
                                        }
                                        EngineEvent::HistoryChanged { doc_id, history } => {
                                            crate::raster_journal::notify_history_changed();
                                            let _ = app_handle.emit(
                                                EVENT_HISTORY,
                                                NativeHistoryEventPayload { doc_id, history },
                                            );
                                        }
                                        EngineEvent::ThumbnailsUpdated { doc_id, updates } => {
                                            let _ = app_handle.emit(
                                                EVENT_THUMBNAILS,
                                                NativeThumbnailsEventPayload { doc_id, updates },
                                            );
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
                                        EngineEvent::CollabLiveStrokeStart {
                                            doc_id,
                                            layer_id,
                                            stroke_id,
                                            first_point,
                                            symmetry_ruler,
                                        } => {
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
                                        EngineEvent::CollabLiveStrokeChunk {
                                            doc_id,
                                            layer_id,
                                            stroke_id,
                                            points,
                                        } => {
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
                                        EngineEvent::CollabLiveStrokeCancel {
                                            doc_id,
                                            layer_id,
                                            stroke_id,
                                        } => {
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
                                            let _ = app_handle.emit(
                                                EVENT_SELECTION_CHANGED,
                                                NativeSelectionChangedPayload { doc_id, selection },
                                            );
                                        }
                                        EngineEvent::AutoCreatedCel {
                                            doc_id,
                                            frame_index,
                                            layer,
                                            folder,
                                        } => {
                                            let _ = app_handle.emit(
                                                EVENT_AUTO_CREATED_CEL,
                                                NativeAutoCreatedCelPayload {
                                                    doc_id,
                                                    frame_index,
                                                    layer,
                                                    folder,
                                                },
                                            );
                                        }
                                        EngineEvent::ViewportInvalidated => {
                                            let _ = app_handle.emit(EVENT_VIEWPORT_INVALIDATED, ());
                                        }
                                        EngineEvent::DeviceRecovered => {
                                            let reason = get_diagnostics().last_device_lost_reason;
                                            log_engine_line(&format!(
                                                "DX12 device recovered after swapchain/device reset (reason: {})",
                                                if reason.is_empty() { "unknown" } else { reason.as_str() }
                                            ));
                                            let _ = app_handle.emit(EVENT_DEVICE_RECOVERED, ());
                                        }
                                        EngineEvent::BrushTexturesEvicted(hashes) => {
                                            if !hashes.is_empty() {
                                                let _ = app_handle.emit(
                                                    EVENT_BRUSH_TEXTURES_EVICTED,
                                                    hashes,
                                                );
                                            }
                                        }
                                        EngineEvent::EngineCrashed { message } => {
                                            mark_engine_crashed(&app_handle, &message);
                                        }
                                    }
                                }
                            }
                        }
                    })
                    .ok();

                let engine_arc = Arc::new(engine);
                let pending_startup = if let Ok(mut guard) = RUNTIME.lock() {
                    *guard = Some(NativeEngineRuntime {
                        dcomp,
                        engine: Arc::clone(&engine_arc),
                        main_window: main_window_bg.clone(),
                        main_hwnd: main_hwnd_raw,
                        composition_mode,
                        event_thread,
                        mouse_hook_thread,
                        last_viewport: ViewportRect::default(),
                        ui_visible: false,
                        last_effective_viewport: ViewportRect::default(),
                        last_effective_visible: false,
                    });
                    // Apply any `set_vram_budget` call that raced while DX12 initialization was
                    // in flight so startup memory budget updates are never silently dropped.
                    let latest_pending_vram = PENDING_VRAM_BUDGET_BYTES.load(Ordering::Acquire);
                    if latest_pending_vram != 0 && latest_pending_vram != effective_vram {
                        engine_arc.send_command(EngineCommand::SetVramBudget(latest_pending_vram));
                    }
                    // Drain all commands queued while RUNTIME was None and send them WHILE STILL
                    // HOLDING `RUNTIME` (strict lock order: RUNTIME -> PENDING_STARTUP). IPC calls
                    // that arrive after the install block on RUNTIME until this replay is queued, so
                    // a stale startup value can never overwrite a fresher one. The command channel
                    // is unbounded, so nothing here can block.
                    let pending = PENDING_STARTUP.lock().ok().map(|mut p| std::mem::take(&mut *p));
                    let pending_viewport = pending.as_ref().and_then(|p| p.viewport);
                    if let Some(pending) = pending {
                        if let Some((w, h, cb)) = pending.document {
                            engine_arc.send_command(EngineCommand::SetDocumentSize {
                                width: w,
                                height: h,
                                show_checkerboard: cb,
                            });
                        }
                        if let Some((matte, cb)) = pending.appearance {
                            engine_arc.send_command(EngineCommand::SetMatteColor(matte));
                            engine_arc.send_command(EngineCommand::SetShowCheckerboard(cb));
                        }
                        if let Some(cfg) = pending.display_config {
                            engine_arc.send_command(EngineCommand::SetDisplayConfig(cfg));
                        }
                        if let Some(cam) = pending.camera {
                            engine_arc.send_command(EngineCommand::SetCamera(cam));
                        }
                        if let Some(rects) = pending.occluded_rects {
                            engine_arc.send_command(EngineCommand::SetOccludedRects(rects));
                        }
                        if let Some(cursor) = pending.cursor_config {
                            engine_arc.send_command(EngineCommand::SetCursorConfig(cursor));
                        }
                        if let Some(shape) = pending.cursor_shape {
                            engine_arc
                                .send_command(EngineCommand::SetCursorShape(shape.map(Box::new)));
                        }
                        if let Some(params) = pending.brush_params {
                            engine_arc.send_command(EngineCommand::SetBrushParams(params));
                        }
                        if let Some(full) = pending.full_brush {
                            engine_arc
                                .send_command(EngineCommand::SetFullBrushConfig(Box::new(full)));
                        }
                        if let Some(mask_mode) = pending.mask_mode {
                            engine_arc.send_command(EngineCommand::SetMaskMode(mask_mode));
                        }
                        if let Some(curve) = pending.pressure_curve {
                            engine_arc.send_command(EngineCommand::SetGlobalPressureCurve(curve));
                        }
                        if let Some((straight, perspective)) = pending.rulers {
                            engine_arc.send_command(EngineCommand::SetRulers {
                                straight,
                                perspective,
                            });
                        }
                        if let Some(sym) = pending.symmetry_ruler {
                            engine_arc.send_command(EngineCommand::SetSymmetryRuler(sym));
                        }
                        if let Some((mode, radius)) = pending.stabilizer_mode {
                            engine_arc.send_command(EngineCommand::SetStabilizerMode {
                                mode,
                                pull_string_radius_px: radius,
                            });
                        }
                        if let Some(opts) = pending.cursor_pro_options {
                            engine_arc.send_command(EngineCommand::SetCursorProOptions(opts.into()));
                        }
                        if let Some(policy) = pending.policy {
                            engine_arc.send_command(EngineCommand::SetInteractionPolicy(policy));
                        }
                        if let Some(enabled) = pending.collab_points_enabled {
                            engine_arc.send_command(EngineCommand::SetCollabPointsEnabled(enabled));
                        }
                        for (hash, kind, is_png, width, height, data) in pending.brush_textures {
                            engine_arc.send_command(EngineCommand::UploadBrushTexture {
                                hash,
                                kind,
                                is_png,
                                width,
                                height,
                                data,
                            });
                        }
                    }
                    pending_viewport.map(|vp| (vp, VIEWPORT_APPLY_SEQ.load(Ordering::Acquire)))
                } else {
                    None
                };
                if let Some(((vp, vis), seq_at_install)) = pending_startup {
                    // The viewport replay needs RUNTIME itself: apply it only if no fresh
                    // `set_viewport` ran since the install (checked under VIEWPORT_APPLY_LOCK).
                    let _apply = VIEWPORT_APPLY_LOCK.lock();
                    if VIEWPORT_APPLY_SEQ.load(Ordering::Acquire) == seq_at_install {
                        let _ = set_viewport_serialized(vp, vis);
                    }
                }
                refresh_foreign_occluders(main_hwnd_raw as HWND);
                ENGINE_ACTIVE.store(true, Ordering::SeqCst);
                log_engine_line("Native engine active — signaling splash ready");
                mark_init_finished();
                let _ = app_handle_for_ready.emit(EVENT_READY, get_status());
                on_complete(true);

                // Probe WinTab / install Windows Ink hooks off the main UI thread AFTER splash
                // handoff is already unblocked!
                tablet_input::start_native_only_if_idle_async(main_window_bg, main_hwnd_raw);
            });

        if let Err(e) = spawn_res {
            let err = format!("Failed to spawn native engine init thread: {e}");
            record_init_error(&err);
            mark_init_finished();
            return Err(err);
        }
        Ok(())
    }

    pub fn shutdown() {
        SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
        crate::gpu_guard::disarm();
        ENGINE_ACTIVE.store(false, Ordering::SeqCst);
        PENDING_VRAM_BUDGET_BYTES.store(0, Ordering::Release);
        invalidate_cached_client_rect();
        FOREIGN_OCCLUDERS.write().clear();
        if let Ok(mut pending) = PENDING_STARTUP.lock() {
            *pending = PendingStartupCommands::default();
        }
        mark_init_finished();
        *STROKE_ACTIVE_FLAG.write() = None;
        crate::native_docs::detach_engine_documents();
        tablet_input::detach_engine_rings();

        let runtime = RUNTIME.lock().ok().and_then(|mut g| g.take());
        let Some(mut rt) = runtime else {
            return;
        };

        // 1. Stop WH_MOUSE_LL hook thread first so no more nav events are produced
        stop_mouse_hook_thread(rt.mouse_hook_thread.take());

        // 2. Remove main_hwnd lifecycle subclass
        if rt.main_hwnd != 0 {
            let hwnd = rt.main_hwnd as HWND;
            unsafe {
                if IsWindow(hwnd) != 0 {
                    let _ = RemoveWindowSubclass(
                        hwnd,
                        Some(lifecycle_subclass_proc),
                        LIFECYCLE_SUBCLASS_ID,
                    );
                }
            }
        }

        // 3. STRICT ORDER: Shut down and join ink-engine thread FIRST (drops wgpu::Surface &
        //    DXGI swapchain) BEFORE detaching and dropping DirectComposition visuals/device.
        *LIFECYCLE_NOTIFY_TX.write() = None;
        LIFECYCLE_PENDING_BITS.store(0, Ordering::SeqCst);
        rt.engine.shutdown();

        if let Some(ev_thread) = rt.event_thread.take() {
            let _ = ev_thread.join();
        }

        // 4. Detach visual content and drop DCompHost
        rt.dcomp.clear_content();
        drop(rt.dcomp);
        MAIN_HWND_RAW.store(0, Ordering::SeqCst);
    }

    pub fn is_active() -> bool {
        ENGINE_ACTIVE.load(Ordering::Acquire)
    }

    /// The render thread died (panic, or its event channel closed outside shutdown). Stop
    /// treating the engine as live so the mouse hook, Navigator and document IPCs fall back
    /// instead of waiting on a dead thread, log the cause, and tell the UI once.
    fn mark_engine_crashed(app_handle: &tauri::AppHandle, message: &str) {
        if SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
            return;
        }
        if !ENGINE_ACTIVE.swap(false, Ordering::SeqCst) {
            return;
        }
        *STROKE_ACTIVE_FLAG.write() = None;
        log_engine_line(&format!("FATAL: native render thread stopped: {message}"));
        // Nothing presents into the swapchain any more: detach it so DirectComposition stops
        // showing the last frozen frame (canvas + cursor) over the web UI.
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.dcomp.clear_content();
            }
        }
        let _ = app_handle.emit(EVENT_ENGINE_CRASHED, message.to_string());
    }

    pub fn is_stroke_active() -> bool {
        STROKE_ACTIVE_FLAG
            .read()
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
    }

    /// Synchronous engine-thread stroke barrier: flushes (or cancels) any active native stroke
    /// WITHOUT holding `RUNTIME` during wait so mid-stroke undo/layer edits never deadlock or race.
    pub fn barrier_flush_active_stroke(commit: bool) {
        let engine = RUNTIME
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|rt| Arc::clone(&rt.engine)));
        if let Some(engine) = engine {
            engine.barrier_flush_active_stroke(commit);
        }
    }

    pub fn set_viewport(viewport: ViewportRect, visible: bool) -> Result<(), String> {
        let _apply = VIEWPORT_APPLY_LOCK.lock();
        set_viewport_serialized(viewport, visible)
    }

    /// `set_viewport` body; callers must hold `VIEWPORT_APPLY_LOCK`.
    fn set_viewport_serialized(viewport: ViewportRect, visible: bool) -> Result<(), String> {
        let (main_hwnd, dcomp, engine, prev_effective_vp, prev_effective_visible) = {
            let mut guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_mut() else {
                if let Ok(mut pending) = PENDING_STARTUP.lock() {
                    pending.viewport = Some((viewport, visible));
                }
                return Ok(());
            };
            rt.last_viewport = viewport;
            rt.ui_visible = visible;
            // Bumped under RUNTIME, i.e. strictly ordered against the install's snapshot of
            // `PENDING_STARTUP`: a startup replay sampled before this point is now stale.
            VIEWPORT_APPLY_SEQ.fetch_add(1, Ordering::AcqRel);
            (
                rt.main_hwnd,
                Arc::clone(&rt.dcomp),
                Arc::clone(&rt.engine),
                rt.last_effective_viewport,
                rt.last_effective_visible,
            )
        };

        // Release RUNTIME before invoking Win32 (`GetClientRect`) / DirectComposition (`Commit`)
        // to eliminate any main-thread re-entrant deadlock with `lifecycle_subclass_proc`.
        let (clamped_vp, has_client_area) =
            clamp_viewport_to_client_rect(main_hwnd as HWND, viewport);
        let effective_visible =
            visible && !WINDOW_MINIMIZED.load(Ordering::Acquire) && has_client_area;
        // Stage DComp offset/clip update so it commits atomically on the render thread strictly
        // AFTER `queue.present()` (hiding commits immediately to avoid stale visual).
        let dcomp_changed = dcomp.stage_canvas_viewport(
            clamped_vp.x_px,
            clamped_vp.y_px,
            clamped_vp.width_px,
            clamped_vp.height_px,
            effective_visible,
        )?;
        let vp_changed = clamped_vp != prev_effective_vp;
        let vis_changed = effective_visible != prev_effective_visible;

        if !dcomp_changed && !vp_changed && !vis_changed {
            return Ok(());
        }

        if let Ok(mut guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_mut() {
                rt.last_effective_viewport = clamped_vp;
                rt.last_effective_visible = effective_visible;
            }
        }

        // `EngineHandle::send_command` updates `SharedHitTest` once synchronously.
        if vp_changed || dcomp_changed {
            engine.send_command(EngineCommand::SetViewport(clamped_vp));
        }
        if vis_changed || dcomp_changed {
            engine.send_command(EngineCommand::SetVisible(effective_visible));
        }
        Ok(())
    }

    /// Synchronizes DirectComposition clip/offset and schedules DX12 swapchain
    /// re-configuration + frontend viewport re-measurement after `main` transitions
    /// from hidden (`visible: false`) to visible/maximized.
    pub fn notify_window_shown() {
        let snapshot = RUNTIME.lock().ok().and_then(|guard| {
            guard.as_ref().map(|rt| {
                (
                    Arc::clone(&rt.dcomp),
                    Arc::clone(&rt.engine),
                    rt.main_window.clone(),
                    rt.last_viewport,
                    rt.ui_visible,
                    rt.main_hwnd,
                )
            })
        });
        let Some((dcomp, engine, main_window, last_viewport, ui_visible, main_hwnd)) = snapshot
        else {
            tablet_input::notify_window_activated();
            return;
        };

        let (clamped_vp, non_empty) =
            clamp_viewport_to_client_rect(main_hwnd as HWND, last_viewport);
        let vis = ui_visible && !WINDOW_MINIMIZED.load(Ordering::Acquire) && non_empty;
        if let Ok(mut guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_mut() {
                rt.last_effective_viewport = clamped_vp;
                rt.last_effective_visible = vis;
            }
        }
        dcomp.reassert_viewport();
        let _ = dcomp.stage_canvas_viewport(
            clamped_vp.x_px,
            clamped_vp.y_px,
            clamped_vp.width_px,
            clamped_vp.height_px,
            vis,
        );
        engine.send_command(EngineCommand::SetViewport(clamped_vp));
        engine.send_command(EngineCommand::SetVisible(vis));
        // Do NOT call `dcomp.commit()` ahead of `present()`: NotifySurfaceInvalidated triggers
        // swapchain reconfigure + render + present + atomic post-present DComp commit on the GPU thread.
        engine.send_command(EngineCommand::NotifySurfaceInvalidated);
        if !WINDOW_MINIMIZED.load(Ordering::Acquire) {
            tablet_input::notify_window_activated();
            focus_webview2_if_foreground(&main_window, main_hwnd);
        }
    }

    /// Re-asserts WinTab foreground overlap, WebView2 focus, and a lightweight repaint when an
    /// already-revealed main window is refocused programmatically (e.g. single-instance reopen).
    pub fn notify_window_activated() {
        let snapshot = RUNTIME.lock().ok().and_then(|guard| {
            guard.as_ref().map(|rt| {
                (
                    Arc::clone(&rt.engine),
                    rt.main_window.clone(),
                    rt.main_hwnd,
                )
            })
        });
        tablet_input::notify_window_activated();
        if let Some((engine, main_window, main_hwnd)) = snapshot {
            if !WINDOW_MINIMIZED.load(Ordering::Acquire) {
                focus_webview2_if_foreground(&main_window, main_hwnd);
                engine.send_command(EngineCommand::RequestRepaint);
            }
        }
    }

    pub fn set_occluded_rects(rects: Vec<UiRect>) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                // `EngineHandle::send_command` updates `SharedHitTest` once with zero Vec clone.
                rt.engine
                    .send_command(EngineCommand::SetOccludedRects(rects));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.occluded_rects = Some(rects);
            }
        }
    }

    pub fn set_document(width: u32, height: u32, show_checkerboard: bool) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::SetDocumentSize {
                    width,
                    height,
                    show_checkerboard,
                });
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.document = Some((width, height, show_checkerboard));
            }
        }
    }

    pub fn set_appearance(matte_rgba: [f32; 4], show_checkerboard: bool) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetMatteColor(matte_rgba));
                rt.engine
                    .send_command(EngineCommand::SetShowCheckerboard(show_checkerboard));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.appearance = Some((matte_rgba, show_checkerboard));
            }
        }
    }

    pub fn set_display_config(config: CompositorDisplayConfig) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetDisplayConfig(config));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.display_config = Some(config);
            }
        }
    }

    pub fn invalidate_compositor_cache() {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::InvalidateCompositorCache);
            }
        }
    }

    pub fn invalidate_document(doc_id: String) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::InvalidateDocument(doc_id));
            }
        }
    }

    /// Executes headless document-space GPU flattening on the running DX12 render thread
    /// without holding the global `RUNTIME` mutex while waiting for GPU completion.
    pub fn render_document_flattened(
        doc_id: Option<String>,
        options: FlattenOptions,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::RenderDocumentFlattened {
                doc_id,
                options,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(30))
            .map_err(|_| "Timed out waiting for GPU document flatten".to_string())?
    }

    /// Flattens a document that is not open in the document manager.
    pub fn render_snapshot_flattened(
        doc: std::sync::Arc<ink_engine::Document>,
        options: FlattenOptions,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::RenderSnapshotFlattened {
                doc,
                options,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(120))
            .map_err(|_| "Timed out waiting for GPU page flatten".to_string())?
    }

    /// Executes a GPU-accurate single-layer thumbnail render on the DX12 render thread.
    pub fn render_layer_thumbnail_gpu(
        doc_id: Option<String>,
        layer_id: String,
        max_dim: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::RenderLayerThumbnail {
                doc_id,
                layer_id,
                max_dim,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .map_err(|_| "Timed out waiting for GPU layer thumbnail".to_string())?
    }

    pub fn set_camera(camera: CameraState) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::SetCamera(camera));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.camera = Some(camera);
            }
        }
    }

    pub fn set_cursor(config: CursorConfig) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetCursorConfig(config));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.cursor_config = Some(config);
            }
        }
    }

    pub fn set_cursor_shape(shape: Option<ink_engine::CursorShape>) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetCursorShape(shape.map(Box::new)));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.cursor_shape = Some(shape);
            }
        }
    }

    pub fn set_brush(params: BrushParams) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetBrushParams(params));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.brush_params = Some(params);
            }
        }
    }

    pub fn set_full_brush(config: NativeBrushConfig) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetFullBrushConfig(Box::new(config)));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.full_brush = Some(config);
            }
        }
    }

    pub fn clean_dirty_brush(preset_key: Option<String>) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::CleanDirtyBrush(preset_key));
            }
        }
    }

    pub fn set_mask_mode(enabled: bool) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::SetMaskMode(enabled));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.mask_mode = Some(enabled);
            }
        }
    }

    pub fn render_brush_preview(
        brush: NativeBrushConfig,
        width: u32,
        height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::RenderBrushPreview {
                brush: Box::new(brush),
                width,
                height,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| "Timed out waiting for GPU brush preview".to_string())?
    }

    pub fn render_scratchpad_preview(
        brush: NativeBrushConfig,
        strokes: Vec<ScratchpadStrokeInput>,
        width: u32,
        height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::RenderScratchpadPreview {
                brush: Box::new(brush),
                strokes,
                width,
                height,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| "Timed out waiting for GPU scratchpad preview".to_string())?
    }

    pub fn set_pressure_curve(curve: GlobalPressureCurve) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetGlobalPressureCurve(curve));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.pressure_curve = Some(curve);
            }
        }
    }

    pub fn set_rulers(
        straight: Option<StraightRulerConfig>,
        perspective: Option<PerspectiveRulerConfig>,
    ) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::SetRulers {
                    straight,
                    perspective,
                });
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.rulers = Some((straight, perspective));
            }
        }
    }

    pub fn set_symmetry_ruler(config: Option<SymmetryRulerConfig>) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetSymmetryRuler(config));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.symmetry_ruler = Some(config);
            }
        }
    }

    pub fn set_stabilizer_mode(mode: StabilizerMode, pull_string_radius_px: f32) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::SetStabilizerMode {
                    mode,
                    pull_string_radius_px,
                });
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.stabilizer_mode = Some((mode, pull_string_radius_px));
            }
        }
    }

    pub fn set_cursor_pro_options(options: CursorProConfig) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetCursorProOptions(options.into()));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.cursor_pro_options = Some(options);
            }
        }
    }

    pub fn upload_brush_texture(
        hash: String,
        kind: BrushTextureKind,
        is_png: bool,
        width: u32,
        height: u32,
        data: Vec<u8>,
    ) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::UploadBrushTexture {
                    hash,
                    kind,
                    is_png,
                    width,
                    height,
                    data,
                });
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                if pending.brush_textures.len() < 64 {
                    pending
                        .brush_textures
                        .push((hash, kind, is_png, width, height, data));
                }
            }
        }
    }

    pub fn set_policy(policy: InteractionPolicy) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                // `EngineHandle::send_command` updates `SharedHitTest` once synchronously.
                rt.engine
                    .send_command(EngineCommand::SetInteractionPolicy(policy));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.policy = Some(policy);
            }
        }
    }

    pub fn set_collab_points_enabled(enabled: bool) {
        ink_engine::collab::set_tile_capture_enabled(enabled);
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetCollabPointsEnabled(enabled));
            } else if let Ok(mut pending) = PENDING_STARTUP.lock() {
                pending.collab_points_enabled = Some(enabled);
            }
        }
    }

    pub fn clear_canvas() {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::ClearCanvas);
            }
        }
    }

    pub fn sync_active_document() {
        // Every native document mutation path funnels through here: journal its pixels.
        crate::raster_journal::notify_history_changed();
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::SyncActiveDocument);
            }
        }
    }

    pub fn set_vram_budget(budget_bytes: u64) {
        PENDING_VRAM_BUDGET_BYTES.store(budget_bytes, Ordering::Release);
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::SetVramBudget(budget_bytes));
            }
        }
    }

    pub fn flush_gpu_pool() {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::FlushGpuPool);
            }
        }
    }

    pub fn gpu_pool_stats() -> GpuPoolStats {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                return rt.engine.gpu_pool_stats();
            }
        }
        GpuPoolStats::default()
    }

    pub fn get_diagnostics() -> EngineDiagnostics {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                let mut diag = rt.engine.diagnostics();
                diag.composition_mode = rt.composition_mode.clone();
                return diag;
            }
        }
        EngineDiagnostics::default()
    }

    pub fn retouch_session() -> Arc<Mutex<RetouchSession>> {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                return rt.engine.retouch_session();
            }
        }
        Arc::clone(&FALLBACK_RETOUCH_SESSION)
    }

    pub fn liquify_begin(
        multi_layer: bool,
        layer_ids: Option<Vec<String>>,
    ) -> Result<Vec<String>, String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::LiquifyBegin {
                multi_layer,
                layer_ids,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .map_err(|_| "Timed out waiting for LiquifyBegin".to_string())?
    }

    pub fn liquify_step(step: LiquifyStepParams) -> Result<RectI32, String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine
                .send_command(EngineCommand::LiquifyStep { step, reply: tx });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .map_err(|_| "Timed out waiting for LiquifyStep".to_string())?
    }

    pub fn liquify_commit() -> Result<(Vec<String>, RectI32), String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine
                .send_command(EngineCommand::LiquifyCommit { reply: tx });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(20))
            .map_err(|_| "Timed out waiting for LiquifyCommit".to_string())?
    }

    pub fn liquify_cancel() {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::LiquifyCancel);
            }
        }
    }

    pub fn transform_begin(
        mode: TransformMode,
        layer_ids: Option<Vec<String>>,
        ignore_selection: bool,
    ) -> Result<TransformSessionSnapshot, String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::TransformBegin {
                mode,
                layer_ids,
                ignore_selection,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(15))
            .map_err(|_| "Timed out waiting for TransformBegin".to_string())?
    }

    pub fn transform_update(
        payload: TransformUpdatePayload,
    ) -> Result<TransformSessionSnapshot, String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine
                .send_command(EngineCommand::TransformUpdate { payload, reply: tx });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .map_err(|_| "Timed out waiting for TransformUpdate".to_string())?
    }

    pub fn transform_switch_mode(
        next_mode: TransformMode,
    ) -> Result<TransformSessionSnapshot, String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine.send_command(EngineCommand::TransformSwitchMode {
                next_mode,
                reply: tx,
            });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(15))
            .map_err(|_| "Timed out waiting for TransformSwitchMode".to_string())?
    }

    pub fn transform_commit() -> Result<TransformCommitResult, String> {
        let rx = {
            let guard = RUNTIME
                .lock()
                .map_err(|_| "Native engine runtime lock poisoned".to_string())?;
            let Some(rt) = guard.as_ref() else {
                return Err("Native DX12 engine is not active".to_string());
            };
            let (tx, rx) = crossbeam_channel::bounded(1);
            rt.engine
                .send_command(EngineCommand::TransformCommit { reply: tx });
            rx
        };
        rx.recv_timeout(std::time::Duration::from_secs(20))
            .map_err(|_| "Timed out waiting for TransformCommit".to_string())?
    }

    pub fn transform_cancel() {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::TransformCancel);
            }
        }
    }

    pub fn set_tool_preview_rgba8(
        rect: RectI32,
        rgba: Vec<u8>,
        opacity: f32,
        replaced_layer_id: Option<String>,
    ) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::SetToolPreviewRgba8 {
                    rect,
                    rgba,
                    opacity,
                    replaced_layer_id,
                });
            }
        }
    }

    pub fn clear_tool_preview() {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::ClearToolPreview);
            }
        }
    }

    pub fn remote_stroke_start(params: RemoteStrokeStartParams) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::RemoteStrokeStart(params));
            }
        }
    }

    pub fn remote_stroke_chunk(
        peer_id: String,
        stroke_id: String,
        points: Vec<RemoteStrokePoint>,
    ) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::RemoteStrokeChunk {
                    peer_id,
                    stroke_id,
                    points,
                });
            }
        }
    }

    pub fn remote_stroke_finish(peer_id: String, stroke_id: String) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::RemoteStrokeFinish { peer_id, stroke_id });
            }
        }
    }

    pub fn remote_stroke_dispose(peer_id: String, stroke_id: String) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::RemoteStrokeDispose {
                    peer_id,
                    stroke_id,
                });
            }
        }
    }

    pub fn remote_peer_dispose(peer_id: String) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::RemotePeerDispose { peer_id });
            }
        }
    }

    /// Drops the drafts of strokes whose committed tiles were just applied and re-syncs the
    /// document, in one engine step (replaces `sync_active_document` for that batch).
    pub fn remote_strokes_handoff(strokes: Vec<(String, String)>) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::RemoteStrokesHandoff { strokes });
            }
        }
    }

    pub fn remote_layer_dispose(layer_id: String) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine
                    .send_command(EngineCommand::RemoteLayerDispose { layer_id });
            }
        }
    }

    pub fn remote_drafts_clear() {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::RemoteDraftsClear);
            }
        }
    }

    /// Phase 2 Hard Cutover: raw-pointer vector stroke forwarders. The engine owns the
    /// in-flight stroke state and uses its live `CameraState` for canvas→doc conversion.
    pub fn vector_stroke_begin(
        doc_id: String,
        layer_id: String,
        temp_id: String,
        style: ink_engine::vector::ActiveVectorToolStyle,
        sample: ink_engine::vector::RawPointerSample,
    ) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::Njn(NjnCommand::VectorStrokeBegin {
                    doc_id,
                    layer_id,
                    temp_id,
                    style,
                    sample,
                }));
            }
        }
    }

    pub fn vector_stroke_push_points(
        doc_id: String,
        layer_id: String,
        temp_id: String,
        samples: Vec<ink_engine::vector::RawPointerSample>,
    ) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::Njn(NjnCommand::VectorStrokePushPoints {
                    doc_id,
                    layer_id,
                    temp_id,
                    samples,
                }));
            }
        }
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

    pub fn vector_stroke_cancel(
        doc_id: String,
        layer_id: String,
        temp_id: String,
    ) {
        if let Ok(guard) = RUNTIME.lock() {
            if let Some(rt) = guard.as_ref() {
                rt.engine.send_command(EngineCommand::Njn(NjnCommand::VectorStrokeCancel {
                    doc_id,
                    layer_id,
                    temp_id,
                }));
            }
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
mod win_host {
    use super::*;
    pub fn init_for_main_window<F>(
        _app_handle: tauri::AppHandle,
        _main_window: &tauri::WebviewWindow,
        _gpu_preferences: GpuInitPreferences,
        _initial_vram_budget_bytes: u64,
        on_complete: F,
    ) -> Result<(), String>
    where
        F: FnOnce(bool) + Send + 'static,
    {
        mark_init_finished();
        on_complete(false);
        Ok(())
    }
    pub fn shutdown() {}
    pub fn is_active() -> bool {
        false
    }
    pub fn is_stroke_active() -> bool {
        false
    }
    pub fn barrier_flush_active_stroke(_commit: bool) {}
    pub fn set_viewport(_viewport: ViewportRect, _visible: bool) -> Result<(), String> {
        Ok(())
    }
    pub fn notify_window_shown() {}
    pub fn notify_window_activated() {}
    pub fn set_occluded_rects(_rects: Vec<UiRect>) {}
    pub fn set_document(_width: u32, _height: u32, _show_checkerboard: bool) {}
    pub fn set_appearance(_matte_rgba: [f32; 4], _show_checkerboard: bool) {}
    pub fn set_display_config(_config: CompositorDisplayConfig) {}
    pub fn invalidate_compositor_cache() {}
    pub fn invalidate_document(_doc_id: String) {}
    pub fn render_document_flattened(
        _doc_id: Option<String>,
        _options: FlattenOptions,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn render_snapshot_flattened(
        _doc: std::sync::Arc<ink_engine::Document>,
        _options: FlattenOptions,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn render_layer_thumbnail_gpu(
        _doc_id: Option<String>,
        _layer_id: String,
        _max_dim: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn set_camera(_camera: CameraState) {}
    pub fn set_cursor(_config: CursorConfig) {}
    pub fn set_cursor_shape(_shape: Option<ink_engine::CursorShape>) {}
    pub fn set_brush(_params: BrushParams) {}
    pub fn set_full_brush(_config: NativeBrushConfig) {}
    pub fn clean_dirty_brush(_preset_key: Option<String>) {}
    pub fn set_mask_mode(_enabled: bool) {}
    pub fn render_brush_preview(
        _brush: NativeBrushConfig,
        _width: u32,
        _height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn render_scratchpad_preview(
        _brush: NativeBrushConfig,
        _strokes: Vec<ScratchpadStrokeInput>,
        _width: u32,
        _height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn set_pressure_curve(_curve: GlobalPressureCurve) {}
    pub fn set_rulers(
        _straight: Option<StraightRulerConfig>,
        _perspective: Option<PerspectiveRulerConfig>,
    ) {
    }
    pub fn set_symmetry_ruler(_config: Option<SymmetryRulerConfig>) {}
    pub fn set_stabilizer_mode(_mode: StabilizerMode, _pull_string_radius_px: f32) {}
    pub fn set_cursor_pro_options(_options: CursorProConfig) {}
    pub fn upload_brush_texture(
        _hash: String,
        _kind: BrushTextureKind,
        _is_png: bool,
        _width: u32,
        _height: u32,
        _data: Vec<u8>,
    ) {
    }
    pub fn set_policy(_policy: InteractionPolicy) {}
    pub fn set_collab_points_enabled(enabled: bool) {
        ink_engine::collab::set_tile_capture_enabled(enabled);
    }
    pub fn clear_canvas() {}
    pub fn sync_active_document() {
        crate::raster_journal::notify_history_changed();
    }
    pub fn set_vram_budget(_budget_bytes: u64) {}
    pub fn flush_gpu_pool() {}
    pub fn gpu_pool_stats() -> GpuPoolStats {
        GpuPoolStats::default()
    }
    pub fn get_diagnostics() -> EngineDiagnostics {
        EngineDiagnostics::default()
    }
    pub fn retouch_session() -> Arc<Mutex<RetouchSession>> {
        Arc::clone(&FALLBACK_RETOUCH_SESSION)
    }
    pub fn liquify_begin(
        _multi_layer: bool,
        _layer_ids: Option<Vec<String>>,
    ) -> Result<Vec<String>, String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn liquify_step(_step: LiquifyStepParams) -> Result<RectI32, String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn liquify_commit() -> Result<(Vec<String>, RectI32), String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn liquify_cancel() {}
    pub fn transform_begin(
        _mode: TransformMode,
        _layer_ids: Option<Vec<String>>,
        _ignore_selection: bool,
    ) -> Result<TransformSessionSnapshot, String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn transform_update(
        _payload: TransformUpdatePayload,
    ) -> Result<TransformSessionSnapshot, String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn transform_switch_mode(
        _next_mode: TransformMode,
    ) -> Result<TransformSessionSnapshot, String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn transform_commit() -> Result<TransformCommitResult, String> {
        Err("Native DX12 engine is not supported on this OS".to_string())
    }
    pub fn transform_cancel() {}
    pub fn set_tool_preview_rgba8(
        _rect: RectI32,
        _rgba: Vec<u8>,
        _opacity: f32,
        _replaced_layer_id: Option<String>,
    ) {
    }
    pub fn clear_tool_preview() {}
    pub fn remote_stroke_start(_params: RemoteStrokeStartParams) {}
    pub fn remote_stroke_chunk(
        _peer_id: String,
        _stroke_id: String,
        _points: Vec<RemoteStrokePoint>,
    ) {
    }
    pub fn remote_stroke_finish(_peer_id: String, _stroke_id: String) {}
    pub fn remote_stroke_dispose(_peer_id: String, _stroke_id: String) {}
    pub fn remote_peer_dispose(_peer_id: String) {}
    pub fn remote_strokes_handoff(_strokes: Vec<(String, String)>) {}
    pub fn remote_layer_dispose(_layer_id: String) {}
    pub fn remote_drafts_clear() {}
    pub fn vector_stroke_begin(
        _doc_id: String,
        _layer_id: String,
        _temp_id: String,
        _style: ink_engine::vector::ActiveVectorToolStyle,
        _sample: ink_engine::vector::RawPointerSample,
    ) {
    }
    pub fn vector_stroke_push_points(
        _doc_id: String,
        _layer_id: String,
        _temp_id: String,
        _samples: Vec<ink_engine::vector::RawPointerSample>,
    ) {
    }
    pub fn vector_stroke_end(
        _doc_id: String,
        _layer_id: String,
        _temp_id: String,
        _defer_to_host: bool,
    ) -> Option<ink_engine::vector::VectorStrokeEndResult> {
        None
    }
    pub fn vector_stroke_cancel(
        _doc_id: String,
        _layer_id: String,
        _temp_id: String,
    ) {
    }
}

#[cfg(target_os = "windows")]
pub use win_host::start_gpu_early;
#[cfg(not(any(target_os = "linux", target_os = "android")))]
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
#[allow(unused_imports)]
pub use win_host::{
    barrier_flush_active_stroke, clean_dirty_brush, clear_canvas, clear_tool_preview,
    flush_gpu_pool, get_diagnostics, gpu_pool_stats, init_for_main_window,
    invalidate_compositor_cache, invalidate_document, is_active, is_stroke_active, liquify_begin, liquify_cancel,
    liquify_commit, liquify_step, notify_window_activated, notify_window_shown,
    remote_drafts_clear, remote_layer_dispose, remote_strokes_handoff,
    remote_peer_dispose,
    remote_stroke_chunk, remote_stroke_dispose, remote_stroke_finish, remote_stroke_start,
    render_brush_preview, render_document_flattened, render_layer_thumbnail_gpu,
    render_scratchpad_preview, render_snapshot_flattened, retouch_session, set_appearance, set_brush, set_camera,
    set_collab_points_enabled, set_cursor, set_cursor_pro_options, set_cursor_shape,
    set_display_config, set_document, set_full_brush, set_mask_mode, set_occluded_rects,
    set_policy, set_pressure_curve, set_rulers, set_stabilizer_mode, set_symmetry_ruler,
    set_tool_preview_rgba8, set_viewport, set_vram_budget, shutdown, sync_active_document,
    transform_begin, transform_cancel, transform_commit, transform_switch_mode, transform_update,
    upload_brush_texture, vector_stroke_begin, vector_stroke_cancel, vector_stroke_end,
    vector_stroke_push_points,
};

#[cfg(target_os = "linux")]
#[path = "linux_host/mod.rs"]
mod linux_host;

#[cfg(target_os = "macos")]
#[path = "macos_host/mod.rs"]
mod macos_host;

#[cfg(target_os = "macos")]
#[allow(unused_imports)]
pub use macos_host::{
    barrier_flush_active_stroke, clean_dirty_brush, clear_canvas, clear_tool_preview,
    flush_gpu_pool, get_diagnostics, gpu_pool_stats, init_for_main_window,
    invalidate_compositor_cache, invalidate_document, is_active, is_stroke_active, liquify_begin, liquify_cancel,
    liquify_commit, liquify_step, notify_window_activated, notify_window_deactivated,
    notify_window_resized, notify_window_shown,
    remote_drafts_clear, remote_layer_dispose, remote_strokes_handoff,
    remote_peer_dispose,
    remote_stroke_chunk, remote_stroke_dispose, remote_stroke_finish, remote_stroke_start,
    render_brush_preview, render_document_flattened, render_layer_thumbnail_gpu,
    render_scratchpad_preview, render_snapshot_flattened, retouch_session, set_appearance, set_brush, set_camera,
    set_collab_points_enabled, set_cursor, set_cursor_pro_options, set_cursor_shape,
    set_display_config, set_document, set_full_brush, set_mask_mode, set_occluded_rects,
    set_policy, set_pressure_curve, set_rulers, set_stabilizer_mode, set_symmetry_ruler,
    set_tool_preview_rgba8, set_viewport, set_vram_budget, shutdown, sync_active_document,
    transform_begin, transform_cancel, transform_commit, transform_switch_mode, transform_update,
    upload_brush_texture,
};

#[cfg(all(test, not(target_os = "linux")))]
#[allow(dead_code)]
#[path = "linux_host/geometry.rs"]
mod linux_host_geometry_tests;

#[cfg(all(test, not(target_os = "linux")))]
#[allow(dead_code)]
#[path = "linux_host/webkit.rs"]
mod linux_host_webkit_tests;

#[cfg(target_os = "linux")]
pub use linux_host::webkit::prepare_environment as prepare_linux_webkit_environment;

#[cfg(target_os = "linux")]
pub use linux_host::capture::capture_app_window as capture_linux_app_window;

#[cfg(target_os = "linux")]
#[allow(unused_imports)]
pub use linux_host::{
    barrier_flush_active_stroke, clean_dirty_brush, clear_canvas, clear_tool_preview,
    flush_gpu_pool, get_diagnostics, gpu_pool_stats, init_for_main_window,
    invalidate_compositor_cache, invalidate_document, is_active, is_stroke_active, liquify_begin, liquify_cancel,
    liquify_commit, liquify_step, notify_window_activated, notify_window_shown,
    remote_drafts_clear, remote_layer_dispose, remote_strokes_handoff,
    remote_peer_dispose,
    remote_stroke_chunk, remote_stroke_dispose, remote_stroke_finish, remote_stroke_start,
    render_brush_preview, render_document_flattened, render_layer_thumbnail_gpu,
    render_scratchpad_preview, render_snapshot_flattened, retouch_session, set_appearance, set_brush, set_camera,
    set_collab_points_enabled, set_cursor, set_cursor_pro_options, set_cursor_shape,
    set_display_config, set_document, set_full_brush, set_mask_mode, set_occluded_rects,
    set_policy, set_pressure_curve, set_rulers, set_stabilizer_mode, set_symmetry_ruler,
    set_tool_preview_rgba8, set_viewport, set_vram_budget, shutdown, sync_active_document,
    transform_begin, transform_cancel, transform_commit, transform_switch_mode, transform_update,
    upload_brush_texture, vector_stroke_begin, vector_stroke_cancel, vector_stroke_end,
    vector_stroke_push_points,
};

#[cfg(target_os = "android")]
#[path = "android_host/mod.rs"]
mod android_host;

#[cfg(target_os = "android")]
#[allow(unused_imports)]
pub use android_host::{
    barrier_flush_active_stroke, clean_dirty_brush, clear_canvas, clear_tool_preview,
    current_sample_twist, cutout_origin_phys, ANDROID_WININK_PRODUCER,
    flush_gpu_pool, get_diagnostics, gpu_pool_stats, init_for_main_window,
    invalidate_compositor_cache, invalidate_document, is_active, is_stroke_active, liquify_begin, liquify_cancel,
    liquify_commit, liquify_step, notify_window_activated, notify_window_shown,
    remote_drafts_clear, remote_layer_dispose, remote_strokes_handoff,
    remote_peer_dispose,
    remote_stroke_chunk, remote_stroke_dispose, remote_stroke_finish, remote_stroke_start,
    render_brush_preview, render_document_flattened, render_layer_thumbnail_gpu,
    render_scratchpad_preview, retouch_session, set_appearance, set_brush, set_camera,
    set_collab_points_enabled, set_cursor, set_cursor_pro_options, set_cursor_shape,
    set_display_config, set_document, set_full_brush, set_mask_mode, set_occluded_rects,
    set_policy, set_pressure_curve, set_rulers, set_stabilizer_mode, set_symmetry_ruler,
    set_tool_preview_rgba8, set_stylus_only, set_viewport, set_vram_budget, shutdown,
    sync_active_document,
    transform_begin, transform_cancel, transform_commit, transform_switch_mode, transform_update,
    upload_brush_texture, vector_stroke_begin, vector_stroke_cancel, vector_stroke_end,
    vector_stroke_push_points,
};

/// `tauri.linux.conf.json` is merged over `tauri.conf.json` as an RFC 7396 merge patch, which
/// replaces arrays whole: it must carry full copies of both windows. Runs on every OS.
#[cfg(test)]
mod macos_config_tests {
    use serde_json::Value;

    #[test]
    fn macos_config_keeps_both_windows_and_makes_only_main_transparent() {
        let base: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mac: Value = serde_json::from_str(include_str!("../tauri.macos.conf.json")).unwrap();
        let base_windows = base["app"]["windows"].as_array().unwrap();
        let mac_windows = mac["app"]["windows"].as_array().unwrap();
        assert_eq!(base_windows.len(), mac_windows.len());
        for (b, m) in base_windows.iter().zip(mac_windows) {
            let (b, m) = (b.as_object().unwrap(), m.as_object().unwrap());
            // The platform file replaces the whole array: every shared setting must be copied.
            for (k, v) in b.iter().filter(|(k, _)| *k != "additionalBrowserArgs" && *k != "transparent") {
                assert_eq!(m.get(k), Some(v), "window {:?} key {k}", b["label"]);
            }
            assert_eq!(m.len(), b.len() - usize::from(b.contains_key("additionalBrowserArgs")));
            assert_eq!(m["transparent"], Value::Bool(b["label"] == "main"));
        }
        // Cargo enables `tauri/macos-private-api`, and tauri-build wants the config to agree.
        assert_eq!(base["app"]["macOSPrivateApi"], Value::Bool(true));
    }
}

#[cfg(test)]
mod linux_config_tests {
    use serde_json::Value;

    fn merge_patch(target: &mut Value, patch: &Value) {
        match (target, patch) {
            (Value::Object(t), Value::Object(p)) => {
                for (k, v) in p {
                    if v.is_null() {
                        t.remove(k);
                    } else {
                        merge_patch(t.entry(k.clone()).or_insert(Value::Null), v);
                    }
                }
            }
            (t, p) => *t = p.clone(),
        }
    }

    fn windows(cfg: &Value) -> Vec<Value> {
        cfg["app"]["windows"].as_array().cloned().unwrap_or_default()
    }

    #[test]
    fn linux_config_keeps_both_windows_and_makes_only_main_transparent() {
        let base: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let linux: Value = serde_json::from_str(include_str!("../tauri.linux.conf.json")).unwrap();
        let mut merged = base.clone();
        merge_patch(&mut merged, &linux);

        // The shared config never turns transparency on (Windows composes through DComp).
        assert!(windows(&base).iter().all(|w| w["transparent"] == Value::Bool(false)));

        let merged_windows = windows(&merged);
        let labels: Vec<&str> = merged_windows.iter().filter_map(|w| w["label"].as_str()).collect();
        assert_eq!(labels, ["splash", "main"]);
        for (b, m) in windows(&base).iter().zip(&merged_windows) {
            let (b, m) = (b.as_object().unwrap(), m.as_object().unwrap());
            assert!(!m.contains_key("additionalBrowserArgs"), "WebView2-only flags leak to Linux");
            // Every other setting is a faithful copy, so edits to the shared config are noticed.
            for (k, v) in b {
                if k == "additionalBrowserArgs" || k == "transparent" {
                    continue;
                }
                assert_eq!(m.get(k), Some(v), "window {:?} key {k}", b["label"]);
            }
            assert_eq!(m.len(), b.len() - usize::from(b.contains_key("additionalBrowserArgs")));
        }
        assert_eq!(merged_windows[0]["transparent"], Value::Bool(false), "splash stays opaque");
        assert_eq!(merged_windows[1]["transparent"], Value::Bool(true), "main shows the canvas below");
        // Everything outside the windows is untouched.
        assert_eq!(merged["app"]["security"], base["app"]["security"]);
    }

    /// Linux keys of `bundle`; every other `bundle` key must come through from the base config.
    const LINUX_BUNDLE_KEYS: [&str; 4] = ["targets", "category", "fileAssociations", "linux"];
    const PROJECT_MIME: &str = "application/x-inkstudio-project";
    const BRUSH_MIME: &str = "application/x-inkstudio-brush";
    const COMIC_MIME: &str = "application/x-inkstudio-comic";

    fn configs() -> (Value, Value) {
        let base: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let linux: Value = serde_json::from_str(include_str!("../tauri.linux.conf.json")).unwrap();
        let mut merged = base.clone();
        merge_patch(&mut merged, &linux);
        (base, merged)
    }

    fn src_tauri_file(rel: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(rel);
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
    }

    #[test]
    fn linux_bundle_keeps_shared_settings_and_adds_packages() {
        let (base, merged) = configs();
        let (b, m) = (base["bundle"].as_object().unwrap(), merged["bundle"].as_object().unwrap());
        for (k, v) in b {
            if !LINUX_BUNDLE_KEYS.contains(&k.as_str()) {
                assert_eq!(m.get(k), Some(v), "bundle key {k}");
            }
        }
        assert_eq!(m.len(), b.len() + LINUX_BUNDLE_KEYS.iter().filter(|k| !b.contains_key(**k)).count());

        assert_eq!(m["targets"], serde_json::json!(["deb", "rpm", "appimage"]));
        // Bundler name of the freedesktop `Categories=Graphics;` (plain "Graphics" is rejected).
        assert_eq!(m["category"], "GraphicsAndDesign");
        assert_eq!(m["linux"]["appimage"]["bundleMediaFramework"], Value::Bool(false));

        let deb = &m["linux"]["deb"];
        let deb_depends: Vec<&str> = deb["depends"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        // WebKitGTK WebRTC (P2P collab) needs libnice + the "bad" plugins; Vulkan for the engine.
        for dep in ["libwebkit2gtk-4.1-0", "libvulkan1", "xdg-desktop-portal", "gstreamer1.0-plugins-bad", "gstreamer1.0-nice"] {
            assert!(deb_depends.contains(&dep), "deb depends on {dep}");
        }
        assert_eq!(deb["recommends"], serde_json::json!(["ffmpeg"]));
        let rpm = &m["linux"]["rpm"];
        let rpm_depends: Vec<&str> = rpm["depends"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        for dep in ["webkit2gtk4.1", "vulkan-loader", "xdg-desktop-portal", "gstreamer1-plugins-bad-free", "libnice-gstreamer1"] {
            assert!(rpm_depends.contains(&dep), "rpm depends on {dep}");
        }
        // Both packages share the `.desktop` template and the shared-mime-info file.
        for pkg in [deb, rpm] {
            assert_eq!(pkg["desktopTemplate"], "linux/ink-studio.desktop.hbs");
            assert_eq!(pkg["files"], serde_json::json!({ "/usr/share/mime/packages/ink-studio.xml": "linux/ink-studio-mime.xml" }));
        }
    }

    #[test]
    fn linux_file_associations_copy_the_shared_ones_and_add_mime_types() {
        let (base, merged) = configs();
        let base_assoc = base["bundle"]["fileAssociations"].as_array().unwrap();
        let linux_assoc = merged["bundle"]["fileAssociations"].as_array().unwrap();
        assert_eq!(linux_assoc.len(), base_assoc.len());
        for (b, l) in base_assoc.iter().zip(linux_assoc) {
            let mut without_mime = l.as_object().unwrap().clone();
            assert!(without_mime.remove("mimeType").is_some(), "{l} has a mimeType");
            assert_eq!(&Value::Object(without_mime), b, "faithful copy of the shared association");
        }
        let mimes: Vec<(&str, &str)> = linux_assoc
            .iter()
            .map(|a| (a["ext"][0].as_str().unwrap(), a["mimeType"].as_str().unwrap()))
            .collect();
        assert_eq!(mimes, [("ink", PROJECT_MIME), ("inkb", BRUSH_MIME), ("inkproj", COMIC_MIME)]);

        // shared-mime-info maps the extensions to the same types (else `MimeType=` matches nothing).
        let xml = src_tauri_file("linux/ink-studio-mime.xml");
        for (ext, mime) in mimes {
            let start = xml.find(&format!("<mime-type type=\"{mime}\">")).unwrap_or_else(|| panic!("{mime} in mime xml"));
            let end = start + xml[start..].find("</mime-type>").unwrap();
            assert!(xml[start..end].contains(&format!("<glob pattern=\"*.{ext}\"/>")), "*.{ext} -> {mime}");
        }
    }

    #[test]
    fn linux_desktop_template_passes_urls_and_registers_the_scheme() {
        let template = src_tauri_file("linux/ink-studio.desktop.hbs");
        let lines: Vec<&str> = template.lines().map(str::trim_end).collect();
        assert_eq!(lines.first(), Some(&"[Desktop Entry]"));
        // `%U`: deep links arrive as URLs and files as paths, all in one process (single instance).
        assert!(lines.contains(&"Exec={{exec}} %U"));
        // The bundler joins the file-association types with `;` and no trailing `;`.
        let scheme = crate::deep_link::LINUX_SCHEME_MIME;
        assert!(lines.contains(&format!("MimeType={{{{#if mime_type}}}}{{{{mime_type}}}};{{{{/if}}}}{scheme};").as_str()));
        for key in ["Name={{name}}", "Icon={{icon}}", "Type=Application", "Terminal=false", "Categories={{categories}}"] {
            assert!(lines.contains(&key), "{key}");
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::win_host::should_trigger_nav_missed_release;

    #[test]
    fn test_swallowed_nav_button_missed_release_never_kills_active_pan_at_50ms() {
        // When WH_MOUSE_LL swallows WM_LBUTTONDOWN / WM_MBUTTONDOWN, Windows leaves
        // GetAsyncKeyState == 0 (vk_down = false) throughout the drag. Must NEVER falsely
        // abort the pan at > 50 ms!
        let mut saw_vk_down = false;
        assert!(!should_trigger_nav_missed_release(10.0, false, &mut saw_vk_down));
        assert!(!should_trigger_nav_missed_release(60.0, false, &mut saw_vk_down));
        assert!(!should_trigger_nav_missed_release(500.0, false, &mut saw_vk_down));
        assert!(!saw_vk_down);

        // If the OS DOES report vk_down == true during the gesture and later drops to false
        // after 50 ms (genuine missed release), missed_release triggers cleanly.
        assert!(!should_trigger_nav_missed_release(20.0, true, &mut saw_vk_down));
        assert!(saw_vk_down);
        assert!(!should_trigger_nav_missed_release(30.0, false, &mut saw_vk_down));
        assert!(should_trigger_nav_missed_release(65.0, false, &mut saw_vk_down));
    }
}
