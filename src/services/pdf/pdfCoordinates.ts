/**
 * Coordinate, crop, transform, and zoom-tier helpers for `PdfLinked` layers
 * and the interactive Transparent Text Layer.
 */

import type { PdfLinkedMeta } from '../../types/editor';
import type { PdfTileCacheKey } from '../pdfTileCache';
import type { PdfRect, PdfRenderRequest, PdfTextSpan } from './types';

/** Discrete zoom tiers used to quantize tile cache keys (prevents thrashing). */
export const PDF_ZOOM_TIERS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;

/** Maximum pixel dimension for any single rendered PDF tile side. */
export const PDF_MAX_TILE_DIMENSION = 4096;

/** Maximum pixel dimension for a viewport-adaptive LOD quad sub-rect render. */
export const PDF_MAX_LOD_DIMENSION = 2048;

/**
 * Clamp a target LOD bitmap size proportionally so neither side exceeds
 * `maxDim` (defaults to `PDF_MAX_LOD_DIMENSION = 2048`) and both sides >= 1.
 */
export function clampLodBitmapSize(
  pixelWidth: number,
  pixelHeight: number,
  maxDim: number = PDF_MAX_LOD_DIMENSION
): { width: number; height: number } {
  const safeMax = Math.max(1, Math.round(maxDim));
  let width = Math.max(1, Math.round(Number.isFinite(pixelWidth) ? pixelWidth : 1));
  let height = Math.max(1, Math.round(Number.isFinite(pixelHeight) ? pixelHeight : 1));
  if (width > safeMax || height > safeMax) {
    const scale = safeMax / Math.max(width, height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }
  return { width, height };
}

/**
 * Quantize a continuous viewport zoom factor to the nearest upper-or-equal
 * discrete zoom tier so cached tiles stay sharp and reuse cleanly.
 */
export function quantizeZoomTier(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return 1;
  for (const tier of PDF_ZOOM_TIERS) {
    if (zoom <= tier * 1.05) return tier;
  }
  return PDF_ZOOM_TIERS[PDF_ZOOM_TIERS.length - 1];
}

/**
 * Build a `PdfTileCacheKey` that keeps `transparent` and `opaque` renders
 * distinct without altering `PdfTileCache` internals or existing tests.
 */
export function makePdfTileCacheKey(req: PdfRenderRequest): PdfTileCacheKey {
  const renderBg = req.renderBg === 'transparent' ? 'transparent' : 'opaque';
  return {
    sourceId: `${req.sourceId}::${renderBg}`,
    pageIndex: req.pageIndex,
    cropRect: req.cropRect ? ([...req.cropRect] as [number, number, number, number]) : null,
    zoomTier: req.zoomTier,
  };
}

/**
 * Normalize a crop rect against the uncropped page bounds `[0, 0, pageW, pageH]`.
 * Falls back to full page when `cropRect` is null, empty, or invalid.
 */
export function resolveEffectiveCropRect(
  cropRect: PdfRect | null | undefined,
  pageWidthPt: number,
  pageHeightPt: number
): PdfRect {
  const safePageW = Math.max(1, pageWidthPt);
  const safePageH = Math.max(1, pageHeightPt);
  if (!cropRect) return [0, 0, safePageW, safePageH];
  const [x, y, w, h] = cropRect;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    return [0, 0, safePageW, safePageH];
  }
  return [x, y, w, h];
}

/**
 * Format an optional `[a, b, c, d, e, f]` affine transform into a CSS
 * `matrix(a, b, c, d, e, f)` string. Returns `'none'` when absent or invalid.
 */
export function formatPdfLayerCssTransform(
  transform: PdfLinkedMeta['transform']
): string {
  if (
    !transform ||
    !Array.isArray(transform) ||
    transform.length !== 6 ||
    transform.some((n) => typeof n !== 'number' || !Number.isFinite(n))
  ) {
    return 'none';
  }
  const [a, b, c, d, e, f] = transform;
  return `matrix(${a}, ${b}, ${c}, ${d}, ${e}, ${f})`;
}

/**
 * Compute the display box in artboard/document pixel space where a cropped
 * PDF page is fitted (aspect-ratio preserved, anchored at top-left or centered
 * inside `docWidth x docHeight`).
 */
export function computePdfPageFitBox(
  cropRect: PdfRect | null | undefined,
  pageWidthPt: number,
  pageHeightPt: number,
  docWidth: number,
  docHeight: number
): { left: number; top: number; width: number; height: number; crop: PdfRect } {
  const crop = resolveEffectiveCropRect(cropRect, pageWidthPt, pageHeightPt);
  const cropW = crop[2];
  const cropH = crop[3];
  const safeDocW = Math.max(1, docWidth);
  const safeDocH = Math.max(1, docHeight);
  const scale = Math.min(safeDocW / cropW, safeDocH / cropH);
  const width = cropW * scale;
  const height = cropH * scale;
  const left = (safeDocW - width) / 2;
  const top = (safeDocH - height) / 2;
  return { left, top, width, height, crop };
}

export interface OverlayTextSpanRect {
  left: number;
  top: number;
  width: number;
  height: number;
  fontSize: number;
  text: string;
  pageIndex: number;
}

/**
 * Map a `PdfTextSpan` (PDF points, top-left origin of the uncropped page) into
 * coordinates relative to the fitted layer container box, respecting `cropRect`.
 * Returns `null` when the span lies completely outside the crop rect.
 */
export function mapTextSpanToOverlayRect(
  span: PdfTextSpan,
  cropRect: PdfRect | null | undefined,
  pageWidthPt: number,
  pageHeightPt: number,
  containerWidth: number,
  containerHeight: number
): OverlayTextSpanRect | null {
  const crop = resolveEffectiveCropRect(cropRect, pageWidthPt, pageHeightPt);
  const [cx, cy, cw, ch] = crop;
  const [sx, sy, sw, sh] = span.rect;

  if (sw <= 0 || sh <= 0) return null;

  // Clip against crop rect — drop spans that do not intersect at all.
  const ix0 = Math.max(cx, sx);
  const iy0 = Math.max(cy, sy);
  const ix1 = Math.min(cx + cw, sx + sw);
  const iy1 = Math.min(cy + ch, sy + sh);
  if (ix1 <= ix0 || iy1 <= iy0) return null;

  const scaleX = containerWidth / cw;
  const scaleY = containerHeight / ch;

  const left = (sx - cx) * scaleX;
  const top = (sy - cy) * scaleY;
  const width = sw * scaleX;
  const height = sh * scaleY;
  const fontSize = Math.max(1, height * 0.85);

  return {
    left,
    top,
    width,
    height,
    fontSize,
    text: span.text,
    pageIndex: span.pageIndex,
  };
}
