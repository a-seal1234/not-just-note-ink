/**
 * PDFium WASM implementation of `PdfRenderBackend`.
 *
 * Uses `@embedpdf/pdfium` (MIT wrapping Apache-2.0/BSD PDFium — NO AGPL).
 * Designed to run EXCLUSIVELY inside `pdfWorker.ts` so parsing, rendering,
 * and text extraction never block the main thread or the 6ms ink input budget.
 */

import type { WrappedPdfiumModule } from '@embedpdf/pdfium';
// TASK-214 dedup: import the PDFium WASM binary as a Vite asset URL so the
// backend fetches the SAME hashed copy Vite emits for the worker's
// `import.meta.url` reference — `dist/` ships exactly ONE `pdfium*.wasm`.
import pdfiumWasmAssetUrl from '@embedpdf/pdfium/pdfium.wasm?url';
import {
  PDF_MAX_LOD_DIMENSION,
  PDF_MAX_TILE_DIMENSION,
  clampLodBitmapSize,
  resolveEffectiveCropRect,
} from './pdfCoordinates';
import type {
  PdfRect,
  PdfRenderBackend,
  PdfRenderedTile,
  PdfRenderedViewportRect,
  PdfRenderRequest,
  PdfTextSpan,
  PdfViewportRectRequest,
} from './types';

// PDFium bitmap format constant: 4 bytes per pixel (BGRA, 8-bit each).
const FPDFBitmap_BGRA = 4;
// PDFium rendering flag: render annotations alongside page content.
//
// NOTE — these two flag values are empirically pinned against the exact
// `@embedpdf/pdfium` build this app ships (2.15.1), NOT against the standard
// `fpdfview.h` table (which lists FPDF_ANNOT = 1<<1 and
// FPDF_REVERSE_BYTE_ORDER = 1<<13). Probes on 2026-12-19 (annotation
// appearance-stream fixture + blue-fill byte-order fixture) showed that in
// THIS build 0x01 enables annotation AP rendering and 0x10 reverses the
// bitmap byte order (BGRA → RGBA); the standard-table values are no-ops here
// (0x02 renders no annotations, 0x2000 does not reverse). Do not "correct"
// these constants to the fpdfview.h values without re-running those probes —
// it would silently drop annotations and swap the R/B channels of every tile.
const FPDF_ANNOT = 0x01;
// PDFium rendering flag: reverse byte order (BGRx/BGRA vs RGBx/RGBA) when supported.
const FPDF_REVERSE_BYTE_ORDER = 0x10;

interface LoadedPdfDoc {
  docPtr: number;
  dataPtr: number;
  byteLength: number;
  pageCount: number;
}

function getHeapU8(mod: WrappedPdfiumModule): Uint8Array {
  const heap = (mod.pdfium as unknown as { HEAPU8?: Uint8Array }).HEAPU8;
  if (!heap) {
    throw new Error('PDFium WASM runtime did not expose HEAPU8');
  }
  return heap;
}

/**
 * Default URL for the self-hosted `pdfium.wasm` binary.
 * TASK-214 dedup: resolves to the Vite-emitted hashed asset (the SAME file the
 * worker's `import.meta.url` references), so `dist/` ships exactly one copy.
 */
export function resolveDefaultPdfiumWasmUrl(): string {
  return pdfiumWasmAssetUrl;
}

/**
 * TASK-214 follow-up: resolve the pdfium.wasm asset URL against the current
 * execution context — the pdfWorker's `self.location` when running inside the
 * worker, the document location otherwise.
 *
 * Vite emits asset URLs as base-prefixed absolute paths (e.g.
 * `/not-just-note-ink/assets/pdfium-<hash>.wasm` under
 * `--base=/not-just-note-ink/`), so resolving against the worker location
 * keeps the GitHub Pages subpath intact: no double-prefixing, no loss of the
 * base path, and a custom `wasmUrl` override resolves the same way. Exported
 * so unit tests can pin the non-root base path contract without a worker.
 */
export function resolvePdfiumWasmUrlForContext(
  candidateUrl: string | undefined,
  contextHref?: string
): string {
  const url = candidateUrl || resolveDefaultPdfiumWasmUrl();
  if (!contextHref) return url;
  try {
    return new URL(url, contextHref).href;
  } catch {
    // Unparseable context (or URL) — hand the raw value back to fetch(), which
    // applies its own base resolution.
    return url;
  }
}

/** Best-effort `self.location.href` for the current context (worker or document). */
function currentContextHref(): string | undefined {
  try {
    if (typeof self !== 'undefined' && self.location && typeof self.location.href === 'string') {
      return self.location.href;
    }
  } catch {
    // Some embedders block location access; fall through to raw resolution.
  }
  return undefined;
}

/**
 * Group per-character PDFium text metrics into readable line-oriented spans
 * in top-left PDF point coordinates.
 */
function buildTextSpansFromChars(
  chars: ReadonlyArray<{
    ch: string;
    left: number;
    top: number;
    right: number;
    bottom: number;
    generated: boolean;
  }>,
  pageIndex: number
): PdfTextSpan[] {
  const spans: PdfTextSpan[] = [];
  let text = '';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let prevRight = 0;
  let prevMidY = 0;
  let prevHeight = 0;
  let hasActive = false;

  const flush = () => {
    if (!hasActive) return;
    const trimmed = text.trim();
    if (trimmed.length > 0 && maxX > minX && maxY > minY) {
      spans.push({
        text: trimmed,
        rect: [minX, minY, maxX - minX, maxY - minY],
        pageIndex,
      });
    }
    text = '';
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
    hasActive = false;
  };

  for (const c of chars) {
    if (c.ch === '\r' || c.ch === '\n' || c.ch === '\u0000') {
      flush();
      continue;
    }

    const w = c.right - c.left;
    const h = c.bottom - c.top;
    const isWhitespace = /^\s$/.test(c.ch);

    if (w <= 0 || h <= 0) {
      if (hasActive && isWhitespace) {
        text += ' ';
      }
      continue;
    }

    const midY = (c.top + c.bottom) * 0.5;
    if (hasActive) {
      const refHeight = Math.max(4, prevHeight, h);
      const lineBreak = Math.abs(midY - prevMidY) > refHeight * 0.65;
      const largeGap = c.left - prevRight > refHeight * 1.5;
      if (lineBreak || largeGap) {
        flush();
      } else if (!isWhitespace && c.left - prevRight > refHeight * 0.25 && !text.endsWith(' ')) {
        text += ' ';
      }
    }

    text += c.ch;
    minX = Math.min(minX, c.left);
    minY = Math.min(minY, c.top);
    maxX = Math.max(maxX, c.right);
    maxY = Math.max(maxY, c.bottom);
    prevRight = Math.max(prevRight, c.right);
    prevMidY = midY;
    prevHeight = h;
    hasActive = true;
  }

  flush();
  return spans;
}

export class PdfiumRenderBackend implements PdfRenderBackend {
  private module: WrappedPdfiumModule | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly docs = new Map<string, LoadedPdfDoc>();

  async init(wasmUrl?: string): Promise<void> {
    if (this.module) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      // TASK-214 follow-up: resolve against the worker/document location so the
      // Vite base path (e.g. /not-just-note-ink/) survives on GitHub Pages.
      const url = resolvePdfiumWasmUrlForContext(wasmUrl, currentContextHref());
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch pdfium.wasm (${response.status}) from ${url}`);
      }
      const wasmBinary = await response.arrayBuffer();
      const pdfiumPkg = await import('@embedpdf/pdfium');
      const mod = await pdfiumPkg.init({ wasmBinary });
      mod.FPDF_InitLibrary();
      this.module = mod;
    })().catch((err) => {
      this.initPromise = null;
      throw err;
    });

    return this.initPromise;
  }

  private requireModule(): WrappedPdfiumModule {
    if (!this.module) {
      throw new Error('PdfiumRenderBackend is not initialized. Call init() first.');
    }
    return this.module;
  }

  async loadDocument(sourceId: string, bytes: Uint8Array): Promise<{ pageCount: number }> {
    await this.init();
    const mod = this.requireModule();

    // Replace existing handle if reloading the same sourceId.
    this.unloadDocument(sourceId);

    const dataPtr = mod.pdfium.wasmExports.malloc(bytes.byteLength);
    if (!dataPtr) {
      throw new Error(`PDFium malloc failed for ${bytes.byteLength} bytes`);
    }
    getHeapU8(mod).set(bytes, dataPtr);

    const docPtr = mod.FPDF_LoadMemDocument(dataPtr, bytes.byteLength, '');
    if (!docPtr) {
      mod.pdfium.wasmExports.free(dataPtr);
      throw new Error(`PDFium failed to load document "${sourceId}"`);
    }

    const pageCount = mod.FPDF_GetPageCount(docPtr);
    this.docs.set(sourceId, {
      docPtr,
      dataPtr,
      byteLength: bytes.byteLength,
      pageCount,
    });
    return { pageCount };
  }

  hasDocument(sourceId: string): boolean {
    return this.docs.has(sourceId);
  }

  async getPageSize(
    sourceId: string,
    pageIndex: number
  ): Promise<{ widthPt: number; heightPt: number }> {
    await this.init();
    const mod = this.requireModule();
    const doc = this.docs.get(sourceId);
    if (!doc) {
      throw new Error(`PDF source "${sourceId}" is not loaded`);
    }
    const pagePtr = mod.FPDF_LoadPage(doc.docPtr, pageIndex);
    if (!pagePtr) {
      throw new Error(`PDFium failed to load page ${pageIndex} of "${sourceId}"`);
    }
    try {
      return {
        widthPt: mod.FPDF_GetPageWidthF(pagePtr),
        heightPt: mod.FPDF_GetPageHeightF(pagePtr),
      };
    } finally {
      mod.FPDF_ClosePage(pagePtr);
    }
  }

  async renderPage(request: PdfRenderRequest): Promise<PdfRenderedTile> {
    await this.init();
    const mod = this.requireModule();
    const doc = this.docs.get(request.sourceId);
    if (!doc) {
      throw new Error(`PDF source "${request.sourceId}" is not loaded`);
    }

    const pagePtr = mod.FPDF_LoadPage(doc.docPtr, request.pageIndex);
    if (!pagePtr) {
      throw new Error(`PDFium failed to load page ${request.pageIndex} of "${request.sourceId}"`);
    }

    let bitmapPtr = 0;
    try {
      const pageWidthPt = mod.FPDF_GetPageWidthF(pagePtr);
      const pageHeightPt = mod.FPDF_GetPageHeightF(pagePtr);
      const crop = resolveEffectiveCropRect(request.cropRect, pageWidthPt, pageHeightPt);
      const [cropX, cropY, cropW, cropH] = crop;

      // Scale factor: 1.0 zoomTier renders at ~1.5 px/pt (108 dpi), capped to keep memory bounded.
      const baseScale = Math.max(0.25, request.zoomTier) * 1.5;
      let width = Math.max(1, Math.round(cropW * baseScale));
      let height = Math.max(1, Math.round(cropH * baseScale));
      if (width > PDF_MAX_TILE_DIMENSION || height > PDF_MAX_TILE_DIMENSION) {
        const clamp = PDF_MAX_TILE_DIMENSION / Math.max(width, height);
        width = Math.max(1, Math.round(width * clamp));
        height = Math.max(1, Math.round(height * clamp));
      }

      const scaleX = width / cropW;
      const scaleY = height / cropH;
      const fullSizeX = Math.max(1, Math.round(pageWidthPt * scaleX));
      const fullSizeY = Math.max(1, Math.round(pageHeightPt * scaleY));
      const startX = Math.round(-cropX * scaleX);
      const startY = Math.round(-cropY * scaleY);

      bitmapPtr = mod.FPDFBitmap_Create(width, height, 1);
      if (!bitmapPtr) {
        throw new Error(`PDFium failed to allocate ${width}x${height} bitmap`);
      }

      const fillColor = request.renderBg === 'transparent' ? 0x00000000 : 0xffffffff;
      mod.FPDFBitmap_FillRect(bitmapPtr, 0, 0, width, height, fillColor);

      const flags = FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER;
      mod.FPDF_RenderPageBitmap(
        bitmapPtr,
        pagePtr,
        startX,
        startY,
        fullSizeX,
        fullSizeY,
        0,
        flags
      );

      const bufferPtr = mod.FPDFBitmap_GetBuffer(bitmapPtr);
      const stride = mod.FPDFBitmap_GetStride(bitmapPtr);
      const format = mod.FPDFBitmap_GetFormat(bitmapPtr);
      const rgba = new Uint8Array(width * height * 4);
      const heap = getHeapU8(mod);

      if (stride === width * 4 && format === FPDFBitmap_BGRA && (flags & FPDF_REVERSE_BYTE_ORDER) !== 0) {
        rgba.set(heap.subarray(bufferPtr, bufferPtr + width * height * 4));
      } else {
        for (let row = 0; row < height; row++) {
          const srcRow = bufferPtr + row * stride;
          const dstRow = row * width * 4;
          for (let col = 0; col < width; col++) {
            const s = srcRow + col * 4;
            const d = dstRow + col * 4;
            if ((flags & FPDF_REVERSE_BYTE_ORDER) !== 0) {
              rgba[d] = heap[s];
              rgba[d + 1] = heap[s + 1];
              rgba[d + 2] = heap[s + 2];
              rgba[d + 3] = heap[s + 3];
            } else {
              // Convert BGRA → RGBA
              rgba[d] = heap[s + 2];
              rgba[d + 1] = heap[s + 1];
              rgba[d + 2] = heap[s];
              rgba[d + 3] = heap[s + 3];
            }
          }
        }
      }

      return {
        sourceId: request.sourceId,
        pageIndex: request.pageIndex,
        cropRect: request.cropRect ? [...request.cropRect] : null,
        zoomTier: request.zoomTier,
        renderBg: request.renderBg,
        width,
        height,
        pageWidthPt,
        pageHeightPt,
        rgba,
      };
    } finally {
      if (bitmapPtr) mod.FPDFBitmap_Destroy(bitmapPtr);
      mod.FPDF_ClosePage(pagePtr);
    }
  }

  /**
   * Render an arbitrary displayed PDF-point sub-rect at target physical pixel
   * density (clamped to `PDF_MAX_LOD_DIMENSION`) using `FPDF_RenderPageBitmapWithMatrix`.
   *
   * Empirically verified on `@embedpdf/pdfium` 2.15.1 (including `/Rotate 90`
   * pages): `FS_MATRIX = [scaleX, 0, 0, scaleY, -rx * scaleX, -ry * scaleY]`
   * and `FS_RECTF = [0, 0, width, height]` operate in displayed top-left page
   * coordinates, and `FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER` (`0x01 | 0x10`)
   * produces tightly packed RGBA bytes.
   */
  async renderViewportRect(request: PdfViewportRectRequest): Promise<PdfRenderedViewportRect> {
    await this.init();
    const mod = this.requireModule();
    const doc = this.docs.get(request.sourceId);
    if (!doc) {
      throw new Error(`PDF source "${request.sourceId}" is not loaded`);
    }

    const pagePtr = mod.FPDF_LoadPage(doc.docPtr, request.pageIndex);
    if (!pagePtr) {
      throw new Error(`PDFium failed to load page ${request.pageIndex} of "${request.sourceId}"`);
    }

    let bitmapPtr = 0;
    let matrixPtr = 0;
    let clipPtr = 0;
    try {
      const pageWidthPt = mod.FPDF_GetPageWidthF(pagePtr);
      const pageHeightPt = mod.FPDF_GetPageHeightF(pagePtr);

      const [rawX, rawY, rawW, rawH] = request.rectPt;
      if (
        !Number.isFinite(rawX) ||
        !Number.isFinite(rawY) ||
        !Number.isFinite(rawW) ||
        !Number.isFinite(rawH) ||
        rawW <= 0 ||
        rawH <= 0
      ) {
        throw new Error(`Invalid viewport rect [${request.rectPt.join(', ')}]`);
      }

      const x0 = Math.max(0, Math.min(pageWidthPt, rawX));
      const y0 = Math.max(0, Math.min(pageHeightPt, rawY));
      const x1 = Math.max(0, Math.min(pageWidthPt, rawX + rawW));
      const y1 = Math.max(0, Math.min(pageHeightPt, rawY + rawH));
      const rw = x1 - x0;
      const rh = y1 - y0;
      if (rw <= 1e-4 || rh <= 1e-4) {
        throw new Error(`Viewport rect lies outside page bounds (${pageWidthPt}x${pageHeightPt}pt)`);
      }

      // Scale target pixels by the clamped-vs-requested fraction so clipping to
      // page edges preserves exact aspect ratio and physical density.
      const densityW = (request.pixelWidth * rw) / rawW;
      const densityH = (request.pixelHeight * rh) / rawH;
      const { width, height } = clampLodBitmapSize(densityW, densityH, PDF_MAX_LOD_DIMENSION);

      const scaleX = width / rw;
      const scaleY = height / rh;

      bitmapPtr = mod.FPDFBitmap_Create(width, height, 1);
      if (!bitmapPtr) {
        throw new Error(`PDFium failed to allocate ${width}x${height} LOD bitmap`);
      }

      const fillColor = request.renderBg === 'transparent' ? 0x00000000 : 0xffffffff;
      mod.FPDFBitmap_FillRect(bitmapPtr, 0, 0, width, height, fillColor);

      // Allocate FS_MATRIX (6 f32) and FS_RECTF (4 f32); construct typed views
      // AFTER both mallocs so WASM linear memory growth can never detach them.
      matrixPtr = mod.pdfium.wasmExports.malloc(6 * 4);
      clipPtr = mod.pdfium.wasmExports.malloc(4 * 4);
      if (!matrixPtr || !clipPtr) {
        throw new Error('PDFium malloc failed for FS_MATRIX / FS_RECTF');
      }
      const heapBuf = getHeapU8(mod).buffer;
      new Float32Array(heapBuf, matrixPtr, 6).set([
        scaleX,
        0,
        0,
        scaleY,
        -x0 * scaleX,
        -y0 * scaleY,
      ]);
      new Float32Array(heapBuf, clipPtr, 4).set([0, 0, width, height]);

      const flags = FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER;
      mod.FPDF_RenderPageBitmapWithMatrix(bitmapPtr, pagePtr, matrixPtr, clipPtr, flags);

      const bufferPtr = mod.FPDFBitmap_GetBuffer(bitmapPtr);
      const stride = mod.FPDFBitmap_GetStride(bitmapPtr);
      const format = mod.FPDFBitmap_GetFormat(bitmapPtr);
      const rgba = new Uint8Array(width * height * 4);
      const heap = getHeapU8(mod);

      if (stride === width * 4 && format === FPDFBitmap_BGRA && (flags & FPDF_REVERSE_BYTE_ORDER) !== 0) {
        rgba.set(heap.subarray(bufferPtr, bufferPtr + width * height * 4));
      } else {
        for (let row = 0; row < height; row++) {
          const srcRow = bufferPtr + row * stride;
          const dstRow = row * width * 4;
          for (let col = 0; col < width; col++) {
            const s = srcRow + col * 4;
            const d = dstRow + col * 4;
            if ((flags & FPDF_REVERSE_BYTE_ORDER) !== 0) {
              rgba[d] = heap[s];
              rgba[d + 1] = heap[s + 1];
              rgba[d + 2] = heap[s + 2];
              rgba[d + 3] = heap[s + 3];
            } else {
              rgba[d] = heap[s + 2];
              rgba[d + 1] = heap[s + 1];
              rgba[d + 2] = heap[s];
              rgba[d + 3] = heap[s + 3];
            }
          }
        }
      }

      const clampedRect: PdfRect = [x0, y0, rw, rh];
      return {
        sourceId: request.sourceId,
        pageIndex: request.pageIndex,
        rectPt: clampedRect,
        renderBg: request.renderBg,
        width,
        height,
        pageWidthPt,
        pageHeightPt,
        rgba,
      };
    } finally {
      if (clipPtr) mod.pdfium.wasmExports.free(clipPtr);
      if (matrixPtr) mod.pdfium.wasmExports.free(matrixPtr);
      if (bitmapPtr) mod.FPDFBitmap_Destroy(bitmapPtr);
      mod.FPDF_ClosePage(pagePtr);
    }
  }

  async extractTextSpans(sourceId: string, pageIndex: number): Promise<PdfTextSpan[]> {
    await this.init();
    const mod = this.requireModule();
    const doc = this.docs.get(sourceId);
    if (!doc) {
      throw new Error(`PDF source "${sourceId}" is not loaded`);
    }

    const pagePtr = mod.FPDF_LoadPage(doc.docPtr, pageIndex);
    if (!pagePtr) {
      throw new Error(`PDFium failed to load page ${pageIndex} of "${sourceId}"`);
    }

    let textPagePtr = 0;
    let boxPtr = 0;
    try {
      const pageHeightPt = mod.FPDF_GetPageHeightF(pagePtr);
      textPagePtr = mod.FPDFText_LoadPage(pagePtr);
      if (!textPagePtr) return [];

      const count = mod.FPDFText_CountChars(textPagePtr);
      if (count <= 0) return [];

      // Allocate 4 IEEE-754 doubles (left, right, bottom, top) once for all chars.
      boxPtr = mod.pdfium.wasmExports.malloc(4 * 8);
      if (!boxPtr) return [];

      const chars: Array<{
        ch: string;
        left: number;
        top: number;
        right: number;
        bottom: number;
        generated: boolean;
      }> = [];

      for (let i = 0; i < count; i++) {
        const code = mod.FPDFText_GetUnicode(textPagePtr, i);
        if (code === 0) continue;
        const ch = String.fromCodePoint(code);
        const generated = mod.FPDFText_IsGenerated(textPagePtr, i) !== 0;

        const ok = mod.FPDFText_GetCharBox(
          textPagePtr,
          i,
          boxPtr,
          boxPtr + 8,
          boxPtr + 16,
          boxPtr + 24
        );
        if (!ok) {
          chars.push({ ch, left: 0, top: 0, right: 0, bottom: 0, generated });
          continue;
        }

        const left = mod.pdfium.getValue(boxPtr, 'double');
        const right = mod.pdfium.getValue(boxPtr + 8, 'double');
        const bottomPdf = mod.pdfium.getValue(boxPtr + 16, 'double');
        const topPdf = mod.pdfium.getValue(boxPtr + 24, 'double');

        // Convert PDF bottom-left origin to top-left origin for web display.
        const top = pageHeightPt - topPdf;
        const bottom = pageHeightPt - bottomPdf;

        chars.push({ ch, left, top, right, bottom, generated });
      }

      return buildTextSpansFromChars(chars, pageIndex);
    } finally {
      if (boxPtr) mod.pdfium.wasmExports.free(boxPtr);
      if (textPagePtr) mod.FPDFText_ClosePage(textPagePtr);
      mod.FPDF_ClosePage(pagePtr);
    }
  }

  unloadDocument(sourceId: string): void {
    const doc = this.docs.get(sourceId);
    if (!doc || !this.module) return;
    this.module.FPDF_CloseDocument(doc.docPtr);
    this.module.pdfium.wasmExports.free(doc.dataPtr);
    this.docs.delete(sourceId);
  }

  dispose(): void {
    for (const sourceId of Array.from(this.docs.keys())) {
      this.unloadDocument(sourceId);
    }
    this.docs.clear();
  }
}
