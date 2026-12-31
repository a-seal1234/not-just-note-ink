/**
 * INK-NB-VEC — Hybrid PDF export service (pdf-lib).
 *
 * DESIGN.md Rev. 2 §5: pdf.js cannot WRITE PDFs, so pdf-lib assembles the
 * Hybrid PDF export:
 *   - each original PDF page is embedded via `copyPages` (its content stream
 *     and resources travel as-is → original vectors / selectable text /
 *     links preserved, the "XObject" path in the design doc);
 *   - the ink layer is overlaid as FULL VARIABLE-WIDTH VECTOR OUTLINES: the
 *     raw dense stroke samples are smoothed (centripetal Catmull-Rom),
 *     offset into a closed outline polygon with round caps, and emitted as
 *     filled PDF path operators (`m … l … h f`) — never constant-width
 *     stroke lines;
 *   - ALL ink draw operators (vector paths AND the raster-fallback image)
 *     are wrapped in an optional-content group (OCG) layer named
 *     'Ink Annotations' (`/OC /InkOCG BDC … EMC` + catalog `/OCProperties`)
 *     so Acrobat / Foxit / Okular / Evince can toggle the handwriting
 *     ON/OFF; `inkOcg: false` emits plain operators (backward compat);
 *   - pages whose ink is a raster capture embed the transparent ink-only
 *     PNG inside the SAME OCG; `rasterFallback` forces that path;
 *   - pages are processed sequentially with `AbortSignal` cancellation and
 *     `onProgress(done, total)` reporting;
 *   - deterministic stroke math stays in Rust/WASM (Invariant 2): this
 *     service only receives already-computed paths/rasters.
 *
 * CLEAN SEAM for the storage slices: PDF bytes are resolved through the
 * `PdfSourceProvider` interface below. Agent 2 owns `pdfIngest.ts` /
 * `pdfTileCache.ts` (TASK-214 Slice 2) — this module deliberately does NOT
 * import them; after their merge, wiring a provider that reads
 * `sources/pdf/<sourceId>.pdf` (OPFS byte-range streaming) is trivial.
 *
 * Coordinates: page inputs use top-left-origin document coordinates (the
 * canvas convention; CropBox + /Rotate are already mapped by the caller).
 * This service flips Y into the PDF bottom-left origin internally.
 *
 * LAZY CHUNK: the pdf-lib import below is intentionally static HERE — this
 * module is a lazy chunk. Never move it into the main bundle and never add
 * static pdf-lib imports in other modules (Invariant 1 keeps pdfium out of
 * the main bundle; pdf-lib must stay out of it too).
 */

import {
  PDFDocument,
  PDFOperator,
  PDFOperatorNames,
  PDFDict,
  PDFName,
  PDFRef,
  PDFString,
  closePath,
  endMarkedContent,
  fill,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
  setFillingRgbColor,
  setGraphicsState,
  type PDFPage,
} from 'pdf-lib';
import type {
  LayerItem,
  NotebookDocumentMeta,
  PdfLinkedMeta,
  VectorCapStyle,
  VectorJoinStyle,
} from '../types/editor';
import { getPdfLinkedMeta } from '../types/editor';
import {
  buildStrokeOutline,
  catmullRomResample,
  computeStrokeSides,
  round2,
  sanitizeStrokePoints,
  type VectorOutlinePoint,
} from '../utils/vectorStrokeGeometry';

/** US Letter in PDF points — default page size when none is given. */
export const DEFAULT_PDF_PAGE_WIDTH = 612;
export const DEFAULT_PDF_PAGE_HEIGHT = 792;

/**
 * OCG layer name shown in the viewer's Layers panel (Acrobat / Foxit /
 * Okular / Evince). All ink (vector outlines + raster fallback) is tagged
 * with it via `/OC /InkOCG BDC … EMC` marked content.
 */
const INK_OCG_NAME = 'Ink Annotations';
/** `/Properties` key on inked pages mapping the marked-content tag to the OCG. */
const INK_OCG_PROPERTY = 'InkOCG';

/** Reference to one page of an ingested source PDF. */
export interface HybridPdfSourcePageRef {
  /** Full bytes of the source PDF (resolved via a PdfSourceProvider). */
  bytes: Uint8Array;
  /** 0-based page index within the source PDF. */
  pageIndex: number;
}

/**
 * One raw dense stroke sample in top-left-origin page coordinates.
 * `width` is the local stroke width at that point in PDF points (derived
 * from VectorKnot pressure/width by the engine).
 */
export interface HybridPdfStrokePoint {
  x: number;
  y: number;
  width: number;
}

/**
 * One ink stroke path. `points` are RAW dense samples — this service
 * smooths them (centripetal Catmull-Rom) and converts the variable width
 * into a filled vector outline.
 */
export interface HybridPdfStrokePath {
  points: ReadonlyArray<HybridPdfStrokePoint>;
  /** '#rrggbb' or 'none' (no outline — fill-only shapes). */
  color: string;
  /** 0..1 (default 1). */
  opacity?: number;
  /** highlighter strokes use 'multiply' so the underlying text stays crisp. */
  blend?: 'normal' | 'multiply';
  /**
   * End cap style (default 'round'). Stamped from the vector brush panel at
   * commit time; rendered by the SHARED outline geometry so screen and PDF
   * match. Optional → legacy callers/paths keep the historical round cap.
   */
  capStyle?: VectorCapStyle;
  /** Corner join style (default 'miter' = sharp offset, historical shape). */
  joinStyle?: VectorJoinStyle;
  /**
   * Closed loop (audit #15): the centerline is a ring — the exporter emits
   * a capless closed outline instead of an open stroke with end caps.
   */
  closed?: boolean;
  /**
   * Interior fill color for closed shapes ('#rrggbb'; audit #15: was
   * dropped, so filled SVG-import shapes exported as outline-only).
   */
  fillColor?: string;
}

/** Vector stroke overlay for one page (already computed by the engine). */
export interface HybridPdfStrokeOverlay {
  /** Page size in PDF points (top-left origin). */
  width: number;
  height: number;
  paths: ReadonlyArray<HybridPdfStrokePath>;
}

export interface HybridPdfPageInput {
  /** Page size in PDF points (defaults to US Letter). */
  width?: number;
  height?: number;
  /** Original PDF page embedded as XObject (vectors preserved). */
  source?: HybridPdfSourcePageRef | null;
  /** Transparent raster overlay (PNG bytes) drawn above the page content. */
  overlayPng?: Uint8Array | null;
  /** Vector strokes converted to filled variable-width PDF path outlines. */
  strokeOverlay?: HybridPdfStrokeOverlay | null;
  /** Force the transparent-raster fallback for this page (skip vector path). */
  rasterFallback?: boolean;
  /** D4.4: Static media posters drawn in z-order (bounds + PNG bytes). */
  mediaPosters?: ReadonlyArray<{
    bounds: { x: number; y: number; width: number; height: number };
    pngBytes: Uint8Array;
    opacity?: number;
  }>;
}

export interface HybridPdfExportInput {
  title?: string;
  pages: ReadonlyArray<HybridPdfPageInput>;
}

export interface HybridPdfExportResult {
  bytes: Uint8Array;
  pageCount: number;
  /** Indices of pages whose original-PDF embed failed (blank + overlay fallback). */
  fallbackPageIndices: number[];
}

/** Options for {@link exportHybridPdf} / {@link exportNotebookHybridPdf}. */
export interface HybridPdfExportOptions {
  /**
   * Wrap all ink in the OCG layer 'Ink Annotations' (default true). When
   * false, ink operators are emitted plainly (no OCG structures at all).
   */
  inkOcg?: boolean;
  /**
   * D4.4: Lossless `.noteink` archive bytes to embed in `/Names` →
   * `/EmbeddedFiles` so the exported PDF can be re-imported as an
   * fully editable project (vector + HTML widgets intact).
   */
  noteinkBytes?: Uint8Array | null;
  /**
   * Checked BETWEEN pages (pages are processed sequentially). When the
   * signal is already aborted at the start of a page, the export throws
   * {@link HybridPdfExportAbortError} carrying how many pages completed.
   * A signal that fires after the LAST page completes does not abort —
   * the export finishes normally.
   */
  abortSignal?: AbortSignal;
  /** Called after each page completes: (done, total) with done 1-based. */
  onProgress?: (done: number, total: number) => void;
}

/**
 * Seam for Slice-2 ingest / LRU tile cache (Agent 2). The export service
 * never touches OPFS directly; it asks a provider for source bytes.
 */
export interface PdfSourceProvider {
  hasSource(sourceId: string): boolean;
  getSourceBytes(sourceId: string): Promise<Uint8Array | null>;
}

/**
 * TASK-214 — OPFS-backed `PdfSourceProvider` factory. Resolves ingested
 * source bytes from `sources/pdf/<sourceId>.pdf` through the storage
 * facade's whole-file reader (`webDocumentStorage.readPdfSourceBytes`, which
 * preserves the TASK-210 degraded-read fallback). The factory stays
 * storage-agnostic: the UI passes the real reader, tests inject a fake.
 */
export function createOpfsPdfSourceProvider(
  readBytes: (sourceId: string) => Promise<Uint8Array | null>
): PdfSourceProvider {
  return {
    // The synchronous hint is optimistic; `getSourceBytes` returning null is
    // the authoritative "unknown source" signal (the size map is async).
    hasSource: () => true,
    getSourceBytes: readBytes,
  };
}

export class HybridPdfExportError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'HybridPdfExportError';
  }
}

/**
 * Thrown when `options.abortSignal` fires between pages (user cancel).
 * `pagesCompleted` counts the pages that were fully processed before the
 * cancellation was observed; no PDF bytes are produced for a cancelled
 * export.
 */
export class HybridPdfExportAbortError extends HybridPdfExportError {
  constructor(readonly pagesCompleted: number, readonly total: number) {
    super(
      `Hybrid PDF export aborted after ${pagesCompleted} of ${total} page(s)`
    );
    this.name = 'HybridPdfExportAbortError';
  }
}

function normalizeHexColor(raw: string): { r: number; g: number; b: number } {
  const hex = String(raw ?? '').trim().replace(/^#/, '');
  const full =
    /^[0-9a-fA-F]{3}$/.test(hex)
      ? hex.split('').map((c) => c + c).join('')
      : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    return { r: 0, g: 0, b: 0 };
  }
  return {
    r: parseInt(full.slice(0, 2), 16) / 255,
    g: parseInt(full.slice(2, 4), 16) / 255,
    b: parseInt(full.slice(4, 6), 16) / 255,
  };
}

// ---------------------------------------------------------------------------
// OCG layer + ExtGState plumbing (pdf-lib low-level objects).
// ---------------------------------------------------------------------------

/**
 * Create the 'Ink Annotations' OCG and register it in the catalog's
 * /OCProperties (/OCGs array, /D default configuration with /ON listing the
 * OCG, /Order, /BaseState /ON). Called lazily — only when a page actually
 * has ink — so ink-free exports stay overhead-free.
 */
function createInkOcgLayer(doc: PDFDocument): PDFRef {
  const ctx = doc.context;
  const ocgDict = ctx.obj({
    Type: 'OCG',
    Name: PDFString.of(INK_OCG_NAME),
  });
  const ocgRef = ctx.register(ocgDict);
  const root = ctx.trailerInfo.Root;
  if (root) {
    const catalog = ctx.lookup(root, PDFDict);
    catalog.set(
      PDFName.of('OCProperties'),
      ctx.obj({
        OCGs: ctx.obj([ocgRef]),
        D: ctx.obj({
          // The OCG is visible when the document opens.
          ON: ctx.obj([ocgRef]),
          OFF: ctx.obj([]),
          Order: ctx.obj([ocgRef]),
          BaseState: 'ON',
        }),
      })
    );
  }
  return ocgRef;
}

/**
 * Attach the page's `/Resources /Properties << /InkOCG <ocgRef> >>` entry so
 * the `/OC /InkOCG BDC` marked-content tag resolves to the OCG.
 */
function attachInkProperties(page: PDFPage, ocgRef: PDFRef): void {
  // normalizedEntries() ensures /Resources (and its sub-dicts) exist.
  const resources = page.node.normalizedEntries().Resources;
  let properties = resources.lookupMaybe(PDFName.of('Properties'), PDFDict);
  if (!properties) {
    properties = page.doc.context.obj({});
    resources.set(PDFName.of('Properties'), properties);
  }
  properties.set(PDFName.of(INK_OCG_PROPERTY), ocgRef);
}

/** `/OC /InkOCG BDC` — opens the ink marked-content sequence. */
function inkBdcOperator(): PDFOperator {
  return PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [
    PDFName.of('OC'),
    PDFName.of(INK_OCG_PROPERTY),
  ]);
}

/**
 * Shared ExtGState dictionary for ink opacity / highlighter multiply.
 * `/BM /Multiply` blends the ink with the page content below (underlying
 * text stays crisp); `/ca` (+`/CA`) carries the path opacity. One indirect
 * object per (opacity, blend) combination, referenced from every page that
 * needs it.
 */
function getInkExtGStateRef(
  doc: PDFDocument,
  cache: Map<string, PDFRef>,
  opacity: number,
  multiply: boolean
): PDFRef {
  const cacheKey = `${opacity}|${multiply ? 'multiply' : 'normal'}`;
  let ref = cache.get(cacheKey);
  if (!ref) {
    const dict: Record<string, string | number> = { Type: 'ExtGState' };
    if (multiply) dict.BM = 'Multiply';
    if (opacity < 1) {
      dict.ca = opacity;
      dict.CA = opacity;
    }
    ref = doc.context.register(doc.context.obj(dict));
    cache.set(cacheKey, ref);
  }
  return ref;
}

/** Per-page `/Resources /ExtGState` key for the shared ink ExtGState. */
function getInkExtGStateKey(
  page: PDFPage,
  doc: PDFDocument,
  refCache: Map<string, PDFRef>,
  keyCache: Map<string, PDFName>,
  opacity: number,
  multiply: boolean
): PDFName {
  const cacheKey = `${opacity}|${multiply ? 'multiply' : 'normal'}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    const ref = getInkExtGStateRef(doc, refCache, opacity, multiply);
    key = page.node.newExtGState('InkGS', ref);
    keyCache.set(cacheKey, key);
  }
  return key;
}

/**
 * Emit one ink stroke as a filled variable-width vector outline:
 * q [gs] rg m l… h f Q (q/Q + gs only when opacity < 1 or multiply).
 *
 * Closed loops (`path.closed`) emit a capless closed ring: the offset sides
 * are joined directly instead of being capped at both ends. `fillColor`
 * fills the interior polygon first; `color: 'none'` skips the outline.
 */
function pushStrokePathOperators(
  page: PDFPage,
  doc: PDFDocument,
  path: HybridPdfStrokePath,
  overlayHeight: number,
  gsRefCache: Map<string, PDFRef>,
  gsKeyCache: Map<string, PDFName>
): void {
  if (!path || !path.points || path.points.length === 0) return;
  const center = sanitizeStrokePoints(path.points, overlayHeight);
  if (center.length === 0) return;

  const hasOutline = path.color !== 'none';
  const hasFill = typeof path.fillColor === 'string' && path.fillColor !== 'none';
  if (!hasOutline && !hasFill) return;

  // Interior fill for closed shapes (parity with the web bake).
  if (hasFill && path.closed === true && center.length >= 3) {
    const { r, g, b } = normalizeHexColor(path.fillColor as string);
    page.pushOperators(setFillingRgbColor(r, g, b));
    page.pushOperators(moveTo(round2(center[0].x), round2(center[0].y)));
    for (let k = 1; k < center.length; k++) {
      page.pushOperators(lineTo(round2(center[k].x), round2(center[k].y)));
    }
    page.pushOperators(closePath(), fill());
  }

  if (!hasOutline) return;

  let outline: VectorOutlinePoint[] | null;
  if (path.closed === true && center.length >= 3) {
    // Capless closed ring: offset sides joined directly. Close the seam by
    // repeating the first centerline point when the loop is not already
    // geometrically closed.
    let ring = center;
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Math.abs(first.x - last.x) > 1e-9 || Math.abs(first.y - last.y) > 1e-9) {
      ring = [...ring, first];
    }
    const sides = computeStrokeSides(ring, path.joinStyle);
    outline = sides ? [...sides.left, ...[...sides.right].reverse()] : null;
  } else {
    const smoothed = center.length >= 3 ? catmullRomResample(center) : center;
    outline = buildStrokeOutline(smoothed, {
      capStyle: path.capStyle,
      joinStyle: path.joinStyle,
    });
  }
  if (!outline || outline.length < 3) return;

  const { r, g, b } = normalizeHexColor(path.color);
  const opacity =
    typeof path.opacity === 'number' && Number.isFinite(path.opacity)
      ? Math.max(0, Math.min(1, path.opacity))
      : 1;
  const multiply = path.blend === 'multiply';

  const ops: PDFOperator[] = [];
  const needsGs = opacity < 1 || multiply;
  if (needsGs) {
    ops.push(pushGraphicsState());
    const gsKey = getInkExtGStateKey(
      page,
      doc,
      gsRefCache,
      gsKeyCache,
      opacity,
      multiply
    );
    ops.push(setGraphicsState(gsKey));
  }
  ops.push(setFillingRgbColor(r, g, b));
  ops.push(moveTo(round2(outline[0].x), round2(outline[0].y)));
  for (let k = 1; k < outline.length; k++) {
    ops.push(lineTo(round2(outline[k].x), round2(outline[k].y)));
  }
  ops.push(closePath(), fill());
  if (needsGs) ops.push(popGraphicsState());

  page.pushOperators(...ops);
}
/**
 * Resolve the page's stroke paths. The INK-NB-VEC contract uses `paths`
 * (variable width per point); the pre-INK-NB-VEC `polylines` shape
 * (constant width per polyline) is still accepted at runtime for untyped
 * legacy callers — each constant width is broadcast to every point.
 */
function getStrokePaths(
  overlay: HybridPdfStrokeOverlay | null | undefined
): ReadonlyArray<HybridPdfStrokePath> {
  if (!overlay) return [];
  if (overlay.paths) return overlay.paths;
  const legacy = (overlay as unknown as {
    polylines?: ReadonlyArray<{
      points?: ReadonlyArray<{ x: number; y: number }>;
      color?: string;
      width?: number;
      opacity?: number;
    }>;
  }).polylines;
  if (!legacy) return [];
  const converted: HybridPdfStrokePath[] = [];
  for (const line of legacy) {
    if (!line || !line.points || line.points.length === 0) continue;
    const width =
      typeof line.width === 'number' && line.width > 0 ? line.width : 1;
    converted.push({
      points: line.points.map((p) => ({ x: p.x, y: p.y, width })),
      color: typeof line.color === 'string' ? line.color : '#000000',
      opacity: typeof line.opacity === 'number' ? line.opacity : undefined,
    });
  }
  return converted;
}

/**
 * Assembles a Hybrid PDF. Pages with a `source` embed the original page
 * (vectors / selectable text preserved); pages without get a blank page of
 * the requested size. Ink is overlaid per page:
 *   - `overlayPng` (or `rasterFallback`) → the transparent ink-only PNG is
 *     embedded inside the ink OCG;
 *   - `strokeOverlay.paths` → filled variable-width vector outlines inside
 *     the same OCG (skipped when `rasterFallback` forces the raster path);
 *   - pages with no ink at all get 0 ink operators / 0 XObject images.
 * Pages are processed sequentially; `options.abortSignal` is checked
 * between pages and `options.onProgress(done, total)` fires after each.
 */
export async function exportHybridPdf(
  input: HybridPdfExportInput,
  options?: HybridPdfExportOptions
): Promise<HybridPdfExportResult> {
  if (!input || !Array.isArray(input.pages) || input.pages.length === 0) {
    throw new HybridPdfExportError('Hybrid PDF export requires at least one page');
  }
  // NOTE: `Array.isArray` narrows `input.pages` to `any[]` in the true branch,
  // which would poison every downstream access with `any`. Re-anchor the
  // declared type so the loop body stays fully typed.
  const pages: ReadonlyArray<HybridPdfPageInput> = input.pages;
  const total = pages.length;

  const outDoc = await PDFDocument.create();
  if (input.title) {
    outDoc.setTitle(input.title);
  }

  const inkOcgEnabled = options?.inkOcg !== false; // default true
  // Lazily created on the first inked page: ink-free exports stay clean.
  let inkOcgRef: PDFRef | null = null;
  const extGStateRefCache = new Map<string, PDFRef>();

  // Cache loaded source documents by bytes identity so repeated pages of the
  // same PDF are parsed once.
  const sourceDocCache = new Map<Uint8Array, PDFDocument | Promise<PDFDocument>>();
  const loadSourceDoc = (bytes: Uint8Array): Promise<PDFDocument> => {
    const cached = sourceDocCache.get(bytes);
    if (cached) {
      return cached instanceof Promise ? cached : Promise.resolve(cached);
    }
    const promise = PDFDocument.load(bytes.slice().buffer as ArrayBuffer, {
      throwOnInvalidObject: false,
      updateMetadata: false,
    });
    sourceDocCache.set(bytes, promise);
    return promise;
  };

  const fallbackPageIndices: number[] = [];

  for (let i = 0; i < total; i++) {
    // Cancellation check BETWEEN pages (sequential export).
    if (options?.abortSignal?.aborted) {
      throw new HybridPdfExportAbortError(i, total);
    }

    const pageInput = pages[i];
    const width =
      typeof pageInput.width === 'number' && pageInput.width > 0
        ? pageInput.width
        : DEFAULT_PDF_PAGE_WIDTH;
    const height =
      typeof pageInput.height === 'number' && pageInput.height > 0
        ? pageInput.height
        : DEFAULT_PDF_PAGE_HEIGHT;

    let page: PDFPage | null = null;

    // 1. Original PDF page copied verbatim (vectors / text / links intact).
    if (pageInput.source && pageInput.source.bytes?.byteLength > 0) {
      try {
        const srcDoc = await loadSourceDoc(pageInput.source.bytes);
        const pageCount = srcDoc.getPageCount();
        const idx = Math.max(
          0,
          Math.min(pageCount - 1, Math.floor(pageInput.source.pageIndex || 0))
        );
        const [copied] = await outDoc.copyPages(srcDoc, [idx]);
        if (copied) {
          outDoc.addPage(copied);
          page = outDoc.getPages()[outDoc.getPageCount() - 1];
        }
      } catch {
        page = null; // fall through to blank page
      }
    }

    // 2. Blank page fallback (no source, or embed failed).
    if (!page) {
      if (pageInput.source) fallbackPageIndices.push(i);
      page = outDoc.addPage([width, height]);
    }

    const pageSize = page.getSize();

    // 3. Ink: raster fallback + variable-width vector outlines, wrapped in
    //    the OCG so viewers can toggle the handwriting layer.
    const overlay = pageInput.strokeOverlay;
    const paths = getStrokePaths(overlay);
    const overlayPng =
      pageInput.overlayPng && pageInput.overlayPng.byteLength > 0
        ? pageInput.overlayPng
        : null;
    const rasterForced = pageInput.rasterFallback === true;
    const vectorPaths = rasterForced ? [] : paths;
    const hasInk = overlayPng != null || vectorPaths.length > 0;

    if (hasInk) {
      if (inkOcgEnabled && !inkOcgRef) {
        inkOcgRef = createInkOcgLayer(outDoc);
      }
      if (inkOcgRef) {
        // Open the ink marked-content sequence: /OC /InkOCG BDC … EMC.
        page.pushOperators(inkBdcOperator());
        attachInkProperties(page, inkOcgRef);
      }

      // 3a. Raster fallback: transparent ink-only PNG, full page.
      if (overlayPng) {
        try {
          const img = await outDoc.embedPng(
            overlayPng.slice().buffer as ArrayBuffer
          );
          page.drawImage(img, {
            x: 0,
            y: 0,
            width: pageSize.width,
            height: pageSize.height,
          });
        } catch {
          // Overlay embed failure is non-fatal: the base page still exports.
        }
      }

      // 3a-b. D4.4: Static media posters drawn in z-order (bounds + PNG).
      if (pageInput.mediaPosters && pageInput.mediaPosters.length > 0) {
        for (const poster of pageInput.mediaPosters) {
          try {
            const img = await outDoc.embedPng(
              poster.pngBytes.slice().buffer as ArrayBuffer
            );
            const op = poster.opacity ?? 1.0;
            if (op < 1.0) {
              page.pushOperators(pushGraphicsState());
            }
            page.drawImage(img, {
              x: poster.bounds.x,
              y: poster.bounds.y,
              width: poster.bounds.width,
              height: poster.bounds.height,
            });
            if (op < 1.0) {
              page.pushOperators(popGraphicsState());
            }
          } catch {
            // Poster embed failure is non-fatal.
          }
        }
      }

      // 3b. Variable-width vector outlines (filled path operators).
      if (vectorPaths.length > 0) {
        const overlayHeight =
          typeof overlay?.height === 'number' && overlay.height > 0
            ? overlay.height
            : pageSize.height;
        const gsKeyCache = new Map<string, PDFName>();
        for (const path of vectorPaths) {
          pushStrokePathOperators(
            page,
            outDoc,
            path,
            overlayHeight,
            extGStateRefCache,
            gsKeyCache
          );
        }
      }

      if (inkOcgRef) {
        page.pushOperators(endMarkedContent());
      }
    }

    options?.onProgress?.(i + 1, total);
  }

  // D4.4: Embed the lossless .noteink archive in /Names → /EmbeddedFiles.
  if (options?.noteinkBytes && options.noteinkBytes.byteLength > 0) {
    try {
      await outDoc.attach(
        options.noteinkBytes.slice().buffer as ArrayBuffer,
        'document.noteink',
        {
          mimeType: 'application/vnd.notjustnote.noteink+zip',
          description: 'Editable Not-Just-Note Ink archive',
        }
      );
    } catch {
      // Attachment failure is non-fatal: the PDF is still a valid export.
    }
  }

  const bytes = await outDoc.save();
  return {
    bytes: new Uint8Array(bytes),
    pageCount: outDoc.getPageCount(),
    fallbackPageIndices,
  };
}

// ---- Notebook-level convenience (wiring seam for the save/export path) ----

export interface NotebookHybridPdfDeps {
  /** Resolves ingested source bytes (Slice-2 provider; null when unknown). */
  sourceProvider?: PdfSourceProvider | null;
  /**
   * Captures the transparent ink raster of a notebook page as PNG bytes
   * (canvas capture lives in the UI/engine layer; null = no overlay).
   */
  capturePageInkRaster?: (
    pageIndex: number
  ) => Uint8Array | null | Promise<Uint8Array | null>;
  /** Computes variable-width vector stroke paths for a page (Invariant 2). */
  computePageStrokeOverlay?: (
    pageIndex: number
  ) => HybridPdfStrokeOverlay | null | Promise<HybridPdfStrokeOverlay | null>;
}

/**
 * Maps a notebook document (pages + PdfLinked layers) onto Hybrid PDF page
 * inputs. Pages whose bottom-most opaque PdfLinked layer references a known
 * source embed that original PDF page; everything else exports as a blank
 * page with the ink overlay. This is the single call site the
 * save/export path uses once Slice 1/2 are merged.
 */
export async function buildNotebookHybridPdfInput(
  notebook: NotebookDocumentMeta,
  layersByPage: ReadonlyArray<ReadonlyArray<LayerItem>>,
  deps: NotebookHybridPdfDeps = {}
): Promise<HybridPdfExportInput> {
  const pages: HybridPdfPageInput[] = [];
  // Audit #15: resolve each source PDF's bytes ONCE per sourceId. Without
  // this cache every page re-reads (and re-parses) the same multi-page PDF:
  // `getSourceBytes` allocates a fresh Uint8Array each call, so the
  // reference-keyed `sourceDocCache` in exportHybridPdf never hits.
  const sourceBytesCache = new Map<string, Promise<Uint8Array | null>>();
  const getSourceBytesCached = (sourceId: string): Promise<Uint8Array | null> => {
    let cached = sourceBytesCache.get(sourceId);
    if (!cached) {
      cached = deps.sourceProvider
        ? deps.sourceProvider.getSourceBytes(sourceId)
        : Promise.resolve(null);
      sourceBytesCache.set(sourceId, cached);
    }
    return cached;
  };

  for (let i = 0; i < notebook.pages.length; i++) {
    const pageMeta = notebook.pages[i];
    const width = pageMeta.dimensions?.width || DEFAULT_PDF_PAGE_WIDTH;
    const height = pageMeta.dimensions?.height || DEFAULT_PDF_PAGE_HEIGHT;

    // Bottom-most opaque full-page PdfLinked layer = the page background
    // (DESIGN.md §2.3). Layers arrive bottom-first in the engine's stack.
    let sourceRef: HybridPdfSourcePageRef | null = null;
    const pageLayers = layersByPage[i] ?? [];
    for (const layer of pageLayers) {
      const meta: PdfLinkedMeta | null = getPdfLinkedMeta(layer);
      if (!meta) continue;
      if (meta.renderBg !== 'opaque' || meta.cropRect != null) continue;
      const bytes = await getSourceBytesCached(meta.sourceId);
      if (bytes && bytes.byteLength > 0) {
        sourceRef = { bytes, pageIndex: meta.pageIndex };
        break;
      }
    }

    const overlayPng = deps.capturePageInkRaster
      ? await deps.capturePageInkRaster(i)
      : null;
    const strokeOverlay = deps.computePageStrokeOverlay
      ? await deps.computePageStrokeOverlay(i)
      : null;

    pages.push({
      width,
      height,
      source: sourceRef,
      overlayPng: overlayPng && overlayPng.byteLength > 0 ? overlayPng : null,
      strokeOverlay,
    });
  }

  return { title: notebook.name, pages };
}

/**
 * Exports a notebook document as a Hybrid PDF (convenience wrapper).
 * `options` forwards cancellation / progress / OCG control to
 * {@link exportHybridPdf}.
 */
export async function exportNotebookHybridPdf(
  notebook: NotebookDocumentMeta,
  layersByPage: ReadonlyArray<ReadonlyArray<LayerItem>>,
  deps: NotebookHybridPdfDeps = {},
  options?: HybridPdfExportOptions
): Promise<HybridPdfExportResult> {
  const input = await buildNotebookHybridPdfInput(notebook, layersByPage, deps);
  return exportHybridPdf(input, options);
}