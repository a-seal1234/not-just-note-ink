use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Manager;

pub const WAL_MAGIC: &[u8; 4] = b"INKW";
pub const REPLAY_MAGIC: &[u8; 4] = b"INKR";
#[allow(dead_code)]
pub const WAL_ENTRY_STROKE_TILE_DELTA: u8 = 1;
#[allow(dead_code)]
pub const WAL_ENTRY_VECTOR_STROKE: u8 = 2;
#[allow(dead_code)]
pub const WAL_ENTRY_LAYER_MUTATION: u8 = 3;

const MAX_WAL_FRAME_PAYLOAD_BYTES: usize = 64 * 1024 * 1024; // 64 MB per WAL frame ceiling
const MAX_CHECKPOINT_MANIFEST_BYTES: usize = 32 * 1024 * 1024; // 32 MB manifest ceiling
const MAX_CHECKPOINT_SNAPSHOT_BYTES: usize = 256 * 1024 * 1024; // 256 MB snapshot ceiling
const MAX_CHECKPOINT_THUMBNAIL_BYTES: usize = 16 * 1024 * 1024; // 16 MB thumbnail ceiling

static WAL_IO_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

static WAL_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Hardware-accelerated (PCLMULQDQ / SIMD) IEEE 802.3 CRC-32 via `crc32fast`.
#[inline]
pub fn compute_crc32(data: &[u8]) -> u32 {
    crc32fast::hash(data)
}

pub fn to_base64(data: &[u8]) -> String {
    const CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::with_capacity(data.len().div_ceil(3) * 4);
    let mut chunks = data.chunks_exact(3);
    for c in &mut chunks {
        let n = ((c[0] as usize) << 16) | ((c[1] as usize) << 8) | (c[2] as usize);
        out.push(CHARS[(n >> 18) & 0x3F]);
        out.push(CHARS[(n >> 12) & 0x3F]);
        out.push(CHARS[(n >> 6) & 0x3F]);
        out.push(CHARS[n & 0x3F]);
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            let b0 = rem[0] as usize;
            out.push(CHARS[b0 >> 2]);
            out.push(CHARS[(b0 & 0x03) << 4]);
            out.push(b'=');
            out.push(b'=');
        }
        2 => {
            let b0 = rem[0] as usize;
            let b1 = rem[1] as usize;
            out.push(CHARS[b0 >> 2]);
            out.push(CHARS[((b0 & 0x03) << 4) | (b1 >> 4)]);
            out.push(CHARS[(b1 & 0x0F) << 2]);
            out.push(b'=');
        }
        _ => {}
    }
    // SAFETY: All pushed bytes are pure ASCII from `CHARS` or `b'='`.
    unsafe { String::from_utf8_unchecked(out) }
}

#[cfg(target_os = "windows")]
pub fn is_process_running(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    extern "system" {
        fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: i32, dwProcessId: u32) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(hProcess: *mut std::ffi::c_void, lpExitCode: *mut u32) -> i32;
        fn CloseHandle(hObject: *mut std::ffi::c_void) -> i32;
    }

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let success = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        success != 0 && exit_code == STILL_ACTIVE
    }
}

/// Linux: `kill(pid, 0)` succeeding or failing with `EPERM` (alive, another user's process)
/// both mean the PID exists; a zombie (state `Z` in `/proc/<pid>/stat`) has exited and only
/// waits to be reaped, so it does not hold the session lock.
#[cfg(target_os = "linux")]
pub fn is_process_running(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    let exists = rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    if !exists {
        return false;
    }
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => !matches!(parse_proc_stat_state(&stat), Some('Z') | Some('X')),
        // /proc hidden (hidepid) or a race with exit: trust kill().
        Err(_) => true,
    }
}

/// The state letter of a `/proc/<pid>/stat` line. The command name sits in parentheses and
/// may itself contain spaces and `)`, so the state is read after the LAST `)`.
#[cfg(any(target_os = "linux", test))]
fn parse_proc_stat_state(stat: &str) -> Option<char> {
    let after_comm = &stat[stat.rfind(')')? + 1..];
    after_comm.split_whitespace().next()?.chars().next()
}

/// `kill(pid, 0)`; `EPERM` means the process exists but belongs to someone else.
#[cfg(target_os = "macos")]
pub fn is_process_running(pid: u32) -> bool {
    let Ok(pid_t) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if pid_t <= 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    // SAFETY: signal 0 only checks that the process exists.
    let found = unsafe { libc::kill(pid_t, 0) } == 0;
    found || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(all(not(target_os = "windows"), not(target_os = "linux"), not(target_os = "macos")))]
pub fn is_process_running(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe {
        kill(pid as i32, 0) == 0
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionLock {
    pub pid: u32,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrashedSessionInfo {
    pub session_id: String,
    pub timestamp: u64,
    pub pid: u32,
    pub manifest_json: Option<String>,
    pub has_thumbnail: bool,
    pub thumbnail_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalEntryData {
    pub entry_type: u8,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryReplayData {
    pub session_id: String,
    pub manifest_json: String,
    pub base_snapshot: Option<Vec<u8>>,
    pub wal_entries: Vec<WalEntryData>,
}

/// Recovery root resolved once from the `AppHandle`, so non-async workers (the native raster
/// journal thread) can locate session folders without holding an `AppHandle`.
static RECOVERY_ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn get_recovery_root(app: &tauri::AppHandle) -> PathBuf {
    if let Some(root) = RECOVERY_ROOT.get() {
        return root.clone();
    }
    let root = compute_recovery_root(app);
    let _ = RECOVERY_ROOT.set(root.clone());
    root
}

fn compute_recovery_root(app: &tauri::AppHandle) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local_app_data).join("inkstudio_recovery");
        }
    }
    if let Ok(dir) = app.path().app_local_data_dir() {
        dir.join("inkstudio_recovery")
    } else {
        std::env::temp_dir().join("inkstudio_recovery")
    }
}

#[cfg(test)]
pub fn recovery_root_for_tests() -> PathBuf {
    RECOVERY_ROOT
        .get_or_init(|| {
            std::env::temp_dir().join(format!("inkstudio_recovery_test_root_{}", std::process::id()))
        })
        .clone()
}

/// Returns the session folder only when a recovery session has been initialized for it
/// (`manifest.json` present). Journaling into a folder without a manifest would produce a
/// "crashed session" that can never be restored.
pub fn journal_ready_session_dir(session_id: &str) -> Option<PathBuf> {
    let root = RECOVERY_ROOT.get()?;
    let dir = root.join(sanitize_session_id(session_id));
    if dir.join("manifest.json").is_file() {
        Some(dir)
    } else {
        None
    }
}

fn build_wal_frame(entry_type: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(13 + payload.len());
    frame.extend_from_slice(WAL_MAGIC);
    frame.push(entry_type);
    frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    frame.extend_from_slice(&compute_crc32(payload).to_le_bytes());
    frame.extend_from_slice(payload);
    frame
}

/// Appends one complete frame and makes it durable. If the write fails part-way (disk full,
/// I/O error) the file is rolled back to its previous length: the WAL reader stops at the
/// first damaged frame, so a torn frame left in the middle would silently hide every frame
/// appended after it.
fn append_frame_durable(wal_path: &std::path::Path, frame: &[u8]) -> Result<(), String> {
    use std::io::{Seek, SeekFrom, Write};
    // Opened with plain `write` + explicit seek-to-end instead of `.append(true)`: on Windows an
    // append-only handle lacks `FILE_WRITE_DATA`, so the `set_len` rollback of a torn frame below
    // would always fail with ERROR_ACCESS_DENIED and leave garbage in the WAL. Appends are
    // serialized by `WAL_IO_LOCK`, so no other writer races the seek.
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(wal_path)
        .map_err(|e| format!("Failed to open journal.wal for appending: {}", e))?;
    let prev_len = file
        .seek(SeekFrom::End(0))
        .map_err(|e| format!("Failed to seek journal.wal: {}", e))?;
    let res = file
        .write_all(frame)
        .and_then(|_| file.sync_data())
        .map_err(|e| format!("Failed to write WAL frame: {}", e));
    if res.is_err() {
        let _ = file.set_len(prev_len);
        let _ = file.sync_data();
    }
    res
}

/// Replaces `dst` with `src`, retrying briefly when antivirus/indexers hold a transient handle.
/// Never deletes `dst` first, so there is no window in which neither version exists.
fn replace_file(src: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..6 {
        match std::fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(15 * (attempt + 1)));
            }
        }
    }
    let _ = std::fs::remove_file(src);
    Err(format!(
        "Failed to replace {}: {}",
        dst.to_string_lossy(),
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

/// Writes `data` to a fsync'd sibling temp file, then atomically replaces `dir/name`.
fn write_atomic_blocking(dir: &std::path::Path, name: &str, data: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let seq = WAL_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!("{}.{}.{}.tmp", name, std::process::id(), seq));
    let written = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Failed to write {}: {}", name, e));
    }
    replace_file(&tmp, &dir.join(name))
}

/// Drops the WAL prefix below `mark` (state already contained in a checkpoint snapshot) and
/// keeps every frame appended at or after it.
pub fn compact_wal(wal: Vec<u8>, mark: u64) -> Vec<u8> {
    let mark = mark as usize;
    if mark <= wal.len() {
        wal[mark..].to_vec()
    } else {
        // WAL shrank since the watermark (another checkpoint already compacted it):
        // everything left postdates that compaction, so keep it all.
        wal
    }
}

/// Parses consecutive `INKW` frames, stopping at the first torn, oversized or corrupt frame.
pub fn parse_wal_frames(wal_bytes: &[u8]) -> Vec<WalEntryData> {
    let mut wal_entries = Vec::new();
    let mut offset = 0;
    let total_len = wal_bytes.len();
    while offset + 13 <= total_len {
        if &wal_bytes[offset..offset + 4] != WAL_MAGIC {
            break;
        }
        let entry_type = wal_bytes[offset + 4];
        let payload_len =
            u32::from_le_bytes(wal_bytes[offset + 5..offset + 9].try_into().unwrap()) as usize;
        let expected_crc =
            u32::from_le_bytes(wal_bytes[offset + 9..offset + 13].try_into().unwrap());
        if payload_len > MAX_WAL_FRAME_PAYLOAD_BYTES || offset + 13 + payload_len > total_len {
            break;
        }
        let payload = &wal_bytes[offset + 13..offset + 13 + payload_len];
        if compute_crc32(payload) != expected_crc {
            break;
        }
        wal_entries.push(WalEntryData {
            entry_type,
            payload: payload.to_vec(),
        });
        offset += 13 + payload_len;
    }
    wal_entries
}

/// Synchronous WAL append for non-async worker threads (must NOT be called on a Tokio worker).
#[allow(dead_code)]
pub fn append_wal_entry_blocking(
    session_dir: &std::path::Path,
    entry_type: u8,
    payload: &[u8],
) -> Result<(), String> {
    if payload.len() > MAX_WAL_FRAME_PAYLOAD_BYTES {
        return Err("WAL payload exceeds 64 MB safety ceiling".to_string());
    }
    let frame = build_wal_frame(entry_type, payload);
    let _wal_guard = WAL_IO_LOCK.blocking_lock();
    if !session_dir.join("manifest.json").is_file() {
        // Session was closed (clean save) while this frame was being encoded.
        return Ok(());
    }
    append_frame_durable(&session_dir.join("journal.wal"), &frame)
}

/// Batched synchronous WAL append: frames all payloads into one contiguous write and calls
/// `sync_data()` ONCE for the entire batch (preventing NTFS fsync storms when hundreds of tiles
/// change in one scan while preserving atomic torn-write rollback).
pub fn append_wal_entries_batch_blocking(
    session_dir: &std::path::Path,
    entry_type: u8,
    payloads: &[Vec<u8>],
) -> Result<(), String> {
    if payloads.is_empty() {
        return Ok(());
    }
    let mut total_len = 0usize;
    for p in payloads {
        if p.len() > MAX_WAL_FRAME_PAYLOAD_BYTES {
            return Err("WAL payload exceeds 64 MB safety ceiling".to_string());
        }
        total_len = total_len.saturating_add(13 + p.len());
    }
    let mut combined = Vec::with_capacity(total_len);
    for p in payloads {
        combined.extend_from_slice(&build_wal_frame(entry_type, p));
    }
    let _wal_guard = WAL_IO_LOCK.blocking_lock();
    if !session_dir.join("manifest.json").is_file() {
        return Ok(());
    }
    append_frame_durable(&session_dir.join("journal.wal"), &combined)
}

/// Synchronous checkpoint writer for non-async worker threads (e.g. `raster_journal` when an edit
/// touches > `MAX_TILES_PER_SCAN` tiles so large edits are never silently dropped before crash).
pub fn write_checkpoint_blocking(
    session_dir: &std::path::Path,
    base_snapshot: &[u8],
    manifest_json: &str,
    thumbnail_png: &[u8],
    wal_watermark: Option<u64>,
) -> Result<(), String> {
    let _wal_guard = WAL_IO_LOCK.blocking_lock();
    if !session_dir.join("manifest.json").is_file() {
        return Ok(());
    }
    write_atomic_blocking(session_dir, "base_snapshot.bin", base_snapshot)?;
    write_atomic_blocking(session_dir, "manifest.json", manifest_json.as_bytes())?;
    let wal_path = session_dir.join("journal.wal");
    let tail = match wal_watermark {
        Some(mark) => compact_wal(std::fs::read(&wal_path).unwrap_or_default(), mark),
        None => Vec::new(),
    };
    write_atomic_blocking(session_dir, "journal.wal", &tail)?;
    if !thumbnail_png.is_empty() {
        let _ = write_atomic_blocking(session_dir, "thumbnail.png", thumbnail_png);
    }
    Ok(())
}

/// Returns current byte length of `session_dir/journal.wal` synchronously (under `WAL_IO_LOCK`).
pub fn wal_watermark_blocking(session_dir: &std::path::Path) -> u64 {
    let _wal_guard = WAL_IO_LOCK.blocking_lock();
    std::fs::metadata(session_dir.join("journal.wal"))
        .map(|m| m.len())
        .unwrap_or(0)
}

/// Current byte length of a session's WAL. Taken *before* a checkpoint snapshot is captured:
/// every frame below this offset describes state the snapshot already contains, so a
/// checkpoint may drop exactly that prefix and must keep everything appended afterwards.
pub async fn wal_watermark(app: &tauri::AppHandle, session_id: &str) -> u64 {
    let _wal_guard = WAL_IO_LOCK.lock().await;
    let wal_path = get_recovery_root(app)
        .join(sanitize_session_id(session_id))
        .join("journal.wal");
    tokio::fs::metadata(&wal_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0)
}

fn sanitize_session_id(session_id: &str) -> String {
    let s: String = session_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if s.is_empty() {
        "default_session".to_string()
    } else {
        s
    }
}

pub async fn init_session(
    app: &tauri::AppHandle,
    session_id: &str,
    manifest_json: &str,
) -> Result<(), String> {
    let _wal_guard = WAL_IO_LOCK.lock().await;
    let safe_id = sanitize_session_id(session_id);
    let session_dir = get_recovery_root(app).join(&safe_id);
    ensure_session_lock(&session_dir).await?;

    let lock = SessionLock {
        pid: std::process::id(),
        timestamp: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
    };

    let lock_json = serde_json::to_string_pretty(&lock).map_err(|e| e.to_string())?;
    let manifest = manifest_json.to_string();
    let dir = session_dir.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        write_atomic_blocking(&dir, "session.lock", lock_json.as_bytes())?;
        // Atomic + fsync'd: a crash mid-write must never leave a half-written manifest,
        // which would make the whole session unrecoverable.
        write_atomic_blocking(&dir, "manifest.json", manifest.as_bytes())?;
        let wal_path = dir.join("journal.wal");
        if !wal_path.exists() {
            let _ = std::fs::File::create(&wal_path);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Recovery init worker failed: {}", e))??;

    Ok(())
}

async fn ensure_session_lock(session_dir: &std::path::Path) -> Result<(), String> {
    tokio::fs::create_dir_all(session_dir)
        .await
        .map_err(|e| format!("Failed to create recovery dir: {}", e))?;
    let lock_path = session_dir.join("session.lock");
    if !tokio::fs::try_exists(&lock_path).await.unwrap_or(false) {
        let lock = SessionLock {
            pid: std::process::id(),
            timestamp: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        };
        let lock_json = serde_json::to_string_pretty(&lock).map_err(|e| e.to_string())?;
        tokio::fs::write(&lock_path, lock_json.as_bytes())
            .await
            .map_err(|e| format!("Failed to write session.lock: {}", e))?;
    }
    Ok(())
}

pub async fn append_wal_entry(
    app: &tauri::AppHandle,
    session_id: &str,
    entry_type: u8,
    payload: &[u8],
) -> Result<(), String> {
    if payload.len() > MAX_WAL_FRAME_PAYLOAD_BYTES {
        return Err("WAL payload exceeds 64 MB safety ceiling".to_string());
    }

    // Build WAL frame and compute CRC32 outside WAL_IO_LOCK (and off Tokio worker threads for large payloads)
    let frame = if payload.len() >= 262_144 {
        let owned = payload.to_vec();
        tokio::task::spawn_blocking(move || build_wal_frame(entry_type, &owned))
            .await
            .map_err(|e| format!("WAL framing worker failed: {}", e))?
    } else {
        build_wal_frame(entry_type, payload)
    };

    let _wal_guard = WAL_IO_LOCK.lock().await;
    let safe_id = sanitize_session_id(session_id);
    let session_dir = get_recovery_root(app).join(&safe_id);
    ensure_session_lock(&session_dir).await?;
    let wal_path = session_dir.join("journal.wal");

    // Durable append (fsync + torn-write rollback) off the async executor.
    tokio::task::spawn_blocking(move || append_frame_durable(&wal_path, &frame))
        .await
        .map_err(|e| format!("WAL append worker failed: {}", e))?
}

/// Writes a crash-recovery checkpoint.
///
/// Crash-consistency rules (each step is fsync'd before the next):
/// 1. snapshot + manifest are fully written to temp files first;
/// 2. snapshot, then manifest, are atomically swapped in;
/// 3. only then is the WAL compacted, and only the prefix below `wal_watermark` is dropped.
///
/// A crash at any point leaves a (snapshot, manifest, WAL) triple that replays to the latest
/// journaled state: WAL frames are idempotent "tile = after" writes, so replaying frames the
/// snapshot already contains is harmless, while frames journaled *during* snapshot encoding
/// (which can take seconds on large multi-layer canvases) are preserved instead of wiped.
///
/// `wal_watermark = None` keeps the legacy behavior of clearing the whole WAL (for snapshots
/// built by the caller whose capture point relative to the WAL is unknown).
pub async fn checkpoint(
    app: &tauri::AppHandle,
    session_id: &str,
    base_snapshot: Vec<u8>,
    manifest_json: String,
    thumbnail_png: Vec<u8>,
    wal_watermark: Option<u64>,
) -> Result<(), String> {
    let _wal_guard = WAL_IO_LOCK.lock().await;
    let safe_id = sanitize_session_id(session_id);
    let session_dir = get_recovery_root(app).join(&safe_id);
    ensure_session_lock(&session_dir).await?;

    tokio::task::spawn_blocking(move || -> Result<(), String> {
        write_atomic_blocking(&session_dir, "base_snapshot.bin", &base_snapshot)?;
        drop(base_snapshot);
        write_atomic_blocking(&session_dir, "manifest.json", manifest_json.as_bytes())?;

        let wal_path = session_dir.join("journal.wal");
        let tail = match wal_watermark {
            Some(mark) => compact_wal(std::fs::read(&wal_path).unwrap_or_default(), mark),
            None => Vec::new(),
        };
        write_atomic_blocking(&session_dir, "journal.wal", &tail)?;

        if !thumbnail_png.is_empty() {
            let _ = write_atomic_blocking(&session_dir, "thumbnail.png", &thumbnail_png);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Recovery checkpoint writer failed: {}", e))?
}

pub async fn close_session(app: &tauri::AppHandle, session_id: &str) -> Result<(), String> {
    let _wal_guard = WAL_IO_LOCK.lock().await;
    let safe_id = sanitize_session_id(session_id);
    let session_dir = get_recovery_root(app).join(&safe_id);
    if tokio::fs::try_exists(&session_dir).await.unwrap_or(false) {
        tokio::fs::remove_dir_all(&session_dir)
            .await
            .map_err(|e| format!("Failed to remove recovery session directory: {}", e))?;
    }
    Ok(())
}

pub async fn check_crashed_sessions(app: &tauri::AppHandle) -> Result<Vec<CrashedSessionInfo>, String> {
    let root = get_recovery_root(app);
    if !tokio::fs::try_exists(&root).await.unwrap_or(false) {
        return Ok(Vec::new());
    }

    let mut read_dir = tokio::fs::read_dir(&root)
        .await
        .map_err(|e| format!("Failed to read recovery directory: {}", e))?;

    let mut crashed_list = Vec::new();

    while let Ok(Some(entry)) = read_dir.next_entry().await {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }

        let lock_path = path.join("session.lock");
        if !tokio::fs::try_exists(&lock_path).await.unwrap_or(false) {
            continue;
        }

        let lock_data = match tokio::fs::read_to_string(&lock_path).await {
            Ok(s) => s,
            Err(_) => continue,
        };

        let lock: SessionLock = match serde_json::from_str(&lock_data) {
            Ok(l) => l,
            Err(_) => continue,
        };

        // If the process with that PID is dead/stale, it crashed!
        if !is_process_running(lock.pid) {
            let session_id = entry.file_name().to_string_lossy().to_string();

            let manifest_path = path.join("manifest.json");
            let manifest_json = tokio::fs::read_to_string(&manifest_path).await.ok();

            let thumb_path = path.join("thumbnail.png");
            let mut has_thumbnail = false;
            let mut thumbnail_data_url = None;

            if let Ok(thumb_bytes) = tokio::fs::read(&thumb_path).await {
                if !thumb_bytes.is_empty() {
                    has_thumbnail = true;
                    thumbnail_data_url = Some(format!("data:image/png;base64,{}", to_base64(&thumb_bytes)));
                }
            }

            crashed_list.push(CrashedSessionInfo {
                session_id,
                timestamp: lock.timestamp,
                pid: lock.pid,
                manifest_json,
                has_thumbnail,
                thumbnail_data_url,
            });
        }
    }

    // Sort newest crash first
    crashed_list.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    Ok(crashed_list)
}

pub async fn load_session_data(
    app: &tauri::AppHandle,
    session_id: &str,
) -> Result<RecoveryReplayData, String> {
    let safe_id = sanitize_session_id(session_id);
    let session_dir = get_recovery_root(app).join(&safe_id);
    if !tokio::fs::try_exists(&session_dir).await.unwrap_or(false) {
        return Err(format!("Session {} does not exist", session_id));
    }

    let manifest_path = session_dir.join("manifest.json");
    let manifest_json = tokio::fs::read_to_string(&manifest_path)
        .await
        .map_err(|e| format!("Failed to read manifest.json: {}", e))?;

    let snapshot_path = session_dir.join("base_snapshot.bin");
    let base_snapshot = tokio::fs::read(&snapshot_path).await.ok();

    let wal_path = session_dir.join("journal.wal");
    let wal_entries = match tokio::fs::read(&wal_path).await {
        Ok(wal_bytes) => parse_wal_frames(&wal_bytes),
        Err(_) => Vec::new(),
    };

    Ok(RecoveryReplayData {
        session_id: session_id.to_string(),
        manifest_json,
        base_snapshot,
        wal_entries,
    })
}

/// Unpacks a binary checkpoint frame:
/// `[manifestLen:u32][snapshotLen:u32][thumbLen:u32][manifestUtf8][baseSnapshot][thumbnailPng]` (LE)
pub fn unpack_checkpoint_payload(bytes: &[u8]) -> Result<(&str, &[u8], &[u8]), String> {
    if bytes.len() < 12 {
        return Err("Truncated checkpoint header".to_string());
    }
    let manifest_len = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
    let snapshot_len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let thumb_len = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;

    if manifest_len > MAX_CHECKPOINT_MANIFEST_BYTES {
        return Err("Checkpoint manifest exceeds safety ceiling".to_string());
    }
    if snapshot_len > MAX_CHECKPOINT_SNAPSHOT_BYTES {
        return Err("Checkpoint snapshot exceeds safety ceiling".to_string());
    }
    if thumb_len > MAX_CHECKPOINT_THUMBNAIL_BYTES {
        return Err("Checkpoint thumbnail exceeds safety ceiling".to_string());
    }

    let manifest_end = 12usize
        .checked_add(manifest_len)
        .ok_or_else(|| "Checkpoint length overflow".to_string())?;
    let snapshot_end = manifest_end
        .checked_add(snapshot_len)
        .ok_or_else(|| "Checkpoint length overflow".to_string())?;
    let thumb_end = snapshot_end
        .checked_add(thumb_len)
        .ok_or_else(|| "Checkpoint length overflow".to_string())?;

    if thumb_end != bytes.len() {
        return Err("Checkpoint payload size mismatch".to_string());
    }

    let manifest_json = std::str::from_utf8(&bytes[12..manifest_end])
        .map_err(|_| "Checkpoint manifest is not valid UTF-8".to_string())?;
    let base_snapshot = &bytes[manifest_end..snapshot_end];
    let thumbnail_png = &bytes[snapshot_end..thumb_end];

    Ok((manifest_json, base_snapshot, thumbnail_png))
}

#[allow(dead_code)]
pub fn pack_checkpoint_payload(
    manifest_json: &str,
    base_snapshot: &[u8],
    thumbnail_png: &[u8],
) -> Result<Vec<u8>, String> {
    let manifest_bytes = manifest_json.as_bytes();
    let total = 12usize
        .checked_add(manifest_bytes.len())
        .and_then(|n| n.checked_add(base_snapshot.len()))
        .and_then(|n| n.checked_add(thumbnail_png.len()))
        .ok_or_else(|| "Checkpoint payload overflow".to_string())?;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&(manifest_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(base_snapshot.len() as u32).to_le_bytes());
    out.extend_from_slice(&(thumbnail_png.len() as u32).to_le_bytes());
    out.extend_from_slice(manifest_bytes);
    out.extend_from_slice(base_snapshot);
    out.extend_from_slice(thumbnail_png);
    Ok(out)
}

/// Encodes `RecoveryReplayData` into a compact binary frame for `tauri::ipc::Response`:
/// `[magic:"INKR"][sessionIdLen:u32][sessionId][manifestLen:u32][manifest][hasSnapshot:u8][snapshotLen:u32][snapshot][walCount:u32]([entryType:u8][payloadLen:u32][payload])*`
pub fn encode_replay_data(data: &RecoveryReplayData) -> Result<Vec<u8>, String> {
    let session_bytes = data.session_id.as_bytes();
    let manifest_bytes = data.manifest_json.as_bytes();
    let snapshot_bytes = data.base_snapshot.as_deref().unwrap_or(&[]);
    let has_snapshot: u8 = if data.base_snapshot.is_some() { 1 } else { 0 };

    let mut total: usize = 4 + 4 + session_bytes.len() + 4 + manifest_bytes.len() + 1 + 4 + snapshot_bytes.len() + 4;
    for entry in &data.wal_entries {
        total = total
            .checked_add(5)
            .and_then(|n| n.checked_add(entry.payload.len()))
            .ok_or_else(|| "Replay payload size overflow".to_string())?;
    }

    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(REPLAY_MAGIC);
    out.extend_from_slice(&(session_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(session_bytes);
    out.extend_from_slice(&(manifest_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(manifest_bytes);
    out.push(has_snapshot);
    out.extend_from_slice(&(snapshot_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(snapshot_bytes);
    out.extend_from_slice(&(data.wal_entries.len() as u32).to_le_bytes());
    for entry in &data.wal_entries {
        out.push(entry.entry_type);
        out.extend_from_slice(&(entry.payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&entry.payload);
    }
    Ok(out)
}

#[allow(dead_code)]
pub fn decode_replay_data(bytes: &[u8]) -> Result<RecoveryReplayData, String> {
    if bytes.len() < 4 || &bytes[0..4] != REPLAY_MAGIC {
        return Err("Invalid recovery replay magic".to_string());
    }
    let mut offset = 4usize;

    let read_u32 = |buf: &[u8], off: &mut usize| -> Result<usize, String> {
        let end = off
            .checked_add(4)
            .filter(|&e| e <= buf.len())
            .ok_or_else(|| "Truncated replay u32".to_string())?;
        let v = u32::from_le_bytes(buf[*off..end].try_into().unwrap()) as usize;
        *off = end;
        Ok(v)
    };

    let sid_len = read_u32(bytes, &mut offset)?;
    let sid_end = offset
        .checked_add(sid_len)
        .filter(|&e| e <= bytes.len())
        .ok_or_else(|| "Truncated replay session_id".to_string())?;
    let session_id = std::str::from_utf8(&bytes[offset..sid_end])
        .map_err(|_| "Invalid UTF-8 session_id".to_string())?
        .to_string();
    offset = sid_end;

    let manifest_len = read_u32(bytes, &mut offset)?;
    let manifest_end = offset
        .checked_add(manifest_len)
        .filter(|&e| e <= bytes.len())
        .ok_or_else(|| "Truncated replay manifest".to_string())?;
    let manifest_json = std::str::from_utf8(&bytes[offset..manifest_end])
        .map_err(|_| "Invalid UTF-8 manifest".to_string())?
        .to_string();
    offset = manifest_end;

    if offset >= bytes.len() {
        return Err("Truncated replay snapshot flag".to_string());
    }
    let has_snapshot = bytes[offset];
    offset += 1;

    let snap_len = read_u32(bytes, &mut offset)?;
    let snap_end = offset
        .checked_add(snap_len)
        .filter(|&e| e <= bytes.len())
        .ok_or_else(|| "Truncated replay snapshot".to_string())?;
    let base_snapshot = if has_snapshot != 0 {
        Some(bytes[offset..snap_end].to_vec())
    } else {
        None
    };
    offset = snap_end;

    let wal_count = read_u32(bytes, &mut offset)?;
    if wal_count > (bytes.len() - offset) / 5 {
        return Err("Truncated replay WAL entries".to_string());
    }
    let mut wal_entries = Vec::with_capacity(wal_count);
    for _ in 0..wal_count {
        if offset >= bytes.len() {
            return Err("Truncated WAL entry type".to_string());
        }
        let entry_type = bytes[offset];
        offset += 1;
        let payload_len = read_u32(bytes, &mut offset)?;
        let payload_end = offset
            .checked_add(payload_len)
            .filter(|&e| e <= bytes.len())
            .ok_or_else(|| "Truncated WAL entry payload".to_string())?;
        wal_entries.push(WalEntryData {
            entry_type,
            payload: bytes[offset..payload_end].to_vec(),
        });
        offset = payload_end;
    }

    if offset != bytes.len() {
        return Err("Unexpected trailing bytes in replay payload".to_string());
    }

    Ok(RecoveryReplayData {
        session_id,
        manifest_json,
        base_snapshot,
        wal_entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_stat_state_is_read_after_the_last_paren() {
        assert_eq!(parse_proc_stat_state("1234 (ink-studio) S 1 1234 1234 0"), Some('S'));
        assert_eq!(parse_proc_stat_state("42 (my (weird) proc) Z 1 42"), Some('Z'));
        assert_eq!(parse_proc_stat_state("7 (a) b) X 0"), Some('X'));
        assert_eq!(parse_proc_stat_state("garbage without parens"), None);
        assert_eq!(parse_proc_stat_state("9 (trailing)"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_process_liveness_ignores_zombies_and_dead_pids() {
        assert!(is_process_running(std::process::id()));
        assert!(!is_process_running(0));
        // PID 1 always exists; for an unprivileged runner kill() returns EPERM.
        assert!(is_process_running(1));

        let mut child = std::process::Command::new("true").spawn().expect("spawn true");
        let pid = child.id();
        // Not reaped yet → the child turns into a zombie once it exits.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let state = std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .ok()
                .and_then(|s| parse_proc_stat_state(&s));
            if state == Some('Z') {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "child never became a zombie");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!is_process_running(pid), "a zombie must not count as running");

        child.wait().expect("reap child");
        assert!(!is_process_running(pid), "a reaped PID must not count as running");
    }

    #[test]
    fn test_crc32_standard_vector() {
        assert_eq!(compute_crc32(b"123456789"), 0xCBF43926);
    }

    #[test]
    fn test_wal_frame_creation_and_parse() {
        let payload = b"stroke-delta-test-data";
        let mut frame = Vec::new();
        frame.extend_from_slice(WAL_MAGIC);
        frame.push(WAL_ENTRY_STROKE_TILE_DELTA);
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        let crc = compute_crc32(payload);
        frame.extend_from_slice(&crc.to_le_bytes());
        frame.extend_from_slice(payload);

        assert_eq!(&frame[0..4], b"INKW");
        assert_eq!(frame[4], WAL_ENTRY_STROKE_TILE_DELTA);
        let len = u32::from_le_bytes(frame[5..9].try_into().unwrap());
        assert_eq!(len as usize, payload.len());
        let read_crc = u32::from_le_bytes(frame[9..13].try_into().unwrap());
        assert_eq!(read_crc, crc);
    }

    #[test]
    fn test_incomplete_tail_discarded() {
        let payload1 = b"first_stroke";
        let payload2 = b"second_stroke";

        let mut wal_bytes = Vec::new();

        // Frame 1: valid
        wal_bytes.extend_from_slice(WAL_MAGIC);
        wal_bytes.push(1);
        wal_bytes.extend_from_slice(&(payload1.len() as u32).to_le_bytes());
        wal_bytes.extend_from_slice(&compute_crc32(payload1).to_le_bytes());
        wal_bytes.extend_from_slice(payload1);

        // Frame 2: partially written (only header + 3 bytes of payload)
        wal_bytes.extend_from_slice(WAL_MAGIC);
        wal_bytes.push(1);
        wal_bytes.extend_from_slice(&(payload2.len() as u32).to_le_bytes());
        wal_bytes.extend_from_slice(&compute_crc32(payload2).to_le_bytes());
        wal_bytes.extend_from_slice(&payload2[..3]); // Truncated mid-write

        // Parse logic simulation
        let mut offset = 0;
        let mut valid_entries = Vec::new();
        while offset + 13 <= wal_bytes.len() {
            if &wal_bytes[offset..offset + 4] != WAL_MAGIC {
                break;
            }
            let entry_type = wal_bytes[offset + 4];
            let payload_len = u32::from_le_bytes(wal_bytes[offset + 5..offset + 9].try_into().unwrap()) as usize;
            let expected_crc = u32::from_le_bytes(wal_bytes[offset + 9..offset + 13].try_into().unwrap());

            if offset + 13 + payload_len > wal_bytes.len() {
                break; // Discard partial tail
            }
            let p = &wal_bytes[offset + 13..offset + 13 + payload_len];
            if compute_crc32(p) != expected_crc {
                break; // Discard corrupted tail
            }
            valid_entries.push((entry_type, p.to_vec()));
            offset += 13 + payload_len;
        }

        assert_eq!(valid_entries.len(), 1);
        assert_eq!(valid_entries[0].1, payload1);
    }

    fn temp_session_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "inkstudio_recovery_test_{}_{}_{}",
            tag,
            std::process::id(),
            WAL_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_durable_append_and_parse_roundtrip() {
        let dir = temp_session_dir("append");
        std::fs::write(dir.join("manifest.json"), b"{}").unwrap();
        for i in 0..5u8 {
            append_wal_entry_blocking(&dir, 1, &vec![i; 100 + i as usize]).unwrap();
        }
        let frames = parse_wal_frames(&std::fs::read(dir.join("journal.wal")).unwrap());
        assert_eq!(frames.len(), 5);
        assert_eq!(frames[3].payload, vec![3u8; 103]);

        // Session closed (manifest removed) while a frame was in flight: append is a no-op,
        // never resurrecting an unrecoverable session.
        std::fs::remove_file(dir.join("manifest.json")).unwrap();
        append_wal_entry_blocking(&dir, 1, b"late").unwrap();
        let frames = parse_wal_frames(&std::fs::read(dir.join("journal.wal")).unwrap());
        assert_eq!(frames.len(), 5);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_checkpoint_compaction_keeps_frames_journaled_during_snapshot() {
        // Frames A, B exist when the watermark is taken; C, D are journaled while the
        // snapshot encodes. Compaction must drop exactly A, B and keep C, D.
        let mut wal = Vec::new();
        wal.extend(build_wal_frame(1, b"A"));
        wal.extend(build_wal_frame(1, b"B"));
        let mark = wal.len() as u64;
        wal.extend(build_wal_frame(1, b"C"));
        wal.extend(build_wal_frame(3, b"D"));
        let kept = parse_wal_frames(&compact_wal(wal.clone(), mark));
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].payload, b"C");
        assert_eq!(kept[1].entry_type, 3);

        // Watermark beyond current length (already compacted elsewhere) keeps everything.
        let all = parse_wal_frames(&compact_wal(wal.clone(), wal.len() as u64 + 99));
        assert_eq!(all.len(), 4);
    }

    #[test]
    fn test_atomic_write_replaces_without_leftovers() {
        let dir = temp_session_dir("atomic");
        write_atomic_blocking(&dir, "manifest.json", b"{\"v\":1}").unwrap();
        write_atomic_blocking(&dir, "manifest.json", b"{\"v\":2}").unwrap();
        assert_eq!(std::fs::read(dir.join("manifest.json")).unwrap(), b"{\"v\":2}");
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_checkpoint_payload_pack_unpack_roundtrip() {
        let manifest = r#"{"documentName":"Ch1","width":3000}"#;
        let snap = vec![1u8, 2, 3, 4, 255];
        let thumb = vec![0x89, 0x50, 0x4E, 0x47];
        let packed = pack_checkpoint_payload(manifest, &snap, &thumb).unwrap();
        let (m, s, t) = unpack_checkpoint_payload(&packed).unwrap();
        assert_eq!(m, manifest);
        assert_eq!(s, snap.as_slice());
        assert_eq!(t, thumb.as_slice());

        // Truncated rejected
        assert!(unpack_checkpoint_payload(&packed[..packed.len() - 1]).is_err());
        // Short header rejected
        assert!(unpack_checkpoint_payload(&[0u8; 8]).is_err());
    }

    #[test]
    fn test_replay_data_binary_roundtrip() {
        let replay = RecoveryReplayData {
            session_id: "sess-1".to_string(),
            manifest_json: r#"{"width":1024}"#.to_string(),
            base_snapshot: Some(vec![10, 20, 30]),
            wal_entries: vec![
                WalEntryData {
                    entry_type: WAL_ENTRY_STROKE_TILE_DELTA,
                    payload: vec![1, 2, 3, 4],
                },
                WalEntryData {
                    entry_type: WAL_ENTRY_LAYER_MUTATION,
                    payload: vec![99],
                },
            ],
        };
        let encoded = encode_replay_data(&replay).unwrap();
        let decoded = decode_replay_data(&encoded).unwrap();
        assert_eq!(decoded.session_id, replay.session_id);
        assert_eq!(decoded.manifest_json, replay.manifest_json);
        assert_eq!(decoded.base_snapshot, replay.base_snapshot);
        assert_eq!(decoded.wal_entries.len(), 2);
        assert_eq!(decoded.wal_entries[0].entry_type, WAL_ENTRY_STROKE_TILE_DELTA);
        assert_eq!(decoded.wal_entries[0].payload, vec![1, 2, 3, 4]);
        assert_eq!(decoded.wal_entries[1].entry_type, WAL_ENTRY_LAYER_MUTATION);
        assert_eq!(decoded.wal_entries[1].payload, vec![99]);

        // None snapshot case
        let no_snap = RecoveryReplayData {
            session_id: "sess-2".to_string(),
            manifest_json: "{}".to_string(),
            base_snapshot: None,
            wal_entries: vec![],
        };
        let encoded2 = encode_replay_data(&no_snap).unwrap();
        let decoded2 = decode_replay_data(&encoded2).unwrap();
        assert!(decoded2.base_snapshot.is_none());
        assert!(decoded2.wal_entries.is_empty());
    }
}

