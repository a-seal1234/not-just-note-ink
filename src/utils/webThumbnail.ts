/**
 * TASK-214 — Page-1 default thumbnails for the web Recent Projects cards.
 *
 * Storage: OPFS `thumbnail.png` per document (via
 * `webDocumentStorage.saveThumbnail` / `readThumbnail`) + the catalog entry's
 * `thumbnail` bytes. NEVER localStorage — thumbnails must survive a catalog
 * wipe and stay out of the localStorage quota.
 *
 * Capture sources, in order:
 *   1. PDF notebooks  → PDFium Page-1 RGBA bitmap (`PdfRendererClient`),
 *      always Page 1 regardless of the currently viewed page;
 *   2. Ink-only docs  → `preview.png` extracted from the `.ink` v2 bytes
 *      (`webSerializeInk`) — the Rust serializer already renders a flattened
 *      ≤512px preview, so no WebGPU canvas readback and zero WASM changes;
 *   3. Fallback       → display-canvas capture (browser only; blank-readback
 *      guard rejects transparent frames).
 *
 * Page-1 guard (`captureSaveThumbnail`): a save/checkpoint while viewing
 * Page 2+ NEVER overwrites an existing Page-1 cover thumbnail.
 */

import { unzipSync, unzlibSync, zlibSync } from 'fflate';
import type { NotebookDocumentMeta } from '../types/editor';
import { computeCrc32 } from './webStorage/walFormat';
import { webDocumentStorage } from './webStorage/webDocumentStorage';
import { getPdfRendererClient } from '../services/pdf';

// Re-exported for the thumbnail API surface (pure helper lives in utils/dataUrl).
export { bytesToDataUrl } from './dataUrl';

/** Target cap for stored thumbnails (max edge, px). */
export const THUMBNAIL_MAX_EDGE = 320;

export interface RgbaSnapshot {
  rgba: Uint8Array;
  width: number;
  height: number;
}

export interface ThumbnailCaptureDeps {
  /** PDF tile render seam (defaults to the PdfRendererClient singleton). */
  renderPdfTile?: (
    docId: string,
    sourceId: string,
    pageIndex: number
  ) => Promise<RgbaSnapshot | null>;
  /** Display-canvas capture seam (defaults to DOM readback; browser only). */
  captureCanvas?: () => RgbaSnapshot | null;
  /** Existing-thumbnail probe seam (defaults to webDocumentStorage.readThumbnail). */
  readExistingThumbnail?: (docId: string) => Promise<Uint8Array | null>;
}

export interface CaptureThumbnailOptions {
  /** The document's notebook model; `null` = plain canvas document. */
  notebook: NotebookDocumentMeta | null;
  /** The active page's `.ink` v2 bytes (source for `preview.png` extraction). */
  inkBytes?: Uint8Array | null;
  /** Test seams — omit in production. */
  deps?: ThumbnailCaptureDeps;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Box-average downscale so the max edge is `maxEdge` (smaller images pass
 * through untouched). Returns a fresh RGBA buffer.
 */
export function downscaleRgbaBox(
  rgba: Uint8Array,
  width: number,
  height: number,
  maxEdge: number = THUMBNAIL_MAX_EDGE
): RgbaSnapshot {
  if (width <= 0 || height <= 0) return { rgba: new Uint8Array(0), width: 0, height: 0 };
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { rgba, width, height };
  const scale = maxEdge / longest;
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(outW * outH * 4);
  const xRatio = width / outW;
  const yRatio = height / outH;
  for (let oy = 0; oy < outH; oy++) {
    const sy0 = Math.floor(oy * yRatio);
    const sy1 = Math.min(height, Math.max(sy0 + 1, Math.floor((oy + 1) * yRatio)));
    for (let ox = 0; ox < outW; ox++) {
      const sx0 = Math.floor(ox * xRatio);
      const sx1 = Math.min(width, Math.max(sx0 + 1, Math.floor((ox + 1) * xRatio)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const rowBase = sy * width * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          const src = rowBase + sx * 4;
          r += rgba[src];
          g += rgba[src + 1];
          b += rgba[src + 2];
          a += rgba[src + 3];
          count++;
        }
      }
      const dst = (oy * outW + ox) * 4;
      if (count > 0) {
        out[dst] = Math.round(r / count);
        out[dst + 1] = Math.round(g / count);
        out[dst + 2] = Math.round(b / count);
        out[dst + 3] = Math.round(a / count);
      }
    }
  }
  return { rgba: out, width: outW, height: outH };
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>>
    0
  );
}

/**
 * Minimal PNG decoder for the Rust serializer's preview output: 8-bit
 * RGB/RGBA, non-interlaced, filter types 0–4. Returns RGBA8, or `null` for
 * anything outside that envelope (graceful degradation — callers fall back).
 */
export function decodePngToRgba(pngBytes: Uint8Array): RgbaSnapshot | null {
  try {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (pngBytes.length < 8) return null;
    for (let i = 0; i < 8; i++) {
      if (pngBytes[i] !== sig[i]) return null;
    }
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks: Uint8Array[] = [];
    while (offset + 8 <= pngBytes.length) {
      const length = readU32BE(pngBytes, offset);
      const type = String.fromCharCode(
        pngBytes[offset + 4],
        pngBytes[offset + 5],
        pngBytes[offset + 6],
        pngBytes[offset + 7]
      );
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > pngBytes.length) return null;
      const data = pngBytes.subarray(dataStart, dataEnd);
      if (type === 'IHDR') {
        width = readU32BE(data, 0);
        height = readU32BE(data, 4);
        bitDepth = data[8];
        colorType = data[9];
        if (data[12] !== 0) return null; // interlaced: unsupported
      } else if (type === 'IDAT') {
        idatChunks.push(data);
      } else if (type === 'IEND') {
        break;
      }
      offset = dataEnd + 4;
    }
    if (width === 0 || height === 0 || bitDepth !== 8) return null;
    if (colorType !== 2 && colorType !== 6) return null; // RGB or RGBA only
    const channels = colorType === 6 ? 4 : 3;

    let total = 0;
    for (const c of idatChunks) total += c.length;
    if (total === 0) return null;
    const compressed = new Uint8Array(total);
    let pos = 0;
    for (const c of idatChunks) {
      compressed.set(c, pos);
      pos += c.length;
    }
    const raw = unzlibSync(compressed);
    const rowBytes = width * channels;
    if (raw.length < height * (1 + rowBytes)) return null;

    const rgba = new Uint8Array(width * height * 4);
    let prev = new Uint8Array(rowBytes);
    for (let y = 0; y < height; y++) {
      const rowStart = y * (1 + rowBytes);
      const filter = raw[rowStart];
      const scanline = raw.subarray(rowStart + 1, rowStart + 1 + rowBytes);
      const cur = new Uint8Array(rowBytes);
      for (let x = 0; x < rowBytes; x++) {
        const a = x >= channels ? cur[x - channels] : 0;
        const b = prev[x];
        const c = x >= channels ? prev[x - channels] : 0;
        let val = scanline[x];
        switch (filter) {
          case 0:
            break; // None
          case 1:
            val = (val + a) & 0xff; // Sub
            break;
          case 2:
            val = (val + b) & 0xff; // Up
            break;
          case 3:
            val = (val + Math.floor((a + b) / 2)) & 0xff; // Average
            break;
          case 4: {
            // Paeth
            const p = a + b - c;
            const pa = Math.abs(p - a);
            const pb = Math.abs(p - b);
            const pc = Math.abs(p - c);
            const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            val = (val + pred) & 0xff;
            break;
          }
          default:
            return null;
        }
        cur[x] = val;
      }
      const outStart = y * width * 4;
      if (channels === 4) {
        rgba.set(cur, outStart);
      } else {
        for (let x = 0; x < width; x++) {
          rgba[outStart + x * 4] = cur[x * 3];
          rgba[outStart + x * 4 + 1] = cur[x * 3 + 1];
          rgba[outStart + x * 4 + 2] = cur[x * 3 + 2];
          rgba[outStart + x * 4 + 3] = 255;
        }
      }
      prev = cur;
    }
    return { rgba, width, height };
  } catch {
    return null;
  }
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  // CRC covers the chunk type + data (PNG spec).
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(out.subarray(4, 8), 0);
  crcInput.set(data, 4);
  view.setUint32(8 + data.length, computeCrc32(crcInput));
  return out;
}

/**
 * Encode RGBA8 → PNG (8-bit RGBA, filter None, zlib via fflate). Round-trips
 * with {@link decodePngToRgba} and renders in every browser `<img>`.
 */
export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  const raw = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + rowBytes)] = 0; // filter: None
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), y * (1 + rowBytes) + 1);
  }
  const idat = zlibSync(raw);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none
  const chunks = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

// `bytesToDataUrl` lives in the pure utils/dataUrl module (re-exported here
// for the thumbnail API surface).

/**
 * Extract the `preview.png` entry from `.ink` v2 ZIP bytes. The Rust
 * serializer stores a flattened ≤512px preview (STORE, no re-deflation);
 * returns `null` when absent or the bytes are not a ZIP.
 */
export function extractInkPreviewPng(inkBytes: Uint8Array): Uint8Array | null {
  try {
    if (
      !inkBytes ||
      inkBytes.length < 4 ||
      inkBytes[0] !== 0x50 ||
      inkBytes[1] !== 0x4b
    ) {
      return null;
    }
    const entries = unzipSync(inkBytes, { filter: (f) => f.name === 'preview.png' });
    const entry = entries['preview.png'];
    return entry && entry.byteLength > 0 ? entry : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Capture orchestration
// ---------------------------------------------------------------------------

async function defaultRenderPdfTile(
  docId: string,
  sourceId: string,
  pageIndex: number
): Promise<RgbaSnapshot | null> {
  const client = getPdfRendererClient();
  const tile = await client.renderTile(docId, {
    sourceId,
    pageIndex,
    cropRect: null,
    zoomTier: 1,
    renderBg: 'opaque',
  });
  return { rgba: tile.rgba, width: tile.width, height: tile.height };
}

/**
 * Display-canvas capture (browser only). Rejects blank/transparent frames —
 * a failed WebGPU readback must never become the document cover.
 */
function defaultCaptureCanvas(): RgbaSnapshot | null {
  try {
    if (typeof document === 'undefined') return null;
    const canvas = document.querySelector(
      'canvas[data-ink-wasm-canvas]'
    ) as HTMLCanvasElement | null;
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
    const scale = Math.min(1, THUMBNAIL_MAX_EDGE / Math.max(canvas.width, canvas.height));
    const outW = Math.max(1, Math.round(canvas.width * scale));
    const outH = Math.max(1, Math.round(canvas.height * scale));
    const off = document.createElement('canvas');
    off.width = outW;
    off.height = outH;
    const ctx = off.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, outW, outH);
    const data = ctx.getImageData(0, 0, outW, outH);
    let hasContent = false;
    for (let i = 3; i < data.data.length; i += 4) {
      if (data.data[i] !== 0) {
        hasContent = true;
        break;
      }
    }
    if (!hasContent) return null;
    return { rgba: new Uint8Array(data.data), width: outW, height: outH };
  } catch {
    return null;
  }
}

/**
 * Capture the Page-1 cover thumbnail bytes for `docId` (no storage write).
 * Order: PDFium Page-1 render → `.ink` `preview.png` extraction → canvas
 * capture. Returns `null` when every source is unavailable (best effort).
 */
export async function capturePageOneThumbnail(
  docId: string,
  opts: CaptureThumbnailOptions
): Promise<Uint8Array | null> {
  const deps = opts.deps ?? {};
  // 1. PDF notebooks: render Page 1 from PDFium — always the true Page-1
  //    cover, regardless of which page the user is viewing.
  const pdfSource = opts.notebook?.sources?.find((s) => s.kind === 'pdf');
  if (pdfSource) {
    const renderPdfTile = deps.renderPdfTile ?? defaultRenderPdfTile;
    try {
      const tile = await renderPdfTile(docId, pdfSource.id, 0);
      if (tile && tile.width > 0 && tile.height > 0) {
        const small = downscaleRgbaBox(tile.rgba, tile.width, tile.height);
        return encodeRgbaToPng(small.rgba, small.width, small.height);
      }
    } catch {
      // PDF render failed — fall through to the ink preview.
    }
  }
  // 2. Ink-only docs: the `.ink` v2 bytes already carry a flattened
  //    preview.png — decode + downscale it (no canvas readback needed).
  if (opts.inkBytes && opts.inkBytes.byteLength > 0) {
    const previewPng = extractInkPreviewPng(opts.inkBytes);
    if (previewPng) {
      const decoded = decodePngToRgba(previewPng);
      if (decoded && decoded.width > 0 && decoded.height > 0) {
        const small = downscaleRgbaBox(decoded.rgba, decoded.width, decoded.height);
        return encodeRgbaToPng(small.rgba, small.width, small.height);
      }
    }
  }
  // 3. Fallback: display-canvas capture (browser only).
  const captureCanvas = deps.captureCanvas ?? defaultCaptureCanvas;
  const snap = captureCanvas();
  if (snap && snap.width > 0 && snap.height > 0) {
    const small = downscaleRgbaBox(snap.rgba, snap.width, snap.height);
    return encodeRgbaToPng(small.rgba, small.width, small.height);
  }
  return null;
}

/**
 * Save/checkpoint-time thumbnail capture WITH the Page-1 guard:
 *   - viewing Page 1 (or a plain canvas doc) → refresh the cover;
 *   - viewing Page 2+ → keep the existing Page-1 cover untouched; only
 *     capture when no thumbnail exists yet (first-cover bootstrap).
 * Never throws — a thumbnail failure must never fail a save.
 */
export async function captureSaveThumbnail(
  docId: string,
  opts: CaptureThumbnailOptions
): Promise<Uint8Array | null> {
  try {
    const onPage1 =
      !opts.notebook || (opts.notebook.activePageIndex ?? 0) === 0;
    if (!onPage1) {
      const readExisting =
        opts.deps?.readExistingThumbnail ??
        ((id: string) => webDocumentStorage.readThumbnail(id));
      const existing = await readExisting(docId);
      if (existing && existing.byteLength > 0) return null; // Page-1 cover kept
    }
    return await capturePageOneThumbnail(docId, opts);
  } catch {
    return null;
  }
}

/**
 * Creation-time fire-and-forget: generate the Page-1 cover for a freshly
 * created PDF notebook (before any checkpoint exists). Best effort — the
 * next save re-derives the thumbnail if this fails.
 */
export async function ensurePageOneThumbnail(
  docId: string,
  notebook: NotebookDocumentMeta
): Promise<boolean> {
  try {
    const pdfSource = notebook.sources?.find((s) => s.kind === 'pdf');
    if (!pdfSource) return false;
    const existing = await webDocumentStorage.readThumbnail(docId);
    if (existing && existing.byteLength > 0) return true; // cover already present
    const bytes = await capturePageOneThumbnail(docId, { notebook });
    if (!bytes) return false;
    await webDocumentStorage.saveThumbnail(docId, bytes);
    return true;
  } catch (err) {
    console.warn('[webThumbnail] Page-1 thumbnail generation failed (best effort):', err);
    return false;
  }
}