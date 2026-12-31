//! Direct Rust Crash Recovery WAL (`TD v1`) & Checkpoint (`INKG v1`) binary codecs.
//!
//! Produces wire-compatible payloads consumed directly in-process by `src-tauri/src/recovery.rs`
//! (zero JS serialization or IPC pixel transfers!).

use crate::document::{
    CanvasColorMode, CanvasDimensions, CanvasTextureConfig, Document, LayerNode, LayerNodeMeta,
};
use crate::memory::ScratchBackend;
use crate::tiles::{
    reserve_tile_version, CowTileDelta, SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind,
};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::Arc;

pub const WAL_ENTRY_STROKE_TILE_DELTA: u8 = 1;
pub const WAL_ENTRY_VECTOR_STROKE: u8 = 2;
pub const WAL_ENTRY_LAYER_MUTATION: u8 = 3;

const MAX_DECOMPRESSED_BYTES: usize = 512 * 1024 * 1024;
/// Upper bound on tile entries inside a single streamed INKG v1 checkpoint (prevents OOM on corrupt headers).
const MAX_CHECKPOINT_TILES: usize = 500_000;
const CHECKPOINT_STREAM_CHUNK_TILES: usize = 64;

#[derive(Debug, Clone)]
pub struct WalRawEntry {
    pub entry_type: u8,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryManifest {
    session_id: String,
    document_name: String,
    width: u32,
    height: u32,
    #[serde(default = "default_dpi")]
    dpi: u32,
    #[serde(default)]
    color_mode: CanvasColorMode,
    #[serde(default)]
    layers: Vec<LayerNodeMeta>,
    /// Same as in the `.ink` manifest
    #[serde(default)]
    tone_rules: u32,
    #[serde(default)]
    active_layer_id: Option<String>,
    #[serde(default)]
    timestamp: u64,
    #[serde(default)]
    work_time_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    perspective_ruler: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    straight_ruler: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    animation_timeline: Option<serde_json::Value>,
    #[serde(default)]
    timelapse: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    canvas_texture: Option<CanvasTextureConfig>,
    /// Phase C: content-addressed brushes table (same `brushes.json` schema as `.ink`,
    /// embedded in recovery manifest so a recovered session can render decoupled strokes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    brushes_json: Option<String>,
    /// Phase C: asset hashes whose binaries live as sibling files in the recovery session
    /// directory (`assets/<hash>.bin`); listed here so recovery knows what to rehydrate.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    asset_hashes: Vec<String>,
    /// Phase C: mask-snapshot hashes (`masks/<hash>.bin` siblings).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    mask_hashes: Vec<String>,
    /// Phase D: document-scoped command log for replay/reconstruction.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command_log_json: Option<String>,
}

fn default_dpi() -> u32 {
    300
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayerMutationWalPayload {
    #[serde(default)]
    layers: Vec<LayerNodeMeta>,
    #[serde(default)]
    active_layer_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorStrokeWalPayload {
    #[serde(default)]
    layer_id: Option<String>,
    #[serde(default)]
    strokes: Option<crate::vector::VectorLayerState>,
}

fn deflate_fast(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut enc = DeflateEncoder::new(Vec::with_capacity(raw.len() / 3 + 32), Compression::fast());
    enc.write_all(raw)
        .map_err(|e| format!("WAL deflate error: {e}"))?;
    enc.finish()
        .map_err(|e| format!("WAL deflate finish error: {e}"))
}

/// WAL payload with the current stroke list of a vector layer.
pub fn encode_vector_strokes_to_wal_payload(
    layer_id: &str,
    strokes: &serde_json::Value,
) -> Result<Vec<u8>, String> {
    let json = serde_json::json!({ "layerId": layer_id, "strokes": strokes });
    deflate_fast(&serde_json::to_vec(&json).map_err(|e| e.to_string())?)
}

fn inflate_or_raw(bytes: &[u8], expected_magic: &[u8]) -> Result<Vec<u8>, String> {
    // Multi-byte binary magic headers ("TD", "INKG") cannot collide reliably with valid deflate,
    // whereas single-byte JSON prefix ("{", 0x7B) is a valid fixed-Huffman DEFLATE lead byte.
    // For single-byte prefixes, try inflating first and fall back to raw bytes if valid!
    if expected_magic.len() >= 2 && bytes.starts_with(expected_magic) {
        return Ok(bytes.to_vec());
    }
    let mut dec = DeflateDecoder::new(bytes);
    let mut out = Vec::new();
    let mut limited = dec.by_ref().take((MAX_DECOMPRESSED_BYTES + 1) as u64);
    match limited.read_to_end(&mut out) {
        Ok(_) => {
            if out.len() > MAX_DECOMPRESSED_BYTES {
                return Err("WAL payload exceeded safety ceiling".to_string());
            }
            if expected_magic.is_empty() || out.starts_with(expected_magic) {
                return Ok(out);
            }
            if bytes.starts_with(expected_magic) {
                return Ok(bytes.to_vec());
            }
            Ok(out)
        }
        Err(e) => {
            if !expected_magic.is_empty() && bytes.starts_with(expected_magic) {
                return Ok(bytes.to_vec());
            }
            Err(format!("WAL inflate error: {e}"))
        }
    }
}

/// Encodes CoW tile deltas directly into deflate-compressed `TD v1` WAL frame payload bytes
/// (`['T','D'][1u8][count:u32 LE] ([keyLen:u16][key][fmt:u8][hasBefore:u8][len?][bytes?][hasAfter:u8][len?][bytes?])*`).
pub fn encode_cow_deltas_to_wal_payload(
    deltas: &[CowTileDelta],
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let mut raw = Vec::with_capacity(7 + deltas.len() * 64);
    raw.extend_from_slice(b"TD");
    raw.push(1u8);
    raw.extend_from_slice(&(deltas.len() as u32).to_le_bytes());

    for d in deltas {
        let key = match d.kind {
            TileKind::Raster => format!("{}:{}:{}", d.layer_id, d.coord.tx, d.coord.ty),
            TileKind::Mask => format!("{}__mask:{}:{}", d.layer_id, d.coord.tx, d.coord.ty),
            TileKind::ImpastoHeight => format!("{}__impasto:{}:{}", d.layer_id, d.coord.tx, d.coord.ty),
        };
        let key_bytes = key.as_bytes();
        raw.extend_from_slice(&(key_bytes.len() as u16).to_le_bytes());
        raw.extend_from_slice(key_bytes);

        let fmt = d
            .after
            .as_ref()
            .or(d.before.as_ref())
            .map(|t| t.format.io_storage_format())
            .unwrap_or(TileFormat::Color32Bit);
        raw.push(fmt.to_ink_byte());

        if let Some(ref before) = d.before {
            let bytes = before.to_format_raw(fmt, 128, true, scratch)?;
            raw.push(1);
            raw.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            raw.extend_from_slice(&bytes);
        } else {
            raw.push(0);
        }

        if let Some(ref after) = d.after {
            let bytes = after.to_format_raw(fmt, 128, true, scratch)?;
            raw.push(1);
            raw.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            raw.extend_from_slice(&bytes);
        } else {
            raw.push(0);
        }
    }

    deflate_fast(&raw)
}

/// Encodes an entire [`Document`] into a recovery checkpoint tuple:
/// `(manifest_json, deflate(INKG v1 snapshot), thumbnail_png)`.
pub fn encode_document_checkpoint(
    doc: &Document,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(String, Vec<u8>, Vec<u8>), String> {
    // Stream INKG v1 directly into DeflateEncoder in bounded chunks so huge multi-hundred-MB
    // documents never allocate a single contiguous uncompressed `inkg: Vec<u8>` in RAM!
    let mut encoder = DeflateEncoder::new(Vec::with_capacity(64 * 1024), Compression::fast());
    let write_err = |e: std::io::Error| format!("WAL checkpoint deflate write error: {e}");
    encoder.write_all(b"INKG").map_err(write_err)?;
    encoder.write_all(&[1u8]).map_err(write_err)?; // version 1

    // Layer formats section
    let format_entries: Vec<(&str, TileFormat)> = doc
        .layers
        .iter()
        .filter(|l| l.meta.layer_type.has_tiles())
        .map(|l| (l.meta.id.as_str(), l.grid.format.io_storage_format()))
        .collect();
    encoder
        .write_all(&(format_entries.len() as u32).to_le_bytes())
        .map_err(write_err)?;
    for (lid, fmt) in &format_entries {
        let kb = lid.as_bytes();
        encoder
            .write_all(&(kb.len() as u16).to_le_bytes())
            .map_err(write_err)?;
        encoder.write_all(kb).map_err(write_err)?;
        encoder.write_all(&[fmt.to_ink_byte()]).map_err(write_err)?;
    }

    // Tiles section (raster tiles + mask tiles under `<layerId>__mask` + impasto under `<layerId>__impasto`)
    enum WalTileKind {
        Raster { io_fmt: TileFormat, thresh: u8 },
        Mask,
        Impasto,
    }
    struct WalTileTask {
        key: String,
        coord: TileCoord,
        kind: WalTileKind,
        tile: Arc<TileData>,
    }

    let mut tasks: Vec<WalTileTask> = Vec::new();
    for layer in &doc.layers {
        let io_fmt = layer.grid.format.io_storage_format();
        let thresh = layer.meta.mono_threshold.unwrap_or(128);
        for (&coord, tile) in &layer.grid.tiles {
            tasks.push(WalTileTask {
                key: layer.meta.id.clone(),
                coord,
                kind: WalTileKind::Raster { io_fmt, thresh },
                tile: Arc::clone(tile),
            });
        }
        if layer.grid.has_mask {
            let mask_key = format!("{}__mask", layer.meta.id);
            for (&coord, tile) in &layer.grid.mask_tiles {
                tasks.push(WalTileTask {
                    key: mask_key.clone(),
                    coord,
                    kind: WalTileKind::Mask,
                    tile: Arc::clone(tile),
                });
            }
        }
        if !layer.grid.impasto_tiles.is_empty() {
            let imp_key = format!("{}__impasto", layer.meta.id);
            for (&coord, tile) in &layer.grid.impasto_tiles {
                tasks.push(WalTileTask {
                    key: imp_key.clone(),
                    coord,
                    kind: WalTileKind::Impasto,
                    tile: Arc::clone(tile),
                });
            }
        }
    }

    let tile_count = tasks.len() as u32;
    encoder
        .write_all(&tile_count.to_le_bytes())
        .map_err(write_err)?;

    let materialize = |task: &WalTileTask| -> Result<(u8, u32, Vec<u8>), String> {
        let (fmt_byte, raw) = match task.kind {
            WalTileKind::Raster { io_fmt, thresh } => (
                io_fmt.to_ink_byte(),
                task.tile.to_format_raw(io_fmt, thresh, true, scratch)?,
            ),
            WalTileKind::Mask => (
                TileFormat::Grayscale8Bit.to_ink_byte(),
                task.tile.materialize_raw(scratch)?,
            ),
            WalTileKind::Impasto => (
                TileFormat::Height16Float.to_ink_byte(),
                task.tile.to_r16f(scratch)?,
            ),
        };
        Ok((fmt_byte, task.tile.version as u32, raw))
    };

    for chunk in tasks.chunks(CHECKPOINT_STREAM_CHUNK_TILES) {
        let materialized: Vec<(u8, u32, Vec<u8>)> = if chunk.len() >= 8 {
            chunk
                .par_iter()
                .map(materialize)
                .collect::<Result<Vec<_>, String>>()?
        } else {
            chunk
                .iter()
                .map(materialize)
                .collect::<Result<Vec<_>, String>>()?
        };

        for (task, (fmt_byte, version, raw)) in chunk.iter().zip(materialized.into_iter()) {
            let kb = task.key.as_bytes();
            encoder
                .write_all(&(kb.len() as u16).to_le_bytes())
                .map_err(write_err)?;
            encoder.write_all(kb).map_err(write_err)?;
            encoder
                .write_all(&task.coord.tx.to_le_bytes())
                .map_err(write_err)?;
            encoder
                .write_all(&task.coord.ty.to_le_bytes())
                .map_err(write_err)?;
            encoder.write_all(&[fmt_byte]).map_err(write_err)?;
            encoder
                .write_all(&version.to_le_bytes())
                .map_err(write_err)?;
            encoder
                .write_all(&(raw.len() as u32).to_le_bytes())
                .map_err(write_err)?;
            encoder.write_all(&raw).map_err(write_err)?;
        }
    }

    let compressed_snapshot = encoder
        .finish()
        .map_err(|e| format!("WAL checkpoint deflate finish error: {e}"))?;

    let content_store = super::content_store::build_content_store_for_doc(doc)?;
    let brushes_json = if content_store.brushes.is_empty() {
        None
    } else {
        Some(String::from_utf8(content_store.brushes_json()?).map_err(|e| e.to_string())?)
    };
    let asset_hashes: Vec<String> = content_store.assets.keys().cloned().collect();
    let mask_hashes: Vec<String> = content_store.masks.keys().cloned().collect();
    let mut manifest = RecoveryManifest {
        session_id: doc.id.clone(),
        document_name: doc.name.clone(),
        width: doc.dimensions.width,
        height: doc.dimensions.height,
        dpi: doc.dimensions.dpi,
        color_mode: doc.color_mode,
        layers: doc
            .layers
            .iter()
            .map(|l| {
                let mut m = l.meta.clone();
                m.thumbnail_url = None;
                m.mask_thumbnail_url = None;
                m
            })
            .collect(),
        tone_rules: super::ink_format::TONE_RULES,
        active_layer_id: doc.active_layer_id.clone(),
        timestamp: crate::history::unix_now_ms(),
        work_time_ms: doc.work_time_ms,
        perspective_ruler: doc.perspective_ruler.clone(),
        straight_ruler: doc.straight_ruler.clone(),
        animation_timeline: doc.animation_timeline.clone(),
        timelapse: doc.timelapse.clone(),
        canvas_texture: doc.canvas_texture.clone(),
        brushes_json,
        asset_hashes,
        mask_hashes,
        command_log_json: if doc.command_log.entries.is_empty() {
            None
        } else {
            Some(String::from_utf8(doc.command_log.to_bytes()?).map_err(|e| e.to_string())?)
        },
    };
    let manifest_json = serde_json::to_string(&manifest)
        .map_err(|e| format!("Failed to serialize recovery manifest: {e}"))?;

    let thumbnail_png = doc
        .render_flattened_png(256, true, scratch)
        .map(|(_, _, png)| png)
        .unwrap_or_default();

    Ok((manifest_json, compressed_snapshot, thumbnail_png))
}

/// Replays a recovery manifest, optional `INKG v1` base snapshot, and `journal.wal` frames
/// directly into a hydrated Rust [`Document`]. Returns `(doc, strokes_replayed, mutations_replayed)`.
pub fn replay_recovery_into_document(
    doc_id: impl Into<String>,
    manifest_json: &str,
    base_snapshot: Option<&[u8]>,
    wal_entries: &[WalRawEntry],
    max_history_steps: usize,
) -> Result<(Document, usize, usize), String> {
    let mut manifest: RecoveryManifest = serde_json::from_str(manifest_json)
        .map_err(|e| format!("Failed to parse recovery manifest: {e}"))?;
    super::ink_format::convert_old_tones(manifest.tone_rules, &mut manifest.layers);

    let dims = CanvasDimensions {
        width: manifest.width.max(1),
        height: manifest.height.max(1),
        dpi: manifest.dpi.max(1),
    };

    let mut grids_by_layer: HashMap<String, SparseLayerGrid> = HashMap::new();
    for l in &manifest.layers {
        let mut g = SparseLayerGrid::new(TileFormat::Color32Bit);
        if l.has_mask {
            g.init_mask(255);
        }
        grids_by_layer.insert(l.id.clone(), g);
    }

    // 1. Hydrate optional INKG v1 base snapshot via streaming decode (no 512 MiB contiguous RAM ceiling!)
    if let Some(snap_bytes) = base_snapshot {
        if !snap_bytes.is_empty() {
            if snap_bytes.starts_with(b"INKG") {
                let mut cursor = std::io::Cursor::new(snap_bytes);
                apply_inkg_snapshot_reader(&mut cursor, &mut grids_by_layer)?;
            } else {
                let mut dec = std::io::BufReader::new(DeflateDecoder::new(snap_bytes));
                apply_inkg_snapshot_reader(&mut dec, &mut grids_by_layer)?;
            }
        }
    }

    let mut current_layers = manifest.layers;
    let mut active_layer_id = manifest.active_layer_id;
    let mut strokes_replayed = 0usize;
    let mut mutations_replayed = 0usize;

    // 2. Replay WAL entries chronologically
    for entry in wal_entries {
        match entry.entry_type {
            WAL_ENTRY_STROKE_TILE_DELTA => {
                if let Ok(raw_td) = inflate_or_raw(&entry.payload, b"TD") {
                    if apply_td_wal_frame(&raw_td, &mut grids_by_layer).is_ok() {
                        strokes_replayed += 1;
                    }
                }
            }
            WAL_ENTRY_VECTOR_STROKE => {
                if let Ok(raw_json) = inflate_or_raw(&entry.payload, b"{") {
                    if let Ok(vec_payload) =
                        serde_json::from_slice::<VectorStrokeWalPayload>(&raw_json)
                    {
                        if let (Some(lid), Some(state)) =
                            (vec_payload.layer_id.as_deref(), vec_payload.strokes)
                        {
                            if let Some(layer_meta) =
                                current_layers.iter_mut().find(|l| l.id == lid)
                            {
                                layer_meta.vector_strokes = Some(state);
                                strokes_replayed += 1;
                            }
                        }
                    }
                }
            }
            WAL_ENTRY_LAYER_MUTATION => {
                if let Ok(raw_json) = inflate_or_raw(&entry.payload, b"{") {
                    if let Ok(mut_payload) =
                        serde_json::from_slice::<LayerMutationWalPayload>(&raw_json)
                    {
                        if !mut_payload.layers.is_empty() {
                            // Preserve vectorStrokes when layer mutation WAL frames stripped them
                            let prev_vectors: HashMap<String, crate::vector::VectorLayerState> =
                                current_layers
                                    .iter()
                                    .filter_map(|l| {
                                        l.vector_strokes
                                            .as_ref()
                                            .map(|vs| (l.id.clone(), vs.clone()))
                                    })
                                    .collect();
                            let mut next_layers = mut_payload.layers;
                            super::ink_format::convert_old_tones(manifest.tone_rules, &mut next_layers);
                            for l in &mut next_layers {
                                if l.vector_strokes.is_none() {
                                    if let Some(vs) = prev_vectors.get(&l.id) {
                                        l.vector_strokes = Some(vs.clone());
                                    }
                                }
                            }
                            current_layers = next_layers;
                            if mut_payload.active_layer_id.is_some() {
                                active_layer_id = mut_payload.active_layer_id;
                            }
                            mutations_replayed += 1;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let nodes: Vec<LayerNode> = current_layers
        .into_iter()
        .map(|meta| {
            let mut grid = grids_by_layer
                .remove(&meta.id)
                .unwrap_or_else(|| SparseLayerGrid::new(TileFormat::Color32Bit));
            if meta.has_mask && !grid.has_mask {
                grid.init_mask(255);
            }
            let mut node = LayerNode { meta, grid };
            node.restore_stroke_list();
            node
        })
        .collect();

    let mut doc = Document::from_layers(
        doc_id,
        manifest.document_name,
        dims,
        manifest.color_mode,
        nodes,
        active_layer_id,
        max_history_steps,
    );
    doc.work_time_ms = manifest.work_time_ms;
    doc.perspective_ruler = manifest.perspective_ruler;
    doc.straight_ruler = manifest.straight_ruler;
    doc.animation_timeline = manifest.animation_timeline;
    doc.timelapse = manifest.timelapse;
    doc.canvas_texture = manifest.canvas_texture.and_then(|c| c.sanitized());
    // Phase C: rehydrate content store from the recovery manifest (if present). Asset/mask
    // binaries are looked up in memory via their hashes when re-embedded; old manifests
    // have no content tables and load unchanged.
    if let Some(brushes_json) = manifest.brushes_json.as_deref() {
        if let Ok(serde_json::Value::Object(map)) =
            serde_json::from_slice::<serde_json::Value>(brushes_json.as_bytes())
        {
            for (hash, val) in map {
                let obj = val.as_object();
                let config = obj
                    .and_then(|o| o.get("config"))
                    .cloned()
                    .unwrap_or_else(|| val.clone());
                let preset_key = obj
                    .and_then(|o| o.get("presetKey"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                doc.content_store.insert(
                    hash,
                    crate::io::content_store::StoredContent::Brush {
                        config,
                        preset_key,
                    },
                );
            }
        }
    }
    // Phase D: rehydrate command log from the recovery manifest (if present).
    if let Some(command_log_json) = manifest.command_log_json.as_deref() {
        if let Some(cmd_log) = crate::io::command_log::CommandLog::from_bytes(command_log_json.as_bytes()) {
            doc.command_log = cmd_log;
        }
    }
    Ok((doc, strokes_replayed, mutations_replayed))
}

fn read_exact_err<R: Read>(reader: &mut R, dst: &mut [u8], what: &str) -> Result<(), String> {
    reader
        .read_exact(dst)
        .map_err(|e| format!("Truncated INKG {what}: {e}"))
}

fn apply_inkg_snapshot_reader<R: Read>(
    reader: &mut R,
    grids: &mut HashMap<String, SparseLayerGrid>,
) -> Result<(), String> {
    let mut header = [0u8; 9];
    read_exact_err(reader, &mut header, "header")?;
    if &header[0..4] != b"INKG" || header[4] != 1 {
        return Err("Invalid INKG v1 snapshot header".to_string());
    }
    let fmt_count = u32::from_le_bytes(header[5..9].try_into().unwrap()) as usize;
    if fmt_count > 65_536 {
        return Err("Invalid INKG format table count".to_string());
    }
    let mut key_buf = Vec::with_capacity(64);
    for _ in 0..fmt_count {
        let mut len_b = [0u8; 2];
        read_exact_err(reader, &mut len_b, "format key length")?;
        let klen = u16::from_le_bytes(len_b) as usize;
        key_buf.resize(klen, 0);
        read_exact_err(reader, &mut key_buf, "format key")?;
        let lid = std::str::from_utf8(&key_buf)
            .map_err(|_| "Invalid UTF-8 layer ID in INKG".to_string())?
            .to_string();
        let mut fmt_b = [0u8; 1];
        read_exact_err(reader, &mut fmt_b, "format byte")?;
        let fmt = TileFormat::from_ink_byte(fmt_b[0]).unwrap_or(TileFormat::Color32Bit);
        grids
            .entry(lid)
            .or_insert_with(|| SparseLayerGrid::new(fmt))
            .format = fmt;
    }

    let mut tc_b = [0u8; 4];
    read_exact_err(reader, &mut tc_b, "tile count")?;
    let tile_count = u32::from_le_bytes(tc_b) as usize;
    if tile_count > MAX_CHECKPOINT_TILES {
        return Err(format!(
            "INKG checkpoint tile count ({tile_count}) exceeded safety ceiling ({MAX_CHECKPOINT_TILES})"
        ));
    }

    let mut meta_b = [0u8; 17];
    for _ in 0..tile_count {
        let mut len_b = [0u8; 2];
        read_exact_err(reader, &mut len_b, "tile key length")?;
        let klen = u16::from_le_bytes(len_b) as usize;
        key_buf.resize(klen, 0);
        read_exact_err(reader, &mut key_buf, "tile key")?;
        let raw_lid = std::str::from_utf8(&key_buf)
            .map_err(|_| "Invalid UTF-8 layer ID in INKG tile".to_string())?
            .to_string();

        read_exact_err(reader, &mut meta_b, "tile metadata")?;
        let tx = i32::from_le_bytes(meta_b[0..4].try_into().unwrap());
        let ty = i32::from_le_bytes(meta_b[4..8].try_into().unwrap());
        let fmt = TileFormat::from_ink_byte(meta_b[8]).unwrap_or(TileFormat::Color32Bit);
        let version = u32::from_le_bytes(meta_b[9..13].try_into().unwrap()) as u64;
        let dlen = u32::from_le_bytes(meta_b[13..17].try_into().unwrap()) as usize;

        if dlen > crate::tiles::BYTES_16F * 2 {
            return Err(format!("Corrupt INKG tile length ({dlen} bytes)"));
        }
        let mut data = vec![0u8; dlen];
        read_exact_err(reader, &mut data, "tile data")?;

        if dlen != fmt.byte_size() {
            continue;
        }
        let coord = TileCoord::new(tx, ty);
        if let Some(real_lid) = raw_lid.strip_suffix("__mask") {
            let g = grids
                .entry(real_lid.to_string())
                .or_insert_with(|| SparseLayerGrid::new(TileFormat::Color32Bit));
            let mut td =
                TileData::from_raw_auto_compact(TileFormat::Grayscale8Bit, TileKind::Mask, data);
            if version > 0 {
                td.version = version;
                reserve_tile_version(version);
            }
            g.set_mask_tile(coord, Arc::new(td));
        } else if let Some(real_lid) = raw_lid.strip_suffix("__impasto") {
            let g = grids
                .entry(real_lid.to_string())
                .or_insert_with(|| SparseLayerGrid::new(TileFormat::Color32Bit));
            let mut td = TileData::from_raw_auto_compact(
                TileFormat::Height16Float,
                TileKind::ImpastoHeight,
                data,
            );
            if version > 0 {
                td.version = version;
                reserve_tile_version(version);
            }
            g.set_impasto_tile(coord, Arc::new(td));
        } else {
            let g = grids
                .entry(raw_lid)
                .or_insert_with(|| SparseLayerGrid::new(fmt));
            let mut td = TileData::from_raw_auto_compact(fmt, TileKind::Raster, data);
            if version > 0 {
                td.version = version;
                reserve_tile_version(version);
            }
            g.set_tile(coord, Arc::new(td));
        }
    }
    Ok(())
}

fn apply_td_wal_frame(
    buf: &[u8],
    grids: &mut HashMap<String, SparseLayerGrid>,
) -> Result<(), String> {
    if buf.len() < 7 || &buf[0..2] != b"TD" || buf[2] != 1 {
        return Err("Invalid TD v1 WAL frame".to_string());
    }
    let count = u32::from_le_bytes(buf[3..7].try_into().unwrap()) as usize;
    let mut off = 7usize;

    for _ in 0..count {
        if off + 2 > buf.len() {
            return Err("Truncated TD key len".to_string());
        }
        let klen = u16::from_le_bytes(buf[off..off + 2].try_into().unwrap()) as usize;
        off += 2;
        if off + klen + 2 > buf.len() {
            return Err("Truncated TD key".to_string());
        }
        let key = std::str::from_utf8(&buf[off..off + klen])
            .map_err(|_| "Invalid UTF-8 key in TD WAL".to_string())?;
        off += klen;
        let fmt = TileFormat::from_ink_byte(buf[off]).unwrap_or(TileFormat::Color32Bit);
        off += 1;

        let has_before = buf[off];
        off += 1;
        if has_before == 1 {
            if off + 4 > buf.len() {
                return Err("Truncated TD before len".to_string());
            }
            let blen = u32::from_le_bytes(buf[off..off + 4].try_into().unwrap()) as usize;
            off += 4;
            if off + blen > buf.len() {
                return Err("Truncated TD before data".to_string());
            }
            off += blen;
        }

        if off >= buf.len() {
            return Err("Truncated TD after flag".to_string());
        }
        let has_after = buf[off];
        off += 1;
        let after_data = if has_after == 1 {
            if off + 4 > buf.len() {
                return Err("Truncated TD after len".to_string());
            }
            let alen = u32::from_le_bytes(buf[off..off + 4].try_into().unwrap()) as usize;
            off += 4;
            if off + alen > buf.len() {
                return Err("Truncated TD after data".to_string());
            }
            let d = buf[off..off + alen].to_vec();
            off += alen;
            Some(d)
        } else {
            None
        };

        // Key format: `layerId:tx:ty` or `layerId__mask:tx:ty`
        let parts: Vec<&str> = key.rsplitn(3, ':').collect();
        if parts.len() != 3 {
            continue;
        }
        let (Ok(ty), Ok(tx)) = (parts[0].parse::<i32>(), parts[1].parse::<i32>()) else {
            continue;
        };
        let raw_lid = parts[2];
        let coord = TileCoord::new(tx, ty);

        if let Some(real_lid) = raw_lid.strip_suffix("__mask") {
            let g = grids
                .entry(real_lid.to_string())
                .or_insert_with(|| SparseLayerGrid::new(TileFormat::Color32Bit));
            if let Some(d) = after_data {
                if d.len() == TileFormat::Grayscale8Bit.byte_size() {
                    g.set_mask_tile(
                        coord,
                        Arc::new(TileData::from_raw_auto_compact(
                            TileFormat::Grayscale8Bit,
                            TileKind::Mask,
                            d,
                        )),
                    );
                }
            } else {
                g.remove_mask_tile(coord);
            }
        } else if let Some(real_lid) = raw_lid.strip_suffix("__impasto") {
            let g = grids
                .entry(real_lid.to_string())
                .or_insert_with(|| SparseLayerGrid::new(TileFormat::Color32Bit));
            if let Some(d) = after_data {
                if d.len() == TileFormat::Height16Float.byte_size() {
                    g.set_impasto_tile(
                        coord,
                        Arc::new(TileData::from_raw_auto_compact(
                            TileFormat::Height16Float,
                            TileKind::ImpastoHeight,
                            d,
                        )),
                    );
                }
            } else {
                g.remove_impasto_tile(coord);
            }
        } else {
            let g = grids
                .entry(raw_lid.to_string())
                .or_insert_with(|| SparseLayerGrid::new(fmt));
            if let Some(d) = after_data {
                // Only a frame that carries pixels may define the layer's storage format. A
                // removal-only frame (eraser cleared a tile) encodes a placeholder format and
                // used to silently convert 1-bit/grayscale layers to 32-bit color on recovery.
                g.format = fmt;
                if d.len() == fmt.byte_size() {
                    g.set_tile(
                        coord,
                        Arc::new(TileData::from_raw_auto_compact(fmt, TileKind::Raster, d)),
                    );
                }
            } else {
                g.remove_tile(coord);
            }
        }
    }

    Ok(())
}
