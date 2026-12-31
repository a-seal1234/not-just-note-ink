//! Saves drawing back into the Clip Studio Paint file it was opened from.
//!
//! The original file is the base: only pixels that differ from it are replaced, and everything
//! the app does not know stays as Clip Studio Paint wrote it. A change that cannot be stored is
//! an error, never a silent loss. The new file is read again and compared before it is returned.
//!
//! File layout: `CSFCHUNK`, file size, then `CHNKHead` (holds the database offset), one
//! `CHNKExta` per external record, `CHNKSQLi` (SQLite database) and `CHNKFoot`. The database
//! lists the offset of every external record and the byte size of every tile block.

use crate::clip_parser::{
    decompress_block_span, encode_utf16be_tagged, find_bytes, get_bytes, get_f64, get_i64,
    get_table_names, parse_clip_assembled, parse_offscreen_attribute, query_table, SqlRow,
};
use crate::native_docs::hydrate_assembled_document;
use ink_engine::io::{compositor_cpu::composite_document_downscaled_rgba, decode_png_rgba8};
use flate2::{write::ZlibEncoder, Compression};
use ink_engine::memory::ScratchBackend;
use ink_engine::tiles::{RectI32, TileCoord, TILE_PIXELS, TILE_SIZE};
use ink_engine::{Document, LayerNode, LayerNodeMeta, LayerType};
use rayon::prelude::*;
use rusqlite::{config::DbConfig, params, Connection, DatabaseName};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Write;

const FILE_HEADER_BYTES: usize = 24;
const CHUNK_HEADER_BYTES: usize = 16;
const TILE: i32 = TILE_SIZE as i32;
/// Two pictures of a page are the same if the mean colors of their cells differ by less.
const PREVIEW_TOLERANCE: u32 = 24;
const TILE_RGBA_BYTES: usize = TILE_PIXELS * 4;
/// Settings that only matter while working in the app. The pixels of masks are compared on their own.
const VIEW_KEYS: [&str; 9] = [
    "thumbnailUrl",
    "maskThumbnailUrl",
    "maskVersion",
    "collapsed",
    "isReference",
    "ownerPeerId",
    "ownerPeerName",
    "reservedByPeerId",
    "reservedByPeerName",
];

struct Chunk {
    name: [u8; 8],
    data: Vec<u8>,
}

fn be32(bytes: &[u8], at: usize) -> Result<u32, String> {
    let end = at.checked_add(4).ok_or_else(damaged)?;
    let raw = bytes.get(at..end).ok_or_else(damaged)?;
    Ok(u32::from_be_bytes(raw.try_into().unwrap()))
}

fn be64(bytes: &[u8], at: usize) -> Result<usize, String> {
    let end = at.checked_add(8).ok_or_else(damaged)?;
    let raw = bytes.get(at..end).ok_or_else(damaged)?;
    usize::try_from(u64::from_be_bytes(raw.try_into().unwrap())).map_err(|_| damaged())
}

fn damaged() -> String {
    "The Clip Studio Paint file is damaged or has an unknown layout".to_string()
}

// Container

fn read_chunks(file: &[u8]) -> Result<Vec<Chunk>, String> {
    if !file.starts_with(b"CSFCHUNK") || be64(file, 8)? != file.len() {
        return Err(damaged());
    }
    let mut chunks = Vec::new();
    let mut pos = FILE_HEADER_BYTES;
    while pos < file.len() {
        let start = pos + CHUNK_HEADER_BYTES;
        let len = be64(file, pos + 8)?;
        let end = start.checked_add(len).ok_or_else(damaged)?;
        let data = file.get(start..end).ok_or_else(damaged)?.to_vec();
        chunks.push(Chunk { name: file[pos..pos + 8].try_into().unwrap(), data });
        pos = end;
    }
    let names: Vec<_> = chunks.iter().map(|c| &c.name).collect();
    match names.as_slice() {
        [first, middle @ .., b"CHNKSQLi", b"CHNKFoot"]
            if *first == b"CHNKHead" && middle.iter().all(|n| *n == b"CHNKExta") => {}
        _ => return Err(damaged()),
    }
    if chunks[0].data.len() < 16 {
        return Err(damaged());
    }
    Ok(chunks)
}

fn write_chunks(chunks: &[Chunk]) -> Vec<u8> {
    let total = FILE_HEADER_BYTES
        + chunks.iter().map(|c| CHUNK_HEADER_BYTES + c.data.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(b"CSFCHUNK");
    out.extend_from_slice(&(total as u64).to_be_bytes());
    out.extend_from_slice(&(FILE_HEADER_BYTES as u64).to_be_bytes());
    for chunk in chunks {
        out.extend_from_slice(&chunk.name);
        out.extend_from_slice(&(chunk.data.len() as u64).to_be_bytes());
        out.extend_from_slice(&chunk.data);
    }
    out
}

/// Id and payload start of an external record.
fn external_id(data: &[u8]) -> Result<(String, usize), String> {
    let len = be64(data, 0)?;
    let end = len.checked_add(8).ok_or_else(damaged)?;
    let id = std::str::from_utf8(data.get(8..end).ok_or_else(damaged)?).map_err(|_| damaged())?;
    if be64(data, end)? != data.len() - end - 8 {
        return Err(damaged());
    }
    Ok((id.to_string(), end + 8))
}

// Tile blocks

struct Block {
    /// Index, unpacked size, width, height, has data.
    header: [u32; 5],
    packed: Option<Vec<u8>>,
}

struct BlockData {
    blocks: Vec<Block>,
    status: Vec<u32>,
}

impl BlockData {
    fn read(payload: &[u8]) -> Result<Self, String> {
        let begin = encode_utf16be_tagged("BlockDataBeginChunk");
        let status_tag = encode_utf16be_tagged("BlockStatus");
        let sum_tag = encode_utf16be_tagged("BlockCheckSum");
        let mut blocks = Vec::new();
        let (mut status, mut sums) = (None, None);
        let mut pos = 0;
        while pos < payload.len() {
            let rest = &payload[pos..];
            if rest.starts_with(&status_tag) {
                pos += read_table(rest, status_tag.len(), &mut status)?;
            } else if rest.starts_with(&sum_tag) {
                pos += read_table(rest, sum_tag.len(), &mut sums)?;
            } else {
                let size = be32(rest, 0)? as usize;
                let block = rest.get(4..size).ok_or_else(damaged)?;
                let at = begin.len();
                if !block.starts_with(&begin) {
                    return Err(damaged());
                }
                let mut header = [0u32; 5];
                for (i, value) in header.iter_mut().enumerate() {
                    *value = be32(block, at + 4 * i)?;
                }
                let packed = if header[4] != 0 {
                    let len = be32(block, at + 20)? as usize;
                    let end = (at + 24).checked_add(len).ok_or_else(damaged)?;
                    Some(block.get(at + 24..end).ok_or_else(damaged)?.to_vec())
                } else {
                    None
                };
                blocks.push(Block { header, packed });
                pos += size;
            }
        }
        let data = Self { blocks, status: status.ok_or_else(damaged)? };
        // Anything this module does not know would be lost by writing the payload again
        if data.status.len() != data.blocks.len() || data.write().0 != payload {
            return Err(damaged());
        }
        Ok(data)
    }

    /// The payload and the byte size of each block.
    fn write(&self) -> (Vec<u8>, Vec<u32>) {
        let begin = encode_utf16be_tagged("BlockDataBeginChunk");
        let end = encode_utf16be_tagged("BlockDataEndChunk");
        let mut out = Vec::new();
        let mut sizes = Vec::with_capacity(self.blocks.len());
        let mut sums = Vec::with_capacity(self.blocks.len());
        for block in &self.blocks {
            let data_len = block.packed.as_ref().map_or(0, |p| 4 + p.len());
            let size = (4 + begin.len() + 20 + data_len + end.len()) as u32;
            sizes.push(size);
            out.extend_from_slice(&size.to_be_bytes());
            out.extend_from_slice(&begin);
            block.header.iter().for_each(|v| out.extend_from_slice(&v.to_be_bytes()));
            if let Some(packed) = &block.packed {
                out.extend_from_slice(&(packed.len() as u32).to_be_bytes());
                out.extend_from_slice(packed);
            }
            out.extend_from_slice(&end);
            sums.push(block.packed.as_ref().map_or(0, |p| adler32(p)));
        }
        for (tag, values) in [("BlockStatus", &self.status), ("BlockCheckSum", &sums)] {
            out.extend_from_slice(&encode_utf16be_tagged(tag));
            for value in [12, values.len() as u32, 4].iter().chain(values.iter()) {
                out.extend_from_slice(&value.to_be_bytes());
            }
        }
        (out, sizes)
    }
}

/// Reads one of the tables behind the blocks and returns its length in bytes.
fn read_table(bytes: &[u8], tag: usize, out: &mut Option<Vec<u32>>) -> Result<usize, String> {
    let count = be32(bytes, tag + 4)? as usize;
    if be32(bytes, tag)? != 12 || be32(bytes, tag + 8)? != 4 || count > bytes.len() / 4 {
        return Err(damaged());
    }
    let start = tag + 12;
    let values = (0..count).map(|i| be32(bytes, start + 4 * i)).collect::<Result<Vec<_>, _>>()?;
    *out = Some(values);
    Ok(start + 4 * count)
}

fn adler32(bytes: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    // 5552 is the most bytes that cannot overflow before the modulo
    for part in bytes.chunks(5552) {
        for &byte in part {
            a += u32::from(byte);
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    (b << 16) | a
}

/// Length prefix and zlib stream, as stored in a block.
fn pack_tile(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = ZlibEncoder::new(vec![0u8; 4], Compression::fast());
    encoder.write_all(raw).map_err(|e| e.to_string())?;
    let mut out = encoder.finish().map_err(|e| e.to_string())?;
    let len = (out.len() - 4) as u32;
    out[..4].copy_from_slice(&len.to_le_bytes());
    Ok(out)
}

fn unpack_tile(packed: &[u8]) -> Result<Vec<u8>, String> {
    let mut framed = (packed.len() as u32).to_be_bytes().to_vec();
    framed.extend_from_slice(packed);
    decompress_block_span(&framed).ok_or_else(damaged)
}

// Pixels

#[derive(Debug, Clone, Copy, PartialEq)]
enum TileLayout {
    /// Alpha plane, then B, G, R and an unused byte per pixel.
    Color,
    /// Alpha plane and gray plane.
    Gray,
    /// Alpha bits and white bits.
    Mono,
    /// Alpha plane, the ink color belongs to the layer.
    AlphaOnly,
    /// Alpha bits, the ink color belongs to the layer.
    MonoAlphaOnly,
}

impl TileLayout {
    fn from_attribute(attribute: &[u8]) -> Result<Self, String> {
        let tag = encode_utf16be_tagged("Parameter");
        let at = find_bytes(attribute, &tag, 0).ok_or_else(damaged)? + tag.len();
        // Channel order, and whether pixels are packed as bits
        match (be32(attribute, at + 16)?, be32(attribute, at + 72)?) {
            (33, 0) => Ok(Self::Color),
            (17, 0) => Ok(Self::Gray),
            (17, 1) => Ok(Self::Mono),
            (1, 0) => Ok(Self::AlphaOnly),
            (1, 1) => Ok(Self::MonoAlphaOnly),
            _ => Err(damaged()),
        }
    }

    fn bytes(self) -> usize {
        match self {
            Self::Color => TILE_PIXELS * 5,
            Self::Gray => TILE_PIXELS * 2,
            Self::Mono => TILE_PIXELS / 4,
            Self::AlphaOnly => TILE_PIXELS,
            Self::MonoAlphaOnly => TILE_PIXELS / 8,
        }
    }

    fn put(self, raw: &mut [u8], pixel: usize, [r, g, b, a]: [u8; 4]) {
        let set_bit = |raw: &mut [u8], plane: usize, on: bool| {
            let bit = 0x80u8 >> (pixel & 7);
            let byte = &mut raw[plane + (pixel >> 3)];
            *byte = if on { *byte | bit } else { *byte & !bit };
        };
        let ink = a >= 128;
        match self {
            Self::Color => {
                raw[pixel] = a;
                let bgrx = if a == 0 { [0; 4] } else { [b, g, r, 0] };
                raw[TILE_PIXELS + 4 * pixel..][..4].copy_from_slice(&bgrx);
            }
            Self::Gray => {
                raw[pixel] = a;
                raw[TILE_PIXELS + pixel] = if a == 0 { 0 } else { luma(r, g, b) };
            }
            Self::Mono => {
                set_bit(raw, 0, ink);
                set_bit(raw, TILE_PIXELS / 8, ink && luma(r, g, b) >= 128);
            }
            Self::AlphaOnly => raw[pixel] = a,
            Self::MonoAlphaOnly => set_bit(raw, 0, ink),
        }
    }

    /// Whether a stored pixel is seen on a layer that shows only some of its `[black, white]` inks.
    fn shows(self, raw: &[u8], pixel: usize, [black, white]: [bool; 2]) -> bool {
        let bit = |plane: usize| raw[plane + (pixel >> 3)] & (0x80 >> (pixel & 7)) != 0;
        match self {
            Self::Color => raw[pixel] != 0,
            Self::Gray => {
                let gray = raw[TILE_PIXELS + pixel];
                raw[pixel] != 0 && ((black && gray < 255) || (white && gray > 0))
            }
            Self::Mono => bit(0) && if bit(TILE_PIXELS / 8) { white } else { black },
            Self::AlphaOnly => raw[pixel] != 0 && (black || white),
            Self::MonoAlphaOnly => bit(0) && (black || white),
        }
    }

    /// Whether `stored` is what a layer of this color type keeps of `drawn`.
    fn keeps(self, drawn: [u8; 4], stored: [u8; 4]) -> bool {
        let [r, g, b, a] = drawn;
        if same_pixel(drawn, stored) {
            return true;
        }
        let expected = match self {
            Self::Color => return false,
            // The one ink of the layer has to be the color that was drawn
            Self::AlphaOnly => return drawn == stored,
            Self::MonoAlphaOnly if a < 128 => return stored[3] == 0,
            Self::MonoAlphaOnly => return stored[3] != 0 && drawn[..3] == stored[..3],
            Self::Gray => [luma(r, g, b); 3],
            Self::Mono if a < 128 => return stored[3] == 0,
            Self::Mono => {
                let white = luma(r, g, b) >= 128;
                // Ink that the layer hides reads as empty: it would stay in the file unseen
                return stored == if white { [255; 4] } else { [0, 0, 0, 255] };
            }
        };
        stored == [expected[0], expected[1], expected[2], a]
    }
}

fn luma(r: u8, g: u8, b: u8) -> u8 {
    if r == g && g == b {
        return r;
    }
    ((u32::from(r) * 19595 + u32::from(g) * 38470 + u32::from(b) * 7471 + 32768) >> 16) as u8
}

fn same_pixel(a: [u8; 4], b: [u8; 4]) -> bool {
    a == b || (a[3] == 0 && b[3] == 0)
}

fn pixel(tile: &[u8], index: usize) -> [u8; 4] {
    tile[4 * index..4 * index + 4].try_into().unwrap()
}

fn read_tile(
    layer: &LayerNode,
    coord: TileCoord,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<u8>, String> {
    let rect = RectI32::new(coord.tx * TILE, coord.ty * TILE, TILE as u32, TILE as u32);
    layer.grid.read_rgba8_rect(rect, false, scratch)
}

/// Tiles that one of the two layers has pixels in, also outside the canvas.
fn used_tiles(a: &LayerNode, b: &LayerNode) -> Vec<TileCoord> {
    let keys = a.grid.tiles.keys().chain(b.grid.tiles.keys());
    let set: BTreeSet<(i32, i32)> = keys.map(|c| (c.ty, c.tx)).collect();
    set.into_iter().map(|(y, x)| TileCoord::new(x, y)).collect()
}

fn on_canvas(document: &Document, coord: TileCoord, index: usize) -> bool {
    let x = i64::from(coord.tx) * i64::from(TILE) + (index as i64 % i64::from(TILE));
    let y = i64::from(coord.ty) * i64::from(TILE) + (index as i64 / i64::from(TILE));
    (0..i64::from(document.dimensions.width)).contains(&x)
        && (0..i64::from(document.dimensions.height)).contains(&y)
}

// Changes that cannot be stored

fn layer_settings(meta: &LayerNodeMeta) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    match serde_json::to_value(meta).map_err(|e| e.to_string())? {
        serde_json::Value::Object(mut map) => {
            map.values_mut().for_each(unify_numbers);
            // A missing setting and one that is off are the same
            map.retain(|key, value| {
                !VIEW_KEYS.contains(&key.as_str()) && !value.is_null() && *value != false
            });
            // An effect that was tried and turned off again leaves its values behind
            if map.get("colorLabel").is_some_and(|label| label == "none") {
                map.remove("colorLabel");
            }
            // Trying another kind of tone leaves values behind that this kind does not use
            if map.get("toneDensityType").is_some_and(|kind| kind == "specified") {
                map.retain(|key, _| !matches!(key.as_str(), "toneWhite" | "tonePosterize"));
            } else {
                map.remove("toneDensity");
            }
            let shape = map.get("toneDotShape").cloned().unwrap_or_default();
            let is_mixed = map.get("toneTextureMix").and_then(|mix| mix.as_f64()).is_some_and(|mix| mix > 0.0);
            map.retain(|key, value| match key.as_str() {
                // The defaults of the tone panel are the same as no value
                "toneNoiseSize" => shape == "noise" && value.as_f64() != Some(2.0),
                "toneNoiseFactor" => shape == "noise" && value.as_f64() != Some(30.0),
                "toneTextureMix" => is_mixed && shape != "noise" && shape != "texture",
                key if key.starts_with("toneTexture") => shape == "texture" || (is_mixed && shape != "noise"),
                _ => true,
            });
            if !map.contains_key("layerColorEnabled") {
                map.retain(|key, _| !matches!(key.as_str(), "layerColor" | "layerSubColor"));
            }
            if map.get("expressionColor").is_some_and(|mode| mode == "color") {
                map.remove("expressionColor");
            }
            if map.get("expressionColor").is_none_or(|mode| mode != "monochrome") {
                map.retain(|key, _| !key.starts_with("mono"));
            }
            map.retain(|key, value| match key.as_str() {
                "tonePosterize" => value.as_array().is_none_or(|steps| !steps.is_empty()),
                "toneOffsetX" | "toneOffsetY" => value.as_f64() != Some(0.0),
                _ => true,
            });
            if !map.contains_key("toneEnabled") {
                map.retain(|key, _| !key.starts_with("tone") && key != "isToneLayer");
            }
            Ok(map)
        }
        _ => Err("Unexpected layer settings".to_string()),
    }
}

/// Layers that went through the interface have 50 where the import wrote 50.0.
fn unify_numbers(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Number(n) => {
            if let Some(float) = n.as_f64().and_then(serde_json::Number::from_f64) {
                *n = float;
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(unify_numbers),
        serde_json::Value::Object(map) => map.values_mut().for_each(unify_numbers),
        _ => {}
    }
}

fn unsupported<T>(what: &str) -> Result<T, String> {
    Err(format!("Clip Studio Paint files cannot store this yet: {what}"))
}

fn check_supported(
    document: &Document,
    original: &Document,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    if document.dimensions != original.dimensions {
        return unsupported("a changed canvas size or resolution");
    }
    if document.color_mode != original.color_mode {
        return unsupported("a changed color mode of the document");
    }
    if document.canvas_texture.is_some() {
        return unsupported("a canvas texture");
    }
    // A timeline that was turned off again leaves a marker behind
    if document.animation_timeline.as_ref().is_some_and(|t| !t.is_null() && t["disabled"] != true) {
        return unsupported("an animation timeline");
    }
    let ids = |d: &Document| d.layers.iter().map(|l| l.meta.id.clone()).collect::<Vec<_>>();
    if ids(document) != ids(original) {
        return unsupported("added, deleted, merged or moved layers");
    }
    for (layer, before) in document.layers.iter().zip(&original.layers) {
        let name = &layer.meta.name;
        let (now, old) = (layer_settings(&layer.meta)?, layer_settings(&before.meta)?);
        let keys: BTreeSet<_> = now.keys().chain(old.keys()).collect();
        if let Some(key) = keys.into_iter().find(|k| now.get(*k) != old.get(*k)) {
            return unsupported(&format!("the changed setting \"{key}\" of layer \"{name}\""));
        }
        if layer.grid.has_impasto() {
            return unsupported(&format!("the thick paint of layer \"{name}\""));
        }
        if layer.grid.has_mask {
            let rect = RectI32::new(0, 0, document.dimensions.width, document.dimensions.height);
            if layer.grid.read_mask8_rect(rect, scratch)? != before.grid.read_mask8_rect(rect, scratch)? {
                return unsupported(&format!("the changed mask of layer \"{name}\""));
            }
        }
    }
    Ok(())
}

// Database

fn open_database(bytes: &[u8]) -> Result<Connection, String> {
    let error = |e: rusqlite::Error| format!("Failed to open the layer database: {e}");
    let mut db = Connection::open_in_memory().map_err(error)?;
    // The file can come from anyone: its schema must not run code
    for (option, on) in [
        (DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true),
        (DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false),
        (DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER, false),
        (DbConfig::SQLITE_DBCONFIG_ENABLE_VIEW, false),
    ] {
        db.set_db_config(option, on).map_err(error)?;
    }
    let raw = unsafe { rusqlite::ffi::sqlite3_malloc64(bytes.len() as u64) } as *mut u8;
    let raw = std::ptr::NonNull::new(raw).ok_or_else(|| "Out of memory".to_string())?;
    // SAFETY: `raw` was just allocated by SQLite with `bytes.len()` bytes
    let owned = unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), raw.as_ptr(), bytes.len());
        rusqlite::serialize::OwnedData::from_raw_nonnull(raw, bytes.len())
    };
    db.deserialize(DatabaseName::Main, owned, false).map_err(error)?;
    Ok(db)
}

/// Where the pixels of a raster layer are stored.
struct Target {
    first_level: i64,
    offscreen_id: i64,
    attribute: Vec<u8>,
    external_id: String,
    offset: (i32, i32),
    /// Whether the layer shows its black and its white ink.
    shown_inks: [bool; 2],
}

struct LayerTable {
    rows: HashMap<i64, SqlRow>,
    offsets: HashMap<i64, (f64, f64)>,
}

impl LayerTable {
    fn load(db: &Connection) -> Self {
        let tables = get_table_names(db);
        let rows: HashMap<i64, SqlRow> = query_table(db, &tables, "Layer")
            .into_iter()
            .map(|row| (get_i64(&row, &["MainId"], -1), row))
            .collect();
        let root = query_table(db, &tables, "Canvas")
            .first()
            .map_or(0, |c| get_i64(c, &["CanvasRootFolder"], 0));

        // Moving a folder moves its layers: add up the offsets from the root down
        let mut offsets = HashMap::new();
        let mut open = vec![(root, (0.0, 0.0))];
        while let Some((id, parent)) = open.pop() {
            let Some(row) = rows.get(&id).filter(|_| !offsets.contains_key(&id)) else { continue };
            let own = (
                parent.0 + get_f64(row, &["LayerOffsetX", "LayerMoveOffsetX"], 0.0),
                parent.1 + get_f64(row, &["LayerOffsetY", "LayerMoveOffsetY"], 0.0),
            );
            offsets.insert(id, own);
            let mut child = get_i64(row, &["LayerFirstChildIndex"], 0);
            let mut seen = HashSet::new();
            while child > 0 && seen.insert(child) {
                open.push((child, own));
                child = rows.get(&child).map_or(0, |r| get_i64(r, &["LayerNextIndex"], 0));
            }
        }
        Self { rows, offsets }
    }

    fn target(&self, db: &Connection, layer: &LayerNode) -> Result<Target, String> {
        let name = &layer.meta.name;
        let refuse = || format!("Drawing on layer \"{name}\" cannot be saved in a Clip Studio Paint file yet");
        let id = layer.meta.id.strip_prefix("csp-layer-").and_then(|r| r.split_once('-'));
        let id: i64 = id.and_then(|(id, _)| id.parse().ok()).ok_or_else(refuse)?;
        let row = self.rows.get(&id).ok_or_else(refuse)?;
        let base = self.offsets.get(&id).ok_or_else(refuse)?;
        // Other layer types are drawn by Clip Studio Paint from their own data
        if layer.meta.layer_type != LayerType::Raster
            || !matches!(get_i64(row, &["LayerType"], 1), 1 | 3)
        {
            return Err(refuse());
        }
        let (offscreen_id, attribute, external_id, first_level) = db
            .query_row(
                "SELECT o.MainId, o.Attribute, CAST(o.BlockData AS TEXT), i.MainId FROM Mipmap m
                 JOIN MipmapInfo i ON i.MainId = m.BaseMipmapInfo
                 JOIN Offscreen o ON o.MainId = i.Offscreen WHERE m.MainId = ?1",
                [get_i64(row, &["LayerRenderMipmap"], 0)],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| refuse())?;
        let offset = |base: f64, keys: &[&str]| (base + get_f64(row, keys, 0.0)).round() as i32;
        Ok(Target {
            first_level,
            offscreen_id,
            attribute,
            external_id,
            offset: (
                offset(base.0, &["LayerRenderOffscrOffsetX", "LayerRenderOffsetX"]),
                offset(base.1, &["LayerRenderOffscrOffsetY", "LayerRenderOffsetY"]),
            ),
            shown_inks: ["LayerColorTypeBlackChecked", "LayerColorTypeWhiteChecked"].map(|ink| {
                !matches!(get_i64(row, &["LayerColorTypeIndex"], 0), 1 | 2) || get_i64(row, &[ink], 1) != 0
            }),
        })
    }
}

/// Names of the records of a layer in all zoom levels, starting at `level`.
fn stored_levels(db: &Connection, mut level: i64) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    while level > 0 && seen.insert(level) {
        let row = db.query_row(
            "SELECT CAST(o.BlockData AS TEXT), i.NextIndex FROM MipmapInfo i
             JOIN Offscreen o ON o.MainId = i.Offscreen WHERE i.MainId = ?1",
            [level],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?)),
        );
        let Ok((name, next)) = row else { break };
        names.extend(name);
        level = next.unwrap_or(0);
    }
    names
}

/// The part of a tile block that lies on the canvas. `x` and `y` are its corner on the canvas.
fn canvas_part(x: i32, y: i32, canvas: RectI32) -> RectI32 {
    RectI32::new(x, y, TILE as u32, TILE as u32).intersect(canvas)
}

/// Writes a layer into its tile blocks, one block at a time: a filled page has too many pixels to
/// collect them first. `changed` holds the canvas tiles that differ from the file.
fn apply_edits(
    data: &mut BlockData,
    target: &Target,
    layout: TileLayout,
    (layer, before): (&LayerNode, &LayerNode),
    changed: &[TileCoord],
    canvas: RectI32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    let name = &layer.meta.name;
    let attr = parse_offscreen_attribute(Some(&target.attribute), 0, 0);
    let (columns, rows) = (attr.block_grid_width as i32, attr.block_grid_height as i32);
    if columns.max(0) as usize * rows.max(0) as usize != data.blocks.len() {
        return Err(damaged());
    }
    if attr.init_do_initialize && attr.init_alpha > 0 {
        return Err(format!("Drawing on the filled layer \"{name}\" cannot be saved in a Clip Studio Paint file yet"));
    }

    // Clip Studio Paint keeps art beyond the canvas that the app never shows. It has to go when
    // the layer was cleared, or it would come back there. Ink that the layer hides stays.
    let hides_ink = match layout {
        TileLayout::Color => false,
        TileLayout::Gray | TileLayout::Mono => target.shown_inks.contains(&false),
        TileLayout::AlphaOnly | TileLayout::MonoAlphaOnly => target.shown_inks == [false; 2],
    };
    let cleared = is_empty(layer, scratch)?;
    if cleared && !hides_ink {
        for block in &mut data.blocks {
            block.header[4] = 0;
            block.packed = None;
        }
        return Ok(());
    }

    // A canvas tile can touch up to four blocks
    let mut touched = BTreeSet::new();
    for coord in changed {
        let (x, y) = (coord.tx * TILE - target.offset.0, coord.ty * TILE - target.offset.1);
        for (px, py) in [(x, y), (x + TILE - 1, y), (x, y + TILE - 1), (x + TILE - 1, y + TILE - 1)] {
            touched.insert((px.div_euclid(TILE), py.div_euclid(TILE)));
        }
    }
    let packed = touched
        .into_par_iter()
        .map(|(column, row)| {
            let (left, top) = (column * TILE, row * TILE);
            let rect = canvas_part(left + target.offset.0, top + target.offset.1, canvas);
            if rect.is_empty() {
                return Ok(None);
            }
            let now = layer.grid.read_rgba8_rect(rect, false, scratch)?;
            let old = before.grid.read_rgba8_rect(rect, false, None)?;
            let inside = (0..columns).contains(&column) && (0..rows).contains(&row);
            let block = if inside { (row * columns + column) as usize } else { 0 };
            let mut raw = None;
            for i in 0..now.len() / 4 {
                let rgba = pixel(&now, i);
                let (was, bits) = (pixel(&old, i), matches!(layout, TileLayout::Mono | TileLayout::MonoAlphaOnly));
                // Faint paint does not show on a layer of bits, but there can be hidden ink below
                if same_pixel(rgba, was) || (bits && rgba[3] < 128 && was[3] == 0) {
                    continue;
                }
                let x = rect.x - target.offset.0 + (i % rect.width as usize) as i32;
                let y = rect.y - target.offset.1 + (i / rect.width as usize) as i32;
                if !inside || x >= attr.bitmap_width as i32 || y >= attr.bitmap_height as i32 {
                    return Err(format!(
                        "Layer \"{name}\" was moved in Clip Studio Paint and has no room for all of the drawing"
                    ));
                }
                if raw.is_none() {
                    let bytes = match &data.blocks[block].packed {
                        Some(packed) => unpack_tile(packed)?,
                        None => vec![0u8; layout.bytes()],
                    };
                    if bytes.len() != layout.bytes() {
                        return Err(damaged());
                    }
                    raw = Some(bytes);
                }
                if let Some(raw) = &mut raw {
                    layout.put(raw, ((y - top) * TILE + x - left) as usize, rgba);
                }
            }
            raw.map(|raw| Ok((block, pack_tile(&raw)?))).transpose()
        })
        .collect::<Result<Vec<_>, String>>()?;
    for (block, bytes) in packed.into_iter().flatten() {
        data.blocks[block].header[4] = 1;
        data.blocks[block].packed = Some(bytes);
    }
    if cleared {
        data.blocks.par_iter_mut().enumerate().try_for_each(|(index, block)| {
            let Some(packed) = &block.packed else { return Ok(()) };
            let mut raw = unpack_tile(packed)?;
            if raw.len() != layout.bytes() {
                return Err(damaged());
            }
            let (column, row) = (index as i32 % columns, index as i32 / columns);
            let (left, top) = (column * TILE + target.offset.0, row * TILE + target.offset.1);
            let part = canvas_part(left, top, canvas);
            let mut erased = false;
            for i in 0..TILE_PIXELS {
                let (x, y) = (left + i as i32 % TILE, top + i as i32 / TILE);
                let inside = (part.x..part.x + part.width as i32).contains(&x)
                    && (part.y..part.y + part.height as i32).contains(&y);
                if !inside && layout.shows(&raw, i, target.shown_inks) {
                    layout.put(&mut raw, i, [0; 4]);
                    erased = true;
                }
            }
            if erased {
                block.packed = Some(pack_tile(&raw)?);
            }
            Ok(())
        })?;
    }
    Ok(())
}

fn is_empty(layer: &LayerNode, scratch: Option<&dyn ScratchBackend>) -> Result<bool, String> {
    let coords: Vec<TileCoord> = layer.grid.tiles.keys().copied().collect();
    let drawn = coords.into_par_iter().map(|coord| {
        let tile = read_tile(layer, coord, scratch)?;
        Ok((0..TILE_PIXELS).any(|i| tile[4 * i + 3] != 0))
    });
    drawn.try_reduce(|| false, |a, b| Ok(a || b)).map(|drawn| !drawn)
}

/// Mean color of the cells of a grid over a picture on white paper.
fn mean_colors(width: u32, height: u32, rgba: &[u8]) -> Vec<[u32; 3]> {
    const CELLS: usize = 32;
    let (width, height) = (width as usize, height as usize);
    let mut sums = vec![[0u64; 4]; CELLS * CELLS];
    for (i, px) in rgba.chunks_exact(4).enumerate() {
        let sum = &mut sums[i / width * CELLS / height * CELLS + i % width * CELLS / width];
        for c in 0..3 {
            sum[c] += u64::from(px[c]) * u64::from(px[3]) + 255 * (255 - u64::from(px[3]));
        }
        sum[3] += 255;
    }
    sums.iter().map(|s| std::array::from_fn(|c| (s[c] / s[3].max(1)) as u32)).collect()
}

/// The app does not draw every effect. If its picture of the original page differs from the stored
/// one, that one is closer to the page than a new one.
fn draws_preview_alike(db: &Connection, original: &Document) -> Result<bool, String> {
    let Some((stored_width, stored_height, stored)) =
        embedded_preview(db).and_then(|image| decode_png_rgba8(&image).ok())
    else {
        return Ok(false);
    };
    let size = stored_width.max(stored_height);
    let (width, height, own) = composite_document_downscaled_rgba(original, size, true, None)?;
    let (own, stored) = (mean_colors(width, height, &own), mean_colors(stored_width, stored_height, &stored));
    Ok(own.iter().flatten().zip(stored.iter().flatten()).all(|(a, b)| a.abs_diff(*b) <= PREVIEW_TOLERANCE))
}

/// Replaces the picture of the whole page that file browsers show. `saved` is the document as the
/// file has it: gray layers have lost their colors there.
fn update_preview(db: &Connection, saved: &Document) -> Result<(), String> {
    let error = |e: rusqlite::Error| format!("Failed to update the preview: {e}");
    let first = "rowid = (SELECT rowid FROM CanvasPreview LIMIT 1)";
    let size: i64 = db
        .query_row(&format!("SELECT MAX(ImageWidth, ImageHeight) FROM CanvasPreview WHERE {first}"), [], |r| r.get(0))
        .map_err(error)?;
    let size = u32::try_from(size).ok().filter(|s| (1..=20_000).contains(s)).ok_or_else(damaged)?;
    let (width, height, png) = saved.render_flattened_png(size, true, None)?;
    db.execute(
        &format!("UPDATE CanvasPreview SET ImageData = ?1, ImageWidth = ?2, ImageHeight = ?3 WHERE {first}"),
        params![png, width, height],
    )
    .map_err(error)?;
    Ok(())
}

/// The picture of the whole page, a PNG or JPEG.
fn embedded_preview(db: &Connection) -> Option<Vec<u8>> {
    let rows = query_table(db, &get_table_names(db), "CanvasPreview");
    let image = get_bytes(rows.first()?, &["ImageData"])?;
    (image.starts_with(b"\x89PNG") || image.starts_with(b"\xff\xd8\xff")).then(|| image.to_vec())
}

/// Replaces the block sizes in the attribute record.
fn set_block_sizes(attribute: &mut [u8], sizes: &[u32]) -> Result<(), String> {
    let tag = encode_utf16be_tagged("BlockSize");
    let at = find_bytes(attribute, &tag, 0).ok_or_else(damaged)? + tag.len();
    if be32(attribute, at)? != 12 || be32(attribute, at + 4)? as usize != sizes.len() {
        return Err(damaged());
    }
    let table = attribute.get_mut(at + 12..at + 12 + 4 * sizes.len()).ok_or_else(damaged)?;
    for (slot, size) in table.chunks_exact_mut(4).zip(sizes) {
        slot.copy_from_slice(&size.to_be_bytes());
    }
    Ok(())
}

pub(crate) fn open_original(file: &[u8]) -> Result<Document, String> {
    Ok(hydrate_assembled_document(parse_clip_assembled(file)?, "clip", "clip", 1).0)
}

/// Returns `file` with the drawing of `document`, which was opened from it, and its page preview.
pub fn save_into_clip(
    file: &[u8],
    document: &Document,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(Vec<u8>, Option<Vec<u8>>), String> {
    let original = open_original(file)?;
    check_supported(document, &original, scratch)?;

    let mut chunks = read_chunks(file)?;
    let database = chunks.len() - 2;
    let db = open_database(&chunks[database].data)?;
    let sql = |e: rusqlite::Error| format!("Failed to update the layer database: {e}");
    let table = LayerTable::load(&db);
    let mut external = HashMap::new();
    for (i, chunk) in chunks[..database].iter().enumerate().skip(1) {
        external.insert(external_id(&chunk.data)?.0, i);
    }

    let canvas = RectI32::new(0, 0, document.dimensions.width, document.dimensions.height);
    let mut layouts: HashMap<usize, TileLayout> = HashMap::new();
    for (index, (layer, before)) in document.layers.iter().zip(&original.layers).enumerate() {
        let changed = used_tiles(layer, before)
            .into_par_iter()
            .map(|coord| {
                let (now, old) = (read_tile(layer, coord, scratch)?, read_tile(before, coord, None)?);
                debug_assert_eq!(now.len(), TILE_RGBA_BYTES);
                let mut changed = false;
                for i in 0..TILE_PIXELS {
                    let rgba = pixel(&now, i);
                    if same_pixel(rgba, pixel(&old, i)) {
                        continue;
                    }
                    if on_canvas(document, coord, i) {
                        changed = true;
                    } else if rgba[3] != 0 {
                        // Brushes stop at the edge: this was moved there and would be cut off
                        return unsupported(&format!(
                            "art of layer \"{}\" that reaches beyond the canvas",
                            layer.meta.name
                        ));
                    }
                }
                Ok(changed.then_some(coord))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let changed: Vec<TileCoord> = changed.into_iter().flatten().collect();
        if changed.is_empty() {
            continue;
        }

        let mut target = table.target(&db, layer)?;
        let layout = TileLayout::from_attribute(&target.attribute)?;
        let chunk = *external.get(&target.external_id).ok_or_else(damaged)?;
        // Clip Studio Paint makes the smaller versions of a layer itself. A file that has them
        // stored would go on showing the old drawing when zoomed out.
        if stored_levels(&db, target.first_level).iter().filter(|id| external.contains_key(*id)).count() > 1 {
            let name = &layer.meta.name;
            return unsupported(&format!("layer \"{name}\" with its smaller zoom levels in the file"));
        }
        let start = external_id(&chunks[chunk].data)?.1;
        let mut data = BlockData::read(&chunks[chunk].data[start..])?;
        apply_edits(&mut data, &target, layout, (layer, before), &changed, canvas, scratch)?;

        let (payload, sizes) = data.write();
        set_block_sizes(&mut target.attribute, &sizes)?;
        let record = &mut chunks[chunk].data;
        record.truncate(start);
        record[start - 8..].copy_from_slice(&(payload.len() as u64).to_be_bytes());
        record.extend_from_slice(&payload);
        db.execute(
            "UPDATE Offscreen SET Attribute = ?1 WHERE MainId = ?2",
            params![target.attribute, target.offscreen_id],
        )
        .map_err(sql)?;
        layouts.insert(index, layout);
    }
    if layouts.is_empty() {
        return Ok((file.to_vec(), embedded_preview(&db)));
    }

    // The pages can be large: the original is not needed next to the reopened file
    let redraw_preview = draws_preview_alike(&db, &original)?;
    drop(original);

    // Records behind a changed one have moved
    let mut pos = FILE_HEADER_BYTES;
    for chunk in &chunks[..database] {
        if &chunk.name == b"CHNKExta" {
            let changed = db
                .execute(
                    "UPDATE ExternalChunk SET Offset = ?1 WHERE CAST(ExternalID AS TEXT) = ?2",
                    params![pos as i64, external_id(&chunk.data)?.0],
                )
                .map_err(sql)?;
            if changed != 1 {
                return Err(damaged());
            }
        }
        pos += CHUNK_HEADER_BYTES + chunk.data.len();
    }
    chunks[0].data[8..16].copy_from_slice(&(pos as u64).to_be_bytes());
    chunks[database].data = db.serialize(DatabaseName::Main).map_err(sql)?.to_vec();
    let mut saved = write_chunks(&chunks);
    let reopened = verify(&saved, document, &layouts, scratch)?;
    if redraw_preview {
        // The database is the last record with an offset, so nothing else moves
        update_preview(&db, &reopened)?;
        chunks[database].data = db.serialize(DatabaseName::Main).map_err(sql)?.to_vec();
        saved = write_chunks(&chunks);
    }
    Ok((saved, embedded_preview(&db)))
}

/// Opens the new file and compares it with the document pixel by pixel. Returns the opened file.
fn verify(
    saved: &[u8],
    document: &Document,
    layouts: &HashMap<usize, TileLayout>,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Document, String> {
    let failed = || "The saved file did not match the drawing, nothing was written".to_string();
    let reopened = open_original(saved)?;
    check_supported(document, &reopened, scratch).map_err(|_| failed())?;
    for (index, (layer, stored)) in document.layers.iter().zip(&reopened.layers).enumerate() {
        let layout = layouts.get(&index);
        let coords = used_tiles(layer, stored);
        coords.into_par_iter().try_for_each(|coord| {
            let now = read_tile(layer, coord, scratch)?;
            let new = read_tile(stored, coord, None)?;
            let good = (0..TILE_PIXELS).all(|i| {
                let (drawn, kept) = (pixel(&now, i), pixel(&new, i));
                !on_canvas(document, coord, i)
                    || layout.map_or_else(|| same_pixel(drawn, kept), |l| l.keeps(drawn, kept))
            });
            if good {
                Ok(())
            } else {
                let name = &layer.meta.name;
                Err(format!("The drawing on layer \"{name}\" does not fit the settings of that layer in Clip Studio Paint"))
            }
        })?;
    }
    Ok(reopened)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ink_engine::tiles::TileFormat;

    const COLOR: [u32; 2] = [33, 0];
    const GRAY: [u32; 2] = [17, 0];
    const MONO: [u32; 2] = [17, 1];
    const RED: [u8; 4] = [230, 30, 40, 255];

    fn save(file: &[u8], document: &Document, scratch: Option<&dyn ScratchBackend>) -> Result<Vec<u8>, String> {
        save_into_clip(file, document, scratch).map(|(saved, _)| saved)
    }

    struct Raster {
        id: i64,
        layout: [u32; 2],
        offset: (i32, i32),
        /// Unpacked tile per block.
        tiles: Vec<Option<Vec<u8>>>,
    }

    fn attribute(layout: [u32; 2], sizes: &[u32]) -> Vec<u8> {
        let mut out = vec![0u8; 16];
        out.extend(encode_utf16be_tagged("Parameter"));
        let mut parameter = [0u32; 20];
        parameter[..6].copy_from_slice(&[512, 512, 2, 2, layout[0], 1]);
        parameter[18] = layout[1];
        parameter.iter().for_each(|v| out.extend(v.to_be_bytes()));
        out.extend(encode_utf16be_tagged("InitColor"));
        [20u32, 0, 0, 0, 4].iter().for_each(|v| out.extend(v.to_be_bytes()));
        out.extend(encode_utf16be_tagged("BlockSize"));
        [12, sizes.len() as u32, 4].iter().chain(sizes).for_each(|v| out.extend(v.to_be_bytes()));
        out
    }

    /// A 512 x 512 file. Layer 9 is a folder moved by (10, 20) that holds the layers with odd ids.
    fn build(rasters: &[Raster], sql: &str) -> Vec<u8> {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE Canvas (CanvasWidth REAL, CanvasHeight REAL, CanvasResolution REAL,
                CanvasUnit INTEGER, CanvasRootFolder INTEGER);
             CREATE TABLE Layer (MainId INTEGER, LayerName TEXT, LayerFolder INTEGER,
                LayerFirstChildIndex INTEGER, LayerNextIndex INTEGER, LayerType INTEGER,
                LayerOffsetX INTEGER DEFAULT 0, LayerOffsetY INTEGER DEFAULT 0,
                LayerRenderMipmap INTEGER DEFAULT 0, LayerColorTypeIndex INTEGER DEFAULT 0);
             CREATE TABLE Mipmap (MainId INTEGER, BaseMipmapInfo INTEGER);
             CREATE TABLE MipmapInfo (MainId INTEGER, Offscreen INTEGER, ThisScale REAL, NextIndex INTEGER);
             CREATE TABLE Offscreen (MainId INTEGER, LayerId INTEGER, BlockData BLOB, Attribute BLOB);
             CREATE TABLE ExternalChunk (ExternalID BLOB, Offset INTEGER);
             INSERT INTO Canvas VALUES (512, 512, 300, 0, 100);",
        )
        .unwrap();
        let mut chunks = vec![Chunk { name: *b"CHNKHead", data: vec![0; 40] }];
        for raster in rasters {
            let blocks: Vec<Block> = raster
                .tiles
                .iter()
                .enumerate()
                .map(|(i, tile)| Block {
                    header: [i as u32, 0, 256, 256, u32::from(tile.is_some())],
                    packed: tile.as_ref().map(|t| pack_tile(t).unwrap()),
                })
                .collect();
            let status = vec![1; blocks.len()];
            let (payload, sizes) = BlockData { blocks, status }.write();
            let ext = format!("extrnlid{:032}", raster.id);
            let mut data = 40u64.to_be_bytes().to_vec();
            data.extend(ext.as_bytes());
            data.extend((payload.len() as u64).to_be_bytes());
            data.extend(payload);
            chunks.push(Chunk { name: *b"CHNKExta", data });
            let id = raster.id;
            db.execute("INSERT INTO Mipmap VALUES (?1, ?1)", [id]).unwrap();
            db.execute("INSERT INTO MipmapInfo VALUES (?1, ?1, 100.0, 0)", [id]).unwrap();
            db.execute(
                "INSERT INTO Offscreen VALUES (?1, ?1, ?2, ?3)",
                params![id, ext.as_bytes(), attribute(raster.layout, &sizes)],
            )
            .unwrap();
            db.execute("INSERT INTO ExternalChunk VALUES (?1, 0)", [ext.as_bytes()]).unwrap();
        }
        let chain = |odd: bool| {
            let ids: Vec<i64> = rasters.iter().map(|r| r.id).filter(|id| (id % 2 == 1) == odd).collect();
            for (i, id) in ids.iter().enumerate() {
                let raster = rasters.iter().find(|r| r.id == *id).unwrap();
                let next = ids.get(i + 1).copied().unwrap_or(if odd { 0 } else { 9 });
                let kind = if raster.layout == COLOR { 0 } else if raster.layout == GRAY { 1 } else { 2 };
                db.execute(
                    "INSERT INTO Layer VALUES (?1, 'L' || ?1, 0, 0, ?2, 1, ?3, ?4, ?1, ?5)",
                    params![id, next, raster.offset.0, raster.offset.1, kind],
                )
                .unwrap();
            }
            ids.first().copied().unwrap_or(if odd { 0 } else { 9 })
        };
        let (inner, outer) = (chain(true), chain(false));
        db.execute("INSERT INTO Layer VALUES (100, '', 1, ?1, 0, 256, 0, 0, 0, 0)", [outer]).unwrap();
        db.execute("INSERT INTO Layer VALUES (9, 'Folder', 1, ?1, 0, 0, 10, 20, 0, 0)", [inner]).unwrap();
        db.execute_batch(sql).unwrap();
        let mut pos = FILE_HEADER_BYTES;
        for chunk in &chunks {
            if &chunk.name == b"CHNKExta" {
                db.execute(
                    "UPDATE ExternalChunk SET Offset = ?1 WHERE CAST(ExternalID AS TEXT) = ?2",
                    params![pos as i64, external_id(&chunk.data).unwrap().0],
                )
                .unwrap();
            }
            pos += CHUNK_HEADER_BYTES + chunk.data.len();
        }
        chunks[0].data[8..16].copy_from_slice(&(pos as u64).to_be_bytes());
        let database = db.serialize(DatabaseName::Main).unwrap().to_vec();
        chunks.push(Chunk { name: *b"CHNKSQLi", data: database });
        chunks.push(Chunk { name: *b"CHNKFoot", data: Vec::new() });
        write_chunks(&chunks)
    }

    fn raster(id: i64, layout: [u32; 2], offset: (i32, i32)) -> Raster {
        let kind = TileLayout::from_attribute(&attribute(layout, &[])).unwrap();
        // One opaque black tile
        let mut tile = vec![0u8; kind.bytes()];
        (0..TILE_PIXELS).for_each(|i| kind.put(&mut tile, i, [0, 0, 0, 255]));
        Raster { id, layout, offset, tiles: vec![Some(tile), None, None, None] }
    }

    pub(crate) fn sample() -> Vec<u8> {
        build(&[raster(2, COLOR, (0, 0)), raster(4, GRAY, (0, 0)), raster(6, MONO, (0, 0)), raster(3, COLOR, (-10, -20))], "")
    }

    fn paint(document: &mut Document, name: &str, rect: RectI32, rgba: [u8; 4]) {
        let layer = document.layers.iter_mut().find(|l| l.meta.name == name).unwrap();
        assert_eq!(layer.grid.format, TileFormat::Color32Bit);
        let pixels = rgba.repeat((rect.width * rect.height) as usize);
        layer.grid.write_rgba8_rect(&pixels, rect, 128, None).unwrap();
    }

    fn at(document: &Document, name: &str, x: i32, y: i32) -> [u8; 4] {
        let layer = document.layers.iter().find(|l| l.meta.name == name).unwrap();
        layer.grid.get_pixel_rgba8(x, y, None)
    }

    #[test]
    fn an_unchanged_document_keeps_the_file_as_it_is() {
        let file = sample();
        assert!(save(&file, &open_original(&file).unwrap(), None).unwrap() == file);
    }

    #[test]
    fn drawing_is_stored_in_filled_and_empty_tiles_of_every_color_type() {
        let file = sample();
        let mut doc = open_original(&file).unwrap();
        let rect = RectI32::new(200, 200, 100, 100);
        paint(&mut doc, "L2", rect, RED);
        paint(&mut doc, "L4", rect, [200, 200, 200, 90]);
        paint(&mut doc, "L6", rect, [255; 4]);
        paint(&mut doc, "L3", rect, [0; 4]);
        paint(&mut doc, "L3", RectI32::new(300, 300, 5, 5), RED);
        let saved = open_original(&save(&file, &doc, None).unwrap()).unwrap();
        for (x, y) in [(200, 200), (255, 256), (299, 299)] {
            assert_eq!(at(&saved, "L2", x, y), RED);
            assert_eq!(at(&saved, "L4", x, y), [200, 200, 200, 90]);
            assert_eq!(at(&saved, "L6", x, y), [255; 4]);
            assert_eq!(at(&saved, "L3", x, y)[3], 0);
        }
        assert_eq!(at(&saved, "L3", 304, 304), RED);
        for name in ["L2", "L4", "L6", "L3"] {
            assert_eq!(at(&saved, name, 199, 199), [0, 0, 0, 255], "{name}");
            assert_eq!(at(&saved, name, 320, 320)[3], 0, "{name}");
        }
    }

    #[test]
    fn records_and_offsets_follow_the_layout_of_the_file() {
        let file = sample();
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(0, 0, 400, 400), RED);
        let saved = save(&file, &doc, None).unwrap();
        let (before, after) = (read_chunks(&file).unwrap(), read_chunks(&saved).unwrap());
        // Only the record of the layer, the header and the database change
        let same: Vec<bool> = before.iter().zip(&after).map(|(a, b)| a.data == b.data).collect();
        assert_eq!(same, [false, false, true, true, true, false, true]);

        let db = open_database(&after[after.len() - 2].data).unwrap();
        for chunk in &after[1..after.len() - 2] {
            let id = external_id(&chunk.data).unwrap().0;
            let offset: i64 = db
                .query_row("SELECT Offset FROM ExternalChunk WHERE CAST(ExternalID AS TEXT) = ?1", [&id], |r| r.get(0))
                .unwrap();
            let offset = offset as usize;
            assert_eq!(&saved[offset..offset + 8], b"CHNKExta");
            assert_eq!(&saved[offset + 24..offset + 24 + id.len()], id.as_bytes());
        }
        let database = be64(&after[0].data, 8).unwrap();
        assert_eq!(&saved[database..database + 8], b"CHNKSQLi");
        assert_eq!(be64(&saved, 8).unwrap(), saved.len());
    }

    #[test]
    fn checksum_is_adler32() {
        assert_eq!(adler32(b"Wikipedia"), 0x11E6_0398);
        assert_eq!(adler32(&vec![0xff; 100_000]), {
            let (mut a, mut b) = (1u64, 0u64);
            (0..100_000).for_each(|_| {
                a = (a + 255) % 65521;
                b = (b + a) % 65521;
            });
            ((b << 16) | a) as u32
        });
    }

    #[test]
    fn soft_and_colored_ink_is_stored_the_way_the_layer_shows_it() {
        let file = sample();
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L4", RectI32::new(300, 0, 10, 10), RED);
        paint(&mut doc, "L6", RectI32::new(300, 0, 10, 10), [0, 0, 0, 200]);
        paint(&mut doc, "L6", RectI32::new(320, 0, 10, 10), [0, 0, 0, 100]);
        let saved = open_original(&save(&file, &doc, None).unwrap()).unwrap();
        let gray = luma(RED[0], RED[1], RED[2]);
        assert_eq!(at(&saved, "L4", 305, 5), [gray, gray, gray, 255]);
        assert_eq!(at(&saved, "L6", 305, 5), [0, 0, 0, 255]);
        assert_eq!(at(&saved, "L6", 325, 5)[3], 0);
    }

    #[test]
    fn changes_that_cannot_be_stored_are_refused() {
        let file = sample();
        let refused = |change: &dyn Fn(&mut Document)| {
            let mut doc = open_original(&file).unwrap();
            change(&mut doc);
            save(&file, &doc, None).err().expect("must be refused")
        };
        assert!(refused(&|d| drop(d.layers.remove(0))).contains("layers"));
        assert!(refused(&|d| d.layers.swap(0, 1)).contains("layers"));
        assert!(refused(&|d| d.layers[0].meta.opacity = 0.5).contains("opacity"));
        assert!(refused(&|d| d.layers[0].meta.name = "New".into()).contains("name"));
        assert!(refused(&|d| d.dimensions.width = 400).contains("canvas size"));
        assert!(refused(&|d| d.color_mode = ink_engine::CanvasColorMode::Grayscale).contains("color mode"));
        assert!(refused(&|d| {
            d.layers[0].grid.init_mask(255);
            d.layers[0].grid.write_mask8_rect(&[0; 4], RectI32::new(0, 0, 2, 2), None).unwrap();
        })
        .contains("mask"));
        assert!(refused(&|d| paint_folder(d)).contains("Folder"));
    }

    #[test]
    fn art_moved_beyond_the_canvas_is_refused() {
        let file = sample();
        for rect in [RectI32::new(508, 0, 10, 4), RectI32::new(600, 0, 4, 4), RectI32::new(-8, 0, 4, 4)] {
            let mut doc = open_original(&file).unwrap();
            paint(&mut doc, "L2", rect, RED);
            assert!(save(&file, &doc, None).unwrap_err().contains("beyond the canvas"));
        }
    }

    /// The first tile of the first layer.
    fn first_block(file: &[u8]) -> Option<Vec<u8>> {
        let data = &read_chunks(file).unwrap()[1].data;
        let data = BlockData::read(&data[external_id(data).unwrap().1..]).unwrap();
        data.blocks[0].packed.as_ref().map(|packed| unpack_tile(packed).unwrap())
    }

    #[test]
    fn a_cleared_layer_loses_its_art_beyond_the_canvas_too() {
        // The first block of L2 starts 100 px left of the canvas
        let file = build(&[raster(2, COLOR, (-100, 0)), raster(4, COLOR, (-100, 0))], "");
        let blocks = |file: &[u8], chunk: usize| {
            let data = &read_chunks(file).unwrap()[chunk].data;
            let data = BlockData::read(&data[external_id(data).unwrap().1..]).unwrap();
            data.blocks.iter().map(|b| (b.header[4], b.packed.is_some())).collect::<Vec<_>>()
        };
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(0, 0, 512, 512), [0; 4]);
        paint(&mut doc, "L4", RectI32::new(0, 0, 50, 50), [0; 4]);
        let saved = save(&file, &doc, None).unwrap();
        assert_eq!(blocks(&file, 1)[0], (1, true));
        assert!(blocks(&saved, 1).iter().all(|b| *b == (0, false)));
        assert_eq!(blocks(&saved, 2)[0], (1, true));

        // A layer with a single ink has nothing to hide, also when the other ink is off
        let hide_white = "ALTER TABLE Layer ADD COLUMN LayerColorTypeWhiteChecked INTEGER DEFAULT 0;";
        for layout in [[1, 0], [1, 1]] {
            let file = build(&[raster(2, layout, (-100, 0))], hide_white);
            let mut doc = open_original(&file).unwrap();
            assert_eq!(at(&doc, "L2", 50, 50), [0, 0, 0, 255]);
            paint(&mut doc, "L2", RectI32::new(0, 0, 512, 512), [0; 4]);
            assert!(blocks(&save(&file, &doc, None).unwrap(), 1).iter().all(|b| *b == (0, false)));
        }
        // Color tiles show whatever the ink settings say
        let hide_both = format!("{hide_white} ALTER TABLE Layer ADD COLUMN LayerColorTypeBlackChecked INTEGER DEFAULT 0;
             UPDATE Layer SET LayerColorTypeIndex = 1;");
        let file = build(&[raster(2, COLOR, (-100, 0))], &hide_both);
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(0, 0, 512, 512), [0; 4]);
        assert!(blocks(&save(&file, &doc, None).unwrap(), 1).iter().all(|b| *b == (0, false)));
        // With hidden white the black ink goes, beyond the canvas too
        for layout in [MONO, GRAY] {
            let file = build(&[raster(2, layout, (-100, 0))], hide_white);
            let mut doc = open_original(&file).unwrap();
            assert_eq!(at(&doc, "L2", 50, 50), [0, 0, 0, 255]);
            paint(&mut doc, "L2", RectI32::new(0, 0, 512, 512), [0; 4]);
            assert!(first_block(&save(&file, &doc, None).unwrap()).unwrap().iter().all(|byte| *byte == 0));
        }
    }

    #[test]
    fn clearing_a_layer_keeps_the_ink_that_it_hides() {
        let hide_black = "ALTER TABLE Layer ADD COLUMN LayerColorTypeBlackChecked INTEGER DEFAULT 0;";
        for layout in [MONO, GRAY] {
            let file = build(&[raster(6, layout, (-100, 0))], hide_black);
            let mut doc = open_original(&file).unwrap();
            let layer = doc.layers.iter().find(|l| l.meta.name == "L6").unwrap();
            assert_eq!(layer.meta.mono_express_black, (layout == MONO).then_some(false));
            assert_eq!(at(&doc, "L6", 100, 100)[3], 0);
            let rect = RectI32::new(300, 300, 20, 20);
            paint(&mut doc, "L6", rect, [0, 0, 0, 255]);
            assert!(save(&file, &doc, None).unwrap_err().contains("settings of that layer"));
            paint(&mut doc, "L6", rect, [255; 4]);
            let drawn = save(&file, &doc, None).unwrap();
            let mut doc = open_original(&drawn).unwrap();
            assert_eq!(at(&doc, "L6", 310, 310), [255; 4]);
            paint(&mut doc, "L6", rect, [0; 4]);
            let cleared = save(&drawn, &doc, None).unwrap();
            assert_eq!(at(&open_original(&cleared).unwrap(), "L6", 310, 310)[3], 0);
            assert!(first_block(&file).is_some() && first_block(&cleared) == first_block(&file));
            if layout == MONO {
                // Paint too faint for the layer does not touch the hidden ink either
                paint(&mut doc, "L6", RectI32::new(0, 0, 50, 50), [0, 0, 0, 60]);
                paint(&mut doc, "L6", rect, [255; 4]);
                assert!(first_block(&save(&drawn, &doc, None).unwrap()) == first_block(&file));
            }
        }
    }

    #[test]
    fn values_that_a_kind_of_tone_does_not_use_are_not_a_change() {
        let mut doc = open_original(&sample()).unwrap();
        let meta = &mut doc.layers[0].meta;
        meta.tone_enabled = Some(true);
        meta.tone_density = Some(40.0);
        meta.tone_density_type = Some(ink_engine::ToneDensityType::Image);
        assert!(!layer_settings(meta).unwrap().contains_key("toneDensity"));
        meta.tone_density_type = Some(ink_engine::ToneDensityType::Specified);
        let specified = layer_settings(meta).unwrap();
        assert!(specified.contains_key("toneDensity"));
        meta.tone_white = Some(true);
        meta.tone_posterize = Some(vec![[0.5, 0.5]]);
        meta.tone_noise_size = Some(4.0);
        assert_eq!(layer_settings(meta).unwrap(), specified);
        meta.tone_dot_shape = Some(ink_engine::ToneDotShape::Noise);
        assert!(layer_settings(meta).unwrap().contains_key("toneNoiseSize"));
        let noise = |meta: &mut LayerNodeMeta, size, factor| {
            (meta.tone_noise_size, meta.tone_noise_factor) = (size, factor);
            layer_settings(meta).unwrap()
        };
        assert_eq!(noise(meta, Some(2.0), Some(30.0)), noise(meta, None, None));

        // A texture counts for its own shape and where it is mixed in
        let has_texture = |meta: &LayerNodeMeta| layer_settings(meta).unwrap().contains_key("toneTextureId");
        meta.tone_texture_id = Some("tone:pebble".into());
        assert!(!has_texture(meta));
        meta.tone_dot_shape = Some(ink_engine::ToneDotShape::Circle);
        meta.tone_texture_mix = Some(0.0);
        assert!(!has_texture(meta));
        meta.tone_texture_mix = Some(20.0);
        assert!(has_texture(meta));
        (meta.tone_dot_shape, meta.tone_texture_mix) = (Some(ink_engine::ToneDotShape::Texture), None);
        assert!(has_texture(meta));

        // Without its switch nothing of a tone is drawn
        (meta.tone_enabled, meta.is_tone_layer) = (Some(false), Some(true));
        assert!(!layer_settings(meta).unwrap().keys().any(|key| key.to_lowercase().contains("tone")));
    }

    #[test]
    fn an_effect_that_was_turned_off_again_is_not_a_change() {
        let file = sample();
        let mut doc = open_original(&file).unwrap();
        let meta = &mut doc.layers[0].meta;
        meta.color_label = serde_json::from_value(serde_json::json!("none")).unwrap();
        meta.layer_color_enabled = Some(false);
        meta.layer_color = Some("#ff0000".into());
        meta.layer_sub_color = Some("#ffffff".into());
        meta.tone_enabled = Some(false);
        meta.tone_frequency = Some(60.0);
        meta.expression_color = Some(ink_engine::ExpressionColor::Color);
        meta.mono_threshold = Some(128);
        meta.mono_express_black = Some(true);
        assert!(save(&file, &doc, None).unwrap() == file);
        // The parts of a tone that is still on
        doc.layers[0].meta.tone_enabled = Some(true);
        doc.layers[0].meta.tone_posterize = Some(Vec::new());
        doc.layers[0].meta.tone_offset_x = Some(0.0);
        let settings = layer_settings(&doc.layers[0].meta).unwrap();
        assert!(!settings.contains_key("tonePosterize") && !settings.contains_key("toneOffsetX"));
        doc.layers[0].meta.layer_color_enabled = Some(true);
        assert!(save(&file, &doc, None).unwrap_err().contains("changed setting"));
    }

    #[test]
    fn the_preview_shows_the_new_drawing() {
        let png = open_original(&sample()).unwrap().render_flattened_png(64, true, None).unwrap().2;
        let hex: String = png.iter().map(|b| format!("{b:02x}")).collect();
        let sql = format!(
            "CREATE TABLE CanvasPreview (MainId INTEGER, ImageType INTEGER, ImageWidth INTEGER,
                ImageHeight INTEGER, ImageData BLOB);
             INSERT INTO CanvasPreview VALUES (1, 1, 64, 64, x'{hex}');"
        );
        let file = build(&[raster(2, COLOR, (0, 0))], &sql);
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(256, 256, 256, 256), RED);
        let saved = read_chunks(&save(&file, &doc, None).unwrap()).unwrap();
        let db = open_database(&saved[saved.len() - 2].data).unwrap();
        let (w, h, data): (u32, u32, Vec<u8>) = db
            .query_row("SELECT ImageWidth, ImageHeight, ImageData FROM CanvasPreview", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap();
        let pixel = |png: &[u8], x: usize, y: usize| -> [u8; 4] {
            let (w, h, rgba) = decode_png_rgba8(png).unwrap();
            assert_eq!((w, h), (64, 64));
            rgba[4 * (64 * y + x)..][..4].try_into().unwrap()
        };
        assert_eq!((w, h), (64, 64));
        assert_eq!(pixel(&data, 48, 48), RED);
        assert_eq!(pixel(&data, 48, 16), [255; 4]);
        assert!(save_into_clip(&file, &doc, None).unwrap().1.unwrap() == data);

        // Red on a gray layer is stored as gray, and the picture shows that
        let gray_layer = build(&[raster(2, GRAY, (0, 0))], &sql);
        let mut red = open_original(&gray_layer).unwrap();
        paint(&mut red, "L2", RectI32::new(256, 256, 256, 256), RED);
        let data = save_into_clip(&gray_layer, &red, None).unwrap().1.unwrap();
        let [r, g, b, _] = pixel(&data, 48, 48);
        assert!(r == g && g == b && r < 200, "{r} {g} {b}");

        // A JPEG stays and is still the cover of the page in the app
        let jpeg = build(&[raster(2, COLOR, (0, 0))], &sql.replace(&hex, "ffd8ffe0"));
        assert_eq!(save_into_clip(&jpeg, &doc, None).unwrap().1.unwrap(), [0xff, 0xd8, 0xff, 0xe0]);

        // The stored picture shows something the app does not draw: it stays
        let gray = ink_engine::io::encode_rgba8_to_png(64, 64, &[90, 90, 90, 255].repeat(64 * 64)).unwrap();
        let hex_gray: String = gray.iter().map(|b| format!("{b:02x}")).collect();
        let file = build(&[raster(2, COLOR, (0, 0))], &sql.replace(&hex, &hex_gray));
        assert!(save_into_clip(&file, &doc, None).unwrap().1.unwrap() == gray);
    }

    #[test]
    fn a_layer_with_stored_zoom_levels_is_refused() {
        // The second level of L2 is the record of L4
        let sql = "UPDATE MipmapInfo SET NextIndex = 4 WHERE MainId = 2;
                   UPDATE MipmapInfo SET ThisScale = 50.0 WHERE MainId = 4;";
        let file = build(&[raster(2, COLOR, (0, 0)), raster(4, COLOR, (0, 0))], sql);
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(300, 300, 9, 9), RED);
        assert!(save(&file, &doc, None).unwrap_err().contains("zoom levels"));
    }

    #[test]
    fn only_a_timeline_that_is_on_is_refused() {
        let file = sample();
        let mut doc = open_original(&file).unwrap();
        doc.animation_timeline = Some(serde_json::json!({ "fps": 12, "cels": {}, "disabled": true }));
        assert!(save(&file, &doc, None).is_ok());
        doc.animation_timeline = Some(serde_json::json!({ "fps": 12, "cels": {} }));
        assert!(save(&file, &doc, None).unwrap_err().contains("timeline"));
    }

    #[test]
    fn whole_numbers_are_the_same_as_floats() {
        let settings = |size: serde_json::Value| {
            let mut meta = LayerNodeMeta::new_raster("t", "Text");
            meta.text_data = Some(serde_json::json!({ "fontSize": size, "runs": [{ "x": size }] }));
            layer_settings(&meta).unwrap()
        };
        assert_eq!(settings(serde_json::json!(50.0)), settings(serde_json::json!(50)));
        assert_ne!(settings(serde_json::json!(50.0)), settings(serde_json::json!(50.5)));
    }

    #[test]
    fn a_layer_with_one_ink_takes_only_that_ink() {
        for layout in [[1, 0], [1, 1]] {
            let file = build(&[raster(2, layout, (0, 0))], "");
            let mut doc = open_original(&file).unwrap();
            paint(&mut doc, "L2", RectI32::new(300, 300, 9, 9), [0, 0, 0, 255]);
            let saved = open_original(&save(&file, &doc, None).unwrap()).unwrap();
            assert_eq!(at(&saved, "L2", 304, 304), [0, 0, 0, 255]);
            paint(&mut doc, "L2", RectI32::new(300, 300, 9, 9), [255; 4]);
            let error = save(&file, &doc, None).unwrap_err();
            assert!(error.contains("\"L2\"") && error.contains("settings of that layer"), "{error}");
        }
    }

    fn paint_folder(document: &mut Document) {
        paint(document, "Folder", RectI32::new(0, 0, 4, 4), RED);
    }

    #[test]
    fn working_settings_of_the_app_are_not_a_change() {
        let file = sample();
        let mut doc = open_original(&file).unwrap();
        for layer in &mut doc.layers {
            layer.meta.collapsed = Some(true);
            layer.meta.thumbnail_url = None;
            layer.meta.is_reference = Some(true);
            layer.meta.mask_version = Some(7);
        }
        assert!(save(&file, &doc, None).unwrap() == file);

        let mut meta = doc.layers[0].meta.clone();
        meta.thumbnail_url = Some("t".into());
        meta.mask_thumbnail_url = Some("m".into());
        meta.owner_peer_id = Some(1.into());
        meta.owner_peer_name = Some("a".into());
        meta.reserved_by_peer_id = Some(2.into());
        meta.reserved_by_peer_name = Some("b".into());
        let names = serde_json::to_value(&meta).unwrap();
        assert!(VIEW_KEYS.iter().all(|key| names.get(key).is_some()));
    }

    #[test]
    fn drawing_outside_a_moved_layer_is_refused() {
        let file = build(&[raster(2, COLOR, (100, 0))], "");
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(150, 10, 5, 5), RED);
        let saved = open_original(&save(&file, &doc, None).unwrap()).unwrap();
        assert_eq!(at(&saved, "L2", 152, 12), RED);
        paint(&mut doc, "L2", RectI32::new(50, 10, 5, 5), RED);
        assert!(save(&file, &doc, None).unwrap_err().contains("moved"));
    }

    #[test]
    fn the_schema_of_a_file_cannot_change_the_result() {
        let trigger = "CREATE TRIGGER t AFTER UPDATE ON Offscreen BEGIN UPDATE Layer SET LayerName = 'x'; END;";
        let file = build(&[raster(2, COLOR, (0, 0))], trigger);
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(0, 0, 9, 9), RED);
        let saved = open_original(&save(&file, &doc, None).unwrap()).unwrap();
        assert_eq!(at(&saved, "L2", 4, 4), RED);
    }

    #[test]
    fn damaged_files_are_refused_without_a_panic() {
        let file = sample();
        let mut doc = open_original(&file).unwrap();
        paint(&mut doc, "L2", RectI32::new(0, 0, 9, 9), RED);
        for len in [0, 7, 23, 24, 60, 700, file.len() / 2, file.len() - 1] {
            assert!(save(&file[..len], &doc, None).is_err(), "{len}");
        }
        // Every length field and tag of the first record, one at a time
        let first = FILE_HEADER_BYTES + CHUNK_HEADER_BYTES + 40;
        for at in (first..first + 200).chain(8..FILE_HEADER_BYTES) {
            let mut bad = file.clone();
            bad[at] ^= 0xff;
            let _ = save(&bad, &doc, None);
        }
    }

    /// Draws on every raster layer of real files, in memory only:
    /// `INK_TEST_CLIPS=<folder> cargo test -p ink-studio --lib draws_on_real -- --ignored --nocapture`
    /// `INK_TEST_PART=<n>/<count>` takes a part of the files.
    #[test]
    #[ignore = "needs real files"]
    fn draws_on_real_files() {
        fn collect(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    collect(&path, out);
                } else if path.extension().is_some_and(|e| e == "clip") {
                    out.push(path);
                }
            }
        }
        let mut files = Vec::new();
        collect(std::env::var("INK_TEST_CLIPS").unwrap().as_ref(), &mut files);
        files.sort();
        let part = std::env::var("INK_TEST_PART").unwrap_or_else(|_| "0/1".into());
        let (n, count) = part.split_once('/').unwrap();
        let (n, count): (usize, usize) = (n.parse().unwrap(), count.parse().unwrap());
        let (mut saved, mut layers, mut refused, mut redrawn) = (0, 0, 0, 0);
        for path in files.iter().skip(n).step_by(count) {
            let file = std::fs::read(path).unwrap();
            let Ok(mut doc) = open_original(&file) else { continue };
            let db_chunks = read_chunks(&file).unwrap();
            let db = open_database(&db_chunks[db_chunks.len() - 2].data).unwrap();
            let table = LayerTable::load(&db);
            let mut drawn = Vec::new();
            for i in 0..doc.layers.len() {
                let Ok(target) = table.target(&db, &doc.layers[i]) else { continue };
                let attr = parse_offscreen_attribute(Some(&target.attribute), 0, 0);
                let (x, y) = (target.offset.0.max(0) + 300, target.offset.1.max(0) + 300);
                let right = (target.offset.0 + attr.bitmap_width as i32).min(doc.dimensions.width as i32);
                let bottom = (target.offset.1 + attr.bitmap_height as i32).min(doc.dimensions.height as i32);
                if x + 400 > right || y + 400 > bottom {
                    continue;
                }
                let name = doc.layers[i].meta.name.clone();
                let pixels = RED.repeat(400 * 400);
                doc.layers[i].grid.write_rgba8_rect(&pixels, RectI32::new(x, y, 400, 400), 128, None).unwrap();
                drawn.push(name);
            }
            let old_preview = embedded_preview(&db);
            match save_into_clip(&file, &doc, None) {
                Ok((bytes, preview)) => {
                    redrawn += usize::from(preview != old_preview);
                    assert!(drawn.is_empty() || bytes != file);
                    saved += 1;
                    layers += drawn.len();
                }
                Err(e) => {
                    refused += 1;
                    println!("REFUSED {}: {e}", path.display());
                }
            }
        }
        println!("PART {part}: {saved} files saved, {layers} layers drawn on, {refused} refused, {redrawn} previews redrawn");
    }
}
