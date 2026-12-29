use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    net::{SocketAddr, UdpSocket},
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Instant,
};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, oneshot, Notify, OwnedSemaphorePermit, Semaphore};
use tower_http::cors::{AllowOrigin, CorsLayer};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const CLIENT_CHANNEL_CAPACITY: usize = 2048;
const MAX_WS_MESSAGE_BYTES: usize = 8 * 1024 * 1024; // 8 MB
const MAX_CONCURRENT_CLIENTS: usize = 16;
const WS_PING_INTERVAL_SECS: u64 = 25;

// Binary wire protocol constants (must stay aligned with src/services/multiplayerService.ts)
const BINARY_MAGIC_0: u8 = 0x49; // 'I'
const BINARY_MAGIC_1: u8 = 0x4e; // 'N'
const BINARY_HEADER_BYTES: usize = 11;

const CODE_STROKE_START: u8 = 0x01;
const CODE_STROKE_CHUNK: u8 = 0x02;
const CODE_STROKE_FINISH: u8 = 0x03;
const CODE_TILE_DELTA: u8 = 0x04;
const CODE_CURSOR_MOVE: u8 = 0x05;
const CODE_SELECTIVE_UNDO: u8 = 0x06;
const CODE_BRUSH_ASSET_DATA: u8 = 0x07;
const CODE_BRUSH_ASSET_REQUEST: u8 = 0x08;
const CODE_LAYER_MASK_DATA: u8 = 0x09;
const CODE_CAMERA_SYNC: u8 = 0x0a;
const CODE_BRUSH_PROFILE_DATA: u8 = 0x0b;
const CODE_BRUSH_PROFILE_REQUEST: u8 = 0x0c;
const CODE_STROKE_CHUNK_V2: u8 = 0x0d;
const CODE_PING: u8 = 0x0e;
const CODE_PONG: u8 = 0x0f;

const STROKE_START_BINARY_VERSION: u8 = 0x02;
const PING_PAYLOAD_BYTES: usize = 12;

const MAX_CHAT_MESSAGE_CHARS: usize = 1000;

const TILE_CODEC_EMPTY: u8 = 0;
const TILE_CODEC_RAW: u8 = 1;
const TILE_CODEC_LZ4: u8 = 2;
const TILE_CODEC_SOLID: u8 = 3;
const TILE_CODEC_SUBRECT_LZ4: u8 = 4;
const TILE_PACKET_HEADER_BYTES: usize = 14;
const TILE_SUBRECT_HEADER_BYTES: usize = 6;
const TILE_SIZE_PX: i64 = 256;
const TILE_BYTES_1BIT: usize = 8192;
const TILE_BYTES_8BIT: usize = 65536;
const TILE_BYTES_32BIT: usize = 262144;
const MAX_TILE_COORD: i32 = 4096;

const MASK_FLAG_FULL_REPLACE: u8 = 0x01;
/// Same as the editor's largest canvas side (`ink_engine::MAX_CANVAS_DIM`).
const MAX_SYNC_CANVAS_DIM: u32 = 20000;

// Server-side state ceilings (prevent memory exhaustion from rogue or buggy peers)
const MAX_SYNC_LAYERS: usize = 512;
const MAX_SYNC_VECTOR_STROKES: usize = 20_000;
const MAX_OP_LOG_ENTRIES: usize = 4096;
const MAX_OP_LOG_BYTES: usize = 64 * 1024 * 1024; // 64 MB
const OP_LOG_COMPACT_STALE_THRESHOLD: usize = 32;
const MAX_STORED_TILES: usize = 16_384;
const MAX_TILE_STORE_BYTES: usize = 256 * 1024 * 1024; // 256 MB
const MAX_TILE_TOMBSTONES: usize = 4096;
const MAX_MASK_PACKETS_PER_LAYER: usize = 128;
const MAX_MASK_STORE_BYTES: usize = 32 * 1024 * 1024; // 32 MB
/// Minimum spacing between `MASK_COMPACT_REQUEST`s for the same layer.
const MASK_COMPACT_REQUEST_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);
const MAX_BRUSH_ASSET_BYTES: usize = 2 * 1024 * 1024; // 2 MB per brush asset
const MAX_BRUSH_ASSET_CACHE_ENTRIES: usize = 256;
const MAX_BRUSH_ASSET_CACHE_BYTES: usize = 64 * 1024 * 1024; // 64 MB
const MAX_BRUSH_PROFILE_BYTES: usize = 256 * 1024; // 256 KB per brush profile
const MAX_BRUSH_PROFILE_CACHE_ENTRIES: usize = 256;
const MAX_BRUSH_PROFILE_CACHE_BYTES: usize = 8 * 1024 * 1024; // 8 MB
const MAX_SYNC_RESYNC_RETRIES: usize = 2;

// Per-client message and bandwidth token bucket limits.
// Burst headroom accommodates progressive tile streaming on room join.
const CLIENT_MSG_BURST: f64 = 1000.0;
const CLIENT_MSG_REFILL_PER_SEC: f64 = 400.0;
const CLIENT_BYTES_BURST: f64 = 32.0 * 1024.0 * 1024.0;
const CLIENT_BYTES_REFILL_PER_SEC: f64 = 16.0 * 1024.0 * 1024.0;

// Connection upgrade rate limit to deter token brute-force / connection floods.
const CONNECT_BURST: f64 = 30.0;
const CONNECT_REFILL_PER_SEC: f64 = 5.0;

// Pinned official Cloudflare release for explicit verified installation.
pub const PINNED_CLOUDFLARED_VERSION: &str = "2026.11.1";
#[cfg(target_os = "windows")]
pub const PINNED_CLOUDFLARED_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/download/2026.11.1/cloudflared-windows-amd64.exe";
#[cfg(target_os = "windows")]
pub const PINNED_CLOUDFLARED_SHA256: &str =
    "341deda3db5ec498a0482254d6c38c0b7cf01a30c37bb5dd95d2216d08955e35";
// Linux hashes: the SHA256 list of the official 2026.11.1 release notes, cross-checked against
// GitHub's per-asset digests for the same release.
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub const PINNED_CLOUDFLARED_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/download/2026.11.1/cloudflared-linux-amd64";
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub const PINNED_CLOUDFLARED_SHA256: &str =
    "97bb3b02d23a5980fc9c15a1a270e692da1923f103f920d5b16d4931d5ab55e7";
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
pub const PINNED_CLOUDFLARED_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/download/2026.11.1/cloudflared-linux-arm64";
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
pub const PINNED_CLOUDFLARED_SHA256: &str =
    "b155cec3e48e489cfb8e5c602769fb8c771083018d8881d68b4d18a791567c5a";
// macOS releases are `.tgz` archives. These are GitHub's per-asset digests of the archives
// themselves; the list in the release notes hashes the binary inside them.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub const PINNED_CLOUDFLARED_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/download/2026.11.1/cloudflared-darwin-arm64.tgz";
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub const PINNED_CLOUDFLARED_SHA256: &str =
    "02fe4bcf08f2c09699cff30658228a739a0c47fb75f3653d1b8772a27ade4462";
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
pub const PINNED_CLOUDFLARED_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/download/2026.11.1/cloudflared-darwin-amd64.tgz";
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
pub const PINNED_CLOUDFLARED_SHA256: &str =
    "5e0403b188dfee71fbd9b995e7dc9910d61b661c52371935ab6475d41185632f";

/// The pinned download for this build target, if one exists.
fn pinned_cloudflared_asset() -> Option<(&'static str, &'static str)> {
    #[cfg(any(
        target_os = "windows",
        all(
            any(target_os = "linux", target_os = "macos"),
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    {
        Some((PINNED_CLOUDFLARED_URL, PINNED_CLOUDFLARED_SHA256))
    }
    #[cfg(not(any(
        target_os = "windows",
        all(
            any(target_os = "linux", target_os = "macos"),
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    )))]
    {
        None
    }
}

/// Executable name of cloudflared on this OS.
const CLOUDFLARED_BIN_NAME: &str = if cfg!(target_os = "windows") {
    "cloudflared.exe"
} else {
    "cloudflared"
};
/// The program used to download it (`curl.exe` ships with Windows 10+, `curl` on Linux and macOS).
const CURL_PROGRAM: &str = if cfg!(target_os = "windows") { "curl.exe" } else { "curl" };
const MAX_CLOUDFLARED_BYTES: u64 = 100 * 1024 * 1024; // 100 MB ceiling

static NEXT_CLIENT_ID: AtomicUsize = AtomicUsize::new(1);

#[derive(Clone, Debug)]
enum OutboundFrame {
    Text(Arc<String>),
    Binary(Arc<Vec<u8>>),
    Ping,
    Pong(Vec<u8>),
}

impl OutboundFrame {
    fn into_ws_message(self) -> Message {
        match self {
            OutboundFrame::Text(s) => {
                Message::Text(Arc::try_unwrap(s).unwrap_or_else(|arc| (*arc).clone()))
            }
            OutboundFrame::Binary(b) => {
                Message::Binary(Arc::try_unwrap(b).unwrap_or_else(|arc| (*arc).clone()))
            }
            OutboundFrame::Ping => Message::Ping(Vec::new()),
            OutboundFrame::Pong(payload) => Message::Pong(payload),
        }
    }
}

#[derive(Clone)]
struct ClientHandle {
    tx: mpsc::Sender<OutboundFrame>,
    kick: Arc<Notify>,
    /// False while a full snapshot / catch-up sync is in flight so live
    /// broadcasts never interleave out of order before the snapshot lands.
    live: bool,
    sync_in_progress: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PeerRole {
    Host,
    Editor,
    Viewer,
}

impl PeerRole {
    fn as_str(self) -> &'static str {
        match self {
            PeerRole::Host => "host",
            PeerRole::Editor => "editor",
            PeerRole::Viewer => "viewer",
        }
    }

    fn from_guest_str(s: &str) -> Option<Self> {
        match s {
            "editor" => Some(PeerRole::Editor),
            "viewer" => Some(PeerRole::Viewer),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
struct PeerRecord {
    client_id: usize,
    id: String,
    name: String,
    is_host: bool,
    role: PeerRole,
    raw: serde_json::Map<String, serde_json::Value>,
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Ord, PartialOrd)]
struct TileKey {
    layer_id: String,
    tile_x: i32,
    tile_y: i32,
}

#[derive(Clone)]
enum OpPayload {
    Text(Arc<String>),
    Binary(Arc<Vec<u8>>),
}

impl OpPayload {
    fn byte_len(&self) -> usize {
        match self {
            OpPayload::Text(s) => s.len(),
            OpPayload::Binary(b) => b.len(),
        }
    }

    fn to_outbound_frame(&self) -> OutboundFrame {
        match self {
            OpPayload::Text(s) => OutboundFrame::Text(Arc::clone(s)),
            OpPayload::Binary(b) => OutboundFrame::Binary(Arc::clone(b)),
        }
    }
}

#[derive(Clone)]
struct OpLogEntry {
    seq: u64,
    sender_client_id: Option<usize>,
    tile_key: Option<TileKey>,
    payload: OpPayload,
}

#[derive(Clone)]
struct StoredMaskPacket {
    seq: u64,
    packet: Arc<Vec<u8>>,
}

struct BrushAssetCacheEntry {
    packet: Arc<Vec<u8>>,
    last_used: u64,
}

struct BrushAssetCache {
    entries: HashMap<String, BrushAssetCacheEntry>,
    total_bytes: usize,
    clock: u64,
    max_entries: usize,
    max_bytes: usize,
}

impl BrushAssetCache {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            clock: 0,
            max_entries,
            max_bytes,
        }
    }

    fn next_tick(&mut self) -> u64 {
        self.clock = self.clock.saturating_add(1);
        self.clock
    }

    fn get(&mut self, hash: &str) -> Option<Arc<Vec<u8>>> {
        if !self.entries.contains_key(hash) {
            return None;
        }
        let tick = self.next_tick();
        if let Some(entry) = self.entries.get_mut(hash) {
            entry.last_used = tick;
            return Some(Arc::clone(&entry.packet));
        }
        None
    }

    fn insert(&mut self, hash: String, packet: Arc<Vec<u8>>) {
        let pkt_len = packet.len();
        if pkt_len > self.max_bytes || self.max_entries == 0 {
            return;
        }
        let tick = self.next_tick();
        if let Some(existing) = self.entries.get_mut(&hash) {
            let old_len = existing.packet.len();
            self.total_bytes = self
                .total_bytes
                .saturating_sub(old_len)
                .saturating_add(pkt_len);
            existing.packet = packet;
            existing.last_used = tick;
            return;
        }

        while !self.entries.is_empty()
            && (self.entries.len() >= self.max_entries
                || self.total_bytes.saturating_add(pkt_len) > self.max_bytes)
        {
            let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(removed) = self.entries.remove(&lru_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.packet.len());
            }
        }

        self.total_bytes = self.total_bytes.saturating_add(pkt_len);
        self.entries.insert(
            hash,
            BrushAssetCacheEntry {
                packet,
                last_used: tick,
            },
        );
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

#[derive(Clone)]
struct DocumentSnapshot {
    initialized: bool,
    dimensions: serde_json::Value,
    color_mode: String,
    layers: Vec<serde_json::Map<String, serde_json::Value>>,
    perspective_ruler: serde_json::Value,
    straight_ruler: serde_json::Value,
    animation_timeline: serde_json::Value,
}

impl Default for DocumentSnapshot {
    fn default() -> Self {
        Self {
            initialized: false,
            dimensions: serde_json::json!({ "width": 1920, "height": 1080 }),
            color_mode: "color".to_string(),
            layers: Vec::new(),
            perspective_ruler: serde_json::Value::Null,
            straight_ruler: serde_json::Value::Null,
            animation_timeline: serde_json::Value::Null,
        }
    }
}

struct SnapshotSyncPlan {
    snapshot_seq: u64,
    target_peer_id: String,
    join_accepted: Option<Arc<String>>,
    doc_sync_response: Arc<String>,
    tiles: Vec<Arc<Vec<u8>>>,
    masks: Vec<Arc<Vec<u8>>>,
}

struct DeltaResyncSnapshot {
    snapshot_seq: u64,
    doc_sync_response: Arc<String>,
    tiles: Vec<Arc<Vec<u8>>>,
    masks: Vec<Arc<Vec<u8>>>,
}

enum SyncPlan {
    Full(SnapshotSyncPlan),
    Incremental {
        target_peer_id: String,
        join_accepted: Option<Arc<String>>,
        since_seq: u64,
    },
}

enum HandleTextOutcome {
    None,
    PeerRegistered(String),
    StartSync {
        peer_id: Option<String>,
        plan: SyncPlan,
    },
}

struct RoomState {
    room_name: String,
    seq: u64,
    clients: HashMap<usize, ClientHandle>,
    peers: HashMap<usize, PeerRecord>,
    /// Persistent role assignment per peerId across reconnects (prevents viewer bypass via reconnect).
    peer_roles: HashMap<String, PeerRole>,
    /// Permanently banned peerIds for this room session.
    banned_peer_ids: HashSet<String>,
    host_client_id: Option<usize>,
    host_peer_id: Option<String>,
    doc: DocumentSnapshot,
    tiles: HashMap<TileKey, Arc<Vec<u8>>>,
    tile_store_bytes: usize,
    /// Authoritative latest `seq` per `TileKey` (both live tiles and tombstones) used for op_log compaction and delta resync.
    tile_latest_seq: HashMap<TileKey, u64>,
    /// Bounded recent empty-tile tombstones keyed by `TileKey` so delta resync communicates deletions after `cursor_seq`.
    tile_tombstones: HashMap<TileKey, (u64, Arc<Vec<u8>>)>,
    masks: HashMap<String, Vec<StoredMaskPacket>>,
    mask_store_bytes: usize,
    /// Layers whose stored mask history is no longer a complete replay (a packet was refused
    /// by the store limits). Further deltas are not stored until a full replace arrives, so the
    /// stored history never has gaps; the value is when we last asked the sender to compact.
    masks_incomplete: HashMap<String, Option<std::time::Instant>>,
    /// Dedicated bounded LRU cache for content-addressed `CODE_BRUSH_ASSET_DATA` packets (kept out of `op_log`).
    brush_assets: BrushAssetCache,
    /// Dedicated bounded LRU cache for content-addressed `CODE_BRUSH_PROFILE_DATA` packets (kept out of `op_log`).
    brush_profiles: BrushAssetCache,
    op_log: VecDeque<OpLogEntry>,
    op_log_bytes: usize,
    stale_op_log_entries: usize,
    /// Highest `seq` evicted from `op_log` or replaced by a full document seed.
    /// Incremental replay from `since_seq` is safe iff `since_seq >= op_log_floor && since_seq <= seq`.
    op_log_floor: u64,
}

impl RoomState {
    fn new(room_name: String) -> Self {
        Self {
            room_name,
            seq: 0,
            clients: HashMap::new(),
            peers: HashMap::new(),
            peer_roles: HashMap::new(),
            banned_peer_ids: HashSet::new(),
            host_client_id: None,
            host_peer_id: None,
            doc: DocumentSnapshot::default(),
            tiles: HashMap::new(),
            tile_store_bytes: 0,
            tile_latest_seq: HashMap::new(),
            tile_tombstones: HashMap::new(),
            masks: HashMap::new(),
            mask_store_bytes: 0,
            masks_incomplete: HashMap::new(),
            brush_assets: BrushAssetCache::new(
                MAX_BRUSH_ASSET_CACHE_ENTRIES,
                MAX_BRUSH_ASSET_CACHE_BYTES,
            ),
            brush_profiles: BrushAssetCache::new(
                MAX_BRUSH_PROFILE_CACHE_ENTRIES,
                MAX_BRUSH_PROFILE_CACHE_BYTES,
            ),
            op_log: VecDeque::new(),
            op_log_bytes: 0,
            stale_op_log_entries: 0,
            op_log_floor: 0,
        }
    }

    #[inline]
    fn is_host_client(&self, client_id: usize) -> bool {
        self.host_client_id == Some(client_id)
    }

    #[inline]
    fn client_role(&self, client_id: usize) -> PeerRole {
        if self.is_host_client(client_id) {
            return PeerRole::Host;
        }
        self.peers
            .get(&client_id)
            .map(|p| p.role)
            .unwrap_or(PeerRole::Editor)
    }

    #[inline]
    fn client_peer_id(&self, client_id: usize) -> Option<&str> {
        self.peers.get(&client_id).map(|p| p.id.as_str())
    }

    fn send_direct(&self, client_id: usize, frame: OutboundFrame) {
        if let Some(c) = self.clients.get(&client_id) {
            let _ = c.tx.try_send(frame);
        }
    }

    fn send_access_denied(&self, client_id: usize, code: &str, reason: &str, target_peer_id: Option<&str>) {
        let mut payload = serde_json::json!({
            "type": "ACCESS_DENIED",
            "code": code,
            "reason": reason,
        });
        if let Some(pid) = target_peer_id {
            payload["targetPeerId"] = serde_json::Value::String(pid.to_string());
        }
        self.send_direct(client_id, OutboundFrame::Text(Arc::new(payload.to_string())));
    }

    fn can_mutate_canvas(&self, client_id: usize) -> Result<(), (&'static str, &'static str)> {
        if self.client_role(client_id) == PeerRole::Viewer {
            return Err(("VIEWER_READONLY", "Viewers have read-only access"));
        }
        Ok(())
    }

    fn can_modify_layer(
        &self,
        client_id: usize,
        layer_id: &str,
    ) -> Result<(), (&'static str, String)> {
        let role = self.client_role(client_id);
        if role == PeerRole::Viewer {
            return Err(("VIEWER_READONLY", "Viewers have read-only access".to_string()));
        }
        if role == PeerRole::Host {
            return Ok(());
        }
        let sender_peer_id = self.client_peer_id(client_id);
        if let Some(layer) = self
            .doc
            .layers
            .iter()
            .find(|l| layer_id_of(l) == Some(layer_id))
        {
            if let Some(reserved_by) = layer.get("reservedByPeerId").and_then(value_to_peer_id) {
                if sender_peer_id != Some(reserved_by.as_str()) {
                    let owner_name = layer
                        .get("reservedByPeerName")
                        .and_then(|v| v.as_str())
                        .unwrap_or("its owner");
                    return Err((
                        "LAYER_LOCKED",
                        format!("Layer is locked by {}", owner_name),
                    ));
                }
            }
        }
        Ok(())
    }

    fn collect_layer_subtree_ids(&self, root_id: &str) -> HashSet<String> {
        let mut deleted: HashSet<String> = HashSet::new();
        deleted.insert(root_id.to_string());
        loop {
            let mut added_any = false;
            for l in &self.doc.layers {
                let Some(lid) = layer_id_of(l) else {
                    continue;
                };
                if deleted.contains(lid) {
                    continue;
                }
                if let Some(pid) = l.get("parentId").and_then(|v| v.as_str()) {
                    if deleted.contains(pid) {
                        deleted.insert(lid.to_string());
                        added_any = true;
                    }
                }
            }
            if !added_any {
                break;
            }
        }
        deleted
    }

    fn check_layer_self_or_ancestor_lock(
        &self,
        layer_id: &str,
    ) -> Result<(), (&'static str, String)> {
        let is_folder_like = |l: &serde_json::Map<String, serde_json::Value>| {
            matches!(
                l.get("type").and_then(|v| v.as_str()),
                Some("folder") | Some("frame-folder")
            )
        };
        let mut target_self_locked = false;
        let mut cur_id: Option<String> = Some(layer_id.to_string());
        let mut depth = 0usize;
        while let Some(cid) = cur_id {
            if depth >= 64 {
                break;
            }
            let Some(anc) = self.doc.layers.iter().find(|l| layer_id_of(l) == Some(cid.as_str())) else {
                break;
            };
            if anc.get("locked").and_then(|v| v.as_bool()).unwrap_or(false) {
                if cid != layer_id || is_folder_like(anc) {
                    return Err(("LAYER_LOCKED", "Group is locked".to_string()));
                }
                target_self_locked = true;
            }
            cur_id = anc.get("parentId").and_then(|v| v.as_str()).map(|s| s.to_string());
            depth += 1;
        }
        if target_self_locked {
            return Err(("LAYER_LOCKED", "Layer is locked".to_string()));
        }
        Ok(())
    }

    fn can_delete_layer(
        &self,
        client_id: usize,
        layer_id: &str,
    ) -> Result<(), (&'static str, String)> {
        let role = self.client_role(client_id);
        if role == PeerRole::Viewer {
            return Err(("VIEWER_READONLY", "Viewers cannot delete layers".to_string()));
        }
        let is_folder_like = |l: &serde_json::Map<String, serde_json::Value>| {
            matches!(
                l.get("type").and_then(|v| v.as_str()),
                Some("folder") | Some("frame-folder")
            )
        };
        let target_ids = self.collect_layer_subtree_ids(layer_id);
        // Protect locked layers, locked ancestor folders, and folders containing locked descendants for all roles
        self.check_layer_self_or_ancestor_lock(layer_id)?;
        let mut descendant_layer_locked = false;
        for layer in &self.doc.layers {
            let Some(lid) = layer_id_of(layer) else {
                continue;
            };
            if !target_ids.contains(lid) {
                continue;
            }
            if layer.get("locked").and_then(|v| v.as_bool()).unwrap_or(false) {
                if is_folder_like(layer) {
                    return Err(("LAYER_LOCKED", "Group is locked".to_string()));
                }
                descendant_layer_locked = true;
            }
        }
        if descendant_layer_locked {
            return Err(("LAYER_LOCKED", "Layer is locked".to_string()));
        }
        if role == PeerRole::Host {
            return Ok(());
        }
        let sender_peer_id = self.client_peer_id(client_id);
        for layer in &self.doc.layers {
            let Some(lid) = layer_id_of(layer) else {
                continue;
            };
            if !target_ids.contains(lid) {
                continue;
            }
            let lname = layer
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("Layer");
            if let Some(reserved_by) = layer.get("reservedByPeerId").and_then(value_to_peer_id) {
                if sender_peer_id != Some(reserved_by.as_str()) {
                    let lock_name = layer
                        .get("reservedByPeerName")
                        .and_then(|v| v.as_str())
                        .unwrap_or("another user");
                    return Err((
                        "LAYER_LOCKED",
                        format!("Cannot delete \"{}\" — locked by {}", lname, lock_name),
                    ));
                }
            }
            if let Some(owner_id) = layer.get("ownerPeerId").and_then(value_to_peer_id) {
                if sender_peer_id != Some(owner_id.as_str()) {
                    let owner_name = layer
                        .get("ownerPeerName")
                        .and_then(|v| v.as_str())
                        .unwrap_or("another user");
                    return Err((
                        "NOT_OWNER",
                        format!("Cannot delete \"{}\" — owned by {}", lname, owner_name),
                    ));
                }
            }
        }
        Ok(())
    }

    fn release_peer_locks(&mut self, target_peer_id: &str) {
        let mut unlocked_ids: Vec<String> = Vec::new();
        for layer in &mut self.doc.layers {
            let matches_lock = layer
                .get("reservedByPeerId")
                .and_then(value_to_peer_id)
                .map_or(false, |id| id == target_peer_id);
            if matches_lock {
                layer.remove("reservedByPeerId");
                layer.remove("reservedByPeerName");
                if let Some(lid) = layer_id_of(layer) {
                    unlocked_ids.push(lid.to_string());
                }
            }
        }
        for lid in unlocked_ids {
            let seq = self.next_seq();
            let upd = serde_json::json!({
                "type": "LAYER_UPDATE",
                "seq": seq,
                "layerId": lid,
                "patch": {},
                "clearedFields": ["reservedByPeerId", "reservedByPeerName"],
            });
            let text = Arc::new(upd.to_string());
            self.push_op_log(seq, None, None, OpPayload::Text(Arc::clone(&text)));
            self.broadcast_live(None, OutboundFrame::Text(text), false);
        }
    }

    fn kick_clients_for_peer(&mut self, target_peer_id: &str, code: &str, reason: &str) {
        let matching_cids: Vec<usize> = self
            .peers
            .iter()
            .filter(|(_, p)| p.id == target_peer_id)
            .map(|(&cid, _)| cid)
            .collect();
        for cid in matching_cids {
            self.send_access_denied(cid, code, reason, Some(target_peer_id));
            if let Some(removed) = self.clients.remove(&cid) {
                removed.kick.notify_one();
            }
            self.peers.remove(&cid);
        }
    }

    #[inline]
    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.saturating_add(1);
        self.seq
    }

    /// Unicasts the authoritative state of one tile for `TILE_RESYNC_REQUEST`: the stored packet,
    /// or an EMPTY tombstone when the server has no such tile.
    ///
    /// The frame is stamped with a FRESH `seq`: the guest's tile-order gate drops anything with
    /// `seq <=` the newest seq it already saw for that tile, and the stored packet still carries
    /// its original (older) seq, so resending it verbatim would be ignored. The stored packet,
    /// `op_log` and `tile_latest_seq` are left untouched.
    fn send_tile_resync_packet(&mut self, client_id: usize, key: &TileKey) {
        let seq = self.next_seq();
        let frame = match self.tiles.get(key) {
            Some(pkt) if pkt.len() >= BINARY_HEADER_BYTES => {
                let mut copy = pkt.as_ref().clone();
                copy[3..7].copy_from_slice(&(seq as u32).to_le_bytes());
                copy
            }
            _ => build_empty_tile_tombstone_packet(&key.layer_id, key.tile_x, key.tile_y, 4, seq),
        };
        self.send_direct(client_id, OutboundFrame::Binary(Arc::new(frame)));
    }

    /// `(columns, rows)` of the document's 256-px tile grid, `None` when unknown or huge.
    fn document_tile_grid(&self) -> Option<(i32, i32)> {
        let w = self.doc.dimensions.get("width")?.as_u64()?;
        let h = self.doc.dimensions.get("height")?.as_u64()?;
        if w == 0 || h == 0 {
            return None;
        }
        let cols = w.div_ceil(256);
        let rows = h.div_ceil(256);
        if cols * rows > 4096 || cols > MAX_TILE_COORD as u64 || rows > MAX_TILE_COORD as u64 {
            return None;
        }
        Some((cols as i32, rows as i32))
    }

    #[inline]
    fn is_op_entry_stale(&self, entry: &OpLogEntry) -> bool {
        let Some(ref key) = entry.tile_key else {
            return false;
        };
        self.tile_latest_seq
            .get(key)
            .map_or(false, |&latest| entry.seq < latest)
    }

    fn compact_op_log(&mut self) {
        if self.op_log.is_empty() {
            self.stale_op_log_entries = 0;
            return;
        }
        let mut new_bytes = 0usize;
        let tile_latest = &self.tile_latest_seq;
        self.op_log.retain(|entry| {
            let stale = entry
                .tile_key
                .as_ref()
                .and_then(|k| tile_latest.get(k))
                .map_or(false, |&latest| entry.seq < latest);
            if stale {
                false
            } else {
                new_bytes = new_bytes.saturating_add(entry.payload.byte_len());
                true
            }
        });
        self.op_log_bytes = new_bytes;
        self.stale_op_log_entries = 0;
    }

    fn push_op_log(
        &mut self,
        seq: u64,
        sender_client_id: Option<usize>,
        tile_key: Option<TileKey>,
        payload: OpPayload,
    ) {
        if let Some(ref key) = tile_key {
            if let Some(prev_seq) = self.tile_latest_seq.insert(key.clone(), seq) {
                if prev_seq > self.op_log_floor {
                    self.stale_op_log_entries = self.stale_op_log_entries.saturating_add(1);
                }
            }
        }

        let size = payload.byte_len();
        if size > MAX_OP_LOG_BYTES {
            self.op_log.clear();
            self.op_log_bytes = 0;
            self.stale_op_log_entries = 0;
            self.op_log_floor = seq;
            return;
        }

        let needs_room = self.op_log.len() >= MAX_OP_LOG_ENTRIES
            || self.op_log_bytes.saturating_add(size) > MAX_OP_LOG_BYTES;
        if self.stale_op_log_entries > 0
            && (needs_room
                || self.stale_op_log_entries >= OP_LOG_COMPACT_STALE_THRESHOLD
                || self.op_log.len() <= 256)
        {
            self.compact_op_log();
        }

        while !self.op_log.is_empty()
            && (self.op_log.len() >= MAX_OP_LOG_ENTRIES
                || self.op_log_bytes.saturating_add(size) > MAX_OP_LOG_BYTES)
        {
            if let Some(evicted) = self.op_log.pop_front() {
                self.op_log_bytes = self.op_log_bytes.saturating_sub(evicted.payload.byte_len());
                self.op_log_floor = self.op_log_floor.max(evicted.seq);
                if let Some(ref key) = evicted.tile_key {
                    if !self.tiles.contains_key(key)
                        && !self.tile_tombstones.contains_key(key)
                        && self.tile_latest_seq.get(key) == Some(&evicted.seq)
                    {
                        self.tile_latest_seq.remove(key);
                    }
                }
            }
        }
        self.op_log_bytes = self.op_log_bytes.saturating_add(size);
        self.op_log.push_back(OpLogEntry {
            seq,
            sender_client_id,
            tile_key,
            payload,
        });
    }

    fn broadcast_live(
        &mut self,
        sender_id: Option<usize>,
        frame: OutboundFrame,
        ephemeral: bool,
    ) {
        let mut slow_ids: Vec<usize> = Vec::new();
        for (&id, peer) in self.clients.iter() {
            if Some(id) == sender_id || !peer.live {
                continue;
            }
            if peer.tx.is_closed() {
                slow_ids.push(id);
                continue;
            }
            if ephemeral {
                let max_cap = peer.tx.max_capacity();
                let avail = peer.tx.capacity();
                let used = max_cap.saturating_sub(avail);
                let soft_limit = ((max_cap * 3) / 4).max(1);
                if used >= soft_limit {
                    continue;
                }
                match peer.tx.try_send(frame.clone()) {
                    Ok(()) => {}
                    Err(mpsc::error::TrySendError::Full(_)) => {}
                    Err(mpsc::error::TrySendError::Closed(_)) => {
                        slow_ids.push(id);
                    }
                }
            } else if peer.tx.try_send(frame.clone()).is_err() {
                slow_ids.push(id);
            }
        }
        for id in slow_ids {
            if let Some(removed) = self.clients.remove(&id) {
                removed.kick.notify_one();
            }
        }
    }

    fn prune_layer_tiles(&mut self, layer_id: &str) {
        let mut freed = 0usize;
        self.tiles.retain(|k, v| {
            if k.layer_id == layer_id {
                freed = freed.saturating_add(v.len());
                false
            } else {
                true
            }
        });
        self.tile_store_bytes = self.tile_store_bytes.saturating_sub(freed);
        self.tile_latest_seq.retain(|k, _| k.layer_id != layer_id);
        self.tile_tombstones.retain(|k, _| k.layer_id != layer_id);
    }

    fn prune_layer_masks(&mut self, layer_id: &str) {
        if let Some(removed) = self.masks.remove(layer_id) {
            let freed: usize = removed.iter().map(|p| p.packet.len()).sum();
            self.mask_store_bytes = self.mask_store_bytes.saturating_sub(freed);
        }
    }

    fn prune_orphaned_layer_data(&mut self) {
        let live_ids: HashSet<&str> = self
            .doc
            .layers
            .iter()
            .filter_map(layer_id_of)
            .collect();
        let masked_ids: HashSet<&str> = self
            .doc
            .layers
            .iter()
            .filter(|l| l.get("hasMask").and_then(|v| v.as_bool()).unwrap_or(false))
            .filter_map(layer_id_of)
            .collect();

        let mut freed_tiles = 0usize;
        self.tiles.retain(|k, v| {
            if live_ids.contains(k.layer_id.as_str()) {
                true
            } else {
                freed_tiles = freed_tiles.saturating_add(v.len());
                false
            }
        });
        self.tile_store_bytes = self.tile_store_bytes.saturating_sub(freed_tiles);
        self.tile_latest_seq
            .retain(|k, _| live_ids.contains(k.layer_id.as_str()));
        self.tile_tombstones
            .retain(|k, _| live_ids.contains(k.layer_id.as_str()));

        let mut freed_masks = 0usize;
        self.masks.retain(|lid, packets| {
            if live_ids.contains(lid.as_str()) && masked_ids.contains(lid.as_str()) {
                true
            } else {
                freed_masks = freed_masks
                    .saturating_add(packets.iter().map(|p| p.packet.len()).sum::<usize>());
                false
            }
        });
        self.mask_store_bytes = self.mask_store_bytes.saturating_sub(freed_masks);
        self.masks_incomplete
            .retain(|lid, _| live_ids.contains(lid.as_str()) && masked_ids.contains(lid.as_str()));
    }

    /// Marks a layer's stored mask history as incomplete and, at most once per
    /// `MASK_COMPACT_REQUEST_INTERVAL`, asks `client_id` (who owns the latest mask state) to
    /// send a full-replace mask so the server store and late joiners converge again.
    fn mark_mask_incomplete_and_request_compaction(&mut self, client_id: Option<usize>, layer_id: &str) {
        let now = std::time::Instant::now();
        let last = self
            .masks_incomplete
            .entry(layer_id.to_string())
            .or_insert(None);
        let should_request = match *last {
            Some(t) => now.duration_since(t) >= MASK_COMPACT_REQUEST_INTERVAL,
            None => true,
        };
        let Some(cid) = client_id else {
            return;
        };
        if !should_request {
            return;
        }
        *last = Some(now);
        let payload = serde_json::json!({
            "type": "MASK_COMPACT_REQUEST",
            "layerId": layer_id,
        });
        self.send_direct(cid, OutboundFrame::Text(Arc::new(payload.to_string())));
    }

    fn apply_doc_sync_response(&mut self, obj: &serde_json::Map<String, serde_json::Value>) -> bool {
        let Some(layers_val) = obj.get("layers").and_then(|v| v.as_array()) else {
            return false;
        };
        let Some(dims_obj) = obj.get("dimensions").and_then(|v| v.as_object()) else {
            return false;
        };
        let w = dims_obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let h = dims_obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if !w.is_finite()
            || !h.is_finite()
            || w < 1.0
            || h < 1.0
            || w > MAX_SYNC_CANVAS_DIM as f64
            || h > MAX_SYNC_CANVAS_DIM as f64
        {
            return false;
        }

        let sanitized_layers = sanitize_layer_tree_objects(layers_val);
        if sanitized_layers.is_empty() {
            return false;
        }

        let color_mode = match obj.get("colorMode").and_then(|v| v.as_str()) {
            Some("grayscale") => "grayscale".to_string(),
            Some("monochrome") => "monochrome".to_string(),
            _ => "color".to_string(),
        };

        self.doc.dimensions = serde_json::Value::Object(dims_obj.clone());
        self.doc.color_mode = color_mode;
        self.doc.layers = sanitized_layers;
        self.doc.perspective_ruler = obj
            .get("perspectiveRuler")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        self.doc.straight_ruler = obj
            .get("straightRuler")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        self.doc.animation_timeline = obj
            .get("animationTimeline")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        self.doc.initialized = true;
        self.prune_orphaned_layer_data();
        true
    }

    fn ensure_guest_layer(&mut self, peer: &PeerRecord, client_id: usize) -> Option<String> {
        let layer_id = format!("layer-{}-1", peer.id);
        if self
            .doc
            .layers
            .iter()
            .any(|l| layer_id_of(l) == Some(layer_id.as_str()))
        {
            return Some(layer_id);
        }
        if self.doc.layers.len() >= MAX_SYNC_LAYERS {
            return None;
        }

        let layer_name = next_collab_layer_name(&peer.name, &self.doc.layers);
        let mut layer_obj = serde_json::Map::new();
        layer_obj.insert("id".to_string(), serde_json::Value::String(layer_id.clone()));
        layer_obj.insert("name".to_string(), serde_json::Value::String(layer_name));
        layer_obj.insert("type".to_string(), serde_json::Value::String("raster".to_string()));
        layer_obj.insert("visible".to_string(), serde_json::Value::Bool(true));
        layer_obj.insert("opacity".to_string(), serde_json::json!(1.0));
        layer_obj.insert("blendMode".to_string(), serde_json::Value::String("normal".to_string()));
        layer_obj.insert("locked".to_string(), serde_json::Value::Bool(false));
        layer_obj.insert("parentId".to_string(), serde_json::Value::Null);
        layer_obj.insert("ownerPeerId".to_string(), serde_json::Value::String(peer.id.clone()));
        layer_obj.insert("ownerPeerName".to_string(), serde_json::Value::String(peer.name.clone()));

        self.doc.layers.insert(0, layer_obj.clone());

        let seq = self.next_seq();
        let layer_add = serde_json::json!({
            "type": "LAYER_ADD",
            "seq": seq,
            "layerId": layer_id,
            "layerItem": serde_json::Value::Object(layer_obj),
            "insertIndex": 0,
        });
        let text = Arc::new(layer_add.to_string());
        self.push_op_log(seq, Some(client_id), None, OpPayload::Text(Arc::clone(&text)));
        self.broadcast_live(Some(client_id), OutboundFrame::Text(text), false);

        Some(layer_id)
    }

    fn build_join_accepted_json(
        &self,
        client_id: usize,
        target_peer_id: &str,
        assigned_layer_id: Option<&str>,
        assigned_role: PeerRole,
        is_reconnect: bool,
        seq: u64,
    ) -> Arc<String> {
        let other_peers: Vec<serde_json::Value> = self
            .peers
            .values()
            .filter(|p| p.client_id != client_id)
            .map(|p| serde_json::Value::Object(p.raw.clone()))
            .collect();
        let host_id = self.host_peer_id.clone().unwrap_or_default();
        Arc::new(
            serde_json::json!({
                "type": "JOIN_ACCEPTED",
                "seq": seq,
                "serverSeq": seq,
                "targetPeerId": target_peer_id,
                "roomName": self.room_name,
                "peers": other_peers,
                "hostId": host_id,
                "docDimensions": self.doc.dimensions,
                "colorMode": self.doc.color_mode,
                "assignedLayerId": assigned_layer_id,
                "assignedRole": assigned_role.as_str(),
                "isReconnect": is_reconnect,
            })
            .to_string(),
        )
    }

    fn compute_layer_sync_priorities(&self) -> HashMap<String, (u8, usize)> {
        let meta: HashMap<&str, (bool, Option<&str>)> = self
            .doc
            .layers
            .iter()
            .filter_map(|l| {
                let id = layer_id_of(l)?;
                let visible = l.get("visible").and_then(|v| v.as_bool()).unwrap_or(true);
                let parent_id = l
                    .get("parentId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                Some((id, (visible, parent_id)))
            })
            .collect();

        let mut priorities = HashMap::with_capacity(self.doc.layers.len());
        for (idx, layer) in self.doc.layers.iter().enumerate() {
            let Some(id) = layer_id_of(layer) else {
                continue;
            };
            let mut effectively_visible = true;
            let mut cur = Some(id);
            let mut hops = 0usize;
            while let Some(cid) = cur {
                if hops > self.doc.layers.len() {
                    break;
                }
                hops += 1;
                if let Some(&(vis, parent)) = meta.get(cid) {
                    if !vis {
                        effectively_visible = false;
                        break;
                    }
                    cur = parent;
                } else {
                    break;
                }
            }
            // Tier 0: effectively visible layers in top-to-bottom stack order
            // Tier 1: hidden layers (directly hidden or inside a hidden folder)
            let tier = if effectively_visible { 0u8 } else { 1u8 };
            priorities.insert(id.to_string(), (tier, idx));
        }
        priorities
    }

    fn canvas_center_x2_y2(&self) -> (i64, i64) {
        let w = self
            .doc
            .dimensions
            .get("width")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite() && *v >= 1.0)
            .unwrap_or(1920.0)
            .round() as i64;
        let h = self
            .doc
            .dimensions
            .get("height")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite() && *v >= 1.0)
            .unwrap_or(1080.0)
            .round() as i64;
        (w, h)
    }

    fn sort_tiles_by_priority<'a>(
        &self,
        tile_entries: &mut [(&'a TileKey, &'a Arc<Vec<u8>>)],
        layer_priorities: &HashMap<String, (u8, usize)>,
    ) {
        let (center_x2, center_y2) = self.canvas_center_x2_y2();
        tile_entries.sort_by(|(ka, _), (kb, _)| {
            let (tier_a, stack_a) = layer_priorities
                .get(&ka.layer_id)
                .copied()
                .unwrap_or((2, usize::MAX));
            let (tier_b, stack_b) = layer_priorities
                .get(&kb.layer_id)
                .copied()
                .unwrap_or((2, usize::MAX));

            let dist_sq = |k: &TileKey| -> i64 {
                let cx2 = (k.tile_x as i64)
                    .saturating_mul(2 * TILE_SIZE_PX)
                    .saturating_add(TILE_SIZE_PX);
                let cy2 = (k.tile_y as i64)
                    .saturating_mul(2 * TILE_SIZE_PX)
                    .saturating_add(TILE_SIZE_PX);
                let dx = cx2.saturating_sub(center_x2);
                let dy = cy2.saturating_sub(center_y2);
                dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy))
            };

            (
                tier_a,
                stack_a,
                dist_sq(ka),
                ka.tile_y,
                ka.tile_x,
                ka.layer_id.as_str(),
            )
                .cmp(&(
                    tier_b,
                    stack_b,
                    dist_sq(kb),
                    kb.tile_y,
                    kb.tile_x,
                    kb.layer_id.as_str(),
                ))
        });
    }

    fn build_doc_sync_response_json(
        &self,
        target_peer_id: &str,
        assigned_layer_id: Option<&str>,
        snapshot_seq: u64,
        is_delta_resync: bool,
    ) -> Arc<String> {
        let layers_json: Vec<serde_json::Value> = self
            .doc
            .layers
            .iter()
            .cloned()
            .map(serde_json::Value::Object)
            .collect();
        let mut payload = serde_json::json!({
            "type": "DOC_SYNC_RESPONSE",
            "seq": snapshot_seq,
            "targetPeerId": target_peer_id,
            "roomName": self.room_name,
            "assignedLayerId": assigned_layer_id,
            "dimensions": self.doc.dimensions,
            "colorMode": self.doc.color_mode,
            "layers": layers_json,
            "perspectiveRuler": self.doc.perspective_ruler,
            "straightRuler": self.doc.straight_ruler,
            "animationTimeline": self.doc.animation_timeline,
        });
        if is_delta_resync {
            payload["isDeltaResync"] = serde_json::Value::Bool(true);
        }
        Arc::new(payload.to_string())
    }

    fn build_full_sync_plan(
        &mut self,
        client_id: usize,
        target_peer_id: &str,
        assigned_layer_id: Option<String>,
        include_join_accepted: bool,
        is_reconnect: bool,
    ) -> SyncPlan {
        if let Some(c) = self.clients.get_mut(&client_id) {
            c.live = false;
            c.sync_in_progress = true;
        }

        let snapshot_seq = self.seq;
        let assigned_role = self.client_role(client_id);
        let join_accepted = if include_join_accepted {
            Some(self.build_join_accepted_json(
                client_id,
                target_peer_id,
                assigned_layer_id.as_deref(),
                assigned_role,
                is_reconnect,
                snapshot_seq,
            ))
        } else {
            None
        };

        let doc_sync_response = self.build_doc_sync_response_json(
            target_peer_id,
            assigned_layer_id.as_deref(),
            snapshot_seq,
            false,
        );

        let layer_priorities = self.compute_layer_sync_priorities();

        let mut tile_entries: Vec<(&TileKey, &Arc<Vec<u8>>)> = self.tiles.iter().collect();
        self.sort_tiles_by_priority(&mut tile_entries, &layer_priorities);
        let tiles: Vec<Arc<Vec<u8>>> = tile_entries
            .into_iter()
            .map(|(_, v)| Arc::clone(v))
            .collect();

        let mut mask_entries: Vec<(&String, &Vec<StoredMaskPacket>)> = self.masks.iter().collect();
        mask_entries.sort_by(|(ka, _), (kb, _)| {
            let pa = layer_priorities
                .get(ka.as_str())
                .copied()
                .unwrap_or((2, usize::MAX));
            let pb = layer_priorities
                .get(kb.as_str())
                .copied()
                .unwrap_or((2, usize::MAX));
            (pa, ka.as_str()).cmp(&(pb, kb.as_str()))
        });
        let mut masks = Vec::new();
        for (_, pkts) in mask_entries {
            for entry in pkts {
                masks.push(Arc::clone(&entry.packet));
            }
        }

        SyncPlan::Full(SnapshotSyncPlan {
            snapshot_seq,
            target_peer_id: target_peer_id.to_string(),
            join_accepted,
            doc_sync_response,
            tiles,
            masks,
        })
    }

    fn build_delta_resync_snapshot(
        &self,
        target_peer_id: &str,
        since_seq: u64,
    ) -> DeltaResyncSnapshot {
        let snapshot_seq = self.seq;
        let doc_sync_response =
            self.build_doc_sync_response_json(target_peer_id, None, snapshot_seq, true);
        let layer_priorities = self.compute_layer_sync_priorities();

        let mut tile_entries: Vec<(&TileKey, &Arc<Vec<u8>>)> = self
            .tiles
            .iter()
            .filter(|(k, _)| self.tile_latest_seq.get(*k).copied().unwrap_or(0) > since_seq)
            .collect();
        for (k, (tomb_seq, pkt)) in &self.tile_tombstones {
            if *tomb_seq > since_seq && !self.tiles.contains_key(k) {
                tile_entries.push((k, pkt));
            }
        }
        self.sort_tiles_by_priority(&mut tile_entries, &layer_priorities);
        let tiles: Vec<Arc<Vec<u8>>> = tile_entries
            .into_iter()
            .map(|(_, v)| Arc::clone(v))
            .collect();

        let mut mask_entries: Vec<(&String, &Vec<StoredMaskPacket>)> = self.masks.iter().collect();
        mask_entries.sort_by(|(ka, _), (kb, _)| {
            let pa = layer_priorities
                .get(ka.as_str())
                .copied()
                .unwrap_or((2, usize::MAX));
            let pb = layer_priorities
                .get(kb.as_str())
                .copied()
                .unwrap_or((2, usize::MAX));
            (pa, ka.as_str()).cmp(&(pb, kb.as_str()))
        });
        let mut masks = Vec::new();
        for (_, pkts) in mask_entries {
            for entry in pkts {
                if entry.seq > since_seq {
                    masks.push(Arc::clone(&entry.packet));
                }
            }
        }

        DeltaResyncSnapshot {
            snapshot_seq,
            doc_sync_response,
            tiles,
            masks,
        }
    }

    fn apply_layer_add(&mut self, obj: &serde_json::Map<String, serde_json::Value>) {
        if self.doc.layers.len() >= MAX_SYNC_LAYERS {
            return;
        }
        let Some(item_obj) = obj.get("layerItem").and_then(|v| v.as_object()) else {
            return;
        };
        let Some(clean) = sanitize_layer_object(item_obj) else {
            return;
        };
        let Some(new_id) = layer_id_of(&clean) else {
            return;
        };
        if self.doc.layers.iter().any(|l| layer_id_of(l) == Some(new_id)) {
            return;
        }

        if let Some(idx) = obj.get("insertIndex").and_then(|v| v.as_u64()) {
            let pos = (idx as usize).min(self.doc.layers.len());
            self.doc.layers.insert(pos, clean);
        } else if let Some(bg_idx) = self
            .doc
            .layers
            .iter()
            .position(|l| layer_id_of(l).map_or(false, is_background_layer_id))
        {
            self.doc.layers.insert(bg_idx, clean);
        } else {
            self.doc.layers.push(clean);
        }
    }

    fn apply_layer_delete(&mut self, obj: &serde_json::Map<String, serde_json::Value>) {
        let Some(target_id) = obj.get("layerId").and_then(|v| v.as_str()) else {
            return;
        };
        if target_id.is_empty() || target_id.len() > 256 {
            return;
        }

        // Collect target + all transitive children (matching computeBatchDeleteLayers)
        let mut deleted: HashSet<String> = HashSet::new();
        deleted.insert(target_id.to_string());
        loop {
            let mut added_any = false;
            for l in &self.doc.layers {
                let Some(lid) = layer_id_of(l) else {
                    continue;
                };
                if deleted.contains(lid) {
                    continue;
                }
                if let Some(pid) = l.get("parentId").and_then(|v| v.as_str()) {
                    if deleted.contains(pid) {
                        deleted.insert(lid.to_string());
                        added_any = true;
                    }
                }
            }
            if !added_any {
                break;
            }
        }

        self.doc
            .layers
            .retain(|l| layer_id_of(l).map_or(true, |id| !deleted.contains(id)));
        for del_id in &deleted {
            self.prune_layer_tiles(del_id);
            self.prune_layer_masks(del_id);
            self.masks_incomplete.remove(del_id.as_str());
        }
    }

    fn apply_layer_clear(&mut self, obj: &serde_json::Map<String, serde_json::Value>) {
        let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()) else {
            return;
        };
        if layer_id.is_empty() || layer_id.len() > 256 {
            return;
        }
        if let Some(layer) = self
            .doc
            .layers
            .iter_mut()
            .find(|l| layer_id_of(l) == Some(layer_id))
        {
            if layer.get("type").and_then(|v| v.as_str()) == Some("vector") {
                let next_vec_num = layer
                    .get("vectorStrokes")
                    .and_then(|v| v.get("nextVecNum"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1)
                    .max(1);
                layer.insert(
                    "vectorStrokes".to_string(),
                    serde_json::json!({
                        "nextVecNum": next_vec_num,
                        "strokes": {},
                        "order": [],
                        "history": []
                    }),
                );
            }
        }
        if !is_background_layer_id(layer_id) {
            self.prune_layer_tiles(layer_id);
        }
    }

    fn apply_layer_update(&mut self, obj: &serde_json::Map<String, serde_json::Value>) {
        let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()) else {
            return;
        };
        let mut mask_removed = false;
        if let Some(layer) = self
            .doc
            .layers
            .iter_mut()
            .find(|l| layer_id_of(l) == Some(layer_id))
        {
            if let Some(patch) = obj.get("patch").and_then(|v| v.as_object()) {
                for (k, v) in patch {
                    if is_forbidden_json_key(k) || k == "id" {
                        continue;
                    }
                    if k == "hasMask" && v.as_bool() == Some(false) {
                        mask_removed = true;
                    }
                    layer.insert(k.clone(), v.clone());
                }
            }
            if let Some(cleared) = obj.get("clearedFields").and_then(|v| v.as_array()) {
                for field in cleared.iter().take(64) {
                    if let Some(fname) = field.as_str() {
                        if fname == "id" || is_forbidden_json_key(fname) {
                            continue;
                        }
                        if fname == "hasMask" {
                            mask_removed = true;
                        }
                        layer.remove(fname);
                    }
                }
            }
        }
        if mask_removed {
            self.prune_layer_masks(layer_id);
            self.masks_incomplete.remove(layer_id);
        }
    }

    fn handle_text_object(
        &mut self,
        client_id: usize,
        mut obj: serde_json::Map<String, serde_json::Value>,
    ) -> HandleTextOutcome {
        let Some(msg_type) = obj
            .get("type")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
        else {
            return HandleTextOutcome::None;
        };

        match msg_type.as_str() {
            "JOIN_REQUEST" => {
                let Some(mut peer) = parse_peer_from_join(&obj, client_id) else {
                    return HandleTextOutcome::None;
                };

                // Reject banned peerIds immediately before registering or leaking room state
                if self.banned_peer_ids.contains(&peer.id) {
                    self.send_access_denied(
                        client_id,
                        "BANNED",
                        "You are banned from this room",
                        Some(&peer.id),
                    );
                    if let Some(removed) = self.clients.remove(&client_id) {
                        removed.kick.notify_one();
                    }
                    return HandleTextOutcome::None;
                }

                // Prevent host-claim hijacking while the real host is briefly disconnected
                let is_host_claim = peer.is_host
                    && (self.host_peer_id.is_none()
                        || self.host_peer_id.as_deref() == Some(peer.id.as_str()))
                    && (self.host_client_id.is_none() || self.host_client_id == Some(client_id));

                let assigned_role = if is_host_claim {
                    PeerRole::Host
                } else {
                    match self.peer_roles.get(&peer.id).copied() {
                        Some(PeerRole::Viewer) => PeerRole::Viewer,
                        _ => {
                            self.peer_roles.insert(peer.id.clone(), PeerRole::Editor);
                            PeerRole::Editor
                        }
                    }
                };

                peer.is_host = is_host_claim;
                peer.role = assigned_role;
                peer.raw
                    .insert("isHost".to_string(), serde_json::Value::Bool(is_host_claim));
                peer.raw.insert(
                    "role".to_string(),
                    serde_json::Value::String(assigned_role.as_str().to_string()),
                );

                if is_host_claim {
                    self.host_client_id = Some(client_id);
                    self.host_peer_id = Some(peer.id.clone());
                }
                self.peers.insert(client_id, peer.clone());

                let is_reconnect = obj
                    .get("isReconnect")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let since_seq = obj.get("sinceSeq").and_then(|v| v.as_u64());

                if is_host_claim {
                    if is_reconnect && self.doc.initialized {
                        if let Some(s) = since_seq {
                            if s >= self.op_log_floor && s <= self.seq {
                                if let Some(c) = self.clients.get_mut(&client_id) {
                                    c.live = false;
                                    c.sync_in_progress = true;
                                }
                                return HandleTextOutcome::StartSync {
                                    peer_id: Some(peer.id.clone()),
                                    plan: SyncPlan::Incremental {
                                        target_peer_id: peer.id,
                                        join_accepted: None,
                                        since_seq: s,
                                    },
                                };
                            }
                            if s < self.op_log_floor {
                                let plan = self.build_full_sync_plan(
                                    client_id,
                                    &peer.id,
                                    None,
                                    false,
                                    true,
                                );
                                return HandleTextOutcome::StartSync {
                                    peer_id: Some(peer.id),
                                    plan,
                                };
                            }
                        }
                    }
                    return HandleTextOutcome::PeerRegistered(peer.id);
                }

                if self.doc.initialized {
                    let already_syncing = self
                        .clients
                        .get(&client_id)
                        .map_or(true, |c| c.sync_in_progress);
                    if already_syncing {
                        return HandleTextOutcome::PeerRegistered(peer.id);
                    }

                    let assigned_layer_id = if assigned_role == PeerRole::Viewer {
                        None
                    } else {
                        self.ensure_guest_layer(&peer, client_id)
                    };

                    let join_seq = self.next_seq();
                    let peer_joined = serde_json::json!({
                        "type": "PEER_JOINED",
                        "seq": join_seq,
                        "peer": serde_json::Value::Object(peer.raw.clone()),
                    });
                    let pj_text = Arc::new(peer_joined.to_string());
                    self.push_op_log(
                        join_seq,
                        Some(client_id),
                        None,
                        OpPayload::Text(Arc::clone(&pj_text)),
                    );
                    self.broadcast_live(Some(client_id), OutboundFrame::Text(pj_text), false);

                    // Incremental catch-up by seq on reconnect when op_log still covers since_seq
                    if is_reconnect {
                        if let Some(s) = since_seq {
                            if s >= self.op_log_floor && s <= self.seq {
                                let join_acc = self.build_join_accepted_json(
                                    client_id,
                                    &peer.id,
                                    assigned_layer_id.as_deref(),
                                    assigned_role,
                                    true,
                                    self.seq,
                                );
                                if let Some(c) = self.clients.get_mut(&client_id) {
                                    c.live = false;
                                    c.sync_in_progress = true;
                                }
                                return HandleTextOutcome::StartSync {
                                    peer_id: Some(peer.id.clone()),
                                    plan: SyncPlan::Incremental {
                                        target_peer_id: peer.id,
                                        join_accepted: Some(join_acc),
                                        since_seq: s,
                                    },
                                };
                            }
                        }
                    }

                    let plan = self.build_full_sync_plan(
                        client_id,
                        &peer.id,
                        assigned_layer_id,
                        true,
                        is_reconnect,
                    );
                    return HandleTextOutcome::StartSync {
                        peer_id: Some(peer.id),
                        plan,
                    };
                }

                // Fallback when host has not yet seeded the server snapshot
                let seq = self.next_seq();
                obj.insert("seq".to_string(), serde_json::Value::from(seq));
                let text = Arc::new(serde_json::Value::Object(obj).to_string());
                self.broadcast_live(Some(client_id), OutboundFrame::Text(text), false);
                HandleTextOutcome::PeerRegistered(peer.id)
            }

            "DOC_SYNC_REQUEST" => {
                if self.doc.initialized {
                    let already_syncing = self
                        .clients
                        .get(&client_id)
                        .map_or(true, |c| c.sync_in_progress);
                    if already_syncing {
                        return HandleTextOutcome::None;
                    }

                    let target_peer_id = obj
                        .get("targetPeerId")
                        .and_then(value_to_peer_id)
                        .or_else(|| self.peers.get(&client_id).map(|p| p.id.clone()))
                        .unwrap_or_default();

                    if let Some(since_seq) = obj.get("sinceSeq").and_then(|v| v.as_u64()) {
                        if since_seq >= self.op_log_floor && since_seq <= self.seq {
                            if let Some(c) = self.clients.get_mut(&client_id) {
                                c.live = false;
                                c.sync_in_progress = true;
                            }
                            return HandleTextOutcome::StartSync {
                                peer_id: None,
                                plan: SyncPlan::Incremental {
                                    target_peer_id,
                                    join_accepted: None,
                                    since_seq,
                                },
                            };
                        }
                    }

                    let plan = self.build_full_sync_plan(
                        client_id,
                        &target_peer_id,
                        None,
                        false,
                        false,
                    );
                    return HandleTextOutcome::StartSync {
                        peer_id: None,
                        plan,
                    };
                }

                // Fallback relay when server snapshot is not initialized
                let seq = self.next_seq();
                obj.insert("seq".to_string(), serde_json::Value::from(seq));
                let text = Arc::new(serde_json::Value::Object(obj).to_string());
                self.broadcast_live(Some(client_id), OutboundFrame::Text(text), false);
                HandleTextOutcome::None
            }

            "PEER_ROLE_UPDATE" => {
                if !self.is_host_client(client_id) {
                    self.send_access_denied(
                        client_id,
                        "FORBIDDEN",
                        "Only the Host can change participant roles",
                        None,
                    );
                    return HandleTextOutcome::None;
                }
                let Some(target_peer_id) = obj.get("targetPeerId").and_then(value_to_peer_id)
                else {
                    return HandleTextOutcome::None;
                };
                if self.host_peer_id.as_deref() == Some(target_peer_id.as_str()) {
                    return HandleTextOutcome::None;
                }
                let Some(role_str) = obj.get("role").and_then(|v| v.as_str()) else {
                    return HandleTextOutcome::None;
                };
                let Some(next_role) = PeerRole::from_guest_str(role_str) else {
                    return HandleTextOutcome::None;
                };
                self.peer_roles.insert(target_peer_id.clone(), next_role);
                for peer in self.peers.values_mut() {
                    if peer.id == target_peer_id {
                        peer.role = next_role;
                        peer.raw.insert(
                            "role".to_string(),
                            serde_json::Value::String(next_role.as_str().to_string()),
                        );
                    }
                }
                obj.insert(
                    "role".to_string(),
                    serde_json::Value::String(next_role.as_str().to_string()),
                );
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "PEER_KICK" => {
                if !self.is_host_client(client_id) {
                    self.send_access_denied(
                        client_id,
                        "FORBIDDEN",
                        "Only the Host can kick participants",
                        None,
                    );
                    return HandleTextOutcome::None;
                }
                let Some(target_peer_id) = obj.get("targetPeerId").and_then(value_to_peer_id)
                else {
                    return HandleTextOutcome::None;
                };
                if self.host_peer_id.as_deref() == Some(target_peer_id.as_str()) {
                    return HandleTextOutcome::None;
                }
                let reason = obj
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().chars().take(256).collect::<String>())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "You were kicked by the host".to_string());

                self.release_peer_locks(&target_peer_id);
                self.kick_clients_for_peer(&target_peer_id, "KICKED", &reason);
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "PEER_BAN" => {
                if !self.is_host_client(client_id) {
                    self.send_access_denied(
                        client_id,
                        "FORBIDDEN",
                        "Only the Host can ban participants",
                        None,
                    );
                    return HandleTextOutcome::None;
                }
                let Some(target_peer_id) = obj.get("targetPeerId").and_then(value_to_peer_id)
                else {
                    return HandleTextOutcome::None;
                };
                if self.host_peer_id.as_deref() == Some(target_peer_id.as_str()) {
                    return HandleTextOutcome::None;
                }
                let reason = obj
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().chars().take(256).collect::<String>())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "You have been banned from this room".to_string());

                self.banned_peer_ids.insert(target_peer_id.clone());
                self.release_peer_locks(&target_peer_id);
                self.kick_clients_for_peer(&target_peer_id, "BANNED", &reason);
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "PEER_UNBAN" => {
                if !self.is_host_client(client_id) {
                    self.send_access_denied(
                        client_id,
                        "FORBIDDEN",
                        "Only the Host can unban participants",
                        None,
                    );
                    return HandleTextOutcome::None;
                }
                if let Some(target_peer_id) = obj.get("targetPeerId").and_then(value_to_peer_id) {
                    self.banned_peer_ids.remove(&target_peer_id);
                    self.commit_and_broadcast_text(client_id, obj, false);
                }
                HandleTextOutcome::None
            }

            "DOC_SYNC_RESPONSE" => {
                if let Err((code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, code, reason, None);
                    return HandleTextOutcome::None;
                }
                let can_seed = !self.doc.initialized || self.host_client_id == Some(client_id);
                let seeded = if can_seed {
                    self.apply_doc_sync_response(&obj)
                } else {
                    false
                };

                let target = obj
                    .get("targetPeerId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if target.is_empty() || target == "__server__" {
                    if seeded {
                        let seq = self.next_seq();
                        // Snapshot replaces prior baseline; clients behind `seq` need full sync
                        self.op_log.clear();
                        self.op_log_bytes = 0;
                        self.stale_op_log_entries = 0;
                        self.op_log_floor = seq;
                    }
                    return HandleTextOutcome::None;
                }

                // Only host (or initial unseeded responder) may broadcast DOC_SYNC_RESPONSE
                if !can_seed {
                    return HandleTextOutcome::None;
                }

                let seq = self.next_seq();
                if seeded {
                    self.op_log_floor = self.op_log_floor.max(seq);
                }
                obj.insert("seq".to_string(), serde_json::Value::from(seq));
                let text = Arc::new(serde_json::Value::Object(obj).to_string());
                self.broadcast_live(Some(client_id), OutboundFrame::Text(text), false);
                HandleTextOutcome::None
            }

            "LAYER_ADD" => {
                if let Err((code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, code, reason, None);
                    return HandleTextOutcome::None;
                }
                // Stamp authoritative ownerPeerId for non-host editors so ownership cannot be spoofed
                if !self.is_host_client(client_id) {
                    if let Some(peer) = self.peers.get(&client_id).cloned() {
                        if let Some(item) = obj.get_mut("layerItem").and_then(|v| v.as_object_mut())
                        {
                            item.insert(
                                "ownerPeerId".to_string(),
                                serde_json::Value::String(peer.id),
                            );
                            item.insert(
                                "ownerPeerName".to_string(),
                                serde_json::Value::String(peer.name),
                            );
                        }
                    }
                }
                self.apply_layer_add(&obj);
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "LAYER_DELETE" => {
                if let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()) {
                    if let Err((code, reason)) = self.can_delete_layer(client_id, layer_id) {
                        self.send_access_denied(client_id, code, &reason, None);
                        return HandleTextOutcome::None;
                    }
                } else {
                    return HandleTextOutcome::None;
                }
                self.apply_layer_delete(&obj);
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "LAYER_CLEAR" => {
                if let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()) {
                    if let Err((code, reason)) = self
                        .check_layer_self_or_ancestor_lock(layer_id)
                        .and_then(|_| self.can_modify_layer(client_id, layer_id))
                    {
                        self.send_access_denied(client_id, code, &reason, None);
                        return HandleTextOutcome::None;
                    }
                } else {
                    return HandleTextOutcome::None;
                }
                self.apply_layer_clear(&obj);
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "LAYER_RENAME" => {
                let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
                    return HandleTextOutcome::None;
                };
                if let Err((code, reason)) = self.can_modify_layer(client_id, &layer_id) {
                    self.send_access_denied(client_id, code, &reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(new_name) = obj.get("newName").and_then(|v| v.as_str()) {
                    let safe_name: String = new_name.chars().take(256).collect();
                    if let Some(layer) = self
                        .doc
                        .layers
                        .iter_mut()
                        .find(|l| layer_id_of(l) == Some(layer_id.as_str()))
                    {
                        layer.insert("name".to_string(), serde_json::Value::String(safe_name));
                    }
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "LAYER_VISIBILITY" => {
                let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
                    return HandleTextOutcome::None;
                };
                if let Err((code, reason)) = self.can_modify_layer(client_id, &layer_id) {
                    self.send_access_denied(client_id, code, &reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(visible) = obj.get("visible").and_then(|v| v.as_bool()) {
                    if let Some(layer) = self
                        .doc
                        .layers
                        .iter_mut()
                        .find(|l| layer_id_of(l) == Some(layer_id.as_str()))
                    {
                        layer.insert("visible".to_string(), serde_json::Value::Bool(visible));
                    }
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "LAYER_OPACITY" => {
                let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
                    return HandleTextOutcome::None;
                };
                if let Err((code, reason)) = self.can_modify_layer(client_id, &layer_id) {
                    self.send_access_denied(client_id, code, &reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(opacity) = obj.get("opacity").and_then(|v| v.as_f64()) {
                    if opacity.is_finite() {
                        let clamped = opacity.clamp(0.0, 1.0);
                        if let Some(layer) = self
                            .doc
                            .layers
                            .iter_mut()
                            .find(|l| layer_id_of(l) == Some(layer_id.as_str()))
                        {
                            layer.insert("opacity".to_string(), serde_json::json!(clamped));
                        }
                    }
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "LAYER_UPDATE" => {
                let Some(layer_id) = obj.get("layerId").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
                    return HandleTextOutcome::None;
                };
                if let Err((code, reason)) = self.can_modify_layer(client_id, &layer_id) {
                    self.send_access_denied(client_id, code, &reason, None);
                    return HandleTextOutcome::None;
                }
                if !self.is_host_client(client_id) {
                    let sender_peer_id = self.client_peer_id(client_id).map(|s| s.to_string());
                    let existing = self
                        .doc
                        .layers
                        .iter()
                        .find(|l| layer_id_of(l) == Some(layer_id.as_str()));
                    if let Some(layer) = existing {
                        let existing_owner = layer.get("ownerPeerId").and_then(value_to_peer_id);
                        let patch = obj.get("patch").and_then(|v| v.as_object());
                        let cleared = obj.get("clearedFields").and_then(|v| v.as_array());
                        let clears_field = |name: &str| {
                            cleared.map_or(false, |arr| {
                                arr.iter().any(|v| v.as_str() == Some(name))
                            })
                        };
                        // Non-host cannot reassign or strip another user's ownership
                        let touches_owner = patch.map_or(false, |p| p.contains_key("ownerPeerId"))
                            || clears_field("ownerPeerId");
                        if touches_owner
                            && existing_owner.is_some()
                            && existing_owner.as_deref() != sender_peer_id.as_deref()
                        {
                            self.send_access_denied(
                                client_id,
                                "NOT_OWNER",
                                "Cannot modify ownership of another user's layer",
                                None,
                            );
                            return HandleTextOutcome::None;
                        }
                        // Non-host can only lock a layer they own (or unowned) and only under their own peerId
                        if let Some(new_lock) = patch
                            .and_then(|p| p.get("reservedByPeerId"))
                            .and_then(value_to_peer_id)
                        {
                            if sender_peer_id.as_deref() != Some(new_lock.as_str()) {
                                self.send_access_denied(
                                    client_id,
                                    "FORBIDDEN",
                                    "Cannot lock layer under another peer ID",
                                    None,
                                );
                                return HandleTextOutcome::None;
                            }
                            if existing_owner.is_some()
                                && existing_owner.as_deref() != sender_peer_id.as_deref()
                            {
                                self.send_access_denied(
                                    client_id,
                                    "NOT_OWNER",
                                    "Only the layer owner or Host can lock this layer",
                                    None,
                                );
                                return HandleTextOutcome::None;
                            }
                        }
                    }
                }
                self.apply_layer_update(&obj);
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "LAYER_TREE_SYNC" => {
                if let Err((code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, code, reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(layers_arr) = obj.get("layers").and_then(|v| v.as_array()) {
                    let sanitized = sanitize_layer_tree_objects(layers_arr);
                    if !sanitized.is_empty() {
                        if !self.is_host_client(client_id) {
                            let sender_peer_id = self.client_peer_id(client_id);
                            let incoming_by_id: HashMap<&str, &serde_json::Map<String, serde_json::Value>> =
                                sanitized
                                    .iter()
                                    .filter_map(|l| layer_id_of(l).map(|id| (id, l)))
                                    .collect();
                            for existing in &self.doc.layers {
                                let Some(eid) = layer_id_of(existing) else {
                                    continue;
                                };
                                let existing_lock =
                                    existing.get("reservedByPeerId").and_then(value_to_peer_id);
                                let existing_owner =
                                    existing.get("ownerPeerId").and_then(value_to_peer_id);
                                match incoming_by_id.get(eid) {
                                    None => {
                                        if existing_lock.is_some()
                                            && existing_lock.as_deref() != sender_peer_id
                                        {
                                            self.send_access_denied(
                                                client_id,
                                                "LAYER_LOCKED",
                                                "Cannot delete a layer locked by another user",
                                                None,
                                            );
                                            return HandleTextOutcome::None;
                                        }
                                        if existing_owner.is_some()
                                            && existing_owner.as_deref() != sender_peer_id
                                        {
                                            self.send_access_denied(
                                                client_id,
                                                "NOT_OWNER",
                                                "Cannot delete another user's layer",
                                                None,
                                            );
                                            return HandleTextOutcome::None;
                                        }
                                    }
                                    Some(next_layer) => {
                                        if existing_lock.is_some()
                                            && existing_lock.as_deref() != sender_peer_id
                                        {
                                            let next_lock = next_layer
                                                .get("reservedByPeerId")
                                                .and_then(value_to_peer_id);
                                            if next_lock != existing_lock {
                                                self.send_access_denied(
                                                    client_id,
                                                    "LAYER_LOCKED",
                                                    "Cannot unlock another user's layer",
                                                    None,
                                                );
                                                return HandleTextOutcome::None;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        self.doc.layers = sanitized;
                        self.prune_orphaned_layer_data();
                    }
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "PERSPECTIVE_RULER_SYNC" => {
                if let Err((code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, code, reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(ruler) = obj.get("perspectiveRuler") {
                    self.doc.perspective_ruler = ruler.clone();
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "STRAIGHT_RULER_SYNC" => {
                if let Err((code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, code, reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(ruler) = obj.get("straightRuler") {
                    self.doc.straight_ruler = ruler.clone();
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "ANIMATION_SYNC" => {
                if let Err((code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, code, reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(tl) = obj.get("animationTimeline") {
                    self.doc.animation_timeline = tl.clone();
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "CANVAS_RESIZE" => {
                if let Err((code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, code, reason, None);
                    return HandleTextOutcome::None;
                }
                if let Some(dims) = obj.get("dimensions").and_then(|v| v.as_object()) {
                    let w = dims.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let h = dims.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    if w.is_finite()
                        && h.is_finite()
                        && w >= 1.0
                        && h >= 1.0
                        && w <= MAX_SYNC_CANVAS_DIM as f64
                        && h <= MAX_SYNC_CANVAS_DIM as f64
                    {
                        self.doc.dimensions = serde_json::Value::Object(dims.clone());
                    }
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "PEER_LEFT" => {
                self.peers.remove(&client_id);
                if self.host_client_id == Some(client_id) {
                    self.host_client_id = None;
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            "CHAT_MESSAGE" => {
                let Some(peer) = self.peers.get(&client_id).cloned() else {
                    self.send_access_denied(
                        client_id,
                        "FORBIDDEN",
                        "Must join room before sending chat messages",
                        None,
                    );
                    return HandleTextOutcome::None;
                };
                let Some(raw_text) = obj.get("text").and_then(|v| v.as_str()) else {
                    return HandleTextOutcome::None;
                };
                let normalized = raw_text.replace("\r\n", "\n");
                let clean_text: String = normalized
                    .trim()
                    .chars()
                    .take(MAX_CHAT_MESSAGE_CHARS)
                    .collect();
                if clean_text.is_empty() {
                    return HandleTextOutcome::None;
                }
                obj.insert("text".to_string(), serde_json::Value::String(clean_text));
                obj.insert(
                    "senderId".to_string(),
                    serde_json::Value::String(peer.id.clone()),
                );
                obj.insert(
                    "senderName".to_string(),
                    serde_json::Value::String(peer.name.clone()),
                );
                if let Some(color) = peer.raw.get("color").and_then(|v| v.as_str()) {
                    obj.insert(
                        "senderColor".to_string(),
                        serde_json::Value::String(color.to_string()),
                    );
                }
                self.commit_and_broadcast_text(client_id, obj, true);
                HandleTextOutcome::None
            }

            // Ephemeral read-only collaboration events (allowed for Host, Editor, and Viewer)
            "CURSOR_MOVE" | "CANVAS_PING" => {
                self.commit_and_broadcast_text_ex(client_id, obj, false, true);
                HandleTextOutcome::None
            }

            "CAMERA_SYNC_REQUEST" | "BRUSH_REQUEST" | "BRUSH_SHARE" => {
                if !self.peers.contains_key(&client_id) {
                    return HandleTextOutcome::None;
                }
                self.commit_and_broadcast_text_ex(client_id, obj, false, false);
                HandleTextOutcome::None
            }

            "STATE_CHECKSUM_AUDIT" => {
                if !self.is_host_client(client_id) {
                    return HandleTextOutcome::None;
                }
                self.commit_and_broadcast_text_ex(client_id, obj, false, false);
                HandleTextOutcome::None
            }

            "MASK_COMPACT_REQUEST" => {
                // Server-originated control frame (see `mark_mask_incomplete_and_request_compaction`).
                // A client sending it would otherwise be relayed to every peer, each of which
                // would answer with a full-canvas mask packet.
                HandleTextOutcome::None
            }

            "TILE_RESYNC_REQUEST" => {
                if !self.peers.contains_key(&client_id) {
                    return HandleTextOutcome::None;
                }
                if self.doc.initialized {
                    let mut sent_keys: HashSet<TileKey> = HashSet::new();
                    if let Some(tile_keys) = obj.get("tileKeys").and_then(|v| v.as_array()) {
                        for raw_key in tile_keys.iter().take(256) {
                            let Some(key_str) = raw_key.as_str() else {
                                continue;
                            };
                            let Some(tile_key) = parse_tile_key_str(key_str) else {
                                continue;
                            };
                            if !sent_keys.insert(tile_key.clone()) {
                                continue;
                            }
                            self.send_tile_resync_packet(client_id, &tile_key);
                        }
                    }
                    if let Some(layer_ids) = obj.get("layerIds").and_then(|v| v.as_array()) {
                        let requested_layers: HashSet<&str> = layer_ids
                            .iter()
                            .take(32)
                            .filter_map(|v| v.as_str())
                            .filter(|s| !s.is_empty() && s.len() <= 256)
                            .collect();
                        if !requested_layers.is_empty() {
                            // Every stored tile of the layer, PLUS a tombstone for every other
                            // tile of the document grid: the guest may hold phantom tiles the
                            // server never had, and only an EMPTY packet clears them.
                            let requested: Vec<String> =
                                requested_layers.iter().map(|s| s.to_string()).collect();
                            let mut keys: Vec<TileKey> = self
                                .tiles
                                .keys()
                                .filter(|k| {
                                    requested_layers.contains(k.layer_id.as_str())
                                        && !sent_keys.contains(*k)
                                })
                                .cloned()
                                .collect();
                            if let Some((cols, rows)) = self.document_tile_grid() {
                                for layer_id in &requested {
                                    for ty in 0..rows {
                                        for tx in 0..cols {
                                            let k = TileKey {
                                                layer_id: layer_id.clone(),
                                                tile_x: tx,
                                                tile_y: ty,
                                            };
                                            if !self.tiles.contains_key(&k) && !sent_keys.contains(&k)
                                            {
                                                keys.push(k);
                                            }
                                        }
                                    }
                                }
                            }
                            for k in keys {
                                if sent_keys.insert(k.clone()) {
                                    self.send_tile_resync_packet(client_id, &k);
                                }
                            }
                        }
                    }
                    return HandleTextOutcome::None;
                }

                // Fallback relay when server snapshot is not initialized
                self.commit_and_broadcast_text_ex(client_id, obj, false, false);
                HandleTextOutcome::None
            }

            // Any other valid JSON protocol message (e.g. JOIN_ACCEPTED, PEER_JOINED fallback)
            _ => {
                self.commit_and_broadcast_text(client_id, obj, false);
                HandleTextOutcome::None
            }
        }
    }

    fn commit_and_broadcast_text(
        &mut self,
        client_id: usize,
        obj: serde_json::Map<String, serde_json::Value>,
        record_in_log: bool,
    ) {
        self.commit_and_broadcast_text_ex(client_id, obj, record_in_log, false);
    }

    fn commit_and_broadcast_text_ex(
        &mut self,
        client_id: usize,
        mut obj: serde_json::Map<String, serde_json::Value>,
        record_in_log: bool,
        ephemeral: bool,
    ) {
        let seq = self.next_seq();
        obj.insert("seq".to_string(), serde_json::Value::from(seq));
        let text = Arc::new(serde_json::Value::Object(obj).to_string());
        if record_in_log {
            self.push_op_log(seq, Some(client_id), None, OpPayload::Text(Arc::clone(&text)));
        }
        self.broadcast_live(Some(client_id), OutboundFrame::Text(text), ephemeral);
    }

    #[cfg(test)]
    fn handle_binary_frame(&mut self, client_id: usize, bin: Vec<u8>) {
        if let Some(parsed) = parse_incoming_binary_frame(bin) {
            self.apply_binary_frame(client_id, parsed);
        }
    }

    #[cfg(test)]
    fn apply_binary_frame(&mut self, client_id: usize, frame: ValidatedBinaryFrame) {
        self.apply_binary_frame_with_precomposed(client_id, frame, None);
    }

    fn apply_binary_frame_with_precomposed(
        &mut self,
        client_id: usize,
        frame: ValidatedBinaryFrame,
        precomposed_subrect: Option<(Arc<Vec<u8>>, Vec<u8>)>,
    ) {
        // Permission checks, ping echo, & unicast cache hits BEFORE allocating seq or mutating state
        match &frame.kind {
            ParsedBinaryKind::Ping { payload } => {
                let mut pong = Vec::with_capacity(BINARY_HEADER_BYTES + PING_PAYLOAD_BYTES);
                pong.push(BINARY_MAGIC_0);
                pong.push(BINARY_MAGIC_1);
                pong.push(CODE_PONG);
                pong.extend_from_slice(&0u32.to_le_bytes());
                pong.extend_from_slice(&(PING_PAYLOAD_BYTES as u32).to_le_bytes());
                pong.extend_from_slice(payload);
                self.send_direct(client_id, OutboundFrame::Binary(Arc::new(pong)));
                return;
            }
            ParsedBinaryKind::Pong => {
                return;
            }
            ParsedBinaryKind::Tile { key, .. } => {
                if let Err((denial_code, reason)) = self.can_modify_layer(client_id, &key.layer_id)
                {
                    self.send_access_denied(client_id, denial_code, &reason, None);
                    return;
                }
            }
            ParsedBinaryKind::Mask { layer_id, .. } => {
                if let Err((denial_code, reason)) = self.can_modify_layer(client_id, layer_id) {
                    self.send_access_denied(client_id, denial_code, &reason, None);
                    return;
                }
            }
            ParsedBinaryKind::StrokeFinish { layer_id, .. }
            | ParsedBinaryKind::StrokeStart { layer_id, .. } => {
                if let Err((denial_code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, denial_code, reason, None);
                    return;
                }
                if let Some(lid) = layer_id.as_deref() {
                    if let Err((denial_code, reason)) = self.can_modify_layer(client_id, lid) {
                        self.send_access_denied(client_id, denial_code, &reason, None);
                        return;
                    }
                }
            }
            ParsedBinaryKind::SelectiveUndo { .. } => {
                if let Err((denial_code, reason)) = self.can_mutate_canvas(client_id) {
                    self.send_access_denied(client_id, denial_code, reason, None);
                    return;
                }
            }
            ParsedBinaryKind::StrokeChunk => {
                if self.can_mutate_canvas(client_id).is_err() {
                    return;
                }
            }
            ParsedBinaryKind::BrushAssetData { .. } | ParsedBinaryKind::BrushProfileData { .. } => {
                if !self.peers.contains_key(&client_id) {
                    return;
                }
            }
            ParsedBinaryKind::BrushAssetRequest { hash } => {
                if let Some(ref h) = hash {
                    if let Some(cached_pkt) = self.brush_assets.get(h) {
                        self.send_direct(client_id, OutboundFrame::Binary(cached_pkt));
                        return;
                    }
                }
            }
            ParsedBinaryKind::BrushProfileRequest { hash } => {
                if let Some(ref h) = hash {
                    if let Some(cached_pkt) = self.brush_profiles.get(h) {
                        self.send_direct(client_id, OutboundFrame::Binary(cached_pkt));
                        return;
                    }
                }
            }
            ParsedBinaryKind::CursorMove | ParsedBinaryKind::CameraSync => {}
        }

        // For TILE_CODEC_SUBRECT_LZ4, require an existing full base tile in self.tiles and compose
        // a self-contained full tile BEFORE allocating seq so late joiners and op_log catch-ups
        // NEVER receive an orphaned sub-rect patch without its base tile. Reuse the off-lock
        // precomposed result whenever the base tile did not change concurrently.
        let composed_subrect_full: Option<Vec<u8>> = match &frame.kind {
            ParsedBinaryKind::Tile { key, codec } if *codec == TILE_CODEC_SUBRECT_LZ4 => {
                let Some(base_pkt) = self.tiles.get(key) else {
                    return;
                };
                if let Some((pre_base, pre_full)) = precomposed_subrect {
                    if Arc::ptr_eq(base_pkt, &pre_base) {
                        Some(pre_full)
                    } else {
                        let Some(full_bin) = compose_subrect_into_base_tile(base_pkt, &frame.bin) else {
                            return;
                        };
                        Some(full_bin)
                    }
                } else {
                    let Some(full_bin) = compose_subrect_into_base_tile(base_pkt, &frame.bin) else {
                        return;
                    };
                    Some(full_bin)
                }
            }
            _ => None,
        };

        // Guard against an impossibly oversized single tile packet BEFORE allocating seq/broadcasting
        // so `self.tiles`, `op_log`, and live peers never diverge.
        if let ParsedBinaryKind::Tile { codec, .. } = &frame.kind {
            if *codec != TILE_CODEC_EMPTY {
                let incoming_len = composed_subrect_full
                    .as_ref()
                    .map_or(frame.bin.len(), |v| v.len());
                if incoming_len > MAX_TILE_STORE_BYTES {
                    return;
                }
            }
        }

        // Stamp authoritative server monotonic seq into bytes [3..7]
        let mut bin = frame.bin;
        let seq = self.next_seq();
        bin[3..7].copy_from_slice(&(seq as u32).to_le_bytes());
        let pkt = Arc::new(bin);

        match frame.kind {
            ParsedBinaryKind::Tile { key, codec } => {
                let is_empty = codec == TILE_CODEC_EMPTY;
                if is_empty {
                    if let Some(old) = self.tiles.remove(&key) {
                        self.tile_store_bytes = self.tile_store_bytes.saturating_sub(old.len());
                    }
                    if !self.tile_tombstones.contains_key(&key)
                        && self.tile_tombstones.len() >= MAX_TILE_TOMBSTONES
                    {
                        if let Some(oldest_key) = self
                            .tile_tombstones
                            .iter()
                            .min_by_key(|(_, (s, _))| *s)
                            .map(|(k, _)| k.clone())
                        {
                            self.tile_tombstones.remove(&oldest_key);
                        }
                    }
                    self.tile_tombstones
                        .insert(key.clone(), (seq, Arc::clone(&pkt)));
                    self.push_op_log(
                        seq,
                        Some(client_id),
                        Some(key),
                        OpPayload::Binary(Arc::clone(&pkt)),
                    );
                    self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), false);
                } else {
                    // Self-contained full packet for snapshot storage & op_log (composed when input was SUBRECT_LZ4)
                    let stored_pkt = if let Some(mut full_bin) = composed_subrect_full {
                        full_bin[3..7].copy_from_slice(&(seq as u32).to_le_bytes());
                        Arc::new(full_bin)
                    } else {
                        Arc::clone(&pkt)
                    };

                    self.tile_tombstones.remove(&key);
                    let pkt_len = stored_pkt.len();
                    let old_len = self.tiles.get(&key).map_or(0, |t| t.len());
                    // Evict oldest stored tiles (other than `key`) if count or byte cap is
                    // exceeded so `self.tiles` NEVER retains a stale version of `key` while
                    // `op_log` and live peers advance to the new tile!
                    while (!self.tiles.contains_key(&key) && self.tiles.len() >= MAX_STORED_TILES)
                        || self
                            .tile_store_bytes
                            .saturating_sub(old_len)
                            .saturating_add(pkt_len)
                            > MAX_TILE_STORE_BYTES
                    {
                        let Some(evict_key) = self
                            .tiles
                            .iter()
                            .filter(|(k, _)| *k != &key)
                            .min_by_key(|(_, v)| {
                                if v.len() >= 7 {
                                    u32::from_le_bytes([v[3], v[4], v[5], v[6]])
                                } else {
                                    0
                                }
                            })
                            .map(|(k, _)| k.clone())
                        else {
                            break;
                        };
                        if let Some(evicted) = self.tiles.remove(&evict_key) {
                            self.tile_store_bytes =
                                self.tile_store_bytes.saturating_sub(evicted.len());
                        }
                    }
                    let next_bytes = self
                        .tile_store_bytes
                        .saturating_sub(old_len)
                        .saturating_add(pkt_len);
                    self.tile_store_bytes = next_bytes;
                    self.tiles.insert(key.clone(), Arc::clone(&stored_pkt));
                    self.push_op_log(
                        seq,
                        Some(client_id),
                        Some(key),
                        OpPayload::Binary(stored_pkt),
                    );
                    // Live peers already have the base tile, so relay the compact wire packet directly
                    self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), false);
                }
            }
            ParsedBinaryKind::Mask {
                layer_id,
                is_full_replace,
            } => {
                let pkt_len = pkt.len();
                if is_full_replace {
                    self.prune_layer_masks(&layer_id);
                    if self.mask_store_bytes.saturating_add(pkt_len) <= MAX_MASK_STORE_BYTES {
                        self.mask_store_bytes = self.mask_store_bytes.saturating_add(pkt_len);
                        self.masks_incomplete.remove(&layer_id);
                        self.masks.insert(
                            layer_id,
                            vec![StoredMaskPacket {
                                seq,
                                packet: Arc::clone(&pkt),
                            }],
                        );
                    } else {
                        // Even the full mask does not fit: keep the layer flagged so later deltas
                        // are not stored on top of a missing base. No compaction request: a
                        // full replace is exactly what just failed.
                        self.masks_incomplete.entry(layer_id).or_insert(None);
                    }
                } else if self.masks_incomplete.contains_key(&layer_id) {
                    // History already has a gap: storing this delta would replay it on a wrong base.
                    self.mark_mask_incomplete_and_request_compaction(Some(client_id), &layer_id);
                } else {
                    let fits = self.masks.get(&layer_id).map_or(0, |e| e.len())
                        < MAX_MASK_PACKETS_PER_LAYER
                        && self.mask_store_bytes.saturating_add(pkt_len) <= MAX_MASK_STORE_BYTES;
                    if fits {
                        self.mask_store_bytes = self.mask_store_bytes.saturating_add(pkt_len);
                        self.masks.entry(layer_id).or_default().push(StoredMaskPacket {
                            seq,
                            packet: Arc::clone(&pkt),
                        });
                    } else {
                        self.mark_mask_incomplete_and_request_compaction(Some(client_id), &layer_id);
                    }
                }
                self.push_op_log(seq, Some(client_id), None, OpPayload::Binary(Arc::clone(&pkt)));
                self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), false);
            }
            ParsedBinaryKind::StrokeFinish {
                layer_id,
                vector_stroke,
            } => {
                // BUG #8: the server assigns an authoritative vecNum; rewrite the
                // broadcast packet so peers never see `vecNum: 0` / a colliding id.
                let mut out_pkt = Arc::clone(&pkt);
                if let (Some(lid), Some(mut vs)) = (layer_id.as_deref(), vector_stroke) {
                    if let Some(assigned_num) = self.apply_vector_stroke_finish(lid, vs.clone()) {
                        if let Some(st_obj) = vs.as_object_mut() {
                            st_obj.insert("vecNum".to_string(), serde_json::json!(assigned_num));
                        }
                        if let Ok(mut root) = serde_json::from_slice::<serde_json::Value>(&pkt[BINARY_HEADER_BYTES..]) {
                            if let Some(obj) = root.as_object_mut() {
                                obj.insert("vectorStroke".to_string(), vs);
                                if let Ok(new_payload) = serde_json::to_vec(&root) {
                                    let mut rewritten = Vec::with_capacity(BINARY_HEADER_BYTES + new_payload.len());
                                    rewritten.extend_from_slice(&pkt[..BINARY_HEADER_BYTES]);
                                    rewritten[7..11].copy_from_slice(&(new_payload.len() as u32).to_le_bytes());
                                    rewritten.extend_from_slice(&new_payload);
                                    out_pkt = Arc::new(rewritten);
                                }
                            }
                        }
                    }
                }
                self.push_op_log(seq, Some(client_id), None, OpPayload::Binary(Arc::clone(&out_pkt)));
                self.broadcast_live(Some(client_id), OutboundFrame::Binary(out_pkt), false);
            }
            ParsedBinaryKind::SelectiveUndo { stroke_id } => {
                if let Some(sid) = stroke_id.as_deref() {
                    self.apply_vector_selective_undo(sid);
                }
                self.push_op_log(seq, Some(client_id), None, OpPayload::Binary(Arc::clone(&pkt)));
                self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), false);
            }
            ParsedBinaryKind::StrokeStart { profile, .. } => {
                if let Some((profile_hash, mut profile_pkt)) = profile {
                    profile_pkt[3..7].copy_from_slice(&(seq as u32).to_le_bytes());
                    self.brush_profiles.insert(profile_hash, Arc::new(profile_pkt));
                }
                self.push_op_log(seq, Some(client_id), None, OpPayload::Binary(Arc::clone(&pkt)));
                self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), false);
            }
            ParsedBinaryKind::BrushAssetData { hash } => {
                if let Some(h) = hash {
                    self.brush_assets.insert(h, Arc::clone(&pkt));
                }
                // Intentionally NOT pushed to op_log: served on demand from bounded LRU cache
                self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), false);
            }
            ParsedBinaryKind::BrushProfileData { hash } => {
                if let Some(h) = hash {
                    self.brush_profiles.insert(h, Arc::clone(&pkt));
                }
                // Intentionally NOT pushed to op_log: served on demand from bounded LRU cache
                self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), false);
            }
            ParsedBinaryKind::StrokeChunk
            | ParsedBinaryKind::BrushAssetRequest { .. }
            | ParsedBinaryKind::BrushProfileRequest { .. }
            | ParsedBinaryKind::CursorMove
            | ParsedBinaryKind::CameraSync => {
                self.broadcast_live(Some(client_id), OutboundFrame::Binary(pkt), true);
            }
            ParsedBinaryKind::Ping { .. } | ParsedBinaryKind::Pong => {}
        }
    }

    /// Migrate a legacy array-form `vectorStrokes` (host-seeded v1 wire) into the
    /// v2 object format, assigning sequential `vecNum`s so no seeded stroke is lost.
    fn migrate_array_vector_strokes(
        arr: &[serde_json::Value],
    ) -> serde_json::Value {
        let mut strokes = serde_json::Map::new();
        let mut order = Vec::new();
        let mut next_num = 1u64;
        for stroke in arr.iter().take(MAX_SYNC_VECTOR_STROKES) {
            let mut s = stroke.clone();
            if let Some(s_obj) = s.as_object_mut() {
                if s_obj.get("vecNum").and_then(|v| v.as_u64()).is_none() {
                    s_obj.insert("vecNum".to_string(), serde_json::json!(next_num));
                }
                let num = s_obj
                    .get("vecNum")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(next_num)
                    .max(1);
                next_num = next_num.max(num.saturating_add(1));
                let key = num.to_string();
                if !strokes.contains_key(&key) {
                    order.push(serde_json::json!(num));
                }
                strokes.insert(key, s);
            }
        }
        serde_json::json!({
            "nextVecNum": next_num.max(1),
            "strokes": strokes,
            "order": order,
            "history": []
        })
    }

    /// Apply a committed vector stroke to the server document. Returns the
    /// authoritative `vecNum` assigned by the server (or `None` when the stroke
    /// was dropped — non-vector layer, over-capacity, or missing layer).
    fn apply_vector_stroke_finish(
        &mut self,
        layer_id: &str,
        vector_stroke: serde_json::Value,
    ) -> Option<u64> {
        let mut assigned: Option<u64> = None;
        if let Some(layer) = self
            .doc
            .layers
            .iter_mut()
            .find(|l| layer_id_of(l) == Some(layer_id))
        {
            if layer.get("type").and_then(|v| v.as_str()) == Some("vector") {
                let state = layer
                    .entry("vectorStrokes".to_string())
                    .or_insert_with(|| {
                        serde_json::json!({
                            "nextVecNum": 1,
                            "strokes": {},
                            "order": [],
                            "history": []
                        })
                    });
                // BUG #8: the host seeds DOC_SYNC_RESPONSE with an ARRAY of
                // vectorStrokes; migrate it to the v2 object format instead of
                // wiping every pre-existing seeded stroke.
                if let serde_json::Value::Array(ref arr) = state.clone() {
                    *state = Self::migrate_array_vector_strokes(&arr);
                }
                if !state.is_object() {
                    *state = serde_json::json!({
                        "nextVecNum": 1,
                        "strokes": {},
                        "order": [],
                        "history": []
                    });
                }
                if let Some(state_obj) = state.as_object_mut() {
                    let current_count = state_obj
                        .get("strokes")
                        .and_then(|v| v.as_object())
                        .map_or(0, |m| m.len());
                    if current_count < MAX_SYNC_VECTOR_STROKES {
                        let next_num = state_obj
                            .get("nextVecNum")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(1)
                            .max(1);
                        let requested = vector_stroke
                            .get("vecNum")
                            .and_then(|v| v.as_u64())
                            .filter(|&n| n > 0);
                        let vec_num = requested.unwrap_or(next_num);
                        let mut stored = vector_stroke;
                        if let Some(st_obj) = stored.as_object_mut() {
                            st_obj.insert("vecNum".to_string(), serde_json::json!(vec_num));
                            st_obj.remove("deleted");
                        }
                        let new_next = next_num.max(vec_num.saturating_add(1));
                        state_obj.insert("nextVecNum".to_string(), serde_json::json!(new_next));
                        let key = vec_num.to_string();
                        if let Some(strokes_map) = state_obj
                            .entry("strokes".to_string())
                            .or_insert_with(|| serde_json::json!({}))
                            .as_object_mut()
                        {
                            strokes_map.insert(key, stored);
                        }
                        if let Some(order_arr) = state_obj
                            .entry("order".to_string())
                            .or_insert_with(|| serde_json::json!([]))
                            .as_array_mut()
                        {
                            if !order_arr.iter().any(|v| v.as_u64() == Some(vec_num)) {
                                order_arr.push(serde_json::json!(vec_num));
                            }
                        }
                        assigned = Some(vec_num);
                    }
                }
            }
        }
        assigned
    }

    fn apply_vector_selective_undo(&mut self, stroke_id: &str) {
        let target_vec_num = stroke_id.parse::<u64>().ok();
        // BUG #8: vecNum restarts at 1 per layer, so a bare numeric strokeId can
        // collide across layers. Delete from the FIRST matching layer only.
        for layer in &mut self.doc.layers {
            let Some(state_obj) = layer
                .get_mut("vectorStrokes")
                .and_then(|v| v.as_object_mut())
            else {
                continue;
            };
            let mut removed_nums: Vec<u64> = Vec::new();
            if let Some(strokes_map) = state_obj
                .get_mut("strokes")
                .and_then(|v| v.as_object_mut())
            {
                let to_remove: Vec<String> = strokes_map
                    .iter()
                    .filter_map(|(k, st)| {
                        let match_num = target_vec_num.is_some()
                            && k.parse::<u64>().ok() == target_vec_num;
                        let match_id = st.get("id").and_then(|v| v.as_str()) == Some(stroke_id);
                        if match_num || match_id {
                            Some(k.clone())
                        } else {
                            None
                        }
                    })
                    .collect();
                if to_remove.is_empty() {
                    continue;
                }
                for k in to_remove {
                    if let Ok(n) = k.parse::<u64>() {
                        removed_nums.push(n);
                    }
                    strokes_map.remove(&k);
                }
            }
            if !removed_nums.is_empty() {
                if let Some(order_arr) = state_obj
                    .get_mut("order")
                    .and_then(|v| v.as_array_mut())
                {
                    order_arr.retain(|v| {
                        !v.as_u64().is_some_and(|n| removed_nums.contains(&n))
                    });
                }
            }
            break; // first matching layer only — no cross-layer deletion
        }
    }

    fn disconnect_client(&mut self, client_id: usize, fallback_peer_id: Option<String>) {
        self.clients.remove(&client_id);
        let removed_peer = self.peers.remove(&client_id);
        if self.host_client_id == Some(client_id) {
            self.host_client_id = None;
        }

        let peer_id = removed_peer.map(|p| p.id).or(fallback_peer_id);
        let seq = self.next_seq();
        let leave_msg = match &peer_id {
            Some(pid) => serde_json::json!({
                "type": "PEER_DISCONNECTED",
                "seq": seq,
                "peerId": pid,
                "clientId": client_id,
            }),
            None => serde_json::json!({
                "type": "PEER_DISCONNECTED",
                "seq": seq,
                "clientId": client_id,
            }),
        };
        let text = Arc::new(leave_msg.to_string());
        if peer_id.is_some() {
            self.push_op_log(seq, None, None, OpPayload::Text(Arc::clone(&text)));
        }
        self.broadcast_live(None, OutboundFrame::Text(text), false);
    }
}

struct TokenBucket {
    tokens: f64,
    capacity: f64,
    refill_per_sec: f64,
    last_refill: Instant,
}

impl TokenBucket {
    fn new(capacity: f64, refill_per_sec: f64) -> Self {
        Self {
            tokens: capacity,
            capacity,
            refill_per_sec,
            last_refill: Instant::now(),
        }
    }

    fn try_consume(&mut self, cost: f64) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        if elapsed > 0.0 {
            self.tokens = (self.tokens + elapsed * self.refill_per_sec).min(self.capacity);
            self.last_refill = now;
        }
        if self.tokens >= cost {
            self.tokens -= cost;
            true
        } else {
            false
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    #[allow(dead_code)]
    pub app_handle: Option<tauri::AppHandle>,
    pub room_name: String,
    pub room_token: Arc<String>,
    pub local_ip: String,
    pub port: u16,
    pub tunnel_origin: Arc<std::sync::RwLock<Option<String>>>,
    room: Arc<std::sync::Mutex<RoomState>>,
    client_slots: Arc<Semaphore>,
    connect_limiter: Arc<std::sync::Mutex<TokenBucket>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub is_running: bool,
    pub port: u16,
    pub local_ip: String,
    pub room_name: String,
    pub room_token: String,
    pub invite_url: String,
    pub peer_count: usize,
    pub is_global: bool,
    pub local_invite_url: Option<String>,
}

#[derive(Deserialize)]
struct WsAuthQuery {
    token: Option<String>,
}

pub struct ServerManager {
    shutdown_tx: Option<oneshot::Sender<()>>,
    current_info: Option<ServerInfo>,
    state: Option<AppState>,
    tunnel_child: Option<tokio::process::Child>,
}

impl ServerManager {
    pub fn new() -> Self {
        Self {
            shutdown_tx: None,
            current_info: None,
            state: None,
            tunnel_child: None,
        }
    }
}

pub static SERVER_MANAGER: std::sync::OnceLock<tokio::sync::Mutex<ServerManager>> =
    std::sync::OnceLock::new();

pub fn get_server_manager() -> &'static tokio::sync::Mutex<ServerManager> {
    SERVER_MANAGER.get_or_init(|| tokio::sync::Mutex::new(ServerManager::new()))
}

fn generate_room_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| format!("CSPRNG failure generating room token: {}", e))?;
    Ok(hex::encode(bytes))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_valid_port_suffix(rest: &str) -> bool {
    if rest.is_empty() {
        return true;
    }
    let Some(port_str) = rest.strip_prefix(':') else {
        return false;
    };
    !port_str.is_empty()
        && port_str.len() <= 5
        && port_str.bytes().all(|b| b.is_ascii_digit())
        && port_str.parse::<u16>().is_ok()
}

fn is_private_lan_ipv4(host: &str) -> bool {
    let Ok(ip) = host.parse::<std::net::Ipv4Addr>() else {
        return false;
    };
    let octets = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64) // Tailscale / CGNAT 100.64.0.0/10
}

fn is_allowed_origin(
    origin: &str,
    local_ip: &str,
    port: u16,
    tunnel_origin: Option<&str>,
    host_header: Option<&str>,
) -> bool {
    if origin.is_empty() || origin.eq_ignore_ascii_case("null") {
        return false;
    }
    if origin == "tauri://localhost"
        || origin == "http://tauri.localhost"
        || origin == "https://tauri.localhost"
    {
        return true;
    }
    if let Some(rest) = origin.strip_prefix("http://localhost") {
        if is_valid_port_suffix(rest) {
            return true;
        }
    }
    if let Some(rest) = origin.strip_prefix("http://127.0.0.1") {
        if is_valid_port_suffix(rest) {
            return true;
        }
    }
    // Allow local private-network Vite dev origins (:1420) for LAN tablet browser testing
    // without opening arbitrary LAN ports (e.g. :9999 remains blocked against CSWSH).
    if let Some(host_and_port) = origin.strip_prefix("http://") {
        if let Some(host_part) = host_and_port.strip_suffix(":1420") {
            if is_private_lan_ipv4(host_part) {
                return true;
            }
        }
    }
    let local_origin_with_port = format!("http://{}:{}", local_ip, port);
    if origin == local_origin_with_port {
        return true;
    }
    if port == 80 && origin == format!("http://{}", local_ip) {
        return true;
    }
    if let Some(tunnel) = tunnel_origin {
        if !tunnel.is_empty() && origin == tunnel.trim_end_matches('/') {
            return true;
        }
    }
    // Same-origin check against Host header (supports multi-NIC LAN / Tailscale IPs
    // while still blocking cross-site WebSocket hijacking from external domains).
    if let Some(host) = host_header {
        let trimmed_host = host.trim();
        if !trimmed_host.is_empty()
            && !trimmed_host.contains('/')
            && !trimmed_host.contains('@')
        {
            if let Some(origin_host) = origin
                .strip_prefix("http://")
                .or_else(|| origin.strip_prefix("https://"))
            {
                if origin_host.eq_ignore_ascii_case(trimmed_host) {
                    return true;
                }
            }
        }
    }
    false
}

/// Tries to discover the local LAN IP address by probing an outbound route
pub fn get_local_ip() -> String {
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("8.8.8.8:80").is_ok() {
            if let Ok(local_addr) = socket.local_addr() {
                let ip = local_addr.ip();
                if !ip.is_loopback() {
                    return ip.to_string();
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

const WEBSITE_URL: &str = "https://praisesora.github.io/inkstudio/";
const WEBSITE_DOWNLOAD_URL: &str = "https://praisesora.github.io/inkstudio/#download";
const GITHUB_RELEASES_LATEST_URL: &str = "https://github.com/praisesora/inkstudio/releases/latest";

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn query_percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (
                    (bytes[i + 1] as char).to_digit(16),
                    (bytes[i + 2] as char).to_digit(16),
                ) {
                    out.push(((hi << 4) | lo) as u8);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_params(query: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(q) = query else {
        return map;
    };
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let key = query_percent_decode(raw_k).trim().to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        let val = query_percent_decode(raw_v);
        map.entry(key).or_insert(val);
    }
    map
}

fn sanitize_header_host(raw: &str) -> Option<String> {
    // X-Forwarded-Host may contain a comma-separated list; take the first entry.
    let first = raw.split(',').next()?.trim();
    if first.is_empty()
        || first.len() > 255
        || first
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\' | '@' | '?' | '#'))
    {
        return None;
    }
    Some(first.to_string())
}

fn split_host_and_port(host_and_port: &str, default_port: u16) -> (String, u16) {
    let trimmed = host_and_port.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some(close_idx) = rest.find(']') {
            let host = format!("[{}]", &rest[..close_idx]);
            let after = &rest[close_idx + 1..];
            if let Some(port_str) = after.strip_prefix(':') {
                if let Ok(port) = port_str.parse::<u16>() {
                    if port > 0 {
                        return (host, port);
                    }
                }
            }
            return (host, default_port);
        }
    }
    if let Some((host_part, port_part)) = trimmed.rsplit_once(':') {
        if !host_part.contains(':') {
            if let Ok(port) = port_part.parse::<u16>() {
                if port > 0 {
                    return (host_part.to_string(), port);
                }
            }
        }
    }
    (trimmed.to_string(), default_port)
}

fn infer_request_is_secure(headers: &HeaderMap, host_without_port: &str, tunnel_origin: Option<&str>) -> bool {
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
    {
        let first = proto.split(',').next().unwrap_or("").trim();
        if first.eq_ignore_ascii_case("https") {
            return true;
        }
    }
    if let Some(cf_visitor) = headers.get("cf-visitor").and_then(|v| v.to_str().ok()) {
        if cf_visitor.to_ascii_lowercase().contains("\"https\"") {
            return true;
        }
    }
    if host_without_port
        .to_ascii_lowercase()
        .ends_with(".trycloudflare.com")
    {
        return true;
    }
    if let Some(tunnel) = tunnel_origin {
        if let Some(tunnel_host) = tunnel.trim().strip_prefix("https://") {
            let clean_tunnel_host = tunnel_host.trim_end_matches('/');
            if clean_tunnel_host.eq_ignore_ascii_case(host_without_port) {
                return true;
            }
        }
    }
    false
}

/// Builds the `inkstudio://` deep link and display room name for an incoming HTTP invite visit.
/// Security invariant: NEVER reads `state.room_token`; only forwards `token` if already present
/// in the visitor's own request URL query string.
fn build_invite_deep_link(
    state: &AppState,
    headers: &HeaderMap,
    uri: &axum::http::Uri,
) -> (String, String, String) {
    let params = parse_query_params(uri.query());
    let fallback_room = if state.room_name.trim().is_empty() {
        "Studio"
    } else {
        state.room_name.trim()
    };

    if let Some(p2p_code) = params
        .get("p2p")
        .or_else(|| params.get("code"))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let room_name = params
            .get("room")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(p2p_code)
            .to_string();
        let mut deep_link = format!("inkstudio://p2p?code={}", urlencoding_encode(p2p_code));
        if let Some(secret) = params
            .get("secret")
            .or_else(|| params.get("token"))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            deep_link.push_str(&format!("&secret={}", urlencoding_encode(secret)));
        }
        if room_name != p2p_code {
            deep_link.push_str(&format!("&room={}", urlencoding_encode(&room_name)));
        }
        if let Some(sig) = params
            .get("sig")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            deep_link.push_str(&format!("&sig={}", urlencoding_encode(sig)));
        }
        return (deep_link, room_name, format!("WebRTC P2P · {}", p2p_code));
    }

    let tunnel_origin = state.tunnel_origin.read().ok().and_then(|g| g.clone());
    let header_host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
        .and_then(sanitize_header_host);

    let fallback_host_port = if let Some(ref tunnel) = tunnel_origin {
        tunnel
            .trim()
            .strip_prefix("https://")
            .or_else(|| tunnel.trim().strip_prefix("http://"))
            .unwrap_or(tunnel.trim())
            .trim_end_matches('/')
            .to_string()
    } else {
        format!("{}:{}", state.local_ip, state.port)
    };

    let raw_host_port = header_host.unwrap_or(fallback_host_port);
    let (provisional_host, _) = split_host_and_port(&raw_host_port, state.port);
    let is_secure = infer_request_is_secure(headers, &provisional_host, tunnel_origin.as_deref());
    let default_port = if is_secure { 443 } else { 80 };
    let (host, port) = split_host_and_port(&raw_host_port, default_port);

    let room_name = params
        .get("room")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_room)
        .to_string();

    let mut deep_link = format!(
        "inkstudio://join?host={}&port={}&room={}",
        urlencoding_encode(&host),
        port,
        urlencoding_encode(&room_name)
    );
    if let Some(token) = params
        .get("token")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        deep_link.push_str(&format!("&token={}", urlencoding_encode(token)));
    }
    if is_secure {
        deep_link.push_str("&protocol=https");
    }

    let host_display = if port == 443 || port == 80 {
        host
    } else {
        format!("{}:{}", host, port)
    };

    (deep_link, room_name, host_display)
}

fn is_static_asset_probe(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    const ASSET_EXTS: &[&str] = &[
        ".js", ".mjs", ".cjs", ".css", ".map", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg",
        ".ico", ".woff", ".woff2", ".ttf", ".otf", ".wasm", ".json",
    ];
    ASSET_EXTS.iter().any(|ext| lower.ends_with(ext))
}

fn render_app_redirect_html(deep_link: &str, room_name: &str, host_display: &str) -> String {
    let escaped_deep_link = html_escape(deep_link);
    let escaped_room = html_escape(room_name);
    let escaped_host = html_escape(host_display);
    let escaped_website = html_escape(WEBSITE_URL);
    let escaped_download = html_escape(WEBSITE_DOWNLOAD_URL);
    let escaped_releases = html_escape(GITHUB_RELEASES_LATEST_URL);

    format!(
        r##"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#0b0c0a">
  <title>Ink Studio — {room}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23161814'/%3E%3Cpath d='M22.5 7.5L13 17l-2.5 7.5L18 22l9.5-9.5-5-5z' fill='none' stroke='%23e0ad63' stroke-width='2' stroke-linejoin='round'/%3E%3Ccircle cx='16.2' cy='15.8' r='1.4' fill='%23e0ad63'/%3E%3C/svg%3E">
  <style>
    :root {{
      --bg: #0b0c0a;
      --surface: #141612;
      --surface-2: #1b1e18;
      --border: #2a2e26;
      --text: #ecebe6;
      --muted: #989c91;
      --accent: #e0ad63;
      --accent-hover: #eab974;
      --accent-ink: #12100b;
      --ok: #6cc98a;
    }}
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0;
      min-height: 100%;
      background: radial-gradient(circle at 50% 0%, #191d16 0%, var(--bg) 62%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      -webkit-font-smoothing: antialiased;
    }}
    body {{
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }}
    .card {{
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
      overflow: hidden;
    }}
    .head {{
      padding: 20px 22px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 12px;
      background: rgba(255, 255, 255, 0.015);
    }}
    .logo {{
      width: 40px;
      height: 40px;
      border-radius: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }}
    .brand {{
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }}
    .sub {{
      font-size: 12px;
      color: var(--muted);
      margin-top: 2px;
    }}
    .body {{
      padding: 20px 22px 22px;
    }}
    .room-box {{
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 13px 14px;
      margin-bottom: 16px;
    }}
    .room-label {{
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
      margin-bottom: 4px;
    }}
    .room-name {{
      font-size: 16px;
      font-weight: 600;
      word-break: break-word;
    }}
    .room-host {{
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      color: var(--muted);
      margin-top: 4px;
      word-break: break-all;
    }}
    .status {{
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 13px;
      color: var(--text);
      margin-bottom: 16px;
      line-height: 1.4;
    }}
    .dot {{
      width: 9px;
      height: 9px;
      border-radius: 999px;
      background: var(--accent);
      flex-shrink: 0;
      animation: pulse 1.3s ease-in-out infinite;
    }}
    .dot.ok {{
      background: var(--ok);
      animation: none;
    }}
    .dot.idle {{
      background: var(--muted);
      animation: none;
    }}
    @keyframes pulse {{
      0%, 100% {{ opacity: 1; transform: scale(1); }}
      50% {{ opacity: 0.35; transform: scale(0.85); }}
    }}
    .actions {{
      display: flex;
      flex-direction: column;
      gap: 9px;
    }}
    .btn {{
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      padding: 11px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      text-decoration: none;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
    }}
    .btn:hover {{
      background: #23271f;
      border-color: #3a4035;
    }}
    .btn-primary {{
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-ink);
      font-weight: 600;
    }}
    .btn-primary:hover {{
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }}
    .btn-row {{
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }}
    .fallback {{
      margin-top: 16px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
    }}
    .fallback-title {{
      font-size: 12px;
      font-weight: 600;
      margin: 0 0 6px;
    }}
    .fallback-desc {{
      font-size: 12px;
      color: var(--muted);
      margin: 0 0 12px;
      line-height: 1.45;
    }}
    .redirect-note {{
      margin-top: 10px;
      font-size: 11px;
      color: var(--muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }}
    .link-btn {{
      background: none;
      border: none;
      padding: 0;
      color: var(--accent);
      font-size: 11px;
      cursor: pointer;
      text-decoration: underline;
    }}
    .hidden {{ display: none !important; }}
    .foot {{
      padding: 12px 22px;
      border-top: 1px solid var(--border);
      font-size: 11px;
      color: var(--muted);
      text-align: center;
      background: rgba(0, 0, 0, 0.18);
    }}
    @media (max-width: 420px) {{
      .btn-row {{ grid-template-columns: 1fr; }}
    }}
  </style>
</head>
<body
  data-default-room="{room}"
  data-website-url="{website}"
  data-website-download-url="{website_download}"
  data-releases-url="{releases}"
>
  <main class="card">
    <div class="head">
      <div class="logo" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#e0ad63" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M18.5 3.5l2 2L9 17l-4 1 1-4L18.5 3.5z"/>
          <path d="M15 7l2 2"/>
        </svg>
      </div>
      <div>
        <div class="brand">Ink Studio</div>
        <div class="sub" id="subtitle">Collaborative Canvas Invite</div>
      </div>
    </div>

    <div class="body">
      <div class="room-box">
        <div class="room-label" id="room-label">Session Room</div>
        <div class="room-name" id="room-name">{room}</div>
        <div class="room-host" id="room-host">{host}</div>
      </div>

      <div class="status">
        <span class="dot" id="status-dot"></span>
        <span id="status-text">Launching Ink Studio and connecting to the server…</span>
      </div>

      <div class="actions">
        <a id="open-app-btn" class="btn btn-primary" href="{deep_link}" rel="noopener">
          Open in Ink Studio
        </a>
        <button id="copy-link-btn" class="btn" type="button">
          Copy Invite Link
        </button>
      </div>

      <section id="fallback-box" class="fallback">
        <p class="fallback-title" id="fallback-title">Don't have Ink Studio installed?</p>
        <p class="fallback-desc" id="fallback-desc">
          Ink Studio runs a native GPU painting engine and requires the desktop app to draw together.
        </p>
        <div class="actions">
          <a id="download-btn" class="btn" href="{releases}" target="_blank" rel="noopener noreferrer">
            Download Latest Release
          </a>
          <a id="website-btn" class="btn" href="{website}" target="_blank" rel="noopener noreferrer">
            Visit Ink Studio Website
          </a>
        </div>
        <div id="redirect-note" class="redirect-note hidden">
          <span id="redirect-text"></span>
          <button id="cancel-redirect-btn" class="link-btn" type="button">Stay here</button>
        </div>
      </section>

      <noscript>
        <p class="fallback-desc" style="margin-top:14px;">
          JavaScript is disabled. Click <strong>Open in Ink Studio</strong> above, or download Ink Studio from
          <a href="{releases}" style="color:#e0ad63;">GitHub Releases</a>.
        </p>
      </noscript>
    </div>

    <div class="foot" id="footer-note">
      If Ink Studio is already open, paste the copied invite link in Collab → Join.
    </div>
  </main>

  <script>
  (function () {{
    var STRINGS = {{
      en: {{
        subtitle: 'Collaborative Canvas Invite',
        roomLabel: 'Session Room',
        launching: 'Launching Ink Studio and connecting to the server…',
        opened: 'Ink Studio opened — connecting directly to the room.',
        notDetected: 'Ink Studio did not open automatically. Install the app or click Open below.',
        openApp: 'Open in Ink Studio',
        copyLink: 'Copy Invite Link',
        copied: 'Invite link copied!',
        fallbackTitle: "Don't have Ink Studio installed?",
        fallbackDesc: 'Ink Studio uses a native GPU drawing engine and requires the desktop app to paint on this canvas.',
        downloadLatest: 'Download Latest Release',
        downloadVersion: 'Download Ink Studio {{ver}}',
        visitWebsite: 'Open Ink Studio Website',
        redirectingIn: 'Redirecting to Ink Studio website in {{sec}}s…',
        stayHere: 'Stay here',
        footer: 'Tip: You can also paste this link into Collab → Join inside Ink Studio.'
      }},
      ru: {{
        subtitle: 'Приглашение на совместный холст',
        roomLabel: 'Комната',
        launching: 'Запускаем Ink Studio и подключаемся к серверу…',
        opened: 'Ink Studio открыт — выполняется прямое подключение к серверу.',
        notDetected: 'Приложение Ink Studio не открылось автоматически. Скачайте его или нажмите «Открыть».',
        openApp: 'Открыть в Ink Studio',
        copyLink: 'Скопировать ссылку',
        copied: 'Ссылка скопирована!',
        fallbackTitle: 'Приложение Ink Studio не установлено?',
        fallbackDesc: 'В Ink Studio используется нативный GPU-движок холста — для рисования необходимо установить приложение.',
        downloadLatest: 'Скачать последний релиз',
        downloadVersion: 'Скачать Ink Studio {{ver}}',
        visitWebsite: 'Перейти на сайт Ink Studio',
        redirectingIn: 'Переход на сайт Ink Studio через {{sec}} сек…',
        stayHere: 'Остаться здесь',
        footer: 'Совет: вы также можете вставить эту ссылку в приложении (Совместная работа → Подключиться).'
      }},
      ja: {{
        subtitle: '共同キャンバスへの招待',
        roomLabel: 'ルーム',
        launching: 'Ink Studio を起動してサーバーに接続しています…',
        opened: 'Ink Studio が開きました — サーバーへ直接接続しています。',
        notDetected: 'Ink Studio が自動で開きませんでした。アプリをインストールするか下のボタンをクリックしてください。',
        openApp: 'Ink Studio で開く',
        copyLink: '招待リンクをコピー',
        copied: 'リンクをコピーしました！',
        fallbackTitle: 'Ink Studio がインストールされていませんか？',
        fallbackDesc: 'Ink Studio はネイティブ GPU 描画エンジンを使用するため、描画にはデスクトップアプリが必要です。',
        downloadLatest: '最新リリースをダウンロード',
        downloadVersion: 'Ink Studio {{ver}} をダウンロード',
        visitWebsite: 'Ink Studio 公式サイトへ',
        redirectingIn: '{{sec}} 秒後に公式サイトへ移動します…',
        stayHere: 'このページに残る',
        footer: 'ヒント: このリンクをアプリ内の「共同制作 → 参加」に貼り付けることもできます。'
      }},
      es: {{
        subtitle: 'Invitación a lienzo colaborativo',
        roomLabel: 'Sala',
        launching: 'Abriendo Ink Studio y conectando al servidor…',
        opened: 'Ink Studio se abrió — conectando directamente al servidor.',
        notDetected: 'Ink Studio no se abrió automáticamente. Instala la app o haz clic en Abrir.',
        openApp: 'Abrir en Ink Studio',
        copyLink: 'Copiar enlace de invitación',
        copied: '¡Enlace copiado!',
        fallbackTitle: '¿No tienes Ink Studio instalado?',
        fallbackDesc: 'Ink Studio usa un motor de dibujo GPU nativo y requiere la app de escritorio para dibujar.',
        downloadLatest: 'Descargar última versión',
        downloadVersion: 'Descargar Ink Studio {{ver}}',
        visitWebsite: 'Ir al sitio web de Ink Studio',
        redirectingIn: 'Redirigiendo al sitio web en {{sec}} s…',
        stayHere: 'Quedarme aquí',
        footer: 'Consejo: también puedes pegar este enlace en Colaborar → Unirse dentro de Ink Studio.'
      }}
    }};

    var langRaw = (navigator.language || 'en').toLowerCase().slice(0, 2);
    var L = STRINGS[langRaw] || STRINGS.en;

    function byId(id) {{ return document.getElementById(id); }}
    byId('subtitle').textContent = L.subtitle;
    byId('room-label').textContent = L.roomLabel;
    byId('status-text').textContent = L.launching;
    byId('open-app-btn').textContent = L.openApp;
    byId('copy-link-btn').textContent = L.copyLink;
    byId('fallback-title').textContent = L.fallbackTitle;
    byId('fallback-desc').textContent = L.fallbackDesc;
    byId('download-btn').textContent = L.downloadLatest;
    byId('website-btn').textContent = L.visitWebsite;
    byId('cancel-redirect-btn').textContent = L.stayHere;
    byId('footer-note').textContent = L.footer;

    var body = document.body;
    var defaultRoom = body.getAttribute('data-default-room') || 'Studio';
    var websiteDownloadUrl = body.getAttribute('data-website-download-url') || 'https://praisesora.github.io/inkstudio/#download';
    var releasesFallbackUrl = body.getAttribute('data-releases-url') || 'https://github.com/praisesora/inkstudio/releases/latest';
    var openAppBtn = byId('open-app-btn');
    var downloadBtn = byId('download-btn');
    var websiteBtn = byId('website-btn');
    var copyBtn = byId('copy-link-btn');
    var statusDot = byId('status-dot');
    var statusText = byId('status-text');
    var redirectNote = byId('redirect-note');
    var redirectText = byId('redirect-text');
    var cancelRedirectBtn = byId('cancel-redirect-btn');

    function buildClientDeepLink() {{
      try {{
        var params = new URLSearchParams(window.location.search);
        var p2p = (params.get('p2p') || params.get('code') || '').trim();
        if (p2p) {{
          var q = new URLSearchParams();
          q.set('code', p2p);
          var secret = (params.get('secret') || params.get('token') || '').trim();
          if (secret) q.set('secret', secret);
          var p2pRoom = (params.get('room') || '').trim();
          if (p2pRoom && p2pRoom !== p2p) q.set('room', p2pRoom);
          var sig = (params.get('sig') || '').trim();
          if (sig) q.set('sig', sig);
          byId('room-name').textContent = p2pRoom || p2p;
          byId('room-host').textContent = 'WebRTC P2P · ' + p2p;
          return 'inkstudio://p2p?' + q.toString();
        }}

        var host = window.location.hostname;
        if (!host) return openAppBtn.getAttribute('href') || '';
        var isHttps = window.location.protocol === 'https:' || host.toLowerCase().endsWith('.trycloudflare.com');
        var port = window.location.port ? parseInt(window.location.port, 10) : (isHttps ? 443 : 80);
        if (!isFinite(port) || port <= 0) port = isHttps ? 443 : 80;
        var room = (params.get('room') || defaultRoom || 'Studio').trim() || 'Studio';
        var token = (params.get('token') || '').trim();

        var q2 = new URLSearchParams();
        q2.set('host', host);
        q2.set('port', String(port));
        q2.set('room', room);
        if (token) q2.set('token', token);
        if (isHttps) q2.set('protocol', 'https');

        byId('room-name').textContent = room;
        byId('room-host').textContent = (port === 443 || port === 80) ? host : (host + ':' + port);
        return 'inkstudio://join?' + q2.toString();
      }} catch (_) {{
        return openAppBtn.getAttribute('href') || '';
      }}
    }}

    var deepLink = buildClientDeepLink();
    if (deepLink) {{
      openAppBtn.setAttribute('href', deepLink);
    }}

    var appOpened = false;
    var redirectCancelled = false;
    var countdownInterval = null;
    var fallbackTimer = null;

    function cancelRedirect() {{
      redirectCancelled = true;
      if (countdownInterval) {{
        clearInterval(countdownInterval);
        countdownInterval = null;
      }}
      redirectNote.classList.add('hidden');
    }}

    function markAppOpened() {{
      if (appOpened) return;
      appOpened = true;
      if (fallbackTimer) {{
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }}
      cancelRedirect();
      statusDot.className = 'dot ok';
      statusText.textContent = L.opened;
    }}

    window.addEventListener('blur', markAppOpened);
    window.addEventListener('pagehide', markAppOpened);
    document.addEventListener('visibilitychange', function () {{
      if (document.hidden) markAppOpened();
    }});

    function launchApp() {{
      if (!deepLink) return;
      try {{
        window.location.href = deepLink;
      }} catch (_) {{}}
    }}

    openAppBtn.addEventListener('click', function () {{
      cancelRedirect();
      statusDot.className = 'dot';
      statusText.textContent = L.launching;
    }});
    downloadBtn.addEventListener('click', cancelRedirect);
    websiteBtn.addEventListener('click', cancelRedirect);
    cancelRedirectBtn.addEventListener('click', cancelRedirect);

    copyBtn.addEventListener('click', function () {{
      cancelRedirect();
      var text = window.location.href;
      if (navigator.clipboard && navigator.clipboard.writeText) {{
        navigator.clipboard.writeText(text).then(function () {{
          copyBtn.textContent = L.copied;
          setTimeout(function () {{ copyBtn.textContent = L.copyLink; }}, 2200);
        }}).catch(function () {{}});
      }}
    }});

    // Background lookup of the latest GitHub release asset for the visitor's OS
    function detectOS() {{
      var ua = ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '').toLowerCase();
      if (ua.indexOf('win') !== -1) return 'windows';
      if (ua.indexOf('mac') !== -1 || ua.indexOf('darwin') !== -1) return 'macos';
      if (ua.indexOf('linux') !== -1 || ua.indexOf('x11') !== -1) return 'linux';
      return 'windows';
    }}

    function formatSize(bytes) {{
      if (!isFinite(bytes) || bytes <= 0) return '';
      var mb = bytes / (1024 * 1024);
      return mb >= 1 ? (' (' + mb.toFixed(1) + ' MB)') : '';
    }}

    function pickBestAsset(assets, os) {{
      if (!Array.isArray(assets)) return null;
      var prefix = 'https://github.com/praisesora/inkstudio/releases/';
      var best = null;
      var bestScore = 999;
      for (var i = 0; i < assets.length; i++) {{
        var a = assets[i];
        if (!a || typeof a.name !== 'string' || typeof a.browser_download_url !== 'string') continue;
        if (a.browser_download_url.indexOf(prefix) !== 0) continue;
        var n = a.name.toLowerCase();
        if (n === 'latest.json' || n.endsWith('.sig') || n.endsWith('.nsis.zip') || n.endsWith('.msi.zip') || n.endsWith('.app.tar.gz') || n.endsWith('.appimage.tar.gz')) continue;
        var score = 999;
        if (os === 'windows') {{
          if (n.endsWith('.exe') && n.indexOf('portable') === -1) score = 1;
          else if (n.endsWith('.msi')) score = 2;
          else if (n.endsWith('.zip') && n.indexOf('portable') !== -1) score = 3;
        }} else if (os === 'macos') {{
          if (n.endsWith('.dmg')) score = 1;
        }} else if (os === 'linux') {{
          if (n.endsWith('.appimage')) score = 1;
          else if (n.endsWith('.deb')) score = 2;
          else if (n.endsWith('.rpm')) score = 3;
        }}
        if (score < bestScore) {{
          bestScore = score;
          best = a;
        }}
      }}
      return best;
    }}

    function fetchLatestRelease() {{
      if (typeof fetch !== 'function') return;
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var tId = ctrl ? setTimeout(function () {{ ctrl.abort(); }}, 6000) : null;
      fetch('https://api.github.com/repos/praisesora/inkstudio/releases/latest', {{
        headers: {{ 'Accept': 'application/vnd.github+json' }},
        signal: ctrl ? ctrl.signal : undefined
      }})
        .then(function (r) {{ return r.ok ? r.json() : null; }})
        .then(function (rel) {{
          if (tId) clearTimeout(tId);
          if (!rel || !rel.tag_name) return;
          var ver = String(rel.tag_name);
          var asset = pickBestAsset(rel.assets, detectOS());
          var href = (asset && asset.browser_download_url) ? asset.browser_download_url : releasesFallbackUrl;
          downloadBtn.setAttribute('href', href);
          var label = L.downloadVersion.replace('{{ver}}', ver) + (asset ? formatSize(asset.size) : '');
          downloadBtn.textContent = label;
        }})
        .catch(function () {{
          if (tId) clearTimeout(tId);
        }});
    }}

    fetchLatestRelease();

    // Auto-launch the desktop app immediately after initial paint
    setTimeout(launchApp, 60);

    // If the app didn't take focus within 2.2s, promote the download / website fallback
    fallbackTimer = setTimeout(function () {{
      if (appOpened || document.hidden) return;
      statusDot.className = 'dot idle';
      statusText.textContent = L.notDetected;
      downloadBtn.classList.add('btn-primary');
      openAppBtn.classList.remove('btn-primary');

      if (!redirectCancelled) {{
        var sec = 6;
        redirectNote.classList.remove('hidden');
        redirectText.textContent = L.redirectingIn.replace('{{sec}}', String(sec));
        countdownInterval = setInterval(function () {{
          if (appOpened || redirectCancelled || document.hidden) {{
            cancelRedirect();
            return;
          }}
          sec -= 1;
          if (sec <= 0) {{
            cancelRedirect();
            window.location.href = websiteDownloadUrl;
          }} else {{
            redirectText.textContent = L.redirectingIn.replace('{{sec}}', String(sec));
          }}
        }}, 1000);
      }}
    }}, 2200);
  }})();
  </script>
</body>
</html>
"##,
        room = escaped_room,
        host = escaped_host,
        deep_link = escaped_deep_link,
        website = escaped_website,
        website_download = escaped_download,
        releases = escaped_releases,
    )
}

async fn invite_redirect_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: axum::http::Uri,
) -> impl IntoResponse {
    let path = uri.path();
    if path == "/robots.txt" {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            "User-agent: *\nDisallow: /\n",
        )
            .into_response();
    }
    if path == "/favicon.ico" {
        return StatusCode::NO_CONTENT.into_response();
    }
    if is_static_asset_probe(path) {
        return (StatusCode::NOT_FOUND, "404 Not Found").into_response();
    }

    let (deep_link, room_name, host_display) = build_invite_deep_link(&state, &headers, &uri);
    let html = render_app_redirect_html(&deep_link, &room_name, &host_display);

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-cache, must-revalidate"),
    );
    resp_headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    resp_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp_headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    resp_headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src https://api.github.com; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
        ),
    );

    (StatusCode::OK, resp_headers, html).into_response()
}

#[cfg(target_os = "windows")]
fn cloudflared_install_path() -> PathBuf {
    let local_appdata = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(local_appdata)
        .join("InkStudio")
        .join("bin")
        .join(CLOUDFLARED_BIN_NAME)
}

/// Linux: `$XDG_DATA_HOME/com.inkstudio.app/bin/cloudflared` (else `~/.local/share/...`), never
/// the working directory.
#[cfg(target_os = "linux")]
fn cloudflared_install_path() -> PathBuf {
    crate::xdg_dirs::app_data_dir()
        .unwrap_or_else(|| {
            let uid = unsafe { libc::getuid() };
            std::env::temp_dir().join(format!("inkstudio_{uid}"))
        })
        .join("bin")
        .join(CLOUDFLARED_BIN_NAME)
}

#[cfg(all(not(target_os = "windows"), not(target_os = "linux")))]
fn cloudflared_install_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".inkstudio")
        .join("bin")
        .join(CLOUDFLARED_BIN_NAME)
}

/// Marks the verified download executable (`rwxr-xr-x`) before it is moved into place.
#[cfg(unix)]
fn make_executable(path: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("Failed to mark cloudflared executable: {}", e))
}

async fn locate_cloudflared() -> Result<PathBuf, String> {
    // 1. Next to current executable or in its bin/
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(parent) = exe_path.parent() {
            let next_to_exe = parent.join(CLOUDFLARED_BIN_NAME);
            if next_to_exe.exists() {
                return Ok(next_to_exe);
            }
            let in_bin = parent.join("bin").join(CLOUDFLARED_BIN_NAME);
            if in_bin.exists() {
                return Ok(in_bin);
            }
        }
    }

    // 2. Project development folders
    let dev_bin_1 = PathBuf::from("src-tauri").join("bin").join(CLOUDFLARED_BIN_NAME);
    if dev_bin_1.exists() {
        return Ok(dev_bin_1);
    }
    let dev_bin_2 = PathBuf::from("bin").join(CLOUDFLARED_BIN_NAME);
    if dev_bin_2.exists() {
        return Ok(dev_bin_2);
    }

    // 3. AppData / LocalAppData
    let target_path = cloudflared_install_path();
    if target_path.exists() {
        return Ok(target_path);
    }

    // 4. In system PATH
    let mut check_path = tokio::process::Command::new("cloudflared");
    check_path.arg("--version");
    #[cfg(windows)]
    check_path.creation_flags(CREATE_NO_WINDOW);
    if let Ok(output) = check_path.output().await {
        if output.status.success() {
            return Ok(PathBuf::from("cloudflared"));
        }
    }

    Err(format!(
        "cloudflared is not installed. Install cloudflared manually or invoke download_cloudflared (pinned v{} with SHA-256 verification).",
        PINNED_CLOUDFLARED_VERSION
    ))
}

fn verify_sha256_bytes(bytes: &[u8], expected_hex: &str) -> Result<String, String> {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let actual_hex = hex::encode(hasher.finalize());
    let expected_lower = expected_hex.trim().to_ascii_lowercase();
    if constant_time_eq(actual_hex.as_bytes(), expected_lower.as_bytes()) {
        Ok(actual_hex)
    } else {
        Err(format!(
            "SHA-256 verification failed (expected {}, got {})",
            expected_lower, actual_hex
        ))
    }
}

/// Replaces the verified `.tgz` at `path` with the `cloudflared` binary inside it.
#[cfg(target_os = "macos")]
async fn unpack_cloudflared_tgz(path: &std::path::Path) -> Result<(), String> {
    let staging = path.with_extension("unpack");
    let _ = tokio::fs::remove_dir_all(&staging).await;
    tokio::fs::create_dir_all(&staging)
        .await
        .map_err(|e| format!("Failed to create unpack directory: {}", e))?;
    let status = tokio::process::Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(path)
        .arg("-C")
        .arg(&staging)
        .arg(CLOUDFLARED_BIN_NAME)
        .status()
        .await;
    let binary = staging.join(CLOUDFLARED_BIN_NAME);
    let is_file = tokio::fs::symlink_metadata(&binary)
        .await
        .is_ok_and(|m| m.is_file() && m.len() <= MAX_CLOUDFLARED_BYTES);
    let result = if status.is_ok_and(|s| s.success()) && is_file {
        tokio::fs::rename(&binary, path)
            .await
            .map_err(|e| format!("Failed to move the unpacked cloudflared binary: {}", e))
    } else {
        Err("Failed to unpack the cloudflared archive".to_string())
    };
    let _ = tokio::fs::remove_dir_all(&staging).await;
    result
}

/// Explicit user-initiated download of pinned cloudflared binary with mandatory SHA-256 verification.
pub async fn download_cloudflared() -> Result<String, String> {
    let Some((pinned_url, pinned_sha256)) = pinned_cloudflared_asset() else {
        return Err(format!(
            "No pinned cloudflared v{} build for this platform; install cloudflared manually.",
            PINNED_CLOUDFLARED_VERSION
        ));
    };
    let target_path = cloudflared_install_path();
    if let Some(parent) = target_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Failed to create bin directory: {}", e))?;
    }

    let tmp_path = if cfg!(target_os = "windows") {
        target_path.with_extension("exe.tmp")
    } else {
        target_path.with_extension("tmp")
    };
    let _ = tokio::fs::remove_file(&tmp_path).await;

    let mut download_proc = tokio::process::Command::new(CURL_PROGRAM);
    download_proc.args([
        "--proto",
        "=https",
        "--tlsv1.2",
        "-f",
        "-L",
        "-s",
        "--max-filesize",
        &MAX_CLOUDFLARED_BYTES.to_string(),
        pinned_url,
        "-o",
    ]);
    download_proc.arg(&tmp_path);
    #[cfg(windows)]
    download_proc.creation_flags(CREATE_NO_WINDOW);

    let status = download_proc
        .status()
        .await
        .map_err(|e| format!("Failed to execute {}: {}", CURL_PROGRAM, e))?;

    if !status.success() || !tmp_path.exists() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(format!(
            "Failed to download cloudflared v{}",
            PINNED_CLOUDFLARED_VERSION
        ));
    }

    let meta = tokio::fs::symlink_metadata(&tmp_path)
        .await
        .map_err(|e| format!("Failed to stat downloaded binary: {}", e))?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_CLOUDFLARED_BYTES {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err("Downloaded cloudflared artifact failed safety checks".to_string());
    }

    let bytes = tokio::fs::read(&tmp_path)
        .await
        .map_err(|e| format!("Failed to read downloaded binary: {}", e))?;

    if let Err(err) = verify_sha256_bytes(&bytes, pinned_sha256) {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(err);
    }

    #[cfg(target_os = "macos")]
    if let Err(err) = unpack_cloudflared_tgz(&tmp_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(err);
    }

    #[cfg(unix)]
    if let Err(err) = make_executable(&tmp_path) {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(err);
    }

    if tokio::fs::rename(&tmp_path, &target_path).await.is_err() {
        let _ = tokio::fs::remove_file(&target_path).await;
        if let Err(e) = tokio::fs::rename(&tmp_path, &target_path).await {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(format!("Failed to install verified cloudflared binary: {}", e));
        }
    }

    Ok(target_path.to_string_lossy().to_string())
}

fn extract_trycloudflare_url(line: &str) -> Option<String> {
    if let Some(start_idx) = line.find("https://") {
        let remainder = &line[start_idx..];
        let end_idx = remainder
            .find(|c: char| c.is_whitespace() || c == '|' || c == '+' || c == '\r' || c == '\n')
            .unwrap_or(remainder.len());
        let candidate = remainder[..end_idx].trim().trim_end_matches('/');
        if let Some(host) = candidate.strip_prefix("https://") {
            if host.ends_with(".trycloudflare.com")
                && !host.contains('/')
                && !host.contains('@')
                && !host.contains('?')
                && host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
            {
                return Some(candidate.to_string());
            }
        }
    }
    None
}

pub async fn is_cloudflared_installed() -> bool {
    locate_cloudflared().await.is_ok()
}

async fn ensure_cloudflared() -> Result<PathBuf, String> {
    if let Ok(path) = locate_cloudflared().await {
        return Ok(path);
    }
    let installed = download_cloudflared().await?;
    Ok(PathBuf::from(installed))
}

async fn start_cloudflare_tunnel(port: u16) -> Result<(tokio::process::Child, String), String> {
    let exe_path = ensure_cloudflared().await?;
    let mut cmd = tokio::process::Command::new(exe_path);
    cmd.args([
        "tunnel",
        "--url",
        &format!("http://127.0.0.1:{}", port),
        "--protocol",
        "http2",
        "--no-autoupdate",
    ])
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start cloudflared: {}", e))?;

    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Could not capture cloudflared stderr".to_string())?;

    let mut reader = BufReader::new(stderr).lines();
    let mut found_url: Option<String> = None;
    let mut last_error_line: Option<String> = None;

    let overall_deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(30);
    let mut post_url_deadline: Option<tokio::time::Instant> = None;

    loop {
        let active_deadline = match post_url_deadline {
            Some(d) => d.min(overall_deadline),
            None => overall_deadline,
        };

        let next = tokio::select! {
            line = reader.next_line() => Some(line),
            _ = tokio::time::sleep_until(active_deadline) => None,
        };

        match next {
            Some(Ok(Some(line))) => {
                if found_url.is_none() {
                    if let Some(url) = extract_trycloudflare_url(&line) {
                        found_url = Some(url);
                        // Wait briefly for Cloudflare edge registration so the link works immediately
                        post_url_deadline =
                            Some(tokio::time::Instant::now() + tokio::time::Duration::from_secs(8));
                    }
                }
                let lower = line.to_ascii_lowercase();
                if lower.contains("err") || lower.contains("failed") || lower.contains("unable") {
                    last_error_line = Some(line.trim().chars().take(180).collect());
                }
                if found_url.is_some()
                    && (line.contains("Registered tunnel connection")
                        || lower.contains("connection registered"))
                {
                    break;
                }
            }
            Some(Ok(None)) | Some(Err(_)) => {
                // Process closed stderr / exited
                break;
            }
            None => {
                // Deadline reached
                break;
            }
        }
    }

    match found_url {
        Some(url) => {
            // Confirm process is still alive
            if let Ok(Some(exit_status)) = child.try_wait() {
                let detail = last_error_line
                    .map(|l| format!(" ({})", l))
                    .unwrap_or_default();
                return Err(format!(
                    "Cloudflare tunnel exited unexpectedly ({}){}",
                    exit_status, detail
                ));
            }
            // Keep draining stderr in the background so cloudflared never receives EPIPE
            tokio::spawn(async move {
                while let Ok(Some(_)) = reader.next_line().await {}
            });
            Ok((child, url))
        }
        None => {
            let _ = child.kill().await;
            let detail = last_error_line
                .map(|l| format!(": {}", l))
                .unwrap_or_default();
            Err(format!(
                "Could not establish Cloudflare tunnel URL{}",
                detail
            ))
        }
    }
}

fn build_router(state: AppState) -> Router {
    let cors_local_ip = state.local_ip.clone();
    let cors_port = state.port;
    let cors_tunnel_origin = Arc::clone(&state.tunnel_origin);

    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin: &HeaderValue, req| {
            let Ok(origin_str) = origin.to_str() else {
                return false;
            };
            let host_str = req.headers.get(header::HOST).and_then(|v| v.to_str().ok());
            let tunnel = cors_tunnel_origin.read().ok().and_then(|g| g.clone());
            is_allowed_origin(
                origin_str,
                &cors_local_ip,
                cors_port,
                tunnel.as_deref(),
                host_str,
            )
        }))
        .allow_methods([Method::GET, Method::OPTIONS])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);

    Router::new()
        .route("/ws", get(ws_handler))
        .fallback(invite_redirect_handler)
        .with_state(state)
        .layer(cors)
}

pub async fn start_embedded_server(
    app_handle: Option<tauri::AppHandle>,
    port: u16,
    room_name: String,
    enable_tunnel: bool,
) -> Result<ServerInfo, String> {
    let mut manager = get_server_manager().lock().await;

    // If a server is already running, shut it down first
    if let Some(tx) = manager.shutdown_tx.take() {
        let _ = tx.send(());
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
    }
    if let Some(mut child) = manager.tunnel_child.take() {
        let _ = child.kill().await;
    }

    let room_token = generate_room_token()?;
    let local_ip = get_local_ip();
    let encoded_room = urlencoding_encode(&room_name);
    let local_invite_url = format!(
        "http://{}:{}/?room={}&token={}",
        local_ip, port, encoded_room, room_token
    );

    let mut invite_url = local_invite_url.clone();
    let mut tunnel_child = None;
    let mut is_global = false;

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let tunnel_origin = Arc::new(std::sync::RwLock::new(None));
    let app_state = AppState {
        app_handle,
        room_name: room_name.clone(),
        room_token: Arc::new(room_token.clone()),
        local_ip: local_ip.clone(),
        port,
        tunnel_origin: Arc::clone(&tunnel_origin),
        room: Arc::new(std::sync::Mutex::new(RoomState::new(room_name.clone()))),
        client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
        connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
            CONNECT_BURST,
            CONNECT_REFILL_PER_SEC,
        ))),
    };

    let router = build_router(app_state.clone());

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Failed to bind to port {}: {}", port, e))?;

    tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await;
    });

    if enable_tunnel {
        match start_cloudflare_tunnel(port).await {
            Ok((child, tunnel_base_url)) => {
                if let Ok(mut guard) = tunnel_origin.write() {
                    *guard = Some(tunnel_base_url.clone());
                }
                invite_url = format!(
                    "{}/?room={}&token={}",
                    tunnel_base_url, encoded_room, room_token
                );
                tunnel_child = Some(child);
                is_global = true;
            }
            Err(err) => {
                // Do not silently fall back to an unreachable private LAN IP when Worldwide was requested.
                let _ = shutdown_tx.send(());
                return Err(format!("Worldwide tunnel failed: {}", err));
            }
        }
    }

    let info = ServerInfo {
        is_running: true,
        port,
        local_ip,
        room_name,
        room_token,
        invite_url,
        peer_count: 0,
        is_global,
        local_invite_url: Some(local_invite_url),
    };

    manager.shutdown_tx = Some(shutdown_tx);
    manager.tunnel_child = tunnel_child;
    manager.current_info = Some(info.clone());
    manager.state = Some(app_state);

    Ok(info)
}

pub async fn stop_embedded_server() -> Result<(), String> {
    let mut manager = get_server_manager().lock().await;
    if let Some(tx) = manager.shutdown_tx.take() {
        let _ = tx.send(());
    }
    if let Some(mut child) = manager.tunnel_child.take() {
        let _ = child.kill().await;
    }
    manager.current_info = None;
    manager.state = None;
    manager.tunnel_child = None;
    Ok(())
}

/// Synchronous teardown hook for `RunEvent::Exit` to guarantee `cloudflared` termination.
pub fn shutdown_sync() {
    let Some(manager_lock) = SERVER_MANAGER.get() else {
        return;
    };

    if let Ok(mut manager) = manager_lock.try_lock() {
        if let Some(tx) = manager.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(mut child) = manager.tunnel_child.take() {
            let _ = child.start_kill();
            let _ = child.try_wait();
        }
        manager.current_info = None;
        manager.state = None;
        return;
    }

    tauri::async_runtime::block_on(async {
        let _ = tokio::time::timeout(
            tokio::time::Duration::from_secs(2),
            stop_embedded_server(),
        )
        .await;
    });
}

pub async fn get_server_status() -> ServerInfo {
    let manager = get_server_manager().lock().await;
    if let (Some(info), Some(state)) = (&manager.current_info, &manager.state) {
        let count = state.room.lock().map(|r| r.clients.len()).unwrap_or(0);
        let mut updated = info.clone();
        updated.peer_count = count;
        updated
    } else {
        ServerInfo {
            is_running: false,
            port: 30303,
            local_ip: get_local_ip(),
            room_name: String::new(),
            room_token: String::new(),
            invite_url: String::new(),
            peer_count: 0,
            is_global: false,
            local_invite_url: None,
        }
    }
}

fn extract_auth_token<'a>(query: &'a WsAuthQuery, headers: &'a HeaderMap) -> Option<&'a str> {
    if let Some(token) = query.token.as_deref() {
        if !token.is_empty() {
            return Some(token);
        }
    }
    if let Some(auth_val) = headers.get(header::AUTHORIZATION) {
        if let Ok(auth_str) = auth_val.to_str() {
            if let Some(bearer) = auth_str.strip_prefix("Bearer ") {
                if !bearer.is_empty() {
                    return Some(bearer);
                }
            }
        }
    }
    None
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WsAuthQuery>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> impl IntoResponse {
    // 1. Connection-attempt rate limiting
    {
        let allowed = state
            .connect_limiter
            .lock()
            .map(|mut limiter| limiter.try_consume(1.0))
            .unwrap_or(false);
        if !allowed {
            return (StatusCode::TOO_MANY_REQUESTS, "Too many connection attempts").into_response();
        }
    }

    // 2. Origin check when Origin header is present (prevents cross-site WebSocket hijacking)
    if let Some(origin_val) = headers.get(header::ORIGIN) {
        let host_str = headers.get(header::HOST).and_then(|v| v.to_str().ok());
        let origin_allowed = origin_val.to_str().ok().map_or(false, |origin_str| {
            let tunnel = state.tunnel_origin.read().ok().and_then(|g| g.clone());
            is_allowed_origin(
                origin_str,
                &state.local_ip,
                state.port,
                tunnel.as_deref(),
                host_str,
            )
        });
        if !origin_allowed {
            return (StatusCode::FORBIDDEN, "Origin not allowed").into_response();
        }
    }

    // 3. Constant-time room token verification
    let provided = extract_auth_token(&query, &headers);
    let token_valid = provided.map_or(false, |tok| {
        constant_time_eq(tok.as_bytes(), state.room_token.as_bytes())
    });
    if !token_valid {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }

    // 4. Enforce strict concurrent client ceiling atomically before upgrade
    let Ok(permit) = Arc::clone(&state.client_slots).try_acquire_owned() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "Room is full").into_response();
    };

    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .max_frame_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state, permit))
}

#[inline]
fn is_forbidden_json_key(k: &str) -> bool {
    k == "__proto__" || k == "constructor" || k == "prototype"
}

#[inline]
fn is_background_layer_id(id: &str) -> bool {
    id == "layer-bg" || id.starts_with("layer-bg")
}

#[inline]
fn layer_id_of(layer: &serde_json::Map<String, serde_json::Value>) -> Option<&str> {
    layer.get("id").and_then(|v| v.as_str())
}

fn value_to_peer_id(val: &serde_json::Value) -> Option<String> {
    let s = match val {
        serde_json::Value::String(s) => s.trim().to_string(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => return None,
    };
    if s.is_empty() || s.len() > 128 {
        return None;
    }
    Some(s)
}

fn parse_peer_from_join(
    obj: &serde_json::Map<String, serde_json::Value>,
    client_id: usize,
) -> Option<PeerRecord> {
    let peer_obj = obj.get("peer")?.as_object()?;
    let id = value_to_peer_id(peer_obj.get("id")?)?;
    let name: String = peer_obj
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Guest")
        .trim()
        .chars()
        .take(64)
        .collect();
    let name = if name.is_empty() {
        "Guest".to_string()
    } else {
        name
    };
    let color: String = peer_obj
        .get("color")
        .and_then(|v| v.as_str())
        .unwrap_or("#38bdf8")
        .trim()
        .chars()
        .take(32)
        .collect();
    let is_host = peer_obj
        .get("isHost")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut raw = serde_json::Map::new();
    raw.insert("id".to_string(), serde_json::Value::String(id.clone()));
    raw.insert("name".to_string(), serde_json::Value::String(name.clone()));
    raw.insert(
        "color".to_string(),
        serde_json::Value::String(if color.is_empty() {
            "#38bdf8".to_string()
        } else {
            color.clone()
        }),
    );
    raw.insert("isHost".to_string(), serde_json::Value::Bool(is_host));
    let initial_role = if is_host {
        PeerRole::Host
    } else {
        PeerRole::Editor
    };
    raw.insert(
        "role".to_string(),
        serde_json::Value::String(initial_role.as_str().to_string()),
    );

    Some(PeerRecord {
        client_id,
        id,
        name,
        is_host,
        role: initial_role,
        raw,
    })
}

fn sanitize_layer_object(
    raw: &serde_json::Map<String, serde_json::Value>,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let id = raw.get("id")?.as_str()?.trim();
    if id.is_empty() || id.len() > 256 {
        return None;
    }
    let mut out = serde_json::Map::with_capacity(raw.len());
    for (k, v) in raw {
        if is_forbidden_json_key(k) {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    out.insert("id".to_string(), serde_json::Value::String(id.to_string()));
    Some(out)
}

fn sanitize_layer_tree_objects(
    raw_layers: &[serde_json::Value],
) -> Vec<serde_json::Map<String, serde_json::Value>> {
    let mut out: Vec<serde_json::Map<String, serde_json::Value>> =
        Vec::with_capacity(raw_layers.len().min(MAX_SYNC_LAYERS));
    let mut seen: HashSet<String> = HashSet::new();

    for val in raw_layers.iter().take(MAX_SYNC_LAYERS) {
        let Some(obj) = val.as_object() else {
            continue;
        };
        let Some(clean) = sanitize_layer_object(obj) else {
            continue;
        };
        let id = layer_id_of(&clean).unwrap_or("").to_string();
        if id.is_empty() || !seen.insert(id) {
            continue;
        }
        out.push(clean);
    }

    // Break dangling parentId references and cycles
    let id_to_parent: HashMap<String, Option<String>> = out
        .iter()
        .filter_map(|l| {
            let id = layer_id_of(l)?.to_string();
            let pid = l
                .get("parentId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            Some((id, pid))
        })
        .collect();

    for layer in &mut out {
        let Some(id) = layer_id_of(layer).map(|s| s.to_string()) else {
            continue;
        };
        let Some(mut cur_parent) = layer
            .get("parentId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
        else {
            continue;
        };
        if !id_to_parent.contains_key(&cur_parent) {
            layer.insert("parentId".to_string(), serde_json::Value::Null);
            continue;
        }
        let mut visited: HashSet<String> = HashSet::new();
        visited.insert(id);
        loop {
            if !visited.insert(cur_parent.clone()) {
                layer.insert("parentId".to_string(), serde_json::Value::Null);
                break;
            }
            match id_to_parent.get(&cur_parent).and_then(|p| p.as_ref()) {
                Some(next_parent) => cur_parent = next_parent.clone(),
                None => break,
            }
        }
    }

    out
}

fn next_collab_layer_name(
    username: &str,
    layers: &[serde_json::Map<String, serde_json::Value>],
) -> String {
    let clean = username.trim();
    let base = if clean.is_empty() { "User" } else { clean };
    let base_lower = base.to_lowercase();
    let mut max_num: u32 = 0;

    for l in layers {
        let Some(name) = l.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let lower = name.to_lowercase();
        if let Some(rest) = lower.strip_prefix(&base_lower) {
            let trimmed = rest.trim();
            if trimmed.is_empty() {
                max_num = max_num.max(1);
            } else if trimmed.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(n) = trimmed.parse::<u32>() {
                    max_num = max_num.max(n);
                }
            }
        }
    }

    format!("{} {}", base, max_num.saturating_add(1))
}

#[inline]
fn expected_tile_byte_len(format_code: u8) -> Option<usize> {
    match format_code {
        1 => Some(TILE_BYTES_1BIT),
        2 => Some(TILE_BYTES_8BIT),
        4 => Some(TILE_BYTES_32BIT),
        _ => None,
    }
}

fn parse_tile_key_str(raw: &str) -> Option<TileKey> {
    let mut parts = raw.split(':');
    let layer_id = parts.next()?;
    let tx_str = parts.next()?;
    let ty_str = parts.next()?;
    if parts.next().is_some() || layer_id.is_empty() || layer_id.len() > 256 {
        return None;
    }
    let tile_x = tx_str.parse::<i32>().ok()?;
    let tile_y = ty_str.parse::<i32>().ok()?;
    if !(0..MAX_TILE_COORD).contains(&tile_x) || !(0..MAX_TILE_COORD).contains(&tile_y) {
        return None;
    }
    Some(TileKey {
        layer_id: layer_id.to_string(),
        tile_x,
        tile_y,
    })
}

fn build_empty_tile_tombstone_packet(
    layer_id: &str,
    tile_x: i32,
    tile_y: i32,
    format_code: u8,
    seq: u64,
) -> Vec<u8> {
    let lid = layer_id.as_bytes();
    let payload_len = 2 + lid.len() + TILE_PACKET_HEADER_BYTES;
    let mut pkt = Vec::with_capacity(BINARY_HEADER_BYTES + payload_len);
    pkt.push(BINARY_MAGIC_0);
    pkt.push(BINARY_MAGIC_1);
    pkt.push(CODE_TILE_DELTA);
    pkt.extend_from_slice(&(seq as u32).to_le_bytes());
    pkt.extend_from_slice(&(payload_len as u32).to_le_bytes());
    pkt.extend_from_slice(&(lid.len() as u16).to_le_bytes());
    pkt.extend_from_slice(lid);
    pkt.extend_from_slice(&tile_x.to_le_bytes());
    pkt.extend_from_slice(&tile_y.to_le_bytes());
    pkt.push(format_code);
    pkt.extend_from_slice(&0u32.to_le_bytes());
    pkt.push(TILE_CODEC_EMPTY);
    pkt
}

fn detect_solid_tile_bytes(format_code: u8, pixels: &[u8]) -> Option<Vec<u8>> {
    match format_code {
        1 => {
            if pixels.len() != TILE_BYTES_1BIT {
                return None;
            }
            let first = pixels[0];
            if first != 0x00 && first != 0xff {
                return None;
            }
            if pixels.iter().all(|&b| b == first) {
                Some(vec![first])
            } else {
                None
            }
        }
        2 => {
            if pixels.len() != TILE_BYTES_8BIT {
                return None;
            }
            let first = pixels[0];
            if pixels.iter().all(|&b| b == first) {
                Some(vec![first])
            } else {
                None
            }
        }
        4 => {
            if pixels.len() != TILE_BYTES_32BIT {
                return None;
            }
            let first = &pixels[0..4];
            if pixels.chunks_exact(4).all(|px| px == first) {
                Some(first.to_vec())
            } else {
                None
            }
        }
        _ => None,
    }
}

fn extract_tile_frame_parts(pkt: &[u8]) -> Option<(&str, i32, i32, u8, u32, u8, &[u8])> {
    if pkt.len() < BINARY_HEADER_BYTES + 2 + TILE_PACKET_HEADER_BYTES {
        return None;
    }
    if pkt[0] != BINARY_MAGIC_0 || pkt[1] != BINARY_MAGIC_1 || pkt[2] != CODE_TILE_DELTA {
        return None;
    }
    let payload_len = u32::from_le_bytes([pkt[7], pkt[8], pkt[9], pkt[10]]) as usize;
    if BINARY_HEADER_BYTES.checked_add(payload_len)? != pkt.len() {
        return None;
    }
    let payload = &pkt[BINARY_HEADER_BYTES..];
    let layer_id_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
    if layer_id_len == 0
        || layer_id_len > 256
        || 2 + layer_id_len + TILE_PACKET_HEADER_BYTES > payload.len()
    {
        return None;
    }
    let layer_id = std::str::from_utf8(&payload[2..2 + layer_id_len]).ok()?;
    let hdr = &payload[2 + layer_id_len..];
    let tile_x = i32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
    let tile_y = i32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
    let format_code = hdr[8];
    let version = u32::from_le_bytes([hdr[9], hdr[10], hdr[11], hdr[12]]);
    let codec = hdr[13];
    let body = &hdr[TILE_PACKET_HEADER_BYTES..];
    Some((layer_id, tile_x, tile_y, format_code, version, codec, body))
}

/// Composes a `TILE_CODEC_SUBRECT_LZ4` patch onto an existing self-contained full base tile
/// (`RAW`, `LZ4`, or `SOLID`) and returns a self-contained full `CODE_TILE_DELTA` wire packet
/// (`SOLID`, `LZ4`, or `RAW`). Returns `None` on mismatch, invalid bounds, or corrupt LZ4.
fn compose_subrect_into_base_tile(base_pkt: &[u8], subrect_pkt: &[u8]) -> Option<Vec<u8>> {
    let (b_lid, b_tx, b_ty, b_fmt, _b_ver, b_codec, b_body) = extract_tile_frame_parts(base_pkt)?;
    let (s_lid, s_tx, s_ty, s_fmt, s_ver, s_codec, s_body) = extract_tile_frame_parts(subrect_pkt)?;

    if s_codec != TILE_CODEC_SUBRECT_LZ4
        || b_lid != s_lid
        || b_tx != s_tx
        || b_ty != s_ty
        || b_fmt != s_fmt
    {
        return None;
    }

    let expected_len = expected_tile_byte_len(b_fmt)?;
    let mut pixels: Vec<u8> = match b_codec {
        TILE_CODEC_SOLID => match b_fmt {
            1 => {
                if b_body.len() != 1 || (b_body[0] != 0x00 && b_body[0] != 0xff) {
                    return None;
                }
                vec![b_body[0]; TILE_BYTES_1BIT]
            }
            2 => {
                if b_body.len() != 1 {
                    return None;
                }
                vec![b_body[0]; TILE_BYTES_8BIT]
            }
            4 => {
                if b_body.len() != 4 {
                    return None;
                }
                let mut out = Vec::with_capacity(TILE_BYTES_32BIT);
                for _ in 0..65536 {
                    out.extend_from_slice(b_body);
                }
                out
            }
            _ => return None,
        },
        TILE_CODEC_RAW => {
            if b_body.len() != expected_len {
                return None;
            }
            b_body.to_vec()
        }
        TILE_CODEC_LZ4 => lz4_flex::block::decompress(b_body, expected_len).ok()?,
        _ => return None,
    };

    if s_body.len() < TILE_SUBRECT_HEADER_BYTES + 1 {
        return None;
    }
    let rx = s_body[0] as usize;
    let ry = s_body[1] as usize;
    let rw = u16::from_le_bytes([s_body[2], s_body[3]]) as usize;
    let rh = u16::from_le_bytes([s_body[4], s_body[5]]) as usize;
    if rw == 0 || rh == 0 || rx.checked_add(rw)? > 256 || ry.checked_add(rh)? > 256 {
        return None;
    }

    let (row_bytes, tile_row_stride, col_off) = match s_fmt {
        1 => {
            if (rx & 7) != 0 || (rw & 7) != 0 {
                return None;
            }
            (rw >> 3, 32usize, rx >> 3)
        }
        2 => (rw, 256usize, rx),
        4 => (rw.checked_mul(4)?, 1024usize, rx.checked_mul(4)?),
        _ => return None,
    };
    let expected_sub_len = row_bytes.checked_mul(rh)?;
    let sub_pixels =
        lz4_flex::block::decompress(&s_body[TILE_SUBRECT_HEADER_BYTES..], expected_sub_len).ok()?;
    if sub_pixels.len() != expected_sub_len {
        return None;
    }

    for row in 0..rh {
        let src_start = row * row_bytes;
        let dst_start = (ry + row) * tile_row_stride + col_off;
        pixels[dst_start..dst_start + row_bytes]
            .copy_from_slice(&sub_pixels[src_start..src_start + row_bytes]);
    }

    let (out_codec, out_body): (u8, Vec<u8>) =
        if let Some(solid) = detect_solid_tile_bytes(s_fmt, &pixels) {
            (TILE_CODEC_SOLID, solid)
        } else {
            let comp = lz4_flex::block::compress(&pixels);
            if comp.len() <= pixels.len() {
                (TILE_CODEC_LZ4, comp)
            } else {
                (TILE_CODEC_RAW, pixels)
            }
        };

    let lid_bytes = s_lid.as_bytes();
    let payload_len = 2 + lid_bytes.len() + TILE_PACKET_HEADER_BYTES + out_body.len();
    let mut out = Vec::with_capacity(BINARY_HEADER_BYTES + payload_len);
    out.push(BINARY_MAGIC_0);
    out.push(BINARY_MAGIC_1);
    out.push(CODE_TILE_DELTA);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&(payload_len as u32).to_le_bytes());
    out.extend_from_slice(&(lid_bytes.len() as u16).to_le_bytes());
    out.extend_from_slice(lid_bytes);
    out.extend_from_slice(&s_tx.to_le_bytes());
    out.extend_from_slice(&s_ty.to_le_bytes());
    out.push(s_fmt);
    out.extend_from_slice(&s_ver.to_le_bytes());
    out.push(out_codec);
    out.extend_from_slice(&out_body);
    Some(out)
}

fn parse_tile_delta_header(payload: &[u8]) -> Option<(TileKey, u32, u8)> {
    if payload.len() < 2 {
        return None;
    }
    let layer_id_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
    if layer_id_len == 0
        || layer_id_len > 256
        || 2 + layer_id_len + TILE_PACKET_HEADER_BYTES > payload.len()
    {
        return None;
    }
    let layer_id = std::str::from_utf8(&payload[2..2 + layer_id_len]).ok()?;
    let hdr = &payload[2 + layer_id_len..];
    let tile_x = i32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
    let tile_y = i32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
    let format_code = hdr[8];
    let version = u32::from_le_bytes([hdr[9], hdr[10], hdr[11], hdr[12]]);
    let codec = hdr[13];

    if !(0..MAX_TILE_COORD).contains(&tile_x) || !(0..MAX_TILE_COORD).contains(&tile_y) {
        return None;
    }
    if !matches!(format_code, 1 | 2 | 4) {
        return None;
    }
    if !matches!(
        codec,
        TILE_CODEC_EMPTY
            | TILE_CODEC_RAW
            | TILE_CODEC_LZ4
            | TILE_CODEC_SOLID
            | TILE_CODEC_SUBRECT_LZ4
    ) {
        return None;
    }

    let body = &hdr[TILE_PACKET_HEADER_BYTES..];
    match codec {
        TILE_CODEC_EMPTY => {
            if !body.is_empty() {
                return None;
            }
        }
        TILE_CODEC_SOLID => match format_code {
            1 => {
                if body.len() != 1 || (body[0] != 0x00 && body[0] != 0xff) {
                    return None;
                }
            }
            2 => {
                if body.len() != 1 {
                    return None;
                }
            }
            4 => {
                if body.len() != 4 {
                    return None;
                }
            }
            _ => return None,
        },
        TILE_CODEC_SUBRECT_LZ4 => {
            if body.len() < TILE_SUBRECT_HEADER_BYTES + 1 {
                return None;
            }
            let rx = body[0] as u32;
            let ry = body[1] as u32;
            let rw = u16::from_le_bytes([body[2], body[3]]) as u32;
            let rh = u16::from_le_bytes([body[4], body[5]]) as u32;
            if rw == 0
                || rh == 0
                || rx.saturating_add(rw) > 256
                || ry.saturating_add(rh) > 256
            {
                return None;
            }
            if format_code == 1 && ((rx & 7) != 0 || (rw & 7) != 0) {
                return None;
            }
        }
        _ => {}
    }

    Some((
        TileKey {
            layer_id: layer_id.to_string(),
            tile_x,
            tile_y,
        },
        version,
        codec,
    ))
}

fn parse_mask_data_header(payload: &[u8]) -> Option<(String, bool)> {
    if payload.len() < 19 {
        return None;
    }
    let layer_id_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
    if layer_id_len == 0 || layer_id_len > 256 || 2 + layer_id_len + 17 > payload.len() {
        return None;
    }
    let layer_id = std::str::from_utf8(&payload[2..2 + layer_id_len]).ok()?;
    let hdr = &payload[2 + layer_id_len..];
    let flags = hdr[0];
    let x = u32::from_le_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]);
    let y = u32::from_le_bytes([hdr[5], hdr[6], hdr[7], hdr[8]]);
    let width = u32::from_le_bytes([hdr[9], hdr[10], hdr[11], hdr[12]]);
    let height = u32::from_le_bytes([hdr[13], hdr[14], hdr[15], hdr[16]]);

    if x > MAX_SYNC_CANVAS_DIM
        || y > MAX_SYNC_CANVAS_DIM
        || width == 0
        || height == 0
        || width > MAX_SYNC_CANVAS_DIM
        || height > MAX_SYNC_CANVAS_DIM
    {
        return None;
    }

    Some((layer_id.to_string(), (flags & MASK_FLAG_FULL_REPLACE) != 0))
}

#[inline]
fn is_valid_brush_asset_hash(hash: &str) -> bool {
    hash.len() == 32 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[inline]
fn is_allowed_brush_asset_mime(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/webp" | "image/jpeg")
}

fn parse_brush_asset_data_header(payload: &[u8]) -> Option<String> {
    // Wire format: [hashLen: u8, hashUtf8, mimeLen: u8, mimeUtf8, rawBytes...]
    if payload.len() < 4 {
        return None;
    }
    let mut offset = 0usize;
    let hash_len = payload[offset] as usize;
    offset += 1;
    if hash_len != 32 || offset.saturating_add(hash_len).saturating_add(1) > payload.len() {
        return None;
    }
    let hash = std::str::from_utf8(&payload[offset..offset + hash_len]).ok()?;
    if !is_valid_brush_asset_hash(hash) {
        return None;
    }
    offset += hash_len;

    let mime_len = payload[offset] as usize;
    offset += 1;
    if mime_len == 0 || mime_len > 64 || offset.saturating_add(mime_len) > payload.len() {
        return None;
    }
    let mime = std::str::from_utf8(&payload[offset..offset + mime_len]).ok()?;
    if !is_allowed_brush_asset_mime(mime) {
        return None;
    }
    offset += mime_len;

    let raw_len = payload.len().saturating_sub(offset);
    if raw_len == 0 || raw_len > MAX_BRUSH_ASSET_BYTES {
        return None;
    }
    Some(hash.to_string())
}

fn parse_brush_asset_request_hash(payload: &[u8]) -> Option<String> {
    let val: serde_json::Value = serde_json::from_slice(payload).ok()?;
    let hash = val.get("hash")?.as_str()?;
    if is_valid_brush_asset_hash(hash) {
        Some(hash.to_string())
    } else {
        None
    }
}

fn parse_brush_profile_data_header(payload: &[u8]) -> Option<String> {
    // Wire format: [hashLen: u8 (32), hashUtf8 (32B), flags: u8, (if LZ4: rawLen: u32 LE), body...]
    if payload.len() < 35 {
        return None;
    }
    let hash_len = payload[0] as usize;
    if hash_len != 32 || 1 + hash_len + 1 >= payload.len() {
        return None;
    }
    let hash = std::str::from_utf8(&payload[1..33]).ok()?;
    if !is_valid_brush_asset_hash(hash) {
        return None;
    }
    let flags = payload[33];
    if (flags & 0x01) != 0 {
        if payload.len() < 39 {
            return None;
        }
        let raw_len = u32::from_le_bytes([payload[34], payload[35], payload[36], payload[37]]) as usize;
        if raw_len == 0 || raw_len > MAX_BRUSH_PROFILE_BYTES {
            return None;
        }
        if payload.len().saturating_sub(38) == 0 || payload.len().saturating_sub(38) > MAX_BRUSH_PROFILE_BYTES {
            return None;
        }
    } else {
        let raw_len = payload.len().saturating_sub(34);
        if raw_len == 0 || raw_len > MAX_BRUSH_PROFILE_BYTES {
            return None;
        }
    }
    Some(hash.to_string())
}

fn build_brush_profile_data_packet(
    hash: &str,
    settings: &serde_json::Value,
    asset_refs: Option<&serde_json::Value>,
) -> Option<Vec<u8>> {
    if !is_valid_brush_asset_hash(hash) || !settings.is_object() {
        return None;
    }
    let mut profile_obj = serde_json::Map::new();
    profile_obj.insert("settings".to_string(), settings.clone());
    if let Some(refs) = asset_refs {
        if refs.is_object() {
            profile_obj.insert("assetRefs".to_string(), refs.clone());
        }
    }
    let json_bytes = serde_json::to_vec(&serde_json::Value::Object(profile_obj)).ok()?;
    if json_bytes.is_empty() || json_bytes.len() > MAX_BRUSH_PROFILE_BYTES {
        return None;
    }
    let hash_bytes = hash.as_bytes();
    let payload_len = 1 + hash_bytes.len() + 1 + json_bytes.len();
    let mut pkt = Vec::with_capacity(BINARY_HEADER_BYTES + payload_len);
    pkt.push(BINARY_MAGIC_0);
    pkt.push(BINARY_MAGIC_1);
    pkt.push(CODE_BRUSH_PROFILE_DATA);
    pkt.extend_from_slice(&0u32.to_le_bytes());
    pkt.extend_from_slice(&(payload_len as u32).to_le_bytes());
    pkt.push(hash_bytes.len() as u8);
    pkt.extend_from_slice(hash_bytes);
    pkt.push(0u8); // flags = uncompressed JSON
    pkt.extend_from_slice(&json_bytes);
    Some(pkt)
}

fn parse_stroke_start_payload(payload: &[u8]) -> Option<(Option<String>, Option<(String, Vec<u8>)>)> {
    if payload.first() == Some(&STROKE_START_BINARY_VERSION) {
        // Slim binary STROKE_START v2:
        // [version: u8 = 0x02][flags: u8][profileHash16: 16B][toolCode: u8][layerIdLen: u8][layerId...]...
        if payload.len() < 22 {
            return None;
        }
        let layer_id_len = payload[19] as usize;
        if layer_id_len == 0 || 20usize.checked_add(layer_id_len)? > payload.len() {
            return None;
        }
        let layer_id = std::str::from_utf8(&payload[20..20 + layer_id_len])
            .ok()?
            .to_string();
        return Some((Some(layer_id), None));
    }

    // Legacy & full-profile JSON STROKE_START
    let (layer_id, profile) = match serde_json::from_slice::<serde_json::Value>(payload) {
        Ok(val) => {
            let lid = val
                .get("layerId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let prof = val
                .get("brushProfileHash")
                .and_then(|v| v.as_str())
                .filter(|h| is_valid_brush_asset_hash(h))
                .and_then(|hash| {
                    let settings = val.get("brushSettings")?;
                    let refs = val.get("brushAssetRefs");
                    let pkt = build_brush_profile_data_packet(hash, settings, refs)?;
                    Some((hash.to_string(), pkt))
                });
            (lid, prof)
        }
        Err(_) => (None, None),
    };
    Some((layer_id, profile))
}

enum ParsedBinaryKind {
    Tile {
        key: TileKey,
        codec: u8,
    },
    Mask {
        layer_id: String,
        is_full_replace: bool,
    },
    StrokeStart {
        layer_id: Option<String>,
        profile: Option<(String, Vec<u8>)>,
    },
    StrokeChunk,
    StrokeFinish {
        layer_id: Option<String>,
        vector_stroke: Option<serde_json::Value>,
    },
    SelectiveUndo {
        stroke_id: Option<String>,
    },
    BrushAssetData {
        hash: Option<String>,
    },
    BrushAssetRequest {
        hash: Option<String>,
    },
    BrushProfileData {
        hash: Option<String>,
    },
    BrushProfileRequest {
        hash: Option<String>,
    },
    CursorMove,
    CameraSync,
    Ping {
        payload: [u8; PING_PAYLOAD_BYTES],
    },
    Pong,
}

struct ValidatedBinaryFrame {
    bin: Vec<u8>,
    kind: ParsedBinaryKind,
}

/// Performs all stateless binary header validation and JSON/header payload parsing
/// outside `Mutex<RoomState>` to minimize lock contention.
fn parse_incoming_binary_frame(bin: Vec<u8>) -> Option<ValidatedBinaryFrame> {
    if bin.len() < BINARY_HEADER_BYTES || bin.len() > MAX_WS_MESSAGE_BYTES {
        return None;
    }
    if bin[0] != BINARY_MAGIC_0 || bin[1] != BINARY_MAGIC_1 {
        return None;
    }
    let code = bin[2];
    if !(CODE_STROKE_START..=CODE_PONG).contains(&code) {
        return None;
    }
    let payload_len = u32::from_le_bytes([bin[7], bin[8], bin[9], bin[10]]) as usize;
    if BINARY_HEADER_BYTES.saturating_add(payload_len) != bin.len() {
        return None;
    }

    let payload = &bin[BINARY_HEADER_BYTES..];
    let kind = match code {
        CODE_TILE_DELTA => {
            let (key, _version, codec) = parse_tile_delta_header(payload)?;
            ParsedBinaryKind::Tile { key, codec }
        }
        CODE_LAYER_MASK_DATA => {
            let (layer_id, is_full_replace) = parse_mask_data_header(payload)?;
            ParsedBinaryKind::Mask {
                layer_id,
                is_full_replace,
            }
        }
        CODE_STROKE_START => {
            let (layer_id, profile) = parse_stroke_start_payload(payload)?;
            ParsedBinaryKind::StrokeStart { layer_id, profile }
        }
        CODE_STROKE_CHUNK | CODE_STROKE_CHUNK_V2 => ParsedBinaryKind::StrokeChunk,
        CODE_STROKE_FINISH => {
            let (layer_id, vector_stroke) =
                match serde_json::from_slice::<serde_json::Value>(payload) {
                    Ok(mut val) => {
                        let lid = val
                            .get("layerId")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        // A cancelled stroke (`cancelled: true`, `expectedTileCount: 0`) left
                        // no committed result on its author: never store its vector stroke.
                        let cancelled = val.get("cancelled").and_then(|v| v.as_bool()) == Some(true);
                        let vs = if cancelled {
                            None
                        } else {
                            val.get_mut("vectorStroke")
                                .filter(|v| v.is_object())
                                .map(serde_json::Value::take)
                        };
                        (lid, vs)
                    }
                    Err(_) => (None, None),
                };
            ParsedBinaryKind::StrokeFinish {
                layer_id,
                vector_stroke,
            }
        }
        CODE_SELECTIVE_UNDO => {
            let stroke_id = serde_json::from_slice::<serde_json::Value>(payload)
                .ok()
                .and_then(|val| val.get("strokeId").and_then(|v| v.as_str()).map(|s| s.to_string()));
            ParsedBinaryKind::SelectiveUndo { stroke_id }
        }
        CODE_BRUSH_ASSET_DATA => {
            let hash = parse_brush_asset_data_header(payload);
            ParsedBinaryKind::BrushAssetData { hash }
        }
        CODE_BRUSH_ASSET_REQUEST => {
            let hash = parse_brush_asset_request_hash(payload);
            ParsedBinaryKind::BrushAssetRequest { hash }
        }
        CODE_BRUSH_PROFILE_DATA => {
            let hash = parse_brush_profile_data_header(payload)?;
            ParsedBinaryKind::BrushProfileData { hash: Some(hash) }
        }
        CODE_BRUSH_PROFILE_REQUEST => {
            let hash = parse_brush_asset_request_hash(payload);
            ParsedBinaryKind::BrushProfileRequest { hash }
        }
        CODE_CURSOR_MOVE => ParsedBinaryKind::CursorMove,
        CODE_CAMERA_SYNC => ParsedBinaryKind::CameraSync,
        CODE_PING => {
            if payload.len() != PING_PAYLOAD_BYTES {
                return None;
            }
            let mut arr = [0u8; PING_PAYLOAD_BYTES];
            arr.copy_from_slice(payload);
            ParsedBinaryKind::Ping { payload: arr }
        }
        CODE_PONG => {
            if payload.len() != PING_PAYLOAD_BYTES {
                return None;
            }
            ParsedBinaryKind::Pong
        }
        _ => return None,
    };

    Some(ValidatedBinaryFrame { bin, kind })
}

#[cfg(test)]
fn extract_peer_id_from_join(text: &str) -> Option<String> {
    if !text.contains("JOIN_REQUEST") {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(text).ok()?;
    let obj = val.as_object()?;
    if obj.get("type")?.as_str()? != "JOIN_REQUEST" {
        return None;
    }
    value_to_peer_id(obj.get("peer")?.get("id")?)
}

async fn run_client_sync_task(
    state: AppState,
    client_id: usize,
    tx: mpsc::Sender<OutboundFrame>,
    plan: SyncPlan,
) {
    let (mut cursor_seq, target_peer_id) = match plan {
        SyncPlan::Full(snap) => {
            if let Some(join_acc) = snap.join_accepted {
                if tx.send(OutboundFrame::Text(join_acc)).await.is_err() {
                    return;
                }
            }
            if tx
                .send(OutboundFrame::Text(snap.doc_sync_response))
                .await
                .is_err()
            {
                return;
            }
            for tile_pkt in snap.tiles {
                if tx.send(OutboundFrame::Binary(tile_pkt)).await.is_err() {
                    return;
                }
            }
            for mask_pkt in snap.masks {
                if tx.send(OutboundFrame::Binary(mask_pkt)).await.is_err() {
                    return;
                }
            }
            (snap.snapshot_seq, snap.target_peer_id)
        }
        SyncPlan::Incremental {
            target_peer_id,
            join_accepted,
            since_seq,
        } => {
            if let Some(join_acc) = join_accepted {
                if tx.send(OutboundFrame::Text(join_acc)).await.is_err() {
                    return;
                }
            }
            (since_seq, target_peer_id)
        }
    };

    let mut resync_retries: usize = 0;

    // Tail catch-up loop: drain op_log entries > cursor_seq until caught up, then flip to live atomically.
    // If cursor_seq falls behind op_log_floor on an active canvas, perform up to MAX_SYNC_RESYNC_RETRIES
    // delta resync passes before evicting.
    loop {
        enum CatchUpStep {
            Done,
            Evicted,
            SendBatch(Vec<OutboundFrame>),
            Resync(DeltaResyncSnapshot),
        }

        let step = {
            let mut room = state.room.lock().unwrap_or_else(|e| e.into_inner());
            if !room.clients.contains_key(&client_id) {
                return;
            }
            if cursor_seq < room.op_log_floor {
                if resync_retries < MAX_SYNC_RESYNC_RETRIES {
                    resync_retries += 1;
                    let effective_peer_id = room
                        .peers
                        .get(&client_id)
                        .map(|p| p.id.clone())
                        .unwrap_or_else(|| target_peer_id.clone());
                    let delta = room.build_delta_resync_snapshot(&effective_peer_id, cursor_seq);
                    CatchUpStep::Resync(delta)
                } else {
                    if let Some(removed) = room.clients.remove(&client_id) {
                        removed.kick.notify_one();
                    }
                    CatchUpStep::Evicted
                }
            } else {
                let batch_end_seq = room.seq;
                let pending: Vec<(u64, OutboundFrame)> = room
                    .op_log
                    .iter()
                    .filter(|e| {
                        e.seq > cursor_seq
                            && e.sender_client_id != Some(client_id)
                            && !room.is_op_entry_stale(e)
                    })
                    .map(|e| (e.seq, e.payload.to_outbound_frame()))
                    .collect();

                if pending.is_empty() {
                    if let Some(c) = room.clients.get_mut(&client_id) {
                        c.live = true;
                        c.sync_in_progress = false;
                    }
                    CatchUpStep::Done
                } else if pending.len() <= 64 {
                    let mut remaining: Vec<OutboundFrame> = Vec::new();
                    let mut closed = false;
                    if let Some(c) = room.clients.get_mut(&client_id) {
                        let mut iter = pending.into_iter();
                        while let Some((s, frame)) = iter.next() {
                            match c.tx.try_send(frame) {
                                Ok(()) => {
                                    cursor_seq = s;
                                }
                                Err(mpsc::error::TrySendError::Full(unsent)) => {
                                    remaining.push(unsent);
                                    for (_, rem_frame) in iter {
                                        remaining.push(rem_frame);
                                    }
                                    cursor_seq = batch_end_seq;
                                    break;
                                }
                                Err(mpsc::error::TrySendError::Closed(_)) => {
                                    closed = true;
                                    break;
                                }
                            }
                        }
                        if !closed && remaining.is_empty() {
                            c.live = true;
                            c.sync_in_progress = false;
                        }
                    }
                    if closed {
                        CatchUpStep::Evicted
                    } else if remaining.is_empty() {
                        CatchUpStep::Done
                    } else {
                        CatchUpStep::SendBatch(remaining)
                    }
                } else {
                    cursor_seq = batch_end_seq;
                    let batch: Vec<OutboundFrame> = pending.into_iter().map(|(_, f)| f).collect();
                    CatchUpStep::SendBatch(batch)
                }
            }
        };

        match step {
            CatchUpStep::Done | CatchUpStep::Evicted => break,
            CatchUpStep::SendBatch(batch) => {
                for frame in batch {
                    if tx.send(frame).await.is_err() {
                        return;
                    }
                }
            }
            CatchUpStep::Resync(delta) => {
                if tx
                    .send(OutboundFrame::Text(delta.doc_sync_response))
                    .await
                    .is_err()
                {
                    return;
                }
                for tile_pkt in delta.tiles {
                    if tx.send(OutboundFrame::Binary(tile_pkt)).await.is_err() {
                        return;
                    }
                }
                for mask_pkt in delta.masks {
                    if tx.send(OutboundFrame::Binary(mask_pkt)).await.is_err() {
                        return;
                    }
                }
                cursor_seq = delta.snapshot_seq;
            }
        }
    }
}

async fn handle_socket(socket: WebSocket, state: AppState, _permit: OwnedSemaphorePermit) {
    let client_id = NEXT_CLIENT_ID.fetch_add(1, Ordering::Relaxed);
    let (mut sender, mut receiver) = socket.split();

    let (tx, mut rx) = mpsc::channel::<OutboundFrame>(CLIENT_CHANNEL_CAPACITY);
    let kick = Arc::new(Notify::new());

    // Register client and read current server sequence atomically
    let current_seq = {
        let mut room = state.room.lock().unwrap_or_else(|e| e.into_inner());
        room.clients.insert(
            client_id,
            ClientHandle {
                tx: tx.clone(),
                kick: Arc::clone(&kick),
                live: true,
                sync_in_progress: false,
            },
        );
        room.seq
    };

    // Spawn task to forward internal bounded channel frames to WebSocket sender
    // Conversion from shared Arc<String>/Arc<Vec<u8>> to axum Message happens here, outside RoomState lock
    let forward_task = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if sender.send(frame.into_ws_message()).await.is_err() {
                break;
            }
        }
    });

    // Notify client of room assignment and current authoritative sequence
    let welcome_msg = serde_json::json!({
        "type": "ROOM_INFO",
        "clientId": client_id,
        "roomName": state.room_name,
        "serverSeq": current_seq,
    });
    if tx
        .try_send(OutboundFrame::Text(Arc::new(welcome_msg.to_string())))
        .is_err()
    {
        let mut room = state.room.lock().unwrap_or_else(|e| e.into_inner());
        room.clients.remove(&client_id);
        forward_task.abort();
        return;
    }

    let mut msg_limiter = TokenBucket::new(CLIENT_MSG_BURST, CLIENT_MSG_REFILL_PER_SEC);
    let mut byte_limiter = TokenBucket::new(CLIENT_BYTES_BURST, CLIENT_BYTES_REFILL_PER_SEC);
    let mut known_peer_id: Option<String> = None;

    // Periodic WebSocket Ping keeps Cloudflare Quick Tunnels alive past the 100s idle cutoff
    let mut ping_interval =
        tokio::time::interval(tokio::time::Duration::from_secs(WS_PING_INTERVAL_SECS));
    ping_interval.tick().await;

    loop {
        tokio::select! {
            _ = kick.notified() => break,
            _ = ping_interval.tick() => {
                if tx.try_send(OutboundFrame::Ping).is_err() {
                    break;
                }
            }
            item = receiver.next() => {
                let Some(Ok(msg)) = item else {
                    break;
                };

                match msg {
                    Message::Text(text) => {
                        let len = text.len();
                        if len > MAX_WS_MESSAGE_BYTES
                            || !msg_limiter.try_consume(1.0)
                            || !byte_limiter.try_consume(len as f64)
                        {
                            break;
                        }
                        // Parse outside the room lock to minimize contention
                        let Ok(serde_json::Value::Object(obj)) = serde_json::from_str(&text) else {
                            continue;
                        };
                        let outcome = {
                            let mut room = state.room.lock().unwrap_or_else(|e| e.into_inner());
                            room.handle_text_object(client_id, obj)
                        };
                        match outcome {
                            HandleTextOutcome::None => {}
                            HandleTextOutcome::PeerRegistered(pid) => {
                                if known_peer_id.is_none() {
                                    known_peer_id = Some(pid);
                                }
                            }
                            HandleTextOutcome::StartSync { peer_id, plan } => {
                                if known_peer_id.is_none() {
                                    if let Some(pid) = peer_id {
                                        known_peer_id = Some(pid);
                                    }
                                }
                                let sync_state = state.clone();
                                let sync_tx = tx.clone();
                                tokio::spawn(async move {
                                    run_client_sync_task(sync_state, client_id, sync_tx, plan).await;
                                });
                            }
                        }
                    }
                    Message::Binary(bin) => {
                        let len = bin.len();
                        if len > MAX_WS_MESSAGE_BYTES
                            || !msg_limiter.try_consume(1.0)
                            || !byte_limiter.try_consume(len as f64)
                        {
                            break;
                        }
                        // Stateless binary validation & JSON extraction outside RoomState lock
                        let Some(parsed) = parse_incoming_binary_frame(bin) else {
                            continue;
                        };
                        // Perform CPU-heavy LZ4 decompression + sub-rect blending + recompression
                        // off the RoomState mutex AND off Tokio async worker threads!
                        let (parsed, precomposed) = match &parsed.kind {
                            ParsedBinaryKind::Tile { key, codec }
                                if *codec == TILE_CODEC_SUBRECT_LZ4 =>
                            {
                                let base_opt = {
                                    let room =
                                        state.room.lock().unwrap_or_else(|e| e.into_inner());
                                    if room.can_modify_layer(client_id, &key.layer_id).is_ok() {
                                        room.tiles.get(key).cloned()
                                    } else {
                                        None
                                    }
                                };
                                if let Some(base_pkt) = base_opt {
                                    let composed = tokio::task::spawn_blocking(move || {
                                        let full =
                                            compose_subrect_into_base_tile(&base_pkt, &parsed.bin);
                                        (parsed, base_pkt, full)
                                    })
                                    .await;
                                    match composed {
                                        Ok((p, base_pkt, Some(full_bin))) => {
                                            (p, Some((base_pkt, full_bin)))
                                        }
                                        _ => continue,
                                    }
                                } else {
                                    // Let `apply_binary_frame_with_precomposed` handle denial/missing base.
                                    (parsed, None)
                                }
                            }
                            _ => (parsed, None),
                        };
                        let mut room = state.room.lock().unwrap_or_else(|e| e.into_inner());
                        room.apply_binary_frame_with_precomposed(client_id, parsed, precomposed);
                    }
                    Message::Ping(payload) => {
                        let _ = tx.try_send(OutboundFrame::Pong(payload));
                    }
                    Message::Pong(_) => {}
                    Message::Close(_) => break,
                }
            }
        }
    }

    // Client disconnected or evicted: remove from room, emit sequenced PEER_DISCONNECTED
    forward_task.abort();
    {
        let mut room = state.room.lock().unwrap_or_else(|e| e.into_inner());
        room.disconnect_client(client_id, known_peer_id);
    }
}

fn urlencoding_encode(s: &str) -> String {
    let mut encoded = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' || b == b'~' {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{:02X}", b));
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn test_room_token_generation() {
        let t1 = generate_room_token().expect("token1");
        let t2 = generate_room_token().expect("token2");
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert_ne!(t1, t2);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn test_constant_time_eq() {
        assert!(constant_time_eq(b"secret-token", b"secret-token"));
        assert!(!constant_time_eq(b"secret-token", b"secret-tokeN"));
        assert!(!constant_time_eq(b"short", b"longer"));
    }

    #[test]
    fn test_origin_allowlist() {
        let tunnel = Some("https://calm-brush.trycloudflare.com");
        assert!(is_allowed_origin("tauri://localhost", "192.168.1.5", 30303, tunnel, None));
        assert!(is_allowed_origin("http://tauri.localhost", "192.168.1.5", 30303, tunnel, None));
        assert!(is_allowed_origin("https://tauri.localhost", "192.168.1.5", 30303, tunnel, None));
        assert!(is_allowed_origin("http://localhost:1420", "192.168.1.5", 30303, tunnel, None));
        assert!(is_allowed_origin("http://localhost", "192.168.1.5", 30303, tunnel, None));
        assert!(is_allowed_origin("http://127.0.0.1:30303", "192.168.1.5", 30303, tunnel, None));
        assert!(is_allowed_origin("http://192.168.1.5:30303", "192.168.1.5", 30303, tunnel, None));
        assert!(is_allowed_origin("https://calm-brush.trycloudflare.com", "192.168.1.5", 30303, tunnel, None));
        // Same-origin Host match (e.g. Tailscale / secondary LAN NIC)
        assert!(is_allowed_origin(
            "http://100.64.0.9:30303",
            "192.168.1.5",
            30303,
            tunnel,
            Some("100.64.0.9:30303")
        ));

        // Disallowed origins
        assert!(!is_allowed_origin("https://evil.com", "192.168.1.5", 30303, tunnel, Some("192.168.1.5:30303")));
        assert!(!is_allowed_origin("http://localhost.evil.com", "192.168.1.5", 30303, tunnel, None));
        assert!(!is_allowed_origin("http://localhost:1420/path", "192.168.1.5", 30303, tunnel, None));
        assert!(!is_allowed_origin("http://192.168.1.5:9999", "192.168.1.5", 30303, tunnel, Some("192.168.1.5:30303")));
        assert!(!is_allowed_origin("https://other.trycloudflare.com", "192.168.1.5", 30303, tunnel, Some("calm-brush.trycloudflare.com")));
        assert!(!is_allowed_origin("null", "192.168.1.5", 30303, tunnel, None));
    }

    #[test]
    fn test_extract_peer_id_from_join() {
        let msg = r##"{"type":"JOIN_REQUEST","peer":{"id":"peer-123-abc","name":"Alex","color":"#fff"}}"##;
        assert_eq!(extract_peer_id_from_join(msg), Some("peer-123-abc".to_string()));
        assert_eq!(extract_peer_id_from_join(r#"{"type":"CURSOR_MOVE","peerId":"x"}"#), None);
        assert_eq!(extract_peer_id_from_join("not json"), None);
    }

    #[test]
    fn test_sha256_verification() {
        let digest = verify_sha256_bytes(
            b"abc",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        );
        assert!(digest.is_ok());

        let bad = verify_sha256_bytes(
            b"abc",
            "0000000000000000000000000000000000000000000000000000000000000000",
        );
        assert!(bad.is_err());
    }

    #[test]
    fn test_token_bucket_rate_limit() {
        let mut bucket = TokenBucket::new(2.0, 0.0);
        assert!(bucket.try_consume(1.0));
        assert!(bucket.try_consume(1.0));
        assert!(!bucket.try_consume(1.0));
    }

    #[tokio::test]
    async fn test_ws_rejects_missing_or_invalid_token_with_401() {
        let state = AppState {
            app_handle: None,
            room_name: "Test".to_string(),
            room_token: Arc::new("expected_secret_token".to_string()),
            local_ip: "127.0.0.1".to_string(),
            port: 0,
            tunnel_origin: Arc::new(std::sync::RwLock::new(None)),
            room: Arc::new(std::sync::Mutex::new(RoomState::new("Test".to_string()))),
            client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
            connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
                CONNECT_BURST,
                CONNECT_REFILL_PER_SEC,
            ))),
        };
        let router = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        // Request without token -> 401
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET /ws HTTP/1.1\r\nHost: {}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            addr
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = vec![0u8; 256];
        let n = stream.read(&mut resp).await.unwrap();
        let resp_str = String::from_utf8_lossy(&resp[..n]);
        assert!(
            resp_str.starts_with("HTTP/1.1 401"),
            "expected 401, got: {}",
            resp_str
        );

        // Request with wrong token -> 401
        let mut stream2 = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req2 = format!(
            "GET /ws?token=wrong HTTP/1.1\r\nHost: {}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            addr
        );
        stream2.write_all(req2.as_bytes()).await.unwrap();
        let n2 = stream2.read(&mut resp).await.unwrap();
        let resp_str2 = String::from_utf8_lossy(&resp[..n2]);
        assert!(
            resp_str2.starts_with("HTTP/1.1 401"),
            "expected 401, got: {}",
            resp_str2
        );

        // Request with valid token -> 101 Switching Protocols
        let mut stream3 = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req3 = format!(
            "GET /ws?token=expected_secret_token HTTP/1.1\r\nHost: {}\r\nOrigin: http://localhost:1420\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            addr
        );
        stream3.write_all(req3.as_bytes()).await.unwrap();
        let n3 = stream3.read(&mut resp).await.unwrap();
        let resp_str3 = String::from_utf8_lossy(&resp[..n3]);
        assert!(
            resp_str3.starts_with("HTTP/1.1 101"),
            "expected 101, got: {}",
            resp_str3
        );

        // Request with disallowed Origin -> 403
        let mut stream4 = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req4 = format!(
            "GET /ws?token=expected_secret_token HTTP/1.1\r\nHost: {}\r\nOrigin: https://evil.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            addr
        );
        stream4.write_all(req4.as_bytes()).await.unwrap();
        let n4 = stream4.read(&mut resp).await.unwrap();
        let resp_str4 = String::from_utf8_lossy(&resp[..n4]);
        assert!(
            resp_str4.starts_with("HTTP/1.1 403"),
            "expected 403, got: {}",
            resp_str4
        );

        server_task.abort();
    }

    fn make_tile_packet(
        layer_id: &str,
        tile_x: i32,
        tile_y: i32,
        version: u32,
        codec: u8,
        tile_body: &[u8],
    ) -> Vec<u8> {
        let lid = layer_id.as_bytes();
        let payload_len = 2 + lid.len() + TILE_PACKET_HEADER_BYTES + tile_body.len();
        let mut pkt = Vec::with_capacity(BINARY_HEADER_BYTES + payload_len);
        pkt.push(BINARY_MAGIC_0);
        pkt.push(BINARY_MAGIC_1);
        pkt.push(CODE_TILE_DELTA);
        pkt.extend_from_slice(&999u32.to_le_bytes()); // spoofed client lamport/seq
        pkt.extend_from_slice(&(payload_len as u32).to_le_bytes());
        pkt.extend_from_slice(&(lid.len() as u16).to_le_bytes());
        pkt.extend_from_slice(lid);
        pkt.extend_from_slice(&tile_x.to_le_bytes());
        pkt.extend_from_slice(&tile_y.to_le_bytes());
        pkt.push(4); // color-32bit
        pkt.extend_from_slice(&version.to_le_bytes());
        pkt.push(codec);
        pkt.extend_from_slice(tile_body);
        pkt
    }

    fn make_mask_packet(layer_id: &str, flags: u8, w: u32, h: u32, body: &[u8]) -> Vec<u8> {
        let lid = layer_id.as_bytes();
        let payload_len = 2 + lid.len() + 17 + body.len();
        let mut pkt = Vec::with_capacity(BINARY_HEADER_BYTES + payload_len);
        pkt.push(BINARY_MAGIC_0);
        pkt.push(BINARY_MAGIC_1);
        pkt.push(CODE_LAYER_MASK_DATA);
        pkt.extend_from_slice(&1u32.to_le_bytes());
        pkt.extend_from_slice(&(payload_len as u32).to_le_bytes());
        pkt.extend_from_slice(&(lid.len() as u16).to_le_bytes());
        pkt.extend_from_slice(lid);
        pkt.push(flags);
        pkt.extend_from_slice(&0u32.to_le_bytes()); // x
        pkt.extend_from_slice(&0u32.to_le_bytes()); // y
        pkt.extend_from_slice(&w.to_le_bytes());
        pkt.extend_from_slice(&h.to_le_bytes());
        pkt.extend_from_slice(body);
        pkt
    }

    fn register_test_client(room: &mut RoomState, client_id: usize) -> mpsc::Receiver<OutboundFrame> {
        let (tx, rx) = mpsc::channel(64);
        room.clients.insert(
            client_id,
            ClientHandle {
                tx,
                kick: Arc::new(Notify::new()),
                live: true,
                sync_in_progress: false,
            },
        );
        rx
    }

    #[test]
    fn test_monotonic_seq_overwrites_spoofed_seq_and_orders_concurrent_edits() {
        let mut room = RoomState::new("Room".to_string());
        let mut rx_host = register_test_client(&mut room, 1);
        let mut rx_guest = register_test_client(&mut room, 2);

        // Host registers & seeds doc
        let join_host = serde_json::json!({
            "type": "JOIN_REQUEST",
            "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
        });
        room.handle_text_object(1, join_host.as_object().unwrap().clone());

        let seed = serde_json::json!({
            "type": "DOC_SYNC_RESPONSE",
            "targetPeerId": "__server__",
            "dimensions": { "width": 1000, "height": 800 },
            "colorMode": "color",
            "layers": [
                { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
            ]
        });
        room.handle_text_object(1, seed.as_object().unwrap().clone());
        assert!(room.doc.initialized);
        let seed_seq = room.seq;
        assert_eq!(seed_seq, 1);

        // Concurrent edits with spoofed seq values
        let edit1 = serde_json::json!({
            "type": "LAYER_OPACITY",
            "layerId": "l1",
            "opacity": 0.4,
            "seq": 99999
        });
        room.handle_text_object(1, edit1.as_object().unwrap().clone());

        let edit2 = serde_json::json!({
            "type": "LAYER_OPACITY",
            "layerId": "l1",
            "opacity": 0.75,
            "seq": 1
        });
        room.handle_text_object(2, edit2.as_object().unwrap().clone());

        // Binary tile with spoofed seq 999
        let tile_pkt = make_tile_packet("l1", 1, 2, 5, TILE_CODEC_LZ4, &[1, 2, 3, 4]);
        room.handle_binary_frame(1, tile_pkt);

        // Verify strict monotonic server seq assignment
        let OutboundFrame::Text(g_msg1) = rx_guest.try_recv().unwrap() else {
            panic!("expected text");
        };
        let v1: serde_json::Value = serde_json::from_str(&g_msg1).unwrap();
        assert_eq!(v1["seq"].as_u64(), Some(2));

        let OutboundFrame::Text(h_msg2) = rx_host.try_recv().unwrap() else {
            panic!("expected text");
        };
        let v2: serde_json::Value = serde_json::from_str(&h_msg2).unwrap();
        assert_eq!(v2["seq"].as_u64(), Some(3));

        let OutboundFrame::Binary(g_bin) = rx_guest.try_recv().unwrap() else {
            panic!("expected binary");
        };
        let stamped_seq = u32::from_le_bytes([g_bin[3], g_bin[4], g_bin[5], g_bin[6]]);
        assert_eq!(stamped_seq, 4);

        // Final canonical layer opacity on server reflects edit2 (seq=3)
        assert_eq!(room.doc.layers[0]["opacity"].as_f64(), Some(0.75));
        assert_eq!(room.tiles.len(), 1);
        assert_eq!(room.op_log.len(), 3);
    }

    #[tokio::test]
    async fn test_new_peer_syncs_directly_from_server_without_blocking_host() {
        let state = AppState {
            app_handle: None,
            room_name: "Studio".to_string(),
            room_token: Arc::new("tok".to_string()),
            local_ip: "127.0.0.1".to_string(),
            port: 0,
            tunnel_origin: Arc::new(std::sync::RwLock::new(None)),
            room: Arc::new(std::sync::Mutex::new(RoomState::new("Studio".to_string()))),
            client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
            connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
                CONNECT_BURST,
                CONNECT_REFILL_PER_SEC,
            ))),
        };

        let mut rx_host;
        let mut rx_guest;
        let guest_tx;
        let sync_plan;

        {
            let mut room = state.room.lock().unwrap();
            rx_host = register_test_client(&mut room, 1);

            // Host joins and seeds document + tiles + mask
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#111", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 1440, "height": 900 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "l1", "name": "Host 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "hasMask": true },
                        { "id": "layer-bg", "name": "Background", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            // Tile v1 then overwritten by v2; tile (0,1) created then tombstoned
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 0, 1, TILE_CODEC_LZ4, &[10, 20]));
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 0, 2, TILE_CODEC_LZ4, &[30, 40, 50]));
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 1, 1, TILE_CODEC_LZ4, &[99]));
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 1, 2, TILE_CODEC_EMPTY, &[]));
            // Mask solid fill
            room.handle_binary_frame(1, make_mask_packet("l1", MASK_FLAG_FULL_REPLACE | 0x04, 1440, 900, &[255]));

            // Guest connects and sends JOIN_REQUEST
            rx_guest = register_test_client(&mut room, 2);
            guest_tx = room.clients.get(&2).unwrap().tx.clone();
            let outcome = room.handle_text_object(
                2,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "guest-2", "name": "Bob", "color": "#222", "isHost": false }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            sync_plan = match outcome {
                HandleTextOutcome::StartSync { plan, .. } => plan,
                _ => panic!("expected server-direct StartSync"),
            };

            // Simulate concurrent host edit arriving WHILE guest sync is in flight!
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "LAYER_RENAME",
                    "layerId": "l1",
                    "newName": "Renamed During Sync"
                })
                .as_object()
                .unwrap()
                .clone(),
            );
        }

        // Host must NEVER receive JOIN_REQUEST (only LAYER_ADD + PEER_JOINED)
        let mut host_types = Vec::new();
        while let Ok(OutboundFrame::Text(t)) = rx_host.try_recv() {
            let v: serde_json::Value = serde_json::from_str(&t).unwrap();
            host_types.push(v["type"].as_str().unwrap().to_string());
        }
        assert_eq!(host_types, vec!["LAYER_ADD", "PEER_JOINED"]);

        // Run server direct sync task to completion
        run_client_sync_task(state.clone(), 2, guest_tx, sync_plan).await;

        // Guest receives: JOIN_ACCEPTED -> DOC_SYNC_RESPONSE -> 1 latest tile (v2) -> 1 mask -> tail LAYER_RENAME!
        let OutboundFrame::Text(m1) = rx_guest.try_recv().unwrap() else { panic!("expected JOIN_ACCEPTED") };
        let j1: serde_json::Value = serde_json::from_str(&m1).unwrap();
        assert_eq!(j1["type"], "JOIN_ACCEPTED");
        assert_eq!(j1["assignedLayerId"], "layer-guest-2-1");
        assert_eq!(j1["hostId"], "host-1");

        let OutboundFrame::Text(m2) = rx_guest.try_recv().unwrap() else { panic!("expected DOC_SYNC_RESPONSE") };
        let j2: serde_json::Value = serde_json::from_str(&m2).unwrap();
        assert_eq!(j2["type"], "DOC_SYNC_RESPONSE");
        assert_eq!(j2["layers"].as_array().unwrap().len(), 3);
        assert_eq!(j2["layers"][0]["id"], "layer-guest-2-1");

        let OutboundFrame::Binary(b_tile) = rx_guest.try_recv().unwrap() else { panic!("expected BINARY_TILE") };
        assert_eq!(b_tile[2], CODE_TILE_DELTA);
        let (_, ver, codec) = parse_tile_delta_header(&b_tile[BINARY_HEADER_BYTES..]).unwrap();
        assert_eq!(ver, 2); // latest version, tombstone (0,1) excluded
        assert_ne!(codec, TILE_CODEC_EMPTY);

        let OutboundFrame::Binary(b_mask) = rx_guest.try_recv().unwrap() else { panic!("expected BINARY_MASK") };
        assert_eq!(b_mask[2], CODE_LAYER_MASK_DATA);

        // Tail op arrived during sync is replayed in order AFTER snapshot
        let OutboundFrame::Text(m_tail) = rx_guest.try_recv().unwrap() else { panic!("expected tail LAYER_RENAME") };
        let j_tail: serde_json::Value = serde_json::from_str(&m_tail).unwrap();
        assert_eq!(j_tail["type"], "LAYER_RENAME");
        assert_eq!(j_tail["newName"], "Renamed During Sync");
        assert!(rx_guest.try_recv().is_err());
        assert!(state.room.lock().unwrap().clients.get(&2).unwrap().live);
    }

    #[tokio::test]
    async fn test_incremental_doc_sync_request_and_security_guards() {
        let state = AppState {
            app_handle: None,
            room_name: "SecRoom".to_string(),
            room_token: Arc::new("tok".to_string()),
            local_ip: "127.0.0.1".to_string(),
            port: 0,
            tunnel_origin: Arc::new(std::sync::RwLock::new(None)),
            room: Arc::new(std::sync::Mutex::new(RoomState::new("SecRoom".to_string()))),
            client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
            connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
                CONNECT_BURST,
                CONNECT_REFILL_PER_SEC,
            ))),
        };

        let mut rx_guest;
        let guest_tx;
        let inc_plan;

        {
            let mut room = state.room.lock().unwrap();
            let _rx_host = register_test_client(&mut room, 1);
            rx_guest = register_test_client(&mut room, 2);
            guest_tx = room.clients.get(&2).unwrap().tx.clone();

            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#000", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 512, "height": 512 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "f1", "name": "Folder", "type": "folder", "parentId": null },
                        { "id": "c1", "name": "Child", "type": "raster", "parentId": "f1" }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            let baseline_seq = room.seq;

            // Rogue guest attempts to hijack host and overwrite document snapshot -> must fail
            room.handle_text_object(
                2,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 10, "height": 10 },
                    "colorMode": "monochrome",
                    "layers": [{ "id": "evil", "name": "Evil", "type": "raster", "parentId": null }]
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            assert_eq!(room.doc.layers.len(), 2);
            assert_eq!(room.doc.layers[0]["id"], "f1");

            // Host adds tile on child, then deletes parent folder -> subtree + tile pruned
            room.handle_binary_frame(1, make_tile_packet("c1", 0, 0, 1, TILE_CODEC_LZ4, &[7, 8]));
            assert_eq!(room.tiles.len(), 1);
            room.handle_text_object(
                1,
                serde_json::json!({ "type": "LAYER_DELETE", "layerId": "f1" })
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            assert!(room.doc.layers.is_empty());
            assert!(room.tiles.is_empty());

            // Drain guest's live messages before testing incremental replay
            while rx_guest.try_recv().is_ok() {}

            // Guest asks for incremental catch-up from baseline_seq
            let outcome = room.handle_text_object(
                2,
                serde_json::json!({
                    "type": "DOC_SYNC_REQUEST",
                    "targetPeerId": "guest-2",
                    "sinceSeq": baseline_seq
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            inc_plan = match outcome {
                HandleTextOutcome::StartSync {
                    plan:
                        SyncPlan::Incremental {
                            target_peer_id,
                            join_accepted,
                            since_seq,
                        },
                    ..
                } => {
                    assert_eq!(since_seq, baseline_seq);
                    SyncPlan::Incremental {
                        target_peer_id,
                        join_accepted,
                        since_seq,
                    }
                }
                _ => panic!("expected Incremental sync plan"),
            };
        }

        run_client_sync_task(state.clone(), 2, guest_tx, inc_plan).await;

        // Replays exact 2 ops since baseline_seq: BINARY_TILE then LAYER_DELETE
        let OutboundFrame::Binary(b1) = rx_guest.try_recv().unwrap() else { panic!("expected tile op") };
        assert_eq!(b1[2], CODE_TILE_DELTA);
        let OutboundFrame::Text(t2) = rx_guest.try_recv().unwrap() else { panic!("expected delete op") };
        let j2: serde_json::Value = serde_json::from_str(&t2).unwrap();
        assert_eq!(j2["type"], "LAYER_DELETE");
        assert!(rx_guest.try_recv().is_err());
    }

    fn make_test_app_state() -> AppState {
        AppState {
            app_handle: None,
            room_name: "TestRoom".to_string(),
            room_token: Arc::new("tok".to_string()),
            local_ip: "127.0.0.1".to_string(),
            port: 30303,
            tunnel_origin: Arc::new(std::sync::RwLock::new(None)),
            room: Arc::new(std::sync::Mutex::new(RoomState::new("TestRoom".to_string()))),
            client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
            connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
                CONNECT_BURST,
                CONNECT_REFILL_PER_SEC,
            ))),
        }
    }

    #[tokio::test]
    async fn test_reconnect_catchup_by_seq_and_host_hijack_prevention() {
        let state = make_test_app_state();
        let (host_tx, _rx_host) = mpsc::channel::<OutboundFrame>(64);
        let (guest_tx, mut rx_guest) = mpsc::channel::<OutboundFrame>(64);
        let (reconn_tx, mut rx_reconn) = mpsc::channel::<OutboundFrame>(64);

        let guest_baseline_seq: u64;
        {
            let mut room = state.room.lock().unwrap();
            room.clients.insert(
                1,
                ClientHandle {
                    tx: host_tx.clone(),
                    kick: Arc::new(Notify::new()),
                    live: true,
                    sync_in_progress: false,
                },
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 512, "height": 512 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "layer-host", "name": "Host 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "ownerPeerId": "host-1", "ownerPeerName": "Host" }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );

            // Guest joins initially
            room.clients.insert(
                2,
                ClientHandle {
                    tx: guest_tx.clone(),
                    kick: Arc::new(Notify::new()),
                    live: true,
                    sync_in_progress: false,
                },
            );
            let _ = room.handle_text_object(
                2,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "guest-a", "name": "Alice", "color": "#0f0", "isHost": false }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            // Mark guest live and snapshot baseline seq
            if let Some(c) = room.clients.get_mut(&2) {
                c.live = true;
                c.sync_in_progress = false;
            }
            guest_baseline_seq = room.seq;

            // Guest disconnects temporarily
            room.disconnect_client(2, Some("guest-a".to_string()));
            // Host also disconnects temporarily to test hijack prevention
            room.disconnect_client(1, Some("host-1".to_string()));

            // Attacker tries to claim isHost:true while real host is disconnected
            room.clients.insert(
                3,
                ClientHandle {
                    tx: reconn_tx.clone(),
                    kick: Arc::new(Notify::new()),
                    live: true,
                    sync_in_progress: false,
                },
            );
            let _ = room.handle_text_object(
                3,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "attacker", "name": "Evil", "color": "#f00", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            assert_eq!(room.host_peer_id.as_deref(), Some("host-1"));
            assert_ne!(room.host_client_id, Some(3));
            assert_eq!(room.client_role(3), PeerRole::Editor);
            room.disconnect_client(3, Some("attacker".to_string()));

            // Real host reconnects and produces a tile + layer rename while guest-a is offline
            room.clients.insert(
                4,
                ClientHandle {
                    tx: host_tx.clone(),
                    kick: Arc::new(Notify::new()),
                    live: true,
                    sync_in_progress: false,
                },
            );
            room.handle_text_object(
                4,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true },
                    "isReconnect": true,
                    "sinceSeq": guest_baseline_seq
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            assert_eq!(room.host_client_id, Some(4));

            room.handle_binary_frame(4, make_tile_packet("layer-host", 0, 0, 7, TILE_CODEC_RAW, &[1, 2, 3, 4]));
            room.handle_text_object(
                4,
                serde_json::json!({
                    "type": "LAYER_RENAME",
                    "layerId": "layer-host",
                    "newName": "Inked"
                })
                .as_object()
                .unwrap()
                .clone(),
            );
        }

        // Now guest-a reconnects with isReconnect: true and sinceSeq = guest_baseline_seq
        let plan = {
            let mut room = state.room.lock().unwrap();
            room.clients.insert(
                5,
                ClientHandle {
                    tx: reconn_tx.clone(),
                    kick: Arc::new(Notify::new()),
                    live: true,
                    sync_in_progress: false,
                },
            );
            let outcome = room.handle_text_object(
                5,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "guest-a", "name": "Alice", "color": "#0f0", "isHost": false },
                    "isReconnect": true,
                    "sinceSeq": guest_baseline_seq
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            match outcome {
                HandleTextOutcome::StartSync {
                    plan:
                        SyncPlan::Incremental {
                            target_peer_id,
                            join_accepted,
                            since_seq,
                        },
                    ..
                } => {
                    assert!(join_accepted.is_some());
                    assert_eq!(since_seq, guest_baseline_seq);
                    SyncPlan::Incremental {
                        target_peer_id,
                        join_accepted,
                        since_seq,
                    }
                }
                _ => panic!("expected Incremental catch-up on reconnect"),
            }
        };

        while rx_reconn.try_recv().is_ok() {}
        while rx_guest.try_recv().is_ok() {}

        run_client_sync_task(state.clone(), 5, reconn_tx, plan).await;

        let mut saw_join_accepted = false;
        let mut saw_tile = false;
        let mut saw_rename = false;
        while let Ok(msg) = rx_reconn.try_recv() {
            match msg {
                OutboundFrame::Text(t) => {
                    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == "JOIN_ACCEPTED" {
                        assert_eq!(v["isReconnect"], true);
                        saw_join_accepted = true;
                    } else if v["type"] == "LAYER_RENAME" && v["newName"] == "Inked" {
                        saw_rename = true;
                    }
                }
                OutboundFrame::Binary(b) => {
                    if b.len() > 2 && b[2] == CODE_TILE_DELTA {
                        saw_tile = true;
                    }
                }
                _ => {}
            }
        }
        assert!(saw_join_accepted);
        assert!(saw_tile);
        assert!(saw_rename);
    }

    #[test]
    fn test_roles_owner_lock_delete_protection_and_kick_ban() {
        let mut room = RoomState::new("ModRoom".to_string());
        let (host_tx, _rx_host) = mpsc::channel::<OutboundFrame>(64);
        let (alice_tx, mut rx_alice) = mpsc::channel::<OutboundFrame>(64);
        let (bob_tx, mut rx_bob) = mpsc::channel::<OutboundFrame>(64);

        let alice_kick = Arc::new(Notify::new());
        let bob_kick = Arc::new(Notify::new());

        room.clients.insert(
            1,
            ClientHandle {
                tx: host_tx,
                kick: Arc::new(Notify::new()),
                live: true,
                sync_in_progress: false,
            },
        );
        room.clients.insert(
            2,
            ClientHandle {
                tx: alice_tx,
                kick: Arc::clone(&alice_kick),
                live: true,
                sync_in_progress: false,
            },
        );
        room.clients.insert(
            3,
            ClientHandle {
                tx: bob_tx,
                kick: Arc::clone(&bob_kick),
                live: true,
                sync_in_progress: false,
            },
        );

        // Register Host, Alice (editor), Bob (editor)
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "DOC_SYNC_RESPONSE",
                "targetPeerId": "__server__",
                "dimensions": { "width": 512, "height": 512 },
                "colorMode": "color",
                "layers": [
                    { "id": "layer-alice", "name": "Alice 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "ownerPeerId": "alice", "ownerPeerName": "Alice" },
                    { "id": "layer-bob", "name": "Bob 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "ownerPeerId": "bob", "ownerPeerName": "Bob" }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            2,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "alice", "name": "Alice", "color": "#0f0", "isHost": false }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            3,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "bob", "name": "Bob", "color": "#00f", "isHost": false }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        // Flip to live
        room.clients.get_mut(&2).unwrap().live = true;
        room.clients.get_mut(&2).unwrap().sync_in_progress = false;
        room.clients.get_mut(&3).unwrap().live = true;
        room.clients.get_mut(&3).unwrap().sync_in_progress = false;
        while rx_alice.try_recv().is_ok() {}
        while rx_bob.try_recv().is_ok() {}

        // 1. Bob cannot delete Alice's layer (protection against accidental deletion)
        room.handle_text_object(
            3,
            serde_json::json!({ "type": "LAYER_DELETE", "layerId": "layer-alice" })
                .as_object()
                .unwrap()
                .clone(),
        );
        assert!(room.doc.layers.iter().any(|l| layer_id_of(l) == Some("layer-alice")));
        let OutboundFrame::Text(denied_txt) = rx_bob.try_recv().unwrap() else { panic!("expected denied") };
        let denied_json: serde_json::Value = serde_json::from_str(&denied_txt).unwrap();
        assert_eq!(denied_json["type"], "ACCESS_DENIED");
        assert_eq!(denied_json["code"], "NOT_OWNER");

        // 2. Bob also cannot delete Alice's layer via LAYER_TREE_SYNC
        room.handle_text_object(
            3,
            serde_json::json!({
                "type": "LAYER_TREE_SYNC",
                "layers": [
                    { "id": "layer-bob", "name": "Bob 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "ownerPeerId": "bob" }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert!(room.doc.layers.iter().any(|l| layer_id_of(l) == Some("layer-alice")));
        while rx_bob.try_recv().is_ok() {}

        // 3. Alice locks her layer by owner -> Bob cannot paint tiles or rename or unlock it
        room.handle_text_object(
            2,
            serde_json::json!({
                "type": "LAYER_UPDATE",
                "layerId": "layer-alice",
                "patch": { "reservedByPeerId": "alice", "reservedByPeerName": "Alice" }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        while rx_bob.try_recv().is_ok() {}

        room.handle_binary_frame(3, make_tile_packet("layer-alice", 0, 0, 1, TILE_CODEC_RAW, &[9, 9, 9]));
        assert!(room.tiles.is_empty());
        let OutboundFrame::Text(lock_denied) = rx_bob.try_recv().unwrap() else { panic!("expected lock denied") };
        assert_eq!(serde_json::from_str::<serde_json::Value>(&lock_denied).unwrap()["code"], "LAYER_LOCKED");

        // 4. Non-host cannot demote someone else
        room.handle_text_object(
            3,
            serde_json::json!({ "type": "PEER_ROLE_UPDATE", "targetPeerId": "alice", "role": "viewer" })
                .as_object()
                .unwrap()
                .clone(),
        );
        assert_eq!(room.client_role(2), PeerRole::Editor);
        while rx_bob.try_recv().is_ok() {}

        // 5. Host demotes Bob to Viewer -> Bob cannot draw even on his own layer, and Viewer persists across reconnect
        room.handle_text_object(
            1,
            serde_json::json!({ "type": "PEER_ROLE_UPDATE", "targetPeerId": "bob", "role": "viewer" })
                .as_object()
                .unwrap()
                .clone(),
        );
        assert_eq!(room.client_role(3), PeerRole::Viewer);
        while rx_bob.try_recv().is_ok() {}

        room.handle_binary_frame(3, make_tile_packet("layer-bob", 0, 0, 2, TILE_CODEC_RAW, &[7, 7, 7]));
        assert!(room.tiles.is_empty());
        let OutboundFrame::Text(viewer_denied) = rx_bob.try_recv().unwrap() else { panic!("expected viewer denied") };
        assert_eq!(serde_json::from_str::<serde_json::Value>(&viewer_denied).unwrap()["code"], "VIEWER_READONLY");

        // 6. Host bans Alice -> releases Alice's layer lock, removes Alice, blocks Alice rejoin until unban
        room.handle_text_object(
            1,
            serde_json::json!({ "type": "PEER_BAN", "targetPeerId": "alice", "reason": "Griefing" })
                .as_object()
                .unwrap()
                .clone(),
        );
        assert!(room.banned_peer_ids.contains("alice"));
        assert!(!room.clients.contains_key(&2));
        let alice_layer = room.doc.layers.iter().find(|l| layer_id_of(l) == Some("layer-alice")).unwrap();
        assert!(alice_layer.get("reservedByPeerId").is_none());

        // Alice tries to rejoin while banned -> immediately denied & removed
        let (alice2_tx, mut rx_alice2) = mpsc::channel::<OutboundFrame>(16);
        room.clients.insert(
            9,
            ClientHandle {
                tx: alice2_tx,
                kick: Arc::new(Notify::new()),
                live: true,
                sync_in_progress: false,
            },
        );
        room.handle_text_object(
            9,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "alice", "name": "Alice", "color": "#0f0", "isHost": false }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        assert!(!room.clients.contains_key(&9));
        let OutboundFrame::Text(ban_msg) = rx_alice2.try_recv().unwrap() else { panic!("expected ban denial") };
        assert_eq!(serde_json::from_str::<serde_json::Value>(&ban_msg).unwrap()["code"], "BANNED");

        // Host unbans Alice -> allowed to rejoin
        room.handle_text_object(
            1,
            serde_json::json!({ "type": "PEER_UNBAN", "targetPeerId": "alice" })
                .as_object()
                .unwrap()
                .clone(),
        );
        assert!(!room.banned_peer_ids.contains("alice"));
    }

    #[test]
    fn room_chat_follow_camera_and_brush_share_work_for_editors_and_viewers() {
        let mut room = RoomState::new("Lesson".to_string());
        let (host_tx, mut rx_host) = mpsc::channel::<OutboundFrame>(64);
        let (viewer_tx, mut rx_viewer) = mpsc::channel::<OutboundFrame>(64);
        let (unjoined_tx, mut rx_unjoined) = mpsc::channel::<OutboundFrame>(16);

        for (cid, tx) in [(1usize, host_tx), (2usize, viewer_tx), (3usize, unjoined_tx)] {
            room.clients.insert(
                cid,
                ClientHandle {
                    tx,
                    kick: Arc::new(Notify::new()),
                    live: true,
                    sync_in_progress: false,
                },
            );
        }

        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "sensei", "name": "Sensei", "color": "#3b82f6", "isHost": true }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            2,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "student", "name": "Student", "color": "#10b981", "isHost": false }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        // Demote student to Viewer
        room.handle_text_object(
            1,
            serde_json::json!({ "type": "PEER_ROLE_UPDATE", "targetPeerId": "student", "role": "viewer" })
                .as_object()
                .unwrap()
                .clone(),
        );
        assert_eq!(room.client_role(2), PeerRole::Viewer);
        while rx_host.try_recv().is_ok() {}
        while rx_viewer.try_recv().is_ok() {}
        while rx_unjoined.try_recv().is_ok() {}

        // 1. Unjoined socket cannot spam CHAT_MESSAGE
        room.handle_text_object(
            3,
            serde_json::json!({ "type": "CHAT_MESSAGE", "id": "bad", "text": "spam" })
                .as_object()
                .unwrap()
                .clone(),
        );
        let OutboundFrame::Text(denied_chat) = rx_unjoined.try_recv().unwrap() else {
            panic!("expected ACCESS_DENIED for unjoined chat");
        };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&denied_chat).unwrap()["code"],
            "FORBIDDEN"
        );

        // 2. Viewer sends CHAT_MESSAGE with spoofed senderName -> server stamps authoritative identity & relays
        room.handle_text_object(
            2,
            serde_json::json!({
                "type": "CHAT_MESSAGE",
                "id": "chat-1",
                "senderName": "SpoofedName",
                "text": "  Great brush stroke!  ",
                "timestamp": 1700000000000u64
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        let OutboundFrame::Text(relayed_chat) = rx_host.try_recv().unwrap() else {
            panic!("expected relayed CHAT_MESSAGE");
        };
        let chat_json: serde_json::Value = serde_json::from_str(&relayed_chat).unwrap();
        assert_eq!(chat_json["type"], "CHAT_MESSAGE");
        assert_eq!(chat_json["senderId"], "student");
        assert_eq!(chat_json["senderName"], "Student");
        assert_eq!(chat_json["senderColor"], "#10b981");
        assert_eq!(chat_json["text"], "Great brush stroke!");

        // 3. Binary CODE_CAMERA_SYNC is accepted & relayed ephemerally (not stored in op_log)
        let log_len_before = room.op_log.len();
        let mut cam_pkt = vec![0u8; BINARY_HEADER_BYTES + 25];
        cam_pkt[0] = BINARY_MAGIC_0;
        cam_pkt[1] = BINARY_MAGIC_1;
        cam_pkt[2] = CODE_CAMERA_SYNC;
        cam_pkt[7..11].copy_from_slice(&(25u32).to_le_bytes());
        room.handle_binary_frame(1, cam_pkt);
        assert_eq!(room.op_log.len(), log_len_before);
        let OutboundFrame::Binary(relayed_cam) = rx_viewer.try_recv().unwrap() else {
            panic!("expected relayed CODE_CAMERA_SYNC");
        };
        assert_eq!(relayed_cam[2], CODE_CAMERA_SYNC);

        // 4. Viewer sends BRUSH_REQUEST and BRUSH_ASSET_DATA -> both accepted and relayed
        room.handle_text_object(
            2,
            serde_json::json!({ "type": "BRUSH_REQUEST", "targetPeerId": "sensei" })
                .as_object()
                .unwrap()
                .clone(),
        );
        let OutboundFrame::Text(relayed_req) = rx_host.try_recv().unwrap() else {
            panic!("expected relayed BRUSH_REQUEST");
        };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&relayed_req).unwrap()["type"],
            "BRUSH_REQUEST"
        );

        let mut asset_pkt = vec![0u8; BINARY_HEADER_BYTES + 12];
        asset_pkt[0] = BINARY_MAGIC_0;
        asset_pkt[1] = BINARY_MAGIC_1;
        asset_pkt[2] = CODE_BRUSH_ASSET_DATA;
        asset_pkt[7..11].copy_from_slice(&(12u32).to_le_bytes());
        room.handle_binary_frame(2, asset_pkt);
        let OutboundFrame::Binary(relayed_asset) = rx_host.try_recv().unwrap() else {
            panic!("expected relayed CODE_BRUSH_ASSET_DATA from viewer");
        };
        assert_eq!(relayed_asset[2], CODE_BRUSH_ASSET_DATA);
    }

    fn make_simple_binary_packet(code: u8, payload: &[u8]) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(BINARY_HEADER_BYTES + payload.len());
        pkt.push(BINARY_MAGIC_0);
        pkt.push(BINARY_MAGIC_1);
        pkt.push(code);
        pkt.extend_from_slice(&1u32.to_le_bytes());
        pkt.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        pkt.extend_from_slice(payload);
        pkt
    }

    fn make_brush_asset_data_packet(hash: &str, mime: &str, raw_bytes: &[u8]) -> Vec<u8> {
        let hb = hash.as_bytes();
        let mb = mime.as_bytes();
        let mut payload = Vec::with_capacity(1 + hb.len() + 1 + mb.len() + raw_bytes.len());
        payload.push(hb.len() as u8);
        payload.extend_from_slice(hb);
        payload.push(mb.len() as u8);
        payload.extend_from_slice(mb);
        payload.extend_from_slice(raw_bytes);
        make_simple_binary_packet(CODE_BRUSH_ASSET_DATA, &payload)
    }

    fn make_brush_asset_request_packet(hash: &str, sender_id: &str, target_peer_id: Option<&str>) -> Vec<u8> {
        let mut obj = serde_json::json!({
            "hash": hash,
            "senderId": sender_id,
        });
        if let Some(target) = target_peer_id {
            obj["targetPeerId"] = serde_json::Value::String(target.to_string());
        }
        let payload = obj.to_string();
        make_simple_binary_packet(CODE_BRUSH_ASSET_REQUEST, payload.as_bytes())
    }

    #[test]
    fn test_ephemeral_backpressure_drops_gracefully_without_kicking() {
        let mut room = RoomState::new("BackpressureRoom".to_string());
        let (sender_tx, _rx_sender) = mpsc::channel::<OutboundFrame>(16);
        let (fast_tx, mut rx_fast) = mpsc::channel::<OutboundFrame>(16);
        // Slow client with bounded capacity 4 => 75% soft high-water mark is 3 slots used
        let (slow_tx, mut rx_slow) = mpsc::channel::<OutboundFrame>(4);

        room.clients.insert(
            1,
            ClientHandle {
                tx: sender_tx,
                kick: Arc::new(Notify::new()),
                live: true,
                sync_in_progress: false,
            },
        );
        room.clients.insert(
            2,
            ClientHandle {
                tx: fast_tx,
                kick: Arc::new(Notify::new()),
                live: true,
                sync_in_progress: false,
            },
        );
        room.clients.insert(
            3,
            ClientHandle {
                tx: slow_tx,
                kick: Arc::new(Notify::new()),
                live: true,
                sync_in_progress: false,
            },
        );

        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "DOC_SYNC_RESPONSE",
                "targetPeerId": "__server__",
                "dimensions": { "width": 512, "height": 512 },
                "colorMode": "color",
                "layers": [
                    { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        while rx_fast.try_recv().is_ok() {}
        while rx_slow.try_recv().is_ok() {}

        // Fill 3 of 4 slots (75% high-water mark) in slow client's channel with authoritative renames
        for i in 0..3 {
            room.handle_text_object(
                1,
                serde_json::json!({ "type": "LAYER_RENAME", "layerId": "l1", "newName": format!("R{}", i) })
                    .as_object()
                    .unwrap()
                    .clone(),
            );
        }
        assert!(room.clients.contains_key(&3));
        assert_eq!(room.clients.get(&3).unwrap().tx.capacity(), 1);
        while rx_fast.try_recv().is_ok() {}

        // Send ephemeral CODE_CURSOR_MOVE, CODE_STROKE_CHUNK, CODE_CAMERA_SYNC, and JSON CURSOR_MOVE
        room.handle_binary_frame(1, make_simple_binary_packet(CODE_CURSOR_MOVE, &[0u8; 16]));
        room.handle_binary_frame(1, make_simple_binary_packet(CODE_STROKE_CHUNK, &[0u8; 32]));
        room.handle_binary_frame(1, make_simple_binary_packet(CODE_CAMERA_SYNC, &[0u8; 25]));
        room.handle_text_object(
            1,
            serde_json::json!({ "type": "CURSOR_MOVE", "peerId": "host-1", "x": 10, "y": 20 })
                .as_object()
                .unwrap()
                .clone(),
        );

        // Slow client MUST NOT be kicked, and its reserved 25% headroom slot stays available
        assert!(room.clients.contains_key(&3), "slow client must not be kicked on ephemeral backpressure");
        assert_eq!(room.clients.get(&3).unwrap().tx.capacity(), 1);

        // Fast client received all 4 ephemeral frames
        let mut fast_received = 0;
        while rx_fast.try_recv().is_ok() {
            fast_received += 1;
        }
        assert_eq!(fast_received, 4);

        // Authoritative tile fits into the reserved 25% headroom slot (now 4/4 = 100% full)
        let tile_pkt = make_tile_packet("l1", 0, 0, 1, TILE_CODEC_RAW, &[1, 2, 3, 4]);
        room.handle_binary_frame(1, tile_pkt);
        assert!(room.clients.contains_key(&3));
        assert_eq!(room.clients.get(&3).unwrap().tx.capacity(), 0);

        // Verify zero-copy Arc sharing between fast client and slow client (after draining slow client's 3 renames)
        let OutboundFrame::Binary(fast_tile_arc) = rx_fast.try_recv().unwrap() else {
            panic!("expected authoritative tile on fast client");
        };
        // Even at 100% full, another ephemeral CODE_CURSOR_MOVE / CODE_STROKE_CHUNK still drops without kicking!
        room.handle_binary_frame(1, make_simple_binary_packet(CODE_CURSOR_MOVE, &[1u8; 16]));
        room.handle_binary_frame(1, make_simple_binary_packet(CODE_STROKE_CHUNK, &[2u8; 24]));
        assert!(room.clients.contains_key(&3), "100% full channel must still drop ephemeral frames without kicking");

        // Drain slow client's 3 renames and verify the 4th frame is the exact same Arc allocation as fast_tile_arc
        for _ in 0..3 {
            assert!(matches!(rx_slow.try_recv().unwrap(), OutboundFrame::Text(_)));
        }
        let OutboundFrame::Binary(slow_tile_arc) = rx_slow.try_recv().unwrap() else {
            panic!("expected authoritative tile on slow client");
        };
        assert!(Arc::ptr_eq(&fast_tile_arc, &slow_tile_arc), "broadcast must share Arc without cloning bytes");

        // Now completely saturate slow client with 4 authoritative frames + 1 more -> genuinely stalled -> evicted
        for i in 0..5 {
            room.handle_text_object(
                1,
                serde_json::json!({ "type": "LAYER_RENAME", "layerId": "l1", "newName": format!("Full{}", i) })
                    .as_object()
                    .unwrap()
                    .clone(),
            );
        }
        assert!(!room.clients.contains_key(&3), "genuinely stalled client filling 100% authoritative capacity must be evicted");
    }

    #[tokio::test]
    async fn test_op_log_tile_compaction_deduplicates_and_replays_newest_only() {
        let state = make_test_app_state();
        let mut rx_guest;
        let guest_tx;
        let inc_plan;

        {
            let mut room = state.room.lock().unwrap();
            let _rx_host = register_test_client(&mut room, 1);
            rx_guest = register_test_client(&mut room, 2);
            guest_tx = room.clients.get(&2).unwrap().tx.clone();

            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 1024, "height": 1024 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            let baseline_seq = room.seq;
            let floor_before = room.op_log_floor;

            // Repeatedly overwrite tile (1, 2) 25 times, interleaved with another tile (0, 0) and a rename
            for ver in 1u32..=10 {
                room.handle_binary_frame(1, make_tile_packet("l1", 1, 2, ver, TILE_CODEC_LZ4, &[ver as u8; 64]));
            }
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 0, 1, TILE_CODEC_LZ4, &[77; 32]));
            room.handle_text_object(
                1,
                serde_json::json!({ "type": "LAYER_RENAME", "layerId": "l1", "newName": "Compacted" })
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            for ver in 11u32..=25 {
                room.handle_binary_frame(1, make_tile_packet("l1", 1, 2, ver, TILE_CODEC_LZ4, &[ver as u8; 64]));
            }
            // Write tile (2, 2) then tombstone it -> only tombstone should survive in op_log
            room.handle_binary_frame(1, make_tile_packet("l1", 2, 2, 1, TILE_CODEC_LZ4, &[55; 16]));
            room.handle_binary_frame(1, make_tile_packet("l1", 2, 2, 2, TILE_CODEC_EMPTY, &[]));

            // op_log must be compacted to 4 live entries: tile(0,0), rename, tile(1,2) v25, tombstone(2,2)
            assert_eq!(room.op_log.len(), 4, "stale tile writes must be compacted out of op_log");
            assert_eq!(room.op_log_floor, floor_before, "compaction must not advance op_log_floor");

            while rx_guest.try_recv().is_ok() {}

            let outcome = room.handle_text_object(
                2,
                serde_json::json!({
                    "type": "DOC_SYNC_REQUEST",
                    "targetPeerId": "guest-2",
                    "sinceSeq": baseline_seq
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            inc_plan = match outcome {
                HandleTextOutcome::StartSync { plan, .. } => plan,
                _ => panic!("expected Incremental sync plan"),
            };
        }

        run_client_sync_task(state.clone(), 2, guest_tx, inc_plan).await;

        let mut replayed_tiles: Vec<(TileKey, u32, bool)> = Vec::new();
        let mut saw_rename = false;
        while let Ok(frame) = rx_guest.try_recv() {
            match frame {
                OutboundFrame::Binary(b) if b[2] == CODE_TILE_DELTA => {
                    let (key, ver, codec) = parse_tile_delta_header(&b[BINARY_HEADER_BYTES..]).unwrap();
                    replayed_tiles.push((key, ver, codec == TILE_CODEC_EMPTY));
                }
                OutboundFrame::Text(t) => {
                    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == "LAYER_RENAME" && v["newName"] == "Compacted" {
                        saw_rename = true;
                    }
                }
                _ => {}
            }
        }
        assert!(saw_rename);
        assert_eq!(replayed_tiles.len(), 3, "expected exactly 3 deduplicated tile ops on replay");
        assert_eq!(
            replayed_tiles[0],
            (TileKey { layer_id: "l1".into(), tile_x: 0, tile_y: 0 }, 1, false)
        );
        assert_eq!(
            replayed_tiles[1],
            (TileKey { layer_id: "l1".into(), tile_x: 1, tile_y: 2 }, 25, false)
        );
        assert_eq!(
            replayed_tiles[2],
            (TileKey { layer_id: "l1".into(), tile_x: 2, tile_y: 2 }, 2, true)
        );
    }

    #[test]
    fn test_brush_asset_lru_cache_unicast_reply_and_excludes_op_log() {
        let mut room = RoomState::new("BrushRoom".to_string());
        let mut rx_host = register_test_client(&mut room, 1);
        let mut rx_guest1 = register_test_client(&mut room, 2);
        let mut rx_guest2 = register_test_client(&mut room, 3);

        for (cid, pid, name, is_host) in [
            (1usize, "host-1", "Host", true),
            (2usize, "guest-1", "Alice", false),
            (3usize, "guest-2", "Bob", false),
        ] {
            room.handle_text_object(
                cid,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": pid, "name": name, "color": "#fff", "isHost": is_host }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
        }
        while rx_host.try_recv().is_ok() {}
        while rx_guest1.try_recv().is_ok() {}
        while rx_guest2.try_recv().is_ok() {}

        let hash_a = "0123456789abcdef0123456789abcdef";
        let hash_missing = "fedcba9876543210fedcba9876543210";
        let op_log_len_before = room.op_log.len();

        // Host uploads BRUSH_ASSET_DATA -> cached on server, broadcast to peers, NOT added to op_log
        let upload_pkt = make_brush_asset_data_packet(hash_a, "image/png", &[0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        room.handle_binary_frame(1, upload_pkt);

        assert_eq!(room.op_log.len(), op_log_len_before, "BRUSH_ASSET_DATA must not consume op_log capacity");
        assert_eq!(room.brush_assets.len(), 1);
        assert!(matches!(rx_guest1.try_recv().unwrap(), OutboundFrame::Binary(b) if b[2] == CODE_BRUSH_ASSET_DATA));
        assert!(matches!(rx_guest2.try_recv().unwrap(), OutboundFrame::Binary(b) if b[2] == CODE_BRUSH_ASSET_DATA));
        assert!(rx_host.try_recv().is_err());

        // Guest 1 requests cached hash_a -> server replies DIRECTLY (unicast) without bothering host or guest 2
        let req_hit = make_brush_asset_request_packet(hash_a, "guest-1", Some("host-1"));
        room.handle_binary_frame(2, req_hit);

        let OutboundFrame::Binary(unicast_reply) = rx_guest1.try_recv().unwrap() else {
            panic!("expected direct unicast BRUSH_ASSET_DATA reply on cache hit");
        };
        assert_eq!(unicast_reply[2], CODE_BRUSH_ASSET_DATA);
        assert_eq!(
            parse_brush_asset_data_header(&unicast_reply[BINARY_HEADER_BYTES..]).as_deref(),
            Some(hash_a)
        );
        assert!(rx_host.try_recv().is_err(), "host must not be bothered on server cache hit");
        assert!(rx_guest2.try_recv().is_err(), "other guests must not be bothered on server cache hit");
        assert_eq!(room.op_log.len(), op_log_len_before);

        // Guest 1 requests uncached hash_missing -> cache miss -> relayed to peers, no direct reply to requester
        let req_miss = make_brush_asset_request_packet(hash_missing, "guest-1", Some("host-1"));
        room.handle_binary_frame(2, req_miss);

        assert!(rx_guest1.try_recv().is_err(), "requester should not receive direct reply on cache miss");
        assert!(matches!(rx_host.try_recv().unwrap(), OutboundFrame::Binary(b) if b[2] == CODE_BRUSH_ASSET_REQUEST));
        assert!(matches!(rx_guest2.try_recv().unwrap(), OutboundFrame::Binary(b) if b[2] == CODE_BRUSH_ASSET_REQUEST));

        // Direct LRU eviction behavior check on BrushAssetCache (both count & byte ceilings)
        let mut lru = BrushAssetCache::new(2, 200);
        lru.insert("a".repeat(32), Arc::new(vec![1u8; 80]));
        lru.insert("b".repeat(32), Arc::new(vec![2u8; 80]));
        // Touch 'a' so 'b' becomes least-recently-used
        assert!(lru.get(&"a".repeat(32)).is_some());
        // Inserting 'c' evicts 'b' (count ceiling = 2)
        lru.insert("c".repeat(32), Arc::new(vec![3u8; 80]));
        assert_eq!(lru.len(), 2);
        assert!(lru.total_bytes() <= 200);
        assert!(lru.get(&"b".repeat(32)).is_none());
        assert!(lru.get(&"a".repeat(32)).is_some());
        assert!(lru.get(&"c".repeat(32)).is_some());
    }

    #[tokio::test]
    async fn test_slow_joining_client_recovers_via_delta_resync_without_eviction() {
        let state = make_test_app_state();
        let (guest_tx, mut rx_guest) = mpsc::channel::<OutboundFrame>(256);
        let guest_kick = Arc::new(Notify::new());
        let sync_plan;

        {
            let mut room = state.room.lock().unwrap();
            let _rx_host = register_test_client(&mut room, 1);
            room.clients.insert(
                2,
                ClientHandle {
                    tx: guest_tx.clone(),
                    kick: Arc::clone(&guest_kick),
                    live: true,
                    sync_in_progress: false,
                },
            );

            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 1024, "height": 1024 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "hasMask": true }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );

            // Pre-join tiles & mask: (0,0) will remain untouched; (1,0) will be updated while guest syncs
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 0, 1, TILE_CODEC_LZ4, &[1, 2]));
            room.handle_binary_frame(1, make_tile_packet("l1", 1, 0, 1, TILE_CODEC_LZ4, &[3, 4]));
            room.handle_binary_frame(1, make_mask_packet("l1", MASK_FLAG_FULL_REPLACE | 0x04, 1024, 1024, &[200]));

            let outcome = room.handle_text_object(
                2,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "slow-guest", "name": "Slow", "color": "#0af", "isHost": false }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            sync_plan = match outcome {
                HandleTextOutcome::StartSync { plan, .. } => plan,
                _ => panic!("expected Full sync plan"),
            };
            let initial_snapshot_seq = match &sync_plan {
                SyncPlan::Full(snap) => snap.snapshot_seq,
                _ => panic!("expected Full sync plan"),
            };

            // Simulate heavy canvas activity while the joining client is streaming the initial snapshot,
            // pushing op_log_floor past initial_snapshot_seq!
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "LAYER_ADD",
                    "layerId": "l2",
                    "layerItem": { "id": "l2", "name": "New Layer", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_binary_frame(1, make_tile_packet("l1", 1, 0, 2, TILE_CODEC_LZ4, &[9, 9, 9]));
            room.handle_binary_frame(1, make_tile_packet("l2", 2, 2, 1, TILE_CODEC_LZ4, &[8, 8]));
            room.handle_binary_frame(1, make_mask_packet("l1", MASK_FLAG_FULL_REPLACE | 0x04, 1024, 1024, &[128]));

            // Overfill op_log beyond MAX_OP_LOG_ENTRIES so op_log_floor > initial_snapshot_seq
            for i in 0..(MAX_OP_LOG_ENTRIES + 8) {
                room.handle_text_object(
                    1,
                    serde_json::json!({
                        "type": "LAYER_RENAME",
                        "layerId": "l2",
                        "newName": format!("Busy {}", i)
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                );
            }
            assert!(
                room.op_log_floor > initial_snapshot_seq,
                "expected op_log_floor ({}) > initial_snapshot_seq ({})",
                room.op_log_floor,
                initial_snapshot_seq
            );
        }

        // Drain guest's outbound channel concurrently so run_client_sync_task never blocks
        let reader = tokio::spawn(async move {
            let mut frames = Vec::new();
            while let Some(frame) = rx_guest.recv().await {
                frames.push(frame);
            }
            frames
        });

        run_client_sync_task(state.clone(), 2, guest_tx, sync_plan).await;

        // Verify slow guest was NOT evicted and transitioned cleanly to live!
        {
            let mut room = state.room.lock().unwrap();
            let client = room
                .clients
                .get(&2)
                .expect("slow joining client must recover via delta resync instead of being evicted");
            assert!(client.live, "client must be live after delta resync recovery");
            assert!(!client.sync_in_progress);
            // Drop server-side sender so reader task terminates cleanly
            room.clients.remove(&2);
        }

        let frames = reader.await.unwrap();

        // Inspect frames after the initial snapshot: must include delta DOC_SYNC_RESPONSE + delta tiles/masks
        let mut doc_sync_count = 0usize;
        let mut saw_delta_doc_sync_with_l2 = false;
        let mut post_resync_tiles: Vec<(TileKey, u32)> = Vec::new();
        let mut post_resync_masks = 0usize;

        for frame in frames {
            match frame {
                OutboundFrame::Text(t) => {
                    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == "DOC_SYNC_RESPONSE" {
                        doc_sync_count += 1;
                        if doc_sync_count == 2 {
                            assert_eq!(v["isDeltaResync"], true);
                            let layers = v["layers"].as_array().unwrap();
                            saw_delta_doc_sync_with_l2 =
                                layers.iter().any(|l| l["id"].as_str() == Some("l2"));
                        }
                    }
                }
                OutboundFrame::Binary(b) if doc_sync_count >= 2 => {
                    if b[2] == CODE_TILE_DELTA {
                        let (key, ver, _) =
                            parse_tile_delta_header(&b[BINARY_HEADER_BYTES..]).unwrap();
                        post_resync_tiles.push((key, ver));
                    } else if b[2] == CODE_LAYER_MASK_DATA {
                        post_resync_masks += 1;
                    }
                }
                _ => {}
            }
        }

        assert_eq!(doc_sync_count, 2, "expected initial DOC_SYNC_RESPONSE plus 1 delta resync DOC_SYNC_RESPONSE");
        assert!(saw_delta_doc_sync_with_l2, "resync DOC_SYNC_RESPONSE must include newly added layer l2");
        assert_eq!(post_resync_masks, 1, "expected only the updated post-snapshot mask in delta resync");
        // Unmodified pre-snapshot tile (l1, 0, 0) must NOT be resent; updated (l1, 1, 0) v2 & new (l2, 2, 2) v1 MUST be sent
        assert_eq!(post_resync_tiles.len(), 2);
        assert!(post_resync_tiles.contains(&(TileKey { layer_id: "l1".into(), tile_x: 1, tile_y: 0 }, 2)));
        assert!(post_resync_tiles.contains(&(TileKey { layer_id: "l2".into(), tile_x: 2, tile_y: 2 }, 1)));
    }

    #[test]
    fn test_full_sync_prioritizes_visible_layers_and_center_outward_tiles() {
        let mut room = RoomState::new("PriorityRoom".to_string());
        let _rx_host = register_test_client(&mut room, 1);
        let _rx_guest = register_test_client(&mut room, 2);

        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        // 1024x1024 canvas => 4x4 grid of 256px tiles, canvas center at (512, 512)
        // Layer IDs intentionally chosen so hidden layers sort lexicographically BEFORE visible layers!
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "DOC_SYNC_RESPONSE",
                "targetPeerId": "__server__",
                "dimensions": { "width": 1024, "height": 1024 },
                "colorMode": "color",
                "layers": [
                    { "id": "a-hidden-top", "name": "Hidden Top", "type": "raster", "visible": false, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "hasMask": true },
                    { "id": "b-hidden-folder", "name": "Hidden Folder", "type": "folder", "visible": false, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null },
                    { "id": "c-child-hidden", "name": "Child In Hidden Folder", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": "b-hidden-folder" },
                    { "id": "z-vis-top", "name": "Visible Top Art", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null, "hasMask": true },
                    { "id": "y-vis-mid", "name": "Visible Mid Art", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null },
                    { "id": "layer-bg", "name": "Background", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );

        // Insert tiles across hidden and visible layers, including corner/edge/center tiles on z-vis-top
        room.handle_binary_frame(1, make_tile_packet("a-hidden-top", 1, 1, 1, TILE_CODEC_LZ4, &[1]));
        room.handle_binary_frame(1, make_tile_packet("c-child-hidden", 1, 1, 1, TILE_CODEC_LZ4, &[2]));
        room.handle_binary_frame(1, make_tile_packet("z-vis-top", 0, 0, 1, TILE_CODEC_LZ4, &[3])); // corner
        room.handle_binary_frame(1, make_tile_packet("z-vis-top", 3, 3, 1, TILE_CODEC_LZ4, &[4])); // corner
        room.handle_binary_frame(1, make_tile_packet("z-vis-top", 1, 0, 1, TILE_CODEC_LZ4, &[5])); // edge
        room.handle_binary_frame(1, make_tile_packet("z-vis-top", 1, 1, 1, TILE_CODEC_LZ4, &[6])); // center
        room.handle_binary_frame(1, make_tile_packet("y-vis-mid", 0, 0, 1, TILE_CODEC_LZ4, &[7]));
        room.handle_binary_frame(1, make_tile_packet("layer-bg", 1, 1, 1, TILE_CODEC_LZ4, &[8]));

        // Insert masks on hidden and visible layers
        room.handle_binary_frame(1, make_mask_packet("a-hidden-top", MASK_FLAG_FULL_REPLACE | 0x04, 1024, 1024, &[255]));
        room.handle_binary_frame(1, make_mask_packet("z-vis-top", MASK_FLAG_FULL_REPLACE | 0x04, 1024, 1024, &[255]));

        let plan = room.build_full_sync_plan(2, "guest-2", None, false, false);
        let SyncPlan::Full(snap) = plan else {
            panic!("expected Full sync plan");
        };

        let ordered_keys: Vec<TileKey> = snap
            .tiles
            .iter()
            .map(|pkt| parse_tile_delta_header(&pkt[BINARY_HEADER_BYTES..]).unwrap().0)
            .collect();

        // 1. All visible layers strictly before hidden layers (including child inside hidden folder)
        // 2. Visible layers in top-to-bottom stack order: z-vis-top -> y-vis-mid -> layer-bg
        // 3. Within z-vis-top: center (1,1) -> edge (1,0) -> corners (0,0), (3,3)
        let expected = vec![
            TileKey { layer_id: "z-vis-top".into(), tile_x: 1, tile_y: 1 },
            TileKey { layer_id: "z-vis-top".into(), tile_x: 1, tile_y: 0 },
            TileKey { layer_id: "z-vis-top".into(), tile_x: 0, tile_y: 0 },
            TileKey { layer_id: "z-vis-top".into(), tile_x: 3, tile_y: 3 },
            TileKey { layer_id: "y-vis-mid".into(), tile_x: 0, tile_y: 0 },
            TileKey { layer_id: "layer-bg".into(), tile_x: 1, tile_y: 1 },
            TileKey { layer_id: "a-hidden-top".into(), tile_x: 1, tile_y: 1 },
            TileKey { layer_id: "c-child-hidden".into(), tile_x: 1, tile_y: 1 },
        ];
        assert_eq!(ordered_keys, expected);

        // Masks also prioritize visible layer before hidden layer
        let ordered_mask_layers: Vec<String> = snap
            .masks
            .iter()
            .map(|pkt| parse_mask_data_header(&pkt[BINARY_HEADER_BYTES..]).unwrap().0)
            .collect();
        assert_eq!(ordered_mask_layers, vec!["z-vis-top", "a-hidden-top"]);
    }

    #[test]
    fn test_stateless_binary_parsing_extracts_vector_stroke_and_selective_undo() {
        let mut room = RoomState::new("VecRoom".to_string());
        let _rx_host = register_test_client(&mut room, 1);

        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "DOC_SYNC_RESPONSE",
                "targetPeerId": "__server__",
                "dimensions": { "width": 512, "height": 512 },
                "colorMode": "color",
                "layers": [
                    { "id": "vec-1", "name": "Vector", "type": "vector", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );

        // Malformed magic rejected before lock
        assert!(parse_incoming_binary_frame(vec![0u8; 20]).is_none());

        // CODE_STROKE_FINISH parsed outside lock extracts layerId and vectorStroke
        let finish_json = serde_json::json!({
            "strokeId": "vs-1",
            "peerId": "host-1",
            "layerId": "vec-1",
            "vectorStroke": { "id": "vs-1", "points": [{ "x": 10, "y": 20 }] }
        })
        .to_string();
        let finish_pkt = make_simple_binary_packet(CODE_STROKE_FINISH, finish_json.as_bytes());
        let parsed_finish = parse_incoming_binary_frame(finish_pkt).expect("valid stroke finish");
        room.apply_binary_frame(1, parsed_finish);

        let state = &room.doc.layers[0]["vectorStrokes"];
        assert_eq!(state["nextVecNum"].as_u64(), Some(2));
        assert_eq!(state["order"].as_array().unwrap().len(), 1);
        assert_eq!(state["strokes"]["1"]["id"], "vs-1");

        // CODE_SELECTIVE_UNDO hard-deletes from strokes + order without reusing nextVecNum
        let undo_json = serde_json::json!({
            "strokeId": "vs-1",
            "peerId": "host-1",
            "lamport": 2
        })
        .to_string();
        let undo_pkt = make_simple_binary_packet(CODE_SELECTIVE_UNDO, undo_json.as_bytes());
        let parsed_undo = parse_incoming_binary_frame(undo_pkt).expect("valid selective undo");
        room.apply_binary_frame(1, parsed_undo);

        let state_after = &room.doc.layers[0]["vectorStrokes"];
        assert!(state_after["strokes"].as_object().unwrap().is_empty());
        assert!(state_after["order"].as_array().unwrap().is_empty());
        assert_eq!(state_after["nextVecNum"].as_u64(), Some(2));
    }

    /// Phase 3 parity: STROKE_START carrying a `symmetryRuler` is relayed byte-for-byte (the
    /// ruler reaches the peer), and a cancelled STROKE_FINISH (`cancelled: true`,
    /// `expectedTileCount: 0`) is relayed but never stores its vector stroke on the server.
    #[test]
    fn test_stroke_start_symmetry_ruler_and_cancelled_stroke_finish_parity() {
        let mut room = RoomState::new("SymRoom".to_string());
        let mut rx_host = register_test_client(&mut room, 1);
        let _rx_guest = register_test_client(&mut room, 2);
        for (cid, peer) in [
            (1usize, serde_json::json!({ "id": "host-1", "name": "Host", "color": "#fff", "isHost": true })),
            (2usize, serde_json::json!({ "id": "guest-1", "name": "Guest", "color": "#0ff" })),
        ] {
            room.handle_text_object(
                cid,
                serde_json::json!({ "type": "JOIN_REQUEST", "peer": peer })
                    .as_object()
                    .unwrap()
                    .clone(),
            );
        }
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "DOC_SYNC_RESPONSE",
                "targetPeerId": "__server__",
                "dimensions": { "width": 512, "height": 512 },
                "colorMode": "color",
                "layers": [
                    { "id": "vec-1", "name": "Vector", "type": "vector", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null },
                    { "id": "ras-1", "name": "Raster", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        while rx_host.try_recv().is_ok() {}

        let next_binary = |rx: &mut mpsc::Receiver<OutboundFrame>, code: u8| -> Option<Vec<u8>> {
            while let Ok(frame) = rx.try_recv() {
                if let OutboundFrame::Binary(b) = frame {
                    if b.len() >= BINARY_HEADER_BYTES && b[2] == code {
                        return Some(b.to_vec());
                    }
                }
            }
            None
        };

        // 1. Guest STROKE_START with a symmetry ruler: relayed to the host with the ruler intact.
        let start_json = serde_json::json!({
            "strokeId": "sym-1",
            "peerId": "guest-1",
            "layerId": "ras-1",
            "tool": "brush",
            "brushSettings": { "size": 8, "opacity": 1, "color": "#000000" },
            "startPoint": { "x": 10, "y": 20, "pressure": 0.5, "width": 8 },
            "symmetryRuler": { "enabled": true, "centerX": 256, "centerY": 256, "angle": 0, "segments": 2, "mirror": true }
        })
        .to_string();
        let start_pkt = make_simple_binary_packet(CODE_STROKE_START, start_json.as_bytes());
        room.handle_binary_frame(2, start_pkt);
        let relayed_start =
            next_binary(&mut rx_host, CODE_STROKE_START).expect("STROKE_START relayed to host");
        assert_eq!(&relayed_start[BINARY_HEADER_BYTES..], start_json.as_bytes());
        let relayed_val: serde_json::Value =
            serde_json::from_slice(&relayed_start[BINARY_HEADER_BYTES..]).unwrap();
        assert_eq!(relayed_val["symmetryRuler"]["segments"], 2);
        assert_eq!(relayed_val["symmetryRuler"]["mirror"], true);

        // 2. Cancelled STROKE_FINISH on the vector layer: relayed, vector stroke NOT stored.
        let finish_json = serde_json::json!({
            "strokeId": "vs-cancel",
            "peerId": "guest-1",
            "layerId": "vec-1",
            "cancelled": true,
            "expectedTileCount": 0,
            "vectorStroke": { "id": "vs-cancel", "points": [{ "x": 1, "y": 2 }] }
        })
        .to_string();
        let finish_pkt = make_simple_binary_packet(CODE_STROKE_FINISH, finish_json.as_bytes());
        room.handle_binary_frame(2, finish_pkt);
        let relayed_finish =
            next_binary(&mut rx_host, CODE_STROKE_FINISH).expect("STROKE_FINISH relayed to host");
        let finish_val: serde_json::Value =
            serde_json::from_slice(&relayed_finish[BINARY_HEADER_BYTES..]).unwrap();
        assert_eq!(finish_val["cancelled"], true);
        assert_eq!(finish_val["expectedTileCount"], 0);
        let vec_layer = room
            .doc
            .layers
            .iter()
            .find(|l| l["id"] == "vec-1")
            .expect("vector layer");
        let stored = vec_layer
            .get("vectorStrokes")
            .and_then(|v| v.get("strokes"))
            .and_then(|v| v.as_object())
            .map_or(0, |m| m.len());
        assert_eq!(stored, 0, "cancelled stroke must not be stored");

        // 3. The same stroke NOT cancelled is stored (control).
        let ok_json = serde_json::json!({
            "strokeId": "vs-ok",
            "peerId": "guest-1",
            "layerId": "vec-1",
            "vectorStroke": { "id": "vs-ok", "points": [{ "x": 1, "y": 2 }] }
        })
        .to_string();
        room.handle_binary_frame(2, make_simple_binary_packet(CODE_STROKE_FINISH, ok_json.as_bytes()));
        let vec_layer = room.doc.layers.iter().find(|l| l.get("id").and_then(|v| v.as_str()) == Some("vec-1")).unwrap();
        assert_eq!(
            vec_layer
                .get("vectorStrokes")
                .and_then(|v| v.get("strokes"))
                .and_then(|v| v.as_object())
                .map_or(0, |m| m.len()),
            1
        );
    }

    #[tokio::test]
    async fn test_resync_retry_limit_evicts_perpetually_stalled_client() {
        let state = make_test_app_state();
        // Capacity-1 channel lets us deterministically pause run_client_sync_task mid-transfer
        let (guest_tx, mut rx_guest) = mpsc::channel::<OutboundFrame>(1);
        let guest_kick = Arc::new(Notify::new());

        let sync_plan = {
            let mut room = state.room.lock().unwrap();
            let _rx_host = register_test_client(&mut room, 1);

            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 512, "height": 512 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 0, 1, TILE_CODEC_LZ4, &[1, 2]));
            room.handle_binary_frame(1, make_tile_packet("l1", 1, 0, 1, TILE_CODEC_LZ4, &[3, 4]));
            room.clients.insert(
                2,
                ClientHandle {
                    tx: guest_tx.clone(),
                    kick: Arc::clone(&guest_kick),
                    live: false,
                    sync_in_progress: true,
                },
            );
            room.build_full_sync_plan(2, "stalled-guest", None, false, false)
        };

        let sync_handle = tokio::spawn(run_client_sync_task(
            state.clone(),
            2,
            guest_tx,
            sync_plan,
        ));

        let advance_floor_past_current = |ver: u32| {
            let mut room = state.room.lock().unwrap();
            // Re-seeding doc via host advances op_log_floor to the new room.seq cleanly,
            // then updating both tiles ensures each delta resync emits 2 tiles (keeping capacity-1 paused).
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 512, "height": 512 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_binary_frame(1, make_tile_packet("l1", 0, 0, ver, TILE_CODEC_LZ4, &[ver as u8; 8]));
            room.handle_binary_frame(1, make_tile_packet("l1", 1, 0, ver, TILE_CODEC_LZ4, &[ver as u8; 8]));
        };

        // Pass 0 (initial snapshot): receive doc0 while task cannot yet finish sending tile2 on cap-1 channel
        let OutboundFrame::Text(doc0) = rx_guest.recv().await.unwrap() else { panic!("expected initial DOC_SYNC_RESPONSE") };
        assert_eq!(serde_json::from_str::<serde_json::Value>(&doc0).unwrap()["type"], "DOC_SYNC_RESPONSE");
        advance_floor_past_current(2);
        let OutboundFrame::Binary(_) = rx_guest.recv().await.unwrap() else { panic!("expected initial tile 1") };
        let OutboundFrame::Binary(_) = rx_guest.recv().await.unwrap() else { panic!("expected initial tile 2") };

        // Resync #1: receive delta doc1 while task is still blocked before completing tile 2
        let OutboundFrame::Text(doc1) = rx_guest.recv().await.unwrap() else { panic!("expected resync #1 DOC_SYNC_RESPONSE") };
        let j1: serde_json::Value = serde_json::from_str(&doc1).unwrap();
        assert_eq!(j1["type"], "DOC_SYNC_RESPONSE");
        assert_eq!(j1["isDeltaResync"], true);
        advance_floor_past_current(3);
        let OutboundFrame::Binary(_) = rx_guest.recv().await.unwrap() else { panic!("expected resync #1 tile 1") };
        let OutboundFrame::Binary(_) = rx_guest.recv().await.unwrap() else { panic!("expected resync #1 tile 2") };

        // Resync #2 (final allowed retry): receive delta doc2, advance floor a 3rd time -> exceeds MAX_SYNC_RESYNC_RETRIES -> evicted!
        let OutboundFrame::Text(doc2) = rx_guest.recv().await.unwrap() else { panic!("expected resync #2 DOC_SYNC_RESPONSE") };
        let j2: serde_json::Value = serde_json::from_str(&doc2).unwrap();
        assert_eq!(j2["type"], "DOC_SYNC_RESPONSE");
        assert_eq!(j2["isDeltaResync"], true);
        advance_floor_past_current(4);
        let OutboundFrame::Binary(_) = rx_guest.recv().await.unwrap() else { panic!("expected resync #2 tile 1") };
        let OutboundFrame::Binary(_) = rx_guest.recv().await.unwrap() else { panic!("expected resync #2 tile 2") };

        sync_handle.await.unwrap();
        assert!(
            !state.room.lock().unwrap().clients.contains_key(&2),
            "perpetually stalled client exceeding MAX_SYNC_RESYNC_RETRIES must be evicted"
        );
    }

    fn make_tile_packet_with_format(
        layer_id: &str,
        tx: i32,
        ty: i32,
        version: u32,
        format_code: u8,
        codec: u8,
        data: &[u8],
    ) -> Vec<u8> {
        let lid = layer_id.as_bytes();
        let payload_len = 2 + lid.len() + 14 + data.len();
        let mut pkt = Vec::with_capacity(BINARY_HEADER_BYTES + payload_len);
        pkt.push(BINARY_MAGIC_0);
        pkt.push(BINARY_MAGIC_1);
        pkt.push(CODE_TILE_DELTA);
        pkt.extend_from_slice(&0u32.to_le_bytes());
        pkt.extend_from_slice(&(payload_len as u32).to_le_bytes());
        pkt.extend_from_slice(&(lid.len() as u16).to_le_bytes());
        pkt.extend_from_slice(lid);
        pkt.extend_from_slice(&tx.to_le_bytes());
        pkt.extend_from_slice(&ty.to_le_bytes());
        pkt.push(format_code);
        pkt.extend_from_slice(&version.to_le_bytes());
        pkt.push(codec);
        pkt.extend_from_slice(data);
        pkt
    }

    #[tokio::test]
    async fn test_tile_codec_solid_validation_and_late_joiner_snapshot() {
        let state = AppState {
            app_handle: None,
            room_name: "SolidRoom".to_string(),
            room_token: Arc::new("tok".to_string()),
            local_ip: "127.0.0.1".to_string(),
            port: 0,
            tunnel_origin: Arc::new(std::sync::RwLock::new(None)),
            room: Arc::new(std::sync::Mutex::new(RoomState::new("SolidRoom".to_string()))),
            client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
            connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
                CONNECT_BURST,
                CONNECT_REFILL_PER_SEC,
            ))),
        };

        let (guest_tx, mut rx_guest) = mpsc::channel::<OutboundFrame>(64);
        let guest_kick = Arc::new(Notify::new());

        let sync_plan = {
            let mut room = state.room.lock().unwrap();
            let _rx_host = register_test_client(&mut room, 1);
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 512, "height": 512 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "l-rgba", "name": "RGBA", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null },
                        { "id": "l-gray", "name": "Gray", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null },
                        { "id": "l-mono", "name": "Mono", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );

            // Valid SOLID tiles across 32-bit, 8-bit, and 1-bit formats
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l-rgba", 0, 0, 1, 4, TILE_CODEC_SOLID, &[10, 20, 30, 255]),
            );
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l-gray", 0, 0, 1, 2, TILE_CODEC_SOLID, &[128]),
            );
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l-mono", 0, 0, 1, 1, TILE_CODEC_SOLID, &[0xff]),
            );
            let seq_after_valid = room.seq;
            assert_eq!(room.tiles.len(), 3);

            // Malformed SOLID tiles MUST be strictly rejected without advancing seq
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l-rgba", 1, 0, 1, 4, TILE_CODEC_SOLID, &[10, 20, 30]), // 3B instead of 4B
            );
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l-gray", 1, 0, 1, 2, TILE_CODEC_SOLID, &[1, 2]), // 2B instead of 1B
            );
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l-mono", 1, 0, 1, 1, TILE_CODEC_SOLID, &[0xaa]), // non-uniform 1-bit byte
            );
            assert_eq!(room.seq, seq_after_valid, "malformed SOLID packets must not advance seq");
            assert_eq!(room.tiles.len(), 3, "malformed SOLID packets must not be stored");

            room.clients.insert(
                2,
                ClientHandle {
                    tx: guest_tx.clone(),
                    kick: Arc::clone(&guest_kick),
                    live: false,
                    sync_in_progress: true,
                },
            );
            room.build_full_sync_plan(2, "late-guest", None, false, false)
        };

        run_client_sync_task(state.clone(), 2, guest_tx, sync_plan).await;

        let mut solid_tiles = 0usize;
        while let Ok(frame) = rx_guest.try_recv() {
            if let OutboundFrame::Binary(bin) = frame {
                if bin[2] == CODE_TILE_DELTA {
                    let (_, _, codec) = parse_tile_delta_header(&bin[BINARY_HEADER_BYTES..]).unwrap();
                    assert_eq!(codec, TILE_CODEC_SOLID);
                    solid_tiles += 1;
                }
            }
        }
        assert_eq!(solid_tiles, 3, "late joiner must receive all 3 valid SOLID tiles");
    }

    #[tokio::test]
    async fn test_tile_codec_subrect_composition_and_orphan_rejection() {
        let state = AppState {
            app_handle: None,
            room_name: "SubRectRoom".to_string(),
            room_token: Arc::new("tok".to_string()),
            local_ip: "127.0.0.1".to_string(),
            port: 0,
            tunnel_origin: Arc::new(std::sync::RwLock::new(None)),
            room: Arc::new(std::sync::Mutex::new(RoomState::new("SubRectRoom".to_string()))),
            client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
            connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
                CONNECT_BURST,
                CONNECT_REFILL_PER_SEC,
            ))),
        };

        let make_subrect_payload = |rx: u8, ry: u8, rw: u16, rh: u16, raw: &[u8]| -> Vec<u8> {
            let compressed = lz4_flex::block::compress(raw);
            let mut body = Vec::with_capacity(6 + compressed.len());
            body.push(rx);
            body.push(ry);
            body.extend_from_slice(&rw.to_le_bytes());
            body.extend_from_slice(&rh.to_le_bytes());
            body.extend_from_slice(&compressed);
            body
        };

        let (late_tx, mut rx_late) = mpsc::channel::<OutboundFrame>(64);
        let late_kick = Arc::new(Notify::new());

        let (mut rx_live_peer, sync_plan) = {
            let mut room = state.room.lock().unwrap();
            let _rx_host = register_test_client(&mut room, 1);
            let rx_live = register_test_client(&mut room, 2);

            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                2,
                serde_json::json!({
                    "type": "JOIN_REQUEST",
                    "peer": { "id": "peer-live", "name": "Live", "color": "#0f0" }
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            room.handle_text_object(
                1,
                serde_json::json!({
                    "type": "DOC_SYNC_RESPONSE",
                    "targetPeerId": "__server__",
                    "dimensions": { "width": 512, "height": 512 },
                    "colorMode": "color",
                    "layers": [
                        { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            );

            // 1. Orphaned SUBRECT_LZ4 before any base tile exists MUST be rejected
            let orphan_raw = vec![0xeeu8; 8 * 8 * 4];
            let orphan_body = make_subrect_payload(10, 10, 8, 8, &orphan_raw);
            let seq_before_orphan = room.seq;
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l1", 0, 0, 1, 4, TILE_CODEC_SUBRECT_LZ4, &orphan_body),
            );
            assert_eq!(room.seq, seq_before_orphan, "orphaned sub-rect must be rejected");
            assert!(room.tiles.is_empty());

            // 2. Seed base SOLID tile at (0,0) with RGBA=(10, 20, 30, 255)
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l1", 0, 0, 1, 4, TILE_CODEC_SOLID, &[10, 20, 30, 255]),
            );
            let seq_after_base = room.seq;

            // 3. Out-of-bounds sub-rect (rx=250, rw=16 -> 266 > 256) & misaligned 1-bit sub-rect rejected
            let oob_body = make_subrect_payload(250, 0, 16, 4, &vec![255u8; 16 * 4 * 4]);
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l1", 0, 0, 2, 4, TILE_CODEC_SUBRECT_LZ4, &oob_body),
            );
            assert_eq!(room.seq, seq_after_base, "out-of-bounds sub-rect must be rejected");

            // 4. Valid 4x4 sub-rect patch at (8, 12) painting RGBA=(200, 100, 50, 255)
            let mut patch_rgba = Vec::with_capacity(4 * 4 * 4);
            for _ in 0..16 {
                patch_rgba.extend_from_slice(&[200, 100, 50, 255]);
            }
            let valid_body = make_subrect_payload(8, 12, 4, 4, &patch_rgba);
            room.handle_binary_frame(
                1,
                make_tile_packet_with_format("l1", 0, 0, 2, 4, TILE_CODEC_SUBRECT_LZ4, &valid_body),
            );
            assert_eq!(room.seq, seq_after_base + 1);

            // Verify server tile store holds a SELF-CONTAINED full tile (NEVER SUBRECT_LZ4!)
            let key = TileKey { layer_id: "l1".to_string(), tile_x: 0, tile_y: 0 };
            let stored = room.tiles.get(&key).expect("composed tile stored");
            let (_, stored_ver, stored_codec) =
                parse_tile_delta_header(&stored[BINARY_HEADER_BYTES..]).unwrap();
            assert_eq!(stored_ver, 2);
            assert_ne!(stored_codec, TILE_CODEC_SUBRECT_LZ4);

            // Decompress stored full tile & verify exact pixel composition
            let lid_len = u16::from_le_bytes([stored[11], stored[12]]) as usize;
            let body_off = 13 + lid_len + 14;
            let full_pixels = match stored_codec {
                TILE_CODEC_LZ4 => lz4_flex::block::decompress(&stored[body_off..], 256 * 256 * 4).unwrap(),
                TILE_CODEC_RAW => stored[body_off..].to_vec(),
                other => panic!("unexpected stored codec {}", other),
            };
            // Outside patch (0, 0) stays original solid base
            assert_eq!(&full_pixels[0..4], &[10, 20, 30, 255]);
            // Inside patch (8, 12) has exact patched pixel
            let patched_idx = (12 * 256 + 8) * 4;
            assert_eq!(&full_pixels[patched_idx..patched_idx + 4], &[200, 100, 50, 255]);

            // Verify op_log also holds self-contained full tile, NEVER sub-rect
            let last_op = room.op_log.back().unwrap();
            if let OpPayload::Binary(op_bin) = &last_op.payload {
                let (_, _, op_codec) =
                    parse_tile_delta_header(&op_bin[BINARY_HEADER_BYTES..]).unwrap();
                assert_ne!(op_codec, TILE_CODEC_SUBRECT_LZ4);
            } else {
                panic!("expected binary op_log entry");
            }

            // Register late joiner to verify snapshot delivers composed full tile
            room.clients.insert(
                3,
                ClientHandle {
                    tx: late_tx.clone(),
                    kick: Arc::clone(&late_kick),
                    live: false,
                    sync_in_progress: true,
                },
            );
            let plan = room.build_full_sync_plan(3, "late-joiner", None, false, false);
            (rx_live, plan)
        };

        // Live peer received base SOLID tile followed by compact SUBRECT_LZ4 wire patch
        let mut live_codecs = Vec::new();
        while let Ok(frame) = rx_live_peer.try_recv() {
            if let OutboundFrame::Binary(bin) = frame {
                if bin[2] == CODE_TILE_DELTA {
                    let (_, _, codec) = parse_tile_delta_header(&bin[BINARY_HEADER_BYTES..]).unwrap();
                    live_codecs.push(codec);
                }
            }
        }
        assert_eq!(live_codecs, vec![TILE_CODEC_SOLID, TILE_CODEC_SUBRECT_LZ4]);

        // Late joiner receives complete self-contained tile (NEVER orphaned sub-rect!)
        run_client_sync_task(state.clone(), 3, late_tx, sync_plan).await;
        let mut late_codecs = Vec::new();
        while let Ok(frame) = rx_late.try_recv() {
            if let OutboundFrame::Binary(bin) = frame {
                if bin[2] == CODE_TILE_DELTA {
                    let (_, ver, codec) = parse_tile_delta_header(&bin[BINARY_HEADER_BYTES..]).unwrap();
                    assert_eq!(ver, 2);
                    assert_ne!(codec, TILE_CODEC_SUBRECT_LZ4);
                    late_codecs.push(codec);
                }
            }
        }
        assert_eq!(late_codecs.len(), 1);
    }

    #[test]
    fn test_brush_profile_cache_and_slim_stroke_start_layer_lock() {
        let mut room = RoomState::new("ProfileRoom".to_string());
        let mut rx_host = register_test_client(&mut room, 1);
        let mut rx_guest = register_test_client(&mut room, 2);

        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            2,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "guest-1", "name": "Guest", "color": "#0ff" }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "DOC_SYNC_RESPONSE",
                "targetPeerId": "__server__",
                "dimensions": { "width": 512, "height": 512 },
                "colorMode": "color",
                "layers": [
                    {
                        "id": "layer-locked",
                        "name": "Locked",
                        "type": "raster",
                        "visible": true,
                        "opacity": 1.0,
                        "blendMode": "normal",
                        "locked": false,
                        "ownerPeerId": "host-1",
                        "reservedByPeerId": "host-1",
                        "parentId": null
                    }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        // Drain setup frames
        while rx_host.try_recv().is_ok() {}
        while rx_guest.try_recv().is_ok() {}

        // 1. Host sends full JSON STROKE_START carrying brushProfileHash -> server caches profile
        let hash = "0123456789abcdef0123456789abcdef";
        let full_start_json = serde_json::json!({
            "strokeId": "s-1",
            "peerId": "host-1",
            "peerName": "Host",
            "peerColor": "#fff",
            "layerId": "layer-locked",
            "tool": "brush",
            "brushProfileHash": hash,
            "brushSettings": { "size": 12, "opacity": 1, "color": "#000000" },
            "startPoint": { "x": 10, "y": 20, "pressure": 0.5, "width": 12 }
        })
        .to_string();
        let mut full_pkt = Vec::with_capacity(BINARY_HEADER_BYTES + full_start_json.len());
        full_pkt.extend_from_slice(&[BINARY_MAGIC_0, BINARY_MAGIC_1, CODE_STROKE_START]);
        full_pkt.extend_from_slice(&0u32.to_le_bytes());
        full_pkt.extend_from_slice(&(full_start_json.len() as u32).to_le_bytes());
        full_pkt.extend_from_slice(full_start_json.as_bytes());
        room.handle_binary_frame(1, full_pkt);
        assert!(room.brush_profiles.get(hash).is_some());
        while rx_guest.try_recv().is_ok() {}

        // 2. Guest requests profile via CODE_BRUSH_PROFILE_REQUEST -> unicast reply from cache (host NOT spammed)
        let req_json = serde_json::json!({ "hash": hash, "senderId": "guest-1" }).to_string();
        let mut req_pkt = Vec::with_capacity(BINARY_HEADER_BYTES + req_json.len());
        req_pkt.extend_from_slice(&[BINARY_MAGIC_0, BINARY_MAGIC_1, CODE_BRUSH_PROFILE_REQUEST]);
        req_pkt.extend_from_slice(&0u32.to_le_bytes());
        req_pkt.extend_from_slice(&(req_json.len() as u32).to_le_bytes());
        req_pkt.extend_from_slice(req_json.as_bytes());
        room.handle_binary_frame(2, req_pkt);

        let OutboundFrame::Binary(profile_reply) = rx_guest.try_recv().unwrap() else {
            panic!("expected unicast CODE_BRUSH_PROFILE_DATA reply");
        };
        assert_eq!(profile_reply[2], CODE_BRUSH_PROFILE_DATA);
        assert_eq!(profile_reply[11], 32);
        assert_eq!(&profile_reply[12..44], hash.as_bytes());
        assert!(rx_host.try_recv().is_err(), "host must not be flooded on server cache hit");

        // 3. Guest attempts slim binary STROKE_START v2 on host's locked layer -> LAYER_LOCKED ACCESS_DENIED
        let lid = b"layer-locked";
        let mut slim_payload = vec![0u8; 20 + lid.len() + 20];
        slim_payload[0] = STROKE_START_BINARY_VERSION;
        slim_payload[1] = 0; // flags
        // bytes 2..18 = 16-byte hash, byte 18 = toolCode, byte 19 = layerIdLen
        slim_payload[19] = lid.len() as u8;
        slim_payload[20..20 + lid.len()].copy_from_slice(lid);
        let mut slim_pkt = Vec::with_capacity(BINARY_HEADER_BYTES + slim_payload.len());
        slim_pkt.extend_from_slice(&[BINARY_MAGIC_0, BINARY_MAGIC_1, CODE_STROKE_START]);
        slim_pkt.extend_from_slice(&0u32.to_le_bytes());
        slim_pkt.extend_from_slice(&(slim_payload.len() as u32).to_le_bytes());
        slim_pkt.extend_from_slice(&slim_payload);

        room.handle_binary_frame(2, slim_pkt);
        let OutboundFrame::Text(denied) = rx_guest.try_recv().unwrap() else {
            panic!("expected ACCESS_DENIED for locked layer on slim STROKE_START v2");
        };
        let v: serde_json::Value = serde_json::from_str(&denied).unwrap();
        assert_eq!(v["type"], "ACCESS_DENIED");
        assert_eq!(v["code"], "LAYER_LOCKED");
        assert!(rx_host.try_recv().is_err(), "blocked slim STROKE_START must not relay to host");
    }

    #[test]
    fn test_ping_pong_chunk_v2_and_consistency_audit_resync() {
        let mut room = RoomState::new("AuditRoom".to_string());
        let mut rx_host = register_test_client(&mut room, 1);
        let mut rx_guest = register_test_client(&mut room, 2);
        let mut rx_viewer = register_test_client(&mut room, 3);

        // Pre-join CODE_PING works immediately without advancing seq or broadcasting
        let mut ping_pkt = Vec::with_capacity(BINARY_HEADER_BYTES + PING_PAYLOAD_BYTES);
        ping_pkt.extend_from_slice(&[BINARY_MAGIC_0, BINARY_MAGIC_1, CODE_PING]);
        ping_pkt.extend_from_slice(&0u32.to_le_bytes());
        ping_pkt.extend_from_slice(&(PING_PAYLOAD_BYTES as u32).to_le_bytes());
        ping_pkt.extend_from_slice(&42u32.to_le_bytes());
        ping_pkt.extend_from_slice(&12345.5f64.to_le_bytes());
        room.handle_binary_frame(2, ping_pkt);
        assert_eq!(room.seq, 0, "CODE_PING must never advance seq");
        let OutboundFrame::Binary(pong) = rx_guest.try_recv().unwrap() else {
            panic!("expected immediate CODE_PONG echo");
        };
        assert_eq!(pong[2], CODE_PONG);
        assert_eq!(&pong[11..23], &[42, 0, 0, 0, 0, 0, 0, 0, 192, 28, 200, 64]);
        assert!(rx_host.try_recv().is_err());

        // Join host, editor guest, and viewer
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "host-1", "name": "Host", "color": "#fff", "isHost": true }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            2,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "guest-1", "name": "Guest", "color": "#0f0" }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            3,
            serde_json::json!({
                "type": "JOIN_REQUEST",
                "peer": { "id": "viewer-1", "name": "Viewer", "color": "#00f" }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "PEER_ROLE_UPDATE",
                "targetPeerId": "viewer-1",
                "role": "viewer"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_text_object(
            1,
            serde_json::json!({
                "type": "DOC_SYNC_RESPONSE",
                "targetPeerId": "__server__",
                "dimensions": { "width": 512, "height": 512 },
                "colorMode": "color",
                "layers": [
                    { "id": "l1", "name": "Layer 1", "type": "raster", "visible": true, "opacity": 1.0, "blendMode": "normal", "locked": false, "parentId": null }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        room.handle_binary_frame(
            1,
            make_tile_packet_with_format("l1", 0, 0, 5, 4, TILE_CODEC_SOLID, &[1, 2, 3, 255]),
        );
        let stored_tile_seq = room.seq;
        while rx_host.try_recv().is_ok() {}
        while rx_guest.try_recv().is_ok() {}
        while rx_viewer.try_recv().is_ok() {}

        // CODE_STROKE_CHUNK_V2 relayed for editor, blocked for viewer
        let mut chunk_v2 = Vec::with_capacity(BINARY_HEADER_BYTES + 12);
        chunk_v2.extend_from_slice(&[BINARY_MAGIC_0, BINARY_MAGIC_1, CODE_STROKE_CHUNK_V2]);
        chunk_v2.extend_from_slice(&0u32.to_le_bytes());
        chunk_v2.extend_from_slice(&12u32.to_le_bytes());
        chunk_v2.extend_from_slice(&[1, b's', 1, b'p', 1, 0, 0x02, 0, 0, 0, 0, 0]);
        room.handle_binary_frame(2, chunk_v2.clone());
        let OutboundFrame::Binary(relayed) = rx_host.try_recv().unwrap() else {
            panic!("expected relayed CODE_STROKE_CHUNK_V2");
        };
        assert_eq!(relayed[2], CODE_STROKE_CHUNK_V2);
        while rx_viewer.try_recv().is_ok() {}

        // Viewer CODE_STROKE_CHUNK_V2 is silently dropped (never relayed to host/editors)
        let seq_before_viewer_chunk = room.seq;
        room.handle_binary_frame(3, chunk_v2);
        assert_eq!(room.seq, seq_before_viewer_chunk);
        assert!(rx_host.try_recv().is_err(), "viewer CODE_STROKE_CHUNK_V2 must not relay");
        assert!(rx_guest.try_recv().is_err(), "viewer CODE_STROKE_CHUNK_V2 must not relay");

        // STATE_CHECKSUM_AUDIT allowed from Host only, ignored from Guest
        let audit_obj = serde_json::json!({
            "type": "STATE_CHECKSUM_AUDIT",
            "auditSeq": room.seq,
            "docHash": 123456u32,
            "layers": [{ "layerId": "l1", "hash": 789u32, "tileCount": 1 }]
        })
        .as_object()
        .unwrap()
        .clone();
        room.handle_text_object(2, audit_obj.clone());
        assert!(rx_host.try_recv().is_err(), "non-host audit must be ignored");
        room.handle_text_object(1, audit_obj);
        let OutboundFrame::Text(audit_rx) = rx_guest.try_recv().unwrap() else {
            panic!("expected host STATE_CHECKSUM_AUDIT broadcast");
        };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&audit_rx).unwrap()["type"],
            "STATE_CHECKSUM_AUDIT"
        );
        while rx_viewer.try_recv().is_ok() {}

        // TILE_RESYNC_REQUEST returns existing stored tile + empty tombstone for missing phantom tile
        room.handle_text_object(
            2,
            serde_json::json!({
                "type": "TILE_RESYNC_REQUEST",
                "tileKeys": ["l1:0:0", "l1:9:9"]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        let OutboundFrame::Binary(resync_1) = rx_guest.try_recv().unwrap() else {
            panic!("expected stored tile resync");
        };
        let (k1, v1, c1) = parse_tile_delta_header(&resync_1[BINARY_HEADER_BYTES..]).unwrap();
        assert_eq!(k1, TileKey { layer_id: "l1".into(), tile_x: 0, tile_y: 0 });
        assert_eq!(v1, 5);
        assert_eq!(c1, TILE_CODEC_SOLID);

        let OutboundFrame::Binary(resync_2) = rx_guest.try_recv().unwrap() else {
            panic!("expected empty tombstone resync for missing tile");
        };
        let (k2, _, c2) = parse_tile_delta_header(&resync_2[BINARY_HEADER_BYTES..]).unwrap();
        assert_eq!(k2, TileKey { layer_id: "l1".into(), tile_x: 9, tile_y: 9 });
        assert_eq!(c2, TILE_CODEC_EMPTY);
        assert!(rx_host.try_recv().is_err(), "TILE_RESYNC_REQUEST must reply unicast only");

        // Resync frames carry a FRESH seq: the guest's ordering gate already accepted the tile's
        // original seq, so re-sending the stored frame verbatim would be dropped as stale.
        let frame_seq = |f: &[u8]| u64::from(u32::from_le_bytes([f[3], f[4], f[5], f[6]]));
        assert!(
            frame_seq(&resync_1) > stored_tile_seq,
            "stored-tile resync must not reuse the original seq"
        );
        assert!(frame_seq(&resync_2) > frame_seq(&resync_1));
        // The original packet / phantom state is untouched (resync is a read-only unicast).
        let seq_after_tile_resync = room.seq;

        // Whole-layer resync: the stored tile plus EMPTY tombstones for every other grid tile of
        // the 512x512 (2x2) document, so a guest's phantom tiles anywhere on the layer are cleared.
        room.handle_text_object(
            2,
            serde_json::json!({ "type": "TILE_RESYNC_REQUEST", "layerIds": ["l1"] })
                .as_object()
                .unwrap()
                .clone(),
        );
        let mut got: Vec<((i32, i32), u8, u64)> = Vec::new();
        while let Ok(frame) = rx_guest.try_recv() {
            let OutboundFrame::Binary(f) = frame else { continue };
            let (k, _, c) = parse_tile_delta_header(&f[BINARY_HEADER_BYTES..]).unwrap();
            assert_eq!(k.layer_id, "l1");
            got.push(((k.tile_x, k.tile_y), c, frame_seq(&f)));
        }
        got.sort_by_key(|g| g.0);
        let coords: Vec<(i32, i32)> = got.iter().map(|g| g.0).collect();
        assert_eq!(coords, vec![(0, 0), (0, 1), (1, 0), (1, 1)]);
        for (coord, codec, seq) in &got {
            let expected = if *coord == (0, 0) { TILE_CODEC_SOLID } else { TILE_CODEC_EMPTY };
            assert_eq!(*codec, expected, "tile {coord:?}");
            assert!(*seq > seq_after_tile_resync, "fresh seq for {coord:?}");
        }
        assert!(rx_host.try_recv().is_err(), "layer resync must reply unicast only");
    }

    #[tokio::test]
    async fn test_http_tunnel_serves_app_redirect_launcher_and_never_leaks_token() {
        let state = AppState {
            app_handle: None,
            room_name: "Atelier Room".to_string(),
            room_token: Arc::new("super_secret_server_token".to_string()),
            local_ip: "192.168.1.5".to_string(),
            port: 30303,
            tunnel_origin: Arc::new(std::sync::RwLock::new(Some(
                "https://calm-brush.trycloudflare.com".to_string(),
            ))),
            room: Arc::new(std::sync::Mutex::new(RoomState::new("Atelier Room".to_string()))),
            client_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CLIENTS)),
            connect_limiter: Arc::new(std::sync::Mutex::new(TokenBucket::new(
                CONNECT_BURST,
                CONNECT_REFILL_PER_SEC,
            ))),
        };
        let router = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        async fn send_raw_get(addr: SocketAddr, req: &str) -> String {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            stream.read_to_end(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        }

        // 1. Cloudflare tunnel invite with room + token -> deep-link launcher with https protocol
        let resp = send_raw_get(
            addr,
            "GET /?room=My%20Studio&token=tok_abc HTTP/1.1\r\nHost: calm-brush.trycloudflare.com\r\nX-Forwarded-Proto: https\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(resp.starts_with("HTTP/1.1 200"), "expected 200 OK, got: {}", &resp[..resp.len().min(120)]);
        assert!(resp.to_ascii_lowercase().contains("referrer-policy: no-referrer"));
        assert!(resp.to_ascii_lowercase().contains("cache-control: no-store"));
        assert!(
            resp.contains("href=\"inkstudio://join?host=calm-brush.trycloudflare.com&amp;port=443&amp;room=My%20Studio&amp;token=tok_abc&amp;protocol=https\""),
            "expected encoded inkstudio:// deep link in HTML"
        );
        assert!(resp.contains("https://praisesora.github.io/inkstudio/"));
        assert!(resp.contains("https://github.com/praisesora/inkstudio/releases/latest"));
        assert!(!resp.contains("<div id=\"root\">"), "must not serve browser SPA bundle");

        // 2. Visit WITHOUT token -> NEVER leaks state.room_token!
        let resp_no_token = send_raw_get(
            addr,
            "GET / HTTP/1.1\r\nHost: calm-brush.trycloudflare.com\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(resp_no_token.starts_with("HTTP/1.1 200"));
        assert!(
            !resp_no_token.contains("super_secret_server_token"),
            "server must NEVER leak room_token when caller did not provide it"
        );
        assert!(resp_no_token.contains("Atelier Room"));

        // 3. XSS payload in room query is strictly HTML-escaped
        let resp_xss = send_raw_get(
            addr,
            "GET /?room=%3Cscript%3Ealert(1)%3C/script%3E HTTP/1.1\r\nHost: 192.168.1.5:30303\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(resp_xss.starts_with("HTTP/1.1 200"));
        assert!(!resp_xss.contains("<script>alert(1)</script>"));
        assert!(resp_xss.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(resp_xss.contains("host=192.168.1.5&amp;port=30303"));
        assert!(!resp_xss.contains("protocol=https"));

        // 4. Static asset probes return 404 and favicon returns 204
        let resp_js = send_raw_get(
            addr,
            "GET /assets/index.js HTTP/1.1\r\nHost: calm-brush.trycloudflare.com\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(resp_js.starts_with("HTTP/1.1 404"));

        let resp_ico = send_raw_get(
            addr,
            "GET /favicon.ico HTTP/1.1\r\nHost: calm-brush.trycloudflare.com\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(resp_ico.starts_with("HTTP/1.1 204"));

        server_task.abort();
    }
}

#[cfg(test)]
mod cloudflared_pin_tests {
    use super::*;

    #[test]
    fn pinned_asset_matches_the_build_target() {
        let Some((url, sha)) = pinned_cloudflared_asset() else {
            // No pinned build for this target (e.g. Linux on another CPU): nothing else to check.
            return;
        };
        assert!(url.starts_with(&format!(
            "https://github.com/cloudflare/cloudflared/releases/download/{}/",
            PINNED_CLOUDFLARED_VERSION
        )));
        assert_eq!(sha.len(), 64);
        assert!(sha.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        let asset = url.rsplit('/').next().unwrap();
        let expected = if cfg!(target_os = "windows") {
            "cloudflared-windows-amd64.exe"
        } else if cfg!(target_os = "macos") {
            if cfg!(target_arch = "aarch64") {
                "cloudflared-darwin-arm64.tgz"
            } else {
                "cloudflared-darwin-amd64.tgz"
            }
        } else if cfg!(target_arch = "aarch64") {
            "cloudflared-linux-arm64"
        } else {
            "cloudflared-linux-amd64"
        };
        assert_eq!(asset, expected);
    }

    #[test]
    fn install_path_uses_the_platform_binary_name() {
        let path = cloudflared_install_path();
        assert_eq!(path.file_name().unwrap(), CLOUDFLARED_BIN_NAME);
        assert_eq!(path.parent().unwrap().file_name().unwrap(), "bin");
        assert!(path.is_absolute(), "install path must not be relative: {path:?}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_install_path_lives_in_the_xdg_data_dir() {
        if let Some(data) = crate::xdg_dirs::app_data_dir() {
            assert_eq!(cloudflared_install_path(), data.join("bin").join("cloudflared"));
        }
        assert_eq!(CURL_PROGRAM, "curl");
    }

    #[cfg(unix)]
    #[test]
    fn make_executable_sets_mode_0755() {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!("ink_cfd_mode_{}", std::process::id()));
        std::fs::write(&path, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        make_executable(&path).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755);
        let _ = std::fs::remove_file(&path);
    }
}
