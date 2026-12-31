//! Phase C: Content-addressed brush / asset / mask storage for `.ink` & `.noteink`.
//!
//! Everything here lives **outside** `manifest.json` (which is capped at 64 MiB) as
//! deduplicated ZIP entries:
//! - `brushes.json` — `{ "<sha256>": <FullBrushConfig snapshot>, ... }` (plus optional
//!   `_meta` for layer-level brush hashes). Canonical JSON (sorted keys, no whitespace)
//!   is hashed so the same brush always maps to the same digest across machines.
//! - `assets/<sha256>.bin` — brush tips, paper-grain textures, pasted/imported images.
//! - `masks/<sha256>.bin` — `SparseSelectionMask` snapshots referenced by write-time
//!   strokes (`VectorStroke.active_mask_hash`). Legacy dense layer masks use
//!   `masks/<safeKey>.bin`; hash-named entries (`<64 hex>.bin`) are the Phase C ones.
//!
//! A save runs **mark-and-sweep GC**: only entries referenced by a `VectorStroke`
//! (via `brush_hash` / `active_mask_hash` / `asset_hash`), a `VectorLayerState`
//! (`layer_brush_hash`), a layer (`asset_hash`) or a document-level asset reference
//! survive. Old files without any of these entries open byte-for-byte as before.

use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// Content hash of arbitrary bytes: lowercase hex SHA-256.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let out = h.finalize();
    let mut s = String::with_capacity(64);
    for b in out {
        use std::fmt::Write as _;
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Canonical JSON: object keys sorted, no insignificant whitespace. Used before hashing
/// brush/asset/mask descriptors so digests are stable across machines and platforms.
pub fn canonical_json_bytes(value: &serde_json::Value) -> Result<Vec<u8>, String> {
    let mut buf = String::new();
    write_canonical(value, &mut buf);
    Ok(buf.into_bytes())
}

fn write_canonical(value: &serde_json::Value, out: &mut String) {
    match value {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => out.push_str(&n.to_string()),
        serde_json::Value::String(s) => {
            out.push_str(&serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()));
        }
        serde_json::Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k.as_str()).unwrap_or_else(|_| "\"\"".to_string()));
                out.push(':');
                write_canonical(&map[*k], out);
            }
            out.push('}');
        }
    }
}

/// Canonical content hash for a JSON descriptor (works for any `Serialize` type).
pub fn canonical_hash<T: serde::Serialize>(value: &T) -> Result<String, String> {
    let v = serde_json::to_value(value).map_err(|e| format!("canonical serialize: {e}"))?;
    Ok(sha256_hex(&canonical_json_bytes(&v)?))
}

/// One content-addressed brush snapshot stored in `brushes.json`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BrushSnapshotEntry {
    /// Canonical hash of the brush config (equals the map key; informational).
    pub hash: String,
    /// The serialized `NativeBrushConfig` (FullBrushConfig) payload.
    pub config: serde_json::Value,
    /// Optional human-readable preset key/name for the brush selector.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_key: Option<String>,
}

/// One asset descriptor stored in `assets/<sha256>.bin`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetManifestEntry {
    pub hash: String,
    /// `"brush-tip"` | `"paper-grain"` | `"image"` | …
    pub kind: String,
    /// `"png"` | `"rgba8"` | `"raw"` — how to decode the blob.
    #[serde(default = "default_asset_encoding")]
    pub encoding: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    /// Original name/URL hint (paper texture name, imported file name, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

fn default_asset_encoding() -> String {
    "png".to_string()
}

/// Blob payload for a mask snapshot (`masks/<sha256>.bin`):
/// a canonical JSON `SparseSelectionMask` descriptor plus its raw 256×256 grayscale tiles.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskSnapshotEntry {
    #[serde(default)]
    pub doc_width: u32,
    #[serde(default)]
    pub doc_height: u32,
    #[serde(default)]
    pub default_value: u8,
    #[serde(default)]
    pub bounds: serde_json::Value,
    /// Sorted `(tx, ty)` + raw 8-bit tile bytes appended after this JSON header.
    #[serde(default)]
    pub tiles: Vec<[i32; 2]>,
}

/// A single content entry attached to a live `Document` (runtime-only). The engine registers
/// brushes, brush-tip/paper/image assets and active selection masks here; on save the
/// content is mark-and-sweep GC'd and emitted outside `manifest.json`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum StoredContent {
    Brush {
        /// Canonical `NativeBrushConfig` (FullBrushConfig) JSON snapshot.
        config: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preset_key: Option<String>,
    },
    Asset {
        /// `"brush-tip"` | `"paper-grain"` | `"image"` | …
        asset_kind: String,
        /// `"png"` | `"rgba8"` | `"raw"`
        encoding: String,
        width: u32,
        height: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        /// Raw encoded bytes (stored under `assets/<sha256>.bin`).
        bytes: Vec<u8>,
    },
    Mask {
        /// Canonical mask header descriptor.
        descriptor: MaskSnapshotEntry,
        /// Concatenated raw 8-bit tile bytes (see `descriptor.tiles` order).
        tile_bytes: Vec<u8>,
    },
}

impl StoredContent {
    /// Content-addressed hash of this entry. Brushes hash their canonical JSON config;
    /// assets their blob bytes; masks their canonical header + tile bytes.
    pub fn content_hash(&self) -> Result<String, String> {
        match self {
            StoredContent::Brush { config, .. } => {
                Ok(sha256_hex(&canonical_json_bytes(config)?))
            }
            StoredContent::Asset { bytes, .. } => Ok(sha256_hex(bytes)),
            StoredContent::Mask {
                descriptor,
                tile_bytes,
            } => {
                let header = canonical_json_bytes(
                    &serde_json::to_value(descriptor).map_err(|e| format!("serialize mask: {e}"))?,
                )?;
                let mut digest = Sha256::new();
                digest.update(&header);
                digest.update(tile_bytes);
                Ok(hex_from_digest(digest.finalize()))
            }
        }
    }

    /// True if the hash is referenced by this entry's own content (used when collecting).
    pub fn referenced_asset_hash(&self) -> Option<String> {
        match self {
            StoredContent::Asset { bytes, .. } => Some(sha256_hex(bytes)),
            _ => None,
        }
    }
}

/// In-memory content-addressed store built before a save (after GC).
#[derive(Debug, Clone, Default)]
pub struct ContentStore {
    /// Canonical hash → config JSON (deduped).
    pub brushes: BTreeMap<String, serde_json::Value>,
    /// Layer/stroke brush hash → preset key (informational).
    pub brush_preset_keys: HashMap<String, String>,
    /// hash → encoded asset descriptor + blob bytes.
    pub assets: BTreeMap<String, (AssetManifestEntry, Vec<u8>)>,
    /// hash → encoded mask descriptor + blob bytes.
    pub masks: BTreeMap<String, (MaskSnapshotEntry, Vec<u8>)>,
}

impl ContentStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a brush config under its canonical content hash.
    pub fn insert_brush<T: serde::Serialize>(
        &mut self,
        brush: &T,
        preset_key: Option<String>,
    ) -> Result<String, String> {
        let v = serde_json::to_value(brush).map_err(|e| format!("serialize brush: {e}"))?;
        let hash = sha256_hex(&canonical_json_bytes(&v)?);
        if !self.brushes.contains_key(&hash) {
            self.brushes.insert(hash.clone(), v);
        }
        if let Some(k) = preset_key {
            self.brush_preset_keys.entry(hash.clone()).or_insert(k);
        }
        Ok(hash)
    }

    /// Register a binary asset; returns its content hash.
    pub fn insert_asset(
        &mut self,
        kind: &str,
        encoding: &str,
        width: u32,
        height: u32,
        name: Option<String>,
        bytes: Vec<u8>,
    ) -> String {
        let hash = sha256_hex(&bytes);
        if !self.assets.contains_key(&hash) {
            self.assets.insert(
                hash.clone(),
                (
                    AssetManifestEntry {
                        hash: hash.clone(),
                        kind: kind.to_string(),
                        encoding: encoding.to_string(),
                        width,
                        height,
                        name,
                    },
                    bytes,
                ),
            );
        }
        hash
    }

    /// Register a selection mask snapshot; returns its content hash. The hash covers the
    /// canonical JSON header AND the tile bytes so structurally identical masks dedupe.
    pub fn insert_mask(
        &mut self,
        descriptor: &MaskSnapshotEntry,
        tile_bytes: &[u8],
    ) -> Result<String, String> {
        let header = canonical_json_bytes(
            &serde_json::to_value(descriptor).map_err(|e| format!("serialize mask: {e}"))?,
        )?;
        let mut digest = Sha256::new();
        digest.update(&header);
        digest.update(tile_bytes);
        let hash = hex_from_digest(digest.finalize());
        if !self.masks.contains_key(&hash) {
            self.masks
                .insert(hash.clone(), (descriptor.clone(), encode_mask_blob(&header, tile_bytes)));
        }
        Ok(hash)
    }

    /// Mark-and-sweep GC: keep only brush/asset/mask hashes referenced by the supplied
    /// sets (strokes, layers, document-level refs, future CommandLog). Returns
    /// `(removed_brushes, removed_assets, removed_masks)`.
    pub fn gc(
        &mut self,
        referenced_brushes: &BTreeSet<String>,
        referenced_assets: &BTreeSet<String>,
        referenced_masks: &BTreeSet<String>,
    ) -> (usize, usize, usize) {
        let before_b = self.brushes.len();
        let before_a = self.assets.len();
        let before_m = self.masks.len();
        self.brushes.retain(|h, _| referenced_brushes.contains(h));
        self.assets.retain(|h, _| referenced_assets.contains(h));
        self.masks.retain(|h, _| referenced_masks.contains(h));
        (
            before_b - self.brushes.len(),
            before_a - self.assets.len(),
            before_m - self.masks.len(),
        )
    }

    /// Serialize the `brushes.json` ZIP payload (a JSON object keyed by content hash).
    pub fn brushes_json(&self) -> Result<Vec<u8>, String> {
        let mut map = serde_json::Map::new();
        for (hash, cfg) in &self.brushes {
            let mut entry = serde_json::Map::new();
            entry.insert("hash".to_string(), serde_json::Value::String(hash.clone()));
            entry.insert("config".to_string(), cfg.clone());
            if let Some(k) = self.brush_preset_keys.get(hash) {
                entry.insert("presetKey".to_string(), serde_json::Value::String(k.clone()));
            }
            map.insert(hash.clone(), serde_json::Value::Object(entry));
        }
        serde_json::to_vec(&serde_json::Value::Object(map))
            .map_err(|e| format!("serialize brushes.json: {e}"))
    }
}

fn hex_from_digest(out: sha2::digest::Output<Sha256>) -> String {
    let mut s = String::with_capacity(64);
    for b in out {
        use std::fmt::Write as _;
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Returns `true` when a `masks/<stem>.bin` stem is a Phase C content hash (64 hex chars)
/// rather than a legacy per-layer safe key.
pub fn is_content_hash_stem(stem: &str) -> bool {
    stem.len() == 64 && stem.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Convenience: build the default document-level content store (empty here, filled by
/// callers/engine with the active brush + converted assets + referenced masks). Tests and
/// the `.ink` writer use this to run mark-and-sweep GC before serializing.
#[derive(Debug, Default, Clone)]
pub struct DocumentContentBundle {
    pub store: ContentStore,
    pub extra_brush_refs: BTreeSet<String>,
    pub extra_asset_refs: BTreeSet<String>,
    pub extra_mask_refs: BTreeSet<String>,
}

impl DocumentContentBundle {
    /// Collect all references from a document's layers/vector strokes and run GC on `store`.
    /// Returns the `(removed_brushes, removed_assets, removed_masks)` counts.
    pub fn gc_against_document(&mut self, refs: &CollectRefs) -> (usize, usize, usize) {
        let mut brushes = refs.brushes.clone();
        let mut assets = refs.assets.clone();
        let mut masks = refs.masks.clone();
        brushes.extend(self.extra_brush_refs.iter().cloned());
        assets.extend(self.extra_asset_refs.iter().cloned());
        masks.extend(self.extra_mask_refs.iter().cloned());
        self.store.gc(&brushes, &assets, &masks)
    }
}

/// Hash of a serialized brush config JSON (canonical JSON SHA-256). Convenience wrapper
/// used by the stroke-begin handler.
pub fn stored_hash(config: &serde_json::Value) -> String {
    sha256_hex(&canonical_json_bytes(config).unwrap_or_default())
}

/// Hash of a mask snapshot's canonical header + tile bytes, matching the value produced by
/// `ContentStore::insert_mask` / `StoredContent::Mask::content_hash`.
pub fn stored_mask_hash(descriptor: &MaskSnapshotEntry, tile_bytes: &[u8]) -> String {
    let header = canonical_json_bytes(
        &serde_json::to_value(descriptor).unwrap_or(serde_json::Value::Null),
    )
    .unwrap_or_default();
    let mut digest = Sha256::new();
    digest.update(&header);
    digest.update(tile_bytes);
    hex_from_digest(digest.finalize())
}

/// Extracts binary asset hashes referenced by a brush config snapshot:
/// `tipKey`, `subTipKeys`, `paperTextureKey`, `surfaceTextureId`,
/// `dualSurfaceTextureId`. Built-in procedural keys (`tip:...`/`pro:...`) are ignored.
pub fn brush_asset_keys(config: &serde_json::Value) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    fn push_key(out: &mut BTreeSet<String>, v: Option<&serde_json::Value>) {
        if let Some(s) = v.and_then(|x| x.as_str()) {
            if !s.is_empty() && !s.starts_with("tip:") && !s.starts_with("pro:") {
                out.insert(s.to_string());
            }
        }
    }
    let obj = config.as_object();
    if let Some(o) = obj {
        push_key(&mut out, o.get("tipKey"));
        push_key(&mut out, o.get("paperTextureKey"));
        push_key(&mut out, o.get("surfaceTextureId"));
        push_key(&mut out, o.get("dualSurfaceTextureId"));
        if let Some(serde_json::Value::Array(keys)) = o.get("subTipKeys") {
            for k in keys {
                push_key(&mut out, Some(k));
            }
        }
        if let Some(serde_json::Value::Object(dual)) = o.get("dualBrushConfig") {
            push_key(&mut out, dual.get("tipKey"));
            push_key(&mut out, dual.get("paperTextureKey"));
            push_key(&mut out, dual.get("surfaceTextureId"));
            if let Some(serde_json::Value::Array(keys)) = dual.get("subTipKeys") {
                for k in keys {
                    push_key(&mut out, Some(k));
                }
            }
        }
    }
    out
}

/// Collected content references for GC and write.
#[derive(Debug, Default)]
pub struct CollectRefs {
    pub brushes: BTreeSet<String>,
    pub assets: BTreeSet<String>,
    pub masks: BTreeSet<String>,
    /// Reserved for Phase D `CommandLog` references (future hook, currently always empty).
    pub command_log_brushes: BTreeSet<String>,
    pub command_log_assets: BTreeSet<String>,
    pub command_log_masks: BTreeSet<String>,
}

impl CollectRefs {
    pub fn add_brush(&mut self, h: Option<&str>) {
        if let Some(v) = h.filter(|s| !s.is_empty()) {
            self.brushes.insert(v.to_string());
        }
    }
    pub fn add_asset(&mut self, h: Option<&str>) {
        if let Some(v) = h.filter(|s| !s.is_empty()) {
            self.assets.insert(v.to_string());
        }
    }
    pub fn add_mask(&mut self, h: Option<&str>) {
        if let Some(v) = h.filter(|s| !s.is_empty()) {
            self.masks.insert(v.to_string());
        }
    }
    /// Phase D hook: a future `CommandLog` variant can add its referenced content hashes here
    /// so mark-and-sweep keeps them alive across saves.
    pub fn add_command_log_refs(
        &mut self,
        brushes: impl IntoIterator<Item = String>,
        assets: impl IntoIterator<Item = String>,
        masks: impl IntoIterator<Item = String>,
    ) {
        self.command_log_brushes.extend(brushes);
        self.command_log_assets.extend(assets);
        self.command_log_masks.extend(masks);
    }
    /// Full reference sets usable directly as GC `referenced_*` arguments.
    pub fn all_brushes(&self) -> BTreeSet<String> {
        self.brushes.iter().chain(self.command_log_brushes.iter()).cloned().collect()
    }
    pub fn all_assets(&self) -> BTreeSet<String> {
        self.assets.iter().chain(self.command_log_assets.iter()).cloned().collect()
    }
    pub fn all_masks(&self) -> BTreeSet<String> {
        self.masks.iter().chain(self.command_log_masks.iter()).cloned().collect()
    }
}

/// Binary payload for `assets/<sha256>.bin`: `[meta_len:u32 LE][meta_json][raw bytes]`.
pub fn encode_asset_blob(meta: &AssetManifestEntry, raw: &[u8]) -> Result<Vec<u8>, String> {
    let meta_bytes = serde_json::to_vec(meta).map_err(|e| format!("serialize asset meta: {e}"))?;
    let mut out = Vec::with_capacity(4 + meta_bytes.len() + raw.len());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(raw);
    Ok(out)
}

/// Decodes an `assets/<sha256>.bin` payload back into `(meta, raw bytes)`.
pub fn decode_asset_blob(blob: &[u8]) -> Result<(AssetManifestEntry, Vec<u8>), String> {
    if blob.len() < 4 {
        return Err("corrupt asset blob: truncated length header".to_string());
    }
    let meta_len = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
    if 4 + meta_len > blob.len() {
        return Err("corrupt asset blob: metadata length out of range".to_string());
    }
    let meta: AssetManifestEntry = serde_json::from_slice(&blob[4..4 + meta_len])
        .map_err(|e| format!("corrupt asset blob: metadata JSON: {e}"))?;
    Ok((meta, blob[4 + meta_len..].to_vec()))
}

/// Binary payload for `masks/<sha256>.bin`: `[header_len:u32 LE][header_json][tile bytes]`.
pub fn encode_mask_blob(header_json: &[u8], tile_bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + header_json.len() + tile_bytes.len());
    out.extend_from_slice(&(header_json.len() as u32).to_le_bytes());
    out.extend_from_slice(header_json);
    out.extend_from_slice(tile_bytes);
    out
}

/// Decodes a `masks/<sha256>.bin` payload into `(descriptor, header_json, tile bytes)`.
pub fn decode_mask_blob(
    blob: &[u8],
) -> Result<(MaskSnapshotEntry, Vec<u8>, Vec<u8>), String> {
    if blob.len() < 4 {
        return Err("corrupt mask blob: truncated length header".to_string());
    }
    let header_len = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
    if 4 + header_len > blob.len() {
        return Err("corrupt mask blob: header length out of range".to_string());
    }
    let header_json = blob[4..4 + header_len].to_vec();
    let descriptor: MaskSnapshotEntry = serde_json::from_slice(&header_json)
        .map_err(|e| format!("corrupt mask blob: header JSON: {e}"))?;
    let tile_bytes = blob[4 + header_len..].to_vec();
    Ok((descriptor, header_json, tile_bytes))
}

/// Collects every content reference held by a document's vector layers:
/// `VectorStroke.brush_hash` / `asset_hash` / `active_mask_hash` (strokes + history
/// snapshots) and `VectorLayerState.layer_brush_hash`. `pending_strokes` are included so
/// defer-to-host previews survive a save.
pub fn collect_document_content_refs(doc: &crate::document::Document) -> CollectRefs {
    let mut refs = CollectRefs::default();
    for layer in &doc.layers {
        // D3.2: collect media node asset refs (poster + payload hashes).
        if let Some(ref node) = layer.meta.media_node {
            for h in node.referenced_asset_hashes() {
                refs.add_asset(Some(&h));
            }
        }
        let Some(state) = layer.meta.vector_strokes.as_ref() else {
            continue;
        };
        refs.add_brush(state.layer_brush_hash.as_deref());
        let mut add_stroke = |stroke: &crate::vector::VectorStroke| {
            refs.add_brush(stroke.brush_hash.as_deref());
            refs.add_asset(stroke.asset_hash.as_deref());
            refs.add_mask(stroke.active_mask_hash.as_deref());
        };
        for stroke in state.strokes.values() {
            add_stroke(stroke);
        }
        for stroke in state.pending_strokes.values() {
            add_stroke(stroke);
        }
        for op in &state.history {
            match op {
                crate::vector::VectorOp::Add { snapshot, .. }
                | crate::vector::VectorOp::Delete { snapshot, .. } => add_stroke(snapshot),
                _ => {}
            }
        }
    }
    refs
}

/// Builds the content-addressed store for a document and runs mark-and-sweep GC against
/// the references held by its vector strokes / layer states. Only `doc.content_store`
/// entries survive; unreferenced brushes/assets/masks are dropped before writing.
pub fn build_content_store_for_doc(
    doc: &crate::document::Document,
) -> Result<ContentStore, String> {
    let mut store = ContentStore::new();
    for (key, content) in &doc.content_store {
        let hash = content.content_hash()?;
        // Trust the entry's own content hash (document map keys are informational).
        let _ = key;
        match content {
            StoredContent::Brush { config, preset_key } => {
                if !store.brushes.contains_key(&hash) {
                    store.brushes.insert(hash.clone(), config.clone());
                }
                if let Some(pk) = preset_key {
                    store.brush_preset_keys.entry(hash).or_insert_with(|| pk.clone());
                }
            }
            StoredContent::Asset {
                asset_kind,
                encoding,
                width,
                height,
                name,
                bytes,
            } => {
                if !store.assets.contains_key(&hash) {
                    let meta = AssetManifestEntry {
                        hash: hash.clone(),
                        kind: asset_kind.clone(),
                        encoding: encoding.clone(),
                        width: *width,
                        height: *height,
                        name: name.clone(),
                    };
                    store.assets.insert(
                        hash,
                        (meta.clone(), encode_asset_blob(&meta, bytes)?),
                    );
                }
            }
            StoredContent::Mask {
                descriptor,
                tile_bytes,
            } => {
                if !store.masks.contains_key(&hash) {
                    let header =
                        canonical_json_bytes(&serde_json::to_value(descriptor).map_err(|e| {
                            format!("serialize mask: {e}")
                        })?)?;
                    store.masks.insert(
                        hash,
                        (
                            descriptor.clone(),
                            encode_mask_blob(&header, tile_bytes),
                        ),
                    );
                }
            }
        }
    }
    let mut refs = collect_document_content_refs(doc);
    // A referenced brush snapshot implies its texture assets (tip / sub-tip / paper grain):
    // keep those binaries when the brush config names them.
    let mut implied_assets: BTreeSet<String> = BTreeSet::new();
    for hash in refs.brushes.iter() {
        if let Some(config) = store.brushes.get(hash) {
            for key in brush_asset_keys(config) {
                implied_assets.insert(key);
            }
        }
    }
    for key in implied_assets {
        refs.add_asset(Some(&key));
    }
    // Phase D: command log refs keep brush/asset/mask entries alive even after
    // the live stroke is deleted (the log is the authoritative history).
    let (cmd_brushes, cmd_assets, cmd_masks) = doc.command_log.collect_refs();
    refs.add_command_log_refs(cmd_brushes, cmd_assets, cmd_masks);
    let (rb, ra, rm) = store.gc(&refs.all_brushes(), &refs.all_assets(), &refs.all_masks());
    if rb + ra + rm > 0 {
        // GC counts are intentionally not logged (pure filter).
    }
    Ok(store)
}

/// Rehydrates parsed content-store entries into a loaded document's runtime store.
pub fn attach_content_store_to_doc(doc: &mut crate::document::Document, store: ContentStore) {
    for (hash, config) in store.brushes {
        let preset_key = store.brush_preset_keys.get(&hash).cloned();
        doc.content_store.insert(
            hash,
            StoredContent::Brush {
                config,
                preset_key,
            },
        );
    }
    for (hash, (meta, blob)) in store.assets {
        let Ok((meta2, raw)) = decode_asset_blob(&blob) else {
            // Store as raw if header was absent (defensive; writer always emits header).
            let meta2 = meta;
            doc.content_store.insert(
                hash,
                StoredContent::Asset {
                    asset_kind: meta2.kind.clone(),
                    encoding: meta2.encoding.clone(),
                    width: meta2.width,
                    height: meta2.height,
                    name: meta2.name.clone(),
                    bytes: blob,
                },
            );
            continue;
        };
        doc.content_store.insert(
            hash,
            StoredContent::Asset {
                asset_kind: meta2.kind,
                encoding: meta2.encoding,
                width: meta2.width,
                height: meta2.height,
                name: meta2.name,
                bytes: raw,
            },
        );
    }
    for (hash, (descriptor, blob)) in store.masks {
        if let Ok((_desc, _header, tile_bytes)) = decode_mask_blob(&blob) {
            doc.content_store.insert(
                hash,
                StoredContent::Mask {
                    descriptor,
                    tile_bytes,
                },
            );
        }
    }
}

/// Reads the Phase C content entries (if any) out of an archive's ZIP directory. Old files
/// without these entries simply yield an empty store. Legacy dense `masks/<safeKey>.bin`
/// entries (non-hex stems) are ignored here and keep their existing loader path.
pub fn parse_content_store_from_entries(
    entries: &[crate::io::ink_format::ParsedZipEntryRef<'_>],
) -> ContentStore {
    let mut store = ContentStore::new();
    for entry in entries {
        let name = entry.name.as_str();
        if name == "brushes.json" {
            if let Ok(raw) = crate::io::ink_format::inflate_zip_entry(entry, 64 * 1024 * 1024) {
                if let Ok(serde_json::Value::Object(map)) = serde_json::from_slice::<serde_json::Value>(&raw) {
                    for (hash, val) in map {
                        let obj = val.as_object();
                        let config = obj
                            .and_then(|o| o.get("config"))
                            .cloned()
                            .unwrap_or(val.clone());
                        let preset_key = obj
                            .and_then(|o| o.get("presetKey"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        store.brushes.insert(hash.clone(), config);
                        if let Some(pk) = preset_key {
                            store.brush_preset_keys.insert(hash, pk);
                        }
                    }
                }
            }
        } else if let Some(rest) = name.strip_prefix("assets/") {
            if let Some(stem) = rest.strip_suffix(".bin") {
                if is_content_hash_stem(stem) {
                    if let Ok(blob) = crate::io::ink_format::inflate_zip_entry(entry, 256 * 1024 * 1024) {
                        if let Ok((meta, _raw)) = decode_asset_blob(&blob) {
                            store.assets.insert(stem.to_string(), (meta, blob));
                        }
                    }
                }
            }
        } else if let Some(rest) = name.strip_prefix("masks/") {
            if let Some(stem) = rest.strip_suffix(".bin") {
                if is_content_hash_stem(stem) {
                    if let Ok(blob) = crate::io::ink_format::inflate_zip_entry(entry, 256 * 1024 * 1024) {
                        if let Ok((desc, _h, _t)) = decode_mask_blob(&blob) {
                            store.masks.insert(stem.to_string(), (desc, blob));
                        }
                    }
                }
            }
        }
    }
    store
}

/// Mask snapshot from a live `SparseSelectionMask`: sorted 8-bit tiles + descriptor.
pub fn mask_snapshot_from_selection(
    mask: &crate::selection::SparseSelectionMask,
) -> (MaskSnapshotEntry, Vec<u8>) {
    let mut coords: Vec<(i32, i32)> = mask.tiles.keys().map(|c| (c.tx, c.ty)).collect();
    coords.sort_unstable();
    let mut tile_bytes = Vec::with_capacity(coords.len() * crate::tiles::TILE_PIXELS);
    let mut tiles = Vec::with_capacity(coords.len());
    for (tx, ty) in &coords {
        let coord = crate::tiles::TileCoord::new(*tx, *ty);
        let raw = mask.materialize_tile(coord);
        tile_bytes.extend_from_slice(&raw);
        tiles.push([*tx, *ty]);
    }
    let descriptor = MaskSnapshotEntry {
        doc_width: mask.doc_width,
        doc_height: mask.doc_height,
        default_value: mask.default_value,
        bounds: serde_json::to_value(mask.bounds).unwrap_or(serde_json::Value::Null),
        tiles,
    };
    (descriptor, tile_bytes)
}

/// Reconstructs a `SparseSelectionMask` from a stored snapshot (for diagnostics / hydrating
/// a write-time mask reference); returns `None` on any shape mismatch.
pub fn selection_from_mask_snapshot(
    descriptor: &MaskSnapshotEntry,
    tile_bytes: &[u8],
) -> Option<crate::selection::SparseSelectionMask> {
    let expected = descriptor.tiles.len().checked_mul(crate::tiles::TILE_PIXELS)?;
    if tile_bytes.len() != expected {
        return None;
    }
    let mut mask =
        crate::selection::SparseSelectionMask::new_empty(descriptor.doc_width, descriptor.doc_height);
    mask.default_value = descriptor.default_value;
    for (i, &[tx, ty]) in descriptor.tiles.iter().enumerate() {
        let start = i * crate::tiles::TILE_PIXELS;
        let raw = tile_bytes[start..start + crate::tiles::TILE_PIXELS].to_vec();
        mask.set_tile_raw(crate::tiles::TileCoord::new(tx, ty), raw);
    }
    mask.recompute_bounds();
    Some(mask)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_hex_is_stable_and_correct() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(sha256_hex(b"abc").len(), 64);
    }

    #[test]
    fn canonical_json_sorts_keys_and_is_whitespace_free() {
        let a: serde_json::Value = serde_json::json!({"b": 1, "a": [1, {"z": true, "c": "x"}]});
        let b: serde_json::Value = serde_json::json!({"a": [1, {"c": "x", "z": true}], "b": 1});
        assert_eq!(canonical_json_bytes(&a).unwrap(), canonical_json_bytes(&b).unwrap());
        let s = String::from_utf8(canonical_json_bytes(&a).unwrap()).unwrap();
        assert!(!s.contains(' '));
        assert_eq!(canonical_hash(&a).unwrap(), canonical_hash(&b).unwrap());
    }

    #[test]
    fn content_store_dedupes_brushes_assets_and_masks() {
        let mut store = ContentStore::new();
        let brush = serde_json::json!({"size": 10.0, "usePressure": true});
        let h1 = store.insert_brush(&brush, Some("g-pen".into())).unwrap();
        let h2 = store.insert_brush(&serde_json::json!({"usePressure": true, "size": 10.0}), None).unwrap();
        assert_eq!(h1, h2, "canonical hash dedupes reordered keys");
        assert_eq!(store.brushes.len(), 1);

        let a1 = store.insert_asset("brush-tip", "rgba8", 2, 2, None, vec![1, 2, 3, 4]);
        let a2 = store.insert_asset("brush-tip", "rgba8", 2, 2, None, vec![1, 2, 3, 4]);
        assert_eq!(a1, a2);
        assert_eq!(store.assets.len(), 1);

        let desc = MaskSnapshotEntry {
            doc_width: 512,
            doc_height: 512,
            default_value: 0,
            bounds: serde_json::json!({"minX": 0}),
            tiles: vec![[0, 0]],
        };
        let m1 = store.insert_mask(&desc, &[1, 2, 3]).unwrap();
        let m2 = store.insert_mask(&desc, &[1, 2, 3]).unwrap();
        assert_eq!(m1, m2);
        assert_eq!(store.masks.len(), 1);
    }

    #[test]
    fn content_store_gc_drops_unreferenced_entries() {
        let mut store = ContentStore::new();
        let h_used = store.insert_brush(&serde_json::json!({"size": 5.0}), None).unwrap();
        let h_unused = store.insert_brush(&serde_json::json!({"size": 7.0}), None).unwrap();
        let a_used = store.insert_asset("image", "png", 1, 1, None, vec![9]);
        let _a_unused = store.insert_asset("image", "png", 1, 1, None, vec![8]);
        let m_used = store
            .insert_mask(
                &MaskSnapshotEntry {
                    doc_width: 8,
                    doc_height: 8,
                    default_value: 0,
                    bounds: serde_json::json!({}),
                    tiles: vec![],
                },
                &[],
            )
            .unwrap();
        let _m_unused = store
            .insert_mask(
                &MaskSnapshotEntry {
                    doc_width: 16,
                    doc_height: 16,
                    default_value: 255,
                    bounds: serde_json::json!({}),
                    tiles: vec![],
                },
                &[],
            )
            .unwrap();

        let mut refs = CollectRefs::default();
        refs.add_brush(Some(&h_used));
        refs.add_asset(Some(&a_used));
        refs.add_mask(Some(&m_used));
        let (rb, ra, rm) = store.gc(&refs.brushes, &refs.assets, &refs.masks);
        assert_eq!((rb, ra, rm), (1, 1, 1));
        assert!(store.brushes.contains_key(&h_used));
        assert!(!store.brushes.contains_key(&h_unused));
        assert_eq!(store.assets.len(), 1);
        assert_eq!(store.masks.len(), 1);

        let json = String::from_utf8(store.brushes_json().unwrap()).unwrap();
        assert!(json.contains(&h_used));
        assert!(!json.contains(&h_unused));
    }
}
