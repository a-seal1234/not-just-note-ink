import {
  CanvasDimensions,
  LayerItem,
  TextLayerData,
  VectorStroke,
} from '../types/editor';
import { computeMangaTextLayout, renderMangaTextToCanvas } from './mangaTextEngine';
import { releaseTemporaryCanvas } from './tauriEnv';
import {
  clearNativeLayer,
  ingestNativeDirtyRect,
  requestNativeThumbnails,
} from './nativeEngineBridge';
import { useDocumentStore } from '../stores';

/**
 * Renders non-destructive TextLayerData onto a 2D canvas context.
 */
export function renderTextLayerData(
  ctx: CanvasRenderingContext2D,
  textData: TextLayerData
): void {
  if (!textData.text || !textData.text.trim()) return;
  renderMangaTextToCanvas(ctx, textData.text, textData.x, textData.y, {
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
    opacity: textData.opacity,
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
}

/**
 * Computes approximate hit-test bounding box for a non-destructive text layer in document coordinates.
 */
export function getTextLayerBounds(textData: TextLayerData): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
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
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
  return {
    x: textData.x,
    y: textData.y,
    width: Math.max(24, Math.ceil(layout.width)),
    height: Math.max(24, Math.ceil(layout.height)),
  };
}

/**
 * Tests whether a canvas point hits a non-destructive text layer.
 */
export function hitTestTextLayer(
  textData: TextLayerData,
  pt: { x: number; y: number },
  padding = 12
): boolean {
  const b = getTextLayerBounds(textData);
  return (
    pt.x >= b.x - padding &&
    pt.x <= b.x + b.width + padding &&
    pt.y >= b.y - padding &&
    pt.y <= b.y + b.height + padding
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

/**
 * Re-renders a non-destructive text layer from its vector definition into
 * Rust `ink-engine` tiles via a tight bounding-box scratch canvas (capped to bounded tile chunks;
 * zero full-document backing canvas).
 */
export function syncVectorObjectLayerToGrid(
  layer: LayerItem,
  dimensions: CanvasDimensions,
  explicitDocId?: string | null,
  recordHistory: boolean = true
): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  if (layer.type !== 'text') return Promise.resolve();
  if (dimensions.width <= 0 || dimensions.height <= 0) return Promise.resolve();

  let minX = 0;
  let minY = 0;
  let maxX = dimensions.width;
  let maxY = dimensions.height;

  if (layer.type === 'text' && layer.textData) {
    const b = getTextLayerBounds(layer.textData);
    const pad = Math.ceil(Math.max(32, (layer.textData.outlineWidth ?? 0) * 4 + layer.textData.fontSize));
    minX = Math.max(0, Math.floor(b.x - pad));
    minY = Math.max(0, Math.floor(b.y - pad));
    maxX = Math.min(dimensions.width, Math.ceil(b.x + b.width + pad));
    maxY = Math.min(dimensions.height, Math.ceil(b.y + b.height + pad));
  }

  const rw = maxX - minX;
  const rh = maxY - minY;
  const nativeDocId = explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (!nativeDocId) return Promise.resolve();

  if (rw <= 0 || rh <= 0) {
    return clearNativeLayer(nativeDocId, layer.id, false).then(() => undefined);
  }

  // Render in <= 1024x1024 bounded chunks so WebView2 never allocates a full-document canvas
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
      if (layer.type === 'text' && layer.textData) {
        renderTextLayerData(ctx, layer.textData);
      }
      ctx.restore();
      const imgData = ctx.getImageData(0, 0, cw, ch);
      const copy = new Uint8Array(imgData.data.byteLength);
      copy.set(imgData.data);
      chunks.push({ x: cx, y: cy, w: cw, h: ch, bytes: copy });
    }
  }
  releaseTemporaryCanvas(scratch);

  return (async () => {
    await clearNativeLayer(nativeDocId, layer.id, false);
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      await ingestNativeDirtyRect({
        docId: nativeDocId,
        layerId: layer.id,
        x: c.x,
        y: c.y,
        width: c.w,
        height: c.h,
        bytes: c.bytes,
        recordHistory: recordHistory && i === chunks.length - 1,
        actionType: layer.type,
        label: 'Edit Text Layer',
      });
    }
    await requestNativeThumbnails(nativeDocId, [layer.id]);
  })();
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
    if (s.deleted || s.knots.length < 2) continue;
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
    if (s.deleted) continue;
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
