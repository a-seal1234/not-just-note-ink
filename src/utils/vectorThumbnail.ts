/**
 * Render a Vector Layer's strokes to a small thumbnail via Canvas2D.
 *
 * Replaces the engine tile-grid thumbnail (`render_layer_thumbnail_gpu`) for
 * vector layers — the grid is empty/stale for unbaked strokes, while this
 * path reads the authoritative `vectorStrokes` JSON directly.
 */

import type { VectorStroke } from '../types/editor';
import {
  sanitizeStrokePoints,
  catmullRomResample,
  buildStrokeOutline,
  evaluateStrokeWidths,
  resolveStrokeCapStyle,
  resolveStrokeJoinStyle,
  type VectorGeometryPoint,
} from './vectorStrokeGeometry';

/**
 * Render all visible strokes of a vector layer into a 64×64 thumbnail.
 * Returns a data URL (PNG) or null if there are no strokes.
 */
export function renderVectorLayerThumbnail(
  strokes: VectorStroke[] | undefined,
  docWidth: number,
  docHeight: number,
  size: number = 64
): string | null {
  if (!strokes || strokes.length === 0) return null;
  if (typeof document === 'undefined') return null;

  const visible = strokes.filter((s) => s.visible !== false && s.knots.length > 0);
  if (visible.length === 0) return null;

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Scale document coordinates to fit the thumbnail
  const scale = Math.min(size / docWidth, size / docHeight);
  const offsetX = (size - docWidth * scale) / 2;
  const offsetY = (size - docHeight * scale) / 2;

  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(scale, scale);

  for (const stroke of visible) {
    const widths = evaluateStrokeWidths(stroke);
    const rawPoints = stroke.knots.map((k, i) => ({
      x: k.x,
      y: k.y,
      width: widths[i],
    }));
    const center: VectorGeometryPoint[] = sanitizeStrokePoints(rawPoints);
    if (center.length === 0) continue;

    const resampled = center.length >= 2 ? catmullRomResample(center) : center;
    const outline = buildStrokeOutline(resampled, {
      capStyle: resolveStrokeCapStyle(stroke),
      joinStyle: resolveStrokeJoinStyle(stroke),
    });
    if (!outline || outline.length < 3) continue;

    ctx.beginPath();
    ctx.moveTo(outline[0].x, outline[0].y);
    for (let i = 1; i < outline.length; i++) {
      ctx.lineTo(outline[i].x, outline[i].y);
    }
    ctx.closePath();
    ctx.fillStyle = stroke.color === 'none' ? '#000000' : stroke.color;
    ctx.globalAlpha = stroke.opacity ?? 1.0;
    ctx.fill();
  }

  ctx.restore();
  return canvas.toDataURL('image/png');
}