import {
  CanvasDimensions,
  LayerItem,
  TextLayerData,
  VectorStroke,
} from '../types/editor';
import { computeMangaTextLayout, renderMangaTextToCanvas } from './mangaTextEngine';
import { cleanTextTransform, invertTextMatrix, textMatrix, transformedBox } from './textTransform';
import { releaseTemporaryCanvas } from './tauriEnv';
import {
  clearNativeLayer,
  commitNativeTextLayer,
  ingestNativeDirtyRect,
  requestNativeThumbnails,
} from './nativeEngineBridge';
import {
  buildStrokeOutline,
  catmullRomResample,
  evaluateStrokeWidths,
  resolveStrokeCapStyle,
  resolveStrokeJoinStyle,
  sanitizeStrokePoints,
} from './vectorStrokeGeometry';
import { useDocumentStore } from '../stores';

/**
 * Renders non-destructive TextLayerData onto a 2D canvas context.
 */
export function renderTextLayerData(
  ctx: CanvasRenderingContext2D,
  textData: TextLayerData
): void {
  if (!textData.text || !textData.text.trim()) return;
  // A turned or stretched text is drawn through its matrix, a plain one straight at its place
  const isShaped = Object.keys(cleanTextTransform(textData)).length > 0;
  if (isShaped) {
    const { a, b, c, d } = textMatrix(textData);
    ctx.save();
    ctx.translate(textData.x, textData.y);
    ctx.transform(a, b, c, d, 0, 0);
  }
  renderMangaTextToCanvas(ctx, textData.text, isShaped ? 0 : textData.x, isShaped ? 0 : textData.y, {
    fontSize: textData.fontSize,
    fontFamily: textData.fontFamily,
    writingMode: textData.writingMode || 'horizontal-tb',
    bold: textData.bold,
    italic: textData.italic,
    underline: textData.underline,
    align: textData.align,
    color: textData.color,
    outline: textData.outline,
    outlineColor: textData.outlineColor,
    outlineWidth: textData.outlineWidth,
    lineHeightRatio: textData.lineSpacing,
    letterSpacing: textData.letterSpacing,
    tateChuYoko: textData.tateChuYoko,
    opacity: textData.opacity,
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
  if (isShaped) ctx.restore();
}

/** Size of the text before it is stretched, slanted or turned. */
function getTextBoxSize(textData: TextLayerData): { width: number; height: number } {
  const layout = computeMangaTextLayout(textData.text || ' ', {
    fontSize: textData.fontSize,
    fontFamily: textData.fontFamily,
    writingMode: textData.writingMode || 'horizontal-tb',
    bold: textData.bold,
    italic: textData.italic,
    underline: textData.underline,
    align: textData.align,
    lineHeightRatio: textData.lineSpacing,
    letterSpacing: textData.letterSpacing,
    tateChuYoko: textData.tateChuYoko,
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
  return {
    width: Math.max(24, Math.ceil(layout.width)),
    height: Math.max(24, Math.ceil(layout.height)),
  };
}

/** The upright box around the text as it lies on the canvas. */
export function getTextLayerBounds(textData: TextLayerData): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const { width, height } = getTextBoxSize(textData);
  const box = transformedBox(textData, 0, 0, width, height);
  return { x: textData.x + box.x, y: textData.y + box.y, width: box.width, height: box.height };
}

/**
 * Tests whether a canvas point hits a non-destructive text layer.
 */
export function hitTestTextLayer(
  textData: TextLayerData,
  pt: { x: number; y: number },
  padding = 12
): boolean {
  const { width, height } = getTextBoxSize(textData);
  // In the box's own units; the padding stays the same size on the canvas
  const m = textMatrix(textData);
  const local = invertTextMatrix(m, pt.x - textData.x, pt.y - textData.y);
  const padX = padding / Math.hypot(m.a, m.b);
  const padY = padding / Math.hypot(m.c, m.d);
  return (
    local.x >= -padX &&
    local.x <= width + padX &&
    local.y >= -padY &&
    local.y <= height + padY
  );
}

/**
 * Top-down hit test across all visible non-destructive text layers.
 */
export function hitTestEditableVectorLayer(
  layers: LayerItem[],
  pt: { x: number; y: number },
  isLayerVisible: (layer: LayerItem) => boolean,
  filterType?: 'text'
): LayerItem | null {
  for (const layer of layers) {
    if (!isLayerVisible(layer) || layer.locked) continue;
    if (filterType && layer.type !== filterType) continue;
    if (layer.type === 'text' && layer.textData && hitTestTextLayer(layer.textData, pt)) {
      return layer;
    }
  }
  return null;
}

interface TextLayerChunk {
  x: number;
  y: number;
  width: number;
  height: number;
  bytes: Uint8Array;
}

/**
 * Draws a text layer inside a tight bounding box, in chunks of at most 1024x1024, so WebView2
 * never allocates a full-document canvas. Empty chunks are left out. `null` without a canvas.
 */
function renderTextLayerChunks(
  textData: TextLayerData | undefined,
  dimensions: CanvasDimensions
): TextLayerChunk[] | null {
  if (!textData) return [];
  const b = getTextLayerBounds(textData);
  const stretch = Math.max(1, textData.scaleX ?? 1, textData.scaleY ?? 1);
  const slant = 1 + Math.abs(Math.tan(((textData.skewX ?? 0) * Math.PI) / 180));
  const pad = Math.ceil(
    Math.max(32, (textData.outlineWidth ?? 0) * 4 + textData.fontSize) * stretch * slant
  );
  const minX = Math.max(0, Math.floor(b.x - pad));
  const minY = Math.max(0, Math.floor(b.y - pad));
  const maxX = Math.min(dimensions.width, Math.ceil(b.x + b.width + pad));
  const maxY = Math.min(dimensions.height, Math.ceil(b.y + b.height + pad));
  if (maxX <= minX || maxY <= minY) return [];

  const CHUNK = 1024;
  const chunks: TextLayerChunk[] = [];
  const scratch = document.createElement('canvas');
  scratch.width = Math.min(CHUNK, maxX - minX);
  scratch.height = Math.min(CHUNK, maxY - minY);
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    releaseTemporaryCanvas(scratch);
    return null;
  }

  for (let y = minY; y < maxY; y += CHUNK) {
    const height = Math.min(CHUNK, maxY - y);
    for (let x = minX; x < maxX; x += CHUNK) {
      const width = Math.min(CHUNK, maxX - x);
      if (scratch.width !== width) scratch.width = width;
      if (scratch.height !== height) scratch.height = height;
      ctx.clearRect(0, 0, width, height);
      ctx.save();
      ctx.translate(-x, -y);
      renderTextLayerData(ctx, textData);
      ctx.restore();
      const { data } = ctx.getImageData(0, 0, width, height);
      if (data.some((v) => v !== 0)) {
        chunks.push({ x, y, width, height, bytes: new Uint8Array(data) });
      }
    }
  }
  releaseTemporaryCanvas(scratch);
  return chunks;
}

/**
 * Re-renders a text layer from its text data into Rust `ink-engine` tiles, without an undo step.
 * Edits of the user go through [commitTextLayer] instead.
 */
export async function syncVectorObjectLayerToGrid(
  layer: LayerItem,
  dimensions: CanvasDimensions,
  explicitDocId?: string | null
): Promise<void> {
  if (typeof document === 'undefined' || layer.type !== 'text') return;
  if (dimensions.width <= 0 || dimensions.height <= 0) return;
  const docId = explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (!docId) return;
  const chunks = renderTextLayerChunks(layer.textData, dimensions);
  if (!chunks) return;

  await clearNativeLayer(docId, layer.id, false);
  for (const chunk of chunks) {
    await ingestNativeDirtyRect({ docId, layerId: layer.id, ...chunk, recordHistory: false });
  }
  await requestNativeThumbnails(docId, [layer.id]);
}

/** Stores the text of a layer and its drawing as one undo step. */
export async function commitTextLayer(
  layer: LayerItem,
  dimensions: CanvasDimensions,
  explicitDocId?: string | null
): Promise<void> {
  const docId = explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (typeof document === 'undefined' || !docId) return;
  const chunks = renderTextLayerChunks(layer.textData, dimensions);
  if (!chunks) throw new Error('Text could not be drawn');
  await commitNativeTextLayer({ docId, layer, chunks });
  await requestNativeThumbnails(docId, [layer.id]);
}

/**
 * Draws imported vector strokes (SVG import) onto a 2D context in document
 * coordinates. Mirrors the engine's vector rasterization closely enough for
 * import fidelity: round caps/joins, per-stroke color/width/opacity, fill for
 * closed shapes.
 */
function drawImportedStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: VectorStroke[]
): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of strokes) {
    if (s.visible === false || s.knots.length < 2) continue;
    ctx.beginPath();
    ctx.moveTo(s.knots[0].x, s.knots[0].y);
    for (let i = 1; i < s.knots.length; i++) {
      ctx.lineTo(s.knots[i].x, s.knots[i].y);
    }
    if (s.closed) ctx.closePath();
    ctx.globalAlpha = s.opacity;
    if (s.fillColor && s.closed) {
      ctx.fillStyle = s.fillColor;
      ctx.fill();
    }
    ctx.strokeStyle = s.color === 'none' ? '#000000' : s.color;
    ctx.lineWidth = Math.max(0.5, s.baseWidth || 4);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/**
 * Bakes imported vector strokes (e.g. SVG import) into engine tiles via a
 * chunked scratch canvas — the web-safe counterpart of the desktop-only
 * `nativeRasterizeVectorLayer` (the wasm engine exposes no vector rasterizer
 * command). Mirrors `syncVectorObjectLayerToGrid`'s bounded-chunk ingest.
 */
export function syncImportedStrokesToGrid(
  layerId: string,
  strokes: VectorStroke[],
  dimensions: CanvasDimensions,
  explicitDocId?: string | null,
  recordHistory: boolean = false,
  label: string = 'Import SVG'
): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  if (!strokes.length) return Promise.resolve();
  if (dimensions.width <= 0 || dimensions.height <= 0) return Promise.resolve();

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxHalf = 0;
  for (const s of strokes) {
    if (s.visible === false) continue;
    for (const k of s.knots) {
      if (k.x < minX) minX = k.x;
      if (k.y < minY) minY = k.y;
      if (k.x > maxX) maxX = k.x;
      if (k.y > maxY) maxY = k.y;
    }
    maxHalf = Math.max(maxHalf, (s.baseWidth || 4) / 2);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return Promise.resolve();
  const pad = Math.ceil(maxHalf + 8);
  minX = Math.max(0, Math.floor(minX - pad));
  minY = Math.max(0, Math.floor(minY - pad));
  maxX = Math.min(dimensions.width, Math.ceil(maxX + pad));
  maxY = Math.min(dimensions.height, Math.ceil(maxY + pad));
  const rw = maxX - minX;
  const rh = maxY - minY;
  const nativeDocId = explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (!nativeDocId) return Promise.resolve();
  if (rw <= 0 || rh <= 0) return Promise.resolve();

  // Render in <= 1024x1024 bounded chunks so WebView2 never allocates a full-document canvas.
  const CHUNK = 1024;
  const chunks: Array<{ x: number; y: number; w: number; h: number; bytes: Uint8Array }> = [];
  const scratch = document.createElement('canvas');
  scratch.width = Math.min(CHUNK, rw);
  scratch.height = Math.min(CHUNK, rh);
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    releaseTemporaryCanvas(scratch);
    return Promise.resolve();
  }

  for (let cy = minY; cy < maxY; cy += CHUNK) {
    const ch = Math.min(CHUNK, maxY - cy);
    for (let cx = minX; cx < maxX; cx += CHUNK) {
      const cw = Math.min(CHUNK, maxX - cx);
      if (scratch.width !== cw) scratch.width = cw;
      if (scratch.height !== ch) scratch.height = ch;
      ctx.clearRect(0, 0, cw, ch);
      ctx.save();
      ctx.translate(-cx, -cy);
      drawImportedStrokes(ctx, strokes);
      ctx.restore();
      const imgData = ctx.getImageData(0, 0, cw, ch);
      const copy = new Uint8Array(imgData.data.byteLength);
      copy.set(imgData.data);
      chunks.push({ x: cx, y: cy, w: cw, h: ch, bytes: copy });
    }
  }
  releaseTemporaryCanvas(scratch);

  return (async () => {
    await clearNativeLayer(nativeDocId, layerId, false);
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      await ingestNativeDirtyRect({
        docId: nativeDocId,
        layerId,
        x: c.x,
        y: c.y,
        width: c.w,
        height: c.h,
        bytes: c.bytes,
        recordHistory: recordHistory && i === chunks.length - 1,
        actionType: 'raster',
        label,
      });
    }
    await requestNativeThumbnails(nativeDocId, [layerId]);
  })();
}

// ---------------------------------------------------------------------------
// Incremental vector stroke bake (web) — dirty-rect region re-bake.
//
// Parity + performance contract (task VECTOR goals 1 & 2):
//  - NEVER clearNativeLayer + full-layer re-bake per committed stroke. The
//    engine's `write_rgba8_rect` REPLACES the target rect with the ingested
//    bytes (grid.rs copy_from_slice), so the ingested bytes must already
//    contain the full composite for that rect: every stroke intersecting the
//    dirty region (old AND new) is re-drawn into a bounded scratch canvas and
//    ingested as one atomic replace. No flicker, no whole-layer cost.
//  - Open strokes render through the SHARED outline geometry
//    (utils/vectorStrokeGeometry) — the exact same sanitize → resample →
//    outline pipeline the Hybrid PDF exporter runs — so screen and PDF agree.
// ---------------------------------------------------------------------------

/**
 * Fresh pixel bounds for a stroke (knots expanded by half the max resolved
 * width + a 1px margin). Computed from knots rather than the cached
 * `stroke.bounds`, which can be stale after eraser splits/trimming.
 */
function strokePixelBounds(s: VectorStroke): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} | null {
  if (!s.knots || s.knots.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxHalf = 0;
  const widths = evaluateStrokeWidths(s);
  for (let i = 0; i < s.knots.length; i++) {
    const k = s.knots[i];
    if (!k || !Number.isFinite(k.x) || !Number.isFinite(k.y)) continue;
    if (k.x < minX) minX = k.x;
    if (k.y < minY) minY = k.y;
    if (k.x > maxX) maxX = k.x;
    if (k.y > maxY) maxY = k.y;
    const w = widths[i];
    if (w / 2 > maxHalf) maxHalf = w / 2;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const m = maxHalf + 1; // cap/join overshoot margin
  return { minX: minX - m, minY: minY - m, maxX: maxX + m, maxY: maxY + m };
}

/**
 * Draw one stroke into the scratch context using the SHARED outline pipeline
 * (open strokes) or the legacy constant-width path (closed shapes with
 * fill — SVG-import fidelity, unchanged).
 */
function drawStrokeSharedOutline(
  ctx: CanvasRenderingContext2D,
  s: VectorStroke
): void {
  const color = s.color === 'none' ? '#000000' : s.color;
  ctx.globalAlpha = Number.isFinite(s.opacity)
    ? Math.max(0, Math.min(1, s.opacity))
    : 1;
  if (s.closed) {
    // Closed shape (SVG import / pen loop): legacy path + fill.
    if (s.knots.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(s.knots[0].x, s.knots[0].y);
    for (let i = 1; i < s.knots.length; i++) {
      ctx.lineTo(s.knots[i].x, s.knots[i].y);
    }
    ctx.closePath();
    if (s.fillColor) {
      ctx.fillStyle = s.fillColor;
      ctx.fill();
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(0.5, s.baseWidth || 4);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    return;
  }
  // Open stroke: shared variable-width outline (same math as Hybrid PDF).
  const widths = evaluateStrokeWidths(s);
  const pts = sanitizeStrokePoints(
    s.knots.map((k, i) => ({
      x: k.x,
      y: k.y,
      width: widths[i],
    }))
  );
  if (pts.length === 0) return;
  const smoothed = pts.length >= 3 ? catmullRomResample(pts) : pts;
  const outline = buildStrokeOutline(smoothed, {
    capStyle: resolveStrokeCapStyle(s),
    joinStyle: resolveStrokeJoinStyle(s),
  });
  if (!outline || outline.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(outline[0].x, outline[0].y);
  for (let i = 1; i < outline.length; i++) {
    ctx.lineTo(outline[i].x, outline[i].y);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

export interface BakeVectorStrokeRegionArgs {
  layerId: string;
  /** ALL current strokes of the layer (post-commit state). */
  strokes: VectorStroke[];
  /** Dirty region in document coordinates (will be clamped to the canvas). */
  region: { x: number; y: number; width: number; height: number };
  dimensions: CanvasDimensions;
  explicitDocId?: string | null;
  /** History is normally owned by pushHistoryStep at the commit site. */
  recordHistory?: boolean;
  label?: string;
}

/**
 * Incrementally re-bake ONE dirty region of a vector layer into engine tiles.
 *
 * Add path: pass the new stroke's bounds (+ pad) as `region` — only strokes
 * intersecting it are re-drawn, so cost follows stroke density locally,
 * not layer size. Erase path: pass the eraser bbox (+ radius pad). The
 * region is REPLACed (not merged) with the recomputed composite, which is
 * exactly right for both cases because every intersecting stroke — including
 * survivors of an erase — is redrawn from the post-edit stroke list.
 */
export function bakeVectorStrokeRegionToGrid(
  args: BakeVectorStrokeRegionArgs
): Promise<void> {
  const { layerId, strokes, dimensions } = args;
  if (typeof document === 'undefined') return Promise.resolve();
  if (dimensions.width <= 0 || dimensions.height <= 0) return Promise.resolve();
  const rx = Math.max(0, Math.floor(args.region.x));
  const ry = Math.max(0, Math.floor(args.region.y));
  const rw =
    Math.min(dimensions.width, Math.ceil(args.region.x + args.region.width)) - rx;
  const rh =
    Math.min(dimensions.height, Math.ceil(args.region.y + args.region.height)) - ry;
  if (rw <= 0 || rh <= 0) return Promise.resolve();
  const nativeDocId =
    args.explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (!nativeDocId) return Promise.resolve();

  // Strokes intersecting the dirty region (fresh bounds — cached bounds may
  // be stale after eraser splits).
  const relevant = strokes.filter((s) => {
    if (!s || s.visible === false) return false;
    const b = strokePixelBounds(s);
    if (!b) return false;
    return b.maxX >= rx && b.minX <= rx + rw && b.maxY >= ry && b.minY <= ry + rh;
  });

  // Bounded chunked scratch render (<= 1024px chunks — never a
  // full-document canvas, matching syncImportedStrokesToGrid's discipline).
  const CHUNK = 1024;
  const chunks: Array<{
    x: number;
    y: number;
    w: number;
    h: number;
    bytes: Uint8Array;
  }> = [];
  const scratch = document.createElement('canvas');
  scratch.width = Math.min(CHUNK, rw);
  scratch.height = Math.min(CHUNK, rh);
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    releaseTemporaryCanvas(scratch);
    return Promise.resolve();
  }
  for (let cy = ry; cy < ry + rh; cy += CHUNK) {
    const ch = Math.min(CHUNK, ry + rh - cy);
    for (let cx = rx; cx < rx + rw; cx += CHUNK) {
      const cw = Math.min(CHUNK, rx + rw - cx);
      if (scratch.width !== cw) scratch.width = cw;
      if (scratch.height !== ch) scratch.height = ch;
      ctx.clearRect(0, 0, cw, ch);
      ctx.save();
      ctx.translate(-cx, -cy);
      for (const s of relevant) {
        drawStrokeSharedOutline(ctx, s);
      }
      ctx.restore();
      const imgData = ctx.getImageData(0, 0, cw, ch);
      const copy = new Uint8Array(imgData.data.byteLength);
      copy.set(imgData.data);
      chunks.push({ x: cx, y: cy, w: cw, h: ch, bytes: copy });
    }
  }
  releaseTemporaryCanvas(scratch);

  const recordHistory = args.recordHistory ?? false;
  const label = args.label ?? 'update vector layer';
  return (async () => {
    // No clearNativeLayer: each ingest REPLACES its rect with these bytes
    // (engine write_rgba8_rect semantics), and the bytes already contain the
    // full composite for the region — every intersecting stroke is redrawn
    // above — so the replace is correct for both add and erase paths.
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      await ingestNativeDirtyRect({
        docId: nativeDocId,
        layerId,
        x: c.x,
        y: c.y,
        width: c.w,
        height: c.h,
        bytes: c.bytes,
        recordHistory: recordHistory && i === chunks.length - 1,
        actionType: 'raster',
        label,
      });
    }
    await requestNativeThumbnails(nativeDocId, [layerId]);
  })();
}
