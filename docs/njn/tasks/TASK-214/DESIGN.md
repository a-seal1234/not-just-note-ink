# TASK-214 — Phase 2A: PDF Core MVP — Technical Design Spec (Rev. 2)

**Status:** Design spec only (docs-only; **no code** in this document's task). Guides the TASK-214 implementation.
**Owner:** Command Code · **Date:** 2026-12-19 (rev. 2 — post-audit reconciliation at `f0947fe`)
**Related:** [PDFIO-DESIGN](../../../not-just-note-main/docs/PDFIO-DESIGN.md), [PDFIO-NOTEBOOK-OPS](../../../not-just-note-main/docs/PDFIO-NOTEBOOK-OPS.md), [PDFIO-STATUS](../../../not-just-note-main/docs/PDFIO-STATUS.md); TASK-209/210 OPFS storage adapter.
**Supersedes:** Rev. 1 (2026-12-18) — single `pdfPage` slot model.

## 0. Scope (Phase 2A)

Ingest a PDF into a **notebook**, compose pages from it, render them, and export a **Hybrid PDF** (original base + ink). Notebook *operations* (insert/reorder/merge) are Phase 2B (TASK-215); stretch features are Phase 2C (TASK-216). Invariants bind: **1-click New Blank Note stays primary** (notebook creation must never slow or bury it) and **no AI bloat**.

## 1. Dual Format, Single Core Engine (NO ZIP-in-ZIP)

### 1.1 Unified internal model

The core engine (`crates/ink-engine/src/document/doc.rs:50` `Document`) uses **one** document model internally: a single canvas = a 1-page document. Multi-page notebooks are a *frontend/storage* concern — the engine always operates on one page at a time.

### 1.2 Two container formats

| Format | Magic / marker | Purpose | Compatibility |
|---|---|---|---|
| `.ink` (`ink-v2`) | `manifest.format = "ink-v2"`, `manifest.version = "2.0"` | Backward-compatible single-canvas documents; the original app's save format | 100% backward-compatible; loads unchanged |
| `.noteink` (`noteink-v1`) | `manifest.format = "noteink-v1"`, `manifest.schema_version = 1` | **Primary** flat single-level ZIP for multi-page notebooks, PDFs, and Note features | New format; `.ink` files are never silently upgraded |

**One-way upgrade rule:** A `.ink` document stays `.ink` until the user adds page 2, a `PdfLinked` layer, or any notebook-only feature. At that point the save target switches to `.noteink`. There is **no** automatic in-place conversion of existing `.ink` files.

### 1.3 Shared lower-level codecs

`.noteink` reuses the existing ZIP infrastructure from `crates/ink-engine/src/io/ink_format.rs`:
- ZIP64 auto-upgrade (`:830-833`)
- `STORE` (compression_method = 0) for PDFs (`:183`)
- 9-byte tile binary header `[format:u8][version:u32 LE][dataLen:u32 LE][rawTileBytes]` (`:36, :785-789`)
- 8-byte mask binary header `[width:u32 LE][height:u32 LE][alpha8Bytes]` (`:37, :684-688`)
- DEFLATE level 1 for tiles (web), configurable for native

**No nested ZIP.** Both formats are flat single-level archives. `.noteink` adds entries; it never wraps another ZIP inside.

## 2. Stackable `LayerType::PdfLinked` (replaces single `pdfPage` slot)

### 2.1 New layer type

Add `LayerType::PdfLinked` to `crates/ink-engine/src/document/types.rs:92-101`. `has_tiles()` (`:122-124`) returns `false` for `PdfLinked` — it is **metadata-only**, no `SparseLayerGrid` allocation.

### 2.2 `PdfLinked` layer fields

Each `PdfLinked` layer stores (in `LayerNodeMeta` or a nested `PdfLinkedMeta`):

| Field | Type | Meaning |
|---|---|---|
| `source_id` | `String` | References `sources[].id` in the manifest |
| `page_index` | `u32` | Which PDF page this layer shows |
| `crop_rect` | `Option<[f32; 4]>` | `null` = full page; otherwise `[x, y, w, h]` in PDF points |
| `transform` | `Option<[f32; 6]>` | `[a, b, c, d, e, f]` affine matrix (scale/rotate/translate) |
| `opacity` | `f32` | Layer opacity (0.0–1.0) |
| `blend_mode` | `BlendMode` | Reuses existing `BlendMode` enum (`types.rs:129`) |
| `render_bg` | `Option<String>` | `"transparent"` = overlay only; `null`/`"opaque"` = renders the PDF page as background |

### 2.3 Composition model

- **Full-page PDF background** = a locked, bottom-most `PdfLinked` layer with `crop_rect: null`, `render_bg: "opaque"`.
- **Snippets from other PDFs** = additional `PdfLinked` layers with `crop_rect` + `transform`, stacked above the background.
- **Multiple PDFs on one page** = multiple `PdfLinked` layers referencing different `source_id`s.
- Compatible with the `LayerCapability` mismatch guard (non-drawable directly) and a future rasterize-to-raster action.

### 2.4 What this removes

Rev. 1's `pages[].type: "pdfPage"` single-source model is **removed**. A page no longer has a hard-coded PDF slot; PDFs are just another stackable layer type.

## 3. `.noteink` Container Layout & Per-Page Namespacing

### 3.1 `manifest.json` schema

```jsonc
{
  "format": "noteink-v1",
  "schema_version": 1,
  "app": "InkStudio",
  "version": "1.0",
  "name": "My Notebook",
  "pages": [
    {
      "id": "p1",
      "dimensions": { "width": 1654, "height": 2339, "dpi": 200 },
      "ink": "layers/p1.json",
      "template": "blank"          // optional: blank | grid | ruled | dot
    },
    {
      "id": "p2",
      "dimensions": { "width": 1654, "height": 2339, "dpi": 200 },
      "ink": "layers/p2.json"
    }
  ],
  "sources": [
    {
      "id": "src-abc",
      "kind": "pdf",
      "path": "sources/pdf/src-abc.pdf",
      "sha256": "<hex>",
      "pageCount": 12,
      "title": "Lecture 3",
      "embed_mode": "full"         // default; future: "subset" | "external"
    }
  ],
  "last_mode": null                // reserved; MVP does not implement
}
```

### 3.2 ZIP entry layout

```
manifest.json
preview.png                        <- cover thumbnail (root)
layers/<pageId>.json               <- per-page vector strokes (moved OUT of root manifest)
tiles/<pageId>/<layerKey>/<tx>_<ty>.bin
impasto/<pageId>/<layerKey>/<tx>_<ty>.bin
mask_tiles/<pageId>/<layerKey>/<tx>_<ty>.bin
masks/<layerKey>.bin               <- legacy dense fallback, READ-ONLY for .ink import
tone_textures/<key>.bin            <- shared at root (not per-page)
sources/pdf/<sourceId>.pdf         <- bundled with STORE (compression_method = 0)
```

**Key changes from `.ink`:**
- `vector_strokes` moves from root `manifest.json` (inside `layers[].vectorStrokes`) into per-page `layers/<pageId>.json`.
- ALL per-layer binary directories are namespaced by `<pageId>`.
- `tone_textures/` stays shared at root.
- Legacy dense `masks/` is kept read-only for `.ink` import compatibility.

### 3.3 Per-page previews

Root `preview.png` serves as the cover thumbnail. Per-page previews are generated on demand (not stored in the ZIP).

## 4. OPFS, Recovery & PDF Cache Lifecycle

### 4.1 Multi-source OPFS PDF storage

Expand from single `source.pdf` (`src/utils/webStorage/types.ts:57`) to `sources/pdf/<sourceId>.pdf`. Keep existing byte-range streaming (`webDocumentStorage.ts:426-442`).

```
<root>/inkstudio/docs/<docId>/
  CURRENT                     -> pointer { manifest, seq, updatedAt }
  manifest-NNNNNN.json        -> generation manifests
  snapshot-NNNNNN.noteink     -> best-effort raster snapshot (.noteink)
  wal.bin                     -> append-only WAL
  layers/<pageId>.json        -> per-page vector strokes
  tiles/<pageId>/…            -> raster tiles (namespaced)
  sources/pdf/<sourceId>.pdf  -> ingested PDFs (OUTSIDE snapshots/WAL)
  doc-meta.json               -> display metadata
```

### 4.2 Export flag: `include_sources`

| Context | `include_sources` | Behavior |
|---|---|---|
| Save / Export (`.noteink`) | `true` | Packs PDFs with `STORE` (level 0) |
| OPFS recovery checkpoint (`recoveryService.ts:881-930`) | `false` | Never re-packs large embedded PDFs on every checkpoint |

### 4.3 LRU PDF tile cache

Key the disposable LRU PDF tile cache on `(source_id, page_index, crop_rect, zoom_tier)`. Evictable within the 512 MiB memory budget without touching ink layers.

### 4.4 Ingest

Chunked `File.slice` writes (TASK-210 pattern) into `sources/pdf/<sourceId>.pdf`; record `sha256` + `pageCount` in `sources[]`.

### 4.5 Render

Byte-range streaming (`readRange`, with the TASK-210 degraded-read fallback when the write lock is held) feeds the PDF renderer page-by-page → WebGPU tiles.

## 5. PDF Library Recommendation (Web/WASM + Hybrid Export)

| Need | Recommendation | Why |
|---|---|---|
| Render / ingest / text+vector extract | **pdf.js (Mozilla)** | Renders pages to canvas (→ WebGPU tiles); extracts text + vector paths; supports HTTP **range requests** (fits OPFS byte-range streaming); mature, Apache/BSD. |
| Hybrid PDF **write** | **pdf-lib (MIT)** | pdf.js cannot write PDFs. pdf-lib assembles the export: embed each original PDF page as an XObject (preserves original vectors), overlay the stroke layer, add a transparent raster for effects. |

- **Hybrid Export structure:** original PDF page content (XObject, vectors preserved) + vector strokes (converted to PDF path operators via pdf-lib content stream; **transparent-raster fallback** if vector conversion is too heavy for a page) + optional transparent raster overlay. Deterministic stroke math stays in Rust/WASM (Invariant 2).
- **Rejected alternative:** mupdf (WASM) — faster/smaller render but **AGPL** (license risk for a proprietary app) + smaller JS ecosystem. Keep as a perf fallback option only.
- **WASM note:** pdf.js/pdf-lib are JS (run fine alongside the Rust/WASM engine); no need to port them to wasm32. Heavy deterministic math (stroke geometry, math eval) remains in Rust.

## 6. UX Changes

- **Mode switcher** at the top of the existing New Canvas dialog: **Canvas** (current behavior, unchanged) vs **Notebook**.
- **Notebook presets:** Blank / Grid / Ruled / Dot (page template for non-PDF pages).
- **Optional "Start from PDF":** file picker → chunked ingest → creates a notebook whose first pages are `PdfLinked` layers of the source.
- **WelcomeScreen:** 1-click **Quick-Start** that creates a blank notebook/canvas without opening the dialog (Invariant 1 — must not add steps/latency to the blank-note path).
- **Workspace chrome adapts by page count:** notebook shows page navigation/thumbnails; single-page canvas keeps the current chrome.
- **One-way upgrade prompt:** when a `.ink` document gains page 2 or a `PdfLinked` layer, prompt the user to save as `.noteink`.

## 7. MVP vs Post-MVP Scope Split

### 7.1 Reserved schema hooks (MVP: define only, do NOT implement)

| Hook | Location | Purpose |
|---|---|---|
| `last_mode` | `manifest.json` root | Remember last-used mode (canvas/notebook/pdf) |
| `strokes/<pageId>.bin` | ZIP entry | Raw centerline + `dt` + pressure/tilt delta binary for future offline HWR |
| `text_spans` | Per-page `layers/<pageId>.json` | Extracted text spans from PDF pages |
| `equations` + `solver_result` | Per-page `layers/<pageId>.json` | Math equation detection and solving |

### 7.2 Explicitly deferred out of TASK-214 MVP

| Item | Reason | Post-MVP task |
|---|---|---|
| Post-load vector re-rasterization | Keep raster tiles alongside `layers/<pageId>.json` for now; vector layers render from tiles on load | TASK-217 |
| Persisting brush preset params | Currently frontend-only `BrushPresetId`; hardcoded `hardness: 0.92` in `toNativeVectorStrokes` (`useVectorDrawing.ts:37`) | TASK-218 |
| SVG/PDF vector export | No vector export path exists today | TASK-219 |
| Vector collab deltas | Current collab sends full `vectorStrokes` array; delta sync is a later optimization | TASK-220 |

## 8. File Impact Map

| File | Change |
|---|---|
| `crates/ink-engine/src/document/types.rs:92-101` | Add `LayerType::PdfLinked` variant |
| `crates/ink-engine/src/document/types.rs:122-124` | `has_tiles()` returns `false` for `PdfLinked` |
| `crates/ink-engine/src/document/types.rs:353-462` | Add `PdfLinkedMeta` fields to `LayerNodeMeta` (or nested struct) |
| `crates/ink-engine/src/document/doc.rs:50-72` | No structural change; multi-page is frontend/storage concern |
| `crates/ink-engine/src/io/ink_format.rs:73-108` | Add `NoteinkManifest` struct with `format`, `schema_version`, `pages[]`, `sources[]` |
| `crates/ink-engine/src/io/ink_format.rs:663-737` | Per-page namespaced ZIP entry paths |
| `crates/ink-engine/src/io/ink_format.rs:976-1310` | New `parse_noteink_document()` alongside existing `parse_ink_document()` |
| `crates/ink-engine/src/tools/vector.rs:18-40` | No change in MVP (vector rasterizer stays as-is) |
| `src/utils/webStorage/types.ts:57` | Expand `OPFS_PDF_FILE` → `sources/pdf/<sourceId>.pdf` |
| `src/utils/webStorage/webDocumentStorage.ts:241-242` | Multi-source PDF write path |
| `src/utils/webStorage/webDocumentStorage.ts:426-442` | Byte-range streaming per source |
| `src/services/recoveryService.ts:881-930` | `include_sources: false` for checkpoints |
| `src/types/editor.ts:1125-1141` | No change (VectorStroke stays as-is in MVP) |
| `src/hooks/drawing/useVectorDrawing.ts:37` | No change in MVP (hardcoded hardness stays) |

## 9. Implementation Slices (ordered)

### Slice 1: `ink-engine` schema & `PdfLinked` + `.noteink` I/O
- Add `LayerType::PdfLinked` + `has_tiles()` guard (`types.rs`)
- Add `PdfLinkedMeta` fields to `LayerNodeMeta` (`types.rs`)
- Create `NoteinkManifest` struct + `parse_noteink_document()` + `serialize_noteink_document()` (`ink_format.rs`)
- Per-page namespaced ZIP entry paths (`ink_format.rs`)
- Unit tests: round-trip `.noteink` save/load, `.ink` backward-compat load

### Slice 2: Multi-source OPFS + recovery skip + LRU PDF cache
- Expand OPFS PDF storage to `sources/pdf/<sourceId>.pdf` (`webStorage/types.ts`, `webDocumentStorage.ts`)
- Add `include_sources` export flag; recovery checkpoints use `false` (`recoveryService.ts`)
- Implement LRU PDF tile cache keyed on `(source_id, page_index, crop_rect, zoom_tier)`
- Byte-range streaming per source with degraded-read fallback

### Slice 3: Frontend multi-page UI + `PdfLinked` stacking/crop + `.ink` → `.noteink` upgrade prompt
- New Canvas dialog: Canvas vs Notebook mode switcher
- Page navigation/thumbnails in workspace chrome
- `PdfLinked` layer creation, stacking, crop UI
- One-way upgrade prompt when `.ink` gains page 2 or `PdfLinked`
- PDF ingest: chunked `File.slice` → `sources/pdf/<sourceId>.pdf`, record `sha256` + `pageCount`
- Hybrid PDF export via pdf-lib

### Post-MVP follow-up tasks
- **TASK-217:** Post-load vector re-rasterization (regenerate raster tiles from `layers/<pageId>.json` on load)
- **TASK-218:** Persist brush preset params per stroke/layer
- **TASK-219:** SVG/PDF vector export
- **TASK-220:** Vector collab delta sync

## 10. Constraints for implementation

- Do **not** modify core `ink-engine` render/brush logic or `src-tauri/` native paths (web-first feature).
- Reuse existing lower-level codecs (ZIP64, STORE, tile/mask binary headers) — no container redesign.
- Keep the lock/conflict + degraded-read behavior from TASK-209/210 for PDF byte-range reads.
- `.ink` files are **never** silently upgraded; the one-way switch to `.noteink` is explicit and user-prompted.
- Gates per commit: `tsc --noEmit`, `vitest run`, `cargo test -p ink-wasm`, `INK_WEB_TARGET=1 vite build`.

## 11. Out of scope (later phases)

- Phase 2B (TASK-215): non-destructive page ops (insert blank/grid between PDF slides, reorder/hide, merge PDFs without duplicating sources).
- Phase 2C (TASK-216): break-out margin, vector pull, live slide-deck swap.
- Share-to-Note ingest (Web Share Target / File Handling / Tauri intents) lands after the core ingest path.