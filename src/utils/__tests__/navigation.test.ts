import { describe, it, expect } from 'vitest';
import {
  calculateAdaptiveZoom,
  clampPanToViewport,
  isCanvasOffscreen,
  MIN_VISIBLE_CANVAS_MARGIN_PX,
  MIN_ZOOM,
  MAX_ZOOM,
  ZOOM_PRESETS,
  formatZoomPercent,
  VIEWPORT_FIT_PADDING,
  computeSmoothRotationDelta,
} from '../../hooks/useCanvasNavigation';

function createMockViewport(width: number, height: number): HTMLDivElement {
  return {
    clientWidth: width,
    clientHeight: height,
  } as unknown as HTMLDivElement;
}

describe('Canvas Navigation & Adaptive Zoom Engine', () => {
  it('adapts vertically for large manga canvas (e.g. Shueisha 6071 x 8598)', () => {
    const viewport = createMockViewport(1200, 800);
    const mangaDims = { width: 6071, height: 8598, dpi: 600 };

    const zoom = calculateAdaptiveZoom(mangaDims, viewport);

    const expectedAvailH = 800 - VIEWPORT_FIT_PADDING;
    const expectedScaleY = expectedAvailH / 8598;

    expect(zoom).toBeCloseTo(expectedScaleY, 4);
    expect(zoom).toBeLessThan(1.0);
    expect(zoom).toBeGreaterThanOrEqual(MIN_ZOOM);

    // Verify canvas rendered height with padding fits inside viewport
    const renderedHeight = mangaDims.height * zoom;
    expect(renderedHeight).toBeLessThanOrEqual(800 - VIEWPORT_FIT_PADDING);
  });

  it('defaults to 100% (1.0) zoom when canvas fits within viewport', () => {
    const viewport = createMockViewport(1200, 800);
    const smallDims = { width: 500, height: 500, dpi: 300 };

    const zoom = calculateAdaptiveZoom(smallDims, viewport);

    // 100% should be the default zoom rather than scaling up
    expect(zoom).toBe(1.0);
  });

  it('does not treat 100% as the maximum zoom level of the system', () => {
    expect(MAX_ZOOM).toBe(256.0); // deep-zoom-in headroom (25600%)
    expect(MAX_ZOOM).toBeGreaterThan(1.0);
    expect(MIN_ZOOM).toBeLessThanOrEqual(0.01); // deep-zoom-out headroom (0.1%)
  });

  it('supports zoom presets down to 1% to accommodate high-resolution manga pages', () => {
    expect(ZOOM_PRESETS[0]).toBe(0.01);
    expect(ZOOM_PRESETS).toContain(0.05);
    expect(ZOOM_PRESETS).toContain(0.1);
    expect(ZOOM_PRESETS).toContain(1.0);
    expect(ZOOM_PRESETS[ZOOM_PRESETS.length - 1]).toBe(256.0); // deep-zoom max preset
    expect(ZOOM_PRESETS).toContain(64.0);
    expect(ZOOM_PRESETS).toContain(128.0);
  });

  it('formats fractional and sub-10% zoom levels cleanly', () => {
    expect(formatZoomPercent(1.0)).toBe('100%');
    expect(formatZoomPercent(0.5)).toBe('50%');
    expect(formatZoomPercent(0.0874)).toBe('8.7%');
    expect(formatZoomPercent(0.01)).toBe('1%');
    // Extreme-zoom HUD: ≥10000% compacts to "k%" readouts.
    expect(formatZoomPercent(64)).toBe('6400%');
    expect(formatZoomPercent(128)).toBe('12.8k%');
    expect(formatZoomPercent(256)).toBe('25.6k%');
  });

  it('handles empty or zero dimensions gracefully by returning 1.0', () => {
    const viewport = createMockViewport(1200, 800);
    expect(calculateAdaptiveZoom(undefined, viewport)).toBe(1.0);
    expect(calculateAdaptiveZoom({ width: 0, height: 0 }, viewport)).toBe(1.0);
    expect(calculateAdaptiveZoom({ width: 1000, height: 1000 }, null)).toBe(1.0);
  });

  it('computes continuous rotation deltas across 180-deg boundary and damps center singularities', () => {
    // Crossing the -180/+180 branch cut at radius 150px
    const cx = 500;
    const cy = 400;
    const d1 = computeSmoothRotationDelta(cx - 150, cy - 10, cx - 150, cy + 10, cx, cy);
    expect(d1).toBeLessThan(0);
    expect(Math.abs(d1)).toBeCloseTo(7.628, 2);

    // Exact 90 deg rotation outside damping radius
    const d90 = computeSmoothRotationDelta(cx + 120, cy, cx, cy + 120, cx, cy);
    expect(d90).toBeCloseTo(90, 4);

    // Near center (r=10px), delta is smoothly damped instead of snapping wildly
    const dNearCenter = computeSmoothRotationDelta(cx + 10, cy, cx, cy + 10, cx, cy);
    expect(dNearCenter).toBeGreaterThan(0);
    expect(dNearCenter).toBeLessThan(10);
  });

  it('clamps extreme pan values so a 4K canvas at 31.2% zoom can never disappear off-screen', () => {
    const dims = { width: 3840, height: 2160, dpi: 300 };
    const zoom = 0.312;
    const vw = 1000;
    const vh = 650;
    const halfW = dims.width * 0.5 * zoom;
    const halfH = dims.height * 0.5 * zoom;

    const neg = clampPanToViewport({ x: -100000, y: -100000 }, zoom, 0, dims, vw, vh);
    expect(neg.x + halfW).toBeCloseTo(MIN_VISIBLE_CANVAS_MARGIN_PX, 3);
    expect(neg.y + halfH).toBeCloseTo(MIN_VISIBLE_CANVAS_MARGIN_PX, 3);
    expect(isCanvasOffscreen(neg, zoom, 0, dims, vw, vh)).toBe(false);

    const pos = clampPanToViewport({ x: 100000, y: 100000 }, zoom, 0, dims, vw, vh);
    expect(pos.x - halfW).toBeCloseTo(vw - MIN_VISIBLE_CANVAS_MARGIN_PX, 3);
    expect(pos.y - halfH).toBeCloseTo(vh - MIN_VISIBLE_CANVAS_MARGIN_PX, 3);
    expect(isCanvasOffscreen(pos, zoom, 0, dims, vw, vh)).toBe(false);

    // Rotated 45° and zoomed out to 1% still stay visible inside viewport
    const rotated = clampPanToViewport({ x: -50000, y: 50000 }, 0.01, 45, dims, vw, vh);
    expect(isCanvasOffscreen(rotated, 0.01, 45, dims, vw, vh)).toBe(false);
  });

  it('recovers NaN and Infinity camera coordinates cleanly to viewport center and flags off-screen cameras', () => {
    const dims = { width: 1920, height: 1080, dpi: 300 };
    const recovered = clampPanToViewport({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, 1, 0, dims, 1200, 800);
    expect(recovered).toEqual({ x: 600, y: 400 });

    expect(isCanvasOffscreen({ x: 600, y: 400 }, 0.5, 0, dims, 1200, 800)).toBe(false);
    expect(isCanvasOffscreen({ x: -5000, y: 400 }, 0.5, 0, dims, 1200, 800)).toBe(true);
    expect(isCanvasOffscreen({ x: Number.NaN, y: 400 }, 0.5, 0, dims, 1200, 800)).toBe(true);
  });
});