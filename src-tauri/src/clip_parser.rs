use crate::doc_wire::{
    blit_offset_tile_into_map, pack_parsed_document, AssembledLayer, LayerTone, RawMask, RawTile,
    BYTES_32BIT, MAX_CANVAS_DIM, TILE_PIXELS, TILE_SIZE,
};
use flate2::read::{DeflateDecoder, ZlibDecoder};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use ink_engine::document::{ComicFrame, LayerColorLabel, Point2D, ToneDotShape};
use rayon::prelude::*;
use rusqlite::{config::DbConfig, types::Value, Connection, DatabaseName};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::io::{Read, Write};

const MAX_BLOCKS_PER_LAYER: usize = 16384; // 128x128 tiles = 32768x32768 px
const MAX_COMPRESSED_TILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_DECOMPRESSED_TILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_FOLDER_DEPTH: usize = 64;
const MAX_LAYERS: usize = 4096;
pub(crate) const MAX_SQLITE_BYTES: usize = 256 * 1024 * 1024;
const MAX_TAR_ENTRIES: usize = 512;
pub(crate) const MAX_TAR_ENTRY_BYTES: usize = 64 * 1024 * 1024;
const MAX_MATERIAL_DIM: u32 = 4096;
const MAX_MATERIAL_RGBA_BYTES: usize = 64 * 1024 * 1024;
const MAX_MATERIAL_XML_BYTES: usize = 2 * 1024 * 1024;
const MAX_SUT_MATERIALS: usize = 256;
/// Tool group packs (`.sutg`) share one material table between all of their brushes.
pub(crate) const MAX_SUTG_MATERIALS: usize = 2048;
pub(crate) const MAX_SUTG_BRUSHES: usize = 512;
const MAX_PNG_BYTES: usize = 32 * 1024 * 1024;

const SQLITE_SIG: &[u8; 16] = b"SQLite format 3\0";

pub(crate) fn encode_utf16be_tagged(ascii: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + ascii.len() * 2);
    out.extend_from_slice(&(ascii.len() as u32).to_be_bytes());
    for &b in ascii.as_bytes() {
        out.push(0);
        out.push(b);
    }
    out
}

fn tag_block_begin() -> &'static [u8] {
    static TAG: std::sync::LazyLock<Vec<u8>> =
        std::sync::LazyLock::new(|| encode_utf16be_tagged("BlockDataBeginChunk"));
    &TAG
}

fn tag_block_end() -> &'static [u8] {
    static TAG: std::sync::LazyLock<Vec<u8>> =
        std::sync::LazyLock::new(|| encode_utf16be_tagged("BlockDataEndChunk"));
    &TAG
}

fn tag_parameter() -> &'static [u8] {
    static TAG: std::sync::LazyLock<Vec<u8>> =
        std::sync::LazyLock::new(|| encode_utf16be_tagged("Parameter"));
    &TAG
}

fn tag_init_color() -> &'static [u8] {
    static TAG: std::sync::LazyLock<Vec<u8>> =
        std::sync::LazyLock::new(|| encode_utf16be_tagged("InitColor"));
    &TAG
}

pub fn map_csp_blend_mode(val: i64) -> &'static str {
    match val {
        0 => "normal",
        1 => "darken",
        2 => "multiply",
        3 => "color-burn",
        4 => "linear-burn",
        5 => "subtract",
        6 => "darker-color",
        7 => "lighten",
        8 => "screen",
        9 => "color-dodge",
        10 => "color-dodge-glow",
        11 | 12 => "add-glow",
        13 => "lighter-color",
        14 => "overlay",
        15 => "soft-light",
        16 => "hard-light",
        17 => "vivid-light",
        18 => "linear-light",
        19 => "pin-light",
        20 => "hard-mix",
        21 => "difference",
        22 => "exclusion",
        23 => "hue",
        24 => "saturation",
        25 => "color",
        26 => "luminosity",
        30 => "pass-through",
        36 => "divide",
        _ => "normal",
    }
}

#[inline]
fn read_u32_be(buf: &[u8], off: usize) -> Option<u32> {
    let slice = buf.get(off..off + 4)?;
    Some(u32::from_be_bytes(slice.try_into().ok()?))
}

#[inline]
fn read_u64_be(buf: &[u8], off: usize) -> Option<u64> {
    let slice = buf.get(off..off + 8)?;
    Some(u64::from_be_bytes(slice.try_into().ok()?))
}

pub(crate) fn find_bytes(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    let nlen = needle.len();
    if nlen == 0 || from + nlen > haystack.len() {
        return None;
    }
    let first = needle[0];
    let mut pos = from;
    let limit = haystack.len() - nlen;
    while pos <= limit {
        let rel = haystack[pos..=limit].iter().position(|&b| b == first)?;
        let idx = pos + rel;
        if &haystack[idx..idx + nlen] == needle {
            return Some(idx);
        }
        pos = idx + 1;
    }
    None
}

#[inline]
fn is_zlib_header(b0: u8, b1: u8) -> bool {
    b0 == 0x78 && matches!(b1, 0x01 | 0x5e | 0x9c | 0xda)
}

/// Bounded zlib decompression immune to zip bombs.
fn safe_unzlib(src: &[u8], max_out: usize) -> Option<Vec<u8>> {
    if src.len() < 6 || src.len() > MAX_COMPRESSED_TILE_BYTES {
        return None;
    }
    let mut decoder = ZlibDecoder::new(src);
    let mut out = Vec::new();
    let mut limited = (&mut decoder).take((max_out as u64) + 1);
    if limited.read_to_end(&mut out).is_ok() && !out.is_empty() && out.len() <= max_out {
        return Some(out);
    }

    // Fallback: raw deflate stream skipping 2-byte zlib header (handles missing/bad adler32)
    if src.len() > 2 && is_zlib_header(src[0], src[1]) {
        let mut raw_dec = DeflateDecoder::new(&src[2..]);
        let mut raw_out = Vec::new();
        let mut limited_raw = (&mut raw_dec).take((max_out as u64) + 1);
        if limited_raw.read_to_end(&mut raw_out).is_ok()
            && !raw_out.is_empty()
            && raw_out.len() <= max_out
        {
            return Some(raw_out);
        }
    }
    None
}

pub struct CspChunk<'a> {
    pub name: [u8; 4],
    pub data: &'a [u8],
}

pub fn parse_csp_chunks(buffer: &[u8]) -> Vec<CspChunk<'_>> {
    let mut chunks = Vec::new();
    if buffer.len() < 24 || &buffer[0..8] != b"CSFCHUNK" {
        return chunks;
    }
    let mut offset = 24usize;
    while offset + 16 <= buffer.len() {
        if &buffer[offset..offset + 4] != b"CHNK" {
            break;
        }
        let name: [u8; 4] = buffer[offset + 4..offset + 8].try_into().unwrap();
        let Some(chunk_size_u64) = read_u64_be(buffer, offset + 8) else {
            break;
        };
        let Ok(chunk_size) = usize::try_from(chunk_size_u64) else {
            break;
        };
        let data_start = offset + 16;
        let Some(data_end) = data_start.checked_add(chunk_size) else {
            break;
        };
        if data_end > buffer.len() {
            break;
        }
        chunks.push(CspChunk {
            name,
            data: &buffer[data_start..data_end],
        });
        offset = data_end;
        if &name == b"Foot" {
            break;
        }
    }
    chunks
}

pub(crate) fn find_sqlite_data<'a>(chunks: &[CspChunk<'a>], raw: &'a [u8]) -> Option<&'a [u8]> {
    if raw.len() >= 16 && &raw[0..16] == SQLITE_SIG {
        return Some(raw);
    }
    if let Some(sqli) = chunks.iter().find(|c| &c.name == b"SQLi") {
        if let Some(idx) = find_bytes(sqli.data, SQLITE_SIG, 0) {
            return Some(&sqli.data[idx..]);
        }
    }
    let idx = find_bytes(raw, SQLITE_SIG, 0)?;
    Some(&raw[idx..])
}

fn extract_exta_chunks<'a>(chunks: &[CspChunk<'a>]) -> HashMap<String, &'a [u8]> {
    let mut map = HashMap::new();
    let tag_begin = tag_block_begin();
    for c in chunks {
        if &c.name != b"Exta" || c.data.len() < 16 {
            continue;
        }
        let Some(id_len_u64) = read_u64_be(c.data, 0) else {
            continue;
        };
        if id_len_u64 == 0 || id_len_u64 > 256 {
            continue;
        }
        let id_len = id_len_u64 as usize;
        let after_id = 8 + id_len;
        if after_id > c.data.len() {
            continue;
        }
        let external_id = String::from_utf8_lossy(&c.data[8..after_id])
            .trim_end_matches('\0')
            .to_string();

        let mut payload_start = after_id;
        if after_id + 8 <= c.data.len() {
            if let Some(maybe_len) = read_u64_be(c.data, after_id) {
                let remaining = (c.data.len() - (after_id + 8)) as u64;
                if maybe_len == remaining {
                    payload_start = after_id + 8;
                } else {
                    let t8 = find_bytes(c.data, tag_begin, after_id + 8);
                    let t0 = find_bytes(c.data, tag_begin, after_id);
                    if t8.is_some() && t0 == t8 {
                        payload_start = after_id + 8;
                    }
                }
            }
        }
        map.insert(external_id, &c.data[payload_start..]);
    }
    map
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedOffscreenAttribute {
    pub(crate) bitmap_width: u32,
    pub(crate) bitmap_height: u32,
    pub(crate) block_grid_width: u32,
    pub(crate) block_grid_height: u32,
    pub(crate) channel_order: u32,
    pub(crate) channel_bytes: u32,
    pub(crate) image_channel_count: u32,
    pub(crate) pixel_bytes: u32,
    pub(crate) default_fill: u32,
    pub(crate) init_do_initialize: bool,
    pub(crate) init_alpha: u8,
    pub(crate) init_color: Option<[u8; 4]>,
}

fn normalize_color_channel_u64(v: u64) -> u8 {
    if v <= 255 {
        v as u8
    } else if v <= 65535 {
        ((v >> 8) & 0xff) as u8
    } else {
        ((v >> 24) & 0xff) as u8
    }
}

/// Converts a CSP canvas dimension (`CanvasWidth` / `CanvasHeight`) from `CanvasUnit` to pixels.
/// CSP CanvasUnit enum: 0 = px, 1 = cm, 2 = mm, 3 = in, 4 = pt (1/72 in), 5 = Q (0.25 mm).
fn convert_csp_canvas_dim_to_px(raw_val: f64, unit: i64, dpi: f64) -> f64 {
    if !raw_val.is_finite() || raw_val <= 0.0 {
        return raw_val;
    }
    let safe_dpi = if dpi.is_finite() && dpi > 0.0 {
        dpi
    } else {
        300.0
    };
    match unit {
        0 => raw_val,
        1 => raw_val * safe_dpi / 2.54,
        2 => raw_val * safe_dpi / 25.4,
        3 => raw_val * safe_dpi,
        4 => raw_val * safe_dpi / 72.0,
        5 => raw_val * 0.25 * safe_dpi / 25.4,
        _ => raw_val,
    }
}

pub(crate) fn parse_offscreen_attribute(
    blob: Option<&[u8]>,
    fallback_w: u32,
    fallback_h: u32,
) -> ParsedOffscreenAttribute {
    let mut def = ParsedOffscreenAttribute {
        bitmap_width: fallback_w,
        bitmap_height: fallback_h,
        block_grid_width: fallback_w.div_ceil(TILE_SIZE as u32).max(1),
        block_grid_height: fallback_h.div_ceil(TILE_SIZE as u32).max(1),
        channel_order: 0,
        channel_bytes: 1,
        image_channel_count: 0,
        pixel_bytes: 0,
        default_fill: 0,
        init_do_initialize: false,
        init_alpha: 0,
        init_color: None,
    };

    let Some(blob) = blob else { return def };
    if blob.len() < 32 {
        return def;
    }

    let t_param = tag_parameter();
    if let Some(param_idx) = find_bytes(blob, t_param, 0) {
        let after = param_idx + t_param.len();
        let mut base = None;
        for shift in [0usize, 4, 8, 12] {
            let p = after + shift;
            if p + 16 > blob.len() {
                break;
            }
            let bw = read_u32_be(blob, p).unwrap_or(0);
            let bh = read_u32_be(blob, p + 4).unwrap_or(0);
            let gw = read_u32_be(blob, p + 8).unwrap_or(0);
            let gh = read_u32_be(blob, p + 12).unwrap_or(0);
            if bw > 0
                && bh > 0
                && bw <= MAX_CANVAS_DIM
                && bh <= MAX_CANVAS_DIM
                && gw == bw.div_ceil(TILE_SIZE as u32)
                && gh == bh.div_ceil(TILE_SIZE as u32)
            {
                base = Some(p);
                break;
            }
        }
        if let Some(p) = base {
            def.bitmap_width = read_u32_be(blob, p).unwrap_or(fallback_w);
            def.bitmap_height = read_u32_be(blob, p + 4).unwrap_or(fallback_h);
            def.block_grid_width = read_u32_be(blob, p + 8).unwrap_or(def.block_grid_width);
            def.block_grid_height = read_u32_be(blob, p + 12).unwrap_or(def.block_grid_height);
            if p + 24 <= blob.len() {
                let v4 = read_u32_be(blob, p + 16).unwrap_or(0);
                let v5 = read_u32_be(blob, p + 20).unwrap_or(0);
                // Real CSP Parameter puts BlockDataChannelOrder at +16 (1, 17, 33, ...) and
                // BlockDataChannelBytes (>= 1) at +20. Only legacy synthetic blobs have v5 == 0
                // with default_fill (0 or 1) at +16.
                if v5 == 0 && v4 <= 1 {
                    def.default_fill = v4;
                } else {
                    def.channel_order = v4;
                    def.channel_bytes = v5;
                    if p + 32 <= blob.len() {
                        def.image_channel_count = read_u32_be(blob, p + 24).unwrap_or(0);
                        def.pixel_bytes = read_u32_be(blob, p + 28).unwrap_or(0);
                    }
                }
            } else if p + 20 <= blob.len() {
                let v4 = read_u32_be(blob, p + 16).unwrap_or(0);
                if v4 <= 1 {
                    def.default_fill = v4;
                } else {
                    def.channel_order = v4;
                }
            }
        }
    }

    let t_init = tag_init_color();
    if let Some(init_idx) = find_bytes(blob, t_init, 0) {
        let p = init_idx + t_init.len();
        if p + 20 <= blob.len() {
            let first = read_u32_be(blob, p).unwrap_or(0);
            if first == 20 {
                // Real CSP InitColor chunk layout:
                // [0]: header_bytes (20)
                // [1]: InitColorDataDoInitialize (0 or 1)
                // [2]: InitColorDataAlphaValue (0..0xFFFFFFFF)
                // [3]: InitColorDataImageValueCount (0..4)
                // [4]: element_bytes (4)
                // [5..]: InitColorDataImageValue00..
                let do_init = read_u32_be(blob, p + 4).unwrap_or(0);
                let alpha_raw = read_u32_be(blob, p + 8).unwrap_or(0) as u64;
                let val_count = read_u32_be(blob, p + 12).unwrap_or(0) as usize;
                let elem_size = read_u32_be(blob, p + 16).unwrap_or(4);
                def.init_do_initialize = do_init != 0;
                def.init_alpha = if do_init != 0 {
                    normalize_color_channel_u64(alpha_raw)
                } else {
                    0
                };
                def.default_fill = if def.init_do_initialize && def.init_alpha > 0 {
                    1
                } else {
                    0
                };
                if def.init_do_initialize
                    && elem_size == 4
                    && val_count > 0
                    && val_count <= 10
                    && p + 20 + val_count * 4 <= blob.len()
                {
                    if val_count >= 3 {
                        let v0 = read_u32_be(blob, p + 20).unwrap_or(0) as u64;
                        let v1 = read_u32_be(blob, p + 24).unwrap_or(0) as u64;
                        let v2 = read_u32_be(blob, p + 28).unwrap_or(0) as u64;
                        let n0 = normalize_color_channel_u64(v0);
                        let n1 = normalize_color_channel_u64(v1);
                        let n2 = normalize_color_channel_u64(v2);
                        // Color BGRX offscreens store B, G, R, X order
                        let (r, g, b) = if def.channel_order == 33 {
                            (n2, n1, n0)
                        } else {
                            (n0, n1, n2)
                        };
                        def.init_color = Some([r, g, b, def.init_alpha]);
                    } else if val_count == 1 {
                        let g = normalize_color_channel_u64(
                            read_u32_be(blob, p + 20).unwrap_or(0) as u64,
                        );
                        def.init_color = Some([g, g, g, def.init_alpha]);
                    }
                }
            } else if first == 1 {
                // Legacy / compact InitColor layout: [enabled=1, c0, c1, c2, c3]
                let c0 = read_u32_be(blob, p + 4).unwrap_or(0) as u64;
                let c1 = read_u32_be(blob, p + 8).unwrap_or(0) as u64;
                let c2 = read_u32_be(blob, p + 12).unwrap_or(0) as u64;
                let c3 = read_u32_be(blob, p + 16).unwrap_or(0) as u64;
                let alpha = if c3 > 0 {
                    normalize_color_channel_u64(c3)
                } else {
                    255
                };
                def.init_do_initialize = true;
                def.init_alpha = alpha;
                def.default_fill = if alpha > 0 { 1 } else { 0 };
                def.init_color = Some([
                    normalize_color_channel_u64(c0),
                    normalize_color_channel_u64(c1),
                    normalize_color_channel_u64(c2),
                    alpha,
                ]);
            }
        }
    }

    def
}

#[inline]
fn is_valid_tile_byte_len(len: usize) -> bool {
    matches!(
        len,
        327680 | 262144 | 131072 | 65536 | 16384 | 8192
    )
}

fn merge_planes(planes: Vec<Vec<u8>>) -> Option<Vec<u8>> {
    if planes.is_empty() {
        return None;
    }
    if planes.len() == 1 {
        return planes.into_iter().next();
    }
    let total: usize = planes.iter().map(|p| p.len()).sum();
    if total > MAX_DECOMPRESSED_TILE_BYTES {
        return None;
    }
    let mut merged = Vec::with_capacity(total);
    for p in planes {
        merged.extend_from_slice(&p);
    }
    Some(merged)
}

pub(crate) fn decompress_block_span(span: &[u8]) -> Option<Vec<u8>> {
    if span.len() < 6 {
        return None;
    }

    // Path 1: Standard CSP framed sub-blocks [u32BE outerLen][u32LE innerLen][zlib...]
    let mut planes = Vec::new();
    let mut pos = 0usize;
    while pos + 8 <= span.len() {
        let outer_len = read_u32_be(span, pos)? as usize;
        if outer_len < 6 || pos + 4 + outer_len > span.len() {
            break;
        }
        let mut z_start = pos + 8;
        let z_end = pos + 4 + outer_len;
        if z_start + 2 <= z_end && is_zlib_header(span[z_start], span[z_start + 1]) {
            // standard framed
        } else if pos + 6 <= z_end && is_zlib_header(span[pos + 4], span[pos + 5]) {
            z_start = pos + 4;
        } else {
            break;
        }
        let decoded = safe_unzlib(&span[z_start..z_end], MAX_DECOMPRESSED_TILE_BYTES)?;
        planes.push(decoded);
        pos = z_end;
    }

    if !planes.is_empty() {
        if let Some(merged) = merge_planes(planes) {
            if pos == span.len() || is_valid_tile_byte_len(merged.len()) {
                return Some(merged);
            }
        }
    }

    // Path 2: Direct zlib stream at +0, +4, +8
    for off in [0usize, 4, 8] {
        if off + 6 <= span.len() && is_zlib_header(span[off], span[off + 1]) {
            if let Some(decoded) = safe_unzlib(&span[off..], MAX_DECOMPRESSED_TILE_BYTES) {
                return Some(decoded);
            }
        }
    }

    None
}

/// Scans BlockData spans sequentially (zero-copy slices), then decompresses all populated blocks in parallel via Rayon.
fn parse_block_data_payload_parallel(
    payload: &[u8],
    expected_blocks: usize,
) -> Vec<(usize, Vec<u8>)> {
    let max_blocks = expected_blocks.clamp(1, MAX_BLOCKS_PER_LAYER);
    let t_begin = tag_block_begin();
    let t_end = tag_block_end();

    let mut raw_entries: Vec<(usize, Option<&[u8]>)> = Vec::new();
    let mut cursor = 0usize;
    let mut seq_idx = 0usize;
    let mut found_tagged = false;

    while cursor < payload.len() && seq_idx < max_blocks * 2 {
        let Some(begin_pos) = find_bytes(payload, t_begin, cursor) else {
            break;
        };
        found_tagged = true;
        let after_begin = begin_pos + t_begin.len();
        let end_pos = find_bytes(payload, t_end, after_begin);
        let next_begin = find_bytes(payload, t_begin, after_begin);

        if let Some(nb) = next_begin {
            if end_pos.map_or(true, |ep| nb < ep) {
                raw_entries.push((seq_idx, None));
                seq_idx += 1;
                cursor = nb;
                continue;
            }
        }
        let Some(ep) = end_pos else { break };
        let inner = &payload[after_begin..ep];
        let raw_index = read_u32_be(inner, 0).map_or(seq_idx, |v| v as usize);
        raw_entries.push((raw_index, Some(inner)));
        seq_idx += 1;
        cursor = ep + t_end.len();
    }

    if found_tagged {
        let mut use_raw_index = raw_entries.len() < expected_blocks && !raw_entries.is_empty();
        if use_raw_index {
            let mut prev: isize = -1;
            for (ri, _) in &raw_entries {
                if (*ri as isize) <= prev || *ri >= max_blocks {
                    use_raw_index = false;
                    break;
                }
                prev = *ri as isize;
            }
        }

        // Parallel zlib decompression across all blocks
        return raw_entries
            .into_par_iter()
            .enumerate()
            .filter_map(|(i, (raw_idx, inner_opt))| {
                let inner = inner_opt?;
                if inner.len() <= 20 {
                    return None;
                }
                let has_data = read_u32_be(inner, 16).unwrap_or(0);
                let mut decompressed = if has_data != 0 {
                    decompress_block_span(&inner[20..])
                } else {
                    None
                };
                if decompressed.is_none() && inner.len() > 28 {
                    for hdr_len in [16usize, 24, 12, 8] {
                        if inner.len() <= hdr_len + 6 {
                            continue;
                        }
                        if let Some(cand) = decompress_block_span(&inner[hdr_len..]) {
                            if is_valid_tile_byte_len(cand.len()) {
                                decompressed = Some(cand);
                                break;
                            }
                        }
                    }
                }
                let data = decompressed?;
                let grid_idx = if use_raw_index { raw_idx } else { i };
                Some((grid_idx, data))
            })
            .collect();
    }

    // Fallback: non-tagged raw zlib streams
    let mut out = Vec::new();
    let mut block_idx = 0usize;
    let mut i = 0usize;
    while i + 8 < payload.len() && block_idx < max_blocks {
        if is_zlib_header(payload[i], payload[i + 1]) {
            if let Some(dec) = safe_unzlib(&payload[i..], MAX_DECOMPRESSED_TILE_BYTES) {
                if is_valid_tile_byte_len(dec.len()) {
                    out.push((block_idx, dec));
                    block_idx += 1;
                    i += 32;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

#[derive(Debug, Clone, Copy)]
struct CspTileDecodeOpts {
    single_plane_ink_white: bool,
    express_black: bool,
    express_white: bool,
    apply_bw_filter: bool,
}

impl Default for CspTileDecodeOpts {
    fn default() -> Self {
        Self {
            single_plane_ink_white: false,
            express_black: true,
            express_white: true,
            apply_bw_filter: false,
        }
    }
}

/// Decodes a decompressed 256x256 CSP tile into RGBA8. Returns None if fully transparent.
fn decode_csp_tile_to_rgba(raw: &[u8], default_fill: u32) -> Option<Vec<u8>> {
    decode_csp_tile_to_rgba_with_opts(
        raw,
        CspTileDecodeOpts {
            single_plane_ink_white: default_fill == 1,
            express_black: true,
            express_white: true,
            apply_bw_filter: false,
        },
    )
}

fn decode_csp_tile_to_rgba_with_opts(raw: &[u8], opts: CspTileDecodeOpts) -> Option<Vec<u8>> {
    let len = raw.len();
    let mut out = vec![0u8; BYTES_32BIT];
    let mut has_pixels = false;

    // 1. Standard 32-bit Color: Alpha(65536) + BGRX(262144) = 327680
    if len >= TILE_PIXELS * 5 {
        let color = &raw[TILE_PIXELS..];
        for p in 0..TILE_PIXELS {
            let a = raw[p];
            if a != 0 {
                let di = p << 2;
                out[di] = color[di + 2];
                out[di + 1] = color[di + 1];
                out[di + 2] = color[di];
                out[di + 3] = a;
                has_pixels = true;
            }
        }
        return if has_pixels { Some(out) } else { None };
    }

    // 2. Single-plane BGRA/BGRX (262144)
    if len >= TILE_PIXELS * 4 {
        let any_alpha = raw.chunks_exact(4).take(TILE_PIXELS).any(|c| c[3] != 0);
        for p in 0..TILE_PIXELS {
            let i = p << 2;
            let b = raw[i];
            let g = raw[i + 1];
            let r = raw[i + 2];
            let a = if any_alpha {
                raw[i + 3]
            } else if (r | g | b) != 0 {
                255
            } else {
                0
            };
            if a != 0 {
                out[i] = r;
                out[i + 1] = g;
                out[i + 2] = b;
                out[i + 3] = a;
                has_pixels = true;
            }
        }
        return if has_pixels { Some(out) } else { None };
    }

    // 3. Grayscale 2-plane: Alpha(65536) + Gray(65536) = 131072
    if len >= TILE_PIXELS * 2 {
        let gray = &raw[TILE_PIXELS..];
        if opts.apply_bw_filter && !opts.express_black && !opts.express_white {
            return None;
        }
        for p in 0..TILE_PIXELS {
            let a = raw[p];
            if a != 0 {
                let g = gray[p];
                let (out_g, out_a) = if opts.apply_bw_filter && opts.express_black && !opts.express_white {
                    let eff_a = (((a as u32) * (255u32 - g as u32) + 127) / 255) as u8;
                    (0u8, eff_a)
                } else if opts.apply_bw_filter && !opts.express_black && opts.express_white {
                    let eff_a = (((a as u32) * (g as u32) + 127) / 255) as u8;
                    (255u8, eff_a)
                } else {
                    (g, a)
                };
                if out_a != 0 {
                    let di = p << 2;
                    out[di] = out_g;
                    out[di + 1] = out_g;
                    out[di + 2] = out_g;
                    out[di + 3] = out_a;
                    has_pixels = true;
                }
            }
        }
        return if has_pixels { Some(out) } else { None };
    }

    // 4. Single-channel 8-bit (65536): Alpha-only ink (black unless white-only expression color)
    if len >= TILE_PIXELS {
        if opts.apply_bw_filter && !opts.express_black && !opts.express_white {
            return None;
        }
        let ink = if opts.single_plane_ink_white { 255u8 } else { 0u8 };
        for p in 0..TILE_PIXELS {
            let a = raw[p];
            if a != 0 {
                let di = p << 2;
                out[di] = ink;
                out[di + 1] = ink;
                out[di + 2] = ink;
                out[di + 3] = a;
                has_pixels = true;
            }
        }
        return if has_pixels { Some(out) } else { None };
    }

    // 5. Monochrome 2-plane 1-bit (16384): Alpha bits (8192) + Color bits (8192, 0=black, 1=white)
    if len >= 16384 {
        if opts.apply_bw_filter && !opts.express_black && !opts.express_white {
            return None;
        }
        for byte_idx in 0..8192 {
            let a_byte = raw[byte_idx];
            if a_byte == 0 {
                continue;
            }
            let c_byte = raw[8192 + byte_idx];
            let base_p = byte_idx << 3;
            for bit in 0..8 {
                let mask = 1u8 << (7 - bit);
                if (a_byte & mask) != 0 {
                    let is_white = (c_byte & mask) != 0;
                    if opts.apply_bw_filter
                        && ((is_white && !opts.express_white) || (!is_white && !opts.express_black))
                    {
                        continue;
                    }
                    let c = if is_white { 255 } else { 0 };
                    let di = (base_p + bit) << 2;
                    out[di] = c;
                    out[di + 1] = c;
                    out[di + 2] = c;
                    out[di + 3] = 255;
                    has_pixels = true;
                }
            }
        }
        return if has_pixels { Some(out) } else { None };
    }

    // 6. Monochrome 1-plane 1-bit (8192): Ink bits (black unless white-only expression color)
    if len >= 8192 {
        if opts.apply_bw_filter && !opts.express_black && !opts.express_white {
            return None;
        }
        let ink = if opts.single_plane_ink_white { 255u8 } else { 0u8 };
        for byte_idx in 0..8192 {
            let a_byte = raw[byte_idx];
            if a_byte == 0 {
                continue;
            }
            let base_p = byte_idx << 3;
            for bit in 0..8 {
                if (a_byte & (1u8 << (7 - bit))) != 0 {
                    let di = (base_p + bit) << 2;
                    out[di] = ink;
                    out[di + 1] = ink;
                    out[di + 2] = ink;
                    out[di + 3] = 255;
                    has_pixels = true;
                }
            }
        }
        return if has_pixels { Some(out) } else { None };
    }

    None
}

/// Value of the mask pixels that no stored block covers.
fn offscreen_mask_default(attr: &ParsedOffscreenAttribute) -> u8 {
    if attr.init_do_initialize {
        attr.init_alpha
    } else if attr.default_fill != 0 {
        255
    } else {
        0
    }
}

/// Whether an offscreen's block data holds pixels. CSP can store blocks that are all empty.
fn block_data_has_pixels(exta_chunks: &HashMap<String, &[u8]>, block_data_id: &str) -> bool {
    exta_chunks
        .get(block_data_id)
        .is_some_and(|p| !parse_block_data_payload_parallel(p, MAX_BLOCKS_PER_LAYER).is_empty())
}

fn decode_csp_tile_to_mask(raw: &[u8]) -> Option<Vec<u8>> {
    if raw.len() >= TILE_PIXELS {
        return Some(raw[..TILE_PIXELS].to_vec());
    }
    if raw.len() >= 8192 {
        let mut out = vec![0u8; TILE_PIXELS];
        for byte_idx in 0..8192 {
            let b = raw[byte_idx];
            let base = byte_idx << 3;
            for bit in 0..8 {
                out[base + bit] = if (b & (1u8 << (7 - bit))) != 0 {
                    255
                } else {
                    0
                };
            }
        }
        return Some(out);
    }
    None
}

pub(crate) type SqlRow = HashMap<String, Value>;

/// Hardens against untrusted SQLite payloads (disable triggers/views/write ops/untrusted schema)
pub(crate) fn harden_sqlite(conn: &Connection) {
    let _ = conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true);
    let _ = conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false);
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
}

pub(crate) fn open_readonly_mem_sqlite(sqlite_bytes: &[u8]) -> Result<Connection, String> {
    if sqlite_bytes.is_empty() || sqlite_bytes.len() > MAX_SQLITE_BYTES {
        return Err("Embedded SQLite database size is invalid or exceeds 256 MB safety ceiling".to_string());
    }
    let mut conn = Connection::open_in_memory()
        .map_err(|e| format!("Failed to initialize SQLite engine: {}", e))?;
    harden_sqlite(&conn);

    let sz = sqlite_bytes.len();
    let raw_ptr = unsafe { rusqlite::ffi::sqlite3_malloc64(sz as u64) } as *mut u8;
    let Some(non_null) = std::ptr::NonNull::new(raw_ptr) else {
        return Err("SQLite memory allocation failed".to_string());
    };
    unsafe {
        std::ptr::copy_nonoverlapping(sqlite_bytes.as_ptr(), non_null.as_ptr(), sz);
    }
    let owned = unsafe { rusqlite::serialize::OwnedData::from_raw_nonnull(non_null, sz) };
    conn.deserialize(DatabaseName::Main, owned, true)
        .map_err(|e| format!("Failed to deserialize embedded SQLite database: {}", e))?;
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
    Ok(conn)
}

pub(crate) fn get_table_names(conn: &Connection) -> HashSet<String> {
    let mut set = HashSet::new();
    let Ok(mut stmt) = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'") else {
        return set;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) else {
        return set;
    };
    for name in rows.flatten() {
        set.insert(name);
    }
    set
}

pub(crate) fn query_table(conn: &Connection, tables: &HashSet<String>, name: &str) -> Vec<SqlRow> {
    if !tables.contains(name) {
        return Vec::new();
    }
    let escaped = name.replace('"', "\"\"");
    let sql = format!("SELECT * FROM \"{}\"", escaped);
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let col_names: Vec<String> = stmt.column_names().into_iter().map(String::from).collect();
    let Ok(rows) = stmt.query_map([], |row| {
        let mut map = HashMap::with_capacity(col_names.len());
        for (idx, cname) in col_names.iter().enumerate() {
            if let Ok(val) = row.get::<_, Value>(idx) {
                map.insert(cname.clone(), val);
            }
        }
        Ok(map)
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

fn get_opt_f64(row: &SqlRow, keys: &[&str]) -> Option<f64> {
    for &k in keys {
        if let Some(v) = row.get(k) {
            match v {
                Value::Integer(i) => return Some(*i as f64),
                Value::Real(f) if f.is_finite() => return Some(*f),
                _ => {}
            }
        }
    }
    None
}

pub(crate) fn get_i64(row: &SqlRow, keys: &[&str], fallback: i64) -> i64 {
    get_opt_f64(row, keys).map_or(fallback, |f| f.round() as i64)
}

fn get_opt_i64(row: &SqlRow, keys: &[&str]) -> Option<i64> {
    get_opt_f64(row, keys).map(|f| f.round() as i64)
}

pub(crate) fn get_f64(row: &SqlRow, keys: &[&str], fallback: f64) -> f64 {
    get_opt_f64(row, keys).unwrap_or(fallback)
}

pub(crate) fn get_str(row: &SqlRow, keys: &[&str], fallback: &str) -> String {
    for &k in keys {
        if let Some(v) = row.get(k) {
            match v {
                Value::Text(s) if !s.is_empty() => {
                    return s.trim_end_matches('\0').to_string();
                }
                Value::Blob(b) if !b.is_empty() => {
                    let s = String::from_utf8_lossy(b).trim_end_matches('\0').to_string();
                    if !s.is_empty() {
                        return s;
                    }
                }
                _ => {}
            }
        }
    }
    fallback.to_string()
}

pub(crate) fn get_bytes<'a>(row: &'a SqlRow, keys: &[&str]) -> Option<&'a [u8]> {
    for &k in keys {
        if let Some(Value::Blob(b)) = row.get(k) {
            if !b.is_empty() {
                return Some(b.as_slice());
            }
        }
    }
    None
}

fn rgb_to_hex(r: u8, g: u8, b: u8) -> String {
    format!("#{:02x}{:02x}{:02x}", r, g, b)
}

#[derive(Clone)]
struct OffscreenRecord {
    main_id: i64,
    block_data_id: String,
    attribute: Option<Vec<u8>>,
}

#[derive(Clone, Copy)]
struct MipmapInfoRecord {
    offscreen_id: i64,
    this_scale: f64,
    next_index: i64,
}

/// Dot shapes in the order of the list in Clip Studio.
const CSP_TONE_SHAPES: [ToneDotShape; 24] = [
    ToneDotShape::Circle,
    ToneDotShape::Square,
    ToneDotShape::Diamond,
    ToneDotShape::Line,
    ToneDotShape::Cross,
    ToneDotShape::Ellipse,
    ToneDotShape::Noise,
    ToneDotShape::SugarPlum,
    ToneDotShape::Asterisk,
    ToneDotShape::Star,
    ToneDotShape::Carrot,
    ToneDotShape::CherryRound,
    ToneDotShape::CherryMid,
    ToneDotShape::CherryThin,
    ToneDotShape::FlowerRound,
    ToneDotShape::FlowerMid,
    ToneDotShape::FlowerThin,
    ToneDotShape::CloverRound,
    ToneDotShape::CloverThin,
    ToneDotShape::NinjaStar,
    ToneDotShape::Gem,
    ToneDotShape::Heart,
    ToneDotShape::Clubs,
    ToneDotShape::Spades,
];

/// The palette color of a layer as the label of the app that is nearest to it. CSP allows any color.
fn csp_color_label(row: &SqlRow) -> Option<LayerColorLabel> {
    if get_i64(row, &["LayerUsePaletteColor"], 0) == 0 {
        return None;
    }
    let keys = ["LayerPaletteRed", "LayerPaletteGreen", "LayerPaletteBlue"];
    let [r, g, b] = keys.map(|key| f64::from(normalize_color_channel_u64(get_i64(row, &[key], 0).max(0) as u64)));
    let (max, min) = (r.max(g).max(b), r.min(g).min(b));
    if max - min < 32.0 {
        return Some(LayerColorLabel::Gray);
    }
    let hue = 60.0
        * if max == r {
            ((g - b) / (max - min)).rem_euclid(6.0)
        } else if max == g {
            (b - r) / (max - min) + 2.0
        } else {
            (r - g) / (max - min) + 4.0
        };
    Some(match hue as u32 {
        0..15 | 330.. => LayerColorLabel::Red,
        15..40 => LayerColorLabel::Orange,
        40..75 => LayerColorLabel::Yellow,
        75..155 => LayerColorLabel::Green,
        155..200 => LayerColorLabel::Cyan,
        200..255 => LayerColorLabel::Blue,
        255..330 => LayerColorLabel::Purple,
    })
}

/// Tone effect of a layer: section `EffectTone` of `LayerEffectInfo`, big endian. After the name:
/// u32 on, f64 resolution of the frequency, u32 dot shape, u32 density source (2 = fixed),
/// u32 fixed density in percent, f64 lines per inch, 8 unknown bytes, u32 angle in degrees.
/// Source: crates/csp-format/src/tone.rs in github.com/nanikasheila/CLIP_STUDIO_PAINT_Format.
fn parse_csp_layer_tone(row: &SqlRow, dpi: u32) -> Option<LayerTone> {
    // Switching the effect off keeps its settings in the file
    if get_i64(row, &["LayerEffectAttached"], 0) != 1 {
        return None;
    }
    let info = get_bytes(row, &["LayerEffectInfo"])?;
    // Sections start with u32 length and UTF-16 characters of their name
    let section = |name: &str| {
        let mut head = (name.len() as u32).to_be_bytes().to_vec();
        head.extend(name.encode_utf16().flat_map(u16::to_be_bytes));
        let at = info.windows(head.len()).position(|w| w == head)?;
        info.get(at + head.len()..)
    };
    let tone = section("EffectTone")?.get(..44)?;
    let f64_at = |off: usize| read_u64_be(tone, off).map(f64::from_bits);
    if read_u32_be(tone, 0)? == 0 {
        return None;
    }
    // The renderer counts lines at 72 dpi or more
    let dpi = f64::from(dpi.max(72));
    let frequency = f64_at(24)? * dpi / f64_at(4)?;
    if !(1.0..=dpi).contains(&frequency) {
        return None;
    }
    // Numbered as in the list of Clip Studio, from 1. Checked against its exports: 1, 2 and 4.
    let shape = read_u32_be(tone, 12)? as usize;
    let dot_shape = CSP_TONE_SHAPES.get(shape.wrapping_sub(1)).copied().unwrap_or_default();
    // The turn after which the shape looks the same
    let turn = match shape {
        6..=7 | 4 => 180,
        8..=24 => 360,
        _ => 90,
    };
    let density_source = read_u32_be(tone, 16)?;
    Some(LayerTone {
        frequency: frequency as f32,
        angle: (read_u32_be(tone, 40)? % turn) as f32,
        dot_shape,
        density: match density_source {
            2 => Some(read_u32_be(tone, 20)?.clamp(1, 100) as f32),
            _ => None,
        },
        // Unless the tone follows the brightness (1) or the layer expresses black only.
        // Color layers keep an unused setting.
        white: density_source != 1
            && (!matches!(get_opt_i64(row, &["LayerColorTypeIndex"]), Some(1 | 2))
                || get_i64(row, &["LayerColorTypeWhiteChecked"], 1) != 0),
        // After the name: u32 size of the section, u32 on
        reflect_opacity: section("EffectApplyOpacity")
            .and_then(|s| read_u32_be(s, 4))
            .is_none_or(|on| on != 0),
    })
}

fn is_csp_fill_or_paper_layer(
    layer_row: &SqlRow,
    attr: Option<&ParsedOffscreenAttribute>,
) -> bool {
    let layer_type = get_i64(layer_row, &["LayerType"], -1);
    let has_mono_fill_info = get_bytes(layer_row, &["MonochromeFillInfo"]).is_some();
    let has_init_fill = attr.map_or(false, |a| a.init_do_initialize && a.init_alpha > 0);
    let name = get_str(layer_row, &["LayerName"], "").trim().to_lowercase();
    let is_paper_name = matches!(
        name.as_str(),
        "paper" | "用紙" | "papier" | "papel" | "бумага" | "紙"
    );
    layer_type == 1584 || layer_type == 1280 || has_mono_fill_info || has_init_fill || is_paper_name
}

/// Tone curves, colour balance and the like. They hold settings and a white bitmap, but no art.
fn is_csp_correction_layer(layer_row: &SqlRow) -> bool {
    get_bytes(layer_row, &["FilterLayerInfo"]).is_some_and(|info| !info.is_empty())
}

fn is_csp_layer_visible(layer_row: &SqlRow) -> bool {
    get_i64(layer_row, &["LayerVisibility"], 1) & 1 != 0
        && get_f64(layer_row, &["LayerOpacity"], 256.0) > 0.0
}

fn extract_draw_color_main_hex(layer_row: &SqlRow) -> Option<String> {
    let (r, g, b) = (
        get_opt_i64(layer_row, &["DrawColorMainRed"])?,
        get_opt_i64(layer_row, &["DrawColorMainGreen"])?,
        get_opt_i64(layer_row, &["DrawColorMainBlue"])?,
    );
    Some(rgb_to_hex(
        normalize_color_channel_u64(r.max(0) as u64),
        normalize_color_channel_u64(g.max(0) as u64),
        normalize_color_channel_u64(b.max(0) as u64),
    ))
}

fn extract_draw_color_sub_hex(layer_row: &SqlRow) -> Option<String> {
    let (r, g, b) = (
        get_opt_i64(layer_row, &["DrawColorSubRed"])?,
        get_opt_i64(layer_row, &["DrawColorSubGreen"])?,
        get_opt_i64(layer_row, &["DrawColorSubBlue"])?,
    );
    Some(rgb_to_hex(
        normalize_color_channel_u64(r.max(0) as u64),
        normalize_color_channel_u64(g.max(0) as u64),
        normalize_color_channel_u64(b.max(0) as u64),
    ))
}

fn extract_solid_fill_color(
    layer_row: &SqlRow,
    attr: Option<&ParsedOffscreenAttribute>,
    fill_by_layer_id: &HashMap<i64, String>,
    is_bottom_most: bool,
) -> Option<String> {
    let main_id = get_i64(layer_row, &["MainId"], -1);
    if let Some(hex) = fill_by_layer_id.get(&main_id) {
        return Some(hex.clone());
    }
    if let (Some(r), Some(g), Some(b)) = (
        get_opt_i64(layer_row, &["LayerFillRed", "FillColorRed", "PaperRed"]),
        get_opt_i64(layer_row, &["LayerFillGreen", "FillColorGreen", "PaperGreen"]),
        get_opt_i64(layer_row, &["LayerFillBlue", "FillColorBlue", "PaperBlue"]),
    ) {
        return Some(rgb_to_hex(
            normalize_color_channel_u64(r.max(0) as u64),
            normalize_color_channel_u64(g.max(0) as u64),
            normalize_color_channel_u64(b.max(0) as u64),
        ));
    }
    if let Some(packed) = get_opt_i64(layer_row, &["LayerFillColor", "SolidColor", "PaperColor"]) {
        if packed != 0 {
            let p = packed as u32;
            return Some(rgb_to_hex(
                ((p >> 16) & 0xff) as u8,
                ((p >> 8) & 0xff) as u8,
                (p & 0xff) as u8,
            ));
        }
    }

    let is_fill_or_paper = is_csp_fill_or_paper_layer(layer_row, attr);
    // Real CSP Paper, Solid Fill, and Simple Tone Fill layers (LayerType 1584 / MonochromeFillInfo /
    // InitColor.doInitialize=1) store their fill color in DrawColorMainRed/Green/Blue (0..0xFFFFFFFF).
    if is_fill_or_paper {
        if let Some(hex) = extract_draw_color_main_hex(layer_row) {
            return Some(hex);
        }
    }

    if let Some(a) = attr {
        if let Some(ic) = a.init_color {
            if ic[3] > 0 {
                return Some(rgb_to_hex(ic[0], ic[1], ic[2]));
            }
        }
    }
    let name = get_str(layer_row, &["LayerName"], "").trim().to_lowercase();
    let is_paper_name = matches!(
        name.as_str(),
        "paper" | "用紙" | "papier" | "papel" | "бумага" | "紙"
    );
    let layer_type = get_i64(layer_row, &["LayerType"], -1);
    if is_paper_name
        || (is_bottom_most && attr.map_or(false, |a| a.default_fill == 1))
        || layer_type == 1280
        || layer_type == 1584
    {
        return Some("#ffffff".to_string());
    }
    None
}

/// Closed comic frame panel outline in canvas pixels, read from a frame folder's vector data.
#[derive(Debug, Clone)]
struct FramePanel {
    points: Vec<(f64, f64)>,
    line_width: f64,
    line_color: [u8; 3],
}

const MAX_FRAME_PANELS: usize = 4096;
/// Limit for all panels of a folder: the mask fill tests every edge on every row it spans.
const MAX_FRAME_FOLDER_POINTS: usize = 65536;
/// Larger folders keep the raster mask and border: collab sync drops layers with more frames
/// (MAX_SYNC_COMIC_FRAMES in src/utils/collabSyncUtils.ts), and outlines are triangulated on
/// every render of the folder.
const MAX_NATIVE_FRAMES: usize = 256;
const MAX_NATIVE_FRAME_POINTS: usize = 512;

/// Parses a CSP `VectorObjectList.VectorData` payload into frame panel outlines.
///
/// Object layout: u32 header size, u32, u32 point size, u32, u32 point count, ..., line color as
/// three full-range u32 at header offset 40, f64 half line width at offset 88. Each point record starts with f64 x, f64 y. Objects follow back to back.
///
/// Returns no panels unless the whole payload is readable: panels clip the folder's art, so an
/// incomplete list would hide the art of the missing ones.
fn parse_frame_vector_panels(data: &[u8]) -> Vec<FramePanel> {
    let read_f64 = |off: usize| read_u64_be(data, off).map(f64::from_bits);
    let mut panels = Vec::new();
    let mut total_points = 0usize;
    let mut off = 0usize;
    while off < data.len() {
        let (Some(hsize), Some(psize), Some(count)) = (
            read_u32_be(data, off),
            read_u32_be(data, off + 8),
            read_u32_be(data, off + 16),
        ) else {
            return Vec::new();
        };
        let (hsize, psize, count) = (hsize as usize, psize as usize, count as usize);
        total_points = total_points.saturating_add(count);
        if hsize < 20
            || psize < 16
            || total_points > MAX_FRAME_FOLDER_POINTS
            || panels.len() >= MAX_FRAME_PANELS
        {
            return Vec::new();
        }
        let Some(end) = count
            .checked_mul(psize)
            .and_then(|p| p.checked_add(off + hsize))
            .filter(|&e| e <= data.len())
        else {
            return Vec::new();
        };

        let points: Vec<(f64, f64)> = (0..count)
            .filter_map(|i| {
                let p = off + hsize + i * psize;
                Some((read_f64(p)?, read_f64(p + 8)?))
            })
            .filter(|(x, y)| x.is_finite() && y.is_finite())
            .collect();
        let half_width = if hsize >= 96 {
            read_f64(off + 88).filter(|w| w.is_finite() && *w > 0.0 && *w < 1000.0)
        } else {
            None
        };
        let color_channel = |i: usize| {
            let value = if hsize >= 52 { read_u32_be(data, off + 40 + 4 * i) } else { None };
            (value.unwrap_or(0) >> 24) as u8
        };
        if points.len() >= 3 {
            panels.push(FramePanel {
                points,
                line_width: 2.0 * half_width.unwrap_or(0.0),
                line_color: std::array::from_fn(color_channel),
            });
        }
        off = end;
    }
    panels
}

/// Even-odd scanline fill sampled at pixel centers. Calls `span(y, x0, x1)` for each covered
/// run `[x0, x1)` clipped to a `w` x `h` canvas.
fn fill_polygon_spans(
    points: &[(f64, f64)],
    w: i32,
    h: i32,
    mut span: impl FnMut(usize, usize, usize),
) {
    if points.len() < 3 || w <= 0 || h <= 0 {
        return;
    }
    let (min_y, max_y) = points.iter().fold((f64::MAX, f64::MIN), |(lo, hi), p| {
        (lo.min(p.1), hi.max(p.1))
    });
    let y0 = (min_y.floor() as i32).max(0);
    let y1 = (max_y.ceil() as i32).min(h);
    let mut xs: Vec<f64> = Vec::new();
    for y in y0..y1 {
        let cy = y as f64 + 0.5;
        xs.clear();
        for i in 0..points.len() {
            let (ax, ay) = points[i];
            let (bx, by) = points[(i + 1) % points.len()];
            if (ay <= cy) != (by <= cy) {
                xs.push(ax + (cy - ay) * (bx - ax) / (by - ay));
            }
        }
        xs.sort_by(|a, b| a.total_cmp(b));
        for pair in xs.chunks_exact(2) {
            let x0 = ((pair[0] - 0.5).ceil() as i32).clamp(0, w);
            let x1 = ((pair[1] - 0.5).ceil() as i32).clamp(0, w);
            if x0 < x1 {
                span(y as usize, x0 as usize, x1 as usize);
            }
        }
    }
}

/// Rasterizes panel interiors into a full-canvas grayscale folder mask (255 = revealed).
fn fill_frame_panels_into_mask(
    panels: &[FramePanel],
    ox: f64,
    oy: f64,
    gray: &mut [u8],
    w: u32,
    h: u32,
) {
    for panel in panels {
        let pts: Vec<(f64, f64)> = panel
            .points
            .iter()
            .map(|&(x, y)| (x + ox, y + oy))
            .collect();
        fill_polygon_spans(&pts, w as i32, h as i32, |y, x0, x1| {
            let row = y * w as usize;
            gray[row + x0..row + x1].fill(255);
        });
    }
}

/// Strokes panel outlines in their opaque line color into sparse document tiles. Each edge is a quad
/// extended by half the line width at both ends, which closes square corners.
fn stroke_frame_panels_into_tiles(
    panels: &[FramePanel],
    ox: f64,
    oy: f64,
    w: u32,
    h: u32,
    tile_map: &mut HashMap<(i32, i32), Vec<u8>>,
) {
    // Edges are painted one by one. A damaged file could ask for far more paint than the canvas
    // holds, so the border is left out then.
    let edge_area = |p: &FramePanel| -> f64 {
        let ends = p.points.iter().cycle().skip(1);
        let length: f64 = p.points.iter().zip(ends).map(|(a, b)| (b.0 - a.0).hypot(b.1 - a.1)).sum();
        (length + p.points.len() as f64 * p.line_width) * p.line_width
    };
    if panels.iter().map(edge_area).sum::<f64>() > 4.0 * w as f64 * h as f64 {
        return;
    }
    let ts = TILE_SIZE;
    for panel in panels.iter().filter(|p| p.line_width > 0.0) {
        let hw = panel.line_width / 2.0;
        let [r, g, b] = panel.line_color;
        let n = panel.points.len();
        for i in 0..n {
            let (ax, ay) = (panel.points[i].0 + ox, panel.points[i].1 + oy);
            let (bx, by) = (
                panel.points[(i + 1) % n].0 + ox,
                panel.points[(i + 1) % n].1 + oy,
            );
            let len = ((bx - ax).powi(2) + (by - ay).powi(2)).sqrt();
            if len < f64::EPSILON {
                continue;
            }
            let (dx, dy) = ((bx - ax) / len * hw, (by - ay) / len * hw);
            let (nx, ny) = (-dy, dx);
            let quad = [
                (ax - dx + nx, ay - dy + ny),
                (bx + dx + nx, by + dy + ny),
                (bx + dx - nx, by + dy - ny),
                (ax - dx - nx, ay - dy - ny),
            ];
            fill_polygon_spans(&quad, w as i32, h as i32, |y, x0, x1| {
                let (ty, ly) = ((y / ts) as i32, y % ts);
                let mut x = x0;
                while x < x1 {
                    let tx = x / ts;
                    let run_end = x1.min((tx + 1) * ts);
                    let tile = tile_map
                        .entry((tx as i32, ty))
                        .or_insert_with(|| vec![0u8; BYTES_32BIT]);
                    let start = (ly * ts + x % ts) * 4;
                    let stop = (ly * ts + (run_end - 1) % ts + 1) * 4;
                    for px in tile[start..stop].chunks_exact_mut(4) {
                        px.copy_from_slice(&[r, g, b, 255]);
                    }
                    x = run_end;
                }
            });
        }
    }
}

/// One outline of a speech balloon or its tail, in layer pixels.
#[derive(Debug, Clone)]
struct BalloonShape {
    points: Vec<(f64, f64)>,
    /// Half the width of the line, at each point.
    line_radii: Vec<f64>,
    line_color: [u8; 4],
    fill_color: [u8; 4],
}

impl BalloonShape {
    fn max_line_radius(&self) -> f64 {
        self.line_radii.iter().copied().fold(0.0, f64::max)
    }

    /// Left, top, right and bottom, including the line.
    fn bounds(&self) -> [f64; 4] {
        let r = self.max_line_radius() + 1.0;
        self.points.iter().fold([f64::MAX, f64::MAX, f64::MIN, f64::MIN], |b, &(x, y)| {
            [b[0].min(x - r), b[1].min(y - r), b[2].max(x + r), b[3].max(y + r)]
        })
    }

    /// Work to draw the shape, in pixels. Nothing when its outline is too dense.
    fn paint(&self, origin: (f64, f64), doc_w: u32, doc_h: u32) -> Option<f64> {
        let (w, h) = size_on_canvas(self.bounds(), origin, doc_w, doc_h);
        let r = self.max_line_radius();
        let (mut line, mut crossings) = (0.0, 0.0);
        for (a, b) in self.points.iter().zip(self.points.iter().cycle().skip(1)) {
            let around = [a.0.min(b.0) - r, a.1.min(b.1) - r, a.0.max(b.0) + r, a.1.max(b.1) + r];
            let visible = size_on_canvas(around, origin, doc_w, doc_h);
            if visible.0 > 0.0 && visible.1 > 0.0 {
                line += 2.0 * r * (b.0 - a.0).hypot(b.1 - a.1) + 4.0 * r * r + 256.0;
            }
            let edge = [0.0, a.1.min(b.1), 0.0, a.1.max(b.1)];
            crossings += size_on_canvas(edge, origin, doc_w, doc_h).1;
        }
        (crossings <= MAX_BALLOON_ROW_CROSSINGS * h.max(1.0)).then_some(w * h + line + crossings)
    }
}

/// Width and height of the part of `[left, top, right, bottom]` that is on the canvas.
fn size_on_canvas(bounds: [f64; 4], (ox, oy): (f64, f64), doc_w: u32, doc_h: u32) -> (f64, f64) {
    let size = |from: f64, to: f64, max: u32| {
        to.clamp(0.0, f64::from(max)) - from.clamp(0.0, f64::from(max))
    };
    (
        size(bounds[0] + ox, bounds[2] + ox, doc_w),
        size(bounds[1] + oy, bounds[3] + oy, doc_h),
    )
}

/// The balloon of a CSP text layer. CSP stores no pixels for it and draws it when a file opens.
#[derive(Debug, Clone)]
struct Balloon {
    shapes: Vec<BalloonShape>,
    /// Centers of the balloons, without tails. Text boxes are relative to one of them.
    centers: Vec<(f64, f64)>,
}

impl Balloon {
    /// Where the box of a text starts from. Texts name their balloon counted from 1; 0 stands
    /// for the page.
    fn text_origin(&self, balloon: Option<u32>) -> (f64, f64) {
        let index = match balloon {
            Some(0) => return (0.0, 0.0),
            Some(n) => n as usize - 1,
            None => 0,
        };
        self.centers.get(index).or(self.centers.first()).copied().unwrap_or_default()
    }
}

const MAX_EFFECTOR_GRAPHS: usize = 4096;

/// How pen pressure sets the size of a CSP brush.
struct PressureSize {
    min: f64,
    /// Outline of the pressure curve, from pressure to size.
    curve: Arc<Vec<(f64, f64)>>,
}

impl PressureSize {
    /// Reads `BrushStyle.SizeEffector`: u32 flags, then for flag 0x10 f32 smallest size and u32
    /// graph. Returns nothing when the size does not follow the pressure.
    fn parse(effector: &[u8], graphs: &HashMap<i64, Arc<Vec<(f64, f64)>>>) -> Option<Self> {
        if read_u32_be(effector, 0)? & 0x10 == 0 {
            return None;
        }
        let min = f64::from(f32::from_bits(read_u32_be(effector, 4)?));
        let curve = graphs.get(&i64::from(read_u32_be(effector, 8)?))?.clone();
        (0.0..=1.0).contains(&min).then_some(Self { min, curve })
    }

    fn scale(&self, pressure: f64) -> f64 {
        let at = self.curve.partition_point(|p| p.0 < pressure).clamp(1, self.curve.len() - 1);
        let (a, b) = (self.curve[at - 1], self.curve[at]);
        let t = if b.0 > a.0 { ((pressure - a.0) / (b.0 - a.0)).clamp(0.0, 1.0) } else { 1.0 };
        self.min + (1.0 - self.min) * (a.1 + (b.1 - a.1) * t).clamp(0.0, 1.0)
    }
}

/// Outline of a `BrushEffectorGraphData` curve: a quadratic B-spline from the first to the last
/// control point, which are pairs of f64.
fn parse_effector_graph(control_points: &[u8], count: usize) -> Option<Arc<Vec<(f64, f64)>>> {
    const STEPS: usize = 16;
    if !(2..=64).contains(&count) {
        return None;
    }
    let points = (0..count)
        .map(|i| {
            let value = |off: usize| read_u64_be(control_points, off).map(f64::from_bits);
            let (x, y) = (value(i * 16)?, value(i * 16 + 8)?);
            (x.is_finite() && y.is_finite()).then_some((x, y))
        })
        .collect::<Option<Vec<_>>>()?;
    let middle = |a: (f64, f64), b: (f64, f64)| ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
    let mut curve = vec![points[0]];
    for i in 1..count - 1 {
        let start = if i == 1 { points[0] } else { middle(points[i - 1], points[i]) };
        let end = if i == count - 2 { points[count - 1] } else { middle(points[i], points[i + 1]) };
        for step in 1..=STEPS {
            let t = step as f64 / STEPS as f64;
            let (a, b, c) = ((1.0 - t) * (1.0 - t), 2.0 * t * (1.0 - t), t * t);
            curve.push((
                a * start.0 + b * points[i].0 + c * end.0,
                a * start.1 + b * points[i].1 + c * end.1,
            ));
        }
    }
    if count == 2 {
        curve.push(points[1]);
    }
    Some(Arc::new(curve))
}

impl Balloon {
    /// Bounds and members of each group of shapes that may touch. Balloons of one layer can be
    /// far apart, so only a group shares a buffer.
    fn groups(&self) -> Vec<([f64; 4], Vec<usize>)> {
        let mut groups: Vec<([f64; 4], Vec<usize>)> = Vec::new();
        for (i, shape) in self.shapes.iter().enumerate() {
            let (mut bounds, mut members) = (shape.bounds(), vec![i]);
            while let Some(at) = groups.iter().position(|(b, _)| {
                b[0] <= bounds[2] && bounds[0] <= b[2] && b[1] <= bounds[3] && bounds[1] <= b[3]
            }) {
                let (b, others) = groups.swap_remove(at);
                bounds = [
                    bounds[0].min(b[0]),
                    bounds[1].min(b[1]),
                    bounds[2].max(b[2]),
                    bounds[3].max(b[3]),
                ];
                members.extend(others);
            }
            groups.push((bounds, members));
        }
        groups.iter_mut().for_each(|(_, members)| members.sort_unstable());
        groups
    }

    /// Work to draw the balloon, in pixels. Nothing when an outline is too dense.
    fn paint(&self, origin: (f64, f64), doc_w: u32, doc_h: u32) -> Option<f64> {
        let shapes: Option<f64> = self.shapes.iter().map(|s| s.paint(origin, doc_w, doc_h)).sum();
        let buffers = self.groups().into_iter().map(|(bounds, _)| {
            let (w, h) = size_on_canvas(bounds, origin, doc_w, doc_h);
            // Bounds are rounded outwards to whole pixels
            (w + 2.0) * (h + 2.0)
        });
        Some(shapes? + buffers.sum::<f64>())
    }

    /// Upper limit for the number of tiles the balloon fills.
    fn tile_count(&self, (ox, oy): (f64, f64), doc_w: u32, doc_h: u32) -> f64 {
        let tiles = |from: f64, to: f64, max: u32| {
            let tile = |v: f64| (v.clamp(0.0, f64::from(max)) / TILE_SIZE as f64).floor();
            if to < 0.0 || from > f64::from(max) { 0.0 } else { tile(to) - tile(from) + 1.0 }
        };
        let groups = self.groups().into_iter();
        groups.map(|(b, _)| tiles(b[0] + ox, b[2] + ox, doc_w) * tiles(b[1] + oy, b[3] + oy, doc_h)).sum()
    }
}

const BALLOON_KIND: u32 = 0x130;
const BALLOON_TAIL_KINDS: [u32; 2] = [0x111, 0x311];
const MAX_BALLOON_SHAPES: usize = 256;
/// Limit for all balloons of a file.
const MAX_BALLOON_POINTS: usize = 65536;
/// Limit for all balloons of a file, in canvases of paint. Small canvases count as larger ones.
const MAX_BALLOON_PAINT: f64 = 32.0;
const MIN_BALLOON_PAINT_CANVAS: f64 = 16_000_000.0;
/// Limit for the tiles of all balloons of a file: 2 GB.
const MAX_BALLOON_TILES: f64 = 8192.0;
/// Outline crossings per pixel row, on average. Zigzag outlines need many.
const MAX_BALLOON_ROW_CROSSINGS: f64 = 256.0;
/// Straight pieces a curve between two points is drawn with.
const BALLOON_CURVE_STEPS: usize = 12;

/// Parses the `VectorObjectList.VectorData` payload of a balloon. Objects follow back to back, as
/// in [`parse_frame_vector_panels`]:
///
/// Header: u32 header size, u32, u32 point size, u32, u32 point count, u32 flags, i32 x 4 bounds,
/// u32 x 3 line color, u32 x 3 fill color, f64 opacity. Counted from the end of the header: u32
/// kind at -24, u32 `BrushStyle` at -20, f64 line radius at -12. Point: f64 x, f64 y, i32 x 4,
/// u32 flags (0 = smooth), f32 pen pressure.
///
/// Returns nothing when the payload is no balloon, such as the panels of a frame folder. A
/// balloon that cannot be read has no shapes, but still places its text.
///
/// `points_left` is lowered by the points read.
fn parse_balloon(
    data: &[u8],
    brushes: &HashMap<i64, PressureSize>,
    points_left: &mut usize,
) -> Option<Balloon> {
    let hsize = read_u32_be(data, 0)? as usize;
    if !matches!(hsize, 96 | 100) || read_u32_be(data, hsize - 24)? != BALLOON_KIND {
        return None;
    }
    let centers = balloon_centers(data);
    if centers.is_empty() {
        return None;
    }
    let shapes = parse_balloon_shapes(data, brushes, points_left).unwrap_or_default();
    Some(Balloon { shapes, centers })
}

/// Centers of the balloons up to the first header that cannot be read.
fn balloon_centers(data: &[u8]) -> Vec<(f64, f64)> {
    let mut centers = Vec::new();
    let mut off = 0usize;
    let mut next = || {
        let header = data.get(off..)?;
        let hsize = read_u32_be(header, 0)? as usize;
        if !matches!(hsize, 96 | 100) {
            return None;
        }
        let is_balloon = read_u32_be(header, hsize - 24)? == BALLOON_KIND;
        let bound = |i: usize| read_u32_be(header, 24 + i * 4).map(|v| f64::from(v as i32));
        let center = ((bound(0)? + bound(2)?) / 2.0, (bound(1)? + bound(3)?) / 2.0);
        let points = (read_u32_be(header, 8)? as usize).checked_mul(read_u32_be(header, 16)? as usize)?;
        off = off.checked_add(hsize)?.checked_add(points)?;
        Some((is_balloon, center))
    };
    for _ in 0..MAX_BALLOON_SHAPES {
        let Some((is_balloon, center)) = next() else { break };
        if is_balloon {
            centers.push(center);
        }
    }
    centers
}

fn parse_balloon_shapes(
    data: &[u8],
    brushes: &HashMap<i64, PressureSize>,
    points_left: &mut usize,
) -> Option<Vec<BalloonShape>> {
    let u32_at = |off: usize| read_u32_be(data, off);
    let f64_at = |off: usize| read_u64_be(data, off).map(f64::from_bits);
    // The color is in the top 8 bits of each channel
    let color_at = |off: usize, alpha: u8| -> Option<[u8; 4]> {
        let channel = |i: usize| u32_at(off + i * 4).map(|v| (v >> 24) as u8);
        Some([channel(0)?, channel(1)?, channel(2)?, alpha])
    };

    let mut shapes: Vec<BalloonShape> = Vec::new();
    let mut off = 0usize;
    while off < data.len() {
        let (hsize, psize) = (u32_at(off)? as usize, u32_at(off + 8)? as usize);
        let (count, flags) = (u32_at(off + 16)? as usize, u32_at(off + 20)?);
        if !matches!(hsize, 96 | 100)
            || !(40..=1024).contains(&psize)
            || count > *points_left
            || shapes.len() >= MAX_BALLOON_SHAPES
        {
            return None;
        }
        let points_at = off + hsize;
        let end = points_at + count * psize;
        if end > data.len() {
            return None;
        }

        *points_left -= count;
        let kind = u32_at(points_at - 24)?;
        let points = (0..count)
            .map(|i| {
                let p = points_at + i * psize;
                let (x, y) = (f64_at(p)?, f64_at(p + 8)?);
                let pressure = f64::from(f32::from_bits(u32_at(p + 36)?));
                let valid = x.abs() < 1e6 && y.abs() < 1e6 && pressure.is_finite();
                valid.then_some(BalloonPoint { x, y, is_corner: u32_at(p + 32)? != 0, pressure })
            })
            .collect::<Option<Vec<_>>>()?;
        let outline = if flags & 0x80 != 0 {
            smooth_outline(&points)
        } else if flags & 0x20 != 0 {
            // Each point ends with the control point of the curve to the next one
            let controls = (0..count)
                .map(|i| {
                    let control = points_at + i * psize + 88;
                    let (x, y) = (f64_at(control)?, f64_at(control + 8)?);
                    (psize >= 104 && x.abs() < 1e6 && y.abs() < 1e6).then_some((x, y))
                })
                .collect::<Option<Vec<_>>>()?;
            quadratic_outline(&points, &controls)
        } else {
            points
        };
        let points: Vec<_> = outline.iter().map(|p| (p.x, p.y)).collect();

        if BALLOON_TAIL_KINDS.contains(&kind) {
            // A tail has no line settings: it continues the balloon before it
            let balloon = shapes.last()?.clone();
            let radius = balloon.max_line_radius();
            let line_radii = vec![radius; points.len()];
            shapes.push(BalloonShape { points, line_radii, ..balloon });
        } else if kind == BALLOON_KIND {
            let opacity = f64_at(off + 64).filter(|v| v.is_finite()).unwrap_or(1.0);
            let alpha = (opacity.clamp(0.0, 1.0) * 255.0).round() as u8;
            let radius = f64_at(points_at - 12).filter(|r| (0.0..500.0).contains(r))?;
            let brush = brushes.get(&i64::from(u32_at(points_at - 20)?));
            let scale = |p: &BalloonPoint| brush.map_or(1.0, |b| b.scale(p.pressure));
            shapes.push(BalloonShape {
                points,
                line_radii: outline.iter().map(|p| radius * scale(p)).collect(),
                line_color: color_at(off + 40, alpha)?,
                fill_color: color_at(off + 52, alpha)?,
            });
        } else {
            return None;
        }
        off = end;
    }
    Some(shapes)
}

#[derive(Debug, Clone, Copy)]
struct BalloonPoint {
    x: f64,
    y: f64,
    is_corner: bool,
    pressure: f64,
}

/// Closed cubic spline through the points, with the tangents CSP uses.
fn smooth_outline(points: &[BalloonPoint]) -> Vec<BalloonPoint> {
    let n = points.len();
    if n < 3 {
        return points.to_vec();
    }
    let tangent = |i: usize| {
        if points[i].is_corner {
            return (0.0, 0.0);
        }
        let (a, b) = (points[(i + n - 1) % n], points[(i + 1) % n]);
        (0.7 * (b.x - a.x), 0.7 * (b.y - a.y))
    };
    let mut outline = Vec::with_capacity(n * BALLOON_CURVE_STEPS);
    for i in 0..n {
        let j = (i + 1) % n;
        let ((p, q), (tp, tq)) = ((points[i], points[j]), (tangent(i), tangent(j)));
        // Cubic Hermite curve from p to q
        for step in 0..BALLOON_CURVE_STEPS {
            let t = step as f64 / BALLOON_CURVE_STEPS as f64;
            let (t2, t3) = (t * t, t * t * t);
            let (hp, htp) = (2.0 * t3 - 3.0 * t2 + 1.0, t3 - 2.0 * t2 + t);
            let (hq, htq) = (3.0 * t2 - 2.0 * t3, t3 - t2);
            outline.push(BalloonPoint {
                x: hp * p.x + htp * tp.0 + hq * q.x + htq * tq.0,
                y: hp * p.y + htp * tp.1 + hq * q.y + htq * tq.1,
                pressure: p.pressure + (q.pressure - p.pressure) * t,
                ..p
            });
        }
    }
    outline
}

/// Closed outline of quadratic Bezier curves. `controls[i]` bends the curve from point `i` to the next.
fn quadratic_outline(points: &[BalloonPoint], controls: &[(f64, f64)]) -> Vec<BalloonPoint> {
    let mut outline = Vec::with_capacity(points.len() * BALLOON_CURVE_STEPS);
    for (i, (p, c)) in points.iter().zip(controls).enumerate() {
        let q = points[(i + 1) % points.len()];
        // CSP doubles the points of ovals: nothing to draw between two equal ones
        let steps = if (p.x, p.y) == (q.x, q.y) { 1 } else { BALLOON_CURVE_STEPS };
        for step in 0..steps {
            let t = step as f64 / steps as f64;
            let (a, b, d) = ((1.0 - t) * (1.0 - t), 2.0 * t * (1.0 - t), t * t);
            outline.push(BalloonPoint {
                x: a * p.x + b * c.0 + d * q.x,
                y: a * p.y + b * c.1 + d * q.y,
                pressure: p.pressure + (q.pressure - p.pressure) * t,
                ..*p
            });
        }
    }
    outline
}

/// Calls `span(y, x0, x1)` for the line along a closed outline, with round corners. Runs overlap.
/// The line is at least one pixel wide: a thinner one could pass between the pixel centers.
fn stroke_outline_spans(
    points: &[(f64, f64)],
    radii: &[f64],
    w: i32,
    h: i32,
    mut span: impl FnMut(usize, usize, usize),
) {
    let disc: Vec<(f64, f64)> = (0..16)
        .map(|i| (f64::from(i) * std::f64::consts::PI / 8.0).sin_cos())
        .map(|(sin, cos)| (cos, sin))
        .collect();
    for (i, &(ax, ay)) in points.iter().enumerate() {
        let next = (i + 1) % points.len();
        let ((bx, by), ra, rb) = (points[next], radii[i].max(0.5), radii[next].max(0.5));
        let reach = ra.max(rb);
        let beside = |a: f64, b: f64, size: i32| {
            a.max(b) + reach < 0.0 || a.min(b) - reach > f64::from(size)
        };
        if beside(ax, bx, w) || beside(ay, by, h) {
            continue;
        }
        let cap: Vec<_> = disc.iter().map(|d| (ax + d.0 * ra, ay + d.1 * ra)).collect();
        fill_polygon_spans(&cap, w, h, &mut span);
        let len = (bx - ax).hypot(by - ay);
        if len > f64::EPSILON {
            let (nx, ny) = ((ay - by) / len, (bx - ax) / len);
            let quad = [
                (ax + nx * ra, ay + ny * ra),
                (bx + nx * rb, by + ny * rb),
                (bx - nx * rb, by - ny * rb),
                (ax - nx * ra, ay - ny * ra),
            ];
            fill_polygon_spans(&quad, w, h, &mut span);
        }
    }
}

/// Runs `(y, x0, x1)` inside a closed outline, sampled at pixel centers. Areas an outline goes
/// around twice are inside too, as where the end of a hand-drawn balloon overlaps its start.
fn outline_spans(points: &[(f64, f64)], w: i32, h: i32) -> Vec<(usize, usize, usize)> {
    let mut crossings: Vec<(i32, f64, i32)> = Vec::new();
    for (i, &(ax, ay)) in points.iter().enumerate() {
        let (bx, by) = points[(i + 1) % points.len()];
        let row = |y: f64| (y - 0.5).ceil().clamp(0.0, f64::from(h)) as i32;
        let direction = if ay < by { 1 } else { -1 };
        for y in row(ay.min(by))..row(ay.max(by)) {
            let x = ax + (f64::from(y) + 0.5 - ay) * (bx - ax) / (by - ay);
            crossings.push((y, x, direction));
        }
    }
    crossings.sort_unstable_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
    let mut spans = Vec::new();
    let mut winding = 0;
    for pair in crossings.windows(2) {
        winding += pair[0].2;
        // The winding is back to 0 at the end of each row
        if winding != 0 {
            let column = |x: f64| (x - 0.5).ceil().clamp(0.0, f64::from(w)) as usize;
            let (x0, x1) = (column(pair[0].1), column(pair[1].1));
            if x0 < x1 {
                spans.push((pair[0].0 as usize, x0, x1));
            }
        }
    }
    spans
}

/// Draws a balloon into sparse document tiles. Shapes that touch are joined.
fn draw_balloon_into_tiles(
    balloon: &Balloon,
    origin: (f64, f64),
    doc_w: u32,
    doc_h: u32,
    tile_map: &mut HashMap<(i32, i32), Vec<u8>>,
) {
    for (bounds, members) in balloon.groups() {
        let shapes: Vec<&BalloonShape> = members.iter().map(|&i| &balloon.shapes[i]).collect();
        draw_joined_shapes_into_tiles(&shapes, bounds, origin, doc_w, doc_h, tile_map);
    }
}

/// Draws shapes as one: a line shows only where it is not inside another shape.
fn draw_joined_shapes_into_tiles(
    shapes: &[&BalloonShape],
    bounds: [f64; 4],
    (ox, oy): (f64, f64),
    doc_w: u32,
    doc_h: u32,
    tile_map: &mut HashMap<(i32, i32), Vec<u8>>,
) {
    // Part of the canvas the shapes cover
    let clip = |v: f64, max: u32| v.clamp(0.0, f64::from(max)) as i32;
    let (left, right) = (clip((bounds[0] + ox).floor(), doc_w), clip((bounds[2] + ox).ceil(), doc_w));
    let (top, bottom) = (clip((bounds[1] + oy).floor(), doc_h), clip((bounds[3] + oy).ceil(), doc_h));
    let w = right - left;
    if w <= 0 || top >= bottom {
        return;
    }
    // One strip of the canvas at a time, so large balloons need little memory
    let stride = w as usize;
    let mut colors = vec![[0u8; 4]; stride * TILE_SIZE.min((bottom - top) as usize)];
    let mut inside_count = vec![0u16; colors.len()];
    let mut in_own = vec![false; colors.len()];
    for strip_top in (top..bottom).step_by(TILE_SIZE) {
        let h = (bottom - strip_top).min(TILE_SIZE as i32);
        colors.fill([0; 4]);
        inside_count.fill(0);
        let outline_in_strip = |shape: &BalloonShape| -> Vec<(f64, f64)> {
            let (dx, dy) = (ox - f64::from(left), oy - f64::from(strip_top));
            shape.points.iter().map(|p| (p.0 + dx, p.1 + dy)).collect()
        };
        for shape in shapes {
            for (y, x0, x1) in outline_spans(&outline_in_strip(shape), w, h) {
                for i in y * stride + x0..y * stride + x1 {
                    colors[i] = shape.fill_color;
                    inside_count[i] += 1;
                }
            }
        }
        for shape in shapes.iter().filter(|s| s.max_line_radius() > 0.0) {
            let outline = outline_in_strip(shape);
            let inside = outline_spans(&outline, w, h);
            for &(y, x0, x1) in &inside {
                in_own[y * stride + x0..y * stride + x1].fill(true);
            }
            stroke_outline_spans(&outline, &shape.line_radii, w, h, |y, x0, x1| {
                for i in y * stride + x0..y * stride + x1 {
                    if inside_count[i] == u16::from(in_own[i]) {
                        colors[i] = shape.line_color;
                    }
                }
            });
            for &(y, x0, x1) in &inside {
                in_own[y * stride + x0..y * stride + x1].fill(false);
            }
        }

        for (i, color) in colors.iter().enumerate().filter(|(_, c)| c[3] > 0) {
            let (x, y) = (left as usize + i % stride, strip_top as usize + i / stride);
            let tile = tile_map
                .entry(((x / TILE_SIZE) as i32, (y / TILE_SIZE) as i32))
                .or_insert_with(|| vec![0u8; BYTES_32BIT]);
            // Pixels CSP stored for the layer stay on top
            let at = (y % TILE_SIZE * TILE_SIZE + x % TILE_SIZE) * 4;
            let pixel = &mut tile[at..at + 4];
            if pixel[3] == 0 {
                pixel.copy_from_slice(color);
            } else if pixel[3] < 255 {
                let (over, under) = (f32::from(pixel[3]) / 255.0, f32::from(color[3]) / 255.0);
                let rest = under * (1.0 - over);
                for (p, c) in pixel.iter_mut().zip(&color[..3]) {
                    *p = ((f32::from(*p) * over + f32::from(*c) * rest) / (over + rest)).round() as u8;
                }
                pixel[3] = ((over + rest) * 255.0).round() as u8;
            }
        }
    }
}

/// Converts CSP panel outlines into native comic frames of the folder `folder_id`. CSP stores no
/// gutters, so they take the app's manga defaults (MANGA_GUTTER_*_MM in src/utils/frameEngine.ts).
fn frame_panels_to_comic_frames(
    panels: &[FramePanel],
    folder_id: &str,
    (ox, oy): (f64, f64),
    dpi: u32,
    clip_children: bool,
    color_type: i64,
) -> Vec<ComicFrame> {
    // Gray and monochrome folders show the line color in their own colors
    let line_color = |[r, g, b]: [u8; 3]| {
        let gray = ((r as u32 * 299 + g as u32 * 587 + b as u32 * 114) / 1000) as u8;
        match color_type {
            1 => rgb_to_hex(gray, gray, gray),
            2 if gray < 128 => rgb_to_hex(0, 0, 0),
            2 => rgb_to_hex(255, 255, 255),
            _ => rgb_to_hex(r, g, b),
        }
    };
    let mm_to_px = |mm: f64| (mm * dpi as f64 / 25.4) as f32;
    panels
        .iter()
        .enumerate()
        .map(|(i, panel)| ComicFrame {
            id: format!("{}-frame-{}", folder_id, i + 1),
            layer_id: folder_id.to_string(),
            polygon: panel
                .points
                .iter()
                .map(|&(x, y)| Point2D {
                    x: x + ox,
                    y: y + oy,
                })
                .collect(),
            border_width: panel.line_width as f32,
            gutter_vertical: mm_to_px(3.0),
            gutter_horizontal: mm_to_px(5.0),
            clip_children,
            fill_background: Some(false),
            fill_color: None,
            stroke_color: Some(line_color(panel.line_color)),
        })
        .collect()
}

const MAX_TEXTS_PER_LAYER: usize = 256;

/// One text of a CSP text layer.
#[derive(Debug, Clone)]
struct CspText {
    text: String,
    font_name: Option<String>,
    size_pt: Option<f64>,
    /// Text box top-left in canvas pixels.
    left: i32,
    top: i32,
    /// Offscreen holding CSP's own rendering of the text box.
    image_offscreen: Option<i64>,
    /// Top-left of that rendering, from the top-left of the box.
    image_offset: (i32, i32),
    /// Number of the balloon the box is relative to, see [`Balloon::text_origin`].
    balloon: Option<u32>,
}

impl CspText {
    /// Top-left of CSP's rendering in canvas pixels.
    fn image_origin(&self) -> (i32, i32) {
        let (x, y) = self.image_offset;
        (self.left.saturating_add(x), self.top.saturating_add(y))
    }
}

/// Reads the texts of a CSP text layer. The first is in `TextLayerString` and
/// `TextLayerAttributes`, the others are in arrays with a little-endian u32 size before each entry.
fn parse_csp_text_layer(row: &SqlRow) -> Vec<CspText> {
    let entries = |key: &str| {
        let mut rest = get_bytes(row, &[key]).unwrap_or_default();
        std::iter::from_fn(move || {
            let (size, tail) = rest.split_first_chunk::<4>()?;
            let (entry, tail) = tail.split_at_checked(u32::from_le_bytes(*size) as usize)?;
            rest = tail;
            Some(entry)
        })
    };
    let first = parse_csp_text(
        &get_str(row, &["TextLayerString"], ""),
        get_bytes(row, &["TextLayerAttributes"]).unwrap_or_default(),
    );
    let others = entries("TextLayerStringArray")
        .zip(entries("TextLayerAttributesArray"))
        .filter_map(|(text, attrs)| parse_csp_text(&String::from_utf8_lossy(text), attrs));
    first.into_iter().chain(others).take(MAX_TEXTS_PER_LAYER).collect()
}

/// `attrs` is a little-endian list of `[u32 id][u32 size][payload]` records. Ids used: 0x1f font
/// name, 0x20 size (pt x 100), 0x2a text box (i32 left, top, right, bottom), 0x2d balloon number,
/// 0x32 rendered image offscreen, 0x3a angle (degrees x 10, 1800 is upright), 0x3f size of the
/// rendering before it is turned (i32 width, height).
fn parse_csp_text(text: &str, attrs: &[u8]) -> Option<CspText> {
    let text = text
        .trim_end_matches('\0')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    if text.trim().is_empty() {
        return None;
    }
    let le_u32 = |b: &[u8], o: usize| {
        b.get(o..o + 4)
            .map(|s| u32::from_le_bytes(s.try_into().unwrap()))
    };

    let mut font_name = None;
    let mut size_pt = None;
    let mut bounds = None;
    let mut box_size = None;
    let mut image_offscreen = None;
    let mut balloon = None;
    let mut angle = 0.0;
    let mut image_size = None;
    let mut off = 0usize;
    while let (Some(id), Some(size)) = (le_u32(attrs, off), le_u32(attrs, off + 4)) {
        let Some(data) = attrs.get(off + 8..off + 8 + size as usize) else {
            break;
        };
        let i32_at = |o: usize| le_u32(data, o).map(|v| v as i32);
        match id {
            0x1f => {
                let name = String::from_utf8_lossy(data)
                    .trim_end_matches('\0')
                    .trim()
                    .to_string();
                font_name = (!name.is_empty()).then_some(name);
            }
            0x20 => size_pt = i32_at(0).filter(|&v| v > 0).map(|v| v as f64 / 100.0),
            0x2a => {
                if let (Some(l), Some(t)) = (i32_at(0), i32_at(4)) {
                    bounds = Some((l, t));
                    box_size = i32_at(8).zip(i32_at(12)).map(|(r, b)| {
                        (f64::from(r) - f64::from(l), f64::from(b) - f64::from(t))
                    });
                }
            }
            0x2d => balloon = le_u32(data, 0),
            0x32 => image_offscreen = i32_at(0).filter(|&v| v > 0).map(i64::from),
            0x3a => angle = i32_at(0).map_or(0.0, |v| f64::from(v) / 10.0 - 180.0),
            0x3f => image_size = i32_at(0).zip(i32_at(4)).map(|(w, h)| (f64::from(w), f64::from(h))),
            _ => {}
        }
        off += 8 + size as usize;
    }

    let (left, top) = bounds?;
    Some(CspText {
        text,
        font_name,
        size_pt,
        left,
        top,
        image_offscreen,
        image_offset: box_size
            .zip(image_size)
            .map_or((0, 0), |(box_size, size)| turned_image_offset(angle, box_size, size)),
        balloon,
    })
}

/// CSP turns a text around the center of its box and stores the rendering cut to the turned text.
/// Returns the top-left of that rendering, from the top-left of the box.
fn turned_image_offset(angle: f64, (box_w, box_h): (f64, f64), (w, h): (f64, f64)) -> (i32, i32) {
    let (sin, cos) = angle.to_radians().sin_cos();
    let (cx, cy) = (box_w / 2.0, box_h / 2.0);
    let left = (w * cos).min(0.0) + (-h * sin).min(0.0);
    let top = (w * sin).min(0.0) + (h * cos).min(0.0);
    (
        (cx - (cx * cos - cy * sin) + left).round() as i32,
        (cy - (cx * sin + cy * cos) + top).round() as i32,
    )
}

/// Builds the app's `TextLayerData` (src/types/editor.ts) for an imported CSP text. The CSP font
/// leads the family list; the system default font takes over where it is not installed. The text
/// color is not decoded yet: black, as CSP renders monochrome text.
fn csp_text_to_text_data(t: &CspText, dpi: u32) -> serde_json::Value {
    let family = t
        .font_name
        .as_deref()
        .map(|n| {
            n.strip_suffix(" Regular")
                .unwrap_or(n)
                .replace(['\'', '"'], "")
        })
        .filter(|n| !n.is_empty());
    let font_family = match family {
        Some(f) => format!("'{}', system-ui, sans-serif", f),
        None => "system-ui, sans-serif".to_string(),
    };
    serde_json::json!({
        "text": t.text,
        "fontFamily": font_family,
        "fontSize": t.size_pt.map_or(36.0, |pt| pt * dpi as f64 / 72.0),
        "bold": false,
        "italic": false,
        "align": "left",
        "outline": false,
        "outlineColor": "#000000",
        "outlineWidth": 3,
        "color": "#000000",
        "writingMode": "horizontal-tb",
        "x": t.left,
        "y": t.top,
    })
}

// ---------------------------------------------------------------------------
// Multi-page works (`.cmc`)
// ---------------------------------------------------------------------------

/// Print sizes in millimetres: trim, bleed and inner frame.
pub struct ClipWorkGuides {
    pub trim: (f64, f64),
    pub bleed: f64,
    pub inner: (f64, f64),
}

pub struct ClipWorkPage {
    /// File name in the folder of the `.cmc` file.
    pub file: String,
    /// One file that holds both pages of a spread.
    pub is_spread: bool,
}

/// Settings and page order of a `.cmc` file.
pub struct ClipWork {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    /// Same values as `CanvasDefaultColorTypeIndex`: 0 color, 1 gray, 2 monochrome.
    pub color_type: i64,
    pub paper_rgb: [u8; 3],
    pub tone_frequency: f64,
    pub guides: Option<ClipWorkGuides>,
    pub right_binding: bool,
    pub starts_right: bool,
    pub vertical_scroll: bool,
    pub pages: Vec<ClipWorkPage>,
}

/// Turns `.:page0001.clip` into `page0001.clip`. `:` separates folders and `.` is the folder of
/// the `.cmc` file. Pages in any other place are refused.
fn clip_work_page_name(link: &str) -> Option<&str> {
    let name = link.strip_prefix(".:")?;
    let plain = !name.contains([':', '/', '\\', '\0']);
    (plain && name.to_ascii_lowercase().ends_with(".clip")).then_some(name)
}

/// Reads a Clip Studio Paint management file. The pages themselves are separate `.clip` files.
pub fn parse_clip_work(bytes: &[u8]) -> Result<ClipWork, String> {
    let unsupported = || "This is not a Clip Studio Paint multi-page file".to_string();
    let chunks = parse_csp_chunks(bytes);
    let conn = open_readonly_mem_sqlite(find_sqlite_data(&chunks, bytes).ok_or_else(unsupported)?)?;
    let tables = get_table_names(&conn);
    let projects = query_table(&conn, &tables, "Project");
    let project = projects.first().ok_or_else(unsupported)?;

    // Page order: a linked list of `MainId`s that starts at the root node and ends with 0.
    let nodes: HashMap<i64, SqlRow> = query_table(&conn, &tables, "CanvasNode")
        .into_iter()
        .filter_map(|row| Some((get_opt_i64(&row, &["MainId"])?, row)))
        .collect();
    let root = nodes
        .get(&get_i64(project, &["ProjectRootCanvasNode"], 0))
        .ok_or_else(unsupported)?;
    let mut pages = Vec::new();
    let mut seen = HashSet::new();
    let mut next = get_i64(root, &["FirstChildIndex"], 0);
    while next != 0 {
        let node = nodes.get(&next).filter(|_| seen.insert(next));
        let node = node.ok_or_else(|| "The page order of the file is damaged".to_string())?;
        let link = get_str(node, &["LinkPath"], "");
        let file = clip_work_page_name(&link)
            .ok_or_else(|| format!("The file lists a page in an unsupported place: \"{link}\""))?;
        pages.push(ClipWorkPage {
            file: file.to_string(),
            is_spread: get_i64(node, &["PageFlag"], 0) == 1,
        });
        next = get_i64(node, &["NextIndex"], 0);
    }

    // Default page
    let unit = get_i64(project, &["DefaultPageUnit"], 0);
    let raw_dpi = Some(get_f64(project, &["DefaultPageResolution"], 300.0))
        .filter(|dpi| dpi.is_finite() && *dpi > 0.0)
        .unwrap_or(300.0);
    let size = |key: &str| {
        let px = convert_csp_canvas_dim_to_px(get_f64(project, &[key], 0.0), unit, raw_dpi);
        px.round().clamp(0.0, f64::from(u32::MAX)) as u32
    };
    // The color is in the top 8 bits of a 32-bit value.
    let paper = |key: &str| ((get_i64(project, &[key], 0xffff_ffff) >> 24) & 0xff) as u8;

    Ok(ClipWork {
        width: size("DefaultPageWidth"),
        height: size("DefaultPageHeight"),
        dpi: raw_dpi.round().clamp(1.0, 4800.0) as u32,
        color_type: get_i64(project, &["DefaultPageColorType"], 0),
        paper_rgb: if get_i64(project, &["DefaultPageUsePaper"], 1) == 0 {
            [255; 3]
        } else {
            ["Red", "Green", "Blue"].map(|c| paper(&format!("DefaultPagePaper{c}")))
        },
        tone_frequency: Some(get_f64(project, &["DefaultPageToneLine"], 60.0))
            .filter(|lines| lines.is_finite() && *lines > 0.0)
            .unwrap_or(60.0),
        guides: clip_work_guides(project, unit, raw_dpi),
        right_binding: get_i64(project, &["ComicBindPosition"], 0) == 1,
        starts_right: get_i64(project, &["ComicStartPage"], 0) == 1,
        vertical_scroll: get_i64(project, &["ComicShowStyle"], 0) == 1,
        pages,
    })
}

/// Print sizes, when the work uses them and they fit into each other.
fn clip_work_guides(project: &SqlRow, unit: i64, dpi: f64) -> Option<ClipWorkGuides> {
    if get_i64(project, &["DefaultPageUseCropFrame"], 0) == 0 {
        return None;
    }
    let mm = |key: &str| {
        convert_csp_canvas_dim_to_px(get_f64(project, &[key], 0.0), unit, dpi) * 25.4 / dpi
    };
    let paper = (mm("DefaultPageWidth"), mm("DefaultPageHeight"));
    let trim = (mm("DefaultPageCropWidth"), mm("DefaultPageCropHeight"));
    let inner = (mm("DefaultPageCropInnerWidth"), mm("DefaultPageCropInnerHeight"));
    let bleed = mm("DefaultPageCropDitch");
    let fits = |a: (f64, f64), b: (f64, f64)| a.0 <= b.0 && a.1 <= b.1;
    let valid = paper.0.is_finite()
        && paper.1.is_finite()
        && trim.0 > 0.0
        && trim.1 > 0.0
        && inner.0 >= 0.0
        && inner.1 >= 0.0
        && bleed >= 0.0
        && fits(inner, trim)
        && fits((trim.0 + 2.0 * bleed, trim.1 + 2.0 * bleed), (paper.0 + 0.01, paper.1 + 0.01));
    valid.then_some(ClipWorkGuides { trim, bleed, inner })
}

/// Color type for new layers of a `.clip` file, with the same values as `ClipWork::color_type`.
pub fn clip_page_color_type(bytes: &[u8]) -> Option<i64> {
    let conn = open_readonly_mem_sqlite(find_sqlite_data(&parse_csp_chunks(bytes), bytes)?).ok()?;
    let canvas = query_table(&conn, &get_table_names(&conn), "Canvas");
    get_opt_i64(canvas.first()?, &["CanvasDefaultColorTypeIndex"])
}

/// Parses a `.clip` / `.csp` / `.lip` file buffer natively using bundled rusqlite + flate2 + rayon,
/// returning raw assembled layers ready for direct zero-copy hydration into `ink-engine`.
pub fn parse_clip_assembled(bytes: &[u8]) -> Result<crate::doc_wire::ParsedDocumentAssembled, String> {
    parse_clip_with_skipped(bytes).map(|(document, _)| document)
}

/// The document and the number of visible correction layers that were left out: the app has no
/// equivalent for them.
pub fn parse_clip_with_skipped(
    bytes: &[u8],
) -> Result<(crate::doc_wire::ParsedDocumentAssembled, usize), String> {
    let chunks = parse_csp_chunks(bytes);
    let sqlite_data = find_sqlite_data(&chunks, bytes).ok_or_else(|| {
        "Could not find SQLite database metadata within Clip Studio Paint file.".to_string()
    })?;

    let conn = open_readonly_mem_sqlite(sqlite_data)?;
    let tables = get_table_names(&conn);

    // 1. Canvas metadata (converting physical CanvasUnit mm/cm/in/pt/Q -> pixels using CanvasResolution)
    let mut width = 1440u32;
    let mut height = 900u32;
    let mut dpi = 300u32;
    let mut canvas_unit = 0i64;
    let mut root_folder_id: Option<i64> = None;

    let canvas_rows = query_table(&conn, &tables, "Canvas");
    if let Some(c) = canvas_rows.first() {
        let raw_dpi = get_f64(c, &["CanvasResolution", "CanvasDpi"], 300.0);
        dpi = (raw_dpi.round() as i64).clamp(1, 2400) as u32;
        canvas_unit = get_i64(c, &["CanvasUnit"], 0);
        let raw_w = get_f64(c, &["CanvasWidth"], 1440.0);
        let raw_h = get_f64(c, &["CanvasHeight"], 900.0);
        let px_w = convert_csp_canvas_dim_to_px(raw_w, canvas_unit, raw_dpi);
        let px_h = convert_csp_canvas_dim_to_px(raw_h, canvas_unit, raw_dpi);
        width = (px_w.round() as i64).clamp(1, u32::MAX as i64) as u32;
        height = (px_h.round() as i64).clamp(1, u32::MAX as i64) as u32;
        root_folder_id = get_opt_i64(c, &["CanvasRootFolder"]);
    }

    // Read LayerThumbnail to collect thumbnail offscreen IDs (to exclude from render fallback)
    // and authoritative integer pixel canvas dimensions written by CSP.
    let mut referenced_as_thumbnail_offscreen = HashSet::<i64>::new();
    let mut thumb_canvas_dims: Option<(u32, u32)> = None;
    for row in query_table(&conn, &tables, "LayerThumbnail") {
        let toff = get_i64(&row, &["ThumbnailOffscreen"], 0);
        if toff > 0 {
            referenced_as_thumbnail_offscreen.insert(toff);
        }
        if thumb_canvas_dims.is_none() {
            let tw = get_i64(&row, &["ThumbnailCanvasWidth"], 0);
            let th = get_i64(&row, &["ThumbnailCanvasHeight"], 0);
            if tw > 0 && th > 0 && tw <= MAX_CANVAS_DIM as i64 && th <= MAX_CANVAS_DIM as i64 {
                thumb_canvas_dims = Some((tw as u32, th as u32));
            }
        }
    }
    if let Some((tw, th)) = thumb_canvas_dims {
        // When CanvasUnit is physical (mm/cm/in/pt/Q) or unknown, CSP's ThumbnailCanvasWidth/Height
        // stores CSP's exact integer pixel rounding (avoiding ±1 px unit-conversion drift).
        if canvas_unit != 0
            && (width.abs_diff(tw) <= 8 && height.abs_diff(th) <= 8 || canvas_unit > 5)
        {
            width = tw;
            height = th;
        }
    }

    // 2. Preview image
    let mut preview: Option<(Vec<u8>, String)> = None;
    let preview_rows = query_table(&conn, &tables, "CanvasPreview");
    if let Some(pr) = preview_rows.first() {
        if let Some(pb) = get_bytes(pr, &["ImageData"]) {
            if pb.len() >= 8 {
                if pb.starts_with(&[0x89, 0x50, 0x4e, 0x47]) {
                    preview = Some((pb.to_vec(), "image/png".to_string()));
                } else if pb.starts_with(&[0xff, 0xd8, 0xff]) {
                    preview = Some((pb.to_vec(), "image/jpeg".to_string()));
                }
            }
        }
    }

    // 3. External CHNKExta map
    let exta_chunks = extract_exta_chunks(&chunks);

    // Frame folder panel outlines, used when CSP saved no raster for the panel mask or border
    let mut frame_vectors = HashMap::<i64, Vec<FramePanel>>::new();
    let mut unreadable_vectors = HashSet::<i64>::new();
    let graphs: HashMap<i64, Arc<Vec<(f64, f64)>>> = query_table(&conn, &tables, "BrushEffectorGraphData")
        .iter()
        .take(MAX_EFFECTOR_GRAPHS)
        .filter_map(|row| {
            let count = usize::try_from(get_i64(row, &["ControlNumber"], 0)).ok()?;
            let curve = parse_effector_graph(get_bytes(row, &["ControlPoints"])?, count)?;
            Some((get_opt_i64(row, &["MainId"])?, curve))
        })
        .collect();
    let brushes: HashMap<i64, PressureSize> = query_table(&conn, &tables, "BrushStyle")
        .iter()
        .filter_map(|row| {
            let size = PressureSize::parse(get_bytes(row, &["SizeEffector"])?, &graphs)?;
            Some((get_opt_i64(row, &["MainId"])?, size))
        })
        .collect();
    // Speech balloons by the record a layer names in `VectorNormalBalloonIndex` and the id of
    // the one layer it belongs to
    let layer_rows = query_table(&conn, &tables, "Layer");
    let mut named_balloons: HashSet<(i64, i64)> = layer_rows
        .iter()
        .map(|row| (get_i64(row, &["VectorNormalBalloonIndex"], 0), get_i64(row, &["MainId"], -1)))
        .filter(|(record, _)| *record > 0)
        .collect();
    let mut points_left = MAX_BALLOON_POINTS;
    let mut balloons = HashMap::<(i64, i64), Balloon>::new();
    for row in query_table(&conn, &tables, "VectorObjectList") {
        let layer_id = get_i64(&row, &["LayerId"], -1);
        let ext_id = get_str(&row, &["VectorData"], "");
        let record = (get_i64(&row, &["MainId"], -1), layer_id);
        if named_balloons.remove(&record) {
            let payload = exta_chunks.get(&ext_id);
            let balloon = payload.and_then(|p| parse_balloon(p, &brushes, &mut points_left));
            balloons.extend(balloon.map(|b| (record, b)));
        }
        let panels = exta_chunks
            .get(&ext_id)
            .map_or_else(Vec::new, |payload| parse_frame_vector_panels(payload));
        if panels.is_empty() {
            unreadable_vectors.insert(layer_id);
        } else {
            frame_vectors.entry(layer_id).or_default().extend(panels);
        }
    }
    // A layer may have several records: use its panels only if all of them are readable
    frame_vectors.retain(|id, panels| {
        !unreadable_vectors.contains(id)
            && panels.iter().map(|p| p.points.len()).sum::<usize>() <= MAX_FRAME_FOLDER_POINTS
    });

    // 4. Mipmap / MipmapInfo / Offscreen lookup tables
    let mut mipmap_base_info = HashMap::<i64, i64>::new();
    for row in query_table(&conn, &tables, "Mipmap") {
        let id = get_i64(&row, &["MainId"], -1);
        let base_info = get_i64(&row, &["BaseMipmapInfo"], 0);
        if id >= 0 && base_info > 0 {
            mipmap_base_info.insert(id, base_info);
        }
    }

    let mut mipmap_info_by_id = HashMap::<i64, MipmapInfoRecord>::new();
    let mipmap_info_table = if tables.contains("MipmapInfo") {
        Some("MipmapInfo")
    } else if tables.contains("MipmapStoring") {
        Some("MipmapStoring")
    } else {
        None
    };
    if let Some(tname) = mipmap_info_table {
        for row in query_table(&conn, &tables, tname) {
            let main_id = get_i64(&row, &["MainId"], -1);
            if main_id >= 0 {
                mipmap_info_by_id.insert(
                    main_id,
                    MipmapInfoRecord {
                        offscreen_id: get_i64(&row, &["Offscreen"], 0),
                        this_scale: get_f64(&row, &["ThisScale"], 100.0),
                        next_index: get_i64(&row, &["NextIndex"], 0),
                    },
                );
            }
        }
    }

    let mut offscreen_by_id = HashMap::<i64, OffscreenRecord>::new();
    let mut offscreens_by_layer_id = HashMap::<i64, Vec<OffscreenRecord>>::new();
    for row in query_table(&conn, &tables, "Offscreen") {
        let main_id = get_i64(&row, &["MainId"], -1);
        if main_id < 0 {
            continue;
        }
        let layer_id = get_i64(&row, &["LayerId"], -1);
        let rec = OffscreenRecord {
            main_id,
            block_data_id: get_str(&row, &["BlockData"], ""),
            attribute: get_bytes(&row, &["Attribute"]).map(|b| b.to_vec()),
        };
        offscreen_by_id.insert(main_id, rec.clone());
        if layer_id >= 0 {
            offscreens_by_layer_id.entry(layer_id).or_default().push(rec);
        }
    }

    let mut fill_by_layer_id = HashMap::<i64, String>::new();
    for fill_table in ["SolidColor", "FillLayer", "Paper", "Fill"] {
        for row in query_table(&conn, &tables, fill_table) {
            let lid = get_i64(&row, &["LayerId", "MainId"], -1);
            if lid < 0 {
                continue;
            }
            if let (Some(r), Some(g), Some(b)) = (
                get_opt_i64(&row, &["Red", "ColorRed", "FillRed", "R"]),
                get_opt_i64(&row, &["Green", "ColorGreen", "FillGreen", "G"]),
                get_opt_i64(&row, &["Blue", "ColorBlue", "FillBlue", "B"]),
            ) {
                fill_by_layer_id.insert(
                    lid,
                    rgb_to_hex(
                        normalize_color_channel_u64(r.max(0) as u64),
                        normalize_color_channel_u64(g.max(0) as u64),
                        normalize_color_channel_u64(b.max(0) as u64),
                    ),
                );
            }
        }
    }

    // Resolve full-resolution (highest ThisScale: 100.0 in real CSP or 1.0 in unit-scale files)
    // offscreen from a Mipmap linked list, breaking scale ties in favor of offscreens present in Exta.
    let resolve_mipmap_to_offscreen = |mipmap_id: i64| -> Option<OffscreenRecord> {
        if mipmap_id <= 0 {
            return None;
        }
        let mut info_id = *mipmap_base_info.get(&mipmap_id)?;
        let mut best: Option<(f64, bool, OffscreenRecord)> = None;
        let mut seen = HashSet::new();
        while info_id > 0 && seen.insert(info_id) {
            let Some(info) = mipmap_info_by_id.get(&info_id) else {
                break;
            };
            if let Some(off) = offscreen_by_id.get(&info.offscreen_id) {
                let scale = if info.this_scale.is_finite() && info.this_scale > 0.0 {
                    info.this_scale
                } else {
                    0.0
                };
                let has_exta =
                    !off.block_data_id.is_empty() && exta_chunks.contains_key(&off.block_data_id);
                let replace = match &best {
                    None => true,
                    Some((best_scale, best_has_exta, _)) => {
                        if (scale - *best_scale).abs() < 0.001 {
                            has_exta && !*best_has_exta
                        } else {
                            scale > *best_scale
                        }
                    }
                };
                if replace {
                    best = Some((scale, has_exta, off.clone()));
                }
            }
            info_id = info.next_index;
        }
        best.map(|(_, _, off)| off)
    };

    // 5. Layer tree
    let mut layer_row_by_id = HashMap::<i64, &SqlRow>::new();
    let mut referenced_as_special_offscreen = HashSet::<i64>::new();
    for row in &layer_rows {
        let mid = get_i64(row, &["MainId"], -1);
        if mid < 0 {
            continue;
        }
        layer_row_by_id.insert(mid, row);
        let mask_mm = get_i64(row, &["LayerLayerMaskMipmap", "LayerMaskMipmap"], 0);
        if let Some(off) = resolve_mipmap_to_offscreen(mask_mm) {
            referenced_as_special_offscreen.insert(off.main_id);
        }
        let frame_mm = get_i64(row, &["ComicFrameLineMipmap"], 0);
        if let Some(off) = resolve_mipmap_to_offscreen(frame_mm) {
            referenced_as_special_offscreen.insert(off.main_id);
        }
    }

    // If physical CanvasUnit was used and LayerThumbnail was absent, refine ±1 px rounding against
    // the root folder's or Paper layer's full-scale Offscreen.Attribute bitmap dimensions.
    if canvas_unit != 0 && thumb_canvas_dims.is_none() {
        if let Some(rr) = root_folder_id.and_then(|id| layer_row_by_id.get(&id).copied()) {
            let root_mm = get_i64(rr, &["LayerRenderMipmap"], 0);
            if let Some(off) = resolve_mipmap_to_offscreen(root_mm) {
                let a = parse_offscreen_attribute(off.attribute.as_deref(), width, height);
                if a.bitmap_width > 0
                    && a.bitmap_height > 0
                    && (width.abs_diff(a.bitmap_width) <= 8 && height.abs_diff(a.bitmap_height) <= 8
                        || canvas_unit > 5)
                {
                    width = a.bitmap_width;
                    height = a.bitmap_height;
                }
            }
        }
    }

    let max_side = ink_engine::MAX_CANVAS_DIM;
    if width > max_side || height > max_side {
        return Err(format!(
            "The canvas is {width} x {height} px. Ink Studio opens canvases of up to {max_side} px per side."
        ));
    }

    // Collect flattened layer plan in Ink Studio's top-to-bottom stack order first,
    // then decode all raster/mask payloads across layers in parallel!
    #[derive(Clone)]
    struct LayerPlan<'a> {
        id: String,
        name: String,
        is_folder: bool,
        visible: bool,
        opacity: f32,
        blend_mode: String,
        locked: bool,
        alpha_locked: bool,
        clipped: bool,
        collapsed: bool,
        parent_id: Option<String>,
        offset_x: i32,
        offset_y: i32,
        mask_offset_x: i32,
        mask_offset_y: i32,
        mask_enabled: bool,
        mask_linked: bool,
        mask_offscreen: Option<OffscreenRecord>,
        render_offscreen: Option<OffscreenRecord>,
        row: &'a SqlRow,
        /// Set on one layer only when the CSP layer becomes several.
        is_reference: bool,
        is_bottom_most_root: bool,
        is_frame_border_overlay: bool,
        frame_panels: Option<&'a [FramePanel]>,
        frame_origin: (f64, f64),
        /// The panels become native comic frames instead of a raster mask and border.
        native_frames: bool,
        /// The panel interiors replace a CSP mask without usable pixels.
        vector_mask: bool,
        text: Option<CspText>,
        /// Further texts of the layer, with CSP's rendering of them.
        more_texts: Vec<(CspText, Option<OffscreenRecord>)>,
        balloon: Option<&'a Balloon>,
        /// Balloons move with the layer only. Frame panels also move with its mask.
        balloon_origin: (f64, f64),
    }

    let resolve_render_offscreen = |row: &SqlRow, main_id: i64| -> Option<OffscreenRecord> {
        let mm = get_i64(row, &["LayerRenderMipmap"], 0);
        if let Some(o) = resolve_mipmap_to_offscreen(mm) {
            return Some(o);
        }
        let direct = get_i64(row, &["LayerRenderOffscreen"], 0);
        if direct > 0 {
            if let Some(o) = offscreen_by_id.get(&direct) {
                return Some(o.clone());
            }
        }
        let cands = offscreens_by_layer_id.get(&main_id)?;
        let mut best: Option<OffscreenRecord> = None;
        let mut best_area: u64 = 0;
        for c in cands {
            if referenced_as_special_offscreen.contains(&c.main_id)
                || referenced_as_thumbnail_offscreen.contains(&c.main_id)
            {
                continue;
            }
            if c.block_data_id.is_empty() || !exta_chunks.contains_key(&c.block_data_id) {
                continue;
            }
            let a = parse_offscreen_attribute(c.attribute.as_deref(), width, height);
            let area = (a.bitmap_width as u64) * (a.bitmap_height as u64);
            if best.is_none() || area > best_area {
                best_area = area;
                best = Some(c.clone());
            }
        }
        best
    };

    fn collect_children<'a>(
        first_child_id: i64,
        layer_row_by_id: &HashMap<i64, &'a SqlRow>,
        visited: &mut HashSet<i64>,
    ) -> Vec<&'a SqlRow> {
        let mut list = Vec::new();
        let mut cur_id = first_child_id;
        while cur_id > 0 && !visited.contains(&cur_id) && list.len() < MAX_LAYERS {
            let Some(&row) = layer_row_by_id.get(&cur_id) else {
                break;
            };
            visited.insert(cur_id);
            list.push(row);
            cur_id = get_i64(row, &["LayerNextIndex"], 0);
        }
        list
    }

    let mut plans: Vec<LayerPlan<'_>> = Vec::new();
    let mut seq: usize = 0;

    #[allow(clippy::too_many_arguments)]
    fn emit_plan<'a>(
        row: &'a SqlRow,
        parent_id: Option<String>,
        visited: &mut HashSet<i64>,
        depth: usize,
        is_bottom_most_root: bool,
        parent_ox: f64,
        parent_oy: f64,
        seq: &mut usize,
        plans: &mut Vec<LayerPlan<'a>>,
        layer_row_by_id: &HashMap<i64, &'a SqlRow>,
        exta_chunks: &HashMap<String, &'a [u8]>,
        frame_vectors: &'a HashMap<i64, Vec<FramePanel>>,
        balloons: &'a HashMap<(i64, i64), Balloon>,
        offscreen_by_id: &HashMap<i64, OffscreenRecord>,
        resolve_render: &dyn Fn(&SqlRow, i64) -> Option<OffscreenRecord>,
        resolve_mipmap: &dyn Fn(i64) -> Option<OffscreenRecord>,
    ) {
        if depth > MAX_FOLDER_DEPTH || plans.len() >= MAX_LAYERS {
            return;
        }
        if is_csp_correction_layer(row) {
            // Layers clipped to it must not end up clipped to the layer below it. They are hidden
            // together with it.
            if get_i64(row, &["LayerClip"], 0) == 0 {
                let siblings = plans.iter_mut().rev().filter(|p| p.parent_id == parent_id);
                // The border of a frame folder is never clipped and comes right after its folder
                for p in siblings.take_while(|p| p.clipped || p.is_frame_border_overlay) {
                    p.clipped = false;
                    p.visible &= is_csp_layer_visible(row);
                }
            }
            return;
        }
        let main_id = get_i64(row, &["MainId"], (*seq + 1) as i64);
        let name = get_str(row, &["LayerName"], &format!("Layer {}", main_id));
        let layer_folder = get_opt_i64(row, &["LayerFolder"]);
        let first_child_id = get_i64(row, &["LayerFirstChildIndex"], 0);
        let layer_type = get_i64(row, &["LayerType"], 1);
        let composite_val = get_i64(row, &["LayerComposite"], 0);
        let raw_opacity = get_f64(row, &["LayerOpacity"], 256.0);
        let vis_val = get_i64(row, &["LayerVisibility"], 1);
        let lock_val = get_i64(row, &["LayerLock"], 0);
        let clip_val = get_i64(row, &["LayerClip"], 0);
        let layer_select = get_opt_i64(row, &["LayerSelect"]);
        let masking_val = get_opt_i64(row, &["LayerMasking"]);

        let base_ox = parent_ox + get_f64(row, &["LayerOffsetX", "LayerMoveOffsetX"], 0.0);
        let base_oy = parent_oy + get_f64(row, &["LayerOffsetY", "LayerMoveOffsetY"], 0.0);
        let offset_x = (base_ox
            + get_f64(
                row,
                &["LayerRenderOffscrOffsetX", "LayerRenderOffsetX"],
                0.0,
            ))
        .round() as i32;
        let offset_y = (base_oy
            + get_f64(
                row,
                &["LayerRenderOffscrOffsetY", "LayerRenderOffsetY"],
                0.0,
            ))
        .round() as i32;
        // CSP moves the panels of a frame folder together with its mask
        let frame_origin = (
            base_ox + get_f64(row, &["LayerMaskOffsetX"], 0.0),
            base_oy + get_f64(row, &["LayerMaskOffsetY"], 0.0),
        );
        let mask_offset_x = (frame_origin.0
            + get_f64(row, &["LayerMaskOffscrOffsetX"], 0.0))
        .round() as i32;
        let mask_offset_y = (frame_origin.1
            + get_f64(row, &["LayerMaskOffscrOffsetY"], 0.0))
        .round() as i32;

        // Text layers take their initial pixels from CSP's own rendering of the text box
        let balloon = balloons.get(&(get_i64(row, &["VectorNormalBalloonIndex"], 0), main_id));
        // Each rendering belongs to one text, so a damaged file cannot have it decoded many times
        let mut used_images = HashSet::new();
        let mut texts = parse_csp_text_layer(row).into_iter().map(|mut t| {
            let (cx, cy) = balloon.map_or((0.0, 0.0), |b| b.text_origin(t.balloon));
            t.left = t.left.saturating_add((base_ox + cx).round() as i32);
            t.top = t.top.saturating_add((base_oy + cy).round() as i32);
            let image = t
                .image_offscreen
                .and_then(|id| offscreen_by_id.get(&id))
                .filter(|o| exta_chunks.contains_key(&o.block_data_id))
                .filter(|o| used_images.insert(o.block_data_id.clone()));
            (t, image.cloned())
        });
        let (text, text_image) = texts.next().unzip();
        // The Story Information layer is not drawn: its page number and author are not needed
        let more_texts: Vec<_> = texts.filter(|_| layer_type != 800).collect();
        let (render_offscreen, offset_x, offset_y) = match (&text, text_image.flatten()) {
            (Some(t), Some(img)) => {
                let (x, y) = t.image_origin();
                (Some(img), x, y)
            }
            // The rendering found for the layer can be the one of another text
            (Some(t), None) if !more_texts.is_empty() => (None, t.left, t.top),
            _ => (resolve_render(row, main_id), offset_x, offset_y),
        };
        let comic_frame_mm = get_i64(row, &["ComicFrameLineMipmap"], 0);
        let comic_frame_offscreen = resolve_mipmap(comic_frame_mm).filter(|off| {
            !off.block_data_id.is_empty()
                && block_data_has_pixels(exta_chunks, &off.block_data_id)
        });
        let is_folder = layer_folder.map_or(false, |v| v != 0)
            || first_child_id > 0
            || comic_frame_mm > 0
            || (layer_folder.is_none()
                && layer_type == 0
                && render_offscreen.is_none()
                && text.is_none()
                && balloon.is_none());

        let blend_mode = map_csp_blend_mode(composite_val).to_string();
        let opacity = (raw_opacity / 256.0).clamp(0.0, 1.0) as f32;
        // CSP does not draw the Story Information layer (type 800) on the page
        let visible = (vis_val & 1) != 0 && layer_type != 800;
        let locked = (lock_val & 1) != 0;
        let alpha_locked = (lock_val & 16) != 0
            || get_i64(row, &["LayerLockTransparentPixel", "LayerAlphaLock"], 0) != 0;
        let clipped = clip_val != 0;
        let collapsed = layer_folder.map_or(false, |v| (v & 16) != 0);

        let mask_mm = get_i64(row, &["LayerLayerMaskMipmap", "LayerMaskMipmap"], 0);
        let mask_offscreen = resolve_mipmap(mask_mm);
        // Without a mask record the art is not masked: neither a raster mask nor native frames clip
        let mask_enabled = mask_offscreen.is_some() && {
            let vis_has_mask_bit = (vis_val & 2) != 0;
            let masking_enabled_bit = masking_val.map_or(false, |m| (m & 1) != 0 || (m & 32) != 0);
            if vis_has_mask_bit || masking_enabled_bit {
                true
            } else if comic_frame_mm > 0 {
                // Frame border folders mask their contents unless explicitly disabled
                !masking_val.map_or(false, |m| (m & 2) != 0 && (m & 1) == 0)
            } else {
                !row.contains_key("LayerVisibility") && !row.contains_key("LayerMasking")
            }
        };
        let mask_linked = layer_select.map_or(true, |v| (v & 256) != 0);
        let frame_panels = if comic_frame_mm > 0 {
            frame_vectors.get(&main_id).map(Vec::as_slice)
        } else {
            None
        };
        // CSP rasters can hold more than the panel polygons (break-out art, curves), so native
        // frames are built only when the file has neither a mask nor a border raster to keep.
        let has_mask_raster = mask_offscreen.as_ref().is_some_and(|off| {
            block_data_has_pixels(exta_chunks, &off.block_data_id)
                || offscreen_mask_default(&parse_offscreen_attribute(
                    off.attribute.as_deref(),
                    1,
                    1,
                )) != 0
        });
        let native_frames = comic_frame_offscreen.is_none()
            && !has_mask_raster
            && frame_panels.is_some_and(|panels| {
                panels.len() <= MAX_NATIVE_FRAMES
                    && panels.iter().all(|p| p.points.len() <= MAX_NATIVE_FRAME_POINTS)
            });
        let vector_mask = !native_frames
            && !has_mask_raster
            && frame_panels.is_some()
            && mask_offscreen.is_some();

        // Emit rasterized Comic Frame Border lines immediately ABOVE the frame folder so borders
        // render crisply on top of panel artwork without being clipped by the folder's inner mask.
        // Without any raster, the border is stroked from the panel vectors. A mask without a border
        // raster gets none, since the border may be turned off in CSP.
        // Native frame folders draw their own borders.
        if is_folder && !native_frames {
            if comic_frame_offscreen.is_some() || (frame_panels.is_some() && !has_mask_raster) {
                *seq += 1;
                plans.push(LayerPlan {
                    id: format!("csp-frame-border-{}-{}", main_id, *seq),
                    name: format!("{} (Border)", name),
                    is_folder: false,
                    visible,
                    opacity,
                    blend_mode: if blend_mode == "pass-through" {
                        "normal".to_string()
                    } else {
                        blend_mode.clone()
                    },
                    locked,
                    alpha_locked: false,
                    clipped: false,
                    collapsed: false,
                    parent_id: parent_id.clone(),
                    offset_x: base_ox.round() as i32,
                    offset_y: base_oy.round() as i32,
                    mask_offset_x: 0,
                    mask_offset_y: 0,
                    mask_enabled: false,
                    mask_linked: true,
                    mask_offscreen: None,
                    frame_panels: if comic_frame_offscreen.is_some() { None } else { frame_panels },
                    render_offscreen: comic_frame_offscreen,
                    row,
                    is_reference: false,
                    is_bottom_most_root: false,
                    is_frame_border_overlay: true,
                    frame_origin,
                    native_frames: false,
                    vector_mask: false,
                    text: None,
                    more_texts: Vec::new(),
                    balloon: None,
                    balloon_origin: (0.0, 0.0),
                });
            }
        }

        *seq += 1;
        let id = format!(
            "csp-{}-{}-{}",
            if is_folder { "folder" } else { "layer" },
            main_id,
            *seq
        );

        let plan = LayerPlan {
            id: id.clone(),
            name,
            is_folder,
            visible,
            opacity,
            blend_mode,
            locked,
            alpha_locked,
            clipped,
            collapsed,
            parent_id,
            offset_x,
            offset_y,
            mask_offset_x,
            mask_offset_y,
            mask_enabled,
            mask_linked,
            mask_offscreen: mask_offscreen.filter(|_| !native_frames && !vector_mask),
            render_offscreen,
            row,
            is_reference: get_i64(row, &["ReferLayer"], 0) != 0,
            is_bottom_most_root,
            is_frame_border_overlay: false,
            frame_panels,
            frame_origin,
            native_frames,
            vector_mask,
            text,
            more_texts,
            balloon,
            balloon_origin: (base_ox, base_oy),
        };
        plans.push(plan);

        if is_folder && first_child_id > 0 {
            let children = collect_children(first_child_id, layer_row_by_id, visited);
            for child in children.into_iter().rev() {
                emit_plan(
                    child,
                    Some(id.clone()),
                    visited,
                    depth + 1,
                    false,
                    base_ox,
                    base_oy,
                    seq,
                    plans,
                    layer_row_by_id,
                    exta_chunks,
                    frame_vectors,
                    balloons,
                    offscreen_by_id,
                    resolve_render,
                    resolve_mipmap,
                );
            }
        }
    }

    let mut visited = HashSet::new();
    let mut root_row: Option<&SqlRow> = root_folder_id.and_then(|id| layer_row_by_id.get(&id).copied());
    if root_row.is_none() {
        let mut referenced = HashSet::new();
        for r in &layer_rows {
            let nxt = get_i64(r, &["LayerNextIndex"], 0);
            let ch = get_i64(r, &["LayerFirstChildIndex"], 0);
            if nxt > 0 {
                referenced.insert(nxt);
            }
            if ch > 0 {
                referenced.insert(ch);
            }
        }
        for r in &layer_rows {
            let id = get_i64(r, &["MainId"], -1);
            let ch = get_i64(r, &["LayerFirstChildIndex"], 0);
            if id >= 0 && ch > 0 && !referenced.contains(&id) {
                root_row = Some(r);
                break;
            }
        }
    }

    if let Some(rr) = root_row {
        let r_mid = get_i64(rr, &["MainId"], -1);
        if r_mid >= 0 {
            visited.insert(r_mid);
        }
        let r_ox = get_f64(rr, &["LayerOffsetX", "LayerMoveOffsetX"], 0.0);
        let r_oy = get_f64(rr, &["LayerOffsetY", "LayerMoveOffsetY"], 0.0);
        let first_child = get_i64(rr, &["LayerFirstChildIndex"], 0);
        if first_child > 0 {
            let top_level = collect_children(first_child, &layer_row_by_id, &mut visited);
            let len = top_level.len();
            for i in (0..len).rev() {
                emit_plan(
                    top_level[i],
                    None,
                    &mut visited,
                    0,
                    i == 0,
                    r_ox,
                    r_oy,
                    &mut seq,
                    &mut plans,
                    &layer_row_by_id,
                    &exta_chunks,
                    &frame_vectors,
                    &balloons,
                    &offscreen_by_id,
                    &resolve_render_offscreen,
                    &resolve_mipmap_to_offscreen,
                );
            }
        }
    }

    if plans.is_empty() && !layer_rows.is_empty() {
        for i in (0..layer_rows.len()).rev() {
            let row = &layer_rows[i];
            let mid = get_i64(row, &["MainId"], -1);
            if root_folder_id == Some(mid) {
                continue;
            }
            emit_plan(
                row,
                None,
                &mut visited,
                0,
                i == 0,
                0.0,
                0.0,
                &mut seq,
                &mut plans,
                &layer_row_by_id,
                &exta_chunks,
                &frame_vectors,
                &balloons,
                &offscreen_by_id,
                &resolve_render_offscreen,
                &resolve_mipmap_to_offscreen,
            );
        }
    }

    // A damaged file could ask for far more balloon paint or memory than the canvas needs.
    // Balloons that are unreadable or beyond the limits are left out: a text stays a plain text layer.
    static NO_BALLOON: Balloon = Balloon { shapes: Vec::new(), centers: Vec::new() };
    let canvas = f64::from(width) * f64::from(height);
    let mut paint_left = MAX_BALLOON_PAINT * canvas.max(MIN_BALLOON_PAINT_CANVAS);
    let mut tiles_left = MAX_BALLOON_TILES;
    for plan in &mut plans {
        // Folders have no pixels for a balloon
        plan.balloon = plan.balloon.filter(|_| !plan.is_folder || plan.text.is_some());
        let Some(balloon) = plan.balloon else {
            continue;
        };
        let paint = balloon.paint(plan.balloon_origin, width, height);
        let tiles = balloon.tile_count(plan.balloon_origin, width, height);
        let fits = !balloon.shapes.is_empty() && tiles <= tiles_left;
        match paint.filter(|&p| fits && p <= paint_left) {
            Some(paint) => {
                paint_left -= paint;
                tiles_left -= tiles;
            }
            None => plan.balloon = plan.text.is_none().then_some(&NO_BALLOON),
        }
    }

    // A text with a balloon or with more texts becomes a folder with a layer for each
    let mut more_texts_left = MAX_LAYERS.saturating_sub(plans.len());
    let plans: Vec<LayerPlan<'_>> = plans
        .into_iter()
        .flat_map(|mut plan| {
            let mut more_texts = std::mem::take(&mut plan.more_texts);
            more_texts.truncate(more_texts_left);
            more_texts_left -= more_texts.len();
            if plan.text.is_none() || (plan.balloon.is_none() && more_texts.is_empty()) {
                vec![plan]
            } else {
                // The folder stands for the CSP layer: it blends, clips and masks them as one
                let part = |kind: &str| LayerPlan {
                    name: format!("{} ({kind})", plan.name),
                    parent_id: Some(plan.id.clone()),
                    is_folder: false,
                    native_frames: false,
                    frame_panels: None,
                    visible: true,
                    opacity: 1.0,
                    blend_mode: "normal".to_string(),
                    clipped: false,
                    mask_offscreen: None,
                    is_reference: false,
                    is_bottom_most_root: false,
                    ..plan.clone()
                };
                let text = LayerPlan { balloon: None, id: format!("{}-text", plan.id), ..part("Text") };
                let others = more_texts.into_iter().enumerate().map(|(i, (t, image))| LayerPlan {
                    id: format!("{}-text-{}", plan.id, i + 2),
                    offset_x: t.image_origin().0,
                    offset_y: t.image_origin().1,
                    text: Some(t),
                    balloon: None,
                    render_offscreen: image,
                    ..part(&format!("Text {}", i + 2))
                });
                let mut parts = vec![text];
                parts.extend(others);
                parts.extend(plan.balloon.is_some().then(|| LayerPlan {
                    id: format!("{}-balloon", plan.id),
                    text: None,
                    render_offscreen: None,
                    ..part("Balloon")
                }));
                let folder = LayerPlan {
                    is_folder: true,
                    collapsed: true,
                    text: None,
                    balloon: None,
                    render_offscreen: None,
                    ..plan
                };
                parts.insert(0, folder);
                parts
            }
        })
        .collect();

    // 6. Parallel decode of every layer's tiles and masks via Rayon
    let doc_w_i32 = width as i32;
    let doc_h_i32 = height as i32;

    let assembled: Vec<AssembledLayer> = plans
        .into_par_iter()
        .map(|plan| {
            // Decode mask if present, or fill it from the panel vectors
            let vector_mask = plan.frame_panels.filter(|_| plan.vector_mask).map(|panels| {
                let (ox, oy) = plan.frame_origin;
                let mut gray = vec![0u8; (width as usize) * (height as usize)];
                fill_frame_panels_into_mask(panels, ox, oy, &mut gray, width, height);
                RawMask {
                    enabled: plan.mask_enabled,
                    linked: plan.mask_linked,
                    default_color: 0,
                    left: 0,
                    top: 0,
                    width,
                    height,
                    gray,
                }
            });
            let mask = vector_mask.or_else(|| plan.mask_offscreen.as_ref().map(|mo| {
                let attr = parse_offscreen_attribute(mo.attribute.as_deref(), width, height);
                let default_val = offscreen_mask_default(&attr);
                let mut gray = vec![default_val; (width as usize) * (height as usize)];

                if let Some(&payload) = exta_chunks.get(&mo.block_data_id) {
                    let expected = (attr.block_grid_width as usize)
                        .saturating_mul(attr.block_grid_height as usize);
                    let blocks = parse_block_data_payload_parallel(payload, expected);
                    let gw = attr.block_grid_width.max(1) as usize;
                    for (bidx, raw) in blocks {
                        let Some(mask_tile) = decode_csp_tile_to_mask(&raw) else {
                            continue;
                        };
                        let col = (bidx % gw) as i32;
                        let row_i = (bidx / gw) as i32;
                        let tile_dx = col * TILE_SIZE as i32 + plan.mask_offset_x;
                        let tile_dy = row_i * TILE_SIZE as i32 + plan.mask_offset_y;

                        let x0 = (-tile_dx).max(0);
                        let y0 = (-tile_dy).max(0);
                        let x1 = (TILE_SIZE as i32)
                            .min(doc_w_i32 - tile_dx)
                            .min(attr.bitmap_width as i32 - col * TILE_SIZE as i32);
                        let y1 = (TILE_SIZE as i32)
                            .min(doc_h_i32 - tile_dy)
                            .min(attr.bitmap_height as i32 - row_i * TILE_SIZE as i32);
                        if x0 >= x1 || y0 >= y1 {
                            continue;
                        }
                        for sy in y0..y1 {
                            let dy = (tile_dy + sy) as usize;
                            let src_row = (sy as usize) * TILE_SIZE;
                            let dst_row = dy * (width as usize);
                            let s0 = src_row + x0 as usize;
                            let s1 = src_row + x1 as usize;
                            let d0 = dst_row + (tile_dx + x0) as usize;
                            gray[d0..d0 + (s1 - s0)].copy_from_slice(&mask_tile[s0..s1]);
                        }
                    }
                }

                RawMask {
                    enabled: plan.mask_enabled,
                    linked: plan.mask_linked,
                    default_color: default_val,
                    left: 0,
                    top: 0,
                    width,
                    height,
                    gray,
                }
            }));

            if plan.is_folder {
                let comic_frames = plan
                    .frame_panels
                    .filter(|_| plan.native_frames)
                    .map(|p| {
                        // As with a raster mask, only an enabled CSP mask clips
                        frame_panels_to_comic_frames(
                            p,
                            &plan.id,
                            plan.frame_origin,
                            dpi,
                            plan.mask_enabled,
                            get_i64(
                                plan.row,
                                &["ComicFrameColorTypeIndex", "LayerColorTypeIndex"],
                                0,
                            ),
                        )
                    });
                return AssembledLayer {
                    layer_type: if comic_frames.is_some() {
                        "frame-folder"
                    } else {
                        "folder"
                    }
                    .to_string(),
                    comic_frames,
                    id: plan.id,
                    name: plan.name,
                    visible: plan.visible,
                    opacity: plan.opacity,
                    blend_mode: plan.blend_mode,
                    locked: plan.locked,
                    alpha_locked: plan.alpha_locked,
                    clipped: plan.clipped,
                    collapsed: plan.collapsed,
                    parent_id: plan.parent_id,
                    solid_fill_hex: None,
                    expression_color: None,
                    mono_express_black: None,
                    mono_express_white: None,
                    layer_color_enabled: None,
                    layer_color: None,
                    layer_sub_color: None,
                    tiles: Vec::new(),
                    mask,
                    text_data: None,
                    tone: None,
                    color_label: csp_color_label(plan.row),
                    is_reference: plan.is_reference,
                };
            }

            let attr = plan
                .render_offscreen
                .as_ref()
                .map(|ro| parse_offscreen_attribute(ro.attribute.as_deref(), width, height));

            // Read CSP expression color & black/white ink flags
            let color_type_idx = if plan.is_frame_border_overlay {
                get_opt_i64(plan.row, &["ComicFrameColorTypeIndex", "LayerColorTypeIndex"])
            } else {
                get_opt_i64(plan.row, &["LayerColorTypeIndex"])
            };
            let black_checked_opt = if plan.is_frame_border_overlay {
                get_opt_i64(
                    plan.row,
                    &["ComicFrameColorTypeBlackChecked", "LayerColorTypeBlackChecked"],
                )
            } else {
                get_opt_i64(plan.row, &["LayerColorTypeBlackChecked"])
            };
            let white_checked_opt = if plan.is_frame_border_overlay {
                get_opt_i64(
                    plan.row,
                    &["ComicFrameColorTypeWhiteChecked", "LayerColorTypeWhiteChecked"],
                )
            } else {
                get_opt_i64(plan.row, &["LayerColorTypeWhiteChecked"])
            };
            let express_black = black_checked_opt.map_or(true, |v| v != 0);
            let express_white = white_checked_opt.map_or(true, |v| v != 0);
            let is_bw_expr = matches!(color_type_idx, Some(1 | 2));
            let single_plane_ink_white = if black_checked_opt.is_some() || white_checked_opt.is_some() {
                express_white && !express_black
            } else {
                attr.as_ref().map_or(false, |a| a.default_fill == 1)
            };
            let decode_opts = CspTileDecodeOpts {
                single_plane_ink_white,
                express_black,
                express_white,
                apply_bw_filter: is_bw_expr
                    && (black_checked_opt.is_some() || white_checked_opt.is_some()),
            };

            let mut tile_map: HashMap<(i32, i32), Vec<u8>> = HashMap::new();
            if let (Some(ro), Some(a)) = (&plan.render_offscreen, &attr) {
                if let Some(&payload) = exta_chunks.get(&ro.block_data_id) {
                    let expected =
                        (a.block_grid_width as usize).saturating_mul(a.block_grid_height as usize);
                    let blocks = parse_block_data_payload_parallel(payload, expected);
                    let gw = a.block_grid_width.max(1) as usize;
                    let valid_right = doc_w_i32.min(plan.offset_x + a.bitmap_width as i32);
                    let valid_bottom = doc_h_i32.min(plan.offset_y + a.bitmap_height as i32);

                    let mut populated_indices: HashSet<usize> = HashSet::new();
                    if a.init_do_initialize && a.init_alpha > 0 {
                        for (bidx, _) in &blocks {
                            populated_indices.insert(*bidx);
                        }
                    }

                    // Decode tiles in parallel
                    let decoded_tiles: Vec<(usize, Vec<u8>)> = blocks
                        .into_par_iter()
                        .filter_map(|(bidx, raw)| {
                            decode_csp_tile_to_rgba_with_opts(&raw, decode_opts)
                                .map(|rgba| (bidx, rgba))
                        })
                        .collect();

                    for (bidx, rgba) in decoded_tiles {
                        let col = (bidx % gw) as i32;
                        let row_i = (bidx / gw) as i32;
                        let tile_dx = col * TILE_SIZE as i32 + plan.offset_x;
                        let tile_dy = row_i * TILE_SIZE as i32 + plan.offset_y;
                        blit_offset_tile_into_map(
                            &mut tile_map,
                            &rgba,
                            tile_dx,
                            tile_dy,
                            valid_right,
                            valid_bottom,
                        );
                    }

                    // If this layer has non-transparent InitColor and only some blocks were written,
                    // fill the remaining untouched blocks with the layer's initialized color.
                    if a.init_do_initialize && a.init_alpha > 0 && !populated_indices.is_empty() {
                        let ic = a.init_color.unwrap_or([255, 255, 255, a.init_alpha]);
                        let mut solid_tile = vec![0u8; BYTES_32BIT];
                        for px in solid_tile.chunks_exact_mut(4) {
                            px.copy_from_slice(&ic);
                        }
                        let cap_expected = expected.min(MAX_BLOCKS_PER_LAYER);
                        for bidx in 0..cap_expected {
                            if populated_indices.contains(&bidx) {
                                continue;
                            }
                            let col = (bidx % gw) as i32;
                            let row_i = (bidx / gw) as i32;
                            let tile_dx = col * TILE_SIZE as i32 + plan.offset_x;
                            let tile_dy = row_i * TILE_SIZE as i32 + plan.offset_y;
                            blit_offset_tile_into_map(
                                &mut tile_map,
                                &solid_tile,
                                tile_dx,
                                tile_dy,
                                valid_right,
                                valid_bottom,
                            );
                        }
                    }
                }
            }

            if plan.is_frame_border_overlay {
                if let Some(panels) = plan.frame_panels {
                    let (ox, oy) = plan.frame_origin;
                    stroke_frame_panels_into_tiles(panels, ox, oy, width, height, &mut tile_map);
                }
            }

            if let Some(balloon) = plan.balloon {
                draw_balloon_into_tiles(balloon, plan.balloon_origin, width, height, &mut tile_map);
            }

            let tiles: Vec<RawTile> = tile_map
                .into_iter()
                .map(|((tx, ty), rgba)| RawTile { tx, ty, rgba })
                .collect();

            let solid_fill_hex = if tiles.is_empty()
                && plan.balloon.is_none()
                && !plan.is_frame_border_overlay
                && plan.text.is_none()
            {
                extract_solid_fill_color(
                    plan.row,
                    attr.as_ref(),
                    &fill_by_layer_id,
                    plan.is_bottom_most_root,
                )
            } else {
                None
            };

            let is_solid_fill = solid_fill_hex.is_some() && tiles.is_empty();
            let expression_color = if is_solid_fill {
                None
            } else {
                match color_type_idx {
                    Some(1) => Some("gray".to_string()),
                    Some(2) => Some("monochrome".to_string()),
                    _ => None,
                }
            };
            let (mono_express_black, mono_express_white) =
                if expression_color.as_deref() == Some("monochrome") {
                    (Some(express_black), Some(express_white))
                } else {
                    (None, None)
                };

            let draw_color_tint = !is_solid_fill
                && !is_csp_fill_or_paper_layer(plan.row, attr.as_ref())
                && get_i64(plan.row, &["DrawColorEnable"], 0) != 0;
            let (layer_color_enabled, layer_color, layer_sub_color) = if draw_color_tint {
                (
                    Some(true),
                    extract_draw_color_main_hex(plan.row),
                    extract_draw_color_sub_hex(plan.row).or_else(|| Some("#ffffff".to_string())),
                )
            } else {
                (None, None, None)
            };

            AssembledLayer {
                // A balloon is no artwork: as a vector layer without strokes it is not merged into,
                // drawn on or picked as the layer to work on
                layer_type: match (&plan.text, plan.balloon) {
                    (Some(_), _) => "text",
                    (None, Some(_)) => "vector",
                    (None, None) => "raster",
                }
                .to_string(),
                tone: parse_csp_layer_tone(plan.row, dpi).filter(|_| !plan.is_frame_border_overlay),
                color_label: csp_color_label(plan.row),
                is_reference: plan.is_reference,
                text_data: plan.text.as_ref().map(|t| csp_text_to_text_data(t, dpi)),
                id: plan.id,
                name: plan.name,
                visible: plan.visible,
                opacity: plan.opacity,
                blend_mode: plan.blend_mode,
                locked: plan.locked,
                alpha_locked: plan.alpha_locked,
                clipped: plan.clipped,
                collapsed: false,
                parent_id: plan.parent_id,
                solid_fill_hex,
                expression_color,
                mono_express_black,
                mono_express_white,
                layer_color_enabled,
                layer_color,
                layer_sub_color,
                tiles,
                mask,
                comic_frames: None,
            }
        })
        .collect();

    let skipped_correction_layers = layer_rows
        .iter()
        .filter(|row| is_csp_correction_layer(row) && is_csp_layer_visible(row))
        .count();
    let document = crate::doc_wire::ParsedDocumentAssembled {
        width,
        height,
        dpi,
        color_mode: "color".to_string(),
        preview,
        layers: assembled,
    };
    Ok((document, skipped_correction_layers))
}

/// Parses a `.clip` / `.csp` / `.lip` file buffer natively using bundled rusqlite + flate2 + rayon,
/// returning the compact `INKD` binary wire frame with LZ4-compressed 256x256 tiles.
pub fn parse_clip_to_binary(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let parsed = parse_clip_assembled(bytes)?;
    pack_parsed_document(
        parsed.width,
        parsed.height,
        parsed.dpi,
        &parsed.color_mode,
        parsed.preview,
        parsed.layers,
    )
}

// ---------------------------------------------------------------------------
// Native .sut SQLite + MaterialFile TAR/.layer extractor
// ---------------------------------------------------------------------------

const PNG_SIG: &[u8; 8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

fn crc32_table() -> &'static [u32; 256] {
    static TABLE: std::sync::LazyLock<[u32; 256]> = std::sync::LazyLock::new(|| {
        let mut table = [0u32; 256];
        for (i, slot) in table.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                if (c & 1) != 0 {
                    c = 0xedb8_8320 ^ (c >> 1);
                } else {
                    c >>= 1;
                }
            }
            *slot = c;
        }
        table
    });
    &TABLE
}

fn crc32_update(mut crc: u32, data: &[u8]) -> u32 {
    let table = crc32_table();
    for &b in data {
        crc = table[((crc ^ (b as u32)) & 0xff) as usize] ^ (crc >> 8);
    }
    crc
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) -> Result<(), String> {
    let len = u32::try_from(data.len()).map_err(|_| "PNG chunk exceeds 4 GB".to_string())?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = !crc32_update(crc32_update(!0u32, chunk_type), data);
    out.extend_from_slice(&crc.to_be_bytes());
    Ok(())
}

/// Pure safe Rust lossless RGBA8 PNG encoder using PNG Sub row filtering + flate2 zlib.
fn encode_rgba8_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 || width > MAX_MATERIAL_DIM || height > MAX_MATERIAL_DIM {
        return Err(format!("Invalid PNG material dimensions: {}x{}", width, height));
    }
    let row_bytes = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| "PNG row stride overflow".to_string())?;
    let expected = row_bytes
        .checked_mul(height as usize)
        .ok_or_else(|| "PNG buffer size overflow".to_string())?;
    if expected > MAX_MATERIAL_RGBA_BYTES || rgba.len() != expected {
        return Err("PNG RGBA buffer length mismatch or exceeds safety ceiling".to_string());
    }

    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    let mut filtered_row = vec![0u8; 1 + row_bytes];
    filtered_row[0] = 1; // PNG Sub filter (bpp = 4)
    for y in 0..(height as usize) {
        let src = &rgba[y * row_bytes..(y + 1) * row_bytes];
        for x in 0..row_bytes {
            let left = if x >= 4 { src[x - 4] } else { 0 };
            filtered_row[1 + x] = src[x].wrapping_sub(left);
        }
        enc.write_all(&filtered_row)
            .map_err(|e| format!("Failed to zlib-compress PNG scanline: {}", e))?;
    }
    let idat = enc
        .finish()
        .map_err(|e| format!("Failed to finalize PNG zlib stream: {}", e))?;

    let mut out = Vec::with_capacity(64 + idat.len());
    out.extend_from_slice(PNG_SIG);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type RGBA
    ihdr[10] = 0; // compression method
    ihdr[11] = 0; // filter method
    ihdr[12] = 0; // interlace none
    write_png_chunk(&mut out, b"IHDR", &ihdr)?;
    write_png_chunk(&mut out, b"IDAT", &idat)?;
    write_png_chunk(&mut out, b"IEND", &[])?;
    Ok(out)
}

fn parse_png_dimensions(buf: &[u8]) -> Option<(u32, u32)> {
    if buf.len() < 24 || buf.len() > MAX_PNG_BYTES {
        return None;
    }
    if &buf[0..8] != PNG_SIG || &buf[12..16] != b"IHDR" {
        return None;
    }
    let w = read_u32_be(buf, 16)?;
    let h = read_u32_be(buf, 20)?;
    if w == 0 || h == 0 || w > MAX_CANVAS_DIM || h > MAX_CANVAS_DIM {
        return None;
    }
    Some((w, h))
}

fn png_paeth_predictor(a: u8, b: u8, c: u8) -> u8 {
    let ai = a as i32;
    let bi = b as i32;
    let ci = c as i32;
    let p = ai + bi - ci;
    let pa = (p - ai).abs();
    let pb = (p - bi).abs();
    let pc = (p - ci).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// Decodes standard non-interlaced 8-bit PNG (color types 0, 2, 4, 6) into RGBA8 to inspect
/// expression color ("color" vs "gray") and dual-tone sub-color semantics on thumbnail fallbacks.
fn decode_png_rgba8(buf: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let (w, h) = parse_png_dimensions(buf)?;
    if buf.len() < 33 || w > MAX_MATERIAL_DIM || h > MAX_MATERIAL_DIM {
        return None;
    }
    let bit_depth = buf[24];
    let color_type = buf[25];
    let compression = buf[26];
    let filter_method = buf[27];
    let interlace = buf[28];
    if bit_depth != 8 || compression != 0 || filter_method != 0 || interlace != 0 {
        return None;
    }
    let bpp: usize = match color_type {
        0 => 1, // Gray
        2 => 3, // RGB
        4 => 2, // Gray + Alpha
        6 => 4, // RGBA
        _ => return None,
    };

    let mut idat = Vec::new();
    let mut off = 8usize;
    while off + 12 <= buf.len() {
        let len = read_u32_be(buf, off)? as usize;
        let data_end = off.checked_add(8)?.checked_add(len)?;
        if data_end.checked_add(4)? > buf.len() {
            return None;
        }
        let ctype = &buf[off + 4..off + 8];
        if ctype == b"IDAT" {
            idat.extend_from_slice(&buf[off + 8..data_end]);
        }
        off = data_end + 4;
        if ctype == b"IEND" {
            break;
        }
    }
    if idat.is_empty() {
        return None;
    }

    let stride = (w as usize).checked_mul(bpp)?;
    let expected_raw = (h as usize).checked_mul(stride.checked_add(1)?)?;
    if expected_raw == 0 || expected_raw > MAX_MATERIAL_RGBA_BYTES {
        return None;
    }
    let raw = safe_unzlib(&idat, expected_raw)?;
    if raw.len() != expected_raw {
        return None;
    }

    let rgba_len = (w as usize).checked_mul(h as usize)?.checked_mul(4)?;
    if rgba_len > MAX_MATERIAL_RGBA_BYTES {
        return None;
    }
    let mut prev_row = vec![0u8; stride];
    let mut cur_row = vec![0u8; stride];
    let mut rgba = vec![0u8; rgba_len];

    for y in 0..(h as usize) {
        let row_in = &raw[y * (stride + 1)..(y + 1) * (stride + 1)];
        let ftype = row_in[0];
        let src = &row_in[1..];
        match ftype {
            0 => cur_row.copy_from_slice(src),
            1 => {
                for i in 0..stride {
                    let left = if i >= bpp { cur_row[i - bpp] } else { 0 };
                    cur_row[i] = src[i].wrapping_add(left);
                }
            }
            2 => {
                for i in 0..stride {
                    cur_row[i] = src[i].wrapping_add(prev_row[i]);
                }
            }
            3 => {
                for i in 0..stride {
                    let left = if i >= bpp { cur_row[i - bpp] as u16 } else { 0 };
                    let up = prev_row[i] as u16;
                    cur_row[i] = src[i].wrapping_add(((left + up) >> 1) as u8);
                }
            }
            4 => {
                for i in 0..stride {
                    let left = if i >= bpp { cur_row[i - bpp] } else { 0 };
                    let up = prev_row[i];
                    let ul = if i >= bpp { prev_row[i - bpp] } else { 0 };
                    cur_row[i] = src[i].wrapping_add(png_paeth_predictor(left, up, ul));
                }
            }
            _ => return None,
        }

        let dst_row = &mut rgba[y * (w as usize) * 4..(y + 1) * (w as usize) * 4];
        match color_type {
            0 => {
                for x in 0..(w as usize) {
                    let g = cur_row[x];
                    let di = x * 4;
                    dst_row[di] = g;
                    dst_row[di + 1] = g;
                    dst_row[di + 2] = g;
                    dst_row[di + 3] = 255;
                }
            }
            2 => {
                for x in 0..(w as usize) {
                    let si = x * 3;
                    let di = x * 4;
                    dst_row[di] = cur_row[si];
                    dst_row[di + 1] = cur_row[si + 1];
                    dst_row[di + 2] = cur_row[si + 2];
                    dst_row[di + 3] = 255;
                }
            }
            4 => {
                for x in 0..(w as usize) {
                    let si = x * 2;
                    let di = x * 4;
                    let g = cur_row[si];
                    dst_row[di] = g;
                    dst_row[di + 1] = g;
                    dst_row[di + 2] = g;
                    dst_row[di + 3] = cur_row[si + 1];
                }
            }
            6 => {
                dst_row.copy_from_slice(&cur_row);
            }
            _ => return None,
        }
        std::mem::swap(&mut prev_row, &mut cur_row);
    }

    Some((w, h, rgba))
}

fn inspect_png_color_semantics(
    png_bytes: &[u8],
    xml_expr: Option<&str>,
) -> (Option<String>, bool) {
    let Some((_, _, rgba)) = decode_png_rgba8(png_bytes) else {
        return (xml_expr.map(|s| s.to_string()), false);
    };
    let mut has_color = false;
    let mut has_alpha = false;
    for px in rgba.chunks_exact(4) {
        let a = px[3];
        if a < 240 {
            has_alpha = true;
        }
        if a > 20 {
            let r = px[0] as i32;
            let g = px[1] as i32;
            let b = px[2] as i32;
            if (r - g).abs() > 20 || (g - b).abs() > 20 || (r - b).abs() > 20 {
                has_color = true;
            }
        }
    }
    let expr = xml_expr
        .map(|s| s.to_string())
        .unwrap_or_else(|| if has_color { "color".to_string() } else { "gray".to_string() });
    let has_sub_color = has_alpha && detect_has_sub_color(&rgba, &expr);
    (Some(expr), has_sub_color)
}

struct TarEntry<'a> {
    name: String,
    data: &'a [u8],
}

fn parse_tar_cstr(slice: &[u8]) -> String {
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    String::from_utf8_lossy(&slice[..end]).to_string()
}

fn parse_tar_size(field: &[u8]) -> Option<u64> {
    if field.is_empty() {
        return None;
    }
    // GNU base-256 binary size extension
    if (field[0] & 0x80) != 0 {
        let mut val: u64 = (field[0] & 0x7f) as u64;
        for &b in &field[1..] {
            val = val.checked_shl(8)?.checked_add(b as u64)?;
        }
        return Some(val);
    }
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    let s = std::str::from_utf8(&field[..end]).ok()?.trim();
    if s.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(s, 8).ok()
}

/// Safe zero-copy USTAR/TAR archive parser with strict entry & size caps.
fn parse_ustar_entries(buf: &[u8]) -> Vec<TarEntry<'_>> {
    let mut entries = Vec::new();
    let mut offset = 0usize;

    while offset + 512 <= buf.len() && entries.len() < MAX_TAR_ENTRIES {
        let header = &buf[offset..offset + 512];
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let raw_name = parse_tar_cstr(&header[0..100]);
        let full_name = if header.len() >= 500 && &header[257..262] == b"ustar" {
            let prefix = parse_tar_cstr(&header[345..500]);
            if !prefix.is_empty() {
                format!("{}/{}", prefix.trim_end_matches('/'), raw_name)
            } else {
                raw_name
            }
        } else {
            raw_name
        };

        let Some(size_u64) = parse_tar_size(&header[124..136]) else {
            break;
        };
        if size_u64 > MAX_TAR_ENTRY_BYTES as u64 {
            break;
        }
        let Ok(size) = usize::try_from(size_u64) else {
            break;
        };
        let data_start = offset + 512;
        let Some(data_end) = data_start.checked_add(size) else {
            break;
        };
        if data_end > buf.len() {
            break;
        }

        let typeflag = header[156];
        let normalized_name = full_name
            .replace('\\', "/")
            .trim_start_matches("./")
            .to_string();

        // Keep regular files (0 or '0')
        if (typeflag == 0 || typeflag == b'0') && !normalized_name.is_empty() {
            entries.push(TarEntry {
                name: normalized_name,
                data: &buf[data_start..data_end],
            });
        }

        let Some(padded) = size.div_ceil(512).checked_mul(512) else {
            break;
        };
        let Some(next_off) = data_start.checked_add(padded) else {
            break;
        };
        offset = next_off;
    }

    entries
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ParsedLayerDataXml {
    pub is_paper_texture: bool,
    pub material_role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expression_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tile_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tile_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tiling: Option<bool>,
}

fn decode_xml_text(bytes: &[u8]) -> String {
    let capped = &bytes[..bytes.len().min(MAX_MATERIAL_XML_BYTES)];
    if capped.len() >= 2 && capped[0] == 0xff && capped[1] == 0xfe {
        let u16s: Vec<u16> = capped[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    if capped.len() >= 2 && capped[0] == 0xfe && capped[1] == 0xff {
        let u16s: Vec<u16> = capped[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    String::from_utf8_lossy(capped).to_string()
}

fn normalize_expression_color_str(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "monochrome" | "mono" | "binary" | "1bit" | "blackandwhite" | "bw" | "b&w" => {
            Some("monochrome")
        }
        "gray" | "grey" | "grayscale" | "greyscale" | "8bit" => Some("gray"),
        "color" | "colour" | "rgb" | "rgba" | "fullcolor" | "32bit" => Some("color"),
        _ => None,
    }
}

/// Extracts `(tag_lower, attrs_str, inner_text)` for simple leaf XML elements `<tag ...>text</tag>`.
fn extract_xml_elements(xml: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    let bytes = xml.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let Some(lt_rel) = xml[pos..].find('<') else {
            break;
        };
        let lt = pos + lt_rel;
        if lt + 1 >= bytes.len() {
            break;
        }
        let next = bytes[lt + 1];
        if next == b'/' || next == b'!' || next == b'?' {
            pos = lt + 1;
            continue;
        }
        let Some(gt_rel) = xml[lt + 1..].find('>') else {
            break;
        };
        let gt = lt + 1 + gt_rel;
        let open_inner = xml[lt + 1..gt].trim();
        if open_inner.ends_with('/') {
            // Self-closing tag: record with empty inner text so attributes can still be inspected
            let stripped = open_inner.trim_end_matches('/').trim();
            let mut parts = stripped.splitn(2, |c: char| c.is_ascii_whitespace());
            if let Some(tag) = parts.next() {
                let attrs = parts.next().unwrap_or("").trim().to_string();
                out.push((tag.to_ascii_lowercase(), attrs, String::new()));
            }
            pos = gt + 1;
            continue;
        }
        let mut parts = open_inner.splitn(2, |c: char| c.is_ascii_whitespace());
        let Some(tag_raw) = parts.next() else {
            pos = gt + 1;
            continue;
        };
        let tag_lower = tag_raw.to_ascii_lowercase();
        let attrs = parts.next().unwrap_or("").trim().to_string();

        // Find matching closing tag `</tag>` case-insensitively
        let close_needle = format!("</{}", tag_lower);
        let after_open = gt + 1;
        let xml_lower_slice = xml[after_open..].to_ascii_lowercase();
        if let Some(close_rel) = xml_lower_slice.find(&close_needle) {
            let inner = &xml[after_open..after_open + close_rel];
            if !inner.contains('<') {
                out.push((tag_lower, attrs, inner.trim().to_string()));
            } else {
                // Container tag (e.g. <datalist key="...">...</datalist>): still push with inner text for key-scoped search
                out.push((tag_lower, attrs, inner.to_string()));
            }
        }
        pos = gt + 1;
    }
    out
}

fn extract_xml_attr(attrs: &str, attr_name_lower: &str) -> Option<String> {
    let lower = attrs.to_ascii_lowercase();
    let needle = format!("{}=", attr_name_lower);
    let idx = lower.find(&needle)?;
    let rest = attrs[idx + needle.len()..].trim_start();
    let quote = rest.chars().next()?;
    if quote == '"' || quote == '\'' {
        let after_q = &rest[1..];
        let end = after_q.find(quote)?;
        Some(after_q[..end].trim().to_string())
    } else {
        let end = rest
            .find(|c: char| c.is_ascii_whitespace())
            .unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    }
}

fn parse_layer_data_xml(xml_bytes: &[u8]) -> ParsedLayerDataXml {
    let mut parsed = ParsedLayerDataXml {
        material_role: "BrushTip".to_string(),
        ..Default::default()
    };
    let xml = decode_xml_text(xml_bytes);
    if xml.trim().is_empty() {
        return parsed;
    }

    let elements = extract_xml_elements(&xml);

    // 1. Material role (PaperTexture vs BrushTip)
    if xml.contains("<data>PaperTexture</data>") {
        parsed.is_paper_texture = true;
        parsed.material_role = "PaperTexture".to_string();
    } else {
        for (tag, attrs, inner) in &elements {
            if matches!(
                tag.as_str(),
                "data" | "string" | "role" | "materialrole" | "materialtype" | "type" | "tag"
            ) {
                let v = inner.trim().to_ascii_lowercase();
                if v == "papertexture" || v == "paper_texture" {
                    parsed.is_paper_texture = true;
                    parsed.material_role = "PaperTexture".to_string();
                }
            }
            if let Some(role_attr) = extract_xml_attr(attrs, "role")
                .or_else(|| extract_xml_attr(attrs, "materialrole"))
                .or_else(|| extract_xml_attr(attrs, "type"))
            {
                let v = role_attr.to_ascii_lowercase();
                if v == "papertexture" || v == "paper_texture" {
                    parsed.is_paper_texture = true;
                    parsed.material_role = "PaperTexture".to_string();
                }
            }
        }
    }

    // 2. Expression Color (priority: explicit tag > explicit attr > keyed datalist > plist key/val > <data> token)
    for (tag, attrs, inner) in &elements {
        if matches!(
            tag.as_str(),
            "expressioncolor" | "colortype" | "colormode" | "expressionmode" | "color"
        ) && !inner.contains('<')
        {
            if let Some(ec) = normalize_expression_color_str(inner) {
                parsed.expression_color = Some(ec.to_string());
                break;
            }
        }
        for attr_key in ["expressioncolor", "colortype", "colormode", "color"] {
            if let Some(v) = extract_xml_attr(attrs, attr_key) {
                if let Some(ec) = normalize_expression_color_str(&v) {
                    parsed.expression_color = Some(ec.to_string());
                    break;
                }
            }
        }
        if parsed.expression_color.is_some() {
            break;
        }
    }

    if parsed.expression_color.is_none() {
        for (tag, attrs, inner) in &elements {
            if tag == "datalist" || tag == "data" || tag == "info" {
                if let Some(key_val) = extract_xml_attr(attrs, "key") {
                    let kl = key_val.to_ascii_lowercase();
                    if kl.contains("color") || kl.contains("expression") {
                        if !inner.contains('<') {
                            if let Some(ec) = normalize_expression_color_str(inner) {
                                parsed.expression_color = Some(ec.to_string());
                                break;
                            }
                        } else {
                            for (sub_tag, _, sub_inner) in extract_xml_elements(inner) {
                                if matches!(sub_tag.as_str(), "data" | "string" | "value") {
                                    if let Some(ec) = normalize_expression_color_str(&sub_inner) {
                                        parsed.expression_color = Some(ec.to_string());
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if parsed.expression_color.is_some() {
                break;
            }
        }
    }

    if parsed.expression_color.is_none() {
        for (tag, _, inner) in &elements {
            if tag == "data" && !inner.contains('<') {
                if let Some(ec) = normalize_expression_color_str(inner) {
                    parsed.expression_color = Some(ec.to_string());
                    break;
                }
            }
        }
    }

    // 3. Optional dimension & tiling hints
    let parse_dim = |s: &str| -> Option<u32> {
        let v: f64 = s.trim().parse().ok()?;
        if v.is_finite() && v >= 1.0 && v <= MAX_MATERIAL_DIM as f64 {
            Some(v.round() as u32)
        } else {
            None
        }
    };
    for (tag, attrs, inner) in &elements {
        if !inner.contains('<') {
            match tag.as_str() {
                "width" | "canvaswidth" | "bitmapwidth" | "imagewidth" => {
                    if parsed.width.is_none() {
                        parsed.width = parse_dim(inner);
                    }
                }
                "height" | "canvasheight" | "bitmapheight" | "imageheight" => {
                    if parsed.height.is_none() {
                        parsed.height = parse_dim(inner);
                    }
                }
                "tilewidth" | "blockwidth" => {
                    if parsed.tile_width.is_none() {
                        parsed.tile_width = parse_dim(inner);
                    }
                }
                "tileheight" | "blockheight" => {
                    if parsed.tile_height.is_none() {
                        parsed.tile_height = parse_dim(inner);
                    }
                }
                "tiling" | "tile" | "repeat" => {
                    if parsed.tiling.is_none() {
                        match inner.trim().to_ascii_lowercase().as_str() {
                            "true" | "1" | "yes" => parsed.tiling = Some(true),
                            "false" | "0" | "no" => parsed.tiling = Some(false),
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        if parsed.width.is_none() {
            if let Some(w) = extract_xml_attr(attrs, "width").and_then(|s| parse_dim(&s)) {
                parsed.width = Some(w);
            }
        }
        if parsed.height.is_none() {
            if let Some(h) = extract_xml_attr(attrs, "height").and_then(|s| parse_dim(&s)) {
                parsed.height = Some(h);
            }
        }
    }

    parsed
}

/// Decodes a decompressed 256x256 CSP material tile into RGBA8 while preserving exact
/// 2-channel monochrome/gray semantics and paper texture density.
fn decode_csp_material_tile_to_rgba(
    raw: &[u8],
    default_fill: u32,
    is_paper_texture: bool,
) -> Option<Vec<u8>> {
    // For PaperTexture 1-plane alpha-only (65536) or 1-bit (8192), always encode density in alpha
    // with ink=0 (black) so compositing over white recovers exact height = 255 - density.
    let eff_fill = if is_paper_texture && (raw.len() == TILE_PIXELS || raw.len() == 8192) {
        0
    } else {
        default_fill
    };
    decode_csp_tile_to_rgba(raw, eff_fill)
}

fn infer_expression_color_from_tile_len(len: usize) -> &'static str {
    if len >= TILE_PIXELS * 4 {
        "color"
    } else if len >= TILE_PIXELS {
        "gray"
    } else {
        "monochrome"
    }
}

fn detect_has_sub_color(rgba: &[u8], expression_color: &str) -> bool {
    if expression_color != "gray" && expression_color != "monochrome" {
        return false;
    }
    let mut opaque_count: usize = 0;
    let mut dark_count: usize = 0;
    let mut light_count: usize = 0;
    for px in rgba.chunks_exact(4) {
        let a = px[3];
        if a >= 16 {
            opaque_count += 1;
            let lum = ((77u32 * (px[0] as u32) + 150u32 * (px[1] as u32) + 29u32 * (px[2] as u32))
                >> 8) as u8;
            if lum <= 120 {
                dark_count += 1;
            }
            if lum >= 160 {
                light_count += 1;
            }
        }
    }
    if opaque_count == 0 {
        return false;
    }
    let min_sig = (opaque_count / 500).max(1);
    dark_count >= min_sig && light_count >= min_sig
}

struct DecodedLayerImage {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
    expression_color: String,
    has_sub_color: bool,
}

fn composite_pixel_over(dst: &mut [u8], src: &[u8]) {
    let sa = src[3] as u32;
    if sa == 0 {
        return;
    }
    if sa == 255 || dst[3] == 0 {
        dst[0] = src[0];
        dst[1] = src[1];
        dst[2] = src[2];
        dst[3] = src[3];
        return;
    }
    let da = dst[3] as u32;
    let inv_sa = 255 - sa;
    let out_a = sa + ((da * inv_sa + 127) / 255);
    if out_a == 0 {
        return;
    }
    let da_term = (da * inv_sa + 127) / 255;
    for c in 0..3 {
        let num = (src[c] as u32) * sa + (dst[c] as u32) * da_term;
        dst[c] = ((num + out_a / 2) / out_a).min(255) as u8;
    }
    dst[3] = out_a.min(255) as u8;
}

/// Decodes a CSP `data/*.layer` (`CSFCHUNK` + SQLite + `Exta` `BlockData` tiles) into a
/// full-resolution RGBA8 image with exact expression color and sub-color detection.
fn decode_csp_layer_to_rgba(
    layer_bytes: &[u8],
    xml_meta: &ParsedLayerDataXml,
) -> Option<DecodedLayerImage> {
    let chunks = parse_csp_chunks(layer_bytes);
    let exta_chunks = extract_exta_chunks(&chunks);
    if exta_chunks.is_empty() {
        return None;
    }

    struct LayerSource {
        offscreen: OffscreenRecord,
        offset_x: i32,
        offset_y: i32,
    }

    let mut canvas_w_opt: Option<u32> = None;
    let mut canvas_h_opt: Option<u32> = None;
    let mut sources: Vec<LayerSource> = Vec::new();

    if let Some(sqlite_data) = find_sqlite_data(&chunks, layer_bytes) {
        if let Ok(conn) = open_readonly_mem_sqlite(sqlite_data) {
            let tables = get_table_names(&conn);

            let mut canvas_unit = 0i64;
            for c in query_table(&conn, &tables, "Canvas") {
                let raw_dpi = get_f64(&c, &["CanvasResolution", "CanvasDpi"], 300.0);
                canvas_unit = get_i64(&c, &["CanvasUnit"], 0);
                let raw_w = get_f64(&c, &["CanvasWidth"], 0.0);
                let raw_h = get_f64(&c, &["CanvasHeight"], 0.0);
                let cw = convert_csp_canvas_dim_to_px(raw_w, canvas_unit, raw_dpi).round() as i64;
                let ch = convert_csp_canvas_dim_to_px(raw_h, canvas_unit, raw_dpi).round() as i64;
                if cw > 0 && ch > 0 {
                    canvas_w_opt = Some(cw.clamp(1, MAX_MATERIAL_DIM as i64) as u32);
                    canvas_h_opt = Some(ch.clamp(1, MAX_MATERIAL_DIM as i64) as u32);
                    break;
                }
            }

            let mut thumbnail_offscreens = HashSet::<i64>::new();
            let mut thumb_canvas_dims: Option<(u32, u32)> = None;
            for row in query_table(&conn, &tables, "LayerThumbnail") {
                let toff = get_i64(&row, &["ThumbnailOffscreen"], 0);
                if toff > 0 {
                    thumbnail_offscreens.insert(toff);
                }
                if thumb_canvas_dims.is_none() {
                    let tw = get_i64(&row, &["ThumbnailCanvasWidth"], 0);
                    let th = get_i64(&row, &["ThumbnailCanvasHeight"], 0);
                    if tw > 0 && th > 0 && tw <= MAX_MATERIAL_DIM as i64 && th <= MAX_MATERIAL_DIM as i64
                    {
                        thumb_canvas_dims = Some((tw as u32, th as u32));
                    }
                }
            }
            if let (Some((tw, th)), Some(cw), Some(ch)) = (thumb_canvas_dims, canvas_w_opt, canvas_h_opt)
            {
                if canvas_unit != 0
                    && ((cw.abs_diff(tw) <= 8 && ch.abs_diff(th) <= 8) || canvas_unit > 5)
                {
                    canvas_w_opt = Some(tw);
                    canvas_h_opt = Some(th);
                }
            }

            let mut mipmap_base_info = HashMap::<i64, i64>::new();
            for row in query_table(&conn, &tables, "Mipmap") {
                let id = get_i64(&row, &["MainId"], -1);
                let base_info = get_i64(&row, &["BaseMipmapInfo"], 0);
                if id >= 0 && base_info > 0 {
                    mipmap_base_info.insert(id, base_info);
                }
            }

            let mut mipmap_info_by_id = HashMap::<i64, MipmapInfoRecord>::new();
            let mipmap_info_table = if tables.contains("MipmapInfo") {
                Some("MipmapInfo")
            } else if tables.contains("MipmapStoring") {
                Some("MipmapStoring")
            } else {
                None
            };
            let mut full_scale_offscreens = HashSet::<i64>::new();
            if let Some(tname) = mipmap_info_table {
                for row in query_table(&conn, &tables, tname) {
                    let main_id = get_i64(&row, &["MainId"], -1);
                    if main_id >= 0 {
                        let off_id = get_i64(&row, &["Offscreen"], 0);
                        let scale = get_f64(&row, &["ThisScale"], 100.0);
                        if off_id > 0
                            && ((scale - 100.0).abs() < 0.01 || (scale - 1.0).abs() < 0.001)
                        {
                            full_scale_offscreens.insert(off_id);
                        }
                        mipmap_info_by_id.insert(
                            main_id,
                            MipmapInfoRecord {
                                offscreen_id: off_id,
                                this_scale: scale,
                                next_index: get_i64(&row, &["NextIndex"], 0),
                            },
                        );
                    }
                }
            }

            let mut offscreen_by_id = HashMap::<i64, OffscreenRecord>::new();
            let mut offscreens_by_layer_id = HashMap::<i64, Vec<OffscreenRecord>>::new();
            let mut all_offscreens = Vec::<OffscreenRecord>::new();
            for row in query_table(&conn, &tables, "Offscreen") {
                let main_id = get_i64(&row, &["MainId"], -1);
                let layer_id = get_i64(&row, &["LayerId"], -1);
                let rec = OffscreenRecord {
                    main_id,
                    block_data_id: get_str(&row, &["BlockData"], ""),
                    attribute: get_bytes(&row, &["Attribute"]).map(|b| b.to_vec()),
                };
                if main_id >= 0 {
                    offscreen_by_id.insert(main_id, rec.clone());
                }
                if layer_id >= 0 {
                    offscreens_by_layer_id
                        .entry(layer_id)
                        .or_default()
                        .push(rec.clone());
                }
                all_offscreens.push(rec);
            }

            let resolve_mipmap = |mipmap_id: i64| -> Option<OffscreenRecord> {
                if mipmap_id <= 0 {
                    return None;
                }
                let mut info_id = *mipmap_base_info.get(&mipmap_id)?;
                let mut best: Option<(f64, bool, OffscreenRecord)> = None;
                let mut seen = HashSet::new();
                while info_id > 0 && seen.insert(info_id) {
                    let Some(info) = mipmap_info_by_id.get(&info_id) else {
                        break;
                    };
                    if let Some(off) = offscreen_by_id.get(&info.offscreen_id) {
                        let scale = if info.this_scale.is_finite() && info.this_scale > 0.0 {
                            info.this_scale
                        } else {
                            0.0
                        };
                        let has_exta = !off.block_data_id.is_empty()
                            && exta_chunks.contains_key(&off.block_data_id);
                        let replace = match &best {
                            None => true,
                            Some((best_scale, best_has_exta, _)) => {
                                if (scale - *best_scale).abs() < 0.001 {
                                    has_exta && !*best_has_exta
                                } else {
                                    scale > *best_scale
                                }
                            }
                        };
                        if replace {
                            best = Some((scale, has_exta, off.clone()));
                        }
                    }
                    info_id = info.next_index;
                }
                best.map(|(_, _, off)| off)
            };

            let fallback_w = canvas_w_opt.or(xml_meta.width).unwrap_or(TILE_SIZE as u32);
            let fallback_h = canvas_h_opt.or(xml_meta.height).unwrap_or(TILE_SIZE as u32);

            let layer_rows = query_table(&conn, &tables, "Layer");
            for row in &layer_rows {
                let vis = get_i64(row, &["LayerVisibility"], 1);
                if (vis & 1) == 0 {
                    continue;
                }
                let layer_folder = get_opt_i64(row, &["LayerFolder"]);
                let first_child = get_i64(row, &["LayerFirstChildIndex"], 0);
                if layer_folder.map_or(false, |v| v != 0) || first_child > 0 {
                    continue;
                }
                let main_id = get_i64(row, &["MainId"], -1);
                let mm = get_i64(row, &["LayerRenderMipmap"], 0);
                let off_opt = resolve_mipmap(mm)
                    .or_else(|| {
                        let direct = get_i64(row, &["LayerRenderOffscreen"], 0);
                        if direct > 0 {
                            offscreen_by_id.get(&direct).cloned()
                        } else {
                            None
                        }
                    })
                    .or_else(|| {
                        let cands = offscreens_by_layer_id.get(&main_id)?;
                        cands
                            .iter()
                            .filter(|c| {
                                !thumbnail_offscreens.contains(&c.main_id)
                                    && !c.block_data_id.is_empty()
                                    && exta_chunks.contains_key(&c.block_data_id)
                            })
                            .max_by_key(|c| {
                                let a = parse_offscreen_attribute(
                                    c.attribute.as_deref(),
                                    fallback_w,
                                    fallback_h,
                                );
                                (
                                    full_scale_offscreens.contains(&c.main_id) as u8,
                                    (a.bitmap_width as u64) * (a.bitmap_height as u64),
                                )
                            })
                            .cloned()
                    });

                if let Some(off) = off_opt {
                    let ox = (get_f64(row, &["LayerOffsetX", "LayerMoveOffsetX"], 0.0)
                        + get_f64(
                            row,
                            &["LayerRenderOffscrOffsetX", "LayerRenderOffsetX"],
                            0.0,
                        ))
                    .round() as i32;
                    let oy = (get_f64(row, &["LayerOffsetY", "LayerMoveOffsetY"], 0.0)
                        + get_f64(
                            row,
                            &["LayerRenderOffscrOffsetY", "LayerRenderOffsetY"],
                            0.0,
                        ))
                    .round() as i32;
                    sources.push(LayerSource {
                        offscreen: off,
                        offset_x: ox,
                        offset_y: oy,
                    });
                }
            }

            if sources.is_empty() && !all_offscreens.is_empty() {
                if let Some(best) = all_offscreens
                    .into_iter()
                    .filter(|c| {
                        !thumbnail_offscreens.contains(&c.main_id)
                            && !c.block_data_id.is_empty()
                            && exta_chunks.contains_key(&c.block_data_id)
                    })
                    .max_by_key(|c| {
                        let a = parse_offscreen_attribute(
                            c.attribute.as_deref(),
                            fallback_w,
                            fallback_h,
                        );
                        (
                            full_scale_offscreens.contains(&c.main_id) as u8,
                            (a.bitmap_width as u64) * (a.bitmap_height as u64),
                        )
                    })
                {
                    sources.push(LayerSource {
                        offscreen: best,
                        offset_x: 0,
                        offset_y: 0,
                    });
                }
            }
        }
    }

    // Fallback when .layer has raw Exta block data without a SQLite Layer/Offscreen table
    if sources.is_empty() && exta_chunks.len() == 1 {
        if let Some((ext_id, _)) = exta_chunks.iter().next() {
            sources.push(LayerSource {
                offscreen: OffscreenRecord {
                    main_id: 0,
                    block_data_id: ext_id.clone(),
                    attribute: None,
                },
                offset_x: 0,
                offset_y: 0,
            });
        }
    }

    if sources.is_empty() {
        return None;
    }

    // Resolve output dimensions (Canvas -> Offscreen.Attribute -> layerData.xml -> default 256)
    let first_attr = parse_offscreen_attribute(
        sources[0].offscreen.attribute.as_deref(),
        canvas_w_opt.or(xml_meta.width).unwrap_or(TILE_SIZE as u32),
        canvas_h_opt.or(xml_meta.height).unwrap_or(TILE_SIZE as u32),
    );
    let out_w = canvas_w_opt
        .or_else(|| {
            if sources[0].offscreen.attribute.is_some() && first_attr.bitmap_width > 0 {
                Some(first_attr.bitmap_width)
            } else {
                None
            }
        })
        .or(xml_meta.width)
        .unwrap_or(first_attr.bitmap_width)
        .clamp(1, MAX_MATERIAL_DIM);
    let out_h = canvas_h_opt
        .or_else(|| {
            if sources[0].offscreen.attribute.is_some() && first_attr.bitmap_height > 0 {
                Some(first_attr.bitmap_height)
            } else {
                None
            }
        })
        .or(xml_meta.height)
        .unwrap_or(first_attr.bitmap_height)
        .clamp(1, MAX_MATERIAL_DIM);

    let total_bytes = (out_w as usize)
        .checked_mul(out_h as usize)?
        .checked_mul(4)?;
    if total_bytes == 0 || total_bytes > MAX_MATERIAL_RGBA_BYTES {
        return None;
    }

    let mut canvas_rgba = vec![0u8; total_bytes];
    let mut decoded_block_count: usize = 0;
    let mut inferred_expr: Option<&'static str> = None;
    let out_w_i32 = out_w as i32;
    let out_h_i32 = out_h as i32;

    for (layer_idx, src) in sources.iter().enumerate() {
        let payload = if let Some(&p) = exta_chunks.get(&src.offscreen.block_data_id) {
            p
        } else if src.offscreen.block_data_id.is_empty() && exta_chunks.len() == 1 {
            *exta_chunks.values().next()?
        } else {
            continue;
        };

        let attr = parse_offscreen_attribute(src.offscreen.attribute.as_deref(), out_w, out_h);
        let expected = (attr.block_grid_width as usize)
            .saturating_mul(attr.block_grid_height as usize)
            .clamp(1, MAX_BLOCKS_PER_LAYER);
        let blocks = parse_block_data_payload_parallel(payload, expected);
        if blocks.is_empty() {
            continue;
        }
        let gw = attr.block_grid_width.max(1) as usize;
        let is_paper = xml_meta.is_paper_texture;
        let default_fill = attr.default_fill;

        for (_, raw) in &blocks {
            if inferred_expr.is_none() {
                inferred_expr = Some(infer_expression_color_from_tile_len(raw.len()));
            }
        }

        let decoded_tiles: Vec<(usize, Vec<u8>)> = blocks
            .into_par_iter()
            .filter_map(|(bidx, raw)| {
                decode_csp_material_tile_to_rgba(&raw, default_fill, is_paper)
                    .map(|rgba| (bidx, rgba))
            })
            .collect();

        for (bidx, tile_rgba) in decoded_tiles {
            decoded_block_count += 1;
            let col = (bidx % gw) as i32;
            let row_i = (bidx / gw) as i32;
            let tile_dx = col * (TILE_SIZE as i32) + src.offset_x;
            let tile_dy = row_i * (TILE_SIZE as i32) + src.offset_y;

            let x0 = (-tile_dx).max(0);
            let y0 = (-tile_dy).max(0);
            let x1 = (TILE_SIZE as i32)
                .min(out_w_i32 - tile_dx)
                .min(attr.bitmap_width as i32 - col * (TILE_SIZE as i32));
            let y1 = (TILE_SIZE as i32)
                .min(out_h_i32 - tile_dy)
                .min(attr.bitmap_height as i32 - row_i * (TILE_SIZE as i32));
            if x0 >= x1 || y0 >= y1 {
                continue;
            }

            if layer_idx == 0 {
                for sy in y0..y1 {
                    let dy = (tile_dy + sy) as usize;
                    let sx_start = x0 as usize;
                    let sx_end = x1 as usize;
                    let src_off = ((sy as usize) * TILE_SIZE + sx_start) * 4;
                    let dst_off = (dy * (out_w as usize) + (tile_dx + x0) as usize) * 4;
                    let copy_len = (sx_end - sx_start) * 4;
                    canvas_rgba[dst_off..dst_off + copy_len]
                        .copy_from_slice(&tile_rgba[src_off..src_off + copy_len]);
                }
            } else {
                for sy in y0..y1 {
                    let dy = (tile_dy + sy) as usize;
                    for sx in x0..x1 {
                        let dx = (tile_dx + sx) as usize;
                        let si = ((sy as usize) * TILE_SIZE + (sx as usize)) * 4;
                        let di = (dy * (out_w as usize) + dx) * 4;
                        composite_pixel_over(&mut canvas_rgba[di..di + 4], &tile_rgba[si..si + 4]);
                    }
                }
            }
        }
    }

    if decoded_block_count == 0 {
        return None;
    }

    let expression_color = xml_meta
        .expression_color
        .clone()
        .unwrap_or_else(|| inferred_expr.unwrap_or("gray").to_string());
    let has_sub_color = detect_has_sub_color(&canvas_rgba, &expression_color);

    Some(DecodedLayerImage {
        width: out_w,
        height: out_h,
        rgba: canvas_rgba,
        expression_color,
        has_sub_color,
    })
}

struct DecodedMaterialBlob {
    png_bytes: Option<Vec<u8>>,
    width: Option<u32>,
    height: Option<u32>,
    expression_color: Option<String>,
    is_paper_texture: bool,
    has_sub_color: bool,
    source: &'static str, // "layer" | "thumbnail" | "none"
    tar_entry_summaries: Vec<(String, usize)>,
    xml_meta: ParsedLayerDataXml,
}

fn decode_material_file_blob(file_data: &[u8]) -> DecodedMaterialBlob {
    let tar_entries = parse_ustar_entries(file_data);
    let tar_entry_summaries: Vec<(String, usize)> = tar_entries
        .iter()
        .map(|e| (e.name.clone(), e.data.len()))
        .collect();

    if !tar_entries.is_empty() {
        let xml_meta = tar_entries
            .iter()
            .find(|e| {
                let lower = e.name.to_ascii_lowercase();
                lower.ends_with("icedata/layerdata.xml") || lower.ends_with("layerdata.xml")
            })
            .map(|e| parse_layer_data_xml(e.data))
            .unwrap_or_else(|| ParsedLayerDataXml {
                material_role: "BrushTip".to_string(),
                ..Default::default()
            });

        // 1. Primary path: locate and decode full-resolution data/*.layer
        let layer_entry = tar_entries
            .iter()
            .find(|e| e.name.to_ascii_lowercase() == "data/material_0.layer")
            .or_else(|| {
                tar_entries.iter().find(|e| {
                    let l = e.name.to_ascii_lowercase();
                    l.starts_with("data/") && l.ends_with(".layer")
                })
            })
            .or_else(|| {
                tar_entries
                    .iter()
                    .find(|e| e.name.to_ascii_lowercase().ends_with(".layer"))
            });

        if let Some(le) = layer_entry {
            if let Some(decoded) = decode_csp_layer_to_rgba(le.data, &xml_meta) {
                if let Ok(png) = encode_rgba8_to_png(decoded.width, decoded.height, &decoded.rgba) {
                    return DecodedMaterialBlob {
                        png_bytes: Some(png),
                        width: Some(decoded.width),
                        height: Some(decoded.height),
                        expression_color: Some(decoded.expression_color),
                        is_paper_texture: xml_meta.is_paper_texture,
                        has_sub_color: decoded.has_sub_color,
                        source: "layer",
                        tar_entry_summaries,
                        xml_meta,
                    };
                }
            }
        }

        // 2. Strict fallback: thumbnail.png ONLY when data/*.layer is missing or unreadable
        let thumb_entry = tar_entries
            .iter()
            .find(|e| e.name.to_ascii_lowercase().ends_with("thumbnail.png"))
            .or_else(|| {
                tar_entries
                    .iter()
                    .find(|e| e.name.to_ascii_lowercase().ends_with(".png"))
            });
        if let Some(te) = thumb_entry {
            if let Some((w, h)) = parse_png_dimensions(te.data) {
                let (expression_color, has_sub_color) =
                    inspect_png_color_semantics(te.data, xml_meta.expression_color.as_deref());
                return DecodedMaterialBlob {
                    png_bytes: Some(te.data.to_vec()),
                    width: Some(w),
                    height: Some(h),
                    expression_color,
                    is_paper_texture: xml_meta.is_paper_texture,
                    has_sub_color,
                    source: "thumbnail",
                    tar_entry_summaries,
                    xml_meta,
                };
            }
        }

        return DecodedMaterialBlob {
            png_bytes: None,
            width: xml_meta.width,
            height: xml_meta.height,
            expression_color: xml_meta.expression_color.clone(),
            is_paper_texture: xml_meta.is_paper_texture,
            has_sub_color: false,
            source: "none",
            tar_entry_summaries,
            xml_meta,
        };
    }

    // Raw PNG fallback if MaterialFile.FileData is directly a PNG (non-TAR)
    if let Some((w, h)) = parse_png_dimensions(file_data) {
        return DecodedMaterialBlob {
            png_bytes: Some(file_data.to_vec()),
            width: Some(w),
            height: Some(h),
            expression_color: None,
            is_paper_texture: false,
            has_sub_color: false,
            source: "thumbnail",
            tar_entry_summaries,
            xml_meta: ParsedLayerDataXml {
                material_role: "BrushTip".to_string(),
                ..Default::default()
            },
        };
    }

    DecodedMaterialBlob {
        png_bytes: None,
        width: None,
        height: None,
        expression_color: None,
        is_paper_texture: false,
        has_sub_color: false,
        source: "none",
        tar_entry_summaries,
        xml_meta: ParsedLayerDataXml {
            material_role: "BrushTip".to_string(),
            ..Default::default()
        },
    }
}

pub(crate) fn format_node_uuid(row: &SqlRow) -> Option<String> {
    format_uuid_column(row, &["NodeUuid", "NodeUUID", "Uuid", "UUID"])
}

fn format_uuid_column(row: &SqlRow, keys: &[&str]) -> Option<String> {
    for &key in keys {
        if let Some(val) = row.get(key) {
            match val {
                Value::Text(s) => {
                    let t = s.trim().trim_end_matches('\0');
                    if !t.is_empty() {
                        return Some(t.to_string());
                    }
                }
                Value::Blob(b) if !b.is_empty() => {
                    if b.len() == 16 {
                        return Some(format!(
                            "{}-{}-{}-{}-{}",
                            hex::encode(&b[0..4]),
                            hex::encode(&b[4..6]),
                            hex::encode(&b[6..8]),
                            hex::encode(&b[8..10]),
                            hex::encode(&b[10..16]),
                        ));
                    }
                    if b.iter().all(|&c| c == 0 || (0x20..=0x7e).contains(&c)) {
                        let s = String::from_utf8_lossy(b)
                            .trim()
                            .trim_end_matches('\0')
                            .to_string();
                        if !s.is_empty() {
                            return Some(s);
                        }
                    }
                    return Some(hex::encode(b));
                }
                _ => {}
            }
        }
    }
    None
}

pub(crate) fn get_case_insensitive_opt_i64(row: &SqlRow, target_keys_lower: &[&str]) -> Option<i64> {
    for (k, v) in row {
        let kl = k.to_ascii_lowercase();
        if target_keys_lower.iter().any(|&t| t == kl) {
            match v {
                Value::Integer(i) => return Some(*i),
                Value::Real(f) if f.is_finite() => return Some(f.trunc() as i64),
                _ => {}
            }
        }
    }
    None
}

/// `Node` columns that point at a `Variant` row. Clip Studio 5 spells them `NodeVariantID` and
/// `NodeInitVariantID`; SQLite ignores the case of column names, so the lookup does too.
pub(crate) const NODE_VARIANT_ID_COLUMNS: &[&str] = &["nodevariantid"];
const NODE_INIT_VARIANT_ID_COLUMNS: &[&str] = &["nodeinitvariantid"];

/// Variant columns that name the secondary (dual brush) variant of a brush.
pub(crate) const DUAL_VARIANT_ID_COLUMNS: &[&str] = &[
    "dualbrushvariantid",
    "dualvariantid",
    "brushdualvariantid",
    "secondaryvariantid",
    "subvariantid",
];

/// Looks up `Variant` rows by `VariantID`, falling back to `_PW_ID`.
struct SutVariantIndex {
    by_variant_id: HashMap<i64, usize>,
    by_pw_id: HashMap<i64, usize>,
}

impl SutVariantIndex {
    fn build(all_variants: &[SqlRow]) -> Self {
        let mut by_variant_id = HashMap::new();
        let mut by_pw_id = HashMap::new();
        for (idx, vrow) in all_variants.iter().enumerate() {
            if let Some(vid) = get_opt_i64(vrow, &["VariantID"]) {
                by_variant_id.entry(vid).or_insert(idx);
            }
            if let Some(pwid) = get_opt_i64(vrow, &["_PW_ID"]) {
                by_pw_id.entry(pwid).or_insert(idx);
            }
        }
        Self {
            by_variant_id,
            by_pw_id,
        }
    }

    fn resolve(&self, vid: i64) -> Option<usize> {
        self.by_variant_id
            .get(&vid)
            .or_else(|| self.by_pw_id.get(&vid))
            .copied()
    }
}

struct SelectedSutNodesAndVariants {
    node_name: Option<String>,
    node_uuid: Option<String>,
    variant_id: Option<i64>,
    dual_variant_id: Option<i64>,
    node_init_variant_id: Option<i64>,
    primary_variant: Option<SqlRow>,
    dual_variant: Option<SqlRow>,
    all_nodes: Vec<SqlRow>,
    all_variants: Vec<SqlRow>,
}

fn select_sut_nodes_and_variants(
    conn: &Connection,
    tables: &HashSet<String>,
) -> SelectedSutNodesAndVariants {
    let all_nodes = query_table(conn, tables, "Node");
    let all_variants = query_table(conn, tables, "Variant");

    let variant_index = SutVariantIndex::build(&all_variants);
    let resolve_variant_idx = |vid: i64| variant_index.resolve(vid);

    // Priority 1: Node row with NodeVariantId > 0 matching an existing VariantID / _PW_ID
    let chosen_node_idx: Option<usize> = all_nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| {
            get_case_insensitive_opt_i64(n, NODE_VARIANT_ID_COLUMNS)
                .filter(|&v| v > 0)
                .and_then(resolve_variant_idx)
                .is_some()
        })
        .max_by_key(|(idx, n)| {
            let has_name = !get_str(n, &["NodeName"], "").trim().is_empty();
            // Prefer named node, tie-break by earlier row index
            (has_name as u8, std::cmp::Reverse(*idx))
        })
        .map(|(idx, _)| idx)
        // Priority 2: any Node row with NodeVariantId > 0
        .or_else(|| {
            all_nodes
                .iter()
                .position(|n| get_case_insensitive_opt_i64(n, NODE_VARIANT_ID_COLUMNS).map_or(false, |v| v > 0))
        })
        // Priority 3: Node row with NodeInitVariantId > 0 matching a Variant row
        .or_else(|| {
            all_nodes.iter().position(|n| {
                get_case_insensitive_opt_i64(n, NODE_INIT_VARIANT_ID_COLUMNS)
                    .filter(|&v| v > 0)
                    .and_then(resolve_variant_idx)
                    .is_some()
            })
        })
        // Priority 4: first Node row with non-empty NodeName, or first row
        .or_else(|| {
            all_nodes
                .iter()
                .position(|n| !get_str(n, &["NodeName"], "").trim().is_empty())
        })
        .or_else(|| if !all_nodes.is_empty() { Some(0) } else { None });

    let chosen_node = chosen_node_idx.and_then(|i| all_nodes.get(i));

    let node_name = chosen_node
        .and_then(|n| {
            let s = get_str(n, &["NodeName"], "");
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        })
        .or_else(|| {
            all_nodes.iter().find_map(|n| {
                let s = get_str(n, &["NodeName"], "");
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            })
        });

    let node_uuid = chosen_node.and_then(format_node_uuid);
    let node_variant_id = chosen_node
        .and_then(|n| get_case_insensitive_opt_i64(n, NODE_VARIANT_ID_COLUMNS))
        .filter(|&v| v > 0);
    let node_init_variant_id = chosen_node
        .and_then(|n| get_case_insensitive_opt_i64(n, NODE_INIT_VARIANT_ID_COLUMNS))
        .filter(|&v| v > 0);

    let primary_idx = node_variant_id
        .and_then(resolve_variant_idx)
        .or_else(|| node_init_variant_id.and_then(resolve_variant_idx))
        .or_else(|| {
            if !all_variants.is_empty() {
                Some(0)
            } else {
                None
            }
        });

    let variant_id = node_variant_id.or_else(|| {
        primary_idx
            .and_then(|i| all_variants.get(i))
            .and_then(|v| get_opt_i64(v, &["VariantID", "_PW_ID"]))
    });

    let init_variant_idx = node_init_variant_id.and_then(resolve_variant_idx);

    // Secondary / Dual Variant resolution
    let dual_idx: Option<usize> = primary_idx.and_then(|p_idx| {
        let p_row = &all_variants[p_idx];
        // Priority 1: Explicit DualBrushVariantId / DualVariantId / SecondaryVariantId reference
        if let Some(dvid) =
            get_case_insensitive_opt_i64(p_row, DUAL_VARIANT_ID_COLUMNS).filter(|&v| v > 0)
        {
            if let Some(idx) = resolve_variant_idx(dvid) {
                if idx != p_idx {
                    return Some(idx);
                }
            }
        }
        // Priority 2: Another Node row pointing to a distinct Variant row
        for (n_idx, n) in all_nodes.iter().enumerate() {
            if Some(n_idx) == chosen_node_idx {
                continue;
            }
            if let Some(nvid) = get_case_insensitive_opt_i64(n, NODE_VARIANT_ID_COLUMNS).filter(|&v| v > 0) {
                if let Some(idx) = resolve_variant_idx(nvid) {
                    if idx != p_idx {
                        return Some(idx);
                    }
                }
            }
        }
        // Priority 3: Another Variant row distinct from both primary and NodeInitVariantId
        if let Some(idx) = (0..all_variants.len())
            .find(|&idx| idx != p_idx && Some(idx) != init_variant_idx)
        {
            return Some(idx);
        }
        // Priority 4: NodeInitVariantId pointing to a distinct Variant row
        if let Some(idx) = init_variant_idx {
            if idx != p_idx {
                return Some(idx);
            }
        }
        None
    });

    let primary_variant = primary_idx.map(|i| all_variants[i].clone());
    let dual_variant = dual_idx.map(|i| all_variants[i].clone());
    let dual_variant_id = dual_variant
        .as_ref()
        .and_then(|v| get_opt_i64(v, &["VariantID", "_PW_ID"]));

    SelectedSutNodesAndVariants {
        node_name,
        node_uuid,
        variant_id,
        dual_variant_id,
        node_init_variant_id,
        primary_variant,
        dual_variant,
        all_nodes,
        all_variants,
    }
}

fn split_variant_row(
    row: &SqlRow,
    blobs: &mut Vec<u8>,
) -> Result<(HashMap<String, serde_json::Value>, HashMap<String, SutVariantBlobRef>), String> {
    let mut scalars = HashMap::new();
    let mut blob_refs = HashMap::new();
    for (cname, val) in row {
        match val {
            Value::Null => {}
            Value::Integer(i) => {
                scalars.insert(cname.clone(), serde_json::Value::from(*i));
            }
            Value::Real(f) if f.is_finite() => {
                scalars.insert(cname.clone(), serde_json::Value::from(*f));
            }
            Value::Text(t) => {
                scalars.insert(cname.clone(), serde_json::Value::from(t.clone()));
            }
            Value::Blob(b) => {
                let off = u32::try_from(blobs.len())
                    .map_err(|_| "SUT blob payload exceeds 4 GB".to_string())?;
                let len = u32::try_from(b.len())
                    .map_err(|_| "SUT blob item exceeds 4 GB".to_string())?;
                blobs.extend_from_slice(b);
                blob_refs.insert(cname.clone(), SutVariantBlobRef { offset: off, len });
            }
            _ => {}
        }
    }
    Ok((scalars, blob_refs))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutMaterialRow {
    pub pw_id: String,
    pub original_path: String,
    pub catalog_path: String,
    pub file_data_offset: u32,
    pub file_data_len: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decoded_png_offset: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decoded_png_len: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expression_color: Option<String>,
    pub is_paper_texture: bool,
    pub has_sub_color: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decoded_from_layer: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutVariantBlobRef {
    pub offset: u32,
    pub len: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutExtractMeta {
    pub node_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_uuid: Option<String>,
    pub variant_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_init_variant_id: Option<i64>,
    pub variant_scalars: HashMap<String, serde_json::Value>,
    pub variant_blobs: HashMap<String, SutVariantBlobRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dual_variant_scalars: Option<HashMap<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dual_variant_blobs: Option<HashMap<String, SutVariantBlobRef>>,
    pub materials: Vec<SutMaterialRow>,
}

/// One brush tip or paper texture: row id, `OriginalPath`, tar of the material folder, `CatalogPath`.
pub(crate) type RawSutMaterial = (String, String, Vec<u8>, String);

/// Reads the `MaterialFile` rows (brush tips and paper textures).
fn read_sut_materials(
    conn: &Connection,
    tables: &HashSet<String>,
    max_materials: usize,
) -> Vec<RawSutMaterial> {
    let mut raw_materials: Vec<RawSutMaterial> = Vec::new();
    if tables.contains("MaterialFile") {
        if let Ok(mut stmt) =
            conn.prepare("SELECT _PW_ID, OriginalPath, FileData, CatalogPath FROM MaterialFile")
        {
            if let Ok(rows) = stmt.query_map([], |r| {
                let pw_id = match r.get::<_, Value>(0).unwrap_or(Value::Null) {
                    Value::Integer(i) => i.to_string(),
                    Value::Text(s) => s,
                    _ => String::new(),
                };
                let orig = match r.get::<_, Value>(1).unwrap_or(Value::Null) {
                    Value::Text(s) => s,
                    _ => String::new(),
                };
                let data = match r.get::<_, Value>(2).unwrap_or(Value::Null) {
                    Value::Blob(b) => b,
                    _ => Vec::new(),
                };
                let cat = match r.get::<_, Value>(3).unwrap_or(Value::Null) {
                    Value::Text(s) => s,
                    _ => String::new(),
                };
                Ok((pw_id, orig, data, cat))
            }) {
                for item in rows.flatten().take(max_materials) {
                    if !item.2.is_empty() {
                        raw_materials.push(item);
                    }
                }
            }
        }
    }
    raw_materials
}

/// Decodes the materials and appends their bytes to `blobs`.
fn decode_sut_materials(
    raw_materials: Vec<RawSutMaterial>,
    keep_decoded_archives: bool,
    blobs: &mut Vec<u8>,
) -> Result<Vec<SutMaterialRow>, String> {
    // Decode all MaterialFile TAR + data/*.layer archives in parallel via Rayon
    let decoded_materials: Vec<(RawSutMaterial, DecodedMaterialBlob)> =
        raw_materials
            .into_par_iter()
            .map(|item| {
                let decoded = decode_material_file_blob(&item.2);
                (item, decoded)
            })
            .collect();

    let mut materials = Vec::with_capacity(decoded_materials.len());
    for ((pw_id, original_path, data, catalog_path), decoded) in decoded_materials {
        let off = u32::try_from(blobs.len())
            .map_err(|_| "SUT material payload exceeds 4 GB".to_string())?;
        // The raw archive is only needed again when the full-resolution layer did not decode.
        let raw: &[u8] = if keep_decoded_archives || decoded.source != "layer" {
            &data
        } else {
            &[]
        };
        let len = u32::try_from(raw.len())
            .map_err(|_| "SUT material exceeds 4 GB".to_string())?;
        blobs.extend_from_slice(raw);

        let (decoded_png_offset, decoded_png_len) = if let Some(png) = decoded.png_bytes {
            let png_off = u32::try_from(blobs.len())
                .map_err(|_| "SUT decoded PNG payload exceeds 4 GB".to_string())?;
            let png_len = u32::try_from(png.len())
                .map_err(|_| "SUT decoded PNG exceeds 4 GB".to_string())?;
            blobs.extend_from_slice(&png);
            (Some(png_off), Some(png_len))
        } else {
            (None, None)
        };

        materials.push(SutMaterialRow {
            pw_id,
            original_path,
            catalog_path,
            file_data_offset: off,
            file_data_len: len,
            decoded_png_offset,
            decoded_png_len,
            width: decoded.width,
            height: decoded.height,
            expression_color: decoded.expression_color,
            is_paper_texture: decoded.is_paper_texture,
            has_sub_color: decoded.has_sub_color,
            decoded_from_layer: Some(decoded.source == "layer"),
        });
    }
    Ok(materials)
}

/// Extracts Node, Variant (primary + optional dual/secondary), and full-resolution decoded
/// MaterialFile rows from a `.sut` brush file natively in Rust without needing WASM `sql.js`.
/// Binary wire format: `[magic: "SUTD"][meta_json_len: u32 LE][meta_json][blob_section]`
pub fn extract_sut_sqlite_binary(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let chunks = parse_csp_chunks(bytes);
    let sqlite_data = find_sqlite_data(&chunks, bytes).ok_or_else(|| {
        "Invalid Clip Studio Paint file: No SQLite database header found in .sut".to_string()
    })?;

    let conn = open_readonly_mem_sqlite(sqlite_data)?;
    let tables = get_table_names(&conn);

    let selected = select_sut_nodes_and_variants(&conn, &tables);

    let mut blobs = Vec::<u8>::new();
    let (variant_scalars, variant_blobs) = if let Some(ref pv) = selected.primary_variant {
        split_variant_row(pv, &mut blobs)?
    } else {
        (HashMap::new(), HashMap::new())
    };

    let (dual_variant_scalars, dual_variant_blobs) = if let Some(ref dv) = selected.dual_variant {
        let (ds, db) = split_variant_row(dv, &mut blobs)?;
        (Some(ds), Some(db))
    } else {
        (None, None)
    };

    let materials =
        decode_sut_materials(read_sut_materials(&conn, &tables, MAX_SUT_MATERIALS), true, &mut blobs)?;

    let meta = SutExtractMeta {
        node_name: selected.node_name,
        node_uuid: selected.node_uuid,
        variant_id: selected.variant_id,
        node_init_variant_id: selected.node_init_variant_id,
        variant_scalars,
        variant_blobs,
        dual_variant_scalars,
        dual_variant_blobs,
        materials,
    };
    let meta_json = serde_json::to_vec(&meta)
        .map_err(|e| format!("Failed to serialize SUT metadata: {}", e))?;
    let meta_len = u32::try_from(meta_json.len())
        .map_err(|_| "SUT metadata exceeds 4 GB".to_string())?;

    let mut out = Vec::with_capacity(8 + meta_json.len() + blobs.len());
    out.extend_from_slice(b"SUTD");
    out.extend_from_slice(&meta_len.to_le_bytes());
    out.extend_from_slice(&meta_json);
    out.extend_from_slice(&blobs);
    Ok(out)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutGroupBrushMeta {
    pub node_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_uuid: Option<String>,
    pub variant_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_init_variant_id: Option<i64>,
    /// False for fill, selection, text and other tools that the app leaves out.
    pub is_brush: bool,
    pub variant_scalars: HashMap<String, serde_json::Value>,
    pub variant_blobs: HashMap<String, SutVariantBlobRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dual_variant_scalars: Option<HashMap<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dual_variant_blobs: Option<HashMap<String, SutVariantBlobRef>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutGroupExtractMeta {
    pub group_name: Option<String>,
    pub brushes: Vec<SutGroupBrushMeta>,
    /// Shared by every brush in the pack; each brush names the ones it uses.
    pub materials: Vec<SutMaterialRow>,
}

/// Walks the `Node` tree (`NodeFirstChildUuid` / `NodeNextUuid`) in palette order and returns
/// `(row index, parent row index)`. Rows without usable links keep their row order.
pub(crate) fn ordered_sut_nodes(all_nodes: &[SqlRow]) -> Vec<(usize, Option<usize>)> {
    let norm = |s: String| s.to_ascii_lowercase();
    let mut idx_by_uuid = HashMap::<String, usize>::new();
    for (idx, node) in all_nodes.iter().enumerate() {
        if let Some(uuid) = format_node_uuid(node) {
            idx_by_uuid.entry(norm(uuid)).or_insert(idx);
        }
    }
    let link = |idx: usize, key: &str| -> Option<usize> {
        format_uuid_column(&all_nodes[idx], &[key])
            .and_then(|uuid| idx_by_uuid.get(&norm(uuid)).copied())
            .filter(|&target| target != idx)
    };
    let links: Vec<(Option<usize>, Option<usize>)> = (0..all_nodes.len())
        .map(|idx| (link(idx, "NodeFirstChildUuid"), link(idx, "NodeNextUuid")))
        .collect();
    let linked_to: HashSet<usize> = links
        .iter()
        .flat_map(|(child, next)| [*child, *next])
        .flatten()
        .collect();

    let mut visited = vec![false; all_nodes.len()];
    let mut ordered = Vec::with_capacity(all_nodes.len());
    // Roots first; the second pass only picks up rows stuck in a broken (cyclic) chain.
    let roots = (0..all_nodes.len()).filter(|idx| !linked_to.contains(idx));
    for start in roots.chain(0..all_nodes.len()) {
        let mut stack = vec![(start, None)];
        while let Some((idx, parent)) = stack.pop() {
            if std::mem::replace(&mut visited[idx], true) {
                continue;
            }
            ordered.push((idx, parent));
            let (child, next) = links[idx];
            if let Some(next) = next {
                stack.push((next, parent));
            }
            if let Some(child) = child {
                stack.push((child, Some(idx)));
            }
        }
    }
    ordered
}

/// Extracts every sub tool of a Clip Studio tool group file (`.sutg`). It uses the same tables as
/// a `.sut`, with one `Node` + `Variant` per sub tool and one shared `MaterialFile` table.
/// Binary wire format: `[magic: "SUTG"][meta_json_len: u32 LE][meta_json][blob_section]`
pub fn extract_sutg_sqlite_binary(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let chunks = parse_csp_chunks(bytes);
    let sqlite_data = find_sqlite_data(&chunks, bytes).ok_or_else(|| {
        "Invalid Clip Studio Paint file: No SQLite database header found in .sutg".to_string()
    })?;
    let conn = open_readonly_mem_sqlite(sqlite_data)?;
    let tables = get_table_names(&conn);
    let all_nodes = query_table(&conn, &tables, "Node");
    let all_variants = query_table(&conn, &tables, "Variant");
    let variant_index = SutVariantIndex::build(&all_variants);

    let dual_idx_of = |primary_idx: usize| dual_variant_idx(&all_variants, &variant_index, primary_idx);
    let variant_idx_of = |node: &SqlRow| -> Option<usize> {
        get_case_insensitive_opt_i64(node, NODE_VARIANT_ID_COLUMNS)
            .filter(|&v| v > 0)
            .and_then(|v| variant_index.resolve(v))
    };
    // A variant that only serves as another brush's dual tip is not a brush of its own.
    let dual_only: HashSet<usize> = all_nodes
        .iter()
        .filter_map(variant_idx_of)
        .filter_map(dual_idx_of)
        .collect();
    let selected: Vec<(usize, Option<usize>, usize)> = ordered_sut_nodes(&all_nodes)
        .into_iter()
        .filter_map(|(idx, parent)| {
            let variant_idx = variant_idx_of(&all_nodes[idx])?;
            (!dual_only.contains(&variant_idx)).then_some((idx, parent, variant_idx))
        })
        .take(MAX_SUTG_BRUSHES)
        .collect();
    if selected.is_empty() {
        return Err("No sub tools found in this .sutg file".to_string());
    }

    let group_name = selected
        .iter()
        .find_map(|&(_, parent, _)| parent.and_then(|p| sut_node_name(&all_nodes[p])));

    let selected: Vec<_> = selected.into_iter().map(|(node, _, variant)| (&all_nodes[node], variant)).collect();
    let materials = read_sut_materials(&conn, &tables, MAX_SUTG_MATERIALS);
    write_sutg_wire(group_name, &selected, &all_variants, materials)
}

pub(crate) fn sut_node_name(node: &SqlRow) -> Option<String> {
    let name = get_str(node, &["NodeName"], "").trim().to_string();
    (!name.is_empty()).then_some(name)
}

/// Drawing, erasing and blending tools. Files without this column are sorted out by the app.
pub(crate) fn is_brush_node(node: &SqlRow) -> bool {
    get_case_insensitive_opt_i64(node, &["nodeoutputop"]).is_none_or(|op| (10..=14).contains(&op))
}

/// The variant of the dual brush of `all_variants[primary_idx]`.
fn dual_variant_idx(
    all_variants: &[SqlRow],
    variant_index: &SutVariantIndex,
    primary_idx: usize,
) -> Option<usize> {
    get_case_insensitive_opt_i64(&all_variants[primary_idx], DUAL_VARIANT_ID_COLUMNS)
        .filter(|&v| v > 0)
        .and_then(|v| variant_index.resolve(v))
        .filter(|&idx| idx != primary_idx)
}

/// Writes the wire format of [`extract_sutg_sqlite_binary`]. `selected` holds the nodes of the
/// brushes with the index of their variant.
pub(crate) fn write_sutg_wire(
    group_name: Option<String>,
    selected: &[(&SqlRow, usize)],
    all_variants: &[SqlRow],
    materials: Vec<RawSutMaterial>,
) -> Result<Vec<u8>, String> {
    let variant_index = SutVariantIndex::build(all_variants);
    let mut blobs = Vec::<u8>::new();
    let mut brushes = Vec::with_capacity(selected.len());
    for &(node, variant_idx) in selected {
        let (variant_scalars, variant_blobs) =
            split_variant_row(&all_variants[variant_idx], &mut blobs)?;
        let (dual_variant_scalars, dual_variant_blobs) = match dual_variant_idx(all_variants, &variant_index, variant_idx) {
            Some(dual_idx) => {
                let (scalars, refs) = split_variant_row(&all_variants[dual_idx], &mut blobs)?;
                (Some(scalars), Some(refs))
            }
            None => (None, None),
        };
        brushes.push(SutGroupBrushMeta {
            is_brush: is_brush_node(node),
            node_name: sut_node_name(node),
            node_uuid: format_node_uuid(node),
            variant_id: get_case_insensitive_opt_i64(node, NODE_VARIANT_ID_COLUMNS),
            node_init_variant_id: get_case_insensitive_opt_i64(node, NODE_INIT_VARIANT_ID_COLUMNS).filter(|&v| v > 0),
            variant_scalars,
            variant_blobs,
            dual_variant_scalars,
            dual_variant_blobs,
        });
    }
    let materials = decode_sut_materials(materials, false, &mut blobs)?;

    let meta_json = serde_json::to_vec(&SutGroupExtractMeta {
        group_name,
        brushes,
        materials,
    })
    .map_err(|e| format!("Failed to serialize SUTG metadata: {}", e))?;
    let meta_len = u32::try_from(meta_json.len())
        .map_err(|_| "SUTG metadata exceeds 4 GB".to_string())?;
    let mut out = Vec::with_capacity(8 + meta_json.len() + blobs.len());
    out.extend_from_slice(b"SUTG");
    out.extend_from_slice(&meta_len.to_le_bytes());
    out.extend_from_slice(&meta_json);
    out.extend_from_slice(&blobs);
    Ok(out)
}

fn sql_row_to_debug_json(row: &SqlRow) -> serde_json::Value {
    let mut keys: Vec<&String> = row.keys().collect();
    keys.sort();
    let mut map = serde_json::Map::new();
    for k in keys {
        let v = match &row[k] {
            Value::Null => serde_json::Value::Null,
            Value::Integer(i) => serde_json::Value::from(*i),
            Value::Real(f) => {
                if f.is_finite() {
                    serde_json::Value::from(*f)
                } else {
                    serde_json::Value::Null
                }
            }
            Value::Text(s) => serde_json::Value::from(s.clone()),
            Value::Blob(b) => {
                let preview_len = b.len().min(32);
                serde_json::json!({
                    "byteLength": b.len(),
                    "hexPreview": hex::encode(&b[..preview_len]),
                })
            }
        };
        map.insert(k.clone(), v);
    }
    serde_json::Value::Object(map)
}

/// Dumps all `Node`, `Variant`, and `MaterialFile` metadata (including TAR entries,
/// parsed `icedata/layerData.xml`, and `data/*.layer` decode summary) of any `.sut` file
/// as structured JSON for debugging and inspection.
#[allow(dead_code)]
pub fn dump_sut_metadata_json(bytes: &[u8]) -> Result<serde_json::Value, String> {
    let chunks = parse_csp_chunks(bytes);
    let sqlite_data = find_sqlite_data(&chunks, bytes).ok_or_else(|| {
        "Invalid Clip Studio Paint file: No SQLite database header found in .sut".to_string()
    })?;

    let conn = open_readonly_mem_sqlite(sqlite_data)?;
    let tables = get_table_names(&conn);
    let mut sorted_tables: Vec<String> = tables.iter().cloned().collect();
    sorted_tables.sort();

    let selected = select_sut_nodes_and_variants(&conn, &tables);

    let nodes_json: Vec<serde_json::Value> = selected
        .all_nodes
        .iter()
        .map(sql_row_to_debug_json)
        .collect();
    let variants_json: Vec<serde_json::Value> = selected
        .all_variants
        .iter()
        .map(sql_row_to_debug_json)
        .collect();

    let mut materials_json = Vec::new();
    for row in query_table(&conn, &tables, "MaterialFile")
        .into_iter()
        .take(MAX_SUT_MATERIALS)
    {
        let pw_id = match row.get("_PW_ID") {
            Some(Value::Integer(i)) => i.to_string(),
            Some(Value::Text(s)) => s.clone(),
            _ => String::new(),
        };
        let original_path = get_str(&row, &["OriginalPath"], "");
        let catalog_path = get_str(&row, &["CatalogPath"], "");
        let file_data = get_bytes(&row, &["FileData"]).unwrap_or(&[]);
        let decoded = decode_material_file_blob(file_data);
        let tar_entries: Vec<serde_json::Value> = decoded
            .tar_entry_summaries
            .iter()
            .map(|(name, size)| serde_json::json!({ "name": name, "size": size }))
            .collect();
        materials_json.push(serde_json::json!({
            "pwId": pw_id,
            "originalPath": original_path,
            "catalogPath": catalog_path,
            "fileDataLen": file_data.len(),
            "tarEntries": tar_entries,
            "layerDataXml": decoded.xml_meta,
            "decoded": {
                "source": decoded.source,
                "width": decoded.width,
                "height": decoded.height,
                "expressionColor": decoded.expression_color,
                "isPaperTexture": decoded.is_paper_texture,
                "hasSubColor": decoded.has_sub_color,
                "pngBytes": decoded.png_bytes.as_ref().map(|p| p.len()),
            }
        }));
    }

    Ok(serde_json::json!({
        "tables": sorted_tables,
        "selected": {
            "nodeName": selected.node_name,
            "nodeUuid": selected.node_uuid,
            "variantId": selected.variant_id,
            "dualVariantId": selected.dual_variant_id,
            "nodeInitVariantId": selected.node_init_variant_id,
            "hasDualVariant": selected.dual_variant.is_some(),
        },
        "nodes": nodes_json,
        "variants": variants_json,
        "materials": materials_json,
    }))
}

// ---------------------------------------------------------------------------
// .sut Coverage Inspector (mapped vs unmapped Variant columns & material report)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutMappedColumnReport {
    pub column: String,
    pub ink_studio_field: String,
    pub raw_value: serde_json::Value,
    pub parsed_value: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutUnmappedColumnReport {
    pub column: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutVariantCoverageReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<i64>,
    pub total_columns: usize,
    pub mapped_count: usize,
    pub unmapped_non_default_count: usize,
    pub unmapped_default_count: usize,
    pub coverage_percent: f64,
    pub mapped_columns: Vec<SutMappedColumnReport>,
    pub unmapped_non_default_columns: Vec<SutUnmappedColumnReport>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutMaterialInspectionEntry {
    pub pw_id: String,
    pub original_path: String,
    pub catalog_path: String,
    pub file_data_len: usize,
    pub decoded_source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expression_color: Option<String>,
    pub is_paper_texture: bool,
    pub has_sub_color: bool,
    pub tar_entries: Vec<(String, usize)>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutInspectionSelection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dual_variant_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_init_variant_id: Option<i64>,
    pub has_dual_variant: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SutInspectionReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub tables: Vec<String>,
    pub selected: SutInspectionSelection,
    pub nodes: Vec<serde_json::Value>,
    pub materials: Vec<SutMaterialInspectionEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_variant: Option<SutVariantCoverageReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dual_variant: Option<SutVariantCoverageReport>,
    pub warnings: Vec<String>,
}

fn sql_value_to_debug_json(val: &Value) -> serde_json::Value {
    match val {
        Value::Null => serde_json::Value::Null,
        Value::Integer(i) => serde_json::Value::from(*i),
        Value::Real(f) => {
            if f.is_finite() {
                serde_json::Value::from(*f)
            } else {
                serde_json::Value::Null
            }
        }
        Value::Text(s) => serde_json::Value::from(s.clone()),
        Value::Blob(b) => {
            let preview_len = b.len().min(32);
            serde_json::json!({
                "byteLength": b.len(),
                "hexPreview": hex::encode(&b[..preview_len]),
            })
        }
    }
}

fn is_sql_value_non_default(val: &Value) -> bool {
    match val {
        Value::Null => false,
        Value::Integer(i) => *i != 0,
        Value::Real(f) => f.is_finite() && f.abs() > 1e-9,
        Value::Text(s) => !s.trim().is_empty(),
        Value::Blob(b) => !b.is_empty() && b.iter().any(|&x| x != 0),
    }
}

fn parse_effector_summary_json(blob: &[u8]) -> serde_json::Value {
    if blob.len() < 44 {
        return serde_json::json!({ "byteLength": blob.len() });
    }
    let header_len = read_u32_be(blob, 0).unwrap_or(48) as usize;
    let flags = read_u32_be(blob, 8).unwrap_or(0);
    let read_i32_be = |off: usize| -> i32 { read_u32_be(blob, off).unwrap_or(0) as i32 };
    let p_min = (read_i32_be(12).max(0) as f64 / 100.0).clamp(0.0, 1.0);
    let t_min = (read_i32_be(16).max(0) as f64 / 100.0).clamp(0.0, 1.0);
    let v_min = (read_i32_be(20).max(0) as f64 / 100.0).clamp(0.0, 1.0);
    let r_min = (read_i32_be(24).max(0) as f64 / 100.0).clamp(0.0, 1.0);
    let p_curve_len = read_u32_be(blob, 32).unwrap_or(0) as usize;
    let t_curve_len = read_u32_be(blob, 36).unwrap_or(0) as usize;
    let raw_tilt_max = if header_len >= 48 && blob.len() >= 44 {
        read_u32_be(blob, 40).unwrap_or(100)
    } else {
        100
    };
    let tilt_max = if raw_tilt_max > 100 && raw_tilt_max <= 1000 {
        raw_tilt_max as f64 / 100.0
    } else {
        1.0
    };
    let v_curve_len = read_u32_be(blob, 44).unwrap_or(0) as usize;
    let t_inv = (flags & 0x2200) != 0;
    let v_inv = (flags & 0x8800) != 0;

    let mut curve_count = 0usize;
    let mut off = if header_len >= 44 && header_len <= blob.len() { header_len } else { 48 };
    if off + 12 <= blob.len()
        && read_u32_be(blob, off) != Some(12)
        && blob.len() >= 56
        && read_u32_be(blob, 44) == Some(12)
    {
        off = 44;
    }
    while off + 12 <= blob.len() {
        let magic = read_u32_be(blob, off).unwrap_or(0);
        let n_pts = read_u32_be(blob, off + 4).unwrap_or(0) as usize;
        let pt_sz = read_u32_be(blob, off + 8).unwrap_or(0) as usize;
        if magic != 12 || pt_sz != 16 || n_pts > 256 || off + 12 + n_pts * 16 > blob.len() {
            break;
        }
        curve_count += 1;
        off += 12 + n_pts * 16;
    }

    serde_json::json!({
        "usePressure": (flags & 0x10) != 0,
        "useTilt": (flags & 0x20) != 0,
        "useVelocity": (flags & 0x40) != 0,
        "useRandom": (flags & (0x80 | 0x01)) != 0,
        "pressureMin": p_min,
        "tiltMin": t_min,
        "tiltMax": tilt_max,
        "invertTilt": t_inv,
        "velocityMin": v_min,
        "invertVelocity": v_inv,
        "randomMin": r_min,
        "maxValue": 1.0,
        "curveCount": curve_count,
        "pressureCurveBytes": p_curve_len,
        "tiltCurveBytes": t_curve_len,
        "velocityCurveBytes": v_curve_len,
        "sourceFlagsHex": format!("0x{:x}", flags),
    })
}

fn parse_inout_target_summary_json(blob: &[u8]) -> serde_json::Value {
    if blob.len() < 12 {
        return serde_json::json!({ "byteLength": blob.len() });
    }
    let magic = read_u32_be(blob, 0).unwrap_or(0);
    let count = read_u32_be(blob, 4).unwrap_or(0) as usize;
    let entry_size = read_u32_be(blob, 8).unwrap_or(0) as usize;
    if magic != 12 || entry_size != 12 || 12 + count * 12 > blob.len() {
        return serde_json::json!({ "byteLength": blob.len() });
    }
    let mut targets = Vec::new();
    for i in 0..count {
        let off = 12 + i * 12;
        let param_id = read_u32_be(blob, off).unwrap_or(0);
        let enabled = read_u32_be(blob, off + 4).unwrap_or(0) != 0;
        let val = read_u32_be(blob, off + 8).unwrap_or(0);
        if !enabled {
            continue;
        }
        let name = match param_id {
            0x03e9 | 0x03fc => "opacity",
            0x03fd => "size",
            0x0411 => "density",
            0x043a => "amountOfPaint",
            0x043c => "densityOfPaint",
            _ => "other",
        };
        targets.push(serde_json::json!({
            "paramIdHex": format!("0x{:04x}", param_id),
            "target": name,
            "minRatio": (val as f64 / 100.0).clamp(0.0, 1.0),
        }));
    }
    serde_json::json!({ "targets": targets })
}

fn extract_catalog_refs_from_blob(blob: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let scan = |text: &str, out: &mut Vec<String>| {
        let bytes = text.as_bytes();
        let mut i = 0usize;
        while i + 4 < bytes.len() {
            if bytes[i] == b'.' && bytes[i + 1] == b':' {
                let mut end = i + 2;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric()
                        || matches!(bytes[end], b':' | b'_' | b'-' | b'.'))
                {
                    end += 1;
                }
                let cand = &text[i..end];
                if cand.matches(':').count() >= 3 && !out.iter().any(|s| s == cand) {
                    out.push(cand.to_string());
                }
                i = end;
            } else {
                i += 1;
            }
        }
    };

    // UTF-16LE
    if blob.len() >= 2 {
        let le_u16: Vec<u16> = blob
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        scan(&String::from_utf16_lossy(&le_u16), &mut out);
        let be_u16: Vec<u16> = blob
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        scan(&String::from_utf16_lossy(&be_u16), &mut out);
    }
    let latin1: String = blob.iter().map(|&b| b as char).collect();
    scan(&latin1, &mut out);
    out
}

fn decode_sut_brush_size(raw: f64) -> f64 {
    if !raw.is_finite() || raw <= 0.0 {
        return 16.0;
    }
    if raw > 20000.0 {
        (raw / 100.0).clamp(0.5, 2000.0)
    } else if raw > 2000.0 {
        (raw / 10.0).clamp(0.5, 2000.0)
    } else {
        raw.clamp(0.5, 2000.0)
    }
}

fn decode_sut_hardness(raw: f64) -> f64 {
    if !raw.is_finite() {
        return 1.0;
    }
    if raw <= 0.0 {
        0.05
    } else if raw < 1.0 {
        raw.clamp(0.05, 1.0)
    } else if (raw - raw.round()).abs() < 1e-6 && raw >= 1.0 && raw <= 5.0 {
        (raw / 5.0).clamp(0.05, 1.0)
    } else {
        (raw / 100.0).clamp(0.05, 1.0)
    }
}

fn map_sut_texture_mode(n: i64) -> &'static str {
    match n {
        0 => "normal",
        1 => "multiply",
        2 => "subtract",
        3 => "compare",
        4 => "outline",
        5 => "overlay",
        6 => "color-dodge",
        7 => "hard-mix",
        8 | 9 => "height-linear",
        _ => "multiply",
    }
}

fn map_sut_brush_combine_mode(n: i64) -> &'static str {
    match n {
        0 => "normal",
        1 => "darken",
        2 => "multiply",
        3 => "color-burn",
        4 => "linear-burn",
        5 => "subtract",
        6 => "darker-color",
        7 => "lighten",
        8 => "screen",
        9 => "color-dodge",
        10 => "color-dodge-glow",
        11 => "add",
        12 => "add-glow",
        13 => "lighter-color",
        14 => "overlay",
        15 => "soft-light",
        16 => "hard-light",
        17 => "vivid-light",
        18 => "linear-light",
        19 => "pin-light",
        20 => "hard-mix",
        21 => "difference",
        22 => "exclusion",
        23 => "hue",
        24 => "saturation",
        25 => "color",
        26 => "luminosity",
        27 | 32 => "behind",
        28 | 33 => "clear",
        29 | 31 => "compare-density",
        30 => "pass-through",
        36 => "divide",
        _ => "normal",
    }
}

fn map_sut_pattern_order(n: i64) -> &'static str {
    match n {
        0 => "sequential",
        1 => "reverse",
        2 => "once",
        3 => "random",
        4 => "random-no-repeat",
        5 => "direction",
        _ => "sequential",
    }
}

fn map_sut_dual_composite(n: i64) -> &'static str {
    match n {
        0 => "normal",
        1 => "multiply",
        2 => "add-glow",
        3 => "subtract",
        4 => "darken",
        5 => "lighten",
        6 => "screen",
        7 => "overlay",
        8 => "color-dodge",
        9 => "color-burn",
        10 => "linear-burn",
        11 => "hard-mix",
        12 => "height-linear",
        _ => "multiply",
    }
}

fn value_as_f64(val: &Value) -> Option<f64> {
    match val {
        Value::Integer(i) => Some(*i as f64),
        Value::Real(f) if f.is_finite() => Some(*f),
        _ => None,
    }
}

fn value_as_bool(val: &Value) -> bool {
    match val {
        Value::Null => false,
        Value::Integer(i) => *i != 0,
        Value::Real(f) => f.is_finite() && *f != 0.0,
        Value::Text(s) => !s.is_empty() && s != "0" && !s.eq_ignore_ascii_case("false"),
        Value::Blob(b) => !b.is_empty(),
    }
}

fn norm_pct01(raw: f64) -> f64 {
    if raw <= 0.0 {
        0.0
    } else if raw < 1.0 {
        raw.clamp(0.0, 1.0)
    } else {
        (raw / 100.0).clamp(0.0, 1.0)
    }
}

/// Maps a single SQLite `Variant` column name + value to its Ink Studio target field and
/// parsed value (mirroring `src/utils/sutParser.ts`). Returns `None` if unmapped.
fn map_variant_column_to_ink_studio(
    col_name: &str,
    val: &Value,
    is_dual_row: bool,
) -> Option<(&'static str, serde_json::Value)> {
    let cl = col_name.to_ascii_lowercase();
    let num = value_as_f64(val);
    let as_i64 = num.map(|f| f.round() as i64);

    // Strip optional "dual" prefix for DualBrush* columns on primary variant
    let (prefix_is_dual, key): (bool, &str) = if !is_dual_row && cl.starts_with("dual") {
        (true, &cl[4..])
    } else {
        (is_dual_row, cl.as_str())
    };

    // Exact match for structural Variant routing columns
    match cl.as_str() {
        "_pw_id" | "variantid" => return None,
        "usedualbrush" => return Some(("dualBrush", serde_json::json!(value_as_bool(val)))),
        "dualbrushcompositeMode" | "dualbrushcompositemode" | "dualbrushmode" | "dualcompositemode" => {
            let parsed = as_i64
                .map(map_sut_dual_composite)
                .map(serde_json::Value::from)
                .unwrap_or_else(|| sql_value_to_debug_json(val));
            return Some(("dualBrushCompositeMode", parsed));
        }
        "dualbrushvariantid" | "dualvariantid" | "brushdualvariantid" | "secondaryvariantid" | "subvariantid" => {
            return Some(("dualVariantId", sql_value_to_debug_json(val)));
        }
        "dualpatternimagearray" => {
            let refs = match val {
                Value::Blob(b) => extract_catalog_refs_from_blob(b),
                _ => Vec::new(),
            };
            return Some(("dualBrushConfig.tipDataUrl", serde_json::json!(refs)));
        }
        "brushlinksize" | "dualbrushlinksize" | "linksize" => {
            return Some(("dualLinkSize", serde_json::json!(value_as_bool(val))));
        }
        _ => {}
    }

    let field_and_val: Option<(&'static str, serde_json::Value)> = match key {
        "brushsizeunit" | "sizeunit" => Some((
            if prefix_is_dual { "dualSizeUnit" } else { "brushSizeUnit" },
            serde_json::json!(as_i64),
        )),
        "brushsizespecifiedbyscreen" | "sizespecifiedbyscreen" => Some((
            "brushSizeSpecifiedByScreen",
            serde_json::json!(value_as_bool(val)),
        )),
        "brushsize" | "size" | "pensize" | "brushsizeval" | "linewidth" => Some((
            if prefix_is_dual { "dualSize" } else { "size" },
            serde_json::json!(num.map(decode_sut_brush_size)),
        )),
        "brushsizeeffector" | "sizeeffector" => Some((
            "sizeSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "opacityeffector" | "brushopacityeffector" => Some((
            "opacitySensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushdensityeffector" | "brushfloweffector" | "densityeffector" => Some((
            "densitySensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushintervaleffector" | "intervaleffector" => Some((
            "intervalSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "texturedensityeffector" => Some((
            "textureDensitySensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushthicknesseffector" | "thicknesseffector" => Some((
            "thicknessSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushautointervaltype" => {
            let mapped = match as_i64.unwrap_or(0) {
                1 => serde_json::json!(0.22),
                2 => serde_json::json!(0.10),
                3 => serde_json::json!(0.04),
                _ => serde_json::json!("fixed"),
            };
            Some((if prefix_is_dual { "dualSpacing(auto)" } else { "spacing(auto)" }, mapped))
        }
        "brushinterval" | "interval" | "spacing" | "brushspacing" => Some((
            if prefix_is_dual { "dualSpacing" } else { "spacing" },
            serde_json::json!(num.map(|r| (r / 100.0).clamp(0.003, 2.0))),
        )),
        "opacity" | "brushopacity" => Some(("opacity", serde_json::json!(num.map(norm_pct01)))),
        "brushdensity" | "density" | "brushflow" | "flow" | "inkamount" => Some((
            if prefix_is_dual { "dualDensity" } else { "flow" },
            serde_json::json!(num.map(norm_pct01)),
        )),
        "brushadjustflowbyinterval" | "brushadjustdensitybygap" | "adjustdensitybygap" => {
            Some(("adjustDensityByGap", serde_json::json!(value_as_bool(val))))
        }
        "brushcombinemode" | "brushblendmode" | "compositemode" => Some((
            "brushCombineMode",
            as_i64
                .map(map_sut_brush_combine_mode)
                .map(serde_json::Value::from)
                .unwrap_or_else(|| sql_value_to_debug_json(val)),
        )),
        "blendbrushtips" | "brushmixmode" | "brushalphacombine" | "brushtipcombinemode" => {
            let m = match as_i64.unwrap_or(2) {
                0 => "normal",
                1 => "compare",
                _ => "darken",
            };
            Some(("blendTipsMode", serde_json::json!(m)))
        }
        "brushhardness" | "hardness" => Some((
            if prefix_is_dual { "dualHardness" } else { "hardness" },
            serde_json::json!(num.map(decode_sut_hardness)),
        )),
        "brushhardnessunit" | "brushhardnesstype" => {
            Some(("hardnessUnit", sql_value_to_debug_json(val)))
        }
        "brushpatternordertype" | "brushpatternrepeattype" => Some((
            if prefix_is_dual { "dualSubTipOrder" } else { "subTipOrder" },
            as_i64
                .map(map_sut_pattern_order)
                .map(serde_json::Value::from)
                .unwrap_or_else(|| sql_value_to_debug_json(val)),
        )),
        "brushthickness" | "thickness" => Some((
            if prefix_is_dual { "dualThickness" } else { "thickness" },
            serde_json::json!(num.map(|r| (r / 100.0).clamp(0.05, 20.0))),
        )),
        "brushverticalthicknes" | "brushverticalthickness" | "verticalthickness" => Some((
            if prefix_is_dual { "dualThicknessVertical" } else { "thicknessVertical" },
            serde_json::json!(!value_as_bool(val)),
        )),
        "brushpatternreversehorizontal" | "brushflipx" | "fliphorizontal" | "brushfliph" => {
            let m = match as_i64.unwrap_or(0) {
                1 | 2 => "alternate",
                3 => "random",
                _ => "none",
            };
            Some((if prefix_is_dual { "dualFlipH" } else { "flipH" }, serde_json::json!(m)))
        }
        "brushpatternreversevertical" | "brushflipy" | "flipvertical" | "brushflipv" => {
            let m = match as_i64.unwrap_or(0) {
                1 | 2 => "alternate",
                3 => "random",
                _ => "none",
            };
            Some((if prefix_is_dual { "dualFlipV" } else { "flipV" }, serde_json::json!(m)))
        }
        "brushrotation" | "rotation" | "brushangle" | "angle" => Some((
            if prefix_is_dual { "dualAngle" } else { "angle" },
            serde_json::json!(num.map(|r| ((r % 360.0) + 360.0) % 360.0)),
        )),
        "brushrotationeffector" | "rotationeffector" | "angledynamics" => Some((
            if prefix_is_dual { "dualAngleDynamics" } else { "angleDynamics" },
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => {
                    if let Some(raw) = as_i64 {
                        let mode = if (raw & 0x0f) == 3 {
                            if (raw & 0x40) != 0 && (raw & 0x80) != 0 {
                                "direction-random"
                            } else if (raw & 0x100) != 0 {
                                "initial-direction"
                            } else if (raw & 0x40) != 0 {
                                "direction"
                            } else if (raw & 0x80) != 0 {
                                "random"
                            } else if (raw & 0x20) != 0 {
                                "twist"
                            } else if (raw & 0x10) != 0 {
                                "tilt"
                            } else {
                                "none"
                            }
                        } else {
                            match raw & 0x0f {
                                2 => "tilt",
                                4 => "random",
                                5 => "twist",
                                6 => "initial-direction",
                                7 => "direction-random",
                                _ => "none",
                            }
                        };
                        serde_json::json!(mode)
                    } else {
                        sql_value_to_debug_json(val)
                    }
                }
            },
        )),
        "brushrotationrandomscale" | "rotationrandomscale" => Some((
            "rotationRandomScale",
            serde_json::json!(num.map(norm_pct01)),
        )),
        "antialias" | "brushantialias" => Some((
            "antiAlias",
            serde_json::json!(as_i64.map(|v| v.clamp(0, 3))),
        )),
        "flickerreduction" | "brushstabilization" => Some((
            "stabilization",
            serde_json::json!(as_i64.map(|v| v.clamp(0, 50))),
        )),
        "brushuserevision" => Some(("postCorrectionEnabled", serde_json::json!(value_as_bool(val)))),
        "brushrevision" | "brushpostcorrection" | "postcorrection" => Some((
            "postCorrection",
            serde_json::json!(as_i64.map(|v| (v / 2).clamp(0, 5))),
        )),
        "brushsharpencorner" | "brushsharpangles" | "sharpangles" => {
            Some(("sharpCorners", serde_json::json!(value_as_bool(val))))
        }
        "brushribbon" | "ribbon" => Some((
            if prefix_is_dual { "dualIsRibbon" } else { "isRibbon" },
            serde_json::json!(value_as_bool(val)),
        )),
        "brushchangebrushcolor" | "brushcolorjitter" => {
            Some(("dynamics.colorJitterEnabled", serde_json::json!(value_as_bool(val))))
        }
        "brushchangecolorperstroke" | "brushchangebrushcolorperstroke" | "colorjitterperstroke" => {
            Some(("dynamics.colorJitterPerStroke", serde_json::json!(value_as_bool(val))))
        }
        "brushsubcolormix" | "brushmixsubcolor" | "subcolormix" => {
            Some(("dynamics.foregroundBackgroundJitter", serde_json::json!(num.map(norm_pct01))))
        }
        "brushsubcolormixeffector" | "subcolormixeffector" => Some((
            "dynamics.subColorMixSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushrandomhue" | "brushhuejitter" | "randomhue" => {
            Some(("dynamics.hueJitter", serde_json::json!(num.map(norm_pct01))))
        }
        "brushrandomhueeffector" | "brushhueeffector" | "randomhueeffector" => Some((
            "dynamics.hueJitterSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushrandomsaturation" | "brushsaturationjitter" | "randomsaturation" => {
            Some(("dynamics.saturationJitter", serde_json::json!(num.map(norm_pct01))))
        }
        "brushrandomsaturationeffector" | "brushsaturationeffector" | "randomsaturationeffector" => Some((
            "dynamics.saturationJitterSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushrandomluminance" | "brushrandombrightness" | "brushluminancejitter" | "randomluminance" => {
            Some(("dynamics.brightnessJitter", serde_json::json!(num.map(norm_pct01))))
        }
        "brushrandomluminanceeffector"
        | "brushrandombrightnesseffector"
        | "brushluminanceeffector"
        | "randomluminanceeffector" => Some((
            "dynamics.luminanceJitterSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushusewatercolor" | "brushusewatercolor2" | "colormixing" | "enablecolormixing" => {
            Some(("colorMixing", serde_json::json!(value_as_bool(val))))
        }
        "brushmixcolor" | "amountofpaint" | "paintamount" | "colormixamount" => {
            Some(("amountOfPaint", serde_json::json!(num.map(norm_pct01))))
        }
        "brushmixalpha" | "densityofpaint" | "paintdensity" => {
            Some(("densityOfPaint", serde_json::json!(num.map(norm_pct01))))
        }
        "brushmixcolorextension" | "colorstretch" | "stretch" => {
            Some(("colorStretch", serde_json::json!(num.map(norm_pct01))))
        }
        "brushmixcoloreffector" | "amountofpainteffector" => Some((
            "amountOfPaintSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushmixalphaeffector" | "densityofpainteffector" => Some((
            "densityOfPaintSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushmixcolorextensioneffector" | "colorstretcheffector" => Some((
            "colorStretchSensor",
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushmixgroundcolor" | "mixgroundcolor" => {
            Some(("mixGroundColor", serde_json::json!(value_as_bool(val))))
        }
        "brushuseblur" | "useblur" => Some(("useBlur", serde_json::json!(value_as_bool(val)))),
        "brushblur" | "blurstrength" | "brushblurstrength" => {
            Some(("blurStrength", serde_json::json!(num.map(norm_pct01))))
        }
        "brushwatercolor" | "mixingmode" => {
            let m = match as_i64.unwrap_or(0) {
                1 => "running_color",
                2 | 3 => "smear",
                _ => "blend",
            };
            Some(("mixingMode", serde_json::json!(m)))
        }
        "brushcolormixingmode" | "perceptualmixing" => {
            Some(("perceptualMixing", serde_json::json!(as_i64 == Some(1))))
        }
        "brushusewateredge" | "usewateredge" => {
            Some(("wetEdgeEnabled", serde_json::json!(value_as_bool(val))))
        }
        "brushwateredgeradius" | "wateredgeradius" => {
            Some(("wetEdgeRadius", serde_json::json!(num)))
        }
        "brushwateredgealphapower" | "wateredgealphapower" => {
            Some(("wetEdgeAlphaPower", serde_json::json!(num.map(norm_pct01))))
        }
        "brushwateredgevaluepower" | "wateredgevaluepower" => {
            Some(("wetEdgeValuePower", serde_json::json!(num.map(norm_pct01))))
        }
        "texturedensity" | "grain" | "brushtexturedensity" => {
            Some(("textureDensity", serde_json::json!(num.map(norm_pct01))))
        }
        "texturescale2" | "texturescale" => {
            Some(("paperTextureScale", serde_json::json!(num.map(|r| r / 100.0))))
        }
        "texturerotate" => Some(("paperTextureRotate", serde_json::json!(num))),
        "textureposition" | "texturemappingmode" => {
            let m = match as_i64.unwrap_or(0) {
                1 => "brush-aligned",
                2 => "stroke-flow",
                3 => "random-per-stroke",
                _ => "canvas-locked",
            };
            Some(("grainMappingMode", serde_json::json!(m)))
        }
        "textureoffsetx" | "papertextureoffsetx" => {
            Some(("paperTextureOffsetX", serde_json::json!(num)))
        }
        "textureoffsety" | "papertextureoffsety" => {
            Some(("paperTextureOffsetY", serde_json::json!(num)))
        }
        "texturecompositemode" | "texturemode" | "brushtexturemode" => Some((
            "paperTextureMode",
            as_i64
                .map(map_sut_texture_mode)
                .map(serde_json::Value::from)
                .unwrap_or_else(|| sql_value_to_debug_json(val)),
        )),
        "texturereversedensity" | "textureinvert" | "brushtextureinvert" => {
            Some(("paperTextureInverted", serde_json::json!(value_as_bool(val))))
        }
        "textureforplot" => {
            Some(("paperTextureApplyEachPlot", serde_json::json!(value_as_bool(val))))
        }
        "texturestressdensity" => {
            Some(("paperTextureEmphasizeDensity", serde_json::json!(value_as_bool(val))))
        }
        "texturebrightness" => Some((
            "paperTextureBrightness",
            serde_json::json!(num.map(|v| v.clamp(-100.0, 100.0))),
        )),
        "texturecontrast" => Some((
            "paperTextureContrast",
            serde_json::json!(num.map(|v| v.clamp(-100.0, 100.0))),
        )),
        "textureimage" => {
            let refs = match val {
                Value::Blob(b) => extract_catalog_refs_from_blob(b),
                _ => Vec::new(),
            };
            Some(("paperTexture", serde_json::json!(refs)))
        }
        "brushusepatternimage" => {
            Some(("usePatternImage", serde_json::json!(value_as_bool(val))))
        }
        "brushpatternimagearray" => {
            let refs = match val {
                Value::Blob(b) => extract_catalog_refs_from_blob(b),
                _ => Vec::new(),
            };
            Some((
                if prefix_is_dual { "dualSubTips" } else { "subTips" },
                serde_json::json!(refs),
            ))
        }
        "brushusespray" | "usespray" => Some((
            if prefix_is_dual { "dualSpray.enabled" } else { "spray.enabled" },
            serde_json::json!(value_as_bool(val)),
        )),
        "brushspraysize" | "spraysize" => Some((
            if prefix_is_dual { "dualSpray.size" } else { "spray.size" },
            serde_json::json!(num),
        )),
        "brushspraydensity" | "spraydensity" => Some((
            if prefix_is_dual { "dualSpray.density" } else { "spray.density" },
            serde_json::json!(num),
        )),
        "brushspraybias" | "spraybias" => Some((
            if prefix_is_dual { "dualSpray.bias" } else { "spray.bias" },
            serde_json::json!(num.map(|v| (v / 100.0).clamp(-1.0, 1.0))),
        )),
        "brushspraydeviation" | "spraydeviation" => Some((
            if prefix_is_dual { "dualSpray.deviation" } else { "spray.deviation" },
            serde_json::json!(num.map(|v| (v / 100.0).clamp(-1.0, 1.0))),
        )),
        "brushsprayparticlesize" | "sprayparticlesize" => Some((
            if prefix_is_dual { "dualSpray.particleSize" } else { "spray.particleSize" },
            serde_json::json!(num.map(decode_sut_brush_size)),
        )),
        "brushspraylinksize" | "spraylinksize" => Some((
            if prefix_is_dual { "dualSpray.linkSize" } else { "spray.linkSize" },
            serde_json::json!(value_as_bool(val)),
        )),
        "brushspraysizeeffector" | "spraysizeeffector" => Some((
            if prefix_is_dual { "dualSpray.sizeSensor" } else { "spray.sizeSensor" },
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushspraydensityeffector" | "spraydensityeffector" => Some((
            if prefix_is_dual { "dualSpray.densitySensor" } else { "spray.densitySensor" },
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushspraydirection" | "spraydirection" => Some((
            if prefix_is_dual { "dualSpray.direction" } else { "spray.direction" },
            serde_json::json!(num.map(|r| ((r % 360.0) + 360.0) % 360.0)),
        )),
        "brushspraydirectioneffector" | "spraydirectioneffector" => Some((
            if prefix_is_dual { "dualSpray.directionSensor" } else { "spray.directionSensor" },
            match val {
                Value::Blob(b) => parse_effector_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        "brushusein" => Some(("taper.useIn", serde_json::json!(value_as_bool(val)))),
        "brushuseout" => Some(("taper.useOut", serde_json::json!(value_as_bool(val)))),
        "brushinlength" => Some(("taper.inLength", serde_json::json!(num))),
        "brushinratio" => Some(("taper.inRatio", serde_json::json!(num.map(norm_pct01)))),
        "brushoutlength" => Some(("taper.outLength", serde_json::json!(num))),
        "brushoutratio" => Some(("taper.outRatio", serde_json::json!(num.map(norm_pct01)))),
        "brushinouttype" => Some(("taper.inOutType", serde_json::json!(as_i64))),
        "brushinoutbyspeed" => Some(("taper.inOutBySpeed", serde_json::json!(value_as_bool(val)))),
        "brushinouttarget" => Some((
            "taper.targets",
            match val {
                Value::Blob(b) => parse_inout_target_summary_json(b),
                _ => sql_value_to_debug_json(val),
            },
        )),
        _ => None,
    };

    field_and_val
}

fn build_variant_coverage_report(
    row: &SqlRow,
    variant_id: Option<i64>,
    is_dual_row: bool,
) -> SutVariantCoverageReport {
    let mut keys: Vec<&String> = row.keys().collect();
    keys.sort();

    let mut mapped_columns = Vec::new();
    let mut unmapped_non_default_columns = Vec::new();
    let mut unmapped_default_count = 0usize;

    for k in &keys {
        let kl = k.to_ascii_lowercase();
        if kl == "_pw_id" || kl == "variantid" {
            continue;
        }
        let val = &row[*k];
        if let Some((ink_field, parsed)) = map_variant_column_to_ink_studio(k, val, is_dual_row) {
            if !matches!(val, Value::Null) {
                mapped_columns.push(SutMappedColumnReport {
                    column: (*k).clone(),
                    ink_studio_field: ink_field.to_string(),
                    raw_value: sql_value_to_debug_json(val),
                    parsed_value: parsed,
                });
            }
        } else if is_sql_value_non_default(val) {
            unmapped_non_default_columns.push(SutUnmappedColumnReport {
                column: (*k).clone(),
                value: sql_value_to_debug_json(val),
            });
        } else {
            unmapped_default_count += 1;
        }
    }

    let mapped_count = mapped_columns.len();
    let unmapped_non_default_count = unmapped_non_default_columns.len();
    let denom = mapped_count + unmapped_non_default_count;
    let coverage_percent = if denom == 0 {
        100.0
    } else {
        ((mapped_count as f64 / denom as f64) * 1000.0).round() / 10.0
    };

    SutVariantCoverageReport {
        variant_id,
        total_columns: keys.len(),
        mapped_count,
        unmapped_non_default_count,
        unmapped_default_count,
        coverage_percent,
        mapped_columns,
        unmapped_non_default_columns,
    }
}

/// Inspects a `.sut` file buffer and returns a complete coverage report:
/// `Node` rows, chosen `VariantID` / `DualVariantID`, every `MaterialFile` entry
/// with decoded `data/*.layer` dimensions and expression color, all mapped `Variant`
/// columns with parsed Ink Studio values, and all unmapped non-default `Variant` columns.
pub fn inspect_sut_bytes(
    bytes: &[u8],
    file_label: Option<&str>,
) -> Result<SutInspectionReport, String> {
    let chunks = parse_csp_chunks(bytes);
    let sqlite_data = find_sqlite_data(&chunks, bytes).ok_or_else(|| {
        "Invalid Clip Studio Paint file: No SQLite database header found in .sut".to_string()
    })?;

    let conn = open_readonly_mem_sqlite(sqlite_data)?;
    let tables = get_table_names(&conn);
    let mut sorted_tables: Vec<String> = tables.iter().cloned().collect();
    sorted_tables.sort();

    let selected = select_sut_nodes_and_variants(&conn, &tables);
    let nodes: Vec<serde_json::Value> = selected
        .all_nodes
        .iter()
        .map(sql_row_to_debug_json)
        .collect();

    let mut materials = Vec::new();
    let mut embedded_catalog_paths = HashSet::<String>::new();
    for row in query_table(&conn, &tables, "MaterialFile")
        .into_iter()
        .take(MAX_SUT_MATERIALS)
    {
        let pw_id = match row.get("_PW_ID") {
            Some(Value::Integer(i)) => i.to_string(),
            Some(Value::Text(s)) => s.clone(),
            _ => String::new(),
        };
        let original_path = get_str(&row, &["OriginalPath"], "");
        let catalog_path = get_str(&row, &["CatalogPath"], "");
        if !catalog_path.is_empty() {
            embedded_catalog_paths.insert(catalog_path.clone());
        }
        if !original_path.is_empty() {
            embedded_catalog_paths.insert(original_path.clone());
        }
        let file_data = get_bytes(&row, &["FileData"]).unwrap_or(&[]);
        let decoded = decode_material_file_blob(file_data);
        materials.push(SutMaterialInspectionEntry {
            pw_id,
            original_path,
            catalog_path,
            file_data_len: file_data.len(),
            decoded_source: decoded.source.to_string(),
            width: decoded.width,
            height: decoded.height,
            expression_color: decoded.expression_color,
            is_paper_texture: decoded.is_paper_texture,
            has_sub_color: decoded.has_sub_color,
            tar_entries: decoded.tar_entry_summaries,
        });
    }

    let primary_variant = selected
        .primary_variant
        .as_ref()
        .map(|row| build_variant_coverage_report(row, selected.variant_id, false));
    let dual_variant = selected
        .dual_variant
        .as_ref()
        .map(|row| build_variant_coverage_report(row, selected.dual_variant_id, true));

    // Diagnose missing external material references and unsupported non-brush sub-tools
    let mut warnings = Vec::new();
    if let Some(ref pv) = selected.primary_variant {
        for (col, label) in [
            ("BrushPatternImageArray", "brush tip"),
            ("TextureImage", "paper texture"),
            ("DualPatternImageArray", "dual brush tip"),
        ] {
            if let Some(blob) = get_bytes(pv, &[col]) {
                for cref in extract_catalog_refs_from_blob(blob) {
                    if !embedded_catalog_paths.contains(&cref) {
                        warnings.push(format!(
                            "Unembedded {} material reference ({}) not found in MaterialFile",
                            label, cref
                        ));
                    }
                }
            }
        }
        let has_liquify = pv.keys().any(|k| k.to_ascii_lowercase().starts_with("liquify"));
        if has_liquify {
            warnings.push(
                "Unsupported non-brush CSP sub-tool detected (Liquify): fallback brush parameters apply".to_string(),
            );
        }
    }

    Ok(SutInspectionReport {
        file: file_label.map(String::from),
        tables: sorted_tables,
        selected: SutInspectionSelection {
            node_name: selected.node_name,
            node_uuid: selected.node_uuid,
            variant_id: selected.variant_id,
            dual_variant_id: selected.dual_variant_id,
            node_init_variant_id: selected.node_init_variant_id,
            has_dual_variant: selected.dual_variant.is_some(),
        },
        nodes,
        materials,
        primary_variant,
        dual_variant,
        warnings,
    })
}

/// Formats a `SutInspectionReport` as a clean, human-readable CLI coverage summary.
pub fn format_sut_inspection_human(report: &SutInspectionReport) -> String {
    let mut out = String::new();
    let title = report.file.as_deref().unwrap_or("<in-memory .sut>");
    out.push_str(&format!("=== SUT Inspection: {} ===\n", title));
    out.push_str(&format!(
        "Brush Name       : {}\n",
        report.selected.node_name.as_deref().unwrap_or("<unnamed>")
    ));
    if let Some(ref uuid) = report.selected.node_uuid {
        out.push_str(&format!("Node UUID        : {}\n", uuid));
    }
    out.push_str(&format!(
        "Chosen VariantID : {:?} (InitVariantID: {:?}, DualVariantID: {:?})\n",
        report.selected.variant_id,
        report.selected.node_init_variant_id,
        report.selected.dual_variant_id
    ));
    out.push_str(&format!(
        "Node Rows        : {} | Tables: {}\n",
        report.nodes.len(),
        report.tables.join(", ")
    ));
    for (idx, n) in report.nodes.iter().enumerate() {
        out.push_str(&format!(
            "  Node[{}]: name={} variantId={} initVariantId={}\n",
            idx,
            n.get("NodeName").unwrap_or(&serde_json::Value::Null),
            n.get("NodeVariantID").or_else(|| n.get("NodeVariantId")).unwrap_or(&serde_json::Value::Null),
            n.get("NodeInitVariantID").or_else(|| n.get("NodeInitVariantId")).unwrap_or(&serde_json::Value::Null),
        ));
    }

    out.push_str(&format!("\nMaterialFile Entries ({}):\n", report.materials.len()));
    if report.materials.is_empty() {
        out.push_str("  (none)\n");
    } else {
        for m in &report.materials {
            let dims = match (m.width, m.height) {
                (Some(w), Some(h)) => format!("{}x{}", w, h),
                _ => "unknown".to_string(),
            };
            out.push_str(&format!(
                "  - [PW_ID={}] {} | src={} dims={} expr={} paper={} subColor={} bytes={}\n",
                m.pw_id,
                if m.catalog_path.is_empty() { &m.original_path } else { &m.catalog_path },
                m.decoded_source,
                dims,
                m.expression_color.as_deref().unwrap_or("unknown"),
                m.is_paper_texture,
                m.has_sub_color,
                m.file_data_len
            ));
        }
    }

    let fmt_variant = |out: &mut String, label: &str, v: &SutVariantCoverageReport| {
        out.push_str(&format!(
            "\n{} Variant (ID={:?}) — Coverage: {:.1}% ({} mapped / {} unmapped non-default / {} default-zero)\n",
            label,
            v.variant_id,
            v.coverage_percent,
            v.mapped_count,
            v.unmapped_non_default_count,
            v.unmapped_default_count
        ));
        out.push_str("  Mapped Columns:\n");
        if v.mapped_columns.is_empty() {
            out.push_str("    (none)\n");
        } else {
            for c in &v.mapped_columns {
                out.push_str(&format!(
                    "    - {} -> {} = {} (raw: {})\n",
                    c.column, c.ink_studio_field, c.parsed_value, c.raw_value
                ));
            }
        }
        out.push_str("  Unmapped Non-Default Columns:\n");
        if v.unmapped_non_default_columns.is_empty() {
            out.push_str("    (none — 100% active column coverage!)\n");
        } else {
            for u in &v.unmapped_non_default_columns {
                out.push_str(&format!("    ! {} = {}\n", u.column, u.value));
            }
        }
    };

    if let Some(ref pv) = report.primary_variant {
        fmt_variant(&mut out, "Primary", pv);
    }
    if let Some(ref dv) = report.dual_variant {
        fmt_variant(&mut out, "Dual", dv);
    }

    if !report.warnings.is_empty() {
        out.push_str(&format!("\nWarnings ({}):\n", report.warnings.len()));
        for w in &report.warnings {
            out.push_str(&format!("  * {}\n", w));
        }
    }

    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn zlib_compress(data: &[u8]) -> Vec<u8> {
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    fn build_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(16 + data.len());
        out.extend_from_slice(b"CHNK");
        out.extend_from_slice(name);
        out.extend_from_slice(&(data.len() as u64).to_be_bytes());
        out.extend_from_slice(data);
        out
    }

    fn build_exta(id: &str, payload: &[u8]) -> Vec<u8> {
        let id_bytes = id.as_bytes();
        let mut data = Vec::with_capacity(16 + id_bytes.len() + payload.len());
        data.extend_from_slice(&(id_bytes.len() as u64).to_be_bytes());
        data.extend_from_slice(id_bytes);
        data.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        data.extend_from_slice(payload);
        build_chunk(b"Exta", &data)
    }

    fn build_block_payload(tile_planes: &[u8]) -> Vec<u8> {
        let compressed = zlib_compress(tile_planes);
        let mut inner = Vec::new();
        inner.extend_from_slice(&0u32.to_be_bytes()); // rawIndex
        inner.extend_from_slice(&[0u8; 12]);
        inner.extend_from_slice(&1u32.to_be_bytes()); // hasData
        inner.extend_from_slice(&((compressed.len() + 4) as u32).to_be_bytes()); // outerLen
        inner.extend_from_slice(&(compressed.len() as u32).to_le_bytes()); // innerLen
        inner.extend_from_slice(&compressed);

        let mut payload = Vec::new();
        payload.extend_from_slice(tag_block_begin());
        payload.extend_from_slice(&inner);
        payload.extend_from_slice(tag_block_end());
        payload
    }

    pub(crate) fn build_synthetic_clip_fixture() -> Vec<u8> {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Canvas (CanvasWidth REAL, CanvasHeight REAL, CanvasResolution REAL, CanvasRootFolder INTEGER);
            CREATE TABLE Layer (
                MainId INTEGER, LayerName TEXT, LayerFolder INTEGER, LayerFirstChildIndex INTEGER,
                LayerNextIndex INTEGER, LayerType INTEGER, LayerComposite INTEGER,
                LayerOpacity INTEGER, LayerVisibility INTEGER, LayerLock INTEGER,
                LayerClip INTEGER, LayerRenderMipmap INTEGER, LayerOffsetX REAL, LayerOffsetY REAL
            );
            CREATE TABLE Mipmap (MainId INTEGER, BaseMipmapInfo INTEGER);
            CREATE TABLE MipmapInfo (MainId INTEGER, Offscreen INTEGER, ThisScale REAL, NextIndex INTEGER);
            CREATE TABLE Offscreen (MainId INTEGER, LayerId INTEGER, BlockData TEXT, Attribute BLOB);

            INSERT INTO Canvas VALUES (512, 256, 600, 1);
            INSERT INTO Layer VALUES (1, 'Root', 1, 2, 0, 0, 0, 256, 1, 0, 0, 0, 0, 0);
            INSERT INTO Layer VALUES (2, 'Paper', 0, 0, 3, 1280, 0, 256, 1, 0, 0, 0, 0, 0);
            INSERT INTO Layer VALUES (3, 'Ink', 0, 0, 0, 1, 2, 128, 1, 16, 1, 10, 0, 0);
            INSERT INTO Mipmap VALUES (10, 20);
            INSERT INTO MipmapInfo VALUES (20, 30, 1.0, 0);
            INSERT INTO Offscreen VALUES (30, 3, 'extrnlid_ink', NULL);
            ",
        )
        .unwrap();

        let sqlite_bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();

        // Build a 5-plane CSP tile with a red pixel at (3, 5)
        let mut raw_tile = vec![0u8; TILE_PIXELS * 5];
        let p = 5 * TILE_SIZE + 3;
        raw_tile[p] = 200; // alpha
        let ci = TILE_PIXELS + p * 4;
        raw_tile[ci] = 10; // B
        raw_tile[ci + 1] = 20; // G
        raw_tile[ci + 2] = 240; // R

        let exta = build_exta("extrnlid_ink", &build_block_payload(&raw_tile));
        let sqli = build_chunk(b"SQLi", &sqlite_bytes);
        let foot = build_chunk(b"Foot", &[]);

        let mut clip = Vec::new();
        clip.extend_from_slice(b"CSFCHUNK");
        clip.extend_from_slice(&[0u8; 16]);
        clip.extend_from_slice(&exta);
        clip.extend_from_slice(&sqli);
        clip.extend_from_slice(&foot);
        clip
    }

    #[test]
    fn test_parse_synthetic_clip_end_to_end() {
        let p = 5 * TILE_SIZE + 3;
        let clip = build_synthetic_clip_fixture();

        let wire = parse_clip_to_binary(&clip).expect("parse_clip_to_binary failed");
        assert_eq!(&wire[0..4], b"INKD");
        let meta_len = u32::from_le_bytes(wire[8..12].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[12..12 + meta_len]).unwrap();
        assert_eq!(meta["width"], 512);
        assert_eq!(meta["height"], 256);
        assert_eq!(meta["dpi"], 600);
        let layers = meta["layers"].as_array().unwrap();
        assert_eq!(layers.len(), 2);
        // Top-to-bottom order: Ink first, Paper second
        assert_eq!(layers[0]["name"], "Ink");
        assert_eq!(layers[0]["blendMode"], "multiply");
        assert_eq!(layers[0]["alphaLocked"], true);
        assert_eq!(layers[0]["clipped"], true);
        let tiles = layers[0]["tiles"].as_array().unwrap();
        assert_eq!(tiles.len(), 1);
        let t0 = &tiles[0];
        let blob_start = 12 + meta_len + t0["offset"].as_u64().unwrap() as usize;
        let blob_len = t0["len"].as_u64().unwrap() as usize;
        let decoded = lz4_flex::block::decompress(&wire[blob_start..blob_start + blob_len], BYTES_32BIT).unwrap();
        let di = p * 4;
        assert_eq!(&decoded[di..di + 4], &[240, 20, 10, 200]);

        assert_eq!(layers[1]["name"], "Paper");
        assert_eq!(layers[1]["solidFillHex"], "#ffffff");
    }

    fn build_ustar_archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        for &(name, data) in entries {
            let mut hdr = [0u8; 512];
            let nb = name.as_bytes();
            assert!(nb.len() <= 100);
            hdr[..nb.len()].copy_from_slice(nb);
            hdr[100..108].copy_from_slice(b"0000644\0");
            hdr[108..116].copy_from_slice(b"0000000\0");
            hdr[116..124].copy_from_slice(b"0000000\0");
            let size_oct = format!("{:011o}\0", data.len());
            hdr[124..136].copy_from_slice(size_oct.as_bytes());
            hdr[136..148].copy_from_slice(b"00000000000\0");
            hdr[148..156].copy_from_slice(b"        ");
            hdr[156] = b'0';
            hdr[257..263].copy_from_slice(b"ustar\0");
            hdr[263..265].copy_from_slice(b"00");
            let chksum: u32 = hdr.iter().map(|&b| b as u32).sum();
            let chk_oct = format!("{:06o}\0 ", chksum);
            hdr[148..156].copy_from_slice(chk_oct.as_bytes());

            out.extend_from_slice(&hdr);
            out.extend_from_slice(data);
            let pad = (512 - (data.len() % 512)) % 512;
            out.extend(std::iter::repeat_n(0u8, pad));
        }
        // Two 512-byte zero blocks end-of-archive marker
        out.extend(std::iter::repeat_n(0u8, 1024));
        out
    }

    fn build_multi_block_payload(tiles: &[(u32, &[u8])]) -> Vec<u8> {
        let mut payload = Vec::new();
        for &(idx, tile_planes) in tiles {
            let compressed = zlib_compress(tile_planes);
            let mut inner = Vec::new();
            inner.extend_from_slice(&idx.to_be_bytes());
            inner.extend_from_slice(&[0u8; 12]);
            inner.extend_from_slice(&1u32.to_be_bytes());
            inner.extend_from_slice(&((compressed.len() + 4) as u32).to_be_bytes());
            inner.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
            inner.extend_from_slice(&compressed);

            payload.extend_from_slice(tag_block_begin());
            payload.extend_from_slice(&inner);
            payload.extend_from_slice(tag_block_end());
        }
        payload
    }

    fn build_synthetic_layer_file(w: u32, h: u32, tiles: &[(u32, &[u8])]) -> Vec<u8> {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Canvas (CanvasWidth REAL, CanvasHeight REAL);
            CREATE TABLE Layer (
                MainId INTEGER, LayerName TEXT, LayerFolder INTEGER, LayerFirstChildIndex INTEGER,
                LayerType INTEGER, LayerVisibility INTEGER, LayerRenderMipmap INTEGER,
                LayerOffsetX REAL, LayerOffsetY REAL
            );
            CREATE TABLE Mipmap (MainId INTEGER, BaseMipmapInfo INTEGER);
            CREATE TABLE MipmapInfo (MainId INTEGER, Offscreen INTEGER, ThisScale REAL, NextIndex INTEGER);
            CREATE TABLE Offscreen (MainId INTEGER, LayerId INTEGER, BlockData TEXT, Attribute BLOB);
            ",
        )
        .unwrap();
        conn.execute("INSERT INTO Canvas VALUES (?1, ?2)", rusqlite::params![w as f64, h as f64])
            .unwrap();
        conn.execute(
            "INSERT INTO Layer VALUES (1, 'MatLayer', 0, 0, 1, 1, 10, 0, 0)",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO Mipmap VALUES (10, 20)", []).unwrap();
        conn.execute("INSERT INTO MipmapInfo VALUES (20, 30, 1.0, 0)", [])
            .unwrap();
        conn.execute("INSERT INTO Offscreen VALUES (30, 1, 'extrnlid_mat', NULL)", [])
            .unwrap();

        let sqlite_bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();
        let exta = build_exta("extrnlid_mat", &build_multi_block_payload(tiles));
        let sqli = build_chunk(b"SQLi", &sqlite_bytes);
        let foot = build_chunk(b"Foot", &[]);

        let mut layer = Vec::new();
        layer.extend_from_slice(b"CSFCHUNK");
        layer.extend_from_slice(&[0u8; 16]);
        layer.extend_from_slice(&exta);
        layer.extend_from_slice(&sqli);
        layer.extend_from_slice(&foot);
        layer
    }

    /// Minimal PNG RGBA8 decoder for verifying our encoder output bit-for-bit in tests.
    fn decode_test_png_rgba(png: &[u8]) -> (u32, u32, Vec<u8>) {
        assert_eq!(&png[0..8], PNG_SIG);
        let (w, h) = parse_png_dimensions(png).expect("valid PNG header");
        let mut idat = Vec::new();
        let mut off = 8usize;
        while off + 12 <= png.len() {
            let len = read_u32_be(png, off).unwrap() as usize;
            let ctype = &png[off + 4..off + 8];
            let data = &png[off + 8..off + 8 + len];
            let crc_stored = read_u32_be(png, off + 8 + len).unwrap();
            let crc_calc = !crc32_update(crc32_update(!0u32, ctype), data);
            assert_eq!(crc_stored, crc_calc, "PNG CRC mismatch for {:?}", ctype);
            if ctype == b"IDAT" {
                idat.extend_from_slice(data);
            }
            off += 12 + len;
            if ctype == b"IEND" {
                break;
            }
        }
        let raw = safe_unzlib(&idat, MAX_MATERIAL_RGBA_BYTES).expect("valid PNG IDAT zlib");
        let stride = (w as usize) * 4;
        assert_eq!(raw.len(), (h as usize) * (1 + stride));
        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..(h as usize) {
            let ftype = raw[y * (1 + stride)];
            let src = &raw[y * (1 + stride) + 1..(y + 1) * (1 + stride)];
            let dst = &mut rgba[y * stride..(y + 1) * stride];
            match ftype {
                0 => dst.copy_from_slice(src),
                1 => {
                    for x in 0..stride {
                        let left = if x >= 4 { dst[x - 4] } else { 0 };
                        dst[x] = src[x].wrapping_add(left);
                    }
                }
                other => panic!("unexpected PNG filter {}", other),
            }
        }
        (w, h, rgba)
    }

    #[test]
    fn test_sutg_extracts_every_brush_in_palette_order() {
        let png = encode_rgba8_to_png(8, 8, &[255u8; 8 * 8 * 4]).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Node (
                _PW_ID INTEGER PRIMARY KEY, NodeName TEXT, NodeUuid BLOB, NodeNextUuid BLOB,
                NodeFirstChildUuid BLOB, NodeVariantId INTEGER, NodeInitVariantId INTEGER
            );
            CREATE TABLE Variant (
                _PW_ID INTEGER PRIMARY KEY, VariantID INTEGER, BrushSize REAL,
                DualBrushVariantId INTEGER, BrushPatternImageArray BLOB
            );
            CREATE TABLE MaterialFile (
                _PW_ID INTEGER PRIMARY KEY, OriginalPath TEXT, FileData BLOB, CatalogPath TEXT
            );
            ",
        )
        .unwrap();
        let uuid = |n: u8| vec![n; 16];
        let none: Option<Vec<u8>> = None;
        // Row order differs from palette order (root -> group -> Ink, Pencil, Smudge).
        for (id, name, node, next, child, variant) in [
            (1, "", 1u8, none.clone(), Some(uuid(2)), 0),
            (2, "Comic Pack", 2, none.clone(), Some(uuid(5)), 0),
            (3, "Smudge", 3, none.clone(), none.clone(), 30),
            (4, "Pencil", 4, Some(uuid(3)), none.clone(), 20),
            (5, "Ink", 5, Some(uuid(4)), none.clone(), 10),
            (6, "Ink dual tip", 6, none.clone(), none.clone(), 11),
        ] {
            conn.execute(
                "INSERT INTO Node VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
                rusqlite::params![id, name, uuid(node), next, child, variant],
            )
            .unwrap();
        }
        for (id, variant, size, dual, tip) in [
            (1, 10, 12.0, 11, Some(b".:01:02:ink0000001".to_vec())),
            (2, 11, 5.0, 0, None),
            (3, 20, 8.0, 0, None),
            (4, 30, 40.0, 0, None),
        ] {
            conn.execute(
                "INSERT INTO Variant VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![id, variant, size, dual, tip],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO MaterialFile VALUES (1, 'tip', ?1, '.:01:02:ink0000001')",
            rusqlite::params![png],
        )
        .unwrap();
        let bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();

        let wire = extract_sutg_sqlite_binary(&bytes).expect("extract_sutg_sqlite_binary failed");
        assert_eq!(&wire[0..4], b"SUTG");
        let meta_len = u32::from_le_bytes(wire[4..8].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[8..8 + meta_len]).unwrap();
        assert_eq!(meta["groupName"], "Comic Pack");
        let brushes = meta["brushes"].as_array().unwrap();
        let names: Vec<_> = brushes.iter().map(|b| b["nodeName"].as_str().unwrap()).collect();
        assert_eq!(names, ["Ink", "Pencil", "Smudge"]);
        assert_eq!(brushes[0]["variantScalars"]["BrushSize"], 12.0);
        assert_eq!(brushes[0]["dualVariantScalars"]["BrushSize"], 5.0);
        // A neighbouring brush must never be mistaken for a dual tip.
        assert!(brushes[1].get("dualVariantScalars").is_none());
        assert_eq!(meta["materials"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn test_sutg_reads_clip_studio_5_variant_id_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Node (
                _PW_ID INTEGER PRIMARY KEY, NodeName TEXT, NodeUuid BLOB, NodeNextUuid BLOB,
                NodeFirstChildUuid BLOB, NodeVariantID INTEGER, NodeInitVariantID INTEGER
            );
            CREATE TABLE Variant (_PW_ID INTEGER PRIMARY KEY, VariantID INTEGER, BrushSize REAL);
            INSERT INTO Node VALUES (1, '', x'01', x'00', x'02', 0, 0);
            INSERT INTO Node VALUES (2, 'Ink', x'02', x'03', x'00', 10, 11);
            INSERT INTO Node VALUES (3, 'Water', x'03', x'00', x'00', 20, 21);
            INSERT INTO Variant VALUES (1, 10, 12.0), (2, 11, NULL), (3, 20, 8.0), (4, 21, NULL);
            ",
        )
        .unwrap();
        let bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();

        let wire = extract_sutg_sqlite_binary(&bytes).expect("extract_sutg_sqlite_binary failed");
        let meta_len = u32::from_le_bytes(wire[4..8].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[8..8 + meta_len]).unwrap();
        let brushes = meta["brushes"].as_array().unwrap();
        assert_eq!(brushes.len(), 2);
        assert_eq!(brushes[0]["nodeName"], "Ink");
        assert_eq!(brushes[0]["nodeInitVariantId"], 11);
        assert_eq!(brushes[1]["nodeName"], "Water");
        assert_eq!(brushes[1]["variantScalars"]["BrushSize"], 8.0);
    }

    #[test]
    fn test_sutg_survives_missing_and_cyclic_links() {
        let row = |uuid: &str, next: Option<&str>| -> SqlRow {
            let mut r = SqlRow::new();
            r.insert("NodeUuid".into(), Value::Text(uuid.into()));
            if let Some(n) = next {
                r.insert("NodeNextUuid".into(), Value::Text(n.into()));
            }
            r
        };
        let order = |rows: &[SqlRow]| -> Vec<usize> {
            ordered_sut_nodes(rows).into_iter().map(|(i, _)| i).collect()
        };
        assert_eq!(order(&[row("a", None), row("b", None)]), [0, 1]);
        assert_eq!(order(&[row("a", Some("b")), row("b", Some("a"))]), [0, 1]);
    }

    #[test]
    fn test_extract_multinode_sut_with_512_layer_over_64_thumbnail() {
        // 1. Build a 512x512 (2x2 grid of 256x256) 2-plane Grayscale brush tip with BOTH
        // opaque black (Main color) and opaque white (Sub color) pixels alongside transparent background.
        let mut tile_tl = vec![0u8; TILE_PIXELS * 2];
        // Opaque black square at (10..50, 10..50)
        for y in 10..50 {
            for x in 10..50 {
                let p = y * TILE_SIZE + x;
                tile_tl[p] = 255; // alpha
                tile_tl[TILE_PIXELS + p] = 0; // black (Main color)
            }
        }
        // Opaque white square at (60..100, 10..50) — MUST stay opaque white (255,255,255,255)!
        for y in 10..50 {
            for x in 60..100 {
                let p = y * TILE_SIZE + x;
                tile_tl[p] = 255; // alpha
                tile_tl[TILE_PIXELS + p] = 255; // white (Sub color)
            }
        }
        let mut tile_br = vec![0u8; TILE_PIXELS * 2];
        // Semi-transparent mid-gray pixel at bottom-right tile (500, 500) -> local (244, 244)
        {
            let p = 244 * TILE_SIZE + 244;
            tile_br[p] = 180;
            tile_br[TILE_PIXELS + p] = 128;
        }
        let empty_gray_tile = vec![0u8; TILE_PIXELS * 2];

        let tip_layer_bytes = build_synthetic_layer_file(
            512,
            512,
            &[
                (0, &tile_tl),
                (1, &empty_gray_tile),
                (2, &empty_gray_tile),
                (3, &tile_br),
            ],
        );

        let thumb_64_rgba = vec![0u8; 64 * 64 * 4];
        let thumb_64_png = encode_rgba8_to_png(64, 64, &thumb_64_rgba).unwrap();

        let tip_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<infolist>
  <info uuid="11111111-2222-3333-4444-555555555555">
    <datalist key="tag"><data>BrushTip</data></datalist>
    <ExpressionColor>Gray</ExpressionColor>
    <Width>512</Width>
    <Height>512</Height>
  </info>
</infolist>"#;

        let tip_tar = build_ustar_archive(&[
            ("thumbnail/thumbnail.png", &thumb_64_png),
            ("icedata/layerData.xml", tip_xml),
            ("data/material_0.layer", &tip_layer_bytes),
        ]);

        // 2. Build a 512x512 PaperTexture TAR (1-plane 8-bit density)
        let mut paper_tile = vec![0u8; TILE_PIXELS];
        paper_tile[12 * TILE_SIZE + 34] = 210; // high density valley
        let paper_layer_bytes = build_synthetic_layer_file(512, 512, &[(0, &paper_tile)]);
        let paper_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<infolist>
  <info>
    <datalist key="tag"><data>PaperTexture</data></datalist>
    <datalist key="color"><data>Gray</data></datalist>
  </info>
</infolist>"#;
        let paper_tar = build_ustar_archive(&[
            ("thumbnail/thumbnail.png", &thumb_64_png),
            ("icedata/layerData.xml", paper_xml),
            ("data/material_0.layer", &paper_layer_bytes),
        ]);

        // 3. Build a 256x256 Color brush tip TAR
        let mut color_tile = vec![0u8; TILE_PIXELS * 5];
        {
            let p = 7 * TILE_SIZE + 9;
            color_tile[p] = 200; // alpha
            let ci = TILE_PIXELS + p * 4;
            color_tile[ci] = 30; // B
            color_tile[ci + 1] = 80; // G
            color_tile[ci + 2] = 240; // R
        }
        let color_layer_bytes = build_synthetic_layer_file(256, 256, &[(0, &color_tile)]);
        let color_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<infolist><info><ExpressionColor>Color</ExpressionColor></info></infolist>"#;
        let color_tar = build_ustar_archive(&[
            ("thumbnail/thumbnail.png", &thumb_64_png),
            ("icedata/layerData.xml", color_xml),
            ("data/material_0.layer", &color_layer_bytes),
        ]);

        // 4. Build a fallback-only material TAR (no data/*.layer -> must use 64x64 thumbnail.png)
        let fallback_tar = build_ustar_archive(&[("thumbnail/thumbnail.png", &thumb_64_png)]);

        // 5. Build multi-node .sut SQLite DB where row 1 is a Root container (NodeVariantId = 0)
        // and row 2 is the actual brush with NodeVariantId = 42, NodeInitVariantId = 43,
        // plus DualBrushVariantId = 99.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Node (
                _PW_ID INTEGER PRIMARY KEY,
                NodeName TEXT,
                NodeUuid BLOB,
                NodeVariantId INTEGER,
                NodeInitVariantId INTEGER
            );
            CREATE TABLE Variant (
                _PW_ID INTEGER PRIMARY KEY,
                VariantID INTEGER,
                BrushSize REAL,
                UseDualBrush INTEGER,
                DualBrushVariantId INTEGER,
                BrushUsePatternImage INTEGER,
                BrushPatternImageArray BLOB
            );
            CREATE TABLE MaterialFile (
                _PW_ID INTEGER PRIMARY KEY,
                OriginalPath TEXT,
                FileData BLOB,
                CatalogPath TEXT
            );
            ",
        )
        .unwrap();

        let brush_uuid: [u8; 16] = [
            0xaa, 0xbb, 0xcc, 0xdd, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0x00,
            0xab, 0xcd,
        ];
        // Root container node first (previously broke LIMIT 1!)
        conn.execute(
            "INSERT INTO Node VALUES (1, 'RootGroup', NULL, 0, 0)",
            [],
        )
        .unwrap();
        // Actual brush child node second
        conn.execute(
            "INSERT INTO Node VALUES (2, 'DualTone Ink', ?1, 42, 43)",
            rusqlite::params![brush_uuid.as_slice()],
        )
        .unwrap();

        // Primary variant (42), Init variant (43), Dual variant (99)
        conn.execute(
            "INSERT INTO Variant VALUES (1, 42, 28.5, 1, 99, 1, ?1)",
            rusqlite::params![b".:01:02:tip0000001".as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Variant VALUES (2, 43, 18.0, 0, 0, 1, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Variant VALUES (3, 99, 14.0, 0, 0, 1, ?1)",
            rusqlite::params![b".:01:02:dual000001".as_slice()],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO MaterialFile VALUES (1, 'tip.layer', ?1, '.:01:02:tip0000001')",
            rusqlite::params![tip_tar.as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO MaterialFile VALUES (2, 'paper.layer', ?1, '.:01:02:paper00001')",
            rusqlite::params![paper_tar.as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO MaterialFile VALUES (3, 'color.layer', ?1, '.:01:02:color00001')",
            rusqlite::params![color_tar.as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO MaterialFile VALUES (4, 'fallback.layer', ?1, '.:01:02:fallback01')",
            rusqlite::params![fallback_tar.as_slice()],
        )
        .unwrap();

        let sut_bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();

        // Run native SUT extractor
        let wire = extract_sut_sqlite_binary(&sut_bytes).expect("extract_sut_sqlite_binary failed");
        assert_eq!(&wire[0..4], b"SUTD");
        let meta_len = u32::from_le_bytes(wire[4..8].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[8..8 + meta_len]).unwrap();
        let blob_section = &wire[8 + meta_len..];

        // Multi-node selection assertions
        assert_eq!(meta["nodeName"], "DualTone Ink");
        assert_eq!(meta["nodeUuid"], "aabbccdd-1122-3344-5566-77889900abcd");
        assert_eq!(meta["variantId"], 42);
        assert_eq!(meta["nodeInitVariantId"], 43);
        assert_eq!(meta["variantScalars"]["BrushSize"], 28.5);
        assert_eq!(meta["dualVariantScalars"]["VariantID"], 99);
        assert_eq!(meta["dualVariantScalars"]["BrushSize"], 14.0);
        assert!(meta["dualVariantBlobs"]["BrushPatternImageArray"].is_object());

        let mats = meta["materials"].as_array().unwrap();
        assert_eq!(mats.len(), 4);

        // Material 0: 512x512 Gray dual-tone brush tip (NOT 64x64 thumbnail!)
        let m0 = &mats[0];
        assert_eq!(m0["width"], 512);
        assert_eq!(m0["height"], 512);
        assert_eq!(m0["expressionColor"], "gray");
        assert_eq!(m0["isPaperTexture"], false);
        assert_eq!(m0["hasSubColor"], true);
        assert_eq!(m0["decodedFromLayer"], true);
        let m0_off = m0["decodedPngOffset"].as_u64().unwrap() as usize;
        let m0_len = m0["decodedPngLen"].as_u64().unwrap() as usize;
        let (w0, h0, rgba0) = decode_test_png_rgba(&blob_section[m0_off..m0_off + m0_len]);
        assert_eq!((w0, h0), (512, 512));
        // Transparent background pixel (0, 0)
        assert_eq!(&rgba0[0..4], &[0, 0, 0, 0]);
        // Opaque black pixel at (20, 20)
        let blk_i = (20 * 512 + 20) * 4;
        assert_eq!(&rgba0[blk_i..blk_i + 4], &[0, 0, 0, 255]);
        // Opaque white pixel at (70, 20) — preserved opaque white, NOT burned to transparent!
        let wht_i = (20 * 512 + 70) * 4;
        assert_eq!(&rgba0[wht_i..wht_i + 4], &[255, 255, 255, 255]);
        // Bottom-right tile pixel at (500, 500)
        let br_i = (500 * 512 + 500) * 4;
        assert_eq!(&rgba0[br_i..br_i + 4], &[128, 128, 128, 180]);

        // Material 1: 512x512 PaperTexture
        let m1 = &mats[1];
        assert_eq!(m1["width"], 512);
        assert_eq!(m1["height"], 512);
        assert_eq!(m1["expressionColor"], "gray");
        assert_eq!(m1["isPaperTexture"], true);
        assert_eq!(m1["hasSubColor"], false);
        assert_eq!(m1["decodedFromLayer"], true);
        let m1_off = m1["decodedPngOffset"].as_u64().unwrap() as usize;
        let m1_len = m1["decodedPngLen"].as_u64().unwrap() as usize;
        let (w1, h1, rgba1) = decode_test_png_rgba(&blob_section[m1_off..m1_off + m1_len]);
        assert_eq!((w1, h1), (512, 512));
        let p_i = (12 * 512 + 34) * 4;
        assert_eq!(&rgba1[p_i..p_i + 4], &[0, 0, 0, 210]);

        // Material 2: 256x256 Color tip preserved unmodified
        let m2 = &mats[2];
        assert_eq!(m2["width"], 256);
        assert_eq!(m2["height"], 256);
        assert_eq!(m2["expressionColor"], "color");
        assert_eq!(m2["isPaperTexture"], false);
        assert_eq!(m2["hasSubColor"], false);
        let m2_off = m2["decodedPngOffset"].as_u64().unwrap() as usize;
        let m2_len = m2["decodedPngLen"].as_u64().unwrap() as usize;
        let (w2, h2, rgba2) = decode_test_png_rgba(&blob_section[m2_off..m2_off + m2_len]);
        assert_eq!((w2, h2), (256, 256));
        let c_i = (7 * 256 + 9) * 4;
        assert_eq!(&rgba2[c_i..c_i + 4], &[240, 80, 30, 200]);

        // Material 3: Missing data/*.layer falls back strictly to 64x64 thumbnail.png
        let m3 = &mats[3];
        assert_eq!(m3["width"], 64);
        assert_eq!(m3["height"], 64);
        assert_eq!(m3["decodedFromLayer"], false);

        // Verify metadata dump helper
        let dump = dump_sut_metadata_json(&sut_bytes).expect("dump_sut_metadata_json failed");
        assert_eq!(dump["selected"]["nodeName"], "DualTone Ink");
        assert_eq!(dump["selected"]["hasDualVariant"], true);
        assert_eq!(dump["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(dump["variants"].as_array().unwrap().len(), 3);
        assert_eq!(dump["materials"].as_array().unwrap().len(), 4);
        assert_eq!(dump["materials"][0]["decoded"]["source"], "layer");
        assert_eq!(dump["materials"][0]["decoded"]["width"], 512);
        assert_eq!(dump["materials"][3]["decoded"]["source"], "thumbnail");
    }

    #[test]
    fn test_inspect_sut_bytes_reports_mapped_and_unmapped_columns() {
        let mut tile = vec![0u8; TILE_PIXELS * 2];
        for y in 10..40 {
            for x in 10..40 {
                let p = y * TILE_SIZE + x;
                tile[p] = 255;
                tile[TILE_PIXELS + p] = 0; // Main color
            }
            for x in 50..80 {
                let p = y * TILE_SIZE + x;
                tile[p] = 255;
                tile[TILE_PIXELS + p] = 255; // Sub color
            }
        }
        let tip_layer = build_synthetic_layer_file(256, 256, &[(0, &tile)]);
        let tip_xml = b"<?xml version=\"1.0\"?><infolist><data>BrushTip</data><expressionColor>Gray</expressionColor></infolist>";
        let tip_tar = build_ustar_archive(&[
            ("icedata/layerData.xml", tip_xml),
            ("data/material_0.layer", &tip_layer),
        ]);

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Node (
                _PW_ID INTEGER PRIMARY KEY,
                NodeName TEXT,
                NodeVariantId INTEGER,
                NodeInitVariantId INTEGER
            );
            CREATE TABLE Variant (
                _PW_ID INTEGER PRIMARY KEY,
                VariantID INTEGER,
                BrushSize REAL,
                BrushHardness INTEGER,
                BrushCombineMode INTEGER,
                TextureCompositeMode INTEGER,
                UseDualBrush INTEGER,
                DualBrushVariantId INTEGER,
                BrushPatternImageArray BLOB,
                CustomUnmappedExperimentalFlag INTEGER,
                ZeroDefaultUnmappedColumn INTEGER
            );
            CREATE TABLE MaterialFile (
                _PW_ID INTEGER PRIMARY KEY,
                OriginalPath TEXT,
                FileData BLOB,
                CatalogPath TEXT
            );
            ",
        )
        .unwrap();

        conn.execute("INSERT INTO Node VALUES (1, 'Coverage Ink', 10, 11)", []).unwrap();
        conn.execute(
            "INSERT INTO Variant VALUES (1, 10, 32.0, 4, 2, 7, 1, 20, ?1, 777, 0)",
            rusqlite::params![b".:01:02:tip0000001".as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Variant VALUES (2, 20, 12.0, 5, 0, 0, 0, 0, NULL, 0, 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO MaterialFile VALUES (1, 'tip.layer', ?1, '.:01:02:tip0000001')",
            rusqlite::params![tip_tar.as_slice()],
        )
        .unwrap();

        let sut_bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();
        let report = inspect_sut_bytes(&sut_bytes, Some("coverage_ink.sut")).expect("inspect_sut_bytes failed");

        assert_eq!(report.selected.node_name.as_deref(), Some("Coverage Ink"));
        assert_eq!(report.selected.variant_id, Some(10));
        assert_eq!(report.selected.dual_variant_id, Some(20));
        assert!(report.selected.has_dual_variant);
        assert_eq!(report.materials.len(), 1);
        assert_eq!(report.materials[0].width, Some(256));
        assert_eq!(report.materials[0].height, Some(256));
        assert_eq!(report.materials[0].expression_color.as_deref(), Some("gray"));
        assert!(report.materials[0].has_sub_color);

        let pv = report.primary_variant.as_ref().expect("primary variant missing");
        assert!(pv.mapped_columns.iter().any(|c| c.column == "BrushSize" && c.parsed_value == serde_json::json!(32.0)));
        assert!(pv.mapped_columns.iter().any(|c| c.column == "BrushCombineMode" && c.parsed_value == serde_json::json!("multiply")));
        assert!(pv.mapped_columns.iter().any(|c| c.column == "TextureCompositeMode" && c.parsed_value == serde_json::json!("hard-mix")));
        assert_eq!(pv.unmapped_non_default_columns.len(), 1);
        assert_eq!(pv.unmapped_non_default_columns[0].column, "CustomUnmappedExperimentalFlag");
        assert_eq!(pv.unmapped_non_default_columns[0].value, serde_json::json!(777));
        assert_eq!(pv.unmapped_default_count, 1);

        let human = format_sut_inspection_human(&report);
        assert!(human.contains("Coverage Ink"));
        assert!(human.contains("256x256"));
        assert!(human.contains("CustomUnmappedExperimentalFlag"));
        assert!(human.contains("DualVariantID: Some(20)"));
    }

    #[test]
    fn test_thumbnail_fallback_detects_gray_dual_tone_and_color_semantics() {
        // Dual-tone grayscale PNG (black outline + white fill on transparent alpha, like Chain.sut thumbnail)
        let w = 40u32;
        let h = 16u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 2..14 {
            for x in 2..38 {
                let idx = ((y * w + x) * 4) as usize;
                let is_border = y == 2 || y == 13 || x == 2 || x == 37;
                let lum = if is_border { 0u8 } else { 255u8 };
                rgba[idx] = lum;
                rgba[idx + 1] = lum;
                rgba[idx + 2] = lum;
                rgba[idx + 3] = 255;
            }
        }
        let dual_png = encode_rgba8_to_png(w, h, &rgba).unwrap();
        let tar = build_ustar_archive(&[("thumbnail/thumbnail.png", &dual_png)]);
        let decoded = decode_material_file_blob(&tar);
        assert_eq!(decoded.source, "thumbnail");
        assert_eq!(decoded.width, Some(w));
        assert_eq!(decoded.height, Some(h));
        assert_eq!(decoded.expression_color.as_deref(), Some("gray"));
        assert!(decoded.has_sub_color);

        // A brush can use a paper as its tip, which then needs both colors as well
        let role = b"<material><datalist key=\"tag\"><data>PaperTexture</data></datalist></material>";
        let paper_tar = build_ustar_archive(&[("icedata/layerData.xml", role), ("thumbnail/thumbnail.png", &dual_png)]);
        let paper = decode_material_file_blob(&paper_tar);
        assert!(paper.is_paper_texture && paper.has_sub_color);

        // Full-color PNG thumbnail -> expression_color = "color", has_sub_color = false
        let mut color_rgba = vec![0u8; (16 * 16 * 4) as usize];
        for px in color_rgba.chunks_exact_mut(4) {
            px.copy_from_slice(&[240, 40, 20, 255]);
        }
        let color_png = encode_rgba8_to_png(16, 16, &color_rgba).unwrap();
        let color_tar = build_ustar_archive(&[("thumbnail/thumbnail.png", &color_png)]);
        let decoded_color = decode_material_file_blob(&color_tar);
        assert_eq!(decoded_color.source, "thumbnail");
        assert_eq!(decoded_color.expression_color.as_deref(), Some("color"));
        assert!(!decoded_color.has_sub_color);
    }

    fn build_real_csp_offscreen_attribute(
        w: u32,
        h: u32,
        channel_order: u32,
        do_init: bool,
        init_alpha: u32,
        init_values: &[u32],
    ) -> Vec<u8> {
        let gw = (w + TILE_SIZE as u32 - 1) / TILE_SIZE as u32;
        let gh = (h + TILE_SIZE as u32 - 1) / TILE_SIZE as u32;
        let mut blob = Vec::new();
        blob.extend_from_slice(&88u32.to_be_bytes());
        blob.extend_from_slice(tag_parameter());
        blob.extend_from_slice(&w.to_be_bytes());
        blob.extend_from_slice(&h.to_be_bytes());
        blob.extend_from_slice(&gw.to_be_bytes());
        blob.extend_from_slice(&gh.to_be_bytes());
        blob.extend_from_slice(&channel_order.to_be_bytes()); // BlockDataChannelOrder (1/17/33)
        blob.extend_from_slice(&1u32.to_be_bytes()); // BlockDataChannelBytes = 1
        blob.extend_from_slice(&1u32.to_be_bytes());
        blob.extend_from_slice(&1u32.to_be_bytes());
        blob.extend_from_slice(&8192u32.to_be_bytes());
        blob.extend_from_slice(&[0u8; 20]);
        blob.extend_from_slice(tag_init_color());
        blob.extend_from_slice(&20u32.to_be_bytes()); // real CSP InitColor header bytes
        blob.extend_from_slice(&(if do_init { 1u32 } else { 0u32 }).to_be_bytes());
        blob.extend_from_slice(&init_alpha.to_be_bytes());
        blob.extend_from_slice(&(init_values.len() as u32).to_be_bytes());
        blob.extend_from_slice(&4u32.to_be_bytes());
        for &v in init_values {
            blob.extend_from_slice(&v.to_be_bytes());
        }
        blob
    }

    #[test]
    fn test_manga_clip_physical_units_monochrome_ink_paper_and_frame_folder() {
        // Test physical CanvasUnit = 2 (mm), 600 DPI -> 257x364 mm == 6071x8598 px,
        // scaled down here to 21.674667 mm x 10.837333 mm @ 600 DPI == 512x256 px for fast test tiles.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Canvas (
                CanvasWidth REAL, CanvasHeight REAL, CanvasResolution REAL,
                CanvasUnit INTEGER, CanvasRootFolder INTEGER
            );
            CREATE TABLE LayerThumbnail (
                MainId INTEGER, ThumbnailOffscreen INTEGER,
                ThumbnailCanvasWidth INTEGER, ThumbnailCanvasHeight INTEGER
            );
            CREATE TABLE Layer (
                MainId INTEGER, LayerName TEXT, LayerFolder INTEGER, LayerFirstChildIndex INTEGER,
                LayerNextIndex INTEGER, LayerType INTEGER, LayerComposite INTEGER,
                LayerOpacity INTEGER, LayerVisibility INTEGER, LayerLock INTEGER,
                LayerClip INTEGER, LayerMasking INTEGER,
                LayerRenderMipmap INTEGER, LayerLayerMaskMipmap INTEGER, ComicFrameLineMipmap INTEGER,
                LayerOffsetX REAL, LayerOffsetY REAL,
                LayerColorTypeIndex INTEGER, LayerColorTypeBlackChecked INTEGER, LayerColorTypeWhiteChecked INTEGER,
                DrawColorEnable INTEGER, DrawColorMainRed INTEGER, DrawColorMainGreen INTEGER, DrawColorMainBlue INTEGER
            );
            CREATE TABLE Mipmap (MainId INTEGER, BaseMipmapInfo INTEGER);
            CREATE TABLE MipmapInfo (MainId INTEGER, Offscreen INTEGER, ThisScale REAL, NextIndex INTEGER);
            CREATE TABLE Offscreen (MainId INTEGER, LayerId INTEGER, BlockData TEXT, Attribute BLOB);
            ",
        )
        .unwrap();

        // 21.674667 mm @ 600 DPI = 512 px; 10.837333 mm @ 600 DPI = 256 px
        conn.execute(
            "INSERT INTO Canvas VALUES (21.674667, 10.837333, 600.0, 2, 1)",
            [],
        )
        .unwrap();
        // Thumbnail offscreen 999 must be excluded from render fallbacks
        conn.execute("INSERT INTO LayerThumbnail VALUES (1, 999, 512, 256)", [])
            .unwrap();

        // Root (1) -> Paper (2, LayerType=1584, cream DrawColor) -> FrameFolder (3, with mask + border) -> MonoInk (4, child of FrameFolder)
        conn.execute(
            "INSERT INTO Layer VALUES (1, '', 1, 2, 0, 256, 0, 256, 1, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Layer VALUES (2, '用紙', 0, 0, 3, 1584, 0, 256, 1, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, 1, 4294967295, 4042322160, 3772834016)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Layer VALUES (3, 'Frame 1', 17, 4, 0, 0, 30, 256, 3, 0, 0, 1, 0, 20, 30, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Layer VALUES (4, 'MonoInk', 0, 0, 0, 1, 0, 256, 1, 0, 0, 0, 10, 0, 0, 0, 0, 2, 1, 0, NULL, NULL, NULL, NULL)",
            [],
        )
        .unwrap();

        // Mipmaps using real CSP percentage ThisScale = 100.0 (plus a 50.0 lower-res sibling)
        conn.execute("INSERT INTO Mipmap VALUES (10, 100)", []).unwrap();
        conn.execute("INSERT INTO MipmapInfo VALUES (100, 1000, 100.0, 101)", [])
            .unwrap();
        conn.execute("INSERT INTO MipmapInfo VALUES (101, 1001, 50.0, 0)", [])
            .unwrap();

        // Folder mask mipmap (20) & Frame border mipmap (30)
        conn.execute("INSERT INTO Mipmap VALUES (20, 200)", []).unwrap();
        conn.execute("INSERT INTO MipmapInfo VALUES (200, 2000, 100.0, 0)", [])
            .unwrap();
        conn.execute("INSERT INTO Mipmap VALUES (30, 300)", []).unwrap();
        conn.execute("INSERT INTO MipmapInfo VALUES (300, 3000, 100.0, 0)", [])
            .unwrap();

        // Real CSP attributes:
        // - MonoInk offscreen 1000: BlockDataChannelOrder = 1, InitColor doInitialize = 0
        // - Mask offscreen 2000: BlockDataChannelOrder = 1, InitColor doInitialize = 0 (hidden outside panel!)
        // - Frame border offscreen 3000: BlockDataChannelOrder = 1, InitColor doInitialize = 0
        let mono_attr = build_real_csp_offscreen_attribute(512, 256, 1, false, 0, &[]);
        let mask_attr = build_real_csp_offscreen_attribute(512, 256, 1, false, 0, &[]);
        let border_attr = build_real_csp_offscreen_attribute(512, 256, 1, false, 0, &[]);

        conn.execute(
            "INSERT INTO Offscreen VALUES (1000, 4, 'ext_mono', ?1)",
            rusqlite::params![mono_attr.as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Offscreen VALUES (1001, 4, 'ext_mono_half', NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Offscreen VALUES (2000, 3, 'ext_mask', ?1)",
            rusqlite::params![mask_attr.as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Offscreen VALUES (3000, 3, 'ext_border', ?1)",
            rusqlite::params![border_attr.as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Offscreen VALUES (999, 2, 'ext_thumb', NULL)",
            [],
        )
        .unwrap();

        let sqlite_bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();

        // 1-plane 1-bit black ink tile (8192 bytes): pixel (0, 0) inked
        let mut mono_tile = vec![0u8; 8192];
        mono_tile[0] = 0x80;
        // 1-plane 8-bit mask tile (65536 bytes): pixel (1, 1) revealed (255), pixel (2, 2) hidden (0)
        let mut mask_tile = vec![0u8; TILE_PIXELS];
        mask_tile[TILE_SIZE + 1] = 255;
        // 1-plane 1-bit frame border tile (8192 bytes): pixel (4, 0) inked black
        let mut border_tile = vec![0u8; 8192];
        border_tile[0] = 0x08;

        let mut clip = Vec::new();
        clip.extend_from_slice(b"CSFCHUNK");
        clip.extend_from_slice(&[0u8; 16]);
        clip.extend_from_slice(&build_exta("ext_mono", &build_block_payload(&mono_tile)));
        clip.extend_from_slice(&build_exta("ext_mask", &build_block_payload(&mask_tile)));
        clip.extend_from_slice(&build_exta("ext_border", &build_block_payload(&border_tile)));
        clip.extend_from_slice(&build_chunk(b"SQLi", &sqlite_bytes));
        clip.extend_from_slice(&build_chunk(b"Foot", &[]));

        let wire = parse_clip_to_binary(&clip).expect("parse_clip_to_binary failed");
        let meta_len = u32::from_le_bytes(wire[8..12].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[12..12 + meta_len]).unwrap();
        let blobs = &wire[12 + meta_len..];

        assert_eq!(meta["width"], 512);
        assert_eq!(meta["height"], 256);
        assert_eq!(meta["dpi"], 600);

        // Top-to-bottom order: Frame 1 (Border), Frame 1 (folder), MonoInk (child), 用紙 (Paper)
        let layers = meta["layers"].as_array().unwrap();
        assert_eq!(layers.len(), 4);

        assert_eq!(layers[0]["name"], "Frame 1 (Border)");
        assert_eq!(layers[0]["type"], "raster");
        let bt = &layers[0]["tiles"][0];
        let b_off = bt["offset"].as_u64().unwrap() as usize;
        let b_len = bt["len"].as_u64().unwrap() as usize;
        let b_rgba = lz4_flex::block::decompress(&blobs[b_off..b_off + b_len], BYTES_32BIT).unwrap();
        assert_eq!(&b_rgba[4 * 4..4 * 4 + 4], &[0, 0, 0, 255]);

        assert_eq!(layers[1]["name"], "Frame 1");
        assert_eq!(layers[1]["type"], "folder");
        let folder_mask = &layers[1]["mask"];
        assert_eq!(folder_mask["enabled"], true);
        assert_eq!(folder_mask["defaultColor"], 0);
        let m_off = folder_mask["offset"].as_u64().unwrap() as usize;
        let m_len = folder_mask["len"].as_u64().unwrap() as usize;
        let m_gray = lz4_flex::block::decompress(&blobs[m_off..m_off + m_len], 512 * 256).unwrap();
        assert_eq!(m_gray[512 + 1], 255); // revealed inside panel
        assert_eq!(m_gray[512 * 2 + 2], 0); // hidden outside panel
        assert_eq!(m_gray[512 * 200 + 400], 0); // untouched block defaults to 0 (NOT 255!)

        assert_eq!(layers[2]["name"], "MonoInk");
        assert_eq!(layers[2]["parentId"], layers[1]["id"]);
        assert_eq!(layers[2]["expressionColor"], "monochrome");
        assert_eq!(layers[2]["monoExpressBlack"], true);
        assert_eq!(layers[2]["monoExpressWhite"], false);
        let mt = &layers[2]["tiles"][0];
        let mt_off = mt["offset"].as_u64().unwrap() as usize;
        let mt_len = mt["len"].as_u64().unwrap() as usize;
        let m_rgba =
            lz4_flex::block::decompress(&blobs[mt_off..mt_off + mt_len], BYTES_32BIT).unwrap();
        // Black-only 1-plane monochrome ink MUST decode as opaque BLACK, not invisible white!
        assert_eq!(&m_rgba[0..4], &[0, 0, 0, 255]);

        // Non-English LayerType=1584 Paper with custom cream DrawColorMain*
        assert_eq!(layers[3]["name"], "用紙");
        assert_eq!(layers[3]["solidFillHex"], "#fff0e0");
    }

    /// One CSP frame vector object: 100-byte header (line width at 88), 88-byte point records.
    fn build_frame_vector_object(points: &[(f64, f64)], line_width: f64) -> Vec<u8> {
        let mut obj = Vec::new();
        for v in [100u32, 76, 88, 88, points.len() as u32, 0x1118] {
            obj.extend_from_slice(&v.to_be_bytes());
        }
        obj.resize(88, 0);
        obj.extend_from_slice(&(line_width / 2.0).to_bits().to_be_bytes());
        obj.resize(100, 0);
        for &(x, y) in points {
            obj.extend_from_slice(&x.to_bits().to_be_bytes());
            obj.extend_from_slice(&y.to_bits().to_be_bytes());
            obj.extend_from_slice(&[0u8; 72]);
        }
        obj
    }

    /// 512x256 clip with one frame folder: a panel (100,50)-(300,200) with a 6 px border, and
    /// optional block data for the CSP panel mask and border raster.
    fn build_frame_folder_clip(
        visibility: i64,
        masking: i64,
        mask_blocks: Option<&[u8]>,
        border_blocks: Option<&[u8]>,
    ) -> Vec<u8> {
        let vectors = build_frame_vector_object(
            &[(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)],
            6.0,
        );
        build_clip(FrameClip {
            visibility,
            masking,
            mask_blocks,
            border_blocks,
            ..FrameClip::new(&vectors)
        })
    }

    /// `LayerEffectInfo` with a border section before the tone, as Clip Studio writes it.
    fn build_tone_effect(on: u32, dpi: f64, shape: u32, source: u32, lines: f64, angle: u32) -> Vec<u8> {
        let mut tone = Vec::new();
        tone.extend(on.to_be_bytes());
        tone.extend(dpi.to_be_bytes());
        for v in [shape, source, 35] {
            tone.extend(v.to_be_bytes());
        }
        tone.extend(lines.to_be_bytes());
        for v in [1, 0, angle, 30, 0, 0, 0, 0, 0, 0, 0] {
            tone.extend(v.to_be_bytes());
        }
        assert_eq!(tone.len(), 76);
        let mut info = Vec::new();
        for (name, data) in [("EffectEdge", &[0u8; 24][..]), ("EffectTone", &tone)] {
            info.extend((name.len() as u32).to_be_bytes());
            info.extend(name.encode_utf16().flat_map(u16::to_be_bytes));
            info.extend(data);
        }
        [&(info.len() as u32 + 8).to_be_bytes()[..], &2u32.to_be_bytes(), &info].concat()
    }

    #[test]
    fn test_layer_tones_are_imported() {
        let tone_of = |attached: i64, info: Vec<u8>, dpi: u32| {
            let row = SqlRow::from([
                ("LayerEffectAttached".to_string(), Value::Integer(attached)),
                ("LayerEffectInfo".to_string(), Value::Blob(info)),
            ]);
            parse_csp_layer_tone(&row, dpi)
        };
        let tone = |frequency, angle, dot_shape, density| LayerTone {
            frequency,
            angle,
            dot_shape,
            density,
            white: true,
            reflect_opacity: true,
        };
        let image = build_tone_effect(1, 600.0, 1, 0, 85.0, 45);
        assert_eq!(tone_of(1, image.clone(), 600), Some(tone(85.0, 45.0, ToneDotShape::Circle, None)));
        // The dots keep their size in pixels when the resolutions differ
        assert_eq!(tone_of(1, image.clone(), 300).unwrap().frequency, 42.5);
        let fixed = build_tone_effect(1, 600.0, 4, 2, 60.0, 270);
        assert_eq!(tone_of(1, fixed, 600), Some(tone(60.0, 90.0, ToneDotShape::Line, Some(35.0))));
        // A layer that expresses black only keeps the gaps transparent
        for (color_type, white) in [(0, true), (1, false), (2, false)] {
            let row = SqlRow::from([
                ("LayerEffectAttached".to_string(), Value::Integer(1)),
                ("LayerEffectInfo".to_string(), Value::Blob(image.clone())),
                ("LayerColorTypeIndex".to_string(), Value::Integer(color_type)),
                ("LayerColorTypeWhiteChecked".to_string(), Value::Integer(0)),
            ]);
            assert_eq!(parse_csp_layer_tone(&row, 600).unwrap().white, white, "{color_type}");
        }
        let angle = |shape, degrees| {
            tone_of(1, build_tone_effect(1, 600.0, shape, 0, 60.0, degrees), 600).unwrap().angle
        };
        assert_eq!((angle(1, 135), angle(4, 135)), (45.0, 135.0));
        // Hearts have an upside, and unknown shapes are drawn as circles
        assert_eq!((angle(22, 270), angle(6, 270)), (270.0, 90.0));
        let shape = |n| tone_of(1, build_tone_effect(1, 600.0, n, 0, 60.0, 0), 600).unwrap().dot_shape;
        assert_eq!([shape(3), shape(7), shape(21), shape(22), shape(24)], [
            ToneDotShape::Diamond,
            ToneDotShape::Noise,
            ToneDotShape::Gem,
            ToneDotShape::Heart,
            ToneDotShape::Spades,
        ]);
        assert_eq!([shape(0), shape(25), shape(u32::MAX)], [ToneDotShape::Circle; 3]);
        // Only the brightness: the layers below show between the dots
        assert!(!tone_of(1, build_tone_effect(1, 600.0, 1, 1, 60.0, 0), 600).unwrap().white);
        for (on, expected) in [(1u32, true), (0, false)] {
            let mut info = image.clone();
            info.extend(18u32.to_be_bytes());
            info.extend("EffectApplyOpacity".encode_utf16().flat_map(u16::to_be_bytes));
            info.extend([8, on].map(u32::to_be_bytes).concat());
            assert_eq!(tone_of(1, info, 600).unwrap().reflect_opacity, expected);
        }
        // Six lines at 36 dpi are six pixels, like twelve at the 72 dpi of the renderer
        let coarse = build_tone_effect(1, 36.0, 1, 0, 6.0, 45);
        assert_eq!(tone_of(1, coarse, 36).unwrap().frequency, 12.0);
        // Switched off for the layer or in the section
        assert_eq!(tone_of(0, image.clone(), 600), None);
        assert_eq!(tone_of(1, build_tone_effect(0, 600.0, 1, 0, 85.0, 45), 600), None);
        // Unusable numbers and cut-off data
        for (dpi, lines) in [(0.0, 85.0), (600.0, 0.0), (600.0, -5.0), (f64::NAN, 85.0), (600.0, f64::MAX)] {
            assert_eq!(tone_of(1, build_tone_effect(1, dpi, 1, 0, lines, 45), 600), None, "{dpi} {lines}");
        }
        for len in 0..image.len() - 32 {
            assert_eq!(tone_of(1, image[..len].to_vec(), 600), None, "{len} bytes");
        }
    }

    #[test]
    fn test_palette_colors_become_the_nearest_label() {
        let label_of = |on: i64, rgb: [i64; 3]| {
            let mut row = SqlRow::from([("LayerUsePaletteColor".to_string(), Value::Integer(on))]);
            for (key, v) in ["LayerPaletteRed", "LayerPaletteGreen", "LayerPaletteBlue"].iter().zip(rgb) {
                row.insert(key.to_string(), Value::Integer(v * 0x0101_0101));
            }
            csp_color_label(&row)
        };
        // The colors that CSP offers first
        assert_eq!(label_of(1, [255, 90, 90]), Some(LayerColorLabel::Red));
        assert_eq!(label_of(1, [120, 120, 255]), Some(LayerColorLabel::Blue));
        // The app's own swatches
        for (rgb, label) in [
            ([0xe0, 0x55, 0x55], LayerColorLabel::Red),
            ([0xe5, 0x8a, 0x3c], LayerColorLabel::Orange),
            ([0xdf, 0xbe, 0x3a], LayerColorLabel::Yellow),
            ([0x4c, 0xae, 0x6b], LayerColorLabel::Green),
            ([0x38, 0xb2, 0xac], LayerColorLabel::Cyan),
            ([255, 90, 120], LayerColorLabel::Red),
            ([0, 0, 0], LayerColorLabel::Gray),
            ([255, 255, 255], LayerColorLabel::Gray),
        ] {
            assert_eq!(label_of(1, rgb), Some(label), "{rgb:?}");
        }
        assert_eq!(label_of(0, [255, 90, 90]), None);
        // Damaged values
        assert_eq!(label_of(1, [-1, i64::MAX / 0x0101_0101, 0]), Some(LayerColorLabel::Green));
        assert_eq!(csp_color_label(&SqlRow::new()), None);
    }

    #[test]
    fn test_labels_and_reference_layers_reach_the_ink_file() {
        let parsed = parse_balloon_document(
            "INSERT INTO Layer VALUES (4, 'Group', 1, 5, 6, 0, 1, 0, 0, NULL, 256, 0, NULL, NULL);
             INSERT INTO Layer VALUES (5, 'Lines', 0, 0, 0, 1, 1, 0, 0, NULL, 256, 0, NULL, NULL);
             INSERT INTO Layer VALUES (6, 'Plain', 0, 0, 0, 1, 1, 0, 0, NULL, 256, 0, NULL, NULL);
             ALTER TABLE Layer ADD COLUMN ReferLayer INTEGER;
             ALTER TABLE Layer ADD COLUMN LayerUsePaletteColor INTEGER;
             ALTER TABLE Layer ADD COLUMN LayerPaletteRed INTEGER;
             ALTER TABLE Layer ADD COLUMN LayerPaletteGreen INTEGER;
             ALTER TABLE Layer ADD COLUMN LayerPaletteBlue INTEGER;
             UPDATE Layer SET ReferLayer = 1 WHERE MainId IN (3, 5);
             UPDATE Layer SET LayerUsePaletteColor = 1, LayerPaletteRed = 4294967295,
                 LayerPaletteGreen = 0, LayerPaletteBlue = 0 WHERE MainId IN (4, 5);",
            &build_test_balloon(100),
        );
        let (doc, _) = crate::native_docs::hydrate_assembled_document(parsed, "d", "d", 1);
        let bytes = ink_engine::io::serialize_ink_document(&doc, 1, None).unwrap().bytes;
        let saved = ink_engine::io::parse_ink_document(&bytes, "d", "d", 1).unwrap();
        for doc in [&doc, &saved] {
            let marks = |name: &str| {
                let meta = &doc.layers.iter().find(|l| l.meta.name == name).unwrap().meta;
                (meta.color_label, meta.is_reference)
            };
            assert_eq!(marks("Group"), (Some(LayerColorLabel::Red), None));
            assert_eq!(marks("Lines"), (Some(LayerColorLabel::Red), Some(true)));
            assert_eq!(marks("Plain"), (None, None));
            // Turning the mark off again takes one layer, not three
            assert_eq!(marks("Speech"), (None, Some(true)));
            assert_eq!(marks("Speech (Text)"), (None, None));
            assert_eq!(marks("Speech (Balloon)"), (None, None));
        }
    }

    #[test]
    fn test_tones_reach_the_document_and_the_ink_file() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE Canvas (CanvasWidth REAL, CanvasHeight REAL, CanvasResolution REAL,
                CanvasUnit INTEGER, CanvasRootFolder INTEGER);
            CREATE TABLE Layer (MainId INTEGER, LayerName TEXT, LayerFolder INTEGER,
                LayerFirstChildIndex INTEGER, LayerNextIndex INTEGER, LayerType INTEGER,
                LayerVisibility INTEGER, LayerEffectAttached INTEGER, LayerEffectInfo BLOB);
            INSERT INTO Canvas VALUES (256, 256, 600.0, 0, 1);
            INSERT INTO Layer VALUES (1, '', 1, 2, 0, 256, 1, NULL, NULL);
            INSERT INTO Layer VALUES (2, 'Plain', 0, 0, 3, 1, 1, NULL, NULL);
            INSERT INTO Layer VALUES (3, 'Gray', 0, 0, 4, 1, 1, 1, NULL);
            INSERT INTO Layer VALUES (4, 'Fixed', 0, 0, 0, 1, 1, 1, NULL);",
        )
        .unwrap();
        for (id, source) in [(3, 0), (4, 2)] {
            conn.execute(
                "UPDATE Layer SET LayerEffectInfo = ?1 WHERE MainId = ?2",
                rusqlite::params![build_tone_effect(1, 600.0, 2, source, 60.0, 45), id],
            )
            .unwrap();
        }
        let sqlite = conn.serialize(DatabaseName::Main).unwrap().to_vec();
        let mut clip = b"CSFCHUNK".to_vec();
        clip.extend([0u8; 16]);
        clip.extend(build_chunk(b"SQLi", &sqlite));

        let parsed = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        let (doc, _) = crate::native_docs::hydrate_assembled_document(parsed, "d", "d", 1);
        let bytes = ink_engine::io::serialize_ink_document(&doc, 1, None).unwrap().bytes;
        let saved = ink_engine::io::parse_ink_document(&bytes, "d", "d", 1).unwrap();
        for doc in [&doc, &saved] {
            let settings = |name: &str| {
                let meta = &doc.layers.iter().find(|l| l.meta.name == name).unwrap().meta;
                (meta.tone_enabled, meta.tone_white, meta.is_tone_layer, meta.tone_dot_shape, meta.tone_density)
            };
            let square = Some(ToneDotShape::Square);
            assert_eq!(settings("Plain"), (None, None, None, None, None));
            assert_eq!(settings("Gray"), (Some(true), Some(true), Some(false), square, None));
            assert_eq!(settings("Fixed"), (Some(true), Some(true), Some(true), square, Some(35.0)));
        }
    }

    struct FrameClip<'a> {
        visibility: i64,
        masking: i64,
        mask_blocks: Option<&'a [u8]>,
        border_blocks: Option<&'a [u8]>,
        /// The layer row refers to a mask at all.
        mask_record: bool,
        /// Mask pixels without a block are revealed.
        mask_default: bool,
        vectors: &'a [u8],
        /// A second vector record whose data is absent from the file.
        lost_vectors: bool,
        /// Extra statements for the layer tables.
        sql: &'a str,
    }

    impl<'a> FrameClip<'a> {
        /// Enabled mask, no rasters.
        fn new(vectors: &'a [u8]) -> Self {
            Self {
                visibility: 3,
                masking: 114,
                mask_blocks: None,
                border_blocks: None,
                mask_record: true,
                mask_default: false,
                vectors,
                lost_vectors: false,
                sql: "",
            }
        }
    }

    fn build_clip(spec: FrameClip) -> Vec<u8> {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Canvas (
                CanvasWidth REAL, CanvasHeight REAL, CanvasResolution REAL,
                CanvasUnit INTEGER, CanvasRootFolder INTEGER
            );
            CREATE TABLE Layer (
                MainId INTEGER, LayerName TEXT, LayerFolder INTEGER, LayerFirstChildIndex INTEGER,
                LayerNextIndex INTEGER, LayerType INTEGER, LayerVisibility INTEGER, LayerMasking INTEGER,
                LayerLayerMaskMipmap INTEGER, ComicFrameLineMipmap INTEGER,
                LayerMaskOffsetX INTEGER, LayerMaskOffsetY INTEGER,
                LayerMaskOffscrOffsetX INTEGER, LayerMaskOffscrOffsetY INTEGER,
                FilterLayerInfo BLOB, LayerClip INTEGER DEFAULT 0,
                ComicFrameColorTypeIndex INTEGER DEFAULT 0
            );
            CREATE TABLE Mipmap (MainId INTEGER, BaseMipmapInfo INTEGER);
            CREATE TABLE MipmapInfo (MainId INTEGER, Offscreen INTEGER, ThisScale REAL, NextIndex INTEGER);
            CREATE TABLE Offscreen (MainId INTEGER, LayerId INTEGER, BlockData TEXT, Attribute BLOB);
            CREATE TABLE VectorObjectList (MainId INTEGER, LayerId INTEGER, VectorData BLOB);
            INSERT INTO Canvas VALUES (512, 256, 600.0, 0, 1);
            INSERT INTO Layer VALUES (1, '', 1, 3, 0, 256, 1, 0, 0, 0, 0, 0, 0, 0, NULL, 0, 0);
            INSERT INTO Layer VALUES (3, 'Frame', 1, 0, 0, 0, 0, 0, 20, 30, 0, 0, 0, 0, NULL, 0, 0);
            INSERT INTO Mipmap VALUES (20, 200);
            INSERT INTO MipmapInfo VALUES (200, 2000, 100.0, 0);
            INSERT INTO Mipmap VALUES (30, 300);
            INSERT INTO MipmapInfo VALUES (300, 3000, 100.0, 0);
            INSERT INTO VectorObjectList VALUES (1, 3, CAST('ext_vec' AS BLOB));
            ",
        )
        .unwrap();
        conn.execute(
            "UPDATE Layer SET LayerVisibility = ?1, LayerMasking = ?2 WHERE MainId = 3",
            [spec.visibility, spec.masking],
        )
        .unwrap();
        conn.execute_batch(spec.sql).unwrap();
        if spec.lost_vectors {
            conn.execute("INSERT INTO VectorObjectList VALUES (2, 3, CAST('ext_lost' AS BLOB))", [])
                .unwrap();
        }
        if !spec.mask_record {
            conn.execute("UPDATE Layer SET LayerLayerMaskMipmap = 0", []).unwrap();
        }
        // Without blocks, the offscreen points at block data that is absent from the file
        let attr = build_real_csp_offscreen_attribute(512, 256, 1, false, 0, &[]);
        let mask_attr =
            build_real_csp_offscreen_attribute(512, 256, 1, spec.mask_default, u32::MAX, &[]);
        for (id, ext, attr) in [(2000, "ext_mask", &mask_attr), (3000, "ext_border", &attr)] {
            conn.execute(
                "INSERT INTO Offscreen VALUES (?1, 3, ?2, ?3)",
                rusqlite::params![id, ext, attr.as_slice()],
            )
            .unwrap();
        }
        let sqlite_bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();

        let mut clip = Vec::new();
        clip.extend_from_slice(b"CSFCHUNK");
        clip.extend_from_slice(&[0u8; 16]);
        clip.extend_from_slice(&build_exta("ext_vec", spec.vectors));
        for (ext, blocks) in [("ext_mask", spec.mask_blocks), ("ext_border", spec.border_blocks)] {
            if let Some(payload) = blocks {
                clip.extend_from_slice(&build_exta(ext, payload));
            }
        }
        clip.extend_from_slice(&build_chunk(b"SQLi", &sqlite_bytes));
        clip.extend_from_slice(&build_chunk(b"Foot", &[]));
        clip
    }

    #[test]
    fn test_frame_panel_vectors_are_parsed() {
        let vectors = build_frame_vector_object(
            &[(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)],
            6.0,
        );
        let panels = parse_frame_vector_panels(&vectors);
        assert_eq!(panels.len(), 1);
        assert_eq!(panels[0].points.len(), 4);
        assert_eq!(panels[0].line_width, 6.0);
        assert!(parse_frame_vector_panels(&vectors[..vectors.len() - 1]).is_empty());
    }

    #[test]
    fn test_frame_folder_without_rasters_imports_as_native_frame_folder() {
        let clip = build_frame_folder_clip(3, 114, None, None);
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!((doc.width, doc.height), (512, 256));

        // One native frame folder: no raster border layer, no CSP panel mask
        assert_eq!(doc.layers.len(), 1);
        let folder = &doc.layers[0];
        assert_eq!(folder.layer_type, "frame-folder");
        assert!(folder.mask.is_none());
        let frames = folder.comic_frames.as_ref().expect("comic frames");
        assert_eq!(frames.len(), 1);
        let f = &frames[0];
        assert_eq!(f.layer_id, folder.id);
        assert_eq!(
            f.polygon.iter().map(|p| (p.x, p.y)).collect::<Vec<_>>(),
            vec![(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)]
        );
        assert_eq!(f.border_width, 6.0);
        assert!(f.clip_children);
        assert_eq!(f.fill_background, Some(false));
        // App default gutters (3 mm / 5 mm) at 600 dpi
        assert!((f.gutter_vertical - 70.866).abs() < 0.01);
        assert!((f.gutter_horizontal - 118.11).abs() < 0.01);
    }

    #[test]
    fn test_native_frames_do_not_clip_when_csp_mask_is_disabled() {
        let clip = build_frame_folder_clip(1, 2, None, None);
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(doc.layers.len(), 1);
        let frames = doc.layers[0].comic_frames.as_ref().expect("comic frames");
        assert!(!frames[0].clip_children);
    }

    #[test]
    fn test_native_frames_do_not_clip_without_a_mask_record() {
        let vectors = build_frame_vector_object(
            &[(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)],
            6.0,
        );
        let clip = build_clip(FrameClip { visibility: 1, masking: 0, mask_record: false, ..FrameClip::new(&vectors) });
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert!(!doc.layers[0].comic_frames.as_ref().expect("comic frames")[0].clip_children);
    }

    #[test]
    fn test_mask_that_reveals_everything_without_blocks_is_kept() {
        let vectors = build_frame_vector_object(
            &[(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)],
            6.0,
        );
        let clip = build_clip(FrameClip { mask_default: true, ..FrameClip::new(&vectors) });
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(doc.layers.len(), 1);
        assert!(doc.layers[0].comic_frames.is_none());
        let mask = doc.layers[0].mask.as_ref().expect("CSP panel mask");
        assert!(mask.gray.iter().all(|&v| v == 255));
    }

    #[test]
    fn test_frame_borders_keep_their_color() {
        let mut vectors = build_frame_vector_object(
            &[(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)],
            2.0,
        );
        for (at, channel) in [(40, 0xffu8), (44, 0x26), (48, 0x80)] {
            vectors[at..at + 4].fill(channel);
        }
        for (color_type, expected) in [(0, "#ff2680"), (1, "#717171"), (2, "#000000")] {
            let sql = format!("UPDATE Layer SET ComicFrameColorTypeIndex = {color_type};");
            let clip = build_clip(FrameClip { sql: &sql, ..FrameClip::new(&vectors) });
            let doc = parse_clip_assembled(&clip).unwrap();
            let frame = &doc.layers[0].comic_frames.as_ref().expect("comic frames")[0];
            assert_eq!(frame.stroke_color.as_deref(), Some(expected));
        }

        // Folders with too many panels get a painted border. The reference mark stays on the folder.
        let many = vectors.repeat(MAX_NATIVE_FRAMES + 1);
        let sql = "ALTER TABLE Layer ADD COLUMN ReferLayer INTEGER; UPDATE Layer SET ReferLayer = 1;";
        let doc = parse_clip_assembled(&build_clip(FrameClip { sql, ..FrameClip::new(&many) })).unwrap();
        assert!(doc.layers.iter().all(|l| l.is_reference != l.name.ends_with("(Border)")));
        let border = doc.layers.iter().find(|l| l.name.ends_with("(Border)")).expect("border");
        let tile = border.tiles.iter().find(|t| (t.tx, t.ty) == (0, 0)).expect("border tile");
        let at = (50 * TILE_SIZE + 200) * 4;
        assert_eq!(tile.rgba[at..at + 4], [0xff, 0x26, 0x80, 255]);
    }

    #[test]
    fn test_moved_frame_folder_moves_its_panels() {
        let vectors = build_frame_vector_object(
            &[(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)],
            6.0,
        );
        let moved = FrameClip {
            sql: "UPDATE Layer SET LayerMaskOffsetX = -40, LayerMaskOffsetY = 30,
                LayerMaskOffscrOffsetX = 40, LayerMaskOffscrOffsetY = -30 WHERE MainId = 3;",
            ..FrameClip::new(&vectors)
        };
        let doc = parse_clip_assembled(&build_clip(moved)).expect("parse_clip_assembled failed");
        let frame = &doc.layers[0].comic_frames.as_ref().expect("comic frames")[0];
        assert_eq!((frame.polygon[0].x, frame.polygon[0].y), (60.0, 80.0));
        assert_eq!((frame.polygon[2].x, frame.polygon[2].y), (260.0, 230.0));
    }

    #[test]
    fn test_canvas_larger_than_the_engine_limit_is_refused() {
        let vectors = build_frame_vector_object(&[(1.0, 1.0), (9.0, 1.0), (9.0, 9.0)], 1.0);
        let open = |sql| parse_clip_assembled(&build_clip(FrameClip { sql, ..FrameClip::new(&vectors) }));
        assert_eq!(open("UPDATE Canvas SET CanvasHeight = 20000").unwrap().height, 20000);
        let error = open("UPDATE Canvas SET CanvasHeight = 36292").err().unwrap();
        assert!(error.contains("512 x 36292 px"), "{error}");
        // 100 cm at 600 dpi
        let error = open("UPDATE Canvas SET CanvasWidth = 100, CanvasHeight = 1, CanvasUnit = 1");
        assert!(error.err().unwrap().contains("23622 x 236 px"));
    }

    #[test]
    fn test_correction_layers_are_left_out_and_counted() {
        let vectors = build_frame_vector_object(
            &[(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)],
            6.0,
        );
        // A visible and a hidden one above the frame folder, and a layer without settings
        let spec = FrameClip {
            sql: "UPDATE Layer SET LayerNextIndex = 4 WHERE MainId = 3;
                INSERT INTO Layer VALUES (4, 'Tone Curve', 0, 0, 5, 4098, 1, 0, 0, 0, 0, 0, 0, 0, x'01', 0, 0);
                INSERT INTO Layer VALUES (5, 'Balance', 0, 0, 6, 4096, 0, 0, 0, 0, 0, 0, 0, 0, x'01', 0, 0);
                INSERT INTO Layer VALUES (6, 'Ink', 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, x'', 0, 0);",
            ..FrameClip::new(&vectors)
        };
        let (doc, skipped) = parse_clip_with_skipped(&build_clip(spec)).expect("parse failed");
        let names: Vec<_> = doc.layers.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(names, ["Ink", "Frame"]);
        assert_eq!(skipped, 1);
    }

    #[test]
    fn test_layers_clipped_to_a_correction_layer_are_released() {
        let vectors = build_frame_vector_object(&[(1.0, 1.0), (9.0, 1.0), (9.0, 9.0)], 1.0);
        let mut planes = vec![0u8; TILE_PIXELS * 5];
        planes[20 * TILE_SIZE + 20] = 255;
        let border = build_block_payload(&planes);
        let layers_after = |curve_clip: i64, curve_visible: i64| -> (Vec<String>, Vec<String>) {
            // From bottom to top: Frame, Base, Shadow (clipped), Curve, Glow and Folder (clipped), Top
            let sql = format!(
                "UPDATE Layer SET LayerNextIndex = 4 WHERE MainId = 3;
                INSERT INTO Layer (MainId, LayerName, LayerFolder, LayerFirstChildIndex,
                    LayerNextIndex, LayerType, LayerVisibility, FilterLayerInfo, LayerClip) VALUES
                    (4, 'Base', 0, 0, 5, 1, 1, NULL, 0), (5, 'Shadow', 0, 0, 6, 1, 1, NULL, 1),
                    (6, 'Curve', 0, 0, 7, 4098, {curve_visible}, x'01', {curve_clip}),
                    (7, 'Folder', 1, 10, 8, 0, 1, NULL, 1), (8, 'Glow', 0, 0, 9, 1, 1, NULL, 1),
                    (9, 'Top', 0, 0, 0, 1, 1, NULL, 0), (10, 'Child', 0, 0, 0, 1, 1, NULL, 0);
                UPDATE Layer SET ComicFrameLineMipmap = 30 WHERE MainId = 7;"
            );
            let spec = FrameClip { sql: &sql, border_blocks: Some(&border), ..FrameClip::new(&vectors) };
            let doc = parse_clip_assembled(&build_clip(spec)).expect("parse_clip_assembled failed");
            assert_eq!(doc.layers.len(), 9);
            let names = |keep: fn(&AssembledLayer) -> bool| {
                doc.layers.iter().filter(|l| keep(l)).map(|l| l.name.clone()).collect::<Vec<_>>()
            };
            (names(|l| l.clipped), names(|l| !l.visible))
        };
        let (clipped, hidden) = layers_after(0, 1);
        assert_eq!(clipped, ["Shadow"]);
        assert!(hidden.is_empty());
        // A hidden base hides what is clipped to it
        assert_eq!(layers_after(0, 0).1, ["Glow", "Folder (Border)", "Folder"]);
        // A clipped correction layer was not their base
        let (clipped, hidden) = layers_after(1, 0);
        assert_eq!(clipped, ["Glow", "Folder", "Shadow"]);
        assert!(hidden.is_empty());
    }

    #[test]
    fn test_damaged_frame_vectors_yield_no_panels() {
        let square = [(10.0, 10.0), (90.0, 10.0), (90.0, 90.0), (10.0, 90.0)];
        let one = build_frame_vector_object(&square, 6.0);
        let two = one.repeat(2);
        assert_eq!(parse_frame_vector_panels(&two).len(), 2);
        for len in 0..two.len() {
            let expected = if len % one.len() == 0 { len / one.len() } else { 0 };
            assert_eq!(parse_frame_vector_panels(&two[..len]).len(), expected, "cut at {len}");
        }

        // Header size, point size and point count of the second object
        for (field, value) in [(0, 0u32), (0, u32::MAX), (8, 0), (8, u32::MAX), (16, u32::MAX)] {
            let mut bad = two.clone();
            let at = one.len() + field;
            bad[at..at + 4].copy_from_slice(&value.to_be_bytes());
            assert!(parse_frame_vector_panels(&bad).is_empty(), "field {field} = {value}");
        }

        // A line is no panel, and unusable points are left out
        assert!(parse_frame_vector_panels(&build_frame_vector_object(&square[..2], 6.0)).is_empty());
        let mut nan = square.to_vec();
        nan.push((f64::NAN, 50.0));
        assert_eq!(parse_frame_vector_panels(&build_frame_vector_object(&nan, 6.0))[0].points.len(), 4);
        let no_width = parse_frame_vector_panels(&build_frame_vector_object(&square, f64::NAN));
        assert_eq!(no_width[0].line_width, 0.0);

        // Too many points in total
        let ring = vec![(50.0, 50.0); 1000];
        let big = build_frame_vector_object(&ring, 6.0);
        assert_eq!(parse_frame_vector_panels(&big.repeat(65)).len(), 65);
        assert!(parse_frame_vector_panels(&big.repeat(66)).is_empty());
    }

    #[test]
    fn test_one_unreadable_vector_record_discards_all_panels_of_the_folder() {
        let square = [(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)];
        let vectors = build_frame_vector_object(&square, 6.0);
        let clip = build_clip(FrameClip { lost_vectors: true, ..FrameClip::new(&vectors) });
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert!(doc.layers.iter().all(|l| l.comic_frames.is_none()));
    }

    #[test]
    fn test_border_that_would_repaint_the_canvas_many_times_is_left_out() {
        let zigzag: Vec<(f64, f64)> = (0..2000)
            .map(|i| if i % 2 == 0 { (0.0, i as f64 / 8.0) } else { (512.0, i as f64 / 8.0) })
            .collect();
        let vectors = build_frame_vector_object(&zigzag, 900.0);
        let clip = build_clip(FrameClip::new(&vectors));
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(doc.layers.len(), 2);
        assert!(doc.layers[0].tiles.is_empty());
    }

    #[test]
    fn test_rasters_without_pixels_do_not_hide_the_panels() {
        // A stored block with has_data = 0
        let mut empty = Vec::new();
        empty.extend_from_slice(tag_block_begin());
        empty.extend_from_slice(&[0u8; 20]);
        empty.extend_from_slice(tag_block_end());
        let clip = build_frame_folder_clip(3, 114, Some(&empty), Some(&empty));
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(doc.layers.len(), 1);
        assert!(doc.layers[0].comic_frames.as_ref().expect("comic frames")[0].clip_children);

        let mut planes = vec![0u8; TILE_PIXELS * 5];
        planes[20 * TILE_SIZE + 20] = 255;
        let border = build_block_payload(&planes);
        let clip = build_frame_folder_clip(3, 114, Some(&empty), Some(&border));
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(doc.layers[1].mask.as_ref().unwrap().gray[120 * 512 + 200], 255);
    }

    #[test]
    fn test_oversized_frame_folders_fall_back_to_rasters() {
        let square = [(100.0, 50.0), (300.0, 50.0), (300.0, 200.0), (100.0, 200.0)];
        let many = build_frame_vector_object(&square, 6.0).repeat(MAX_NATIVE_FRAMES + 1);
        let circle: Vec<(f64, f64)> = (0..=MAX_NATIVE_FRAME_POINTS)
            .map(|i| {
                let a = i as f64 / (MAX_NATIVE_FRAME_POINTS + 1) as f64 * std::f64::consts::TAU;
                (200.0 + 80.0 * a.cos(), 120.0 + 80.0 * a.sin())
            })
            .collect();
        let circle = build_frame_vector_object(&circle, 6.0);
        for (vectors, mask_record) in [(&many, true), (&many, false), (&circle, true), (&circle, false)] {
            let clip = build_clip(FrameClip { mask_record, ..FrameClip::new(vectors) });
            let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
            assert_eq!(doc.layers.len(), 2);
            let folder = &doc.layers[1];
            assert!(folder.comic_frames.is_none());
            assert_eq!(layer_alpha(&doc.layers[0], 200, 120), 0);
            if !mask_record {
                assert!(folder.mask.is_none());
                continue;
            }
            let mask = folder.mask.as_ref().expect("mask from vectors");
            assert!(mask.enabled);
            assert_eq!(mask.gray[120 * 512 + 200], 255);
            assert_eq!(mask.gray[20 * 512 + 50], 0);
        }
    }

    /// Alpha of the pixel (x, y) of a raster layer.
    fn layer_alpha(layer: &AssembledLayer, x: usize, y: usize) -> u8 {
        layer
            .tiles
            .iter()
            .find(|t| t.tx == (x / TILE_SIZE) as i32 && t.ty == (y / TILE_SIZE) as i32)
            .map_or(0, |t| t.rgba[((y % TILE_SIZE) * TILE_SIZE + x % TILE_SIZE) * 4 + 3])
    }

    #[test]
    fn test_frame_folder_with_vectors_and_rasters_keeps_the_rasters() {
        // The mask reveals the left tile only, including a break-out area above the panel
        let mask_blocks = build_block_payload(&vec![255u8; TILE_PIXELS]);
        // The border raster has ink at (20, 20), away from the panel outline
        let mut planes = vec![0u8; TILE_PIXELS * 5];
        planes[20 * TILE_SIZE + 20] = 255;
        let border_blocks = build_block_payload(&planes);

        let clip = build_frame_folder_clip(3, 114, Some(&mask_blocks), Some(&border_blocks));
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(doc.layers.len(), 2);
        assert_eq!(layer_alpha(&doc.layers[0], 20, 20), 255);
        assert_eq!(layer_alpha(&doc.layers[0], 100, 120), 0);
        let folder = &doc.layers[1];
        assert_eq!(folder.layer_type, "folder");
        assert!(folder.comic_frames.is_none());
        let mask = folder.mask.as_ref().expect("CSP panel mask");
        assert!(mask.enabled);
        assert_eq!(mask.gray[20 * 512 + 50], 255);
        assert_eq!(mask.gray[120 * 512 + 280], 0);

        // A mask disabled in CSP stays disabled
        let clip = build_frame_folder_clip(1, 2, Some(&mask_blocks), Some(&border_blocks));
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert!(!doc.layers[1].mask.as_ref().expect("CSP panel mask").enabled);
    }

    #[test]
    fn test_frame_folder_with_only_one_raster_stays_a_raster_folder() {
        // Mask only: no border is invented, it may be turned off in CSP
        let mask_blocks = build_block_payload(&vec![255u8; TILE_PIXELS]);
        let clip = build_frame_folder_clip(3, 114, Some(&mask_blocks), None);
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(doc.layers.len(), 1);
        assert_eq!(doc.layers[0].layer_type, "folder");
        assert_eq!(doc.layers[0].mask.as_ref().unwrap().gray[20 * 512 + 50], 255);

        // Border only: the mask reveals the panel interiors
        let mut planes = vec![0u8; TILE_PIXELS * 5];
        planes[20 * TILE_SIZE + 20] = 255;
        let border_blocks = build_block_payload(&planes);
        let clip = build_frame_folder_clip(3, 114, None, Some(&border_blocks));
        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        assert_eq!(layer_alpha(&doc.layers[0], 20, 20), 255);
        assert_eq!(layer_alpha(&doc.layers[0], 100, 120), 0);
        assert!(doc.layers[1].comic_frames.is_none());
        let mask = doc.layers[1].mask.as_ref().unwrap();
        assert_eq!(mask.gray[120 * 512 + 200], 255);
        assert_eq!(mask.gray[20 * 512 + 50], 0);
    }

    /// CSP `TextLayerAttributes`: little-endian `[u32 id][u32 size][payload]` records.
    fn build_text_attributes(
        font: &str,
        size_x100: i32,
        bounds: [i32; 4],
        image_offscreen: i32,
    ) -> Vec<u8> {
        let mut out = Vec::new();
        let mut rec = |id: u32, data: &[u8]| {
            out.extend_from_slice(&id.to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(data);
        };
        rec(0x0b, &[0u8; 34]);
        rec(0x1f, font.as_bytes());
        rec(0x20, &size_x100.to_le_bytes());
        rec(
            0x2a,
            &bounds
                .iter()
                .flat_map(|v| v.to_le_bytes())
                .collect::<Vec<_>>(),
        );
        rec(0x32, &image_offscreen.to_le_bytes());
        out
    }

    #[test]
    fn test_text_layers_import_as_native_text_with_csp_rendering() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Canvas (
                CanvasWidth REAL, CanvasHeight REAL, CanvasResolution REAL,
                CanvasUnit INTEGER, CanvasRootFolder INTEGER
            );
            CREATE TABLE Layer (
                MainId INTEGER, LayerName TEXT, LayerFolder INTEGER, LayerFirstChildIndex INTEGER,
                LayerNextIndex INTEGER, LayerType INTEGER, LayerVisibility INTEGER,
                LayerColorTypeIndex INTEGER, LayerColorTypeBlackChecked INTEGER,
                LayerColorTypeWhiteChecked INTEGER, TextLayerString BLOB, TextLayerAttributes BLOB
            );
            CREATE TABLE Offscreen (MainId INTEGER, LayerId INTEGER, BlockData TEXT, Attribute BLOB);
            INSERT INTO Canvas VALUES (512, 256, 600.0, 0, 1);
            INSERT INTO Layer VALUES (1, '', 1, 3, 0, 256, 1, NULL, NULL, NULL, NULL, NULL);
            ",
        )
        .unwrap();
        let speech = build_text_attributes("Test Comic Regular", 1200, [100, 40, 164, 72], 2000);
        let mut story = build_text_attributes("Tahoma Regular", 600, [10, 200, 74, 232], 3000);
        // Turned by a quarter: the rendering starts 16 px further right and higher
        story.extend([0x3au32, 4, 2700, 0x3f, 8, 64, 32].iter().flat_map(|v| v.to_le_bytes()));
        conn.execute(
            "INSERT INTO Layer VALUES (3, 'Speech', 0, 0, 4, 0, 1, 2, 1, 1, CAST('Hi\r\nthere' AS BLOB), ?1)",
            rusqlite::params![speech.as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO Layer VALUES (4, 'Story', 0, 0, 0, 800, 1, 2, 1, 1, CAST('Page 1' AS BLOB), ?1)",
            rusqlite::params![story.as_slice()],
        )
        .unwrap();
        let attr = build_real_csp_offscreen_attribute(64, 32, 1, false, 0, &[]);
        for (id, layer, ext) in [(2000, 3, "ext_speech"), (3000, 4, "ext_story")] {
            conn.execute(
                "INSERT INTO Offscreen VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![id, layer, ext, attr.as_slice()],
            )
            .unwrap();
        }
        let sqlite_bytes = conn.serialize(DatabaseName::Main).unwrap().to_vec();

        // 1-plane 1-bit ink tile: pixel (0, 0) of the text box inked
        let mut ink = vec![0u8; 8192];
        ink[0] = 0x80;
        let mut clip = Vec::new();
        clip.extend_from_slice(b"CSFCHUNK");
        clip.extend_from_slice(&[0u8; 16]);
        clip.extend_from_slice(&build_exta("ext_speech", &build_block_payload(&ink)));
        clip.extend_from_slice(&build_exta("ext_story", &build_block_payload(&ink)));
        clip.extend_from_slice(&build_chunk(b"SQLi", &sqlite_bytes));
        clip.extend_from_slice(&build_chunk(b"Foot", &[]));

        let doc = parse_clip_assembled(&clip).expect("parse_clip_assembled failed");
        let speech = doc.layers.iter().find(|l| l.name == "Speech").unwrap();
        assert_eq!(speech.layer_type, "text");
        assert!(speech.visible);
        let td = speech.text_data.as_ref().unwrap();
        assert_eq!(td["text"], "Hi\nthere");
        assert_eq!(td["fontFamily"], "'Test Comic', system-ui, sans-serif");
        assert_eq!(td["fontSize"], 100.0); // 12 pt at 600 dpi
        assert_eq!((td["x"].clone(), td["y"].clone()), (100.into(), 40.into()));
        assert_eq!(td["color"], "#000000");

        // CSP's rendering lands at the text box origin
        let tile = speech
            .tiles
            .iter()
            .find(|t| (t.tx, t.ty) == (0, 0))
            .unwrap();
        let i = (40 * TILE_SIZE + 100) * 4;
        assert_eq!(&tile.rgba[i..i + 4], &[0, 0, 0, 255]);

        // Story Information text is kept but hidden, as CSP does not draw it on the page
        let story = doc.layers.iter().find(|l| l.name == "Story").unwrap();
        assert_eq!(story.layer_type, "text");
        assert!(!story.visible);
        assert_eq!(story.text_data.as_ref().unwrap()["x"], 10);
        let tile = story.tiles.iter().find(|t| (t.tx, t.ty) == (0, 0)).unwrap();
        let i = (184 * TILE_SIZE + 26) * 4;
        assert_eq!(&tile.rgba[i..i + 4], &[0, 0, 0, 255]);
    }

    fn text_row(text: &str, attributes: Vec<u8>) -> SqlRow {
        HashMap::from([
            ("TextLayerString".to_string(), Value::Blob(text.as_bytes().to_vec())),
            ("TextLayerAttributes".to_string(), Value::Blob(attributes)),
        ])
    }

    fn first_text(row: &SqlRow) -> Option<CspText> {
        parse_csp_text_layer(row).into_iter().next()
    }

    #[test]
    fn test_turned_texts_are_placed_around_the_center_of_their_box() {
        // (angle x 10, box size, size before turning) of real files. CSP's previews show the same places
        let offset = |angle: i32, (w, h): (i32, i32), size: [i32; 2]| {
            let mut attrs = build_text_attributes("Test Regular", 1200, [100, 40, 100 + w, 40 + h], 2000);
            for (id, data) in [(0x3au32, &[angle][..]), (0x3f, &size)] {
                attrs.extend(id.to_le_bytes());
                attrs.extend((data.len() as u32 * 4).to_le_bytes());
                attrs.extend(data.iter().flat_map(|v| v.to_le_bytes()));
            }
            let text = first_text(&text_row("Hi", attrs)).unwrap();
            assert_eq!((text.left, text.top), (100, 40));
            let (x, y) = text.image_origin();
            (x - 100, y - 40)
        };
        assert_eq!(offset(1800, (2133, 522), [2133, 546]), (0, 0));
        assert_eq!(offset(1591, (773, 500), [773, 625]), (-64, -121));
        assert_eq!(offset(1543, (933, 510), [933, 523]), (-64, -177));
        // Quarter and half turns, both ways
        assert_eq!(offset(2700, (60, 20), [60, 20]), (20, -20));
        assert_eq!(offset(900, (60, 20), [60, 20]), (20, -20));
        assert_eq!(offset(0, (60, 20), [60, 30]), (0, -10));
        assert_eq!(offset(3600, (60, 20), [60, 30]), (0, -10));
        // Damaged values
        for v in [i32::MIN, i32::MAX] {
            offset(v, (60, 20), [v, v]);
        }
        let attrs = build_text_attributes("Test Regular", 1200, [100, 40, 160, 60], 2000);
        assert_eq!(first_text(&text_row("Hi", attrs)).unwrap().image_origin(), (100, 40));
    }

    #[test]
    fn test_damaged_text_attributes_never_panic_and_need_a_text_box() {
        let attrs = build_text_attributes("Test Comic Regular", 1200, [100, 40, 164, 72], 2000);
        let full = first_text(&text_row("Hi", attrs.clone())).expect("text");
        assert_eq!((full.left, full.top), (100, 40));
        assert_eq!(full.image_offscreen, Some(2000));

        // The text box record ends 12 bytes before the end, ahead of the image record
        let box_end = attrs.len() - 12;
        for len in 0..attrs.len() {
            let parsed = first_text(&text_row("Hi", attrs[..len].to_vec()));
            assert_eq!(parsed.is_some(), len >= box_end, "cut at {len}");
            assert_eq!(parsed.and_then(|t| t.image_offscreen), None);
        }

        // A record that claims more bytes than the file has
        let mut oversized = attrs;
        oversized[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(first_text(&text_row("Hi", oversized)).is_none());
    }

    #[test]
    fn test_blank_text_layers_are_not_imported_as_text() {
        let attrs = build_text_attributes("Tahoma", 600, [0, 0, 10, 10], 0);
        assert!(first_text(&text_row(" \r\n ", attrs)).is_none());
    }

    #[test]
    fn test_text_data_falls_back_without_font_and_size_and_drops_quotes() {
        let plain = first_text(&text_row(
            "Hi",
            build_text_attributes("", 0, [5, 6, 10, 10], 0),
        ))
        .expect("text");
        assert_eq!(plain.image_offscreen, None);
        let data = csp_text_to_text_data(&plain, 600);
        assert_eq!(data["fontFamily"], "system-ui, sans-serif");
        assert_eq!(data["fontSize"], 36.0);

        let quoted = first_text(&text_row(
            "Hi",
            build_text_attributes("Bad'\"Font", 1200, [5, 6, 10, 10], 0),
        ))
        .expect("text");
        let data = csp_text_to_text_data(&quoted, 72);
        assert_eq!(data["fontFamily"], "'BadFont', system-ui, sans-serif");
        assert_eq!(data["fontSize"], 12.0);
    }

    /// Balloon object as CSP writes it. Points: (x, y, is_corner).
    fn build_balloon_object(
        (header, kind, flags): (usize, u32, u32),
        points: &[(f64, f64, bool)],
        radius: f64,
        [line, fill]: [[u8; 3]; 2],
    ) -> Vec<u8> {
        let mut out = vec![0u8; header];
        let mut put = |at: usize, bytes: &[u8]| out[at..at + bytes.len()].copy_from_slice(bytes);
        put(0, &(header as u32).to_be_bytes());
        put(8, &88u32.to_be_bytes());
        put(16, &(points.len() as u32).to_be_bytes());
        put(20, &flags.to_be_bytes());
        let bound = |v: f64| (v as i32).to_be_bytes();
        let (xs, ys) = (points.iter().map(|p| p.0), points.iter().map(|p| p.1));
        put(24, &bound(xs.clone().fold(f64::MAX, f64::min)));
        put(28, &bound(ys.clone().fold(f64::MAX, f64::min)));
        put(32, &bound(xs.fold(f64::MIN, f64::max)));
        put(36, &bound(ys.fold(f64::MIN, f64::max)));
        for (i, channel) in line.iter().chain(&fill).enumerate() {
            put(40 + i * 4, &[*channel; 4]);
        }
        put(64, &1f64.to_be_bytes());
        put(header - 24, &kind.to_be_bytes());
        put(header - 12, &radius.to_be_bytes());
        for &(x, y, is_corner) in points {
            let mut point = [0u8; 88];
            point[..8].copy_from_slice(&x.to_be_bytes());
            point[8..16].copy_from_slice(&y.to_be_bytes());
            point[32..36].copy_from_slice(&u32::from(is_corner).to_be_bytes());
            point[36..40].copy_from_slice(&0.5f32.to_be_bytes());
            out.extend_from_slice(&point);
        }
        out
    }

    fn read_balloon(data: &[u8], brushes: &HashMap<i64, PressureSize>) -> Option<Balloon> {
        parse_balloon(data, brushes, &mut { MAX_BALLOON_POINTS })
    }

    const BALLOON_COLORS: [[u8; 3]; 2] = [[200, 0, 0], [0, 200, 0]];

    /// Rectangle 100..200 x 40..80 with a tail to (150, 110).
    fn build_test_balloon(header: usize) -> Vec<u8> {
        let corners = [(100.0, 40.0, true), (200.0, 40.0, true), (200.0, 80.0, true), (100.0, 80.0, true)];
        let tail = [(140.0, 70.0, true), (160.0, 70.0, true), (150.0, 110.0, true)];
        let mut out = build_balloon_object((header, BALLOON_KIND, 0x2100), &corners, 2.0, BALLOON_COLORS);
        out.extend(build_balloon_object((header, 0x111, 0x1118), &tail, 0.0, [[0; 3]; 2]));
        out
    }

    #[test]
    fn test_balloon_and_tail_are_drawn_as_one_shape() {
        for header in [96, 100] {
            let balloon = read_balloon(&build_test_balloon(header), &HashMap::new()).unwrap();
            assert_eq!(balloon.centers[0], (150.0, 60.0));
            let mut tiles = HashMap::new();
            draw_balloon_into_tiles(&balloon, (10.0, 5.0), 512, 256, &mut tiles);
            let pixel = |x: usize, y: usize| -> [u8; 4] {
                let (x, y) = (x + 10, y + 5);
                tiles.get(&((x / TILE_SIZE) as i32, (y / TILE_SIZE) as i32)).map_or([0; 4], |t| {
                    let i = (y % TILE_SIZE * TILE_SIZE + x % TILE_SIZE) * 4;
                    t[i..i + 4].try_into().unwrap()
                })
            };
            let (line, fill) = ([200, 0, 0, 255], [0, 200, 0, 255]);
            assert_eq!(pixel(120, 60), fill);
            assert_eq!(pixel(120, 95), [0; 4]);
            // The line is twice the stored radius: 4 px around y = 40
            let column: Vec<_> = (36..44).map(|y| pixel(120, y) == line).collect();
            assert_eq!(column, [false, false, true, true, true, true, false, false]);
            // No line between balloon and tail, on either side of the joint
            assert!((66..100).all(|y| pixel(150, y) == fill));
            assert_eq!(pixel(150, 109), line);
        }
    }

    #[test]
    fn test_separate_and_self_crossing_balloons() {
        let rect = |x: f64, y: f64, size: f64| {
            let corners = [(x, y, true), (x + size, y, true), (x + size, y + size, true), (x, y + size, true)];
            build_balloon_object((100, BALLOON_KIND, 0x2100), &corners, 2.0, BALLOON_COLORS)
        };
        let draw = |data: &[u8]| {
            let mut tiles = HashMap::new();
            let balloon = read_balloon(data, &HashMap::new()).unwrap();
            draw_balloon_into_tiles(&balloon, (0.0, 0.0), 1024, 1024, &mut tiles);
            tiles
        };
        // Two balloons in opposite corners, the second one partly off the canvas
        let apart = draw(&[rect(20.0, 20.0, 50.0), rect(1000.0, 1000.0, 50.0)].concat());
        let mut keys: Vec<_> = apart.keys().copied().collect();
        keys.sort_unstable();
        assert_eq!(keys, [(0, 0), (3, 3)]);
        let last = (255 * TILE_SIZE + 255) * 4;
        assert_eq!(&apart[&(3, 3)][last..last + 4], &[0, 200, 0, 255]);
        // Off the canvas altogether
        assert!(draw(&rect(-900.0, 20.0, 50.0)).is_empty());

        // A line thinner than a pixel, between two pixel rows
        let corners = [(20.0, 20.0, true), (70.0, 20.0, true), (70.0, 70.0, true), (20.0, 70.0, true)];
        let tiles = draw(&build_balloon_object((100, BALLOON_KIND, 0x2100), &corners, 0.3, BALLOON_COLORS));
        let row: Vec<_> = (25..65)
            .map(|x| (19..=20).any(|y| tiles[&(0, 0)][(y * TILE_SIZE + x) * 4] == 200))
            .collect();
        assert!(row.iter().all(|&drawn| drawn));

        // An outline that goes around twice has no hole
        let around = [(20.0, 20.0, true), (120.0, 20.0, true), (120.0, 120.0, true), (20.0, 120.0, true)];
        let inner = around.map(|(x, y, c)| (x * 0.5 + 35.0, y * 0.5 + 35.0, c));
        let twice = [around, inner].concat();
        let tiles = draw(&build_balloon_object((100, BALLOON_KIND, 0x2100), &twice, 1.0, BALLOON_COLORS));
        let middle = (70 * TILE_SIZE + 75) * 4;
        assert_eq!(&tiles[&(0, 0)][middle..middle + 4], &[0, 200, 0, 255]);
    }

    #[test]
    fn test_smooth_balloons_curve_between_points_and_stop_at_corners() {
        let square = |corner| {
            vec![(0.0, 0.0, corner), (100.0, 0.0, corner), (100.0, 100.0, corner), (0.0, 100.0, corner)]
        };
        let top = |corner| {
            let object = build_balloon_object((100, BALLOON_KIND, 0x3188), &square(corner), 1.0, BALLOON_COLORS);
            let shape = read_balloon(&object, &HashMap::new()).unwrap().shapes.remove(0);
            assert!(shape.points.contains(&(100.0, 100.0)));
            shape.points.iter().map(|p| p.1).fold(f64::MAX, f64::min)
        };
        assert_eq!(top(true), 0.0);
        assert!((-20.0..-10.0).contains(&top(false)), "{}", top(false));
    }

    #[test]
    fn test_oval_balloons_follow_their_control_points() {
        // Points and controls as CSP stores an oval: every quarter ends in a doubled point
        let quarters = [
            ((100.0, 0.0), (200.0, 0.0)),
            ((200.0, 50.0), (200.0, 100.0)),
            ((100.0, 100.0), (0.0, 100.0)),
            ((0.0, 50.0), (0.0, 0.0)),
        ];
        let records: Vec<_> = quarters.iter().flat_map(|&(p, c)| [(p, p), (p, c)]).collect();
        let points: Vec<_> = records.iter().map(|((x, y), _)| (*x, *y, true)).collect();
        let plain = build_balloon_object((100, BALLOON_KIND, 0x128), &points, 1.0, BALLOON_COLORS);
        let mut object = plain[..100].to_vec();
        object[8..12].copy_from_slice(&104u32.to_be_bytes());
        for (point, (_, (cx, cy))) in plain[100..].chunks(88).zip(&records) {
            object.extend([point, &cx.to_be_bytes(), &cy.to_be_bytes()].concat());
        }

        let shape = read_balloon(&object, &HashMap::new()).unwrap().shapes.remove(0);
        // Middle of the first quarter: (p + 2c + q) / 4. A straight line would pass (150, 25).
        assert!(shape.points.contains(&(175.0, 12.5)), "{:?}", shape.points);
        assert_eq!(shape.points.len(), 4 * (BALLOON_CURVE_STEPS + 1));

        // The flag without room for control points, and a damaged control point
        assert!(read_balloon(&plain, &HashMap::new()).unwrap().shapes.is_empty());
        let last = object.len() - 8;
        object[last..].copy_from_slice(&f64::NAN.to_be_bytes());
        assert!(read_balloon(&object, &HashMap::new()).unwrap().shapes.is_empty());
    }

    #[test]
    fn test_pen_pressure_sets_the_width_of_balloon_lines() {
        // Effector and curve of a real hand-drawn balloon: at least 45 % of the size
        let mut effector = Vec::from(0x11u32.to_be_bytes());
        effector.extend(0.45f32.to_be_bytes());
        effector.extend(3u32.to_be_bytes());
        let controls: Vec<u8> = [0.0, 0.0, 0.7454, 0.2273, 1.0, 1.0f64]
            .iter()
            .flat_map(|v| v.to_be_bytes())
            .collect();
        let graphs = HashMap::from([(3, parse_effector_graph(&controls, 3).unwrap())]);
        let size = PressureSize::parse(&effector, &graphs).unwrap();
        assert!((size.scale(0.0) - 0.45).abs() < 1e-6);
        assert!((size.scale(1.0) - 1.0).abs() < 1e-6);
        // The curve is a quadratic Bezier here: 0.255 at pressure 0.5
        assert!((size.scale(0.5) - 0.590).abs() < 0.001, "{}", size.scale(0.5));

        let expected = 2.0 * size.scale(0.5);
        let mut object = build_test_balloon(100);
        object[80..84].copy_from_slice(&6u32.to_be_bytes());
        let shapes = read_balloon(&object, &HashMap::from([(6, size)])).unwrap().shapes;
        // The tail continues with the same line
        assert!(shapes.iter().flat_map(|s| &s.line_radii).all(|r| (r - expected).abs() < 1e-9));

        // Flag 0x01 alone: the size is fixed. Damaged curves are not used.
        assert!(PressureSize::parse(&1u32.to_be_bytes(), &graphs).is_none());
        assert!(PressureSize::parse(&effector, &HashMap::new()).is_none());
        assert!(parse_effector_graph(&controls, 4).is_none());
        assert!(parse_effector_graph(&controls, 1).is_none());
    }

    #[test]
    fn test_other_or_damaged_vectors_are_no_balloons() {
        let parse = |data: &[u8]| read_balloon(data, &HashMap::new());
        // Unreadable shapes still place the text
        let good = build_test_balloon(100);
        let damaged = parse(&good[..good.len() - 1]).unwrap();
        assert!(damaged.shapes.is_empty());
        assert_eq!(damaged.centers, [(150.0, 60.0)]);
        assert!(parse(&[]).is_none());
        let point = [(0.0, 0.0, true)];
        // A frame folder panel, a tail without a balloon, unusable numbers
        assert!(parse(&build_balloon_object((100, 0x410, 0x1118), &point, 1.0, BALLOON_COLORS)).is_none());
        assert!(parse(&build_balloon_object((100, 0x111, 0x1118), &point, 1.0, BALLOON_COLORS)).is_none());
        assert!(parse(&build_balloon_object((100, BALLOON_KIND, 0), &point, f64::NAN, BALLOON_COLORS)).unwrap().shapes.is_empty());
        let far = [(f64::INFINITY, 0.0, true)];
        assert!(parse(&build_balloon_object((100, BALLOON_KIND, 0), &far, 1.0, BALLOON_COLORS)).unwrap().shapes.is_empty());
        // Every kind of shape keeps its colors
        for flags in [0x118, 0x188, 0x2188] {
            let balloon = parse(&build_balloon_object((100, BALLOON_KIND, flags), &point, 1.0, BALLOON_COLORS));
            let shape = &balloon.unwrap().shapes[0];
            assert_eq!((shape.line_color, shape.fill_color), ([200, 0, 0, 255], [0, 200, 0, 255]), "{flags:#x}");
        }
    }

    /// Document with the text layer 'Speech' (3) in a balloon, and the layers given in `sql`.
    fn parse_balloon_document(sql: &str, balloon: &[u8]) -> crate::doc_wire::ParsedDocumentAssembled {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE Canvas (
                CanvasWidth REAL, CanvasHeight REAL, CanvasResolution REAL,
                CanvasUnit INTEGER, CanvasRootFolder INTEGER
            );
            CREATE TABLE Layer (
                MainId INTEGER, LayerName TEXT, LayerFolder INTEGER, LayerFirstChildIndex INTEGER,
                LayerNextIndex INTEGER, LayerType INTEGER, LayerVisibility INTEGER,
                LayerOffsetX INTEGER, LayerOffsetY INTEGER, VectorNormalBalloonIndex INTEGER,
                LayerOpacity INTEGER, LayerClip INTEGER, TextLayerString BLOB,
                TextLayerAttributes BLOB
            );
            CREATE TABLE VectorObjectList (MainId INTEGER, LayerId INTEGER, VectorData BLOB);
            CREATE TABLE Offscreen (MainId INTEGER, LayerId INTEGER, BlockData TEXT, Attribute BLOB);
            INSERT INTO Canvas VALUES (512, 256, 600.0, 0, 1);
            INSERT INTO Layer VALUES (1, '', 1, 3, 0, 256, 1, 0, 0, NULL, 256, 0, NULL, NULL);
            INSERT INTO VectorObjectList VALUES (7, 3, CAST('ext_balloon' AS BLOB));
            ",
        )
        .unwrap();
        // The box is relative to the center of the balloon: (150, 60)
        let attributes = build_text_attributes("Test Regular", 1200, [-30, -10, 30, 10], 2000);
        conn.execute(
            "INSERT INTO Layer VALUES (3, 'Speech', 0, 0, 4, 0, 1, 10, 5, 7, 128, 0, CAST('Hi' AS BLOB), ?1)",
            rusqlite::params![attributes.as_slice()],
        )
        .unwrap();
        let image = build_real_csp_offscreen_attribute(64, 32, 1, false, 0, &[]);
        conn.execute(
            "INSERT INTO Offscreen VALUES (2000, 3, 'ext_text', ?1)",
            rusqlite::params![image.as_slice()],
        )
        .unwrap();
        conn.execute_batch(sql).unwrap();
        let mut clip = Vec::new();
        clip.extend_from_slice(b"CSFCHUNK");
        clip.extend_from_slice(&[0u8; 16]);
        // The first pixel of the text box is inked
        let mut ink = vec![0u8; 8192];
        ink[0] = 0x80;
        clip.extend_from_slice(&build_exta("ext_text", &build_block_payload(&ink)));
        clip.extend_from_slice(&build_exta("ext_text_2", &build_block_payload(&ink)));
        clip.extend_from_slice(&build_exta("ext_balloon", balloon));
        clip.extend_from_slice(&build_chunk(b"SQLi", &conn.serialize(DatabaseName::Main).unwrap()));
        clip.extend_from_slice(&build_chunk(b"Foot", &[]));
        parse_clip_assembled(&clip).unwrap()
    }

    #[test]
    fn test_balloon_text_is_placed_in_its_balloon() {
        let doc = parse_balloon_document(
            "INSERT INTO Layer VALUES (4, 'Shade', 0, 0, 5, 1, 1, 0, 0, NULL, 256, 1, NULL, NULL);
             INSERT INTO Layer VALUES (5, 'Empty', 0, 0, 6, 0, 1, 0, 0, 8, 256, 0, NULL, NULL);
             INSERT INTO Layer VALUES (6, 'Stolen', 0, 0, 0, 0, 1, 0, 0, 7, 256, 0, NULL, NULL);
             INSERT INTO VectorObjectList VALUES (8, 5, CAST('ext_balloon' AS BLOB));",
            &build_test_balloon(100),
        );
        // A folder holds text and balloon. A layer clipped to the CSP layer is clipped to it.
        let names: Vec<&str> = doc.layers.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(
            names,
            ["Stolen", "Empty", "Shade", "Speech", "Speech (Text)", "Speech (Balloon)"]
        );
        let [stolen, empty, shade, folder, text, balloon] = &doc.layers[..] else { unreachable!() };
        assert!(shade.clipped && shade.parent_id == folder.parent_id);
        assert_eq!((folder.layer_type.as_str(), folder.opacity), ("folder", 0.5));
        for part in [text, balloon] {
            assert_eq!(part.parent_id.as_ref(), Some(&folder.id));
            assert_eq!((part.opacity, part.blend_mode.as_str()), (1.0, "normal"));
        }
        assert_eq!(text.layer_type, "text");
        let data = text.text_data.as_ref().unwrap();
        assert_eq!((data["x"].clone(), data["y"].clone()), (130.into(), 55.into()));
        // A balloon without text is a plain layer. A record belongs to one layer only.
        assert!(balloon.layer_type == "vector" && !balloon.tiles.is_empty());
        assert!(empty.layer_type == "vector" && !empty.tiles.is_empty());
        assert!(stolen.tiles.is_empty());
    }

    #[test]
    fn test_the_mask_offset_of_a_moved_text_layer_does_not_move_its_balloon() {
        // CSP writes the opposite of the layer offset here once a text layer was moved
        let read = |mask_offset: (i32, i32)| {
            let sql = format!(
                "ALTER TABLE Layer ADD COLUMN LayerMaskOffsetX INTEGER DEFAULT {};
                 ALTER TABLE Layer ADD COLUMN LayerMaskOffsetY INTEGER DEFAULT {};",
                mask_offset.0, mask_offset.1
            );
            let mut doc = parse_balloon_document(&sql, &build_test_balloon(100));
            let mut balloon = doc.layers.pop().unwrap();
            assert_eq!(balloon.name, "Speech (Balloon)");
            balloon.tiles.sort_by_key(|t| (t.ty, t.tx));
            balloon.tiles.into_iter().map(|t| (t.tx, t.ty, t.rgba)).collect::<Vec<_>>()
        };
        let still = read((0, 0));
        assert!(!still.is_empty());
        assert!(read((-10, -5)) == still);
    }

    /// Layers of a document whose text layer holds more texts: `(text, balloon number, box, image)`.
    /// The first text has image 2000. `cut` is the number of bytes missing at the end.
    fn parse_texts(
        texts: &[(&str, u32, [i32; 4], i32)],
        cut: usize,
        sql: &str,
    ) -> Vec<crate::doc_wire::AssembledLayer> {
        let hex = |b: &[u8]| b.iter().map(|v| format!("{v:02x}")).collect::<String>();
        let (mut strings, mut attributes) = (Vec::new(), Vec::new());
        for &(text, balloon, bounds, image) in texts {
            let mut attrs = build_text_attributes("Test Regular", 1200, bounds, image);
            attrs.extend([0x2du32, 4, balloon].iter().flat_map(|v| v.to_le_bytes()));
            for (array, entry) in [(&mut strings, text.as_bytes()), (&mut attributes, &attrs[..])] {
                array.extend((entry.len() as u32).to_le_bytes());
                array.extend(entry);
            }
        }
        attributes.truncate(attributes.len() - cut);
        let sql = format!(
            "ALTER TABLE Layer ADD COLUMN TextLayerStringArray BLOB;
             ALTER TABLE Layer ADD COLUMN TextLayerAttributesArray BLOB;
             UPDATE Layer SET TextLayerStringArray = X'{}', TextLayerAttributesArray = X'{}'
             WHERE MainId = 3;
             INSERT INTO Offscreen SELECT 2001, LayerId, 'ext_text_2', Attribute FROM Offscreen;
             {sql}",
            hex(&strings),
            hex(&attributes)
        );
        // A balloon with a tail, then a second balloon with its center at (350, 200)
        let corners = [(300.0, 180.0, true), (400.0, 180.0, true), (400.0, 220.0, true), (300.0, 220.0, true)];
        let mut balloons = build_test_balloon(100);
        balloons.extend(build_balloon_object((100, BALLOON_KIND, 0x2100), &corners, 2.0, BALLOON_COLORS));
        parse_balloon_document(&sql, &balloons).layers
    }

    #[test]
    fn test_every_text_of_a_layer_is_placed_in_the_balloon_it_names() {
        let texts = [
            ("Second", 2, [-30, -10, 30, 10], 2001),
            ("On the page", 0, [20, 30, 80, 50], 2002),
            ("No such balloon", 9, [-30, -10, 30, 10], 2001),
            (" ", 1, [-30, -10, 30, 10], 2001),
        ];
        let layers = parse_texts(&texts, 0, "");
        let names: Vec<&str> = layers.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Speech",
                "Speech (Text)",
                "Speech (Text 2)",
                "Speech (Text 3)",
                "Speech (Text 4)",
                "Speech (Balloon)"
            ]
        );
        // The layer is moved by (10, 5)
        let placed: Vec<_> = layers[1..5]
            .iter()
            .map(|l| {
                assert_eq!(l.layer_type, "text");
                let d = l.text_data.as_ref().unwrap();
                (d["text"].as_str().unwrap(), d["x"].as_i64().unwrap(), d["y"].as_i64().unwrap())
            })
            .collect();
        assert_eq!(
            placed,
            [("Hi", 130, 55), ("Second", 330, 195), ("On the page", 30, 35), ("No such balloon", 130, 55)]
        );
        // The pixels are where the text box is: the first one of the box is inked
        let (tx, ty) = (330 / TILE_SIZE, 195 / TILE_SIZE);
        let tile = layers[2].tiles.iter().find(|t| (t.tx, t.ty) == (tx as i32, ty as i32)).unwrap();
        assert_ne!(tile.rgba[(195 % TILE_SIZE * TILE_SIZE + 330 % TILE_SIZE) * 4 + 3], 0);
        // An image belongs to the first text that names it
        let drawn: Vec<bool> = layers[1..5].iter().map(|l| !l.tiles.is_empty()).collect();
        assert_eq!(drawn, [true, true, false, false]);
        let ids: HashSet<&str> = layers.iter().map(|l| l.id.as_str()).collect();
        assert_eq!(ids.len(), layers.len());
    }

    #[test]
    fn test_damaged_text_lists_keep_the_readable_texts() {
        let text = ("More", 2, [-30, -10, 30, 10], 2001);
        assert_eq!(parse_texts(&[text, text], 1, "").len(), 4);
        // No layer holds more than the limit
        assert_eq!(parse_texts(&vec![text; 400], 0, "").len(), MAX_TEXTS_PER_LAYER + 2);
    }

    #[test]
    fn test_a_text_without_an_image_does_not_show_the_one_of_another_text() {
        let text = ("More", 2, [-30, -10, 30, 10], 2001);
        let layers = parse_texts(&[text], 0, "DELETE FROM Offscreen WHERE MainId = 2000;");
        assert_eq!(layers[1].text_data.as_ref().unwrap()["text"], "Hi");
        assert!(layers[1].tiles.is_empty() && !layers[2].tiles.is_empty());
    }

    #[test]
    fn test_further_texts_count_towards_the_layer_limit() {
        let text = ("More", 2, [-30, -10, 30, 10], 2001);
        // 30 rows with 255 further texts each would be more than 7600 layers
        let copies = "WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM n WHERE i < 129)
             INSERT INTO Layer SELECT i, 'Copy', 0, 0, IIF(i < 129, i + 1, 0), 0, 1, 0, 0, NULL, 256, 0,
             TextLayerString, TextLayerAttributes, TextLayerStringArray, TextLayerAttributesArray
             FROM n, Layer WHERE MainId = 3;
             UPDATE Layer SET LayerNextIndex = 100 WHERE MainId = 3;";
        let layers = parse_texts(&vec![text; 255], 0, copies);
        let texts = layers.iter().filter(|l| l.layer_type == "text").count();
        assert!((MAX_LAYERS - 100..=MAX_LAYERS).contains(&texts), "{texts}");
    }

    #[test]
    fn test_balloon_across_a_huge_canvas_is_drawn_in_strips() {
        let shape = |y: f64, h: f64| {
            let corners = [(10.0, y, true), (60.0, y, true), (60.0, y + h, true), (10.0, y + h, true)];
            build_balloon_object((100, BALLOON_KIND, 0x2100), &corners, 2.0, BALLOON_COLORS)
        };
        let balloon = read_balloon(&shape(100.0, 1000.0), &HashMap::new()).unwrap();
        let mut tiles = HashMap::new();
        draw_balloon_into_tiles(&balloon, (0.0, 0.0), 128, 2048, &mut tiles);
        // No line or gap where strips meet, and no line of the outline is lost
        let pixel = |y: usize| {
            let i = (y % TILE_SIZE * TILE_SIZE + 30) * 4;
            tiles.get(&(0, (y / TILE_SIZE) as i32)).map_or([0u8; 4], |t| t[i..i + 4].try_into().unwrap())
        };
        assert!((102..1098).all(|y| pixel(y) == [0, 200, 0, 255]));
        assert!((98..102).chain(1098..1102).all(|y| pixel(y) == [200, 0, 0, 255]));
        assert_eq!((pixel(97), pixel(1102)), ([0; 4], [0; 4]));
    }

    #[test]
    fn test_small_pages_keep_detailed_balloons() {
        // 25 smooth balloons with 200 points each on a small canvas
        let data: Vec<u8> = (0..25)
            .flat_map(|n| {
                let (cx, cy) = (f64::from(n % 5) * 90.0 + 50.0, f64::from(n / 5) * 45.0 + 30.0);
                let points: Vec<_> = (0..200)
                    .map(|i| (f64::from(i) * std::f64::consts::PI / 100.0).sin_cos())
                    .map(|(sin, cos)| (cx + cos * 40.0, cy + sin * 20.0, false))
                    .collect();
                build_balloon_object((100, BALLOON_KIND, 0x3188), &points, 2.0, BALLOON_COLORS)
            })
            .collect();
        let doc = parse_balloon_document("", &data);
        let balloon = doc.layers.iter().find(|l| l.name == "Speech (Balloon)").unwrap();
        assert!(!balloon.tiles.is_empty());
    }

    #[test]
    fn test_balloon_layers_without_a_folder_flag_or_a_readable_balloon() {
        let good = build_test_balloon(100);
        let types = |sql: &str, balloon: &[u8]| -> Vec<(String, bool, bool)> {
            let no_flag = "DELETE FROM Offscreen;
                UPDATE Layer SET LayerFolder = NULL, LayerNextIndex = 0 WHERE MainId = 3;";
            let doc = parse_balloon_document(&format!("{no_flag}{sql}"), balloon);
            let layers = doc.layers.into_iter();
            layers.map(|l| (l.layer_type, l.text_data.is_some(), !l.tiles.is_empty())).collect()
        };
        let layer = |kind: &str, text: bool, pixels: bool| (kind.to_string(), text, pixels);
        assert_eq!(
            types("", &good),
            [layer("folder", false, false), layer("text", true, false), layer("vector", false, true)]
        );
        // A text whose balloon is unreadable stays a text
        assert_eq!(types("", &good[..good.len() - 1]), [layer("text", true, false)]);
        // A balloon without text
        let no_text = "UPDATE Layer SET TextLayerString = NULL WHERE MainId = 3;";
        assert_eq!(types(no_text, &good), [layer("vector", false, true)]);
        // A folder that names a balloon keeps its children
        let doc = parse_balloon_document(
            &format!(
                "{no_text} UPDATE Layer SET LayerFolder = 1, LayerFirstChildIndex = 4, LayerNextIndex = 0 WHERE MainId = 3;
                 INSERT INTO Layer VALUES (4, 'Child', 0, 0, 0, 1, 1, 0, 0, NULL, 256, 0, NULL, NULL);"
            ),
            &good,
        );
        assert_eq!(doc.layers.len(), 2);
        assert_eq!(doc.layers[1].parent_id.as_ref(), Some(&doc.layers[0].id));
    }

    #[test]
    fn test_balloons_go_under_the_pixels_of_their_layer() {
        let mut tiles = HashMap::from([((0, 0), vec![0u8; BYTES_32BIT])]);
        let at = |x: usize| (60 * TILE_SIZE + x) * 4;
        let tile = tiles.get_mut(&(0, 0)).unwrap();
        tile[at(120)..at(120) + 4].copy_from_slice(&[0, 0, 0, 255]);
        tile[at(121)..at(121) + 4].copy_from_slice(&[0, 0, 0, 51]);
        let balloon = read_balloon(&build_test_balloon(100), &HashMap::new()).unwrap();
        draw_balloon_into_tiles(&balloon, (0.0, 0.0), 512, 256, &mut tiles);
        let tile = &tiles[&(0, 0)];
        assert_eq!(&tile[at(120)..at(120) + 4], &[0, 0, 0, 255]);
        assert_eq!(&tile[at(121)..at(121) + 4], &[0, 160, 0, 255]);
        assert_eq!(&tile[at(122)..at(122) + 4], &[0, 200, 0, 255]);
    }

    #[test]
    fn test_balloon_paint_is_limited_per_document() {
        let drawn = |balloon: &[u8]| {
            let doc = parse_balloon_document("", balloon);
            // Without a balloon to draw, the text stays a plain text layer
            assert!(doc.layers.iter().any(|l| l.layer_type == "text" && l.text_data.is_some()));
            let balloon = doc.layers.iter().find(|l| l.name == "Speech (Balloon)");
            assert_eq!(doc.layers.len(), if balloon.is_some() { 3 } else { 1 });
            balloon.is_some_and(|l| !l.tiles.is_empty())
        };
        let rect = |x: f64, w: f64, h: f64| {
            let corners = [(x, 0.0, true), (x + w, 0.0, true), (x + w, h, true), (x, h, true)];
            build_balloon_object((100, BALLOON_KIND, 0x2100), &corners, 2.0, BALLOON_COLORS)
        };
        // Many balloons in a chain across the page are fine, a canvas painted over and over is not
        let chain: Vec<u8> = (0..60).flat_map(|i| rect(f64::from(i) * 8.0, 10.0, 200.0)).collect();
        assert!(drawn(&chain));
        let over = |n: usize| (0..n).flat_map(|_| rect(-10_000.0, 20_000.0, 20_000.0)).collect::<Vec<_>>();
        assert!(drawn(&over(4)));
        let full: Vec<u8> = (0..256)
            .flat_map(|_| {
                let corners: Vec<_> = (0..200).map(|i| (f64::from(i % 2) * 512.0, f64::from(i), true)).collect();
                build_balloon_object((100, BALLOON_KIND, 0x2100), &corners, 40.0, BALLOON_COLORS)
            })
            .collect();
        assert!(!drawn(&full));
        // Small shapes that touch along the diagonal share one large buffer
        let diagonal: Vec<_> = (0..250)
            .flat_map(|i| {
                let (x, y) = (f64::from(i) * 2.0, f64::from(i));
                let corners = [(x, y, true), (x + 2.0, y, true), (x + 2.0, y + 1.0, true)];
                build_balloon_object((100, BALLOON_KIND, 0x2100), &corners, 0.0, BALLOON_COLORS)
            })
            .collect();
        let paint = read_balloon(&diagonal, &HashMap::new()).unwrap().paint((0.0, 0.0), 512, 256);
        assert!(paint.unwrap() > 0.9 * 512.0 * 256.0);
        // Points are limited for all balloons together
        let mut points_left = 10;
        for expected in [2, 0] {
            let data = build_test_balloon(100);
            let balloon = parse_balloon(&data, &HashMap::new(), &mut points_left).unwrap();
            assert_eq!(balloon.shapes.len(), expected);
        }
        // Memory: a few points can fill every tile of a large canvas
        let data = rect(-10.0, 40_000.0, 40_000.0);
        let huge = read_balloon(&data, &HashMap::new()).unwrap();
        assert_eq!(huge.tile_count((0.0, 0.0), 512, 256), 6.0);
        assert!(huge.tile_count((0.0, 0.0), 32768, 32768) > MAX_BALLOON_TILES);
        assert_eq!(huge.tile_count((-90_000.0, 0.0), 512, 256), 0.0);
        // A line beside the canvas is not drawn, however long
        let mut runs = 0;
        let beside: Vec<_> = (0..100).map(|i| (-5000.0, f64::from(i))).collect();
        stroke_outline_spans(&beside, &[400.0; 100], 512, 256, |_, _, _| runs += 1);
        assert_eq!(runs, 0);
        // Thousands of edges on every row
        let zigzag: Vec<_> = (0..2000).map(|i| (100.0, f64::from(i % 2) * 200.0, true)).collect();
        let dense = build_balloon_object((100, BALLOON_KIND, 0x2100), &zigzag, 0.0, BALLOON_COLORS);
        assert!(!drawn(&dense));
    }

    #[test]
    fn test_real_mori_clip_decodes_full_b4_dimensions_and_monochrome_layers() {
        let path = std::path::Path::new(r"C:\Users\sosor\Downloads\AyuGram Desktop\mori.clip");
        if !path.exists() {
            return;
        }
        let bytes = std::fs::read(path).expect("failed to read mori.clip");
        let wire = parse_clip_to_binary(&bytes).expect("parse_clip_to_binary failed on mori.clip");
        assert_eq!(&wire[0..4], b"INKD");
        let meta_len = u32::from_le_bytes(wire[8..12].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&wire[12..12 + meta_len]).unwrap();
        let blobs = &wire[12 + meta_len..];

        // Exact B4 600 DPI dimensions (257x364 mm -> 6071x8598 px, NOT 257x364!)
        assert_eq!(meta["width"], 6071);
        assert_eq!(meta["height"], 8598);
        assert_eq!(meta["dpi"], 600);
        assert!(meta["preview"].is_object());

        let layers = meta["layers"].as_array().unwrap();
        assert_eq!(layers.len(), 5);

        // Bottom layer is Paper (#ffffff solid fill)
        assert_eq!(layers[4]["name"], "Paper");
        assert_eq!(layers[4]["solidFillHex"], "#ffffff");

        // Top 4 layers are monochrome ink layers with tiles spanning far beyond 257x364
        let mut max_tx = 0i64;
        let mut max_ty = 0i64;
        let mut black_pixels = 0usize;
        for layer in &layers[0..4] {
            assert_eq!(layer["expressionColor"], "monochrome");
            let tiles = layer["tiles"].as_array().unwrap();
            assert!(!tiles.is_empty(), "expected decoded tiles on {}", layer["name"]);
            for t in tiles {
                max_tx = max_tx.max(t["tx"].as_i64().unwrap());
                max_ty = max_ty.max(t["ty"].as_i64().unwrap());
            }
            // Spot-check first tile contains opaque black ink pixels
            let t0 = &tiles[0];
            let off = t0["offset"].as_u64().unwrap() as usize;
            let len = t0["len"].as_u64().unwrap() as usize;
            let rgba = lz4_flex::block::decompress(&blobs[off..off + len], BYTES_32BIT).unwrap();
            black_pixels += rgba
                .chunks_exact(4)
                .filter(|px| px[3] == 255 && px[0] == 0 && px[1] == 0 && px[2] == 0)
                .count();
        }
        assert!(max_tx >= 20, "expected tiles across full 6071px width, max_tx={}", max_tx);
        assert!(max_ty >= 30, "expected tiles across full 8598px height, max_ty={}", max_ty);
        assert!(black_pixels > 1000, "expected black ink pixels in monochrome layers");
    }
}
