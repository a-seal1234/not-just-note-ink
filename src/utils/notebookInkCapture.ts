/**
 * INK-NB-VEC — notebook ink capture for the Hybrid PDF export.
 *
 * Two seams consumed by `services/hybridPdfExport.ts` (locked contract):
 *
 *  - `computePageStrokeOverlay(pageIndex)` reads the page's PERSISTED vector
 *    strokes and maps them, canvas/document space → PDF page space (top-left
 *    origin, PDF points, CropBox + /Rotate aware) into a
 *    `HybridPdfStrokeOverlay`. RAW dense samples are passed through — the
 *    export service owns the smoothing/outline math (Invariant 2: the engine
 *    supplies already-computed samples; presentation math lives in the
 *    service). No client-side simplification or resampling happens here.
 *
 *  - `capturePageInkRaster(pageIndex)` produces transparent ink-only PNG
 *    bytes for pages that actually contain non-empty RASTER ink. Vector-only
 *    pages return `null` immediately with zero capture work (keeps
 *    vector-only notebooks at 0 embedded PNGs). The raster path is strictly
 *    sequential and holds NO cross-page pixel state: intermediate RGBA
 *    buffers are released (nulled) immediately after each page.
 *
 * Invariant 1 (lazy chunk): this module NEVER statically imports `pdf-lib` or
 * `services/hybridPdfExport`. The only pdf-lib touch is a dynamic
 * `await import('pdf-lib')` inside the source-page geometry probe; the
 * hybridPdfExport types below are `import type` (erased at compile time).
 *
 * Single-page Canvas mode (`doc.notebook == null`) never reaches this module —
 * the export wiring is notebook-scoped.
 */

import { unzipSync } from 'fflate';
import { computePdfPageFitBox } from '../services/pdf/pdfCoordinates';
import { tessellateBezierStroke } from './bezierEngine';
import { encodeRgbaToPng } from './webThumbnail';
import type { RgbaSnapshot } from './webThumbnail';
import type {
  HybridPdfStrokeOverlay,
  HybridPdfStrokePath,
  HybridPdfStrokePoint,
} from '../services/hybridPdfExport';
import type {
  BrushOverrides,
  CspTaperSettings,
  LayerItem,
  NotebookDocumentMeta,
  VectorKnot,
  VectorStroke,
} from '../types/editor';
import { evaluateStrokeWidths } from './vectorStrokeGeometry';

// ---------------------------------------------------------------------------
// Canvas/document space → PDF page space mapping
// ---------------------------------------------------------------------------

/**
 * Geometry of one notebook page for the ink→PDF mapping.
 *
 * `docWidth`/`docHeight` are the canvas (document) size in px. `pageWidthPt`/
 * `pageHeightPt` are the EMBEDDED source page's unrotated MediaBox size in
 * PDF points (null for a blank page with no embedded source). `rotation` is
 * the source page's `/Rotate` (0|90|180|270). `cropRect` is the app-level
 * crop in PDF points (top-left origin of the displayed page), or null.
 */
export interface NotebookPageGeometry {
  docWidth: number;
  docHeight: number;
  pageWidthPt: number | null;
  pageHeightPt: number | null;
  rotation: 0 | 90 | 180 | 270;
  cropRect: [number, number, number, number] | null;
}

/** Maps canvas px → PDF page space (top-left origin) + scales lengths. */
export interface CanvasToPdfMapping {
  /** Overlay width in PDF points (unrotated MediaBox width, or doc px). */
  overlayWidth: number;
  /** Overlay height in PDF points (unrotated MediaBox height, or doc px). */
  overlayHeight: number;
  /** Map one canvas point → PDF page space (top-left origin). */
  mapPoint(x: number, y: number): { x: number; y: number };
  /** Scale a length in canvas px → PDF points (uniform). */
  scaleLength(px: number): number;
}

/**
 * Build the canvas→PDF mapping for one page.
 *
 * Blank page (no embedded source): the exporter creates `addPage([docW,
 * docH])` (canvas px treated as points) → canvas space maps 1:1.
 *
 * Embedded source page: the exporter `copyPages` the ORIGINAL source page, so
 * pdf-lib operators draw in the UNROTATED MediaBox space (the viewer applies
 * `/Rotate` for display). We therefore:
 *   1. fit the (cropped) DISPLAYED page into the canvas — the established
 *      `computePdfPageFitBox` pattern (aspect preserved, centered);
 *   2. map canvas px → displayed-page points (top-left origin, crop-aware);
 *   3. inverse-rotate displayed → unrotated MediaBox space so the ink lands
 *      aligned with the page content after the viewer applies `/Rotate`.
 */
export function buildNotebookCanvasToPdfMapping(
  geometry: NotebookPageGeometry
): CanvasToPdfMapping {
  const docW = Math.max(1, geometry.docWidth);
  const docH = Math.max(1, geometry.docHeight);
  const { pageWidthPt, pageHeightPt, rotation } = geometry;

  // Blank page: 1:1 canvas→page mapping (px used as points).
  if (
    pageWidthPt == null ||
    pageHeightPt == null ||
    !Number.isFinite(pageWidthPt) ||
    !Number.isFinite(pageHeightPt) ||
    pageWidthPt <= 0 ||
    pageHeightPt <= 0
  ) {
    return {
      overlayWidth: docW,
      overlayHeight: docH,
      mapPoint: (x, y) => ({ x, y }),
      scaleLength: (px) => px,
    };
  }

  // Displayed (rotation-adjusted) page size — matches pdfIngest's
  // pageDimensions and what pdfium renders.
  const swapped = rotation === 90 || rotation === 270;
  const dispW = swapped ? pageHeightPt : pageWidthPt;
  const dispH = swapped ? pageWidthPt : pageHeightPt;

  // Fit the (cropped) displayed page into the canvas.
  const fit = computePdfPageFitBox(geometry.cropRect, dispW, dispH, docW, docH);
  const cropW = Math.max(1e-9, fit.crop[2]);
  const fitW = Math.max(1e-9, fit.width);
  const ptPerPx = cropW / fitW; // uniform (the fit preserves aspect)

  return {
    overlayWidth: pageWidthPt,
    overlayHeight: pageHeightPt,
    mapPoint(x, y) {
      // canvas px → displayed-page points (top-left origin), crop-aware.
      const dx = fit.crop[0] + (x - fit.left) * ptPerPx;
      const dy = fit.crop[1] + (y - fit.top) * ptPerPx;
      // displayed → UNROTATED MediaBox space (inverse /Rotate), top-left
      // origin. Derived from the corner mapping of each rotation:
      //   90  (CW):  ux = dy,            uy = dispW - dx
      //   180:       ux = dispW - dx,    uy = dispH - dy
      //   270 (CCW): ux = dispH - dy,    uy = dx
      switch (rotation) {
        case 90:
          return { x: dy, y: dispW - dx };
        case 180:
          return { x: dispW - dx, y: dispH - dy };
        case 270:
          return { x: dispH - dy, y: dx };
        default:
          return { x: dx, y: dy };
      }
    },
    scaleLength(px) {
      return px * ptPerPx;
    },
  };
}

// ---------------------------------------------------------------------------
// Vector strokes → overlay (locked contract shape)
// ---------------------------------------------------------------------------

/** One stroke plus the blend mode of its owning layer (highlighter signal). */
export interface StrokeOverlaySource {
  stroke: VectorStroke;
  layerBlendMode?: string | null;
}

/**
 * Convert persisted vector strokes into a `HybridPdfStrokeOverlay`.
 *
 * - RAW dense samples: every valid knot is mapped 1:1 (no smoothing, no
 *   simplification, no resampling) — the export service smooths. Bézier
 *   strokes (`curveType === 'bezier'`) are the exception: their exact cubic
 *   geometry is tessellated into dense samples (the on-screen renderer does
 *   the same via `tessellateBezierStroke`), with resolved widths baked in.
 * - Per-stroke affine `transform` (SVG [a,b,c,d,e,f]) is applied to knots
 *   and handles BEFORE mapping, so transformed strokes land where they
 *   appear on screen.
 * - Per-point width: prefer the knot's own `width` (pressure-modulated at
 *   capture); fall back to `baseWidth × pressure`. Scaled to PDF points.
 * - Highlighter representation: this codebase has no dedicated highlighter
 *   tool; the established signal is an owning layer whose `blendMode` is
 *   `'multiply'` → `blend: 'multiply'` (keeps underlying text crisp).
 * - Closed loops (`stroke.closed`) are flagged on the path so the exporter
 *   emits a capless closed ring instead of an open stroke with end caps.
 * - `fillColor` is forwarded for closed shapes; `color: 'none'` is
 *   preserved verbatim (the exporter skips the outline instead of
 *   defaulting to black).
 * - Skips deleted strokes, eraser strokes (they modify other strokes, they
 *   are not ink), empty-knot strokes, and zero-width strokes.
 */
export function convertVectorStrokesToOverlay(
  sources: ReadonlyArray<StrokeOverlaySource>,
  mapping: CanvasToPdfMapping
): HybridPdfStrokeOverlay | null {
  const paths: HybridPdfStrokePath[] = [];
  for (const { stroke, layerBlendMode } of sources) {
    if (!stroke || stroke.visible === false) continue;
    if (stroke.tool === 'eraser') continue;
    let knots = stroke.knots;
    if (!Array.isArray(knots) || knots.length === 0) continue;

    // Apply the stroke's commit-time affine transform (SVG [a,b,c,d,e,f]:
    // x' = a*x + c*y + e, y' = b*x + d*y + f) to knots and Bézier handles.
    const t = stroke.transform;
    if (Array.isArray(t) && t.length === 6 && !isIdentityTransform(t)) {
      const xf = (x: number, y: number): { x: number; y: number } => ({
        x: t[0] * x + t[2] * y + t[4],
        y: t[1] * x + t[3] * y + t[5],
      });
      knots = knots.map((k) => {
        const p = xf(k.x, k.y);
        const out: VectorKnot = { ...k, x: p.x, y: p.y };
        if (k.handleIn) {
          const h = xf(k.handleIn.x, k.handleIn.y);
          out.handleIn = { x: h.x, y: h.y };
        }
        if (k.handleOut) {
          const h = xf(k.handleOut.x, k.handleOut.y);
          out.handleOut = { x: h.x, y: h.y };
        }
        return out;
      });
    }

    // Resolve every knot's full width BEFORE tessellation so the derived-width
    // (bakedWidths === false) pressure/taper dynamics stay attached to the
    // centerline's original arc length, then tessellate the exact curve into
    // dense samples (interpolating those resolved widths).
    const widths = evaluateStrokeWidths({ ...stroke, knots });

    // True cubic Bézier paths: tessellate the exact curve into dense
    // samples (handles included) so the PDF geometry matches the screen.
    let tessellated = false;
    if (stroke.curveType === 'bezier' && knots.length >= 2) {
      const resolved = knots.map((k, i) => ({
        ...k,
        width: widths[i],
      }));
      knots = tessellateBezierStroke({ ...stroke, knots: resolved } as VectorStroke);
      tessellated = true;
    }

    const points: HybridPdfStrokePoint[] = [];
    let maxWidth = 0;
    for (let i = 0; i < knots.length; i++) {
      const knot = knots[i];
      if (!knot || !Number.isFinite(knot.x) || !Number.isFinite(knot.y)) continue;
      // Shared width formula (baked widths, or derived pressure × taper for
      // non-baked strokes) — the web bake (vectorLayerRenderer) uses the same
      // helper so screen and PDF resolve identical widths. Tessellated Bézier
      // knots already carry their interpolated resolved widths.
      const widthPx = tessellated ? (knot.width as number) : widths[i];
      const p = mapping.mapPoint(knot.x, knot.y);
      const widthPt = mapping.scaleLength(widthPx);
      if (widthPt > maxWidth) maxWidth = widthPt;
      points.push({ x: p.x, y: p.y, width: widthPt });
    }
    if (points.length === 0 || maxWidth <= 0) continue; // nothing visible

    const path: HybridPdfStrokePath = {
      points,
      color: typeof stroke.color === 'string' ? stroke.color : '#000000',
    };
    if (Number.isFinite(stroke.opacity)) {
      path.opacity = Math.max(0, Math.min(1, stroke.opacity));
    }
    if (layerBlendMode === 'multiply') {
      path.blend = 'multiply';
    }
    // Cap/join parity: stamped by the vector brush panel at commit time.
    // Only forwarded when explicitly set — unset strokes keep the historical
    // round-cap / sharp-offset rendering, so old exports stay byte-identical.
    if (stroke.capStyle) path.capStyle = stroke.capStyle;
    if (stroke.joinStyle) path.joinStyle = stroke.joinStyle;
    // Closed loops: the exporter renders a capless closed ring.
    if (stroke.closed === true && points.length >= 2) path.closed = true;
    // Interior fill for closed shapes (SVG import / pen loop parity).
    if (typeof stroke.fillColor === 'string' && stroke.fillColor !== 'none') {
      path.fillColor = stroke.fillColor;
    }
    paths.push(path);
  }
  if (paths.length === 0) return null;
  return { width: mapping.overlayWidth, height: mapping.overlayHeight, paths };
}

function isIdentityTransform(t: ReadonlyArray<number>): boolean {
  return t[0] === 1 && t[1] === 0 && t[2] === 0 && t[3] === 1 && t[4] === 0 && t[5] === 0;
}

// ---------------------------------------------------------------------------
// .ink manifest parsing (persisted vector strokes for non-active pages)
// ---------------------------------------------------------------------------

interface InkManifestLayer {
  id?: string;
  type?: string;
  visible?: boolean;
  blendMode?: string;
  parentId?: string | null;
  vectorStrokes?: unknown;
}

/**
 * Parse the `manifest.json` entry of `.ink` v2 ZIP bytes. Returns `[]` when
 * absent, malformed, or not a ZIP. The Rust serializer stores layers with
 * camelCase serde (`layer_type`→`type`, `blend_mode`→`blendMode`,
 * `vector_strokes`→`vectorStrokes`).
 */
function parseInkManifestLayers(inkBytes: Uint8Array): InkManifestLayer[] {
  try {
    if (!inkBytes || inkBytes.length < 4) return [];
    const entries = unzipSync(inkBytes, { filter: (f) => f.name === 'manifest.json' });
    const entry = entries['manifest.json'];
    if (!entry || entry.byteLength === 0) return [];
    const manifest = JSON.parse(new TextDecoder().decode(entry)) as { layers?: unknown };
    if (!Array.isArray(manifest.layers)) return [];
    return manifest.layers.filter(
      (l): l is InkManifestLayer => Boolean(l) && typeof l === 'object'
    );
  } catch {
    return [];
  }
}

function sanitizeManifestStrokes(raw: unknown): VectorStroke[] {
  // Bug #1 / hybrid model: the Rust-first v2 manifest carries `vectorStrokes`
  // as an OBJECT ({nextVecNum, strokes, order, history}); older v1 files use a
  // plain array. Accept both so inactive pages' vector strokes survive export.
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).strokes)) {
    list = (raw as { strokes: unknown[] }).strokes;
  } else {
    return [];
  }
  const out: VectorStroke[] = [];
  for (const item of list) {
    const stroke = sanitizeManifestStroke(item);
    if (stroke) out.push(stroke);
  }
  return out;
}

/**
 * Deep-clone and whitelist `brushOverrides` for the export manifest.
 * Phase B derived-width strokes carry their width dynamics here (taper +
 * pressure fields); legacy baked strokes keep only their scalar overrides.
 * Arrays (taper curve control points) are copied so the manifest never aliases
 * the live layer state.
 */
function cloneBrushOverrides(raw: BrushOverrides): BrushOverrides {
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const nums = [
    'hardness',
    'spacing',
    'taperStart',
    'taperEnd',
    'pressureMin',
    'pressureMax',
    'stabilization',
    'minSizeFactor',
    'pressureCurveGamma',
    'pressureInputMin',
    'pressureInputMax',
  ];
  for (const key of nums) {
    if (Number.isFinite(src[key])) out[key] = src[key];
  }
  if (typeof src.usePressure === 'boolean') out.usePressure = src.usePressure;
  if (typeof src.ignoreGlobalPressureCurve === 'boolean') {
    out.ignoreGlobalPressureCurve = src.ignoreGlobalPressureCurve;
  }
  if (Array.isArray(src.pressureCurve)) {
    const pts: [number, number][] = [];
    for (const p of src.pressureCurve as unknown[]) {
      if (
        Array.isArray(p) &&
        p.length >= 2 &&
        Number.isFinite(p[0]) &&
        Number.isFinite(p[1])
      ) {
        pts.push([p[0] as number, p[1] as number]);
      }
    }
    if (pts.length > 0) out.pressureCurve = pts;
  }
  if (src.taper && typeof src.taper === 'object') {
    out.taper = cloneTaperSettings(src.taper as Record<string, unknown>);
  }
  if (src.extra !== undefined) {
    out.extra = JSON.parse(JSON.stringify(src.extra));
  }
  return out as BrushOverrides;
}

/** Deep-clone a `CspTaperSettings` object (all numeric/boolean fields are scalars). */
function cloneTaperSettings(src: Record<string, unknown>): CspTaperSettings {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    const v = src[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    else if (typeof v === 'boolean') out[key] = v;
    else if (v === null) out[key] = null;
  }
  return out as unknown as CspTaperSettings;
}

export function sanitizeManifestStroke(raw: unknown): VectorStroke | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (!Array.isArray(s.knots)) return null;
  const knots: VectorKnot[] = [];
  for (const k of s.knots) {
    if (!k || typeof k !== 'object') continue;
    const kk = k as Record<string, unknown>;
    if (!Number.isFinite(kk.x) || !Number.isFinite(kk.y)) continue;
    const knot: VectorKnot = {
      x: kk.x as number,
      y: kk.y as number,
      pressure: Number.isFinite(kk.pressure) ? (kk.pressure as number) : 1,
      width: Number.isFinite(kk.width) ? (kk.width as number) : 0,
      timestamp: Number.isFinite(kk.timestamp) ? (kk.timestamp as number) : 0,
    };
    // Preserve Bézier handles so tessellated export geometry matches the
    // persisted curve (audit #15: handleIn/handleOut/handleType were stripped).
    const hi = kk.handleIn;
    if (hi && typeof hi === 'object' && Number.isFinite((hi as Record<string, unknown>).x) && Number.isFinite((hi as Record<string, unknown>).y)) {
      knot.handleIn = { x: (hi as Record<string, unknown>).x as number, y: (hi as Record<string, unknown>).y as number };
    }
    const ho = kk.handleOut;
    if (ho && typeof ho === 'object' && Number.isFinite((ho as Record<string, unknown>).x) && Number.isFinite((ho as Record<string, unknown>).y)) {
      knot.handleOut = { x: (ho as Record<string, unknown>).x as number, y: (ho as Record<string, unknown>).y as number };
    }
    const ht = kk.handleType;
    if (ht === 'corner' || ht === 'smooth' || ht === 'symmetric') {
      knot.handleType = ht;
    }
    if (Number.isFinite(kk.velocity)) knot.velocity = kk.velocity as number;
    knots.push(knot);
  }
  if (knots.length === 0) return null;
  const toolRaw = typeof s.tool === 'string' ? s.tool : '';
  const tool: VectorStroke['tool'] =
    toolRaw === 'brush' || toolRaw === 'pencil' || toolRaw === 'eraser' || toolRaw === 'pen'
      ? toolRaw
      : 'pen';
  return {
    vecNum: Number.isFinite(s.vecNum) ? (s.vecNum as number) : 0,
    layerId: typeof s.layerId === 'string' ? s.layerId : '',
    visible: s.visible !== false,
    locked: s.locked === true,
    tool,
    curveType:
      s.curveType === 'bezier' || s.curveType === 'catmull-rom' ? s.curveType : 'catmull-rom',
    closed: s.closed === true,
    fillColor: typeof s.fillColor === 'string' ? s.fillColor : undefined,
    knots,
    color: typeof s.color === 'string' ? s.color : '#000000',
    baseWidth: Number.isFinite(s.baseWidth) ? (s.baseWidth as number) : 0,
    opacity: Number.isFinite(s.opacity) ? (s.opacity as number) : 1,
    capStyle:
      s.capStyle === 'round' || s.capStyle === 'butt' || s.capStyle === 'square'
        ? s.capStyle
        : 'round',
    joinStyle: s.joinStyle === 'round' || s.joinStyle === 'miter' ? s.joinStyle : 'round',
    ...(typeof s.miterLimit === 'number' && Number.isFinite(s.miterLimit)
      ? { miterLimit: s.miterLimit }
      : {}),
    ...(typeof s.parentId === 'string' ? { parentId: s.parentId } : {}),
    ...(typeof s.name === 'string' ? { name: s.name } : {}),
    ...(typeof s.brushId === 'string' ? { brushId: s.brushId } : {}),
    ...(typeof s.brushHash === 'string' && s.brushHash.length > 0
      ? { brushHash: s.brushHash }
      : {}),
    ...(typeof s.assetHash === 'string' && s.assetHash.length > 0
      ? { assetHash: s.assetHash }
      : {}),
    ...(typeof s.activeMaskHash === 'string' && s.activeMaskHash.length > 0
      ? { activeMaskHash: s.activeMaskHash }
      : {}),
    ...(s.bakedWidths === false ? { bakedWidths: false } : { bakedWidths: true }),
    ...(s.brushOverrides && typeof s.brushOverrides === 'object'
      ? { brushOverrides: cloneBrushOverrides(s.brushOverrides as BrushOverrides) }
      : {}),
    ...(typeof s.seed === 'number' && Number.isFinite(s.seed) ? { seed: s.seed } : {}),
    ...(typeof s.drawZoom === 'number' && Number.isFinite(s.drawZoom)
      ? { drawZoom: s.drawZoom }
      : {}),
    transform:
      Array.isArray(s.transform) && s.transform.length === 6
        ? (s.transform as VectorStroke['transform'])
        : [1, 0, 0, 1, 0, 0],
    bounds:
      s.bounds && typeof s.bounds === 'object'
        ? (s.bounds as VectorStroke['bounds'])
        : { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    rev: Number.isFinite(s.rev) ? (s.rev as number) : 0,
  };
}

// ---------------------------------------------------------------------------
// Raster-ink presence check (vector-only pages skip capture entirely)
// ---------------------------------------------------------------------------

interface LayerPresenceMeta {
  id?: string;
  type?: string;
  visible?: boolean;
  parentId?: string | null;
}

/**
 * True when the page contains at least one effectively-visible raster-ink
 * layer (visible itself AND every ancestor folder visible). Vector-only pages
 * return false so `capturePageInkRaster` can bail out with zero capture work
 * (keeps vector-only notebooks at 0 embedded PNGs).
 *
 * The locked Background PAPER layer (id `layer-bg` / `layer-bg-*` — the same
 * convention as Rust `is_background_layer_id`) is never raster INK: it is the
 * page's paper backdrop, present on every page. Counting it would warn "raster
 * ink skipped" on every vector-only notebook.
 */
export function pageHasRasterInk(layers: ReadonlyArray<LayerPresenceMeta>): boolean {
  const byId = new Map<string, LayerPresenceMeta>();
  for (const l of layers) {
    if (typeof l.id === 'string') byId.set(l.id, l);
  }
  const isBackgroundPaper = (layer: LayerPresenceMeta): boolean => {
    const id = layer.id;
    return typeof id === 'string' && (id === 'layer-bg' || id.startsWith('layer-bg-'));
  };
  const effectivelyVisible = (layer: LayerPresenceMeta): boolean => {
    let cur: LayerPresenceMeta | undefined = layer;
    let depth = 0;
    while (cur && depth <= 32) {
      if (cur.visible === false) return false;
      const parentId = cur.parentId;
      if (typeof parentId !== 'string' || !parentId) return true; // reached root
      cur = byId.get(parentId);
      depth++;
    }
    return true; // depth guard tripped — treat as visible (safe direction)
  };
  return layers.some(
    (l) => l.type === 'raster' && !isBackgroundPaper(l) && effectivelyVisible(l)
  );
}

// ---------------------------------------------------------------------------
// Raster-capture backend seam + web limitations
// ---------------------------------------------------------------------------

/**
 * Seam for a raster-ink capture backend. Returns a transparent RGBA snapshot
 * of the page's ink (whole page), or null. The default web build ships NO
 * backend (see WEB_CAPTURE_LIMITATIONS) → graceful degradation.
 */
export interface NotebookInkRasterBackend {
  capturePageInkRgba(pageIndex: number): Promise<RgbaSnapshot | null> | RgbaSnapshot | null;
}

export interface RasterCaptureLimitation {
  pageIndex: number;
  reason: string;
}

/**
 * Honest record of why per-page raster capture is limited on web today. These
 * are surfaced (not fabricated) so the export result path can warn the user.
 */
export const WEB_CAPTURE_LIMITATIONS: ReadonlyArray<string> = [
  'native_engine_export_image / native_engine_read_layer_rgba are stubs in the web (ink-wasm) build.',
  'The web engine renders only the ACTIVE page; non-active pages have no readback path (no TS decoder for .ink sparse tiles).',
  '.ink preview.png is flattened with a white background and capped at 512px — not a transparent ink-only overlay.',
  'Display-canvas readback captures the viewport (camera view), not the whole page.',
];

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface NotebookInkCaptureDeps {
  docId: string;
  notebook: NotebookDocumentMeta;
  /** Live layer state for the ACTIVE page (the engine holds one page at a time). */
  getActiveLayers: () => ReadonlyArray<LayerItem>;
  /** Per-page layer sets (buildNotebookExportLayersByPage output), bottom-first. */
  layersByPage: ReadonlyArray<ReadonlyArray<LayerItem>>;
  /** Seam: source PDF bytes by sourceId (default: none → blank-page geometry). */
  readSourceBytes?: (sourceId: string) => Promise<Uint8Array | null>;
  /** Seam: a page's persisted .ink snapshot by pageId. */
  readPageInk?: (docId: string, pageId: string) => Promise<Uint8Array | null>;
  /** Seam: raster-capture backend (default: none — see WEB_CAPTURE_LIMITATIONS). */
  captureRasterBackend?: NotebookInkRasterBackend | null;
}

export interface NotebookInkCapture {
  computePageStrokeOverlay: (pageIndex: number) => Promise<HybridPdfStrokeOverlay | null>;
  capturePageInkRaster: (pageIndex: number) => Promise<Uint8Array | null>;
  getCaptureLimitations: () => ReadonlyArray<RasterCaptureLimitation>;
  /** Test seam: transient in-flight raster captures (must be 0 between pages). */
  __inFlightCaptures: () => number;
}

interface EmbedSourceRef {
  sourceId: string;
  pageIndex: number;
  cropRect: [number, number, number, number] | null;
}

interface SourcePageGeometry {
  widthPt: number;
  heightPt: number;
  rotation: 0 | 90 | 180 | 270;
}

/**
 * Create the capture/overlay seam for one notebook export. The factory is
 * scoped to a single export: its caches hold only small geometry numbers
 * (never pixel data) and are dropped when the factory is garbage-collected.
 */
export function createNotebookInkCapture(deps: NotebookInkCaptureDeps): NotebookInkCapture {
  const {
    docId,
    notebook,
    getActiveLayers,
    layersByPage,
    readSourceBytes,
    readPageInk,
    captureRasterBackend = null,
  } = deps;

  const limitations: RasterCaptureLimitation[] = [];
  let inFlightCaptures = 0;

  // Geometry caches — numbers only, no pixel data, no retained PDFDocument.
  // Keyed by sourceId; the parsed document is loaded once per source and
  // dropped after its per-page geometry is extracted.
  const sourceGeomCache = new Map<string, Promise<SourcePageGeometry[] | null>>();

  const activePageIndex = () =>
    Number.isFinite(notebook.activePageIndex) ? notebook.activePageIndex : 0;

  /** Mirror buildNotebookHybridPdfInput's background-embed rule (bottom-first). */
  function findEmbedSourceMeta(pageIndex: number): EmbedSourceRef | null {
    const pageLayers = layersByPage[pageIndex] ?? [];
    for (const layer of pageLayers) {
      if (layer.type !== 'pdf-linked' || !layer.pdfLinked) continue;
      const meta = layer.pdfLinked;
      if (meta.renderBg !== 'opaque' || meta.cropRect != null) continue;
      return { sourceId: meta.sourceId, pageIndex: meta.pageIndex, cropRect: meta.cropRect ?? null };
    }
    return null;
  }

  /** Load a source PDF once and extract every page's unrotated MediaBox + /Rotate. */
  function loadSourcePageGeometry(sourceId: string): Promise<SourcePageGeometry[] | null> {
    let cached = sourceGeomCache.get(sourceId);
    if (!cached) {
      cached = (async (): Promise<SourcePageGeometry[] | null> => {
        if (!readSourceBytes) return null;
        let bytes: Uint8Array | null;
        try {
          bytes = await readSourceBytes(sourceId);
        } catch {
          return null;
        }
        if (!bytes || bytes.byteLength === 0) return null;
        try {
          // Invariant 1: pdf-lib stays a lazy chunk — dynamic import only.
          const { PDFDocument } = await import('pdf-lib');
          const doc = await PDFDocument.load(bytes.slice().buffer as ArrayBuffer, {
            throwOnInvalidObject: false,
            updateMetadata: false,
          });
          const geom: SourcePageGeometry[] = [];
          for (const page of doc.getPages()) {
            const size = page.getSize();
            const rawRotation = ((page.getRotation().angle % 360) + 360) % 360;
            const rotation = (
              rawRotation === 90 || rawRotation === 180 || rawRotation === 270 ? rawRotation : 0
            ) as 0 | 90 | 180 | 270;
            geom.push({
              widthPt: Number.isFinite(size.width) && size.width > 0 ? size.width : 0,
              heightPt: Number.isFinite(size.height) && size.height > 0 ? size.height : 0,
              rotation,
            });
          }
          return geom;
        } catch {
          return null;
        }
      })();
      sourceGeomCache.set(sourceId, cached);
    }
    return cached;
  }

  async function resolveGeometry(pageIndex: number): Promise<NotebookPageGeometry | null> {
    const meta = notebook.pages[pageIndex] ?? null;
    if (!meta) return null;
    const dims = meta.dimensions;
    const docWidth = dims && Number.isFinite(dims.width) ? dims.width : 0;
    const docHeight = dims && Number.isFinite(dims.height) ? dims.height : 0;

    const embed = findEmbedSourceMeta(pageIndex);
    if (embed && embed.sourceId) {
      const geomList = await loadSourcePageGeometry(embed.sourceId);
      const probed =
        geomList && embed.pageIndex >= 0 && embed.pageIndex < geomList.length
          ? geomList[embed.pageIndex]
          : null;
      if (probed && probed.widthPt > 0 && probed.heightPt > 0) {
        return {
          docWidth,
          docHeight,
          pageWidthPt: probed.widthPt,
          pageHeightPt: probed.heightPt,
          rotation: probed.rotation,
          cropRect: embed.cropRect,
        };
      }
      // Source unresolvable/unparseable → the exporter falls back to a blank
      // page at canvas dimensions → 1:1 mapping.
    }
    return { docWidth, docHeight, pageWidthPt: null, pageHeightPt: null, rotation: 0, cropRect: null };
  }

  /** Collect stroke sources for a page (live layers for the active page, else .ink manifest). */
  async function collectPageStrokeSources(pageIndex: number): Promise<StrokeOverlaySource[]> {
    if (pageIndex === activePageIndex()) {
      const out: StrokeOverlaySource[] = [];
      for (const layer of getActiveLayers()) {
        if (!layer || layer.visible === false) continue;
        const strokes = layer.vectorStrokes;
        if (!Array.isArray(strokes) || strokes.length === 0) continue;
        for (const stroke of strokes) {
          if (stroke) out.push({ stroke, layerBlendMode: layer.blendMode });
        }
      }
      return out;
    }
    const meta = notebook.pages[pageIndex] ?? null;
    if (!meta?.id || !readPageInk) return [];
    let inkBytes: Uint8Array | null;
    try {
      inkBytes = await readPageInk(docId, meta.id);
    } catch {
      return [];
    }
    if (!inkBytes || inkBytes.byteLength === 0) return [];
    const manifestLayers = parseInkManifestLayers(inkBytes);
    // Ancestor folder visibility (audit #15: parentId was ignored — strokes
    // inside a hidden folder leaked into the export).
    const byId = new Map<string, InkManifestLayer>();
    for (const l of manifestLayers) {
      if (typeof l.id === 'string') byId.set(l.id, l);
    }
    const effectivelyVisible = (layer: InkManifestLayer): boolean => {
      let cur: InkManifestLayer | undefined = layer;
      let depth = 0;
      while (cur && depth <= 32) {
        if (cur.visible === false) return false;
        const parentId = cur.parentId;
        if (typeof parentId !== 'string' || !parentId) return true;
        cur = byId.get(parentId);
        depth++;
      }
      return true; // depth guard tripped — treat as visible (safe direction)
    };
    const out: StrokeOverlaySource[] = [];
    for (const mLayer of manifestLayers) {
      if (!effectivelyVisible(mLayer)) continue;
      for (const stroke of sanitizeManifestStrokes(mLayer.vectorStrokes)) {
        out.push({ stroke, layerBlendMode: mLayer.blendMode });
      }
    }
    return out;
  }

  /** Collect layer-presence metas for a page (for the raster presence check). */
  async function collectPageLayerMetas(pageIndex: number): Promise<LayerPresenceMeta[]> {
    if (pageIndex === activePageIndex()) {
      return getActiveLayers()
        .filter(Boolean)
        .map((l) => ({ id: l.id, type: l.type, visible: l.visible, parentId: l.parentId }));
    }
    const meta = notebook.pages[pageIndex] ?? null;
    if (!meta?.id || !readPageInk) return [];
    let inkBytes: Uint8Array | null;
    try {
      inkBytes = await readPageInk(docId, meta.id);
    } catch {
      return [];
    }
    if (!inkBytes || inkBytes.byteLength === 0) return [];
    return parseInkManifestLayers(inkBytes);
  }

  const computePageStrokeOverlay = async (
    pageIndex: number
  ): Promise<HybridPdfStrokeOverlay | null> => {
    const geometry = await resolveGeometry(pageIndex);
    if (!geometry || geometry.docWidth <= 0 || geometry.docHeight <= 0) return null;
    const sources = await collectPageStrokeSources(pageIndex);
    if (sources.length === 0) return null;
    const mapping = buildNotebookCanvasToPdfMapping(geometry);
    return convertVectorStrokesToOverlay(sources, mapping);
  };

  const doCapturePageInkRaster = async (pageIndex: number): Promise<Uint8Array | null> => {
    // Presence check FIRST: vector-only pages do zero capture work (keeps
    // vector-only notebooks at 0 embedded PNGs).
    const layers = await collectPageLayerMetas(pageIndex);
    if (!pageHasRasterInk(layers)) return null;
    if (!captureRasterBackend) {
      limitations.push({
        pageIndex,
        reason: 'raster ink present but no web raster-capture backend (see WEB_CAPTURE_LIMITATIONS)',
      });
      return null;
    }
    inFlightCaptures += 1;
    let rgba: RgbaSnapshot | null = null;
    try {
      rgba = (await captureRasterBackend.capturePageInkRgba(pageIndex)) ?? null;
      if (!rgba || rgba.width <= 0 || rgba.height <= 0 || !rgba.rgba || rgba.rgba.byteLength === 0) {
        limitations.push({ pageIndex, reason: 'raster backend returned no pixels' });
        return null;
      }
      // Encode, then release the intermediate pixel buffer immediately
      // (sequential; no cross-page retention, no caching of pixel data).
      return encodeRgbaToPng(rgba.rgba, rgba.width, rgba.height);
    } catch {
      limitations.push({ pageIndex, reason: 'raster backend capture failed' });
      return null;
    } finally {
      rgba = null; // release intermediate buffer reference
      inFlightCaptures -= 1;
    }
  };

  // Hard constraint: raster capture runs ONE page at a time. Serialize even
  // overlapping requests so intermediate pixel buffers never coexist across
  // pages (B also awaits each dep sequentially; this makes it intrinsic).
  let captureChain: Promise<unknown> = Promise.resolve();
  const capturePageInkRaster = (pageIndex: number): Promise<Uint8Array | null> => {
    const run = captureChain.then(() => doCapturePageInkRaster(pageIndex));
    captureChain = run.catch(() => null);
    return run;
  };

  return {
    computePageStrokeOverlay,
    capturePageInkRaster,
    getCaptureLimitations: () => limitations.slice(),
    __inFlightCaptures: () => inFlightCaptures,
  };
}
