//! Crash guard for the DX12 canvas engine start-up.
//!
//! A broken graphics driver can take the whole process down with a native fault inside device
//! creation, shader compilation or the first present. No Rust panic hook or `catch_unwind` sees
//! such a fault, so the in-process CPU fallback never runs and every launch crashes the same way.
//!
//! Before the engine tries DX12 we write a guard file. It is removed once the first frame is on
//! screen, when start-up fails cleanly, or when the app shuts down normally. If the process dies
//! first, the file survives. The app can also be closed from outside before the first frame (Task
//! Manager, a flat battery, an installer: no frame is drawn while the home screen is open), so one
//! survivor proves nothing and the next launch tries DX12 again. After [`MAX_FAILED_STARTS`] in a
//! row, later launches of the same app version start the CPU compatibility renderer and tell the
//! user why. A new app version, or the user's "Try the graphics card again" button, gives DX12 a
//! fresh chance.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::SystemTime;

pub const GPU_GUARD_FILE: &str = "gpu_init_guard.txt";
/// Written by `tablet_input` while a WinTab driver call is in flight (same folder).
const WINTAB_GUARD_FILE: &str = "wintab_guard.txt";
/// DX12 starts in a row that must die before the CPU renderer takes over.
const MAX_FAILED_STARTS: u32 = 2;

/// The guard was written by this launch and is still waiting for the first frame.
static ARMED_THIS_LAUNCH: AtomicBool = AtomicBool::new(false);
/// This launch runs the CPU renderer because an earlier launch died while DX12 was starting.
static CRASH_FALLBACK_ACTIVE: AtomicBool = AtomicBool::new(false);
/// DX12 starts in a row that died before this launch.
static FAILED_STARTS: AtomicU32 = AtomicU32::new(0);

fn guard_dir() -> PathBuf {
    crate::native_engine::engine_log_path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir)
}

pub fn guard_path() -> PathBuf {
    guard_dir().join(GPU_GUARD_FILE)
}

fn fingerprint() -> String {
    format!("app={}", env!("CARGO_PKG_VERSION"))
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok()?.modified().ok()
}

/// Counts, from the files in `dir`, how many launches in a row died while DX12 was starting.
/// Removes a guard file that no longer applies.
fn failed_starts(dir: &Path, fingerprint: &str) -> u32 {
    let guard = dir.join(GPU_GUARD_FILE);
    let Ok(contents) = std::fs::read_to_string(&guard) else {
        return 0;
    };
    if contents.lines().next().map(str::trim) != Some(fingerprint) {
        // Another app version wrote it: the new build may have fixed the problem.
        let _ = std::fs::remove_file(&guard);
        return 0;
    }
    // The tablet probe starts while the DX12 guard is still armed. If the WinTab guard was
    // written after ours, the process died inside the tablet driver: WinTab's own guard
    // already skips that driver, so DX12 is not to blame.
    let wintab = dir.join(WINTAB_GUARD_FILE);
    if let (Some(gpu_time), Some(wintab_time)) = (modified(&guard), modified(&wintab)) {
        if wintab_time >= gpu_time {
            let _ = std::fs::remove_file(&guard);
            return 0;
        }
    }
    contents
        .lines()
        .find_map(|line| line.strip_prefix("attempt=")?.trim().parse().ok())
        .unwrap_or(1)
}

/// Called once at start-up, before the engine preferences are built. Returns `true` when this
/// launch must use the CPU renderer because the earlier ones crashed while DX12 was starting.
pub fn check_startup_crash_fallback() -> bool {
    let failed = failed_starts(&guard_dir(), &fingerprint());
    FAILED_STARTS.store(failed, Ordering::SeqCst);
    let blocked = failed >= MAX_FAILED_STARTS;
    CRASH_FALLBACK_ACTIVE.store(blocked, Ordering::SeqCst);
    blocked
}

pub fn crash_fallback_active() -> bool {
    CRASH_FALLBACK_ACTIVE.load(Ordering::SeqCst)
}

fn write_guard(dir: &Path, fingerprint: &str, attempt: u32) {
    let _ = std::fs::create_dir_all(dir);
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = std::fs::write(
        dir.join(GPU_GUARD_FILE),
        format!("{fingerprint}\nstarted_unix={stamp}\nattempt={attempt}\n"),
    );
}

/// Writes the guard right before the engine tries DX12.
pub fn arm() {
    let attempt = FAILED_STARTS.load(Ordering::SeqCst).saturating_add(1);
    write_guard(&guard_dir(), &fingerprint(), attempt);
    ARMED_THIS_LAUNCH.store(true, Ordering::SeqCst);
}

/// Removes the guard this launch wrote. Leaves a guard from a crashed launch in place, so the
/// CPU fallback keeps applying to later launches.
pub fn disarm() {
    if ARMED_THIS_LAUNCH.swap(false, Ordering::SeqCst) {
        let _ = std::fs::remove_file(guard_path());
    }
}

/// The user asked to try the graphics card again: forget the crash so the next launch uses DX12.
pub fn clear_for_retry() -> Result<(), String> {
    ARMED_THIS_LAUNCH.store(false, Ordering::SeqCst);
    match std::fs::remove_file(guard_path()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed to remove {}: {e}", guard_path().display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "inkstudio_gpu_guard_{name}_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn no_guard_means_no_fallback() {
        let dir = temp_dir("none");
        assert_eq!(failed_starts(&dir, "app=1"), 0);
    }

    /// The app may have been closed from outside on the home screen: DX12 gets another try.
    #[test]
    fn one_unfinished_start_does_not_force_the_cpu_renderer() {
        let dir = temp_dir("once");
        write_guard(&dir, "app=1", 1);
        assert!(failed_starts(&dir, "app=1") < MAX_FAILED_STARTS);
        // Written by 2.3.0 and older, which did not count.
        std::fs::write(dir.join(GPU_GUARD_FILE), "app=1\nstarted_unix=5\n").unwrap();
        assert_eq!(failed_starts(&dir, "app=1"), 1);
    }

    #[test]
    fn repeated_unfinished_starts_force_the_cpu_renderer_and_stay() {
        let dir = temp_dir("same");
        write_guard(&dir, "app=1", MAX_FAILED_STARTS);
        assert!(failed_starts(&dir, "app=1") >= MAX_FAILED_STARTS);
        // Still blocked on the launch after that.
        assert!(failed_starts(&dir, "app=1") >= MAX_FAILED_STARTS);
        assert!(dir.join(GPU_GUARD_FILE).exists());
    }

    #[test]
    fn guard_from_another_version_is_dropped() {
        let dir = temp_dir("version");
        write_guard(&dir, "app=1", 2);
        assert_eq!(failed_starts(&dir, "app=2"), 0);
        assert!(!dir.join(GPU_GUARD_FILE).exists());
    }

    #[test]
    fn crash_inside_tablet_driver_does_not_block_dx12() {
        let dir = temp_dir("wintab_newer");
        write_guard(&dir, "app=1", 2);
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(dir.join(WINTAB_GUARD_FILE), "fingerprint\n").unwrap();
        assert_eq!(failed_starts(&dir, "app=1"), 0);
        assert!(!dir.join(GPU_GUARD_FILE).exists());
    }

    #[test]
    fn old_wintab_block_does_not_hide_a_dx12_crash() {
        let dir = temp_dir("wintab_older");
        std::fs::write(dir.join(WINTAB_GUARD_FILE), "fingerprint\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_guard(&dir, "app=1", 2);
        assert_eq!(failed_starts(&dir, "app=1"), 2);
    }
}
