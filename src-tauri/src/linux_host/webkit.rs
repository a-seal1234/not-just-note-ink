//! WebKitGTK environment and settings for the main window.

/// How `prepare_environment` configures WebKitGTK's DMA-BUF renderer before any web view exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DmabufPolicy {
    /// Leave WebKitGTK's default DMA-BUF hardware renderer untouched (or honour user env vars).
    Default,
    /// Set `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1` (WebKitGTK 2.44+): keeps
    /// `AcceleratedBackingStoreDMABuf` active over shared memory so NVIDIA/Wayland avoids GPU
    /// DMA-BUF/GBM faults without triggering the `WEBKIT_DISABLE_DMABUF_RENDERER=1` transparent
    /// webview ghosting / uncleared-shadow / null-backing-store regressions on modern WebKitGTK
    /// (2.46–2.54+, e.g. Arch / CachyOS).
    ForceShm,
    /// Set `WEBKIT_DISABLE_DMABUF_RENDERER=1` on older WebKitGTK (< 2.44, e.g. Ubuntu 22.04)
    /// where `WEBKIT_DMABUF_RENDERER_FORCE_SHM` is not supported.
    Disable,
}

/// Returns `true` when the runtime WebKitGTK version supports `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1`
/// (2.44+).
pub fn supports_dmabuf_force_shm(version: Option<(u32, u32, u32)>) -> bool {
    matches!(version, Some((major, minor, _)) if major > 2 || (major == 2 && minor >= 44))
}

/// Decides how to guard WebKitGTK's DMA-BUF renderer before any web view exists.
/// The hardware DMA-BUF renderer shows blank, frozen or flickering windows on NVIDIA's proprietary
/// driver in a Wayland session (native Wayland and XWayland alike), and after a crash at GPU start-up (the CPU fallback launch) it is not worth the
/// risk either. `setting_disables` is the Performance setting (`webkitDmabuf: "disable"`). Any
/// value the user set in `WEBKIT_DISABLE_DMABUF_RENDERER` or `WEBKIT_DMABUF_RENDERER_FORCE_SHM`
/// is always kept.
pub fn choose_dmabuf_policy(
    user_disable_env: Option<&str>,
    user_force_shm_env: Option<&str>,
    setting_disables: bool,
    nvidia_driver: bool,
    wayland_session: bool,
    gpu_crash_fallback: bool,
    webkit_version: Option<(u32, u32, u32)>,
) -> DmabufPolicy {
    if user_disable_env.is_some() || user_force_shm_env.is_some() {
        return DmabufPolicy::Default;
    }
    let needs_guard = setting_disables || (nvidia_driver && wayland_session) || gpu_crash_fallback;
    if !needs_guard {
        return DmabufPolicy::Default;
    }
    if supports_dmabuf_force_shm(webkit_version) {
        DmabufPolicy::ForceShm
    } else {
        DmabufPolicy::Disable
    }
}

/// `WAYLAND_DISPLAY` set (or `XDG_SESSION_TYPE=wayland`): a Wayland compositor shows the window.
/// `GDK_BACKEND` does not matter. The AppImage's GTK hook always exports `GDK_BACKEND=x11`, which
/// only moves the window to XWayland; the same compositor and driver still present its buffers.
pub fn is_wayland_session(wayland_display: Option<&str>, session_type: Option<&str>) -> bool {
    wayland_display.is_some_and(|d| !d.trim().is_empty())
        || session_type.is_some_and(|t| t.trim().eq_ignore_ascii_case("wayland"))
}

/// Returns `true` when an environment value is truthy (`"1"`, `"true"`, etc. — any non-empty
/// value other than `"0"` / `"false"`).
pub fn is_truthy_env(val: Option<&str>) -> bool {
    let Some(v) = val.map(str::trim).filter(|v| !v.is_empty()) else {
        return false;
    };
    v != "0" && !v.eq_ignore_ascii_case("false")
}

/// Queries the runtime `libwebkit2gtk-4.1` version (`major, minor, micro`) via `dlsym`.
#[cfg(target_os = "linux")]
fn runtime_webkit_version() -> Option<(u32, u32, u32)> {
    use std::ffi::{c_char, c_uint, c_void};

    type VersionFn = unsafe extern "C" fn() -> c_uint;

    unsafe fn sym(name: &[u8]) -> Option<*mut c_void> {
        let p = libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr() as *const c_char);
        if p.is_null() { None } else { Some(p) }
    }

    // SAFETY: `webkit_get_{major,minor,micro}_version` are `guint (void)` functions exported
    // by `libwebkit2gtk-4.1` since 2.0.
    unsafe {
        let (Some(p_maj), Some(p_min), Some(p_mic)) = (
            sym(b"webkit_get_major_version\0"),
            sym(b"webkit_get_minor_version\0"),
            sym(b"webkit_get_micro_version\0"),
        ) else {
            return None;
        };
        let major: VersionFn = std::mem::transmute(p_maj);
        let minor: VersionFn = std::mem::transmute(p_min);
        let micro: VersionFn = std::mem::transmute(p_mic);
        Some((major(), minor(), micro()))
    }
}

/// Applies the DMA-BUF decision to the process environment. Call before `tauri::Builder`
/// (no threads, no web views yet). `webkit_dmabuf` is the persisted Performance setting.
#[cfg(target_os = "linux")]
pub fn prepare_environment(gpu_crash_fallback: bool, webkit_dmabuf: &str) {
    let var = |k: &str| std::env::var(k).ok();
    let nvidia = std::path::Path::new("/proc/driver/nvidia/version").exists();
    let wayland = is_wayland_session(
        var("WAYLAND_DISPLAY").as_deref(),
        var("XDG_SESSION_TYPE").as_deref(),
    );
    let version = runtime_webkit_version();
    match choose_dmabuf_policy(
        var("WEBKIT_DISABLE_DMABUF_RENDERER").as_deref(),
        var("WEBKIT_DMABUF_RENDERER_FORCE_SHM").as_deref(),
        webkit_dmabuf == "disable",
        nvidia,
        wayland,
        gpu_crash_fallback,
        version,
    ) {
        DmabufPolicy::ForceShm => {
            // Main thread, before any other thread or web view exists.
            std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
        }
        DmabufPolicy::Disable => {
            // Main thread, before any other thread or web view exists.
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        DmabufPolicy::Default => {}
    }
}

/// WebKitGTK 2.42+ partial-damage feature identifiers that break transparent `WebKitWebView`
/// clearing (leaving drag trails, stacked menus, and accumulated pitch-black box-shadows over
/// Ink Studio's transparent canvas cutout).
const DAMAGE_FEATURE_IDS: &[(&[u8], &str)] = &[
    (b"UseDamagingInformationForCompositing", "UseDamagingInformationForCompositing"),
    (b"PropagateDamagingInformation", "PropagateDamagingInformation"),
];

/// Disables WebKitGTK 2.42+'s partial-damage compositing and propagation features on `settings`.
///
/// Modern WebKitGTK (2.46+, Skia compositor) tracks per-buffer partial damage rectangles and
/// propagates them to the UI process/compositor to skip repainting unchanged areas. On a
/// transparent `WebKitWebView` (like Ink Studio's canvas cutout), partial damage leaves
/// previously painted transparent pixels uncleared — producing drag trails, concentric
/// brush-size preview rings, accumulated black box-shadows, ghosted menus, and stale Home
/// screen frames over the canvas. Turning both damage features off forces a clean full-frame
/// clear and composite.
///
/// Resolved dynamically via `dlsym` so builds linked against WebKitGTK 2.40 (Ubuntu 22.04)
/// still compile and run cleanly without requiring 2.42 link-time symbols.
#[cfg(target_os = "linux")]
fn disable_damage_compositing(settings: &webkit2gtk::Settings) -> Vec<&'static str> {
    use gtk::glib::translate::ToGlibPtr;
    use std::ffi::{c_char, c_int, c_void, CStr};

    type GetAllFeaturesFn = unsafe extern "C" fn() -> *mut c_void;
    type ListLenFn = unsafe extern "C" fn(*mut c_void) -> usize;
    type ListGetFn = unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void;
    type FeatureIdFn = unsafe extern "C" fn(*mut c_void) -> *const c_char;
    type SetFeatureFn = unsafe extern "C" fn(*mut c_void, *mut c_void, c_int);
    type ListUnrefFn = unsafe extern "C" fn(*mut c_void);

    unsafe fn sym(name: &[u8]) -> Option<*mut c_void> {
        let p = libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr() as *const c_char);
        if p.is_null() { None } else { Some(p) }
    }

    // SAFETY: Each symbol belongs to the already-loaded `libwebkit2gtk-4.1` matching the
    // WebKitGTK 2.42+ C ABI; null checks guard older versions and missing features.
    unsafe {
        let (Some(p_all), Some(p_len), Some(p_get), Some(p_id), Some(p_set), Some(p_unref)) = (
            sym(b"webkit_settings_get_all_features\0"),
            sym(b"webkit_feature_list_get_length\0"),
            sym(b"webkit_feature_list_get\0"),
            sym(b"webkit_feature_get_identifier\0"),
            sym(b"webkit_settings_set_feature_enabled\0"),
            sym(b"webkit_feature_list_unref\0"),
        ) else {
            return Vec::new();
        };

        let get_all: GetAllFeaturesFn = std::mem::transmute(p_all);
        let list_len: ListLenFn = std::mem::transmute(p_len);
        let list_get: ListGetFn = std::mem::transmute(p_get);
        let feature_id: FeatureIdFn = std::mem::transmute(p_id);
        let set_enabled: SetFeatureFn = std::mem::transmute(p_set);
        let list_unref: ListUnrefFn = std::mem::transmute(p_unref);

        let list = get_all();
        if list.is_null() {
            return Vec::new();
        }
        let mut disabled = Vec::new();
        let len = list_len(list);
        let settings_ptr: *mut webkit2gtk::ffi::WebKitSettings = settings.to_glib_none().0;
        let settings_ptr = settings_ptr as *mut c_void;
        for i in 0..len {
            let feature = list_get(list, i);
            if feature.is_null() {
                continue;
            }
            let ident = feature_id(feature);
            if ident.is_null() {
                continue;
            }
            let bytes = CStr::from_ptr(ident).to_bytes();
            if let Some(&(_, name)) = DAMAGE_FEATURE_IDS.iter().find(|&&(id, _)| id == bytes) {
                set_enabled(settings_ptr, feature, 0);
                disabled.push(name);
            }
        }
        list_unref(list);
        disabled
    }
}

/// Main-window web view settings: WebGL on, swipe navigation off, partial-damage compositing
/// and propagation off (prevents transparent-cutout ghosting), and `OnDemand` hardware
/// acceleration only when `WEBKIT_DISABLE_DMABUF_RENDERER` is explicitly active (older
/// WebKitGTK or user override); `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1` keeps `Always` so the
/// accelerated compositor clears transparent frames cleanly over SHM. Main thread only.
/// Quick P2P rooms (the default collaboration mode) use `RTCPeerConnection`, which WebKitGTK
/// only exposes with `enable-webrtc` (off by default, added in 2.38). Looked up by name, so an
/// older WebKitGTK without the property keeps working (P2P then reports itself unavailable).
#[cfg(target_os = "linux")]
fn enable_webrtc(settings: &webkit2gtk::Settings) -> bool {
    use gtk::glib::prelude::ObjectExt;
    if settings.find_property("enable-webrtc").is_none() {
        return false;
    }
    settings.set_property("enable-webrtc", true);
    settings.property::<bool>("enable-webrtc")
}

#[cfg(target_os = "linux")]
pub fn configure_webview(webview: &webkit2gtk::WebView) {
    use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};
    let dmabuf_disabled =
        is_truthy_env(std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok().as_deref());
    let dmabuf_force_shm =
        is_truthy_env(std::env::var("WEBKIT_DMABUF_RENDERER_FORCE_SHM").ok().as_deref());
    let policy = if dmabuf_disabled {
        HardwareAccelerationPolicy::OnDemand
    } else {
        HardwareAccelerationPolicy::Always
    };
    let mut disabled_damage = Vec::new();
    let mut webrtc_enabled = false;
    if let Some(settings) = WebViewExt::settings(webview) {
        settings.set_hardware_acceleration_policy(policy);
        settings.set_enable_webgl(true);
        settings.set_enable_back_forward_navigation_gestures(false);
        settings.set_enable_developer_extras(cfg!(debug_assertions));
        webrtc_enabled = enable_webrtc(&settings);
        disabled_damage = disable_damage_compositing(&settings);
    }
    let version_str = match runtime_webkit_version() {
        Some((maj, min, mic)) => format!("{maj}.{min}.{mic}"),
        None => "unknown".to_string(),
    };
    super::log_engine_line(&format!(
        "WebKitGTK configured (version={}, dmabuf_disabled={}, dmabuf_force_shm={}, hw_accel={:?}, webrtc={}, disabled_damage_features={:?})",
        version_str, dmabuf_disabled, dmabuf_force_shm, policy, webrtc_enabled, disabled_damage
    ));
    if !cfg!(debug_assertions) {
        // `true` = handled: no native menu (the app draws its own).
        webview.connect_context_menu(|_, _, _, _| true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dmabuf_force_shm_requires_webkitgtk_2_44_or_newer() {
        assert!(!supports_dmabuf_force_shm(None));
        assert!(!supports_dmabuf_force_shm(Some((2, 40, 5))));
        assert!(!supports_dmabuf_force_shm(Some((2, 42, 4))));
        assert!(supports_dmabuf_force_shm(Some((2, 44, 0))));
        assert!(supports_dmabuf_force_shm(Some((2, 48, 3))));
        assert!(supports_dmabuf_force_shm(Some((2, 52, 1))));
        assert!(supports_dmabuf_force_shm(Some((3, 0, 0))));
    }

    #[test]
    fn dmabuf_policy_uses_force_shm_on_modern_webkitgtk_and_disable_on_older() {
        let modern = Some((2, 50, 0));
        let legacy = Some((2, 42, 0));

        assert_eq!(
            choose_dmabuf_policy(None, None, false, true, true, false, modern),
            DmabufPolicy::ForceShm,
            "NVIDIA + Wayland on WebKitGTK 2.44+ uses SHM transport instead of disabling DMABUF"
        );
        assert_eq!(
            choose_dmabuf_policy(None, None, false, true, true, false, legacy),
            DmabufPolicy::Disable,
            "NVIDIA + Wayland on WebKitGTK < 2.44 falls back to WEBKIT_DISABLE_DMABUF_RENDERER"
        );
        assert_eq!(
            choose_dmabuf_policy(None, None, false, true, false, false, modern),
            DmabufPolicy::Default,
            "NVIDIA on X11 is fine"
        );
        assert_eq!(
            choose_dmabuf_policy(None, None, false, false, true, false, modern),
            DmabufPolicy::Default,
            "Mesa on Wayland is fine"
        );
        assert_eq!(
            choose_dmabuf_policy(None, None, false, false, false, true, modern),
            DmabufPolicy::ForceShm,
            "crash fallback launch on modern WebKitGTK uses SHM"
        );
        assert_eq!(
            choose_dmabuf_policy(None, None, false, false, false, true, None),
            DmabufPolicy::Disable,
            "crash fallback with unknown WebKitGTK version falls back to Disable"
        );
    }

    #[test]
    fn dmabuf_policy_honours_user_env_and_setting() {
        let modern = Some((2, 52, 0));
        assert_eq!(
            choose_dmabuf_policy(None, None, true, false, false, false, modern),
            DmabufPolicy::ForceShm,
            "setting alone uses SHM on modern WebKitGTK"
        );
        assert_eq!(
            choose_dmabuf_policy(Some("0"), None, true, true, true, true, modern),
            DmabufPolicy::Default,
            "user WEBKIT_DISABLE_DMABUF_RENDERER wins"
        );
        assert_eq!(
            choose_dmabuf_policy(None, Some("0"), true, true, true, true, modern),
            DmabufPolicy::Default,
            "user WEBKIT_DMABUF_RENDERER_FORCE_SHM wins"
        );
        assert_eq!(
            choose_dmabuf_policy(Some(""), None, true, true, true, true, modern),
            DmabufPolicy::Default
        );
    }

    #[test]
    fn truthy_env_parses_truthy_and_falsy_values() {
        assert!(!is_truthy_env(None));
        assert!(!is_truthy_env(Some("")));
        assert!(!is_truthy_env(Some("  ")));
        assert!(!is_truthy_env(Some("0")));
        assert!(!is_truthy_env(Some("false")));
        assert!(!is_truthy_env(Some("FALSE")));
        assert!(is_truthy_env(Some("1")));
        assert!(is_truthy_env(Some("true")));
    }

    #[test]
    fn wayland_session_detection_reads_the_compositor_session() {
        assert!(is_wayland_session(Some("wayland-0"), None));
        assert!(is_wayland_session(None, Some("Wayland")));
        assert!(is_wayland_session(Some("wayland-0"), Some("x11")));
        assert!(!is_wayland_session(Some(" "), Some("x11")));
        assert!(!is_wayland_session(None, None));
    }
}
