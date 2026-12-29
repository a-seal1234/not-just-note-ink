use parking_lot::{Mutex as FastMutex, RwLock as FastRwLock};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, RwLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileWritePayload {
    #[serde(alias = "layer_id", alias = "layerId")]
    pub layer_id: String,
    #[serde(alias = "tile_x", alias = "tileX")]
    pub tile_x: i32,
    #[serde(alias = "tile_y", alias = "tileY")]
    pub tile_y: i32,
    #[serde(default)]
    pub version: u64,
    pub data: Vec<u8>,
}

/// Arena block metadata for a single `(layer_id, tile_x, tile_y, version)` entry inside
/// a session's single `arena.bin` backing file.
#[derive(Debug, Clone, Copy)]
struct ArenaBlockEntry {
    offset: u64,
    capacity: u64,
    compressed_len: u32,
    uncompressed_len: u32,
}

#[derive(Debug, Clone, Copy)]
struct FreeSpan {
    offset: u64,
    len: u64,
}

type ArenaTileKey = (String, i32, i32, u64);

/// Per-session block-allocated scratch arena.
///
/// Key properties:
/// - **Zero per-tile/per-version NTFS file leaks:** every layer and version for a session shares
///   a single `arena.bin` file inside `get_scratch_root(session_id)`.
/// - **Zero global `SCRATCH_IO_LOCK` serialization:** each session holds its own independent mutex
///   and cached open `File` handle, so concurrent sessions never serialize on each other.
/// - **Free-list block allocator with adjacent-span coalescing & tail truncation:** overwriting or
///   GC-reclaiming orphaned history versions immediately recycles space and shrinks the arena file.
struct SessionArena {
    session_dir: PathBuf,
    arena_path: PathBuf,
    file: Option<File>,
    end_offset: u64,
    entries: HashMap<ArenaTileKey, ArenaBlockEntry>,
    free_list: Vec<FreeSpan>,
}

impl SessionArena {
    fn new(session_id: &str) -> Self {
        let session_dir = get_scratch_root(session_id);
        let arena_path = session_dir.join("arena.bin");
        Self {
            session_dir,
            arena_path,
            file: None,
            end_offset: 0,
            entries: HashMap::new(),
            free_list: Vec::new(),
        }
    }

    fn ensure_open(&mut self) -> Result<&mut File, String> {
        if self.file.is_none() {
            if !self.session_dir.exists() {
                std::fs::create_dir_all(&self.session_dir)
                    .map_err(|e| format!("Failed to create scratch dir: {}", e))?;
            }
            let f = OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(&self.arena_path)
                .map_err(|e| {
                    format!(
                        "Failed to open scratch arena {}: {}",
                        self.arena_path.display(),
                        e
                    )
                })?;
            if self.entries.is_empty() && self.free_list.is_empty() {
                // Truncate any leftover dead prefix from a prior crashed session before indexing.
                let _ = f.set_len(0);
                self.end_offset = 0;
            } else {
                self.end_offset = f.metadata().map(|m| m.len()).unwrap_or(0);
            }
            self.file = Some(f);
        }
        Ok(self.file.as_mut().unwrap())
    }

    fn release_block(&mut self, offset: u64, capacity: u64) {
        if capacity == 0 {
            return;
        }
        self.free_list.push(FreeSpan {
            offset,
            len: capacity,
        });
        self.coalesce_and_truncate_tail();
    }

    fn coalesce_and_truncate_tail(&mut self) {
        if self.free_list.is_empty() {
            return;
        }
        self.free_list.sort_by_key(|s| s.offset);
        let mut merged: Vec<FreeSpan> = Vec::with_capacity(self.free_list.len());
        for span in self.free_list.drain(..) {
            if let Some(last) = merged.last_mut() {
                if last.offset.saturating_add(last.len) >= span.offset {
                    let end = (last.offset + last.len).max(span.offset + span.len);
                    last.len = end - last.offset;
                    continue;
                }
            }
            merged.push(span);
        }
        while let Some(last) = merged.last() {
            if last.offset + last.len >= self.end_offset {
                self.end_offset = last.offset;
                merged.pop();
            } else {
                break;
            }
        }
        self.free_list = merged;
        if let Some(ref f) = self.file {
            let _ = f.set_len(self.end_offset);
        }
    }

    fn alloc_block(&mut self, need: u64) -> (u64, u64) {
        let mut best_idx: Option<usize> = None;
        let mut best_len = u64::MAX;
        for (i, span) in self.free_list.iter().enumerate() {
            if span.len >= need && span.len < best_len {
                best_len = span.len;
                best_idx = Some(i);
            }
        }
        if let Some(idx) = best_idx {
            let span = self.free_list.swap_remove(idx);
            let rem = span.len - need;
            if rem >= 64 {
                self.free_list.push(FreeSpan {
                    offset: span.offset + need,
                    len: rem,
                });
                (span.offset, need)
            } else {
                (span.offset, span.len)
            }
        } else {
            let off = self.end_offset;
            self.end_offset = self.end_offset.saturating_add(need);
            (off, need)
        }
    }
}

static SCRATCH_SESSIONS: LazyLock<FastRwLock<HashMap<String, Arc<FastMutex<SessionArena>>>>> =
    LazyLock::new(|| FastRwLock::new(HashMap::new()));

static CUSTOM_SCRATCH_BASE: LazyLock<RwLock<Option<PathBuf>>> = LazyLock::new(|| RwLock::new(None));

static SCRATCH_LZ4_ENABLED: AtomicBool = AtomicBool::new(true);

const RAW_TILE_FLAG: u32 = 0x8000_0000;
const RAW_TILE_LEN_MASK: u32 = 0x7fff_ffff;

pub fn set_custom_scratch_dir(dir: Option<PathBuf>) {
    let prev_base = get_scratch_base_dir();
    if let Ok(mut guard) = CUSTOM_SCRATCH_BASE.write() {
        *guard = dir;
    }
    let next_base = get_scratch_base_dir();
    if prev_base == next_base {
        return;
    }
    // Evict empty/unused cached sessions so subsequent writes open inside the new scratch root
    // and unlink their empty `arena.bin` files from the old directory.
    let mut sessions = SCRATCH_SESSIONS.write();
    sessions.retain(|_, arena_arc| {
        let mut arena = arena_arc.lock();
        if arena.entries.is_empty() {
            arena.file.take();
            let _ = std::fs::remove_file(&arena.arena_path);
            let _ = std::fs::remove_dir(&arena.session_dir);
            false
        } else {
            true
        }
    });
}

pub fn set_scratch_compression_enabled(enabled: bool) {
    SCRATCH_LZ4_ENABLED.store(enabled, Ordering::Relaxed);
}

pub fn is_scratch_compression_enabled() -> bool {
    SCRATCH_LZ4_ENABLED.load(Ordering::Relaxed)
}

pub fn get_scratch_base_dir() -> PathBuf {
    if let Ok(guard) = CUSTOM_SCRATCH_BASE.read() {
        if let Some(custom) = guard.as_ref() {
            return custom.join("inkstudio_scratch");
        }
    }
    default_scratch_base_dir()
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn default_scratch_base_dir() -> PathBuf {
    std::env::temp_dir().join("inkstudio_scratch")
}

/// macOS keeps them in the app's cache folder: per user, and left out of backups.
#[cfg(target_os = "macos")]
fn default_scratch_base_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .map(|home| home.join("Library/Caches/com.inkstudio.app/inkstudio_scratch"))
        .unwrap_or_else(|| std::env::temp_dir().join("inkstudio_scratch"))
}

/// Linux keeps scratch tiles off `/tmp`, which is often a RAM-backed `tmpfs`: spilling tiles
/// there under memory pressure would only hasten an OOM kill. Resolved once per process.
#[cfg(target_os = "linux")]
fn default_scratch_base_dir() -> PathBuf {
    static DEFAULT_BASE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    DEFAULT_BASE
        .get_or_init(|| {
            let uid = unsafe { libc::getuid() };
            resolve_linux_scratch_base(
                crate::xdg_dirs::app_cache_dir(),
                uid,
                |dir| crate::xdg_dirs::ensure_private_dir(dir, uid),
                std::env::temp_dir(),
            )
        })
        .clone()
}

/// Order: `$XDG_CACHE_HOME`/`~/.cache` app folder, then a private per-UID folder on the
/// disk-backed `/var/tmp`, and only then the system temp dir. `inkstudio_undo` sits next to
/// the returned folder (see `system_perf::get_undo_cache_base_dir`), so each candidate's parent
/// is per-user too.
#[cfg(any(target_os = "linux", test))]
fn resolve_linux_scratch_base(
    cache_dir: Option<PathBuf>,
    uid: u32,
    var_tmp_usable: impl FnOnce(&std::path::Path) -> bool,
    temp_dir: PathBuf,
) -> PathBuf {
    if let Some(cache) = cache_dir {
        return cache.join("inkstudio_scratch");
    }
    let var_tmp = crate::xdg_dirs::var_tmp_user_dir(uid);
    if var_tmp_usable(&var_tmp) {
        return var_tmp.join("inkstudio_scratch");
    }
    temp_dir.join("inkstudio_scratch")
}

#[cfg(test)]
mod linux_scratch_base_tests {
    use super::resolve_linux_scratch_base;
    use std::path::PathBuf;

    #[test]
    fn prefers_xdg_cache_folder() {
        let base = resolve_linux_scratch_base(
            Some(PathBuf::from("/home/u/.cache/com.inkstudio.app")),
            1000,
            |_| panic!("/var/tmp must not be probed when a cache dir exists"),
            PathBuf::from("/tmp"),
        );
        assert_eq!(base, PathBuf::from("/home/u/.cache/com.inkstudio.app/inkstudio_scratch"));
    }

    #[test]
    fn without_home_uses_private_var_tmp_folder() {
        let base = resolve_linux_scratch_base(None, 1000, |_| true, PathBuf::from("/tmp"));
        assert_eq!(base, PathBuf::from("/var/tmp/inkstudio_1000/inkstudio_scratch"));
        assert!(!base.starts_with("/tmp"));
    }

    #[test]
    fn falls_back_to_temp_dir_only_when_var_tmp_is_unsafe() {
        let base = resolve_linux_scratch_base(None, 1000, |_| false, PathBuf::from("/tmp"));
        assert_eq!(base, PathBuf::from("/tmp/inkstudio_scratch"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn default_base_is_not_in_tmp_when_home_is_set() {
        if std::env::var_os("HOME").is_none() {
            return;
        }
        let base = super::default_scratch_base_dir();
        assert!(!base.starts_with(std::env::temp_dir()), "scratch base {base:?} is in temp dir");
        assert!(base.ends_with("inkstudio_scratch"));
    }
}

const MAX_UNCOMPRESSED_TILE_BYTES: usize = 4 * 1024 * 1024; // 4 MB max per 256x256 tile
const MAX_COMPRESSED_TILE_BYTES: u32 = 8 * 1024 * 1024; // 8 MB max compressed payload
const MAX_TILES_PER_BATCH: usize = 4096;
const MIN_TILE_RECORD_BYTES: usize = 2 + 4 + 4 + 4; // layerIdLen(u16) + tx(i32) + ty(i32) + dataLen(u32)

fn get_or_create_session_arena(session_id: &str) -> Arc<FastMutex<SessionArena>> {
    if let Some(existing) = SCRATCH_SESSIONS.read().get(session_id) {
        return Arc::clone(existing);
    }
    let mut map = SCRATCH_SESSIONS.write();
    Arc::clone(
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(FastMutex::new(SessionArena::new(session_id)))),
    )
}

/// Packs a batch of tiles into the compact binary frame:
/// `[count:u32][layerIdLen:u16, layerId(utf8), tx:i32, ty:i32, dataLen:u32, data]...` (all LE)
#[allow(dead_code)]
pub fn pack_tile_batch(tiles: &[TileWritePayload]) -> Result<Vec<u8>, String> {
    if tiles.len() > MAX_TILES_PER_BATCH {
        return Err("Tile batch exceeds maximum allowed tile count".to_string());
    }
    let mut total_size: usize = 4;
    for tile in tiles {
        let lid_len = tile.layer_id.len();
        if lid_len > u16::MAX as usize {
            return Err("Layer ID exceeds u16 length limit".to_string());
        }
        if tile.data.len() > MAX_UNCOMPRESSED_TILE_BYTES {
            return Err("Tile uncompressed payload exceeds 4 MB safety ceiling".to_string());
        }
        total_size = total_size
            .checked_add(MIN_TILE_RECORD_BYTES)
            .and_then(|n| n.checked_add(lid_len))
            .and_then(|n| n.checked_add(tile.data.len()))
            .ok_or_else(|| "Tile batch size overflow".to_string())?;
    }

    let mut out = Vec::with_capacity(total_size);
    out.extend_from_slice(&(tiles.len() as u32).to_le_bytes());
    for tile in tiles {
        let lid_bytes = tile.layer_id.as_bytes();
        out.extend_from_slice(&(lid_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(lid_bytes);
        out.extend_from_slice(&tile.tile_x.to_le_bytes());
        out.extend_from_slice(&tile.tile_y.to_le_bytes());
        out.extend_from_slice(&(tile.data.len() as u32).to_le_bytes());
        out.extend_from_slice(&tile.data);
    }
    Ok(out)
}

/// Unpacks a compact binary tile batch frame:
/// `[count:u32][layerIdLen:u16, layerId(utf8), tx:i32, ty:i32, dataLen:u32, data]...` (all LE)
#[cfg(test)]
pub fn unpack_tile_batch(bytes: &[u8]) -> Result<Vec<TileWritePayload>, String> {
    if bytes.len() < 4 {
        return Err("Truncated tile batch header".to_string());
    }
    let count = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
    if count > MAX_TILES_PER_BATCH {
        return Err("Tile batch count exceeds safety ceiling".to_string());
    }
    if count > (bytes.len() - 4) / MIN_TILE_RECORD_BYTES {
        return Err("Truncated tile batch payload".to_string());
    }

    let mut offset = 4usize;
    let mut tiles = Vec::with_capacity(count);

    for _ in 0..count {
        let lid_len_end = offset
            .checked_add(2)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| "Truncated tile record layerIdLen".to_string())?;
        let layer_id_len =
            u16::from_le_bytes(bytes[offset..lid_len_end].try_into().unwrap()) as usize;
        offset = lid_len_end;

        let lid_end = offset
            .checked_add(layer_id_len)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| "Truncated tile record layerId".to_string())?;
        let layer_id = std::str::from_utf8(&bytes[offset..lid_end])
            .map_err(|_| "Invalid UTF-8 in tile record layerId".to_string())?
            .to_string();
        offset = lid_end;

        let meta_end = offset
            .checked_add(12)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| "Truncated tile record metadata".to_string())?;
        let tile_x = i32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap());
        let tile_y = i32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap());
        let data_len =
            u32::from_le_bytes(bytes[offset + 8..offset + 12].try_into().unwrap()) as usize;
        offset = meta_end;

        if data_len > MAX_UNCOMPRESSED_TILE_BYTES {
            return Err("Tile uncompressed payload exceeds 4 MB safety ceiling".to_string());
        }

        let data_end = offset
            .checked_add(data_len)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| "Truncated tile record data".to_string())?;
        let data = bytes[offset..data_end].to_vec();
        offset = data_end;

        tiles.push(TileWritePayload {
            layer_id,
            tile_x,
            tile_y,
            version: 0,
            data,
        });
    }

    if offset != bytes.len() {
        return Err("Unexpected trailing bytes in tile batch payload".to_string());
    }

    Ok(tiles)
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub fn get_scratch_root(session_id: &str) -> PathBuf {
    let safe_session = sanitize_session_dir_name(session_id);
    get_scratch_base_dir().join(safe_session)
}

fn sanitize_session_dir_name(session_id: &str) -> String {
    let s: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.is_empty() {
        format!("default_{:08x}", fnv1a64(session_id.as_bytes()) as u32)
    } else if s == session_id {
        s
    } else {
        // Disambiguate colliding sanitized names (e.g. `doc:1` vs `doc_1`).
        format!("{}_{:016x}", s, fnv1a64(session_id.as_bytes()))
    }
}

/// Synchronous in-process scratch disk initialization used directly by `ink-engine`
/// (zero Tauri IPC).
pub fn init_scratch_disk_sync(session_id: &str) -> Result<PathBuf, String> {
    let dir = get_scratch_root(session_id);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create scratch directory: {}", e))?;
    let _ = get_or_create_session_arena(session_id);
    Ok(dir)
}

#[cfg(test)]
pub async fn init_scratch_disk(session_id: &str) -> Result<PathBuf, String> {
    let sid = session_id.to_string();
    tokio::task::spawn_blocking(move || init_scratch_disk_sync(&sid))
        .await
        .map_err(|e| format!("Scratch disk init worker failed: {}", e))?
}

struct PreparedArenaWrite {
    key: ArenaTileKey,
    uncompressed_len: u32,
    payload: Vec<u8>,
}

/// Synchronous in-process scratch disk tile writer used directly by `ink-engine`'s L3 tier.
/// Compresses off-lock and writes into the session's cached single-file block arena (`arena.bin`).
pub fn write_tiles_sync(
    session_id: &str,
    tiles: Vec<TileWritePayload>,
) -> Result<usize, String> {
    if tiles.is_empty() {
        return Ok(0);
    }

    let use_lz4 = is_scratch_compression_enabled();
    let count_written = tiles.len();
    let mut prepared = Vec::with_capacity(count_written);

    // Perform LZ4 compression completely outside any session mutex!
    for tile in tiles {
        if tile.data.len() > MAX_UNCOMPRESSED_TILE_BYTES {
            return Err("Tile uncompressed payload exceeds 4 MB safety ceiling".to_string());
        }
        let raw_len = tile.data.len() as u32;
        let (uncompressed_len, payload) = if use_lz4 {
            (raw_len, lz4_flex::compress_prepend_size(&tile.data))
        } else {
            (raw_len | RAW_TILE_FLAG, tile.data)
        };
        if payload.len() as u32 > MAX_COMPRESSED_TILE_BYTES {
            return Err("Compressed tile payload exceeds 8 MB safety ceiling".to_string());
        }
        prepared.push(PreparedArenaWrite {
            key: (tile.layer_id, tile.tile_x, tile.tile_y, tile.version),
            uncompressed_len,
            payload,
        });
    }

    let arena_arc = get_or_create_session_arena(session_id);
    let mut arena = arena_arc.lock();
    let _ = arena.ensure_open()?;

    for item in prepared {
        let compressed_len = item.payload.len() as u32;
        let need = compressed_len as u64;
        // Allocate a fresh block FIRST and keep any existing entry intact until seek+write succeed
        // so ENOSPC / disk errors never corrupt the index or drop the previous version!
        let (write_offset, capacity) = arena.alloc_block(need);

        let write_res = (|| -> Result<(), String> {
            let f = arena.ensure_open()?;
            f.seek(SeekFrom::Start(write_offset))
                .map_err(|e| format!("Failed to seek scratch arena: {}", e))?;
            f.write_all(&item.payload)
                .map_err(|e| format!("Failed to write scratch arena: {}", e))?;
            Ok(())
        })();
        if let Err(err) = write_res {
            arena.release_block(write_offset, capacity);
            return Err(err);
        }

        if let Some(prev) = arena.entries.insert(
            item.key,
            ArenaBlockEntry {
                offset: write_offset,
                capacity,
                compressed_len,
                uncompressed_len: item.uncompressed_len,
            },
        ) {
            arena.release_block(prev.offset, prev.capacity);
        }
    }

    if let Some(ref mut f) = arena.file {
        f.flush()
            .map_err(|e| format!("Failed to flush scratch arena: {}", e))?;
    }

    Ok(count_written)
}

#[cfg(test)]
pub async fn write_tiles(
    session_id: &str,
    tiles: Vec<TileWritePayload>,
) -> Result<usize, String> {
    if tiles.is_empty() {
        return Ok(0);
    }
    let sid = session_id.to_string();
    tokio::task::spawn_blocking(move || write_tiles_sync(&sid, tiles))
        .await
        .map_err(|e| format!("Scratch disk write worker failed: {}", e))?
}

/// Synchronous in-process versioned scratch disk tile reader (zero Tauri IPC).
/// Reads from the session's cached `arena.bin` handle and LZ4-decompresses completely off-lock.
pub fn read_tile_versioned_sync(
    session_id: &str,
    layer_id: &str,
    tile_x: i32,
    tile_y: i32,
    version: u64,
) -> Result<Vec<u8>, String> {
    let arena_arc = {
        SCRATCH_SESSIONS
            .read()
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                format!(
                    "Scratch session not found (session={}, layer={}, tile=[{}, {}], v={})",
                    session_id, layer_id, tile_x, tile_y, version
                )
            })?
    };

    let (entry, compressed_buf) = {
        let mut arena = arena_arc.lock();
        let entry = arena
            .entries
            .get(&(layer_id.to_string(), tile_x, tile_y, version))
            .copied()
            .or_else(|| {
                if version == 0 {
                    arena
                        .entries
                        .iter()
                        .find(|((lid, tx, ty, _), _)| {
                            lid == layer_id && *tx == tile_x && *ty == tile_y
                        })
                        .map(|(_, e)| *e)
                } else {
                    None
                }
            })
            .ok_or_else(|| {
                format!(
                    "Tile not found in scratch arena (session={}, layer={}, tile=[{}, {}], v={})",
                    session_id, layer_id, tile_x, tile_y, version
                )
            })?;

        let logical_uncompressed_len = (entry.uncompressed_len & RAW_TILE_LEN_MASK) as usize;
        if entry.compressed_len == 0
            || entry.compressed_len > MAX_COMPRESSED_TILE_BYTES
            || logical_uncompressed_len > MAX_UNCOMPRESSED_TILE_BYTES
        {
            return Err("Corrupt or oversized tile arena entry".to_string());
        }

        let f = arena.ensure_open()?;
        f.seek(SeekFrom::Start(entry.offset))
            .map_err(|e| format!("Failed to seek to tile offset {}: {}", entry.offset, e))?;

        let mut buf = vec![0u8; entry.compressed_len as usize];
        f.read_exact(&mut buf)
            .map_err(|e| format!("Failed to read compressed tile bytes: {}", e))?;

        (entry, buf)
    };

    // LZ4 decompression runs completely outside the per-session arena mutex!
    let is_raw_tile = (entry.uncompressed_len & RAW_TILE_FLAG) != 0;
    if is_raw_tile {
        return Ok(compressed_buf);
    }

    if compressed_buf.len() < 4 {
        return Err("Corrupt LZ4 tile header".to_string());
    }
    let declared_uncompressed =
        u32::from_le_bytes(compressed_buf[0..4].try_into().unwrap()) as usize;
    if declared_uncompressed > MAX_UNCOMPRESSED_TILE_BYTES {
        return Err("LZ4 declared uncompressed size exceeds 4 MB safety ceiling".to_string());
    }

    lz4_flex::decompress_size_prepended(&compressed_buf)
        .map_err(|e| format!("LZ4 decompression failed: {}", e))
}

/// Backward-compatible unversioned tile read (looks up version `0` or matching `(layer_id, tx, ty)`).
pub fn read_tile_sync(
    session_id: &str,
    layer_id: &str,
    tile_x: i32,
    tile_y: i32,
) -> Result<Vec<u8>, String> {
    read_tile_versioned_sync(session_id, layer_id, tile_x, tile_y, 0)
}

/// Reclaims dead/orphaned versioned entries in `session_id`'s arena that are no longer in
/// `live_keys`, coalescing freed spans and truncating trailing free space off `arena.bin`.
pub fn retain_session_tiles_sync(
    session_id: &str,
    live_keys: &HashSet<(String, i32, i32, u64)>,
) -> Result<usize, String> {
    let maybe_arc = SCRATCH_SESSIONS.read().get(session_id).cloned();
    let Some(arena_arc) = maybe_arc else {
        return Ok(0);
    };
    let mut arena = arena_arc.lock();
    let dead_keys: Vec<ArenaTileKey> = arena
        .entries
        .keys()
        .filter(|k| !live_keys.contains(*k))
        .cloned()
        .collect();
    let removed = dead_keys.len();
    for key in dead_keys {
        if let Some(entry) = arena.entries.remove(&key) {
            arena.free_list.push(FreeSpan {
                offset: entry.offset,
                len: entry.capacity,
            });
        }
    }
    if removed > 0 {
        arena.coalesce_and_truncate_tail();
    }
    Ok(removed)
}

#[cfg(test)]
pub async fn read_tile(
    session_id: &str,
    layer_id: &str,
    tile_x: i32,
    tile_y: i32,
) -> Result<Vec<u8>, String> {
    let sid = session_id.to_string();
    let lid = layer_id.to_string();
    tokio::task::spawn_blocking(move || read_tile_sync(&sid, &lid, tile_x, tile_y))
        .await
        .map_err(|e| format!("Scratch disk read worker failed: {}", e))?
}

/// Synchronous in-process scratch disk cleanup used directly by `ink-engine`.
pub fn clear_scratch_disk_sync(session_id: &str) -> Result<(), String> {
    // The arena remembers the directory it was actually opened in. After
    // `set_custom_scratch_dir` moved the scratch root, `get_scratch_root(session_id)` points at
    // the NEW base while the live `arena.bin` still sits under the OLD one: remove both.
    let mut dirs: Vec<PathBuf> = Vec::with_capacity(2);
    if let Some(arena_arc) = SCRATCH_SESSIONS.write().remove(session_id) {
        let mut arena = arena_arc.lock();
        // Close cached File handle BEFORE removing directory on Windows (prevents sharing violation!)
        arena.file.take();
        arena.entries.clear();
        arena.free_list.clear();
        dirs.push(arena.session_dir.clone());
    }
    let current = get_scratch_root(session_id);
    if !dirs.contains(&current) {
        dirs.push(current);
    }

    let mut first_err: Option<String> = None;
    for dir in dirs {
        if dir.exists() {
            if let Err(e) = std::fs::remove_dir_all(&dir) {
                first_err.get_or_insert_with(|| {
                    format!("Failed to remove scratch directory {}: {}", dir.display(), e)
                });
            }
        }
    }
    match first_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// Directory name a session's scratch arena lives in under the scratch base
/// (same sanitization + FNV-1a disambiguation as `get_scratch_root`).
pub fn scratch_session_dir_name(session_id: &str) -> String {
    sanitize_session_dir_name(session_id)
}

/// Directories of every live (cached) scratch session, wherever their arena was opened.
pub fn live_scratch_session_dirs() -> Vec<PathBuf> {
    SCRATCH_SESSIONS
        .read()
        .values()
        .map(|a| a.lock().session_dir.clone())
        .collect()
}

#[cfg(test)]
pub async fn clear_scratch_disk(session_id: &str) -> Result<(), String> {
    let sid = session_id.to_string();
    tokio::task::spawn_blocking(move || clear_scratch_disk_sync(&sid))
        .await
        .map_err(|e| format!("Scratch disk clear worker failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_scratch_disk_roundtrip() {
        let session_id = format!(
            "test_session_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );

        let _ = init_scratch_disk(&session_id).await.expect("init failed");

        let test_data_1 = vec![42u8; 8192]; // 1-bit tile 8KB
        let test_data_2 = vec![127u8; 65536]; // 8-bit tile 64KB
        let test_data_3 = vec![255u8; 262144]; // 32-bit tile 256KB

        let tiles = vec![
            TileWritePayload {
                layer_id: "layer_mono".to_string(),
                tile_x: 0,
                tile_y: 0,
                version: 1,
                data: test_data_1.clone(),
            },
            TileWritePayload {
                layer_id: "layer_gray".to_string(),
                tile_x: 1,
                tile_y: 0,
                version: 2,
                data: test_data_2.clone(),
            },
            TileWritePayload {
                layer_id: "layer_color".to_string(),
                tile_x: 0,
                tile_y: 1,
                version: 3,
                data: test_data_3.clone(),
            },
        ];

        let count = write_tiles(&session_id, tiles).await.expect("write failed");
        assert_eq!(count, 3);

        // Read each back
        let read_1 = read_tile(&session_id, "layer_mono", 0, 0)
            .await
            .expect("read 1 failed");
        assert_eq!(read_1, test_data_1);

        let read_2 = read_tile(&session_id, "layer_gray", 1, 0)
            .await
            .expect("read 2 failed");
        assert_eq!(read_2, test_data_2);

        let read_3 = read_tile(&session_id, "layer_color", 0, 1)
            .await
            .expect("read 3 failed");
        assert_eq!(read_3, test_data_3);

        // Verify ONLY 1 arena.bin file exists in session root (zero per-layer / per-version NTFS leaks!)
        let files: Vec<_> = std::fs::read_dir(get_scratch_root(&session_id))
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(
            files.len(),
            1,
            "Session scratch directory must contain exactly one arena.bin file"
        );

        // Clear scratch disk
        clear_scratch_disk(&session_id).await.expect("clear failed");
        assert!(!get_scratch_root(&session_id).exists());
    }

    #[tokio::test]
    async fn test_scratch_disk_versioned_arena_freelist_gc_zero_file_leaks() {
        let session_id = format!(
            "test_arena_gc_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let _ = init_scratch_disk(&session_id).await.expect("init failed");

        // Write 100 distinct versions across multiple layers — must create ONLY 1 arena.bin file!
        let mut batch = Vec::new();
        for v in 1u64..=100 {
            let mut data = vec![0u8; 4096];
            for (i, b) in data.iter_mut().enumerate() {
                *b = ((i as u64).wrapping_mul(31).wrapping_add(v * 17)) as u8;
            }
            batch.push(TileWritePayload {
                layer_id: format!("layer_{}", v % 4),
                tile_x: (v % 3) as i32,
                tile_y: (v / 3) as i32,
                version: v,
                data,
            });
        }
        assert_eq!(write_tiles(&session_id, batch).await.unwrap(), 100);

        let root = get_scratch_root(&session_id);
        let entries_on_disk: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(
            entries_on_disk.len(),
            1,
            "100 tile versions across 4 layers must stay in 1 arena.bin file, never 200 files!"
        );
        let size_before_gc = std::fs::metadata(root.join("arena.bin")).unwrap().len();
        assert!(size_before_gc > 0);

        // Retain ONLY versions 1..=5; versions 6..=100 must be GC'd & tail truncated!
        let mut live = HashSet::new();
        for v in 1u64..=5 {
            live.insert((format!("layer_{}", v % 4), (v % 3) as i32, (v / 3) as i32, v));
        }
        let reclaimed = retain_session_tiles_sync(&session_id, &live).unwrap();
        assert_eq!(reclaimed, 95);

        let size_after_gc = std::fs::metadata(root.join("arena.bin")).unwrap().len();
        assert!(
            size_after_gc < size_before_gc,
            "Arena file must shrink after tail-block GC ({size_after_gc} < {size_before_gc})"
        );

        // Surviving versions read back bit-exact; GC'd versions return Err
        let v3 = read_tile_versioned_sync(&session_id, "layer_3", 0, 1, 3).unwrap();
        assert_eq!(v3.len(), 4096);
        assert!(read_tile_versioned_sync(&session_id, "layer_0", 2, 2, 8).is_err());

        clear_scratch_disk(&session_id).await.expect("clear failed");
    }

    #[tokio::test]
    async fn test_scratch_disk_uncompressed_mode_roundtrip() {
        let session_id = format!(
            "test_raw_session_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        set_scratch_compression_enabled(false);
        let _ = init_scratch_disk(&session_id).await.expect("init failed");
        let payload = vec![0x5Au8; 65536];
        let count = write_tiles(
            &session_id,
            vec![TileWritePayload {
                layer_id: "raw_layer".to_string(),
                tile_x: 2,
                tile_y: 3,
                version: 7,
                data: payload.clone(),
            }],
        )
        .await
        .expect("raw write failed");
        assert_eq!(count, 1);

        let read_back = read_tile_versioned_sync(&session_id, "raw_layer", 2, 3, 7)
            .expect("raw read failed");
        assert_eq!(read_back, payload);

        set_scratch_compression_enabled(true);
        clear_scratch_disk(&session_id).await.expect("clear failed");
    }

    #[test]
    fn test_tile_batch_pack_unpack_roundtrip() {
        let tiles = vec![
            TileWritePayload {
                layer_id: "layer_alpha".to_string(),
                tile_x: -5,
                tile_y: 12,
                version: 0,
                data: vec![0, 1, 2, 255, 128],
            },
            TileWritePayload {
                layer_id: "レイヤー_2".to_string(),
                tile_x: 0,
                tile_y: -999,
                version: 0,
                data: vec![42u8; 8192],
            },
            TileWritePayload {
                layer_id: "empty_tile".to_string(),
                tile_x: 3,
                tile_y: 4,
                version: 0,
                data: Vec::new(),
            },
        ];

        let packed = pack_tile_batch(&tiles).expect("pack failed");
        let unpacked = unpack_tile_batch(&packed).expect("unpack failed");

        assert_eq!(unpacked.len(), tiles.len());
        for (a, b) in tiles.iter().zip(unpacked.iter()) {
            assert_eq!(a.layer_id, b.layer_id);
            assert_eq!(a.tile_x, b.tile_x);
            assert_eq!(a.tile_y, b.tile_y);
            assert_eq!(a.data, b.data);
        }

        // Empty batch roundtrip
        let empty = pack_tile_batch(&[]).expect("pack empty failed");
        assert_eq!(empty, 0u32.to_le_bytes());
        assert!(unpack_tile_batch(&empty)
            .expect("unpack empty failed")
            .is_empty());
    }

    #[test]
    fn test_tile_batch_unpack_rejects_malformed_frames() {
        // Too short header
        assert!(unpack_tile_batch(&[1, 0]).is_err());

        // Bogus huge count (OOM guard)
        let mut bogus = Vec::new();
        bogus.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(unpack_tile_batch(&bogus).is_err());

        // Truncated data and trailing bytes
        let valid = pack_tile_batch(&[TileWritePayload {
            layer_id: "l1".to_string(),
            tile_x: 1,
            tile_y: 2,
            version: 0,
            data: vec![10, 20, 30],
        }])
        .unwrap();

        assert!(unpack_tile_batch(&valid[..valid.len() - 1]).is_err());

        let mut with_trailing = valid.clone();
        with_trailing.push(0xAA);
        assert!(unpack_tile_batch(&with_trailing).is_err());

        // Oversized tile dataLen (> 4 MB)
        let mut oversized = Vec::new();
        oversized.extend_from_slice(&1u32.to_le_bytes());
        oversized.extend_from_slice(&2u16.to_le_bytes());
        oversized.extend_from_slice(b"l1");
        oversized.extend_from_slice(&0i32.to_le_bytes());
        oversized.extend_from_slice(&0i32.to_le_bytes());
        oversized.extend_from_slice(&((MAX_UNCOMPRESSED_TILE_BYTES + 1) as u32).to_le_bytes());
        assert!(unpack_tile_batch(&oversized).is_err());
    }
}
