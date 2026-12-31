//! NJN multi-page `.noteink` (`noteink-v1`) notebook container — TASK-214 Rev. 2.
//! Extracted from `ink_format.rs` for cleaner separation.

use super::ink_format::{
    LayerAssemblyInput, MaskManifestMeta, PreviewManifestRef, TileWorkItem, ToneTextureManifestEntry,
    ParsedZipEntryRef, StreamingZipWriter,
    assemble_layer_node, compress_tile_work_chunk, decode_mask_binary, decode_tile_binary,
    inflate_zip_entry, parse_zip_directory, prepare_zip_entry, to_safe_zip_key,
    MAX_DOCUMENT_DIM, MAX_MANIFEST_BYTES, MAX_TILE_ENTRIES, MAX_TONE_TEXTURE_BYTES,
    PREVIEW_MAX_DIM, STREAM_CHUNK_TILES,
};
use crate::document::{
    CanvasColorMode, CanvasDimensions, CanvasTextureConfig, Document, LayerNode, LayerNodeMeta,
};
use crate::history::unix_now_ms;
use crate::io::png_codec;
use crate::memory::ScratchBackend;
use crate::tiles::{
    reserve_tile_version, RectI32, SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind,
    TILE_SIZE,
};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::sync::Arc;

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

    // Phase C: shared content-addressed tables across all pages (GC'd against every page's
    // vector stroke/layer refs). Written once at the archive root outside page manifest files.
    let mut merged_content = crate::io::content_store::ContentStore::new();
    for page in pages {
        let page_store = crate::io::content_store::build_content_store_for_doc(page.document)?;
        for (h, cfg) in page_store.brushes {
            merged_content.brushes.entry(h.clone()).or_insert(cfg.clone());
            if let Some(pk) = page_store.brush_preset_keys.get(&h) {
                merged_content.brush_preset_keys.entry(h).or_insert_with(|| pk.clone());
            }
        }
        for (h, entry) in page_store.assets {
            merged_content.assets.entry(h).or_insert(entry);
        }
        for (h, entry) in page_store.masks {
            merged_content.masks.entry(h).or_insert(entry);
        }
    }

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

    // 2b. Phase C shared content-addressed tables (outside every page manifest.json).
    if !merged_content.brushes.is_empty() {
        let brushes_json = merged_content.brushes_json()?;
        zip.write_entry(prepare_zip_entry(
            "brushes.json".to_string(),
            &brushes_json,
            Some(level),
        )?)?;
    }
    for (hash, (_meta, blob)) in &merged_content.assets {
        zip.write_entry(prepare_zip_entry(
            format!("assets/{hash}.bin"),
            blob,
            Some(level),
        )?)?;
    }
    for (hash, (_desc, blob)) in &merged_content.masks {
        zip.write_entry(prepare_zip_entry(
            format!("masks/{hash}.bin"),
            blob,
            Some(level),
        )?)?;
    }

    // 2c. Phase D: per-page command logs (outside page manifest.json).
    for page in pages {
        if !page.document.command_log.entries.is_empty() {
            let cmd_log_bytes = page.document.command_log.to_bytes()?;
            let path = format!("command_log/{}.json", page.id);
            zip.write_entry(prepare_zip_entry(path, &cmd_log_bytes, Some(level))?)?;
        }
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

    // Phase C: shared root content tables (old notebooks without them -> empty store).
    let root_content = crate::io::content_store::parse_content_store_from_entries(&entries);
    if !root_content.brushes.is_empty()
        || !root_content.assets.is_empty()
        || !root_content.masks.is_empty()
    {
        for page in &mut pages_out {
            crate::io::content_store::attach_content_store_to_doc(&mut page.document, root_content.clone());
        }
    }

    // Phase D: per-page command logs (old notebooks without them -> empty log).
    for page in &mut pages_out {
        let path = format!("command_log/{}.json", page.id);
        if let Some(entry) = entries.iter().find(|e| e.name == path) {
            if let Ok(raw) = inflate_zip_entry(entry, 64 * 1024 * 1024) {
                if let Some(cmd_log) = crate::io::command_log::CommandLog::from_bytes(&raw) {
                    page.document.command_log = cmd_log;
                }
            }
        }
    }

    Ok(NoteinkDocument {
        name: doc_name,
        pages: pages_out,
        sources: notebook_sources,
        preview_data_url,
        work_time_ms: notebook_work_time_ms,
    })
}


#[cfg(test)]
mod content_store_tests {
    use super::*;
    use crate::io::content_store::StoredContent;
    use crate::vector::VectorLayerState;

    fn page_doc_with_brush() -> Document {
        let dims = CanvasDimensions { width: 128, height: 128, dpi: 300 };
        let mut doc = Document::new_blank("p1", "P1", dims, CanvasColorMode::Color, "#ffffff", 60.0, 10);
        let brush = StoredContent::Brush {
            config: serde_json::json!({"size": 12.0, "taper": {"useIn": true}}),
            preset_key: Some("pencil".into()),
        };
        let brush_hash = brush.content_hash().unwrap();
        let asset = StoredContent::Asset {
            asset_kind: "brush-tip".into(),
            encoding: "rgba8".into(),
            width: 2,
            height: 2,
            name: None,
            bytes: vec![9, 8, 7, 6],
        };
        let asset_hash = asset.content_hash().unwrap();
        doc.content_store.insert(brush_hash.clone(), brush);
        doc.content_store.insert(asset_hash.clone(), asset);
        let mut meta = LayerNodeMeta::new_raster("v1", "Vector");
        meta.layer_type = crate::document::LayerType::Vector;
        meta.vector_strokes = Some(VectorLayerState::new());
        let mut stroke = crate::vector::VectorStroke {
            vec_num: 0,
            layer_id: "v1".into(),
            parent_id: None,
            name: None,
            visible: true,
            locked: false,
            tool: crate::vector::VectorTool::Brush,
            curve_type: Default::default(),
            closed: false,
            color: "#000".into(),
            fill_color: None,
            base_width: 8.0,
            opacity: 1.0,
            cap_style: Default::default(),
            join_style: Default::default(),
            miter_limit: None,
            brush_id: Some("pencil".into()),
            brush_hash: Some(brush_hash),
            asset_hash: Some(asset_hash),
            active_mask_hash: None,
            brush_overrides: None,
            seed: Some(3),
            draw_zoom: None,
            baked_widths: false,
            knots: Vec::new(),
            transform: crate::vector::identity_transform(),
            bounds: crate::vector::Bounds::default(),
            rev: 0,
        };
        stroke.name = None;
        meta.vector_strokes.as_mut().unwrap().insert_stroke(stroke);
        doc.layers.push(LayerNode {
            meta,
            grid: crate::tiles::SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc
    }

    #[test]
    fn noteink_roundtrip_embeds_content_tables() {
        let doc = page_doc_with_brush();
        let pages = vec![NoteinkPage {
            id: "p1".into(),
            template: None,
            document: &doc,
        }];
        let bytes = serialize_noteink_document(&pages, &[], "Bk", true, 6, None)
            .unwrap()
            .bytes;
        let entries = parse_zip_directory(&bytes).unwrap();
        assert!(entries.iter().any(|e| e.name == "brushes.json"));
        assert!(entries.iter().any(|e| e.name.starts_with("assets/")));

        let parsed = parse_noteink_document(&bytes, "Bk", 5).unwrap();
        assert_eq!(parsed.pages.len(), 1);
        let page = &parsed.pages[0].document;
        assert!(page.content_store.values().any(|c| matches!(c, StoredContent::Brush { .. })));
        assert!(page.content_store.values().any(|c| matches!(c, StoredContent::Asset { .. })));
    }

    #[test]
    fn legacy_noteink_without_content_tables_opens() {
        let doc = page_doc_with_brush();
        let pages = vec![NoteinkPage {
            id: "p1".into(),
            template: None,
            document: &doc,
        }];
        let modern = serialize_noteink_document(&pages, &[], "Bk", true, 6, None)
            .unwrap()
            .bytes;
        // Strip all Phase C entries to simulate a legacy notebook.
        let mut writer = crate::io::ink_format::StreamingZipWriter::new(Vec::new());
        for entry in parse_zip_directory(&modern).unwrap() {
            let n = entry.name.as_str();
            if n == "brushes.json" || n.starts_with("assets/") || n.starts_with("masks/") {
                continue;
            }
            let data = inflate_zip_entry(&entry, 1 << 26).unwrap().to_vec();
            writer
                .write_entry(prepare_zip_entry(entry.name.clone(), &data, None).unwrap())
                .unwrap();
        }
        let old = writer.finish().unwrap().0;
        let parsed = parse_noteink_document(&old, "Bk", 5).unwrap();
        assert_eq!(parsed.pages.len(), 1);
        assert!(parsed.pages[0].document.content_store.is_empty());
    }
}

#[cfg(test)]
mod noteink_tests {
    use super::*;
    use crate::io::ink_format::{parse_ink_document, serialize_ink_document, TILE_BINARY_HEADER_BYTES};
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
            brush_hash: None,
            asset_hash: None,
            active_mask_hash: None,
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
                
                    velocity: None,},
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
                
                    velocity: None,},
            ],
            transform: crate::vector::identity_transform(),
            bounds: crate::vector::Bounds {
                min_x: 1.0,
                min_y: 2.0,
                max_x: 3.0,
                max_y: 4.0,
            },
            rev: 0,
        
            draw_zoom: None,
        
            baked_widths: true,});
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
            brush_hash: None,
            asset_hash: None,
            active_mask_hash: None,
            brush_overrides: None,
            seed: None,
            knots: vec![],
            transform: crate::vector::identity_transform(),
            bounds: crate::vector::Bounds::default(),
            rev: 0,
        
            draw_zoom: None,
        
            baked_widths: true,});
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
