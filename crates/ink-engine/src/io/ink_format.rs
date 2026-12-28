//! Direct Rust `.ink` v2 binary ZIP serializer and parser — reading and writing directly
//! from `ink-engine`'s sparse tile grids with Rayon multi-core parallel DEFLATE compression
//! and zero JS pixel transfers.
//!
//! 100% wire-compatible with InkStudio `.ink` v2 format (`src/utils/saveManager/inkSerialize.ts`
//! & `inkParse.ts`):
//! - `manifest.json`
//! - `preview.png` (stored without re-deflation)
//! - `tiles/<safeKey>/<tx>_<ty>.bin` (`[format:u8][version:u32 LE][dataLen:u32 LE][rawTileBytes]`)
//! - `masks/<safeKey>.bin` (`[width:u32 LE][height:u32 LE][alpha8Bytes]`)
//! - `audio/<sha-256>.bin` (sound files of the animation timeline, stored as they are)

use crate::document::{
    CanvasColorMode, CanvasDimensions, CanvasTextureConfig, Document, LayerNode, LayerNodeMeta,
};
use crate::history::unix_now_ms;
use crate::io::audio_sources;
use crate::io::png_codec;
use crate::memory::ScratchBackend;
use crate::tiles::{
    reserve_tile_version, RectI32, SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind,
    TILE_SIZE,
};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const TILE_BINARY_HEADER_BYTES: usize = 9;
const MASK_BINARY_HEADER_BYTES: usize = 8;
const MAX_MANIFEST_BYTES: usize = 64 * 1024 * 1024;
const MAX_DOCUMENT_DIM: u32 = 65536;
const MAX_TILE_ENTRIES: usize = 120_000;
const PREVIEW_MAX_DIM: u32 = 512;
const MAX_PREVIEW_BYTES: usize = 16 * 1024 * 1024;
const STREAM_CHUNK_TILES: usize = 64;

static STREAM_SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

fn default_mask_value() -> u8 {
    255
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewManifestRef {
    path: String,
    width: u32,
    height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MaskManifestMeta {
    width: u32,
    height: u32,
    format: String,
    #[serde(default = "default_mask_value")]
    default_value: u8,
    #[serde(default)]
    sparse: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InkProjectManifest {
    format: String,
    app: String,
    version: String,
    tile_size: usize,
    name: String,
    dimensions: CanvasDimensions,
    color_mode: CanvasColorMode,
    layers: Vec<LayerNodeMeta>,
    #[serde(default)]
    layer_formats: HashMap<String, TileFormat>,
    #[serde(default)]
    layer_tile_keys: HashMap<String, String>,
    #[serde(default)]
    masks_meta: HashMap<String, MaskManifestMeta>,
    #[serde(default)]
    perspective_ruler: Option<serde_json::Value>,
    #[serde(default)]
    straight_ruler: Option<serde_json::Value>,
    #[serde(default)]
    animation_timeline: Option<serde_json::Value>,
    #[serde(default)]
    timelapse: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    canvas_texture: Option<CanvasTextureConfig>,
    /// User-imported screentone textures referenced by layers (`tone_textures/<key>.bin`,
    /// raw 8-bit gray), so documents render identically on other machines.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tone_textures: Vec<ToneTextureManifestEntry>,
    /// Which rules the screentones were made for, see [`TONE_RULES`].
    #[serde(default)]
    tone_rules: u32,
    #[serde(default)]
    work_time_ms: u64,
    #[serde(default)]
    preview: Option<PreviewManifestRef>,
    #[serde(default)]
    saved_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToneTextureManifestEntry {
    id: String,
    #[serde(default)]
    name: String,
    width: u32,
    height: u32,
    path: String,
}

/// Files without this number have tone angles that turn the other way.
pub(super) const TONE_RULES: u32 = 1;

pub(super) fn convert_old_tones(rules: u32, layers: &mut [crate::document::LayerNodeMeta]) {
    if rules < TONE_RULES {
        layers.iter_mut().for_each(crate::compositor::tone_maps::migrate_legacy_tone);
    }
}

const MAX_TONE_TEXTURE_BYTES: usize = 2048 * 2048;

/// Result of direct Rust `.ink` serialization.
#[derive(Debug, Clone)]
pub struct SerializedInkResult {
    pub bytes: Vec<u8>,
    pub preview_png: Option<Vec<u8>>,
    pub preview_data_url: Option<String>,
    pub tile_count: usize,
    pub mask_count: usize,
}

/// Result of streaming `.ink` v2 ZIP file save (zero full-archive Vec allocation in RAM).
#[derive(Debug, Clone)]
pub struct StreamedInkSaveResult {
    pub bytes_written: usize,
    pub preview_png: Option<Vec<u8>>,
    pub preview_data_url: Option<String>,
    pub tile_count: usize,
    pub mask_count: usize,
}

fn to_safe_zip_key(raw_id: &str, used: &mut HashSet<String>) -> String {
    let mut base: String = raw_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if base.is_empty() || base == "." || base == ".." {
        base = "layer".to_string();
    }
    while base.contains("..") {
        base = base.replace("..", "_");
    }
    let mut candidate = base.clone();
    let mut suffix = 1u32;
    while !used.insert(candidate.clone()) {
        candidate = format!("{base}_{suffix}");
        suffix += 1;
    }
    candidate
}

fn is_safe_zip_path(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') || path.contains('\\') || path.starts_with('/') {
        return false;
    }
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
    }
    true
}

struct PreparedZipEntry {
    name: String,
    compression_method: u16, // 0 = Store, 8 = Deflate
    crc32: u32,
    uncompressed_len: u32,
    compressed_data: Vec<u8>,
}

fn prepare_zip_entry(name: String, raw: &[u8], deflate_level: Option<u32>) -> Result<PreparedZipEntry, String> {
    let uncompressed_len = u32::try_from(raw.len())
        .map_err(|_| format!("ZIP entry {name} exceeds 4 GB limit"))?;
    let crc32 = crc32fast::hash(raw);
    let (compression_method, compressed_data) = if let Some(lvl) = deflate_level {
        let mut enc = DeflateEncoder::new(Vec::with_capacity(raw.len() / 2 + 32), Compression::new(lvl));
        enc.write_all(raw)
            .map_err(|e| format!("Failed to deflate ZIP entry {name}: {e}"))?;
        let data = enc
            .finish()
            .map_err(|e| format!("Failed to finalize ZIP entry {name}: {e}"))?;
        (8u16, data)
    } else {
        (0u16, raw.to_vec())
    };
    Ok(PreparedZipEntry {
        name,
        compression_method,
        crc32,
        uncompressed_len,
        compressed_data,
    })
}

struct CentralDirRecord {
    local_offset: u64,
    name: String,
    compression_method: u16,
    crc32: u32,
    compressed_len: u64,
    uncompressed_len: u64,
}

/// Streaming standards-compliant ZIP / ZIP64 writer: emits local file headers + compressed payloads
/// directly into any `Write` sink and immediately drops entry buffers, retaining only compact
/// Central Directory metadata (~72 bytes/entry) until `finish()`. Automatically upgrades to
/// PKWARE ZIP64 when entry count >= 65,535 or offsets/sizes exceed 4 GiB, while keeping smaller
/// archives 100% standard ZIP 2.0 byte-compatible.
struct StreamingZipWriter<W: Write> {
    writer: W,
    bytes_written: u64,
    cd_records: Vec<CentralDirRecord>,
}

impl<W: Write> StreamingZipWriter<W> {
    fn new(writer: W) -> Self {
        Self {
            writer,
            bytes_written: 0,
            cd_records: Vec::new(),
        }
    }

    fn write_all(&mut self, buf: &[u8]) -> Result<(), String> {
        self.writer
            .write_all(buf)
            .map_err(|e| format!("Failed to write .ink ZIP stream: {e}"))?;
        self.bytes_written = self
            .bytes_written
            .checked_add(buf.len() as u64)
            .ok_or_else(|| "ZIP stream length overflow".to_string())?;
        Ok(())
    }

    fn write_entry(&mut self, entry: PreparedZipEntry) -> Result<(), String> {
        let local_offset = self.bytes_written;
        let name_bytes = entry.name.as_bytes();
        let name_len = u16::try_from(name_bytes.len())
            .map_err(|_| "ZIP entry filename too long".to_string())?;
        let comp_len_u64 = entry.compressed_data.len() as u64;
        let uncomp_len_u64 = entry.uncompressed_len as u64;
        let need_local_z64 = comp_len_u64 >= 0xFFFF_FFFF || uncomp_len_u64 >= 0xFFFF_FFFF;
        let version_needed: u16 = if need_local_z64 { 45 } else { 20 };
        let hdr_comp = if need_local_z64 {
            0xFFFF_FFFFu32
        } else {
            comp_len_u64 as u32
        };
        let hdr_uncomp = if need_local_z64 {
            0xFFFF_FFFFu32
        } else {
            uncomp_len_u64 as u32
        };
        let extra_len: u16 = if need_local_z64 { 20 } else { 0 };

        let mut hdr = [0u8; 30];
        hdr[0..4].copy_from_slice(&0x0403_4B50u32.to_le_bytes()); // PK\x03\x04
        hdr[4..6].copy_from_slice(&version_needed.to_le_bytes());
        hdr[6..8].copy_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 filename flag
        hdr[8..10].copy_from_slice(&entry.compression_method.to_le_bytes());
        hdr[14..18].copy_from_slice(&entry.crc32.to_le_bytes());
        hdr[18..22].copy_from_slice(&hdr_comp.to_le_bytes());
        hdr[22..26].copy_from_slice(&hdr_uncomp.to_le_bytes());
        hdr[26..28].copy_from_slice(&name_len.to_le_bytes());
        hdr[28..30].copy_from_slice(&extra_len.to_le_bytes());

        self.write_all(&hdr)?;
        self.write_all(name_bytes)?;
        if need_local_z64 {
            let mut z64 = [0u8; 20];
            z64[0..2].copy_from_slice(&0x0001u16.to_le_bytes());
            z64[2..4].copy_from_slice(&16u16.to_le_bytes());
            z64[4..12].copy_from_slice(&uncomp_len_u64.to_le_bytes());
            z64[12..20].copy_from_slice(&comp_len_u64.to_le_bytes());
            self.write_all(&z64)?;
        }
        self.write_all(&entry.compressed_data)?;

        self.cd_records.push(CentralDirRecord {
            local_offset,
            name: entry.name,
            compression_method: entry.compression_method,
            crc32: entry.crc32,
            compressed_len: comp_len_u64,
            uncompressed_len: uncomp_len_u64,
        });
        Ok(())
    }

    fn finish(mut self) -> Result<(W, u64), String> {
        let cd_offset = self.bytes_written;
        let entry_count = self.cd_records.len() as u64;

        let records = std::mem::take(&mut self.cd_records);
        let mut any_entry_z64 = false;
        for rec in &records {
            let name_bytes = rec.name.as_bytes();
            let name_len = name_bytes.len() as u16;
            let uncomp_ov = rec.uncompressed_len >= 0xFFFF_FFFF;
            let comp_ov = rec.compressed_len >= 0xFFFF_FFFF;
            let off_ov = rec.local_offset >= 0xFFFF_FFFF;

            let mut z64_extra: Vec<u8> = Vec::new();
            if uncomp_ov || comp_ov || off_ov {
                any_entry_z64 = true;
                let data_size = (usize::from(uncomp_ov)
                    + usize::from(comp_ov)
                    + usize::from(off_ov))
                    * 8;
                z64_extra.reserve(4 + data_size);
                z64_extra.extend_from_slice(&0x0001u16.to_le_bytes());
                z64_extra.extend_from_slice(&(data_size as u16).to_le_bytes());
                if uncomp_ov {
                    z64_extra.extend_from_slice(&rec.uncompressed_len.to_le_bytes());
                }
                if comp_ov {
                    z64_extra.extend_from_slice(&rec.compressed_len.to_le_bytes());
                }
                if off_ov {
                    z64_extra.extend_from_slice(&rec.local_offset.to_le_bytes());
                }
            }

            let ver: u16 = if z64_extra.is_empty() { 20 } else { 45 };
            let cd_comp = if comp_ov {
                0xFFFF_FFFFu32
            } else {
                rec.compressed_len as u32
            };
            let cd_uncomp = if uncomp_ov {
                0xFFFF_FFFFu32
            } else {
                rec.uncompressed_len as u32
            };
            let cd_off = if off_ov {
                0xFFFF_FFFFu32
            } else {
                rec.local_offset as u32
            };

            let mut cd = [0u8; 46];
            cd[0..4].copy_from_slice(&0x0201_4B50u32.to_le_bytes()); // PK\x01\x02
            cd[4..6].copy_from_slice(&ver.to_le_bytes()); // version made by
            cd[6..8].copy_from_slice(&ver.to_le_bytes()); // version needed
            cd[8..10].copy_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 flag
            cd[10..12].copy_from_slice(&rec.compression_method.to_le_bytes());
            cd[16..20].copy_from_slice(&rec.crc32.to_le_bytes());
            cd[20..24].copy_from_slice(&cd_comp.to_le_bytes());
            cd[24..28].copy_from_slice(&cd_uncomp.to_le_bytes());
            cd[28..30].copy_from_slice(&name_len.to_le_bytes());
            cd[30..32].copy_from_slice(&(z64_extra.len() as u16).to_le_bytes());
            cd[42..46].copy_from_slice(&cd_off.to_le_bytes());

            self.write_all(&cd)?;
            self.write_all(name_bytes)?;
            if !z64_extra.is_empty() {
                self.write_all(&z64_extra)?;
            }
        }

        let cd_size = self.bytes_written.saturating_sub(cd_offset);
        let need_zip64 = any_entry_z64
            || entry_count >= 0xFFFF
            || cd_size >= 0xFFFF_FFFF
            || cd_offset >= 0xFFFF_FFFF;

        if need_zip64 {
            let z64_eocd_offset = self.bytes_written;
            let mut z64_eocd = [0u8; 56];
            z64_eocd[0..4].copy_from_slice(&0x0606_4B50u32.to_le_bytes()); // PK\x06\x06
            z64_eocd[4..12].copy_from_slice(&44u64.to_le_bytes());
            z64_eocd[12..14].copy_from_slice(&45u16.to_le_bytes());
            z64_eocd[14..16].copy_from_slice(&45u16.to_le_bytes());
            z64_eocd[24..32].copy_from_slice(&entry_count.to_le_bytes());
            z64_eocd[32..40].copy_from_slice(&entry_count.to_le_bytes());
            z64_eocd[40..48].copy_from_slice(&cd_size.to_le_bytes());
            z64_eocd[48..56].copy_from_slice(&cd_offset.to_le_bytes());
            self.write_all(&z64_eocd)?;

            let mut z64_loc = [0u8; 20];
            z64_loc[0..4].copy_from_slice(&0x0706_4B50u32.to_le_bytes()); // PK\x06\x07
            z64_loc[8..16].copy_from_slice(&z64_eocd_offset.to_le_bytes());
            z64_loc[16..20].copy_from_slice(&1u32.to_le_bytes());
            self.write_all(&z64_loc)?;
        }

        let eocd_entries = entry_count.min(0xFFFF) as u16;
        let eocd_cd_size = cd_size.min(0xFFFF_FFFF) as u32;
        let eocd_cd_offset = cd_offset.min(0xFFFF_FFFF) as u32;

        let mut eocd = [0u8; 22];
        eocd[0..4].copy_from_slice(&0x0605_4B50u32.to_le_bytes()); // PK\x05\x06
        eocd[8..10].copy_from_slice(&eocd_entries.to_le_bytes());
        eocd[10..12].copy_from_slice(&eocd_entries.to_le_bytes());
        eocd[12..16].copy_from_slice(&eocd_cd_size.to_le_bytes());
        eocd[16..20].copy_from_slice(&eocd_cd_offset.to_le_bytes());
        self.write_all(&eocd)?;

        self.writer
            .flush()
            .map_err(|e| format!("Failed to flush .ink ZIP stream: {e}"))?;
        Ok((self.writer, self.bytes_written))
    }
}

#[derive(Debug, Clone)]
struct ParsedZipEntryRef<'a> {
    name: String,
    compression_method: u16,
    crc32: u32,
    uncompressed_len: usize,
    compressed_slice: &'a [u8],
}

fn parse_zip_directory(bytes: &[u8]) -> Result<Vec<ParsedZipEntryRef<'_>>, String> {
    if bytes.len() < 22 {
        return Err("Invalid .ink ZIP archive: file too short".to_string());
    }
    // Locate EOCD signature `PK\x05\x06` from the back (max 65557 bytes)
    let search_start = bytes.len().saturating_sub(65557);
    let mut eocd_pos = None;
    for pos in (search_start..=bytes.len() - 22).rev() {
        if &bytes[pos..pos + 4] == b"PK\x05\x06" {
            let comment_len = u16::from_le_bytes([bytes[pos + 20], bytes[pos + 21]]) as usize;
            if pos + 22 + comment_len == bytes.len() {
                eocd_pos = Some(pos);
                break;
            }
        }
    }
    let eocd = eocd_pos.ok_or_else(|| "Invalid .ink ZIP archive: missing EOCD".to_string())?;
    let mut total_entries = u16::from_le_bytes([bytes[eocd + 10], bytes[eocd + 11]]) as usize;
    let mut cd_size = u32::from_le_bytes(bytes[eocd + 12..eocd + 16].try_into().unwrap()) as usize;
    let mut cd_offset = u32::from_le_bytes(bytes[eocd + 16..eocd + 20].try_into().unwrap()) as usize;
    let mut cd_upper_bound = eocd;

    // Support PKWARE ZIP64 EOCD Locator (`PK\x06\x07`) + ZIP64 EOCD (`PK\x06\x06`) for >65,535 entries or >4 GiB archives
    if eocd >= 20 && &bytes[eocd - 20..eocd - 16] == b"PK\x06\x07" {
        let z64_off_u64 = u64::from_le_bytes(bytes[eocd - 12..eocd - 4].try_into().unwrap());
        let z64_off = usize::try_from(z64_off_u64)
            .map_err(|_| "Invalid .ink ZIP64 EOCD offset".to_string())?;
        if z64_off.checked_add(56).is_none_or(|end| end > eocd - 20)
            || &bytes[z64_off..z64_off + 4] != b"PK\x06\x06"
        {
            return Err("Invalid .ink ZIP64 EOCD record".to_string());
        }
        let z64_entries = u64::from_le_bytes(bytes[z64_off + 32..z64_off + 40].try_into().unwrap());
        let z64_cd_size = u64::from_le_bytes(bytes[z64_off + 40..z64_off + 48].try_into().unwrap());
        let z64_cd_offset =
            u64::from_le_bytes(bytes[z64_off + 48..z64_off + 56].try_into().unwrap());
        total_entries = usize::try_from(z64_entries)
            .map_err(|_| "ZIP64 entry count overflow".to_string())?;
        cd_size =
            usize::try_from(z64_cd_size).map_err(|_| "ZIP64 central directory size overflow".to_string())?;
        cd_offset = usize::try_from(z64_cd_offset)
            .map_err(|_| "ZIP64 central directory offset overflow".to_string())?;
        cd_upper_bound = z64_off;
    }

    if cd_offset.checked_add(cd_size).is_none_or(|end| end > cd_upper_bound) {
        return Err("Invalid .ink ZIP archive: corrupt central directory bounds".to_string());
    }

    let mut entries = Vec::with_capacity(total_entries.min(MAX_TILE_ENTRIES + 4096));
    let mut pos = cd_offset;
    let cd_end = cd_offset + cd_size;

    while pos < cd_end {
        if pos + 46 > cd_end || &bytes[pos..pos + 4] != b"PK\x01\x02" {
            return Err("Invalid .ink ZIP archive: corrupt central directory header".to_string());
        }
        let method = u16::from_le_bytes([bytes[pos + 10], bytes[pos + 11]]);
        let crc32 = u32::from_le_bytes(bytes[pos + 16..pos + 20].try_into().unwrap());
        let comp_len32 = u32::from_le_bytes(bytes[pos + 20..pos + 24].try_into().unwrap());
        let uncomp_len32 = u32::from_le_bytes(bytes[pos + 24..pos + 28].try_into().unwrap());
        let name_len = u16::from_le_bytes([bytes[pos + 28], bytes[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([bytes[pos + 30], bytes[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([bytes[pos + 32], bytes[pos + 33]]) as usize;
        let local_off32 = u32::from_le_bytes(bytes[pos + 42..pos + 46].try_into().unwrap());

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        if name_end + extra_len + comment_len > cd_end {
            return Err("Invalid .ink ZIP archive: truncated entry metadata".to_string());
        }
        let name = std::str::from_utf8(&bytes[name_start..name_end])
            .map_err(|_| "Invalid UTF-8 filename in .ink archive".to_string())?
            .to_string();
        if !is_safe_zip_path(&name) {
            return Err(format!("Unsafe archive path in .ink file: \"{name}\""));
        }

        let mut comp_len = comp_len32 as usize;
        let mut uncomp_len = uncomp_len32 as usize;
        let mut local_off = local_off32 as usize;
        if comp_len32 == 0xFFFF_FFFF || uncomp_len32 == 0xFFFF_FFFF || local_off32 == 0xFFFF_FFFF {
            let extra = &bytes[name_end..name_end + extra_len];
            let mut ep = 0usize;
            while ep + 4 <= extra.len() {
                let id = u16::from_le_bytes([extra[ep], extra[ep + 1]]);
                let sz = u16::from_le_bytes([extra[ep + 2], extra[ep + 3]]) as usize;
                ep += 4;
                if ep + sz > extra.len() {
                    break;
                }
                if id == 0x0001 {
                    let mut z = ep;
                    let z_end = ep + sz;
                    if uncomp_len32 == 0xFFFF_FFFF && z + 8 <= z_end {
                        let v = u64::from_le_bytes(extra[z..z + 8].try_into().unwrap());
                        uncomp_len = usize::try_from(v)
                            .map_err(|_| "ZIP64 uncompressed size overflow".to_string())?;
                        z += 8;
                    }
                    if comp_len32 == 0xFFFF_FFFF && z + 8 <= z_end {
                        let v = u64::from_le_bytes(extra[z..z + 8].try_into().unwrap());
                        comp_len = usize::try_from(v)
                            .map_err(|_| "ZIP64 compressed size overflow".to_string())?;
                        z += 8;
                    }
                    if local_off32 == 0xFFFF_FFFF && z + 8 <= z_end {
                        let v = u64::from_le_bytes(extra[z..z + 8].try_into().unwrap());
                        local_off = usize::try_from(v)
                            .map_err(|_| "ZIP64 local header offset overflow".to_string())?;
                    }
                    break;
                }
                ep += sz;
            }
        }

        // Read local file header to compute exact compressed payload slice
        // `local_off` may come from a corrupt ZIP64 extra field: every offset computation is
        // checked so a huge value cannot overflow and wrap back into range.
        let corrupt_header = || format!("Corrupt local file header for entry \"{name}\"");
        let header_end = local_off
            .checked_add(30)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(corrupt_header)?;
        if &bytes[local_off..local_off + 4] != b"PK\x03\x04" {
            return Err(corrupt_header());
        }
        let lh_name_len =
            u16::from_le_bytes([bytes[local_off + 26], bytes[local_off + 27]]) as usize;
        let lh_extra_len =
            u16::from_le_bytes([bytes[local_off + 28], bytes[local_off + 29]]) as usize;
        let data_start = header_end
            .checked_add(lh_name_len)
            .and_then(|v| v.checked_add(lh_extra_len))
            .ok_or_else(corrupt_header)?;
        let data_end = data_start
            .checked_add(comp_len)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| format!("Truncated payload for entry \"{name}\""))?;

        entries.push(ParsedZipEntryRef {
            name,
            compression_method: method,
            crc32,
            uncompressed_len: uncomp_len,
            compressed_slice: &bytes[data_start..data_end],
        });

        pos = name_end + extra_len + comment_len;
    }

    Ok(entries)
}

fn inflate_zip_entry(entry: &ParsedZipEntryRef<'_>, max_bytes: usize) -> Result<Vec<u8>, String> {
    if entry.uncompressed_len > max_bytes {
        return Err(format!(
            "Entry \"{}\" exceeds safety size limit ({} > {})",
            entry.name, entry.uncompressed_len, max_bytes
        ));
    }
    let raw = match entry.compression_method {
        0 => entry.compressed_slice.to_vec(),
        8 => {
            let mut decoder = DeflateDecoder::new(entry.compressed_slice);
            let mut out = Vec::with_capacity(entry.uncompressed_len.min(max_bytes));
            let mut limited = decoder.by_ref().take((max_bytes + 1) as u64);
            limited
                .read_to_end(&mut out)
                .map_err(|e| format!("Failed to inflate entry \"{}\": {e}", entry.name))?;
            if out.len() > max_bytes {
                return Err(format!("Decompressed entry \"{}\" exceeded safety cap", entry.name));
            }
            out
        }
        other => {
            return Err(format!(
                "Unsupported ZIP compression method {} for \"{}\"",
                other, entry.name
            ))
        }
    };
    let actual_crc = crc32fast::hash(&raw);
    if entry.crc32 != 0 && actual_crc != entry.crc32 {
        return Err(format!("CRC32 mismatch in .ink entry \"{}\"", entry.name));
    }
    Ok(raw)
}

/// Fast preview-only extraction from `.ink` ZIP bytes (does not inflate any tile entries).
pub fn extract_ink_preview(zip_bytes: &[u8]) -> Option<Vec<u8>> {
    let entries = parse_zip_directory(zip_bytes).ok()?;
    let preview = entries.iter().find(|e| e.name == "preview.png")?;
    inflate_zip_entry(preview, MAX_PREVIEW_BYTES).ok()
}

/// Reads only the preview of an `.ink` file on disk. The writer stores `preview.png` first and
/// uncompressed, so a page list never has to load whole documents. Archives with another entry
/// order fall back to the full parser.
pub fn read_ink_preview_from_file(path: &Path) -> Option<Vec<u8>> {
    const NAME: &[u8] = b"preview.png";
    let mut file = File::open(path).ok()?;
    let mut header = [0u8; 30 + NAME.len()];
    file.read_exact(&mut header).ok()?;
    let u16_at = |i: usize| u16::from_le_bytes([header[i], header[i + 1]]);
    let u32_at = |i: usize| u32::from_le_bytes(header[i..i + 4].try_into().unwrap());
    let stored_len = u32_at(18);
    let is_leading_preview = &header[..4] == b"PK\x03\x04"
        && u16_at(6) & 0x0008 == 0
        && u16_at(8) == 0
        && u16_at(26) as usize == NAME.len()
        && &header[30..] == NAME
        && stored_len <= MAX_PREVIEW_BYTES as u32;
    if !is_leading_preview {
        return extract_ink_preview(&std::fs::read(path).ok()?);
    }
    file.seek(SeekFrom::Current(u16_at(28) as i64)).ok()?;
    let mut png = vec![0u8; stored_len as usize];
    file.read_exact(&mut png).ok()?;
    (crc32fast::hash(&png) == u32_at(14)).then_some(png)
}

struct TileWorkItem {
    zip_path: String,
    storage_format: TileFormat,
    mono_threshold: u8,
    tile: Arc<TileData>,
}

fn write_ink_to_writer<W: Write>(
    doc: &Document,
    writer: W,
    compression_level: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(W, StreamedInkSaveResult), String> {
    let level = compression_level.min(6);
    let mut used_keys = HashSet::new();
    let mut layer_tile_keys = HashMap::new();
    let mut layer_formats = HashMap::new();
    let mut masks_meta = HashMap::new();

    let mut tile_work: Vec<TileWorkItem> = Vec::new();
    let mut mask_count = 0usize;
    let mut manifest_layers: Vec<LayerNodeMeta> = Vec::with_capacity(doc.layers.len());

    for layer in &doc.layers {
        let safe_key = to_safe_zip_key(&layer.meta.id, &mut used_keys);
        layer_tile_keys.insert(layer.meta.id.clone(), safe_key.clone());

        if layer.meta.layer_type.has_tiles() {
            let io_fmt = layer.grid.format.io_storage_format();
            layer_formats.insert(layer.meta.id.clone(), io_fmt);
            let thresh = layer.meta.mono_threshold.unwrap_or(128);
            for (&coord, tile_arc) in &layer.grid.tiles {
                tile_work.push(TileWorkItem {
                    zip_path: format!("tiles/{safe_key}/{}_{}.bin", coord.tx, coord.ty),
                    storage_format: io_fmt,
                    mono_threshold: thresh,
                    tile: Arc::clone(tile_arc),
                });
            }
            for (&coord, imp_arc) in &layer.grid.impasto_tiles {
                tile_work.push(TileWorkItem {
                    zip_path: format!("impasto/{safe_key}/{}_{}.bin", coord.tx, coord.ty),
                    storage_format: TileFormat::Height16Float,
                    mono_threshold: 128,
                    tile: Arc::clone(imp_arc),
                });
            }
        }

        // Persist layer masks sparsely (`mask_tiles/{safeKey}/{tx}_{ty}.bin`) — zero dense w*h allocation!
        if layer.grid.has_mask && doc.dimensions.width > 0 && doc.dimensions.height > 0 {
            mask_count += 1;
            masks_meta.insert(
                layer.meta.id.clone(),
                MaskManifestMeta {
                    width: doc.dimensions.width,
                    height: doc.dimensions.height,
                    format: "alpha-8bit".to_string(),
                    default_value: layer.grid.mask_default_value,
                    sparse: true,
                },
            );
            for (&coord, mask_arc) in &layer.grid.mask_tiles {
                tile_work.push(TileWorkItem {
                    zip_path: format!("mask_tiles/{safe_key}/{}_{}.bin", coord.tx, coord.ty),
                    storage_format: TileFormat::Grayscale8Bit,
                    mono_threshold: 128,
                    tile: Arc::clone(mask_arc),
                });
            }
        }

        // Strip redundant base64 thumbnails from manifest.json (`parse_ink_document` regenerates
        // 64x64 layer & mask thumbnails in parallel on load).
        let mut clean_meta = layer.meta.clone();
        clean_meta.thumbnail_url = None;
        clean_meta.mask_thumbnail_url = None;
        manifest_layers.push(clean_meta);
    }

    let tile_count = tile_work.len();

    // Embed user-imported screentone textures referenced by any layer.
    let mut tone_texture_entries: Vec<ToneTextureManifestEntry> = Vec::new();
    let mut tone_texture_blobs: Vec<(String, Arc<crate::compositor::tone_maps::ToneTextureSource>)> =
        Vec::new();
    {
        let mut seen: HashSet<String> = HashSet::new();
        for layer in &doc.layers {
            let Some(id) = layer.meta.tone_texture_id.as_deref() else {
                continue;
            };
            if !id.starts_with("user:") || !seen.insert(id.to_string()) {
                continue;
            }
            let Some(src) = crate::compositor::tone_maps::user_tone_texture(id) else {
                continue;
            };
            let key = to_safe_zip_key(id, &mut used_keys);
            let path = format!("tone_textures/{key}.bin");
            tone_texture_entries.push(ToneTextureManifestEntry {
                id: id.to_string(),
                name: src.name.clone(),
                width: src.width,
                height: src.height,
                path: path.clone(),
            });
            tone_texture_blobs.push((path, src));
        }
    }

    // Generate preview.png directly in Rust from live tiles
    let preview = doc
        .render_flattened_png(PREVIEW_MAX_DIM, true, scratch)
        .ok();

    let (preview_manifest, preview_png, preview_data_url) = if let Some((pw, ph, png_bytes)) = preview
    {
        let data_url = png_codec::png_bytes_to_data_url(&png_bytes);
        (
            Some(PreviewManifestRef {
                path: "preview.png".to_string(),
                width: pw,
                height: ph,
            }),
            Some(png_bytes),
            Some(data_url),
        )
    } else {
        (None, None, None)
    };

    let mut zip = StreamingZipWriter::new(writer);

    // 1. Stream preview.png (stored without re-deflation)
    if let Some(ref png_bytes) = preview_png {
        zip.write_entry(prepare_zip_entry(
            "preview.png".to_string(),
            png_bytes,
            None,
        )?)?;
    }

    // 2. Compress & stream raster, impasto, and sparse mask tiles in bounded Rayon chunks
    //    so peak memory stays tiny even on multi-gigabyte 8K projects.
    for chunk in tile_work.chunks(STREAM_CHUNK_TILES) {
        let compressed_chunk: Result<Vec<PreparedZipEntry>, String> = chunk
            .par_iter()
            .map(|item| {
                let raw = item.tile.to_format_raw(
                    item.storage_format,
                    item.mono_threshold,
                    true, // Bayer-dither Rgba16Float -> Rgba8 on save boundary
                    scratch,
                )?;
                let mut record = Vec::with_capacity(TILE_BINARY_HEADER_BYTES + raw.len());
                record.push(item.storage_format.to_ink_byte());
                record.extend_from_slice(&(item.tile.version as u32).to_le_bytes());
                record.extend_from_slice(&(raw.len() as u32).to_le_bytes());
                record.extend_from_slice(&raw);
                prepare_zip_entry(item.zip_path.clone(), &record, Some(level))
            })
            .collect();
        for entry in compressed_chunk? {
            zip.write_entry(entry)?;
        }
    }

    for (path, src) in &tone_texture_blobs {
        zip.write_entry(prepare_zip_entry(path.clone(), &src.gray, Some(level))?)?;
    }

    for id in audio_sources::referenced_ids(doc.animation_timeline.as_ref()) {
        if let (Some(path), Some(bytes)) =
            (audio_sources::zip_path(&id), audio_sources::audio_source(&id))
        {
            zip.write_entry(prepare_zip_entry(path, &bytes, None)?)?;
        }
    }

    // 3. Stream compact manifest.json (no base64 thumbnail bloat)
    let manifest = InkProjectManifest {
        format: "ink-v2".to_string(),
        app: "Ink Studio".to_string(),
        version: "2.0".to_string(),
        tile_size: TILE_SIZE,
        name: doc.name.clone(),
        dimensions: doc.dimensions,
        color_mode: doc.color_mode,
        layers: manifest_layers,
        layer_formats,
        layer_tile_keys,
        masks_meta,
        perspective_ruler: doc.perspective_ruler.clone(),
        straight_ruler: doc.straight_ruler.clone(),
        animation_timeline: doc.animation_timeline.clone(),
        timelapse: doc.timelapse.clone(),
        canvas_texture: doc.canvas_texture.clone(),
        tone_textures: tone_texture_entries,
        tone_rules: TONE_RULES,
        work_time_ms: doc.work_time_ms,
        preview: preview_manifest,
        saved_at: unix_now_ms(),
    };
    let manifest_bytes = serde_json::to_vec(&manifest)
        .map_err(|e| format!("Failed to serialize .ink manifest.json: {e}"))?;
    zip.write_entry(prepare_zip_entry(
        "manifest.json".to_string(),
        &manifest_bytes,
        Some(6),
    )?)?;

    let (writer, bytes_written) = zip.finish()?;
    Ok((
        writer,
        StreamedInkSaveResult {
            bytes_written: bytes_written as usize,
            preview_png,
            preview_data_url,
            tile_count,
            mask_count,
        },
    ))
}

fn atomic_replace_file(tmp_path: &Path, target_path: &Path) -> Result<(), String> {
    match std::fs::rename(tmp_path, target_path) {
        Ok(()) => Ok(()),
        Err(first_err) => {
            if !target_path.exists() {
                let _ = std::fs::remove_file(tmp_path);
                return Err(format!(
                    "Failed to finalize .ink file {}: {first_err}",
                    target_path.display()
                ));
            }
            let seq = STREAM_SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
            let fname = target_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("project.ink");
            let backup_path: PathBuf = target_path.with_file_name(format!(
                ".{fname}.inkbak.{}.{seq}",
                std::process::id()
            ));
            std::fs::rename(target_path, &backup_path).map_err(|e| {
                let _ = std::fs::remove_file(tmp_path);
                format!(
                    "Failed to stage existing .ink file {}: {e}",
                    target_path.display()
                )
            })?;
            match std::fs::rename(tmp_path, target_path) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&backup_path);
                    Ok(())
                }
                Err(replace_err) => {
                    let _ = std::fs::rename(&backup_path, target_path);
                    let _ = std::fs::remove_file(tmp_path);
                    Err(format!(
                        "Failed to replace .ink file {}: {replace_err}",
                        target_path.display()
                    ))
                }
            }
        }
    }
}

/// Streams a `.ink` v2 ZIP archive directly to `target_path` via a sibling temporary file
/// and atomic rename, compressing sparse raster/impasto/mask tiles in bounded Rayon chunks
/// with zero full-archive RAM buffering!
pub fn write_ink_document_to_file(
    doc: &Document,
    target_path: &Path,
    compression_level: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<StreamedInkSaveResult, String> {
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create parent directory {}: {e}",
                    parent.display()
                )
            })?;
        }
    }

    let seq = STREAM_SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let fname = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("project.ink");
    let tmp_path = target_path.with_file_name(format!(
        ".{fname}.inktmp.{}.{seq}",
        std::process::id()
    ));

    let write_res: Result<StreamedInkSaveResult, String> = (|| {
        let file = File::create(&tmp_path).map_err(|e| {
            format!(
                "Failed to create temp .ink file {}: {e}",
                tmp_path.display()
            )
        })?;
        let buffered = BufWriter::with_capacity(256 * 1024, file);
        let (mut buffered, result) =
            write_ink_to_writer(doc, buffered, compression_level, scratch)?;
        buffered
            .flush()
            .map_err(|e| format!("Failed to flush .ink file buffer: {e}"))?;
        let file = buffered
            .into_inner()
            .map_err(|e| format!("Failed to finish .ink file buffer: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync .ink file to disk: {e}"))?;
        drop(file);
        Ok(result)
    })();

    let result = match write_res {
        Ok(r) => r,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(e);
        }
    };

    atomic_replace_file(&tmp_path, target_path)?;
    Ok(result)
}

/// The archive entries and a manifest with a new, empty recording, if the document has one.
fn replace_recording<'a>(
    zip_bytes: &'a [u8],
    recording_id: &str,
) -> Option<(Vec<ParsedZipEntryRef<'a>>, Vec<u8>)> {
    let entries = parse_zip_directory(zip_bytes).ok()?;
    let entry = entries.iter().find(|e| e.name == "manifest.json")?;
    let raw = inflate_zip_entry(entry, MAX_MANIFEST_BYTES).ok()?;
    let mut manifest: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    let timelapse = manifest.get_mut("timelapse")?.as_object_mut()?;
    timelapse.get("recordingId")?;
    // Without an id the app would look for a recording by file path and could find an old one.
    timelapse.insert("recordingId".to_string(), recording_id.into());
    timelapse.remove("nextIndex");
    timelapse.insert("frameCount".to_string(), 0.into());
    let manifest = serde_json::to_vec(&manifest).ok()?;
    Some((entries, manifest))
}

/// Copies an `.ink` file for use as a separate document. The recording settings are kept, but the
/// copy adds its frames to `recording_id` instead of the recording of the original.
pub fn copy_ink_as_new_document(
    source: &Path,
    target: &Path,
    recording_id: &str,
) -> Result<(), String> {
    let bytes = std::fs::read(source).map_err(|e| e.to_string())?;
    let Some((entries, manifest)) = replace_recording(&bytes, recording_id) else {
        return std::fs::write(target, &bytes).map_err(|e| e.to_string());
    };
    let file = File::create(target).map_err(|e| e.to_string())?;
    let mut zip = StreamingZipWriter::new(BufWriter::with_capacity(256 * 1024, file));
    for entry in entries {
        zip.write_entry(if entry.name == "manifest.json" {
            prepare_zip_entry(entry.name, &manifest, Some(6))?
        } else {
            PreparedZipEntry {
                uncompressed_len: u32::try_from(entry.uncompressed_len)
                    .map_err(|_| format!("ZIP entry {} exceeds 4 GB limit", entry.name))?,
                name: entry.name,
                compression_method: entry.compression_method,
                crc32: entry.crc32,
                compressed_data: entry.compressed_slice.to_vec(),
            }
        })?;
    }
    zip.finish().map(|_| ())
}

/// Serializes `doc` directly from Rust's sparse tile grids into a `.ink` v2 ZIP archive
/// using Rayon multi-core parallel DEFLATE compression (zero JS pixel IPC!).
pub fn serialize_ink_document(
    doc: &Document,
    compression_level: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<SerializedInkResult, String> {
    let (bytes, res) = write_ink_to_writer(doc, Vec::new(), compression_level, scratch)?;
    Ok(SerializedInkResult {
        bytes,
        preview_png: res.preview_png,
        preview_data_url: res.preview_data_url,
        tile_count: res.tile_count,
        mask_count: res.mask_count,
    })
}

/// Parses a `.ink` v2 ZIP archive directly into a Rust [`Document`] with parallel Rayon tile
/// decompression, zero-copy hydration, and parallel 64×64 thumbnail generation!
pub fn parse_ink_document(
    zip_bytes: &[u8],
    doc_id: impl Into<String>,
    fallback_name: &str,
    max_history_steps: usize,
) -> Result<Document, String> {
    let entries = parse_zip_directory(zip_bytes)?;
    let manifest_entry = entries
        .iter()
        .find(|e| e.name == "manifest.json")
        .ok_or_else(|| "Invalid .ink project: missing manifest.json".to_string())?;
    let manifest_raw = inflate_zip_entry(manifest_entry, MAX_MANIFEST_BYTES)?;
    let mut manifest: InkProjectManifest = serde_json::from_slice(&manifest_raw)
        .map_err(|e| format!("Invalid .ink manifest.json: {e}"))?;
    convert_old_tones(manifest.tone_rules, &mut manifest.layers);

    let width = manifest.dimensions.width;
    let height = manifest.dimensions.height;
    if width == 0 || height == 0 || width > MAX_DOCUMENT_DIM || height > MAX_DOCUMENT_DIM {
        return Err(format!("Invalid .ink dimensions: {width}x{height}"));
    }

    for entry in &entries {
        if let Some(id) = audio_sources::id_from_zip_path(&entry.name) {
            // A damaged sound must not keep the drawings from opening
            if let Ok(bytes) = inflate_zip_entry(entry, audio_sources::MAX_AUDIO_SOURCE_BYTES) {
                let _ = audio_sources::insert_audio_source(&id, bytes);
            }
        }
    }

    // Restore embedded user screentone textures before any layer renders.
    for tex in &manifest.tone_textures {
        let expected = tex.width as usize * tex.height as usize;
        if !tex.id.starts_with("user:") || expected == 0 || expected > MAX_TONE_TEXTURE_BYTES {
            continue;
        }
        let Some(entry) = entries.iter().find(|e| e.name == tex.path) else {
            continue;
        };
        if let Ok(gray) = inflate_zip_entry(entry, MAX_TONE_TEXTURE_BYTES) {
            if gray.len() == expected {
                crate::compositor::tone_maps::insert_user_tone_texture(
                    &tex.id,
                    crate::compositor::tone_maps::ToneTextureSource {
                        name: tex.name.clone(),
                        width: tex.width,
                        height: tex.height,
                        gray,
                    },
                );
            }
        }
    }

    // Build reverse safeKey -> layerId mapping
    let mut key_to_layer_id: HashMap<String, String> = HashMap::new();
    for (lid, safe_key) in &manifest.layer_tile_keys {
        if !safe_key.is_empty() {
            key_to_layer_id.insert(safe_key.clone(), lid.clone());
        }
    }
    for layer in &manifest.layers {
        key_to_layer_id
            .entry(layer.id.clone())
            .or_insert_with(|| layer.id.clone());
    }

    // Classify tile, impasto heightfield, & mask ZIP entries
    let mut tile_refs: Vec<(&ParsedZipEntryRef<'_>, String, i32, i32, TileKind)> = Vec::new();
    let mut mask_refs: Vec<(&ParsedZipEntryRef<'_>, String)> = Vec::new();

    for entry in &entries {
        if let Some(rest) = entry.name.strip_prefix("tiles/") {
            if let Some((safe_key, file_part)) = rest.split_once('/') {
                if let Some(stem) = file_part.strip_suffix(".bin") {
                    if let Some((tx_s, ty_s)) = stem.split_once('_') {
                        if let (Ok(tx), Ok(ty), Some(lid)) = (
                            tx_s.parse::<i32>(),
                            ty_s.parse::<i32>(),
                            key_to_layer_id.get(safe_key),
                        ) {
                            tile_refs.push((entry, lid.clone(), tx, ty, TileKind::Raster));
                        }
                    }
                }
            }
        } else if let Some(rest) = entry.name.strip_prefix("impasto/") {
            if let Some((safe_key, file_part)) = rest.split_once('/') {
                if let Some(stem) = file_part.strip_suffix(".bin") {
                    if let Some((tx_s, ty_s)) = stem.split_once('_') {
                        if let (Ok(tx), Ok(ty), Some(lid)) = (
                            tx_s.parse::<i32>(),
                            ty_s.parse::<i32>(),
                            key_to_layer_id.get(safe_key),
                        ) {
                            tile_refs.push((entry, lid.clone(), tx, ty, TileKind::ImpastoHeight));
                        }
                    }
                }
            }
        } else if let Some(rest) = entry.name.strip_prefix("mask_tiles/") {
            if let Some((safe_key, file_part)) = rest.split_once('/') {
                if let Some(stem) = file_part.strip_suffix(".bin") {
                    if let Some((tx_s, ty_s)) = stem.split_once('_') {
                        if let (Ok(tx), Ok(ty), Some(lid)) = (
                            tx_s.parse::<i32>(),
                            ty_s.parse::<i32>(),
                            key_to_layer_id.get(safe_key),
                        ) {
                            tile_refs.push((entry, lid.clone(), tx, ty, TileKind::Mask));
                        }
                    }
                }
            }
        } else if let Some(rest) = entry.name.strip_prefix("masks/") {
            if let Some(safe_key) = rest.strip_suffix(".bin") {
                if let Some(lid) = key_to_layer_id.get(safe_key) {
                    mask_refs.push((entry, lid.clone()));
                }
            }
        }
    }

    if tile_refs.len() > MAX_TILE_ENTRIES {
        return Err(format!(
            "Invalid .ink project: tile count {} exceeds limit",
            tile_refs.len()
        ));
    }

    // Parallel-inflate and decode all raster & impasto tiles via Rayon
    let decoded_tiles: Result<Vec<(String, TileKind, TileCoord, TileData)>, String> = tile_refs
        .into_par_iter()
        .map(|(entry, layer_id, tx, ty, kind)| {
            let payload = inflate_zip_entry(entry, 4 * 1024 * 1024)?;
            if payload.len() < TILE_BINARY_HEADER_BYTES {
                return Err(format!(
                    "Corrupted .ink tile ({layer_id} {tx}_{ty}): truncated header"
                ));
            }
            let fmt = TileFormat::from_ink_byte(payload[0]).ok_or_else(|| {
                format!(
                    "Corrupted .ink tile ({layer_id} {tx}_{ty}): unknown format {}",
                    payload[0]
                )
            })?;
            let version = u32::from_le_bytes(payload[1..5].try_into().unwrap()) as u64;
            let data_len = u32::from_le_bytes(payload[5..9].try_into().unwrap()) as usize;
            let expected = fmt.byte_size();
            if data_len != expected || payload.len() != TILE_BINARY_HEADER_BYTES + expected {
                return Err(format!(
                    "Corrupted .ink tile ({layer_id} {tx}_{ty}): length mismatch"
                ));
            }
            let mut td = TileData::from_raw_auto_compact(
                fmt,
                kind,
                payload[TILE_BINARY_HEADER_BYTES..].to_vec(),
            );
            if version > 0 {
                td.version = version;
                reserve_tile_version(version);
            }
            Ok((layer_id, kind, TileCoord::new(tx, ty), td))
        })
        .collect();
    let decoded_tiles = decoded_tiles?;

    // Parallel-inflate and decode all masks via Rayon
    type DecodedMaskEntry = (String, u32, u32, Vec<u8>);
    let decoded_masks: Result<Vec<DecodedMaskEntry>, String> = mask_refs
        .into_par_iter()
        .map(|(entry, layer_id)| {
            let payload = inflate_zip_entry(entry, 128 * 1024 * 1024)?;
            if payload.len() < MASK_BINARY_HEADER_BYTES {
                return Err(format!("Corrupted .ink mask ({layer_id}): truncated header"));
            }
            let mw = u32::from_le_bytes(payload[0..4].try_into().unwrap());
            let mh = u32::from_le_bytes(payload[4..8].try_into().unwrap());
            let expected = (mw as usize)
                .checked_mul(mh as usize)
                .ok_or_else(|| "Mask dimensions overflow".to_string())?;
            if payload.len() != MASK_BINARY_HEADER_BYTES + expected {
                return Err(format!("Corrupted .ink mask ({layer_id}): length mismatch"));
            }
            Ok((
                layer_id,
                mw,
                mh,
                payload[MASK_BINARY_HEADER_BYTES..].to_vec(),
            ))
        })
        .collect();
    let decoded_masks = decoded_masks?;

    // Group decoded tiles, impasto height tiles, sparse mask tiles, & legacy dense masks by layer ID
    let mut tiles_by_layer: HashMap<String, Vec<(TileCoord, TileData)>> = HashMap::new();
    let mut impasto_by_layer: HashMap<String, Vec<(TileCoord, TileData)>> = HashMap::new();
    let mut mask_tiles_by_layer: HashMap<String, Vec<(TileCoord, TileData)>> = HashMap::new();
    for (lid, kind, coord, td) in decoded_tiles {
        match kind {
            TileKind::ImpastoHeight => {
                impasto_by_layer.entry(lid).or_default().push((coord, td));
            }
            TileKind::Mask => {
                mask_tiles_by_layer.entry(lid).or_default().push((coord, td));
            }
            TileKind::Raster => {
                tiles_by_layer.entry(lid).or_default().push((coord, td));
            }
        }
    }
    let mut masks_by_layer: HashMap<String, (u32, u32, Vec<u8>)> = HashMap::new();
    for (lid, mw, mh, data) in decoded_masks {
        masks_by_layer.insert(lid, (mw, mh, data));
    }

    // Move per-layer decoded tiles out of maps BEFORE parallel assembly so every `TileData`
    // moves zero-copy into `Arc::new(td)` (eliminating 100% of tile `.clone()` RAM spikes!).
    let layer_inputs: Vec<_> = manifest
        .layers
        .into_iter()
        .map(|meta| {
            let fmt = manifest
                .layer_formats
                .get(&meta.id)
                .copied()
                .unwrap_or(TileFormat::Color32Bit);
            let sparse_meta = manifest
                .masks_meta
                .get(&meta.id)
                .filter(|m| m.sparse)
                .cloned();
            let layer_tiles = tiles_by_layer.remove(&meta.id);
            let imp_tiles = impasto_by_layer.remove(&meta.id);
            let sparse_tiles = mask_tiles_by_layer.remove(&meta.id);
            let legacy_mask = masks_by_layer.remove(&meta.id);
            (meta, fmt, sparse_meta, layer_tiles, imp_tiles, sparse_tiles, legacy_mask)
        })
        .collect();

    // Assemble LayerNodes and generate 64×64 thumbnails in parallel
    let nodes: Vec<LayerNode> = layer_inputs
        .into_par_iter()
        .map(
            |(mut meta, fmt, sparse_meta, layer_tiles, imp_tiles, sparse_tiles, legacy_mask)| {
                let mut grid = SparseLayerGrid::new(fmt);
                if let Some(layer_tiles) = layer_tiles {
                    if let Some((_, first)) = layer_tiles.first() {
                        grid.format = first.format;
                    }
                    for (coord, td) in layer_tiles {
                        grid.set_tile(coord, Arc::new(td));
                    }
                }
                if let Some(imp_tiles) = imp_tiles {
                    for (coord, td) in imp_tiles {
                        grid.set_impasto_tile(coord, Arc::new(td));
                    }
                }
                if sparse_meta.is_some() || sparse_tiles.is_some() {
                    let default_val = sparse_meta.map(|m| m.default_value).unwrap_or(255);
                    grid.init_mask(default_val);
                    if let Some(mtiles) = sparse_tiles {
                        for (coord, td) in mtiles {
                            grid.set_mask_tile(coord, Arc::new(td));
                        }
                    }
                    meta.has_mask = true;
                    if meta.mask_enabled.is_none() {
                        meta.mask_enabled = Some(true);
                    }
                    if meta.mask_linked.is_none() {
                        meta.mask_linked = Some(true);
                    }
                    meta.mask_version = Some(grid.mask_version);
                } else if let Some((mw, mh, mask_bytes)) = legacy_mask {
                    // Legacy dense `masks/{safeKey}.bin` archive fallback
                    grid.init_mask(255);
                    let _ = grid.write_mask8_rect(&mask_bytes, RectI32::new(0, 0, mw, mh), None);
                    meta.has_mask = true;
                    if meta.mask_enabled.is_none() {
                        meta.mask_enabled = Some(true);
                    }
                    if meta.mask_linked.is_none() {
                        meta.mask_linked = Some(true);
                    }
                    meta.mask_version = Some(grid.mask_version);
                }

            let mut node = LayerNode { meta, grid };
            node.restore_stroke_list();
            if node.meta.layer_type.has_tiles() {
                if let Ok((tw, th, rgba)) = crate::io::compositor_cpu::render_layer_thumbnail_rgba(
                    &node, width, height, 64, 64, None,
                ) {
                    if let Ok(png) = png_codec::encode_rgba8_to_png(tw, th, &rgba) {
                        node.meta.thumbnail_url = Some(png_codec::png_bytes_to_data_url(&png));
                    }
                }
            }
            if node.grid.has_mask {
                if let Ok((tw, th, rgba)) = crate::io::compositor_cpu::render_mask_thumbnail_rgba(
                    &node, width, height, 64, 64, None,
                ) {
                    if let Ok(png) = png_codec::encode_rgba8_to_png(tw, th, &rgba) {
                        node.meta.mask_thumbnail_url = Some(png_codec::png_bytes_to_data_url(&png));
                    }
                }
            }
            node
        })
        .collect();

    let preview_data_url = entries
        .iter()
        .find(|e| e.name == "preview.png")
        .and_then(|e| inflate_zip_entry(e, 16 * 1024 * 1024).ok())
        .map(|png| png_codec::png_bytes_to_data_url(&png));

    let doc_name = if manifest.name.trim().is_empty() {
        fallback_name.to_string()
    } else {
        manifest.name
    };

    let mut doc = Document::from_layers(
        doc_id,
        doc_name,
        manifest.dimensions,
        manifest.color_mode,
        nodes,
        None,
        max_history_steps,
    );
    doc.perspective_ruler = manifest.perspective_ruler;
    doc.straight_ruler = manifest.straight_ruler;
    doc.animation_timeline = manifest.animation_timeline;
    doc.timelapse = manifest.timelapse;
    doc.canvas_texture = manifest.canvas_texture.and_then(|c| c.sanitized());
    doc.work_time_ms = manifest.work_time_ms;
    doc.preview_data_url = preview_data_url;

    Ok(doc)
}

#[cfg(test)]
mod tone_rules_tests {
    use super::*;
    use crate::document::{LayerNodeMeta, ToneDotShape};

    #[test]
    fn tones_of_older_files_are_converted_once() {
        let mut meta = LayerNodeMeta::new_raster("a", "A");
        meta.tone_enabled = Some(true);
        meta.tone_angle = Some(30.0);
        meta.tone_dot_shape = Some(ToneDotShape::Line);
        let dimensions = crate::document::CanvasDimensions { width: 256, height: 256, dpi: 600 };
        let mode = crate::document::CanvasColorMode::Color;
        let mut doc = Document::new_blank("d", "D", dimensions, mode, "#ffffff", 60.0, 20);
        let grid = crate::tiles::SparseLayerGrid::new(crate::tiles::TileFormat::Color32Bit);
        doc.layers = vec![crate::document::LayerNode { meta, grid }];
        let file = serialize_ink_document(&doc, 1, None).unwrap().bytes;

        // The same file as an older version wrote it
        let mut writer = StreamingZipWriter::new(Vec::new());
        for entry in parse_zip_directory(&file).unwrap() {
            let mut data = inflate_zip_entry(&entry, 1 << 24).unwrap().to_vec();
            if entry.name == "manifest.json" {
                let mut manifest: serde_json::Value = serde_json::from_slice(&data).unwrap();
                let rules = manifest.as_object_mut().unwrap().remove("toneRules");
                assert_eq!(rules, Some(TONE_RULES.into()));
                data = serde_json::to_vec(&manifest).unwrap();
            }
            writer.write_entry(prepare_zip_entry(entry.name.to_string(), &data, None).unwrap()).unwrap();
        }
        let old_file = writer.finish().unwrap().0;

        let tone = |file: &[u8]| {
            let doc = parse_ink_document(file, "d", "d", 1).unwrap();
            let meta = &doc.layers.iter().find(|l| l.meta.id == "a").unwrap().meta;
            (meta.tone_angle, meta.tone_white)
        };
        assert_eq!(tone(&file), (Some(30.0), None));
        assert_eq!(tone(&old_file), (Some(60.0), Some(false)));
    }
}

#[cfg(test)]
mod zip64_tests {
    use super::*;

    #[test]
    fn streaming_zip64_roundtrip_over_65535_entries() {
        let count = 66_000usize;
        let mut writer = StreamingZipWriter::new(Vec::<u8>::with_capacity(count * 96));
        for i in 0..count {
            let payload = (i as u32).to_le_bytes();
            let entry = prepare_zip_entry(format!("t/{i}.bin"), &payload, None).unwrap();
            writer.write_entry(entry).unwrap();
        }
        let (archive, written) = writer.finish().unwrap();
        assert_eq!(archive.len() as u64, written);

        let parsed = parse_zip_directory(&archive).unwrap();
        assert_eq!(parsed.len(), count);
        assert_eq!(parsed[0].name, "t/0.bin");
        assert_eq!(parsed[65_999].name, "t/65999.bin");
        let last_bytes = inflate_zip_entry(&parsed[65_999], 64).unwrap();
        assert_eq!(last_bytes, (65_999u32).to_le_bytes());
    }
}

fn compress_tile_work_chunk(
    chunk: &[TileWorkItem],
    level: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<Vec<PreparedZipEntry>, String> {
    chunk
        .par_iter()
        .map(|item| {
            let raw = item.tile.to_format_raw(
                item.storage_format,
                item.mono_threshold,
                true, // Bayer-dither Rgba16Float -> Rgba8 on save boundary
                scratch,
            )?;
            let mut record = Vec::with_capacity(TILE_BINARY_HEADER_BYTES + raw.len());
            record.push(item.storage_format.to_ink_byte());
            record.extend_from_slice(&(item.tile.version as u32).to_le_bytes());
            record.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            record.extend_from_slice(&raw);
            prepare_zip_entry(item.zip_path.clone(), &record, Some(level))
        })
        .collect()
}

/// Decodes a 9-byte-header tile binary payload shared by `.ink` and `.noteink` archives:
/// `[format:u8][version:u32 LE][dataLen:u32 LE][rawTileBytes]`. `format_label` is the
/// container name used in error messages (`.ink` / `.noteink`); `context` identifies the
/// layer/tile for diagnostics.
fn decode_tile_binary(
    payload: &[u8],
    format_label: &str,
    context: &str,
    kind: TileKind,
) -> Result<TileData, String> {
    if payload.len() < TILE_BINARY_HEADER_BYTES {
        return Err(format!(
            "Corrupted {format_label} tile ({context}): truncated header"
        ));
    }
    let fmt = TileFormat::from_ink_byte(payload[0]).ok_or_else(|| {
        format!(
            "Corrupted {format_label} tile ({context}): unknown format {}",
            payload[0]
        )
    })?;
    let version = u32::from_le_bytes(payload[1..5].try_into().unwrap()) as u64;
    let data_len = u32::from_le_bytes(payload[5..9].try_into().unwrap()) as usize;
    let expected = fmt.byte_size();
    if data_len != expected || payload.len() != TILE_BINARY_HEADER_BYTES + expected {
        return Err(format!(
            "Corrupted {format_label} tile ({context}): length mismatch"
        ));
    }
    let mut td = TileData::from_raw_auto_compact(
        fmt,
        kind,
        payload[TILE_BINARY_HEADER_BYTES..].to_vec(),
    );
    if version > 0 {
        td.version = version;
        reserve_tile_version(version);
    }
    Ok(td)
}

/// Decodes an 8-byte-header dense mask binary payload shared by `.ink` and `.noteink`
/// archives: `[width:u32 LE][height:u32 LE][alpha8Bytes]`.
fn decode_mask_binary(
    payload: &[u8],
    format_label: &str,
    context: &str,
) -> Result<(u32, u32, Vec<u8>), String> {
    if payload.len() < MASK_BINARY_HEADER_BYTES {
        return Err(format!(
            "Corrupted {format_label} mask ({context}): truncated header"
        ));
    }
    let mw = u32::from_le_bytes(payload[0..4].try_into().unwrap());
    let mh = u32::from_le_bytes(payload[4..8].try_into().unwrap());
    let expected = (mw as usize)
        .checked_mul(mh as usize)
        .ok_or_else(|| "Mask dimensions overflow".to_string())?;
    if payload.len() != MASK_BINARY_HEADER_BYTES + expected {
        return Err(format!(
            "Corrupted {format_label} mask ({context}): length mismatch"
        ));
    }
    Ok((mw, mh, payload[MASK_BINARY_HEADER_BYTES..].to_vec()))
}

/// Inputs for rebuilding one `LayerNode` from decoded archive tiles (shared by the
/// `.ink` and `.noteink` parsers).
struct LayerAssemblyInput {
    meta: LayerNodeMeta,
    format: TileFormat,
    sparse_meta: Option<MaskManifestMeta>,
    layer_tiles: Option<Vec<(TileCoord, TileData)>>,
    impasto_tiles: Option<Vec<(TileCoord, TileData)>>,
    sparse_mask_tiles: Option<Vec<(TileCoord, TileData)>>,
    legacy_mask: Option<(u32, u32, Vec<u8>)>,
    width: u32,
    height: u32,
}

/// Rebuilds a `LayerNode` (sparse grid hydration + regenerated 64×64 thumbnails) from
/// decoded archive tiles. Zero-copy: every `TileData` moves into `Arc::new(td)`.
fn assemble_layer_node(input: LayerAssemblyInput) -> LayerNode {
    let LayerAssemblyInput {
        mut meta,
        format,
        sparse_meta,
        layer_tiles,
        impasto_tiles,
        sparse_mask_tiles,
        legacy_mask,
        width,
        height,
    } = input;
    let mut grid = SparseLayerGrid::new(format);
    if let Some(layer_tiles) = layer_tiles {
        if let Some((_, first)) = layer_tiles.first() {
            grid.format = first.format;
        }
        for (coord, td) in layer_tiles {
            grid.set_tile(coord, Arc::new(td));
        }
    }
    if let Some(imp_tiles) = impasto_tiles {
        for (coord, td) in imp_tiles {
            grid.set_impasto_tile(coord, Arc::new(td));
        }
    }
    if sparse_meta.is_some() || sparse_mask_tiles.is_some() {
        let default_val = sparse_meta.map(|m| m.default_value).unwrap_or(255);
        grid.init_mask(default_val);
        if let Some(mtiles) = sparse_mask_tiles {
            for (coord, td) in mtiles {
                grid.set_mask_tile(coord, Arc::new(td));
            }
        }
        meta.has_mask = true;
        if meta.mask_enabled.is_none() {
            meta.mask_enabled = Some(true);
        }
        if meta.mask_linked.is_none() {
            meta.mask_linked = Some(true);
        }
        meta.mask_version = Some(grid.mask_version);
    } else if let Some((mw, mh, mask_bytes)) = legacy_mask {
        // Legacy dense `masks/{safeKey}.bin` archive fallback
        grid.init_mask(255);
        let _ = grid.write_mask8_rect(&mask_bytes, RectI32::new(0, 0, mw, mh), None);
        meta.has_mask = true;
        if meta.mask_enabled.is_none() {
            meta.mask_enabled = Some(true);


}
}
}
/// binary directory in the archive), an optional page template (`blank` | `grid` |
/// `ruled` | `dot`), and the single-page engine [`Document`] holding that page's layers,
/// tiles, and vector strokes (TASK-214 Rev. 2 §1.1: multi-page is a storage concern).
pub struct NoteinkPage<'a> {
    pub id: String,
    pub template: Option<String>,
    pub document: &'a Document,
}

/// One ingested source bundled into a `.noteink` archive (TASK-214 Rev. 2 §3.1/§4.2).
/// The engine never parses PDF bytes — callers supply `sha256`/`page_count` metadata;
/// `bytes` is packed verbatim with STORE (compression method 0) only when
/// `serialize_noteink_document` runs with `include_sources = true`.
pub struct NoteinkSource<'a> {
    /// Unique id referenced from [`PdfLinkedMeta::source_id`](crate::document::PdfLinkedMeta).
    pub id: String,
    /// Source kind; `noteink-v1` defines only `"pdf"`.
    pub kind: &'a str,
    pub sha256: Option<String>,
    pub page_count: Option<u32>,
    pub title: Option<String>,
    /// `"full"` (default) — future: `"subset"` | `"external"`.
    pub embed_mode: Option<String>,
    /// Raw source bytes; `None` records metadata only (no ZIP entry).
    pub bytes: Option<&'a [u8]>,
}

fn default_embed_mode() -> String {
    "full".to_string()
}

/// Result of `.noteink` serialization.
#[derive(Debug, Clone)]
pub struct SerializedNoteinkResult {
    pub bytes: Vec<u8>,
    pub preview_png: Option<Vec<u8>>,
    pub preview_data_url: Option<String>,
    pub tile_count: usize,
    pub mask_count: usize,
    /// Number of source binaries actually packed (0 when `include_sources` is false).
    pub source_count: usize,
}

/// Result of streaming `.noteink` serialization into a generic writer (mirrors
/// [`StreamedInkSaveResult`]: the archive bytes live in the writer, not here).
#[derive(Debug, Clone)]
struct StreamedNoteinkSaveResult {
    preview_png: Option<Vec<u8>>,
    preview_data_url: Option<String>,
    tile_count: usize,
    mask_count: usize,
    source_count: usize,
}

/// One hydrated page of a parsed `.noteink` notebook.
#[derive(Debug)]
pub struct NoteinkPageDocument {
    pub id: String,
    pub template: Option<String>,
    /// Single-page engine document (page id as document id, notebook name, page dimensions).
    pub document: Document,
}

/// Result of parsing a `.noteink` notebook: per-page engine documents + source metadata.
/// Source PDF bytes are never hydrated — only their manifest metadata is returned.
#[derive(Debug)]
pub struct NoteinkDocument {
    pub name: String,
    pub pages: Vec<NoteinkPageDocument>,
    pub sources: Vec<NoteinkSourceManifest>,
    pub preview_data_url: Option<String>,
    pub work_time_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteinkPageManifest {
    id: String,
    dimensions: CanvasDimensions,
    /// Per-page ink file path (`layers/<pageId>.json`).
    ink: String,
    /// Optional page template: `blank` | `grid` | `ruled` | `dot`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    template: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteinkSourceManifest {
    pub id: String,
    pub kind: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(rename = "embed_mode", default = "default_embed_mode")]
    pub embed_mode: String,
}

/// Root `manifest.json` of a `.noteink` archive (TASK-214 Rev. 2 §3.1). Field names follow
/// the design spec literally: `schema_version` / `embed_mode` / `last_mode` stay snake_case
/// while the rest of the schema is camelCase.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteinkManifest {
    format: String,
    #[serde(rename = "schema_version")]
    schema_version: u32,
    app: String,
    version: String,
    name: String,
    pages: Vec<NoteinkPageManifest>,
    sources: Vec<NoteinkSourceManifest>,
    /// Reserved for a future mode switcher (canvas/notebook/pdf); MVP does not implement.
    #[serde(rename = "last_mode", default)]
    last_mode: Option<serde_json::Value>,
    tile_size: usize,
    /// User-imported screentone textures shared at the archive root (`tone_textures/<key>.bin`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tone_textures: Vec<ToneTextureManifestEntry>,
    #[serde(default)]
    work_time_ms: u64,
    #[serde(default)]
    preview: Option<PreviewManifestRef>,
    #[serde(default)]
    saved_at: u64,
}

/// Per-page ink file (`layers/<pageId>.json`): the page's full layer metadata — including
/// `vectorStrokes`, which `.ink` keeps in the root manifest but `.noteink` moves per page —
/// plus the tile-format / safe-key / mask maps needed to rebuild the page's engine document.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteinkPageInkFile {
    color_mode: CanvasColorMode,
    layers: Vec<LayerNodeMeta>,
    #[serde(default)]
    layer_formats: HashMap<String, TileFormat>,
    #[serde(default)]
    layer_tile_keys: HashMap<String, String>,
    #[serde(default)]
    masks_meta: HashMap<String, MaskManifestMeta>,
}

/// Streams a multi-page `.noteink` notebook into a flat single-level ZIP archive:
/// per-page namespaced `tiles/` / `impasto/` / `mask_tiles/` binaries, per-page
/// `layers/<pageId>.json` ink files, root-shared `tone_textures/`, STORE-packed
/// `sources/` PDFs, and the `noteink-v1` root manifest.
fn write_noteink_to_writer<W: Write>(
    pages: &[NoteinkPage<'_>],
    sources: &[NoteinkSource<'_>],
    name: &str,
    include_sources: bool,
    writer: W,
    compression_level: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(W, StreamedNoteinkSaveResult), String> {
    if pages.is_empty() {
        return Err("Invalid .noteink save: at least one page is required".to_string());
    }
    let mut seen_source_ids = HashSet::new();
    for source in sources {
        if !seen_source_ids.insert(source.id.as_str()) {
            return Err(format!(
                "Invalid .noteink save: duplicate source id \"{}\"",
                source.id
            ));
        }
    }

    let level = compression_level.min(6);
    let mut used_page_keys = HashSet::new();
    let mut used_tone_keys = HashSet::new();
    let mut used_source_keys = HashSet::new();

    let mut tile_work: Vec<TileWorkItem> = Vec::new();
    let mut mask_count = 0usize;
    let mut page_manifests: Vec<NoteinkPageManifest> = Vec::with_capacity(pages.len());
    let mut page_ink_files: Vec<(String, NoteinkPageInkFile)> = Vec::with_capacity(pages.len());
    let mut work_time_total = 0u64;

    for page in pages {
        // Page ids namespace every per-layer binary directory in `.noteink` archives.
        let page_seg = to_safe_zip_key(&page.id, &mut used_page_keys);
        let mut used_keys = HashSet::new();
        let mut layer_tile_keys = HashMap::new();
        let mut layer_formats = HashMap::new();
        let mut masks_meta = HashMap::new();
        let mut manifest_layers: Vec<LayerNodeMeta> = Vec::with_capacity(page.document.layers.len());

        for layer in &page.document.layers {
            let safe_key = to_safe_zip_key(&layer.meta.id, &mut used_keys);
            layer_tile_keys.insert(layer.meta.id.clone(), safe_key.clone());

            // `PdfLinked` (and other metadata-only types) fail `has_tiles()` — zero
            // tile work, zero `SparseLayerGrid` allocation (TASK-214 Rev. 2 §2.1).
            if layer.meta.layer_type.has_tiles() {
                let io_fmt = layer.grid.format.io_storage_format();
                layer_formats.insert(layer.meta.id.clone(), io_fmt);
                let thresh = layer.meta.mono_threshold.unwrap_or(128);
                for (&coord, tile_arc) in &layer.grid.tiles {
                    tile_work.push(TileWorkItem {
                        zip_path: format!(
                            "tiles/{page_seg}/{safe_key}/{}_{}.bin",
                            coord.tx, coord.ty
                        ),
                        storage_format: io_fmt,
                        mono_threshold: thresh,
                        tile: Arc::clone(tile_arc),
                    });
                }
                for (&coord, imp_arc) in &layer.grid.impasto_tiles {
                    tile_work.push(TileWorkItem {
                        zip_path: format!(
                            "impasto/{page_seg}/{safe_key}/{}_{}.bin",
                            coord.tx, coord.ty
                        ),
                        storage_format: TileFormat::Height16Float,
                        mono_threshold: 128,
                        tile: Arc::clone(imp_arc),
                    });
                }
            }

            // Persist layer masks sparsely (`mask_tiles/{pageSeg}/{safeKey}/{tx}_{ty}.bin`).
            if layer.grid.has_mask
                && page.document.dimensions.width > 0
                && page.document.dimensions.height > 0
            {
                mask_count += 1;
                masks_meta.insert(
                    layer.meta.id.clone(),
                    MaskManifestMeta {
                        width: page.document.dimensions.width,
                        height: page.document.dimensions.height,
                        format: "alpha-8bit".to_string(),
                        default_value: layer.grid.mask_default_value,
                        sparse: true,
                    },
                );
                for (&coord, mask_arc) in &layer.grid.mask_tiles {
                    tile_work.push(TileWorkItem {
                        zip_path: format!(
                            "mask_tiles/{page_seg}/{safe_key}/{}_{}.bin",
                            coord.tx, coord.ty
                        ),
                        storage_format: TileFormat::Grayscale8Bit,
                        mono_threshold: 128,
                        tile: Arc::clone(mask_arc),
                    });
                }
            }

            // Strip redundant base64 thumbnails (parsers regenerate 64×64 thumbnails).
            let mut clean_meta = layer.meta.clone();
            clean_meta.thumbnail_url = None;
            clean_meta.mask_thumbnail_url = None;
            manifest_layers.push(clean_meta);
        }

        let ink_path = format!("layers/{page_seg}.json");
        page_manifests.push(NoteinkPageManifest {
            id: page.id.clone(),
            dimensions: page.document.dimensions,
            ink: ink_path.clone(),
            template: page.template.clone(),
        });
        page_ink_files.push((
            ink_path,
            NoteinkPageInkFile {
                color_mode: page.document.color_mode,
                layers: manifest_layers,
                layer_formats,
                layer_tile_keys,
                masks_meta,
            },
        ));
        work_time_total = work_time_total.saturating_add(page.document.work_time_ms);
    }

    // Embed user-imported screentone textures referenced by any page's layers — shared at
    // the archive root (`tone_textures/` is NOT per-page).
    let mut tone_texture_entries: Vec<ToneTextureManifestEntry> = Vec::new();
    let mut tone_texture_blobs: Vec<(String, Arc<crate::compositor::tone_maps::ToneTextureSource>)> =
        Vec::new();
    {
        let mut seen: HashSet<String> = HashSet::new();
        for page in pages {
            for layer in &page.document.layers {
                let Some(id) = layer.meta.tone_texture_id.as_deref() else {
                    continue;
                };
                if !id.starts_with("user:") || !seen.insert(id.to_string()) {
                    continue;
                }
                let Some(src) = crate::compositor::tone_maps::user_tone_texture(id) else {
                    continue;
                };
                let key = to_safe_zip_key(id, &mut used_tone_keys);
                let path = format!("tone_textures/{key}.bin");
                tone_texture_entries.push(ToneTextureManifestEntry {
                    id: id.to_string(),
                    name: src.name.clone(),
                    width: src.width,
                    height: src.height,
                    path: path.clone(),
                });
                tone_texture_blobs.push((path, src));
            }
        }
    }

    // Source manifests + parallel byte slices (paths recorded in the manifest are
    // authoritative for readers).
    let mut source_manifests: Vec<NoteinkSourceManifest> = Vec::with_capacity(sources.len());
    let mut source_bytes: Vec<Option<&[u8]>> = Vec::with_capacity(sources.len());
    for source in sources {
        let key = to_safe_zip_key(&source.id, &mut used_source_keys);
        let path = format!("sources/{}/{}.pdf", source.kind, key);
        source_manifests.push(NoteinkSourceManifest {
            id: source.id.clone(),
            kind: source.kind.to_string(),
            path: path.clone(),
            sha256: source.sha256.clone(),
            page_count: source.page_count,
            title: source.title.clone(),
            embed_mode: source
                .embed_mode
                .clone()
                .unwrap_or_else(default_embed_mode),
        });
        source_bytes.push(source.bytes);
    }

    // Generate preview.png (cover thumbnail) from the first page's live tiles.
    let preview = pages[0]
        .document
        .render_flattened_png(PREVIEW_MAX_DIM, true, scratch)
        .ok();

    let (preview_manifest, preview_png, preview_data_url) = if let Some((pw, ph, png_bytes)) = preview
    {
        let data_url = png_codec::png_bytes_to_data_url(&png_bytes);
        (
            Some(PreviewManifestRef {
                path: "preview.png".to_string(),
                width: pw,
                height: ph,
            }),
            Some(png_bytes),
            Some(data_url),
        )
    } else {
        (None, None, None)
    };

    let mut zip = StreamingZipWriter::new(writer);

    // 1. Stream preview.png (stored without re-deflation)
    if let Some(ref png_bytes) = preview_png {
        zip.write_entry(prepare_zip_entry(
            "preview.png".to_string(),
            png_bytes,
            None,
        )?)?;
    }

    // 2. Compress & stream per-page namespaced raster, impasto, and sparse mask tiles
    //    in bounded Rayon chunks (same 9-byte tile binary codec as `.ink`).
    for chunk in tile_work.chunks(STREAM_CHUNK_TILES) {
        for entry in compress_tile_work_chunk(chunk, level, scratch)? {
            zip.write_entry(entry)?;
        }
    }

    for (path, src) in &tone_texture_blobs {
        zip.write_entry(prepare_zip_entry(path.clone(), &src.gray, Some(level))?)?;
    }

    // 3. Pack source PDFs with STORE (compression_method = 0) so byte-range readers can
    //    stream them directly. Skipped entirely when `include_sources` is false (Slice 2
    //    OPFS recovery checkpoints never re-pack large embedded PDFs).
    let mut source_count = 0usize;
    if include_sources {
        for (manifest, bytes) in source_manifests.iter().zip(source_bytes.iter()) {
            let Some(raw) = bytes else { continue };
            zip.write_entry(prepare_zip_entry(manifest.path.clone(), raw, None)?)?;
            source_count += 1;
        }
    }

    // 4. Stream per-page ink files (`layers/<pageId>.json`) — vector strokes live here,
    //    NOT in the root manifest.
    for (path, ink_file) in &page_ink_files {
        let raw = serde_json::to_vec(ink_file)
            .map_err(|e| format!("Failed to serialize .noteink page ink {path}: {e}"))?;
        zip.write_entry(prepare_zip_entry(path.clone(), &raw, Some(level))?)?;
    }

    // 5. Stream compact root manifest.json
    let manifest = NoteinkManifest {
        format: "noteink-v1".to_string(),
        schema_version: 1,
        app: "InkStudio".to_string(),
        version: "1.0".to_string(),
        name: name.to_string(),
        pages: page_manifests,
        sources: source_manifests,
        last_mode: None,
        tile_size: TILE_SIZE,
        tone_textures: tone_texture_entries,
        work_time_ms: work_time_total,
        preview: preview_manifest,
        saved_at: unix_now_ms(),
    };
    let manifest_bytes = serde_json::to_vec(&manifest)
        .map_err(|e| format!("Failed to serialize .noteink manifest.json: {e}"))?;
    zip.write_entry(prepare_zip_entry(
        "manifest.json".to_string(),
        &manifest_bytes,
        Some(6),
    )?)?;

    let (writer, _bytes_written) = zip.finish()?;
    Ok((
        writer,
        StreamedNoteinkSaveResult {
            preview_png,
            preview_data_url,
            tile_count: tile_work.len(),
            mask_count,
            source_count,
        },
    ))
}

/// Serializes a multi-page `.noteink` notebook (TASK-214 Rev. 2) into a flat single-level
/// ZIP archive reusing the `.ink` lower-level codecs (ZIP64 auto-upgrade, STORE for source
/// PDFs, 9-byte tile / 8-byte mask binary headers).
///
/// `include_sources = true` packs `sources/` PDF binaries with STORE (save/export path);
/// `false` keeps their manifest metadata but skips the heavy binaries (Slice 2 OPFS
/// recovery checkpoints).
pub fn serialize_noteink_document(
    pages: &[NoteinkPage<'_>],
    sources: &[NoteinkSource<'_>],
    name: &str,
    include_sources: bool,
    compression_level: u32,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<SerializedNoteinkResult, String> {
    let (bytes, res) = write_noteink_to_writer(
        pages,
        sources,
        name,
        include_sources,
        Vec::new(),
        compression_level,
        scratch,
    )?;
    Ok(SerializedNoteinkResult {
        bytes,
        preview_png: res.preview_png,
        preview_data_url: res.preview_data_url,
        tile_count: res.tile_count,
        mask_count: res.mask_count,
        source_count: res.source_count,
    })
}

/// Parses a page-namespaced binary entry path
/// (`<prefix>/<pageSeg>/<layerKey>/<tx>_<ty>.bin`) into (page index, layer id, tile
/// coords). Returns `None` for non-matching or unknown paths.
fn parse_namespaced_tile_path(
    name: &str,
    prefix: &str,
    page_seg_to_index: &HashMap<String, usize>,
    key_maps: &[HashMap<String, String>],
) -> Option<(usize, String, i32, i32)> {
    let rest = name.strip_prefix(prefix)?;
    let (seg, remainder) = rest.split_once('/')?;
    let (layer_key, file_part) = remainder.split_once('/')?;
    let &page_idx = page_seg_to_index.get(seg)?;
    let stem = file_part.strip_suffix(".bin")?;
    let (tx_s, ty_s) = stem.split_once('_')?;
    let tx = tx_s.parse::<i32>().ok()?;
    let ty = ty_s.parse::<i32>().ok()?;
    let layer_id = key_maps.get(page_idx)?.get(layer_key)?.clone();
    Some((page_idx, layer_id, tx, ty))
}

/// Parses a `.noteink` (`noteink-v1`) notebook archive into per-page engine [`Document`]s
/// with parallel Rayon tile decompression and regenerated 64×64 thumbnails.
///
/// Legacy dense `masks/<layerKey>.bin` entries are tolerated read-only (routed to the
/// first page); `.noteink` serialization never writes them. Source PDF bytes are never
/// hydrated — only their manifest metadata is returned.
pub fn parse_noteink_document(
    zip_bytes: &[u8],
    fallback_name: &str,
    max_history_steps: usize,
) -> Result<NoteinkDocument, String> {
    let entries = parse_zip_directory(zip_bytes)?;
    let manifest_entry = entries
        .iter()
        .find(|e| e.name == "manifest.json")
        .ok_or_else(|| "Invalid .noteink project: missing manifest.json".to_string())?;
    let manifest_raw = inflate_zip_entry(manifest_entry, MAX_MANIFEST_BYTES)?;
    let manifest: NoteinkManifest = serde_json::from_slice(&manifest_raw)
        .map_err(|e| format!("Invalid .noteink manifest.json: {e}"))?;
    if manifest.format != "noteink-v1" {
        return Err(format!(
            "Invalid .noteink: unsupported format \"{}\" (use parse_ink_document for .ink ink-v2 files)",
            manifest.format
        ));
    }
    if manifest.schema_version != 1 {
        return Err(format!(
            "Invalid .noteink: unsupported schema_version {}",
            manifest.schema_version
        ));
    }
    if manifest.pages.is_empty() {
        return Err("Invalid .noteink: manifest pages[] is empty".to_string());
    }
    for page in &manifest.pages {
        let (w, h) = (page.dimensions.width, page.dimensions.height);
        if w == 0 || h == 0 || w > MAX_DOCUMENT_DIM || h > MAX_DOCUMENT_DIM {
            return Err(format!(
                "Invalid .noteink dimensions for page \"{}\": {w}x{h}",
                page.id
            ));
        }
    }

    // Mirror the serializer's deterministic page-segment sanitization so namespaced
    // `tiles/<pageSeg>/...` entries route back to the right page.
    let mut used_page_keys = HashSet::new();
    let mut page_seg_to_index: HashMap<String, usize> = HashMap::new();
    for (idx, page) in manifest.pages.iter().enumerate() {
        let seg = to_safe_zip_key(&page.id, &mut used_page_keys);
        page_seg_to_index.insert(seg, idx);
    }

    // Restore embedded user screentone textures (shared at the archive root) before any
    // layer renders.
    for tex in &manifest.tone_textures {
        let expected = tex.width as usize * tex.height as usize;
        if !tex.id.starts_with("user:") || expected == 0 || expected > MAX_TONE_TEXTURE_BYTES {
            continue;
        }
        let Some(entry) = entries.iter().find(|e| e.name == tex.path) else {
            continue;
        };
        if let Ok(gray) = inflate_zip_entry(entry, MAX_TONE_TEXTURE_BYTES) {
            if gray.len() == expected {
                crate::compositor::tone_maps::insert_user_tone_texture(
                    &tex.id,
                    crate::compositor::tone_maps::ToneTextureSource {
                        name: tex.name.clone(),
                        width: tex.width,
                        height: tex.height,
                        gray,
                    },
                );
            }
        }
    }

    // Hydrate per-page ink files (`layers/<pageId>.json`).
    let mut ink_files: Vec<NoteinkPageInkFile> = Vec::with_capacity(manifest.pages.len());
    for page in &manifest.pages {
        let entry = entries
            .iter()
            .find(|e| e.name == page.ink)
            .ok_or_else(|| {
                format!(
                    "Invalid .noteink: page \"{}\" is missing its ink file \"{}\"",
                    page.id, page.ink
                )
            })?;
        let raw = inflate_zip_entry(entry, MAX_MANIFEST_BYTES)?;
        let ink_file: NoteinkPageInkFile = serde_json::from_slice(&raw)
            .map_err(|e| format!("Invalid .noteink page ink \"{}\": {e}", page.ink))?;
        ink_files.push(ink_file);
    }
    let page_color_modes: Vec<CanvasColorMode> =
        ink_files.iter().map(|f| f.color_mode).collect();

    // Per-page reverse safeKey -> layerId mappings.
    let mut key_maps: Vec<HashMap<String, String>> = Vec::with_capacity(ink_files.len());
    for ink_file in &ink_files {
        let mut map: HashMap<String, String> = HashMap::new();
        for (lid, safe_key) in &ink_file.layer_tile_keys {
            if !safe_key.is_empty() {
                map.insert(safe_key.clone(), lid.clone());
            }
        }
        for layer in &ink_file.layers {
            map.entry(layer.id.clone())
                .or_insert_with(|| layer.id.clone());
        }
        key_maps.push(map);
    }

    // Classify page-namespaced tile / impasto / mask entries.
    let mut tile_refs: Vec<(&ParsedZipEntryRef<'_>, usize, String, i32, i32, TileKind)> =
        Vec::new();
    let mut legacy_mask_refs: Vec<(&ParsedZipEntryRef<'_>, String)> = Vec::new();
    for entry in &entries {
        if let Some((page_idx, layer_id, tx, ty)) =
            parse_namespaced_tile_path(&entry.name, "tiles/", &page_seg_to_index, &key_maps)
        {
            tile_refs.push((entry, page_idx, layer_id, tx, ty, TileKind::Raster));
        } else if let Some((page_idx, layer_id, tx, ty)) =
            parse_namespaced_tile_path(&entry.name, "impasto/", &page_seg_to_index, &key_maps)
        {
            tile_refs.push((entry, page_idx, layer_id, tx, ty, TileKind::ImpastoHeight));
        } else if let Some((page_idx, layer_id, tx, ty)) =
            parse_namespaced_tile_path(&entry.name, "mask_tiles/", &page_seg_to_index, &key_maps)
        {
            tile_refs.push((entry, page_idx, layer_id, tx, ty, TileKind::Mask));
        } else if let Some(rest) = entry.name.strip_prefix("masks/") {
            // Legacy dense `masks/<layerKey>.bin`: read-only fallback for `.ink` imports.
            // No page namespace exists, so route to the first page.
            if let Some(safe_key) = rest.strip_suffix(".bin") {
                if let Some(lid) = key_maps.first().and_then(|m| m.get(safe_key)) {
                    legacy_mask_refs.push((entry, lid.clone()));
                }
            }
        }
    }

    if tile_refs.len() > MAX_TILE_ENTRIES {
        return Err(format!(
            "Invalid .noteink project: tile count {} exceeds limit",
            tile_refs.len()
        ));
    }

    // Parallel-inflate and decode all tiles via Rayon (shared 9-byte tile binary codec).
    let decoded_tiles: Result<Vec<(usize, String, TileKind, TileCoord, TileData)>, String> =
        tile_refs
            .into_par_iter()
            .map(|(entry, page_idx, layer_id, tx, ty, kind)| {
                let payload = inflate_zip_entry(entry, 4 * 1024 * 1024)?;
                let td = decode_tile_binary(
                    &payload,
                    ".noteink",
                    &format!("{page_idx}/{layer_id} {tx}_{ty}"),
                    kind,
                )?;
                Ok((page_idx, layer_id, kind, TileCoord::new(tx, ty), td))
            })
            .collect();
    let decoded_tiles = decoded_tiles?;

    // Parallel-inflate and decode legacy dense masks via Rayon (shared 8-byte mask codec).
    let decoded_legacy_masks: Result<Vec<(String, u32, u32, Vec<u8>)>, String> = legacy_mask_refs
        .into_par_iter()
        .map(|(entry, layer_id)| {
            let payload = inflate_zip_entry(entry, 128 * 1024 * 1024)?;
            let (mw, mh, data) = decode_mask_binary(&payload, ".noteink", &layer_id)?;
            Ok((layer_id, mw, mh, data))
        })
        .collect();
    let decoded_legacy_masks = decoded_legacy_masks?;

    // Group decoded tiles by (page index, layer id).
    let mut tiles_by_page_layer: HashMap<(usize, String), Vec<(TileCoord, TileData)>> =
        HashMap::new();
    let mut impasto_by_page_layer: HashMap<(usize, String), Vec<(TileCoord, TileData)>> =
        HashMap::new();
    let mut mask_tiles_by_page_layer: HashMap<(usize, String), Vec<(TileCoord, TileData)>> =
        HashMap::new();
    for (page_idx, lid, kind, coord, td) in decoded_tiles {
        match kind {
            TileKind::ImpastoHeight => {
                impasto_by_page_layer
                    .entry((page_idx, lid))
                    .or_default()
                    .push((coord, td));
            }
            TileKind::Mask => {
                mask_tiles_by_page_layer
                    .entry((page_idx, lid))
                    .or_default()
                    .push((coord, td));
            }
            TileKind::Raster => {
                tiles_by_page_layer
                    .entry((page_idx, lid))
                    .or_default()
                    .push((coord, td));
            }
        }
    }
    let mut legacy_masks_by_layer: HashMap<String, (u32, u32, Vec<u8>)> = HashMap::new();
    for (lid, mw, mh, data) in decoded_legacy_masks {
        legacy_masks_by_layer.insert(lid, (mw, mh, data));
    }

    // Build per-page assembly inputs, moving decoded tiles out of the maps BEFORE parallel
    // assembly so every `TileData` moves zero-copy into `Arc::new(td)`.
    let page_metas: Vec<NoteinkPageManifest> = manifest.pages.iter().cloned().collect();
    let mut assembly_inputs: Vec<(usize, LayerAssemblyInput)> = Vec::new();
    for (page_idx, ink_file) in ink_files.into_iter().enumerate() {
        let (width, height) = (
            page_metas[page_idx].dimensions.width,
            page_metas[page_idx].dimensions.height,
        );
        for meta in ink_file.layers {
            let fmt = ink_file
                .layer_formats
                .get(&meta.id)
                .copied()
                .unwrap_or(TileFormat::Color32Bit);
            let sparse_meta = ink_file
                .masks_meta
                .get(&meta.id)
                .filter(|m| m.sparse)
                .cloned();
            let key = (page_idx, meta.id.clone());
            let legacy_mask = legacy_masks_by_layer.remove(&meta.id);
            assembly_inputs.push((
                page_idx,
                LayerAssemblyInput {
                    meta,
                    format: fmt,
                    sparse_meta,
                    layer_tiles: tiles_by_page_layer.remove(&key),
                    impasto_tiles: impasto_by_page_layer.remove(&key),
                    sparse_mask_tiles: mask_tiles_by_page_layer.remove(&key),
                    legacy_mask,
                    width,
                    height,
                },
            ));
        }
    }

    // Assemble LayerNodes and generate 64×64 thumbnails in parallel.
    let assembled: Vec<(usize, LayerNode)> = assembly_inputs
        .into_par_iter()
        .map(|(page_idx, input)| (page_idx, assemble_layer_node(input)))
        .collect();
    let mut nodes_by_page: HashMap<usize, Vec<LayerNode>> = HashMap::new();
    for (page_idx, node) in assembled {
        nodes_by_page.entry(page_idx).or_default().push(node);
    }

    // Hydrate one single-page engine Document per notebook page.
    let doc_name = if manifest.name.trim().is_empty() {
        fallback_name.to_string()
    } else {
        manifest.name.clone()
    };
    let notebook_work_time_ms = manifest.work_time_ms;
    let notebook_sources = manifest.sources.clone();

    let mut pages_out: Vec<NoteinkPageDocument> = Vec::with_capacity(page_metas.len());
    for (page_idx, page_meta) in page_metas.into_iter().enumerate() {
        let document = Document::from_layers(
            page_meta.id.clone(),
            doc_name.clone(),
            page_meta.dimensions,
            page_color_modes[page_idx],
            nodes_by_page.remove(&page_idx).unwrap_or_default(),
            None,
            max_history_steps,
        );
        pages_out.push(NoteinkPageDocument {
            id: page_meta.id,
            template: page_meta.template,
            document,
        });
    }

    let preview_data_url = entries
        .iter()
        .find(|e| e.name == "preview.png")
        .and_then(|e| inflate_zip_entry(e, 16 * 1024 * 1024).ok())
        .map(|png| png_codec::png_bytes_to_data_url(&png));

    Ok(NoteinkDocument {
        name: doc_name,
        pages: pages_out,
        sources: notebook_sources,
        preview_data_url,
        work_time_ms: notebook_work_time_ms,
    })
}

#[cfg(test)]
mod zip64_tests {
    use super::*;

    #[test]
    fn streaming_zip64_roundtrip_over_65535_entries() {
        let count = 66_000usize;
        let mut writer = StreamingZipWriter::new(Vec::<u8>::with_capacity(count * 96));
        for i in 0..count {
            let payload = (i as u32).to_le_bytes();
            let entry = prepare_zip_entry(format!("t/{i}.bin"), &payload, None).unwrap();
            writer.write_entry(entry).unwrap();
        }
        let (archive, written) = writer.finish().unwrap();
        assert_eq!(archive.len() as u64, written);

        let parsed = parse_zip_directory(&archive).unwrap();
        assert_eq!(parsed.len(), count);
        assert_eq!(parsed[0].name, "t/0.bin");
        assert_eq!(parsed[65_999].name, "t/65999.bin");
        let last_bytes = inflate_zip_entry(&parsed[65_999], 64).unwrap();
        assert_eq!(last_bytes, (65_999u32).to_le_bytes());
    }
}

#[cfg(test)]
mod noteink_tests {
    use super::*;
    use crate::document::{BlendMode, CanvasColorMode, LayerType, PdfLinkedMeta};
    use crate::tiles::RectI32;

    fn test_doc(id: &str, name: &str, w: u32, h: u32) -> Document {
        Document::new_blank(
            id,
            name,
            CanvasDimensions {
                width: w,
                height: h,
                dpi: 200,
            },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
            50,
        )
    }

    fn paint(doc: &mut Document, layer_id: &str, rgba: [u8; 4]) {
        let mut box_bytes = vec![0u8; 32 * 32 * 4];
        for px in box_bytes.chunks_exact_mut(4) {
            px.copy_from_slice(&rgba);
        }
        doc.ingest_dirty_rect(
            layer_id,
            RectI32::new(16, 16, 32, 32),
            &box_bytes,
            false,
            true,
            "brush",
            "Test Ink",
            None,
            None,
            None,
        )
        .expect("ingest_dirty_rect failed");
    }

    /// TASK-214 Rev. 2 Slice 1: multi-page `.noteink` round-trip with a metadata-only
    /// `PdfLinked` layer, STORE-packed PDF source, per-page namespaced tiles, and
    /// vector strokes living in `layers/<pageId>.json` (not the root manifest).
    #[test]
    fn noteink_multipage_roundtrip_with_pdf_linked_layer() {
        let mut doc1 = test_doc("doc-p1", "Page One", 128, 128);
        let top1 = "layer-1-doc-p1";
        paint(&mut doc1, top1, [255, 0, 0, 255]);
        let mut vstate = crate::vector::VectorLayerState::new();
        vstate.insert_stroke(crate::vector::VectorStroke {
            vec_num: 0,
            layer_id: top1.to_string(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: crate::vector::VectorTool::Brush,
            curve_type: crate::vector::VectorCurveType::CatmullRom,
            closed: false,
            color: "#000000".to_string(),
            fill_color: None,
            base_width: 2.0,
            opacity: 1.0,
            cap_style: crate::vector::VectorCapStyle::Round,
            join_style: crate::vector::VectorJoinStyle::Round,
            miter_limit: None,
            brush_id: None,
            brush_overrides: None,
            seed: None,
            knots: vec![
                crate::vector::VectorKnot {
                    x: 1.0,
                    y: 2.0,
                    pressure: 1.0,
                    width: 2.0,
                    timestamp: 0.0,
                    angle: None,
                    handle_in: None,
                    handle_out: None,
                    handle_type: None,
                    tilt_x: None,
                    tilt_y: None,
                    twist: None,
                },
                crate::vector::VectorKnot {
                    x: 3.0,
                    y: 4.0,
                    pressure: 1.0,
                    width: 2.0,
                    timestamp: 1.0,
                    angle: None,
                    handle_in: None,
                    handle_out: None,
                    handle_type: None,
                    tilt_x: None,
                    tilt_y: None,
                    twist: None,
                },
            ],
            transform: crate::vector::identity_transform(),
            bounds: crate::vector::Bounds {
                min_x: 1.0,
                min_y: 2.0,
                max_x: 3.0,
                max_y: 4.0,
            },
            rev: 0,
        });
        doc1.layer_mut(top1).unwrap().meta.vector_strokes = Some(vstate);
        // PdfLinked layer: metadata-only, zero tile allocation.
        let mut pdf_meta = LayerNodeMeta::new_raster("pdf-layer-1", "Lecture PDF");
        pdf_meta.layer_type = LayerType::PdfLinked;
        pdf_meta.pdf_linked = Some(PdfLinkedMeta {
            source_id: "src-abc".to_string(),
            page_index: 2,
            crop_rect: Some([10.0, 20.0, 300.0, 400.0]),
            transform: None,
            opacity: 0.9,
            blend_mode: BlendMode::Normal,
            render_bg: Some("opaque".to_string()),
        });
        doc1.add_layer(pdf_meta, Some(0), false, true);

        let mut doc2 = test_doc("doc-p2", "Page Two", 64, 64);
        paint(&mut doc2, "layer-1-doc-p2", [0, 0, 255, 255]);

        let pages = [
            NoteinkPage {
                id: "p1".to_string(),
                template: Some("blank".to_string()),
                document: &doc1,
            },
            NoteinkPage {
                id: "p2".to_string(),
                template: None,
                document: &doc2,
            },
        ];
        let pdf_bytes = b"%PDF-1.4 test payload\n%%EOF".to_vec();
        let sources = [NoteinkSource {
            id: "src-abc".to_string(),
            kind: "pdf",
            sha256: Some("deadbeef".to_string()),
            page_count: Some(12),
            title: Some("Lecture 3".to_string()),
            embed_mode: None,
            bytes: Some(pdf_bytes.as_slice()),
        }];

        let saved = serialize_noteink_document(&pages, &sources, "My Notebook", true, 1, None)
            .expect("serialize_noteink_document failed");
        assert!(saved.bytes.starts_with(b"PK\x03\x04"));
        assert_eq!(saved.source_count, 1);

        // --- archive layout ---
        let entries = parse_zip_directory(&saved.bytes).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"manifest.json"));
        assert!(names.contains(&"preview.png"));
        assert!(names.contains(&"layers/p1.json"));
        assert!(names.contains(&"layers/p2.json"));
        assert!(names.contains(&"sources/pdf/src-abc.pdf"));
        // Per-page namespaced tile directories.
        assert!(names.iter().any(|n| n.starts_with("tiles/p1/")));
        assert!(names.iter().any(|n| n.starts_with("tiles/p2/")));
        // The PdfLinked layer owns no tile / impasto / mask entries anywhere.
        assert!(!names.iter().any(|n| n.contains("pdf-layer-1")));

        // PDF stored with STORE (compression_method = 0), bytes verbatim.
        let pdf_entry = entries
            .iter()
            .find(|e| e.name == "sources/pdf/src-abc.pdf")
            .unwrap();
        assert_eq!(pdf_entry.compression_method, 0);
        assert_eq!(inflate_zip_entry(pdf_entry, 1024).unwrap(), pdf_bytes);

        // Tile binaries keep the shared 9-byte header codec.
        let tile_entry = entries
            .iter()
            .find(|e| e.name.starts_with("tiles/p1/") && e.name.ends_with(".bin"))
            .unwrap();
        let tile_payload = inflate_zip_entry(tile_entry, 4 * 1024 * 1024).unwrap();
        assert!(tile_payload.len() > TILE_BINARY_HEADER_BYTES);
        assert!(TileFormat::from_ink_byte(tile_payload[0]).is_some());
        let data_len =
            u32::from_le_bytes(tile_payload[5..9].try_into().unwrap()) as usize;
        assert_eq!(
            tile_payload.len(),
            TILE_BINARY_HEADER_BYTES + data_len,
            "9-byte tile binary header must frame the raw tile bytes"
        );

        // --- root manifest schema (noteink-v1) ---
        let manifest_entry = entries.iter().find(|e| e.name == "manifest.json").unwrap();
        let manifest_raw = inflate_zip_entry(manifest_entry, MAX_MANIFEST_BYTES).unwrap();
        let manifest: serde_json::Value = serde_json::from_slice(&manifest_raw).unwrap();
        assert_eq!(manifest["format"], "noteink-v1");
        assert_eq!(manifest["schema_version"], 1);
        assert_eq!(manifest["name"], "My Notebook");
        assert!(manifest["last_mode"].is_null());
        assert_eq!(manifest["pages"].as_array().unwrap().len(), 2);
        assert_eq!(manifest["pages"][0]["id"], "p1");
        assert_eq!(manifest["pages"][0]["template"], "blank");
        assert_eq!(manifest["pages"][0]["ink"], "layers/p1.json");
        assert_eq!(manifest["pages"][0]["dimensions"]["width"], 128);
        assert!(manifest["pages"][1].get("template").is_none());
        assert_eq!(manifest["sources"][0]["id"], "src-abc");
        assert_eq!(manifest["sources"][0]["embed_mode"], "full");
        assert_eq!(manifest["sources"][0]["pageCount"], 12);
        // vector_strokes must NOT leak into the root manifest.
        assert!(!String::from_utf8_lossy(&manifest_raw).contains("vectorStrokes"));

        // --- per-page ink file carries vector strokes + PdfLinked metadata ---
        let p1_entry = entries.iter().find(|e| e.name == "layers/p1.json").unwrap();
        let p1_raw = inflate_zip_entry(p1_entry, MAX_MANIFEST_BYTES).unwrap();
        let p1_json: serde_json::Value = serde_json::from_slice(&p1_raw).unwrap();
        let p1_layers = p1_json["layers"].as_array().unwrap();
        let stroke_layer = p1_layers.iter().find(|l| l["id"] == top1).unwrap();
        assert!(stroke_layer["vectorStrokes"].is_object());
        let pdf_layer_json = p1_layers
            .iter()
            .find(|l| l["id"] == "pdf-layer-1")
            .unwrap();
        assert_eq!(pdf_layer_json["type"], "pdf-linked");
        assert_eq!(pdf_layer_json["pdfLinked"]["sourceId"], "src-abc");
        assert_eq!(pdf_layer_json["pdfLinked"]["pageIndex"], 2);
        assert_eq!(pdf_layer_json["pdfLinked"]["renderBg"], "opaque");

        // --- parse back ---
        let parsed = parse_noteink_document(&saved.bytes, "Fallback", 50)
            .expect("parse_noteink_document failed");
        assert_eq!(parsed.name, "My Notebook");
        assert_eq!(parsed.pages.len(), 2);
        assert_eq!(parsed.pages[0].id, "p1");
        assert_eq!(parsed.pages[0].template.as_deref(), Some("blank"));
        assert_eq!(parsed.pages[1].template, None);
        assert_eq!(parsed.pages[0].document.dimensions.width, 128);
        assert_eq!(parsed.pages[1].document.dimensions.height, 64);

        // PdfLinked round-trips metadata-only with zero tile allocation.
        let pdf_node = parsed.pages[0]
            .document
            .layer("pdf-layer-1")
            .expect("pdf-linked layer missing");
        assert_eq!(pdf_node.meta.layer_type, LayerType::PdfLinked);
        assert!(!pdf_node.meta.layer_type.has_tiles());
        assert!(pdf_node.grid.tiles.is_empty());
        let pl = pdf_node.meta.pdf_linked.as_ref().expect("pdfLinked meta missing");
        assert_eq!(pl.source_id, "src-abc");
        assert_eq!(pl.page_index, 2);
        assert_eq!(pl.crop_rect, Some([10.0, 20.0, 300.0, 400.0]));
        assert_eq!(pl.transform, None);
        assert_eq!(pl.opacity, 0.9);
        assert_eq!(pl.render_bg.as_deref(), Some("opaque"));

        // Raster tiles round-trip on both pages.
        let px = parsed.pages[0]
            .document
            .layer(top1)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(20, 20, 1, 1), false, None)
            .unwrap();
        assert_eq!(px, [255, 0, 0, 255]);
        let px2 = parsed.pages[1]
            .document
            .layer("layer-1-doc-p2")
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(20, 20, 1, 1), false, None)
            .unwrap();
        assert_eq!(px2, [0, 0, 255, 255]);

        // Vector strokes round-trip through layers/<pageId>.json as schema v2 object.
        let strokes = parsed.pages[0]
            .document
            .layer(top1)
            .unwrap()
            .meta
            .vector_strokes
            .as_ref()
            .expect("vector strokes missing");
        assert_eq!(strokes.next_vec_num, 2);
        assert_eq!(strokes.order, vec![1]);
        assert_eq!(strokes.strokes.get(&1).unwrap().knots.len(), 2);

        // Sources metadata round-trips (embed_mode defaulted to "full").
        assert_eq!(parsed.sources.len(), 1);
        assert_eq!(parsed.sources[0].id, "src-abc");
        assert_eq!(parsed.sources[0].kind, "pdf");
        assert_eq!(parsed.sources[0].embed_mode, "full");
        assert_eq!(parsed.sources[0].page_count, Some(12));
        assert_eq!(parsed.sources[0].title.as_deref(), Some("Lecture 3"));
        assert_eq!(parsed.sources[0].sha256.as_deref(), Some("deadbeef"));
    }

    /// `include_sources: false` (Slice 2 recovery checkpoints) skips the heavy PDF
    /// binaries but keeps their manifest metadata.
    #[test]
    fn noteink_include_sources_false_skips_pdf_binaries() {
        let mut doc = test_doc("doc-src", "Src Test", 64, 64);
        paint(&mut doc, "layer-1-doc-src", [10, 20, 30, 255]);
        let pages = [NoteinkPage {
            id: "p1".to_string(),
            template: None,
            document: &doc,
        }];
        let sources = [NoteinkSource {
            id: "src-x".to_string(),
            kind: "pdf",
            sha256: None,
            page_count: None,
            title: None,
            embed_mode: Some("external".to_string()),
            bytes: Some(b"%PDF-1.4 big payload".as_slice()),
        }];

        let saved = serialize_noteink_document(&pages, &sources, "NB", false, 1, None)
            .expect("serialize_noteink_document failed");
        assert_eq!(saved.source_count, 0);
        let entries = parse_zip_directory(&saved.bytes).unwrap();
        assert!(!entries.iter().any(|e| e.name.starts_with("sources/")));

        // Metadata is still recorded in the manifest and round-trips.
        let parsed = parse_noteink_document(&saved.bytes, "F", 50).unwrap();
        assert_eq!(parsed.sources.len(), 1);
        assert_eq!(parsed.sources[0].id, "src-x");
        assert_eq!(parsed.sources[0].embed_mode, "external");
        assert_eq!(parsed.pages.len(), 1);
    }

    /// Empty page lists and duplicate source ids are rejected.
    #[test]
    fn noteink_rejects_invalid_inputs() {
        let doc = test_doc("doc-val", "Val", 64, 64);
        let pages = [NoteinkPage {
            id: "p1".to_string(),
            template: None,
            document: &doc,
        }];
        assert!(serialize_noteink_document(&[], &[], "NB", true, 1, None).is_err());

        let dup_sources = [
            NoteinkSource {
                id: "dup".to_string(),
                kind: "pdf",
                sha256: None,
                page_count: None,
                title: None,
                embed_mode: None,
                bytes: None,
            },
            NoteinkSource {
                id: "dup".to_string(),
                kind: "pdf",
                sha256: None,
                page_count: None,
                title: None,
                embed_mode: None,
                bytes: None,
            },
        ];
        assert!(serialize_noteink_document(&pages, &dup_sources, "NB", true, 1, None).is_err());

        // A source without bytes records metadata only (no ZIP entry, no error).
        let meta_only = [NoteinkSource {
            id: "src-meta".to_string(),
            kind: "pdf",
            sha256: Some("abc".to_string()),
            page_count: None,
            title: None,
            embed_mode: None,
            bytes: None,
        }];
        let saved = serialize_noteink_document(&pages, &meta_only, "NB", true, 1, None).unwrap();
        assert_eq!(saved.source_count, 0);
        let parsed = parse_noteink_document(&saved.bytes, "F", 50).unwrap();
        assert_eq!(parsed.sources[0].sha256.as_deref(), Some("abc"));
    }

    /// `.ink` (`ink-v2`) behavior is untouched: root-level tile paths, vector strokes in
    /// the root manifest, and unchanged load semantics.
    #[test]
    fn ink_v2_backward_compat_unchanged() {
        let mut doc = test_doc("doc-ink", "Legacy", 128, 96);
        let top = "layer-1-doc-ink";
        paint(&mut doc, top, [0, 128, 0, 255]);
        let mut vstate = crate::vector::VectorLayerState::new();
        vstate.insert_stroke(crate::vector::VectorStroke {
            vec_num: 0,
            layer_id: top.to_string(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: crate::vector::VectorTool::Brush,
            curve_type: crate::vector::VectorCurveType::CatmullRom,
            closed: false,
            color: "#000000".to_string(),
            fill_color: None,
            base_width: 2.0,
            opacity: 1.0,
            cap_style: crate::vector::VectorCapStyle::Round,
            join_style: crate::vector::VectorJoinStyle::Round,
            miter_limit: None,
            brush_id: None,
            brush_overrides: None,
            seed: None,
            knots: vec![],
            transform: crate::vector::identity_transform(),
            bounds: crate::vector::Bounds::default(),
            rev: 0,
        });
        doc.layer_mut(top).unwrap().meta.vector_strokes = Some(vstate);

        let saved = serialize_ink_document(&doc, 1, None).unwrap();
        assert!(saved.bytes.starts_with(b"PK\x03\x04"));

        let entries = parse_zip_directory(&saved.bytes).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        // Root-level (non-namespaced) tile paths, no layers/ directory.
        assert!(names.iter().any(|n| n.starts_with("tiles/layer-1-doc-ink/")));
        assert!(!names.iter().any(|n| n.starts_with("layers/")));
        assert!(!names.iter().any(|n| n.starts_with("sources/")));

        let manifest_raw = inflate_zip_entry(
            entries.iter().find(|e| e.name == "manifest.json").unwrap(),
            MAX_MANIFEST_BYTES,
        )
        .unwrap();
        let manifest: serde_json::Value = serde_json::from_slice(&manifest_raw).unwrap();
        assert_eq!(manifest["format"], "ink-v2");
        // vectorStrokes still live in the root manifest for .ink (now schema v2 object).
        assert!(manifest["layers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["vectorStrokes"].is_object()));

        let reloaded = parse_ink_document(&saved.bytes, "doc-ink-rt", "Legacy", 50)
            .expect("parse_ink_document failed");
        assert_eq!(reloaded.dimensions, doc.dimensions);
        let px = reloaded
            .layer(top)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(20, 20, 1, 1), false, None)
            .unwrap();
        assert_eq!(px, [0, 128, 0, 255]);
        assert!(reloaded.layer(top).unwrap().meta.vector_strokes.is_some());
        // No pdfLinked payload leaks into legacy documents.
        assert!(reloaded.layer(top).unwrap().meta.pdf_linked.is_none());
    }
}
