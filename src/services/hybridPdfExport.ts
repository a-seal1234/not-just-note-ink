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
} from '../types/editor';
import { getPdfLinkedMeta } from '../types/editor';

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
  /** '#rrggbb' */
  color: string;
  /** 0..1 (default 1). */
  opacity?: number;
  /** highlighter strokes use 'multiply' so the underlying text stays crisp. */
  blend?: 'normal' | 'multiply';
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
// Variable-width vector outline geometry (top-left input space → PDF space).
// ---------------------------------------------------------------------------

/** A point on the smoothed centerline in PDF space (Y already flipped). */
interface InkCenterPoint {
  x: number;
  y: number;
  /** Full stroke width at this point, in PDF points. */
  w: number;
}

/** A point on the closed filled outline polygon (PDF space). */
interface InkOutlinePoint {
  x: number;
  y: number;
}

/** Sanity cap for garbage widths (points, not inches). */
const MAX_INK_WIDTH = 1000;

/** Round to 2 decimals; keeps content streams compact and avoids "-0". */
function round2(v: number): number {
  const r = Math.round(v * 100) / 100;
  return r === 0 ? 0 : r;
}

/**
 * Sanitize raw dense samples: drop non-finite points, clamp widths,
 * collapse consecutive duplicates, and flip Y (canvas top-left origin →
 * PDF bottom-left origin).
 */
function sanitizeStrokePoints(
  points: ReadonlyArray<HybridPdfStrokePoint>,
  overlayHeight: number
): InkCenterPoint[] {
  const out: InkCenterPoint[] = [];
  for (const p of points) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const w = Number.isFinite(p.width)
      ? Math.min(Math.max(p.width, 0), MAX_INK_WIDTH)
      : 1;
    const y = overlayHeight - p.y;
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-9 && Math.abs(last.y - y) < 1e-9) {
      continue;
    }
    out.push({ x: p.x, y, w });
  }
  return out;
}

/**
 * Evaluate a centripetal Catmull-Rom spline segment (p1 → p2) at t ∈ [0,1].
 * The centripetal parameterization (alpha = 0.5) avoids cusps and
 * self-intersections at sharp direction changes — important because the
 * centerline is offset into an outline. Widths interpolate linearly (no
 * overshoot).
 */
function catmullRomEval(
  p0: InkCenterPoint,
  p1: InkCenterPoint,
  p2: InkCenterPoint,
  p3: InkCenterPoint,
  t: number
): InkCenterPoint {
  const alpha = 0.5;
  const d01 = Math.pow(Math.hypot(p1.x - p0.x, p1.y - p0.y), alpha) || 1e-6;
  const d12 = Math.pow(Math.hypot(p2.x - p1.x, p2.y - p1.y), alpha) || 1e-6;
  const d23 = Math.pow(Math.hypot(p3.x - p2.x, p3.y - p2.y), alpha) || 1e-6;
  const t0 = 0;
  const t1 = t0 + d01;
  const t2 = t1 + d12;
  const t3 = t2 + d23;
  const u = t1 + t * (t2 - t1);
  const mix = (a: number, b: number, f: number) => a + (b - a) * f;
  const ax = mix(p0.x, p1.x, (u - t0) / (t1 - t0));
  const ay = mix(p0.y, p1.y, (u - t0) / (t1 - t0));
  const bx = mix(p1.x, p2.x, (u - t1) / (t2 - t1));
  const by = mix(p1.y, p2.y, (u - t1) / (t2 - t1));
  const cx = mix(p2.x, p3.x, (u - t2) / (t3 - t2));
  const cy = mix(p2.y, p3.y, (u - t2) / (t3 - t2));
  const dx = mix(ax, bx, (u - t0) / (t2 - t0));
  const dy = mix(ay, by, (u - t0) / (t2 - t0));
  const ex = mix(bx, cx, (u - t1) / (t3 - t1));
  const ey = mix(by, cy, (u - t1) / (t3 - t1));
  return {
    x: mix(dx, ex, (u - t1) / (t2 - t1)),
    y: mix(dy, ey, (u - t1) / (t2 - t1)),
    w: mix(p1.w, p2.w, t),
  };
}

/**
 * Resample the raw dense samples along a centripetal Catmull-Rom spline.
 * Segments are adaptively subdivided (long/sparse segments get more
 * samples; already-dense segments pass through essentially unchanged), so
 * smoothing cost stays proportional to the ink's complexity.
 */
function catmullRomResample(pts: InkCenterPoint[]): InkCenterPoint[] {
  const n = pts.length;
  if (n < 3) return pts; // straight segments need no smoothing
  const out: InkCenterPoint[] = [];
  const at = (i: number): InkCenterPoint =>
    pts[i < 0 ? 0 : i > n - 1 ? n - 1 : i];
  for (let i = 0; i < n - 1; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    const segLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const subdiv =
      segLen <= 2 ? 1 : segLen <= 6 ? 2 : Math.min(8, Math.ceil(segLen / 3));
    for (let s = 0; s < subdiv; s++) {
      out.push(catmullRomEval(p0, p1, p2, p3, s / subdiv));
    }
  }
  out.push(pts[n - 1]);
  return out;
}

/**
 * Append a round cap to the outline: a semicircle of radius w/2 around the
 * end (dir = +1, bulging along the tangent) or the start (dir = -1,
 * bulging against it). The two endpoint angles are omitted — the caller's
 * side points (and closePath for the start) already provide them.
 */
function pushRoundCap(
  outline: InkOutlinePoint[],
  c: InkCenterPoint,
  t: { x: number; y: number },
  dir: 1 | -1
): void {
  const h = c.w / 2;
  if (h <= 0) return; // zero width: degenerate pinch, no cap geometry
  const nx = -t.y;
  const ny = t.x;
  const segs = Math.min(16, Math.max(4, Math.round(h)));
  for (let k = 1; k < segs; k++) {
    const theta = (Math.PI * k) / segs;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    outline.push({
      x: c.x + h * (cos * nx + dir * sin * t.x),
      y: c.y + h * (cos * ny + dir * sin * t.y),
    });
  }
}

/**
 * Build the closed filled outline polygon for a variable-width stroke:
 * offset the smoothed centerline by ±w/2 along its normal and close it
 * with round caps at both ends. The result is emitted as ONE filled path
 * (`m … l … h f`) — never as constant-width stroke lines.
 */
function buildStrokeOutline(
  center: InkCenterPoint[]
): InkOutlinePoint[] | null {
  const n = center.length;
  if (n === 0) return null;
  if (n === 1) {
    // A single tap: a filled dot (round cap of zero length).
    const r = center[0].w / 2;
    if (r <= 0) return null;
    const segs = 12;
    const dot: InkOutlinePoint[] = [];
    for (let k = 0; k < segs; k++) {
      const a = (2 * Math.PI * k) / segs;
      dot.push({
        x: center[0].x + r * Math.cos(a),
        y: center[0].y + r * Math.sin(a),
      });
    }
    return dot;
  }

  // Unit tangents: central differences, one-sided at the ends.
  const tangents: Array<{ x: number; y: number }> = new Array(n);
  for (let i = 0; i < n; i++) {
    let tx: number;
    let ty: number;
    if (i === 0) {
      tx = center[1].x - center[0].x;
      ty = center[1].y - center[0].y;
    } else if (i === n - 1) {
      tx = center[n - 1].x - center[n - 2].x;
      ty = center[n - 1].y - center[n - 2].y;
    } else {
      tx = center[i + 1].x - center[i - 1].x;
      ty = center[i + 1].y - center[i - 1].y;
    }
    let len = Math.hypot(tx, ty);
    if (len < 1e-9) {
      // Degenerate tangent: search outward for a usable direction.
      tx = 0;
      ty = 0;
      len = 0;
      for (let k = i + 1; k < n && !len; k++) {
        const ddx = center[k].x - center[i].x;
        const ddy = center[k].y - center[i].y;
        const dl = Math.hypot(ddx, ddy);
        if (dl > 1e-9) {
          tx = ddx;
          ty = ddy;
          len = dl;
        }
      }
      for (let k = i - 1; k >= 0 && !len; k--) {
        const ddx = center[i].x - center[k].x;
        const ddy = center[i].y - center[k].y;
        const dl = Math.hypot(ddx, ddy);
        if (dl > 1e-9) {
          tx = ddx;
          ty = ddy;
          len = dl;
        }
      }
    }
    if (len < 1e-9) {
      tx = 1;
      ty = 0;
      len = 1;
    }
    tangents[i] = { x: tx / len, y: ty / len };
  }

  const left: InkOutlinePoint[] = new Array(n);
  const right: InkOutlinePoint[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const { x, y, w } = center[i];
    const t = tangents[i];
    const nx = -t.y;
    const ny = t.x;
    const h = w / 2;
    left[i] = { x: x + nx * h, y: y + ny * h };
    right[i] = { x: x - nx * h, y: y - ny * h };
  }

  const outline: InkOutlinePoint[] = [];
  // Left side, start → end.
  for (let i = 0; i < n; i++) outline.push(left[i]);
  // End cap: round, from left[n-1] around the tip toward right[n-1].
  pushRoundCap(outline, center[n - 1], tangents[n - 1], 1);
  // Right side, end → start.
  for (let i = n - 1; i >= 0; i--) outline.push(right[i]);
  // Start cap: round, from right[0] around the tail back toward left[0]
  // (closePath() closes the final gap).
  pushRoundCap(outline, center[0], tangents[0], -1);
  return outline;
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
  const smoothed = center.length >= 3 ? catmullRomResample(center) : center;
  const outline = buildStrokeOutline(smoothed);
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
      const bytes = deps.sourceProvider
        ? await deps.sourceProvider.getSourceBytes(meta.sourceId)
        : null;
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