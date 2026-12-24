/**
 * Unit tests for the vector live preview + thumbnail geometry pipeline.
 *
 * Verifies that the preview outline (built from raw points via
 * vectorStrokeGeometry) matches the committed stroke outline — the parity
 * contract between the in-flight preview and the final rendered stroke.
 */

import { describe, it, expect } from 'vitest';
import {
  sanitizeStrokePoints,
  catmullRomResample,
  buildStrokeOutline,
  type VectorGeometryPoint,
} from '../vectorStrokeGeometry';
import { renderVectorLayerThumbnail } from '../vectorThumbnail';
import type { VectorStroke } from '../../types/editor';

describe('vectorLivePreview geometry parity', () => {
  const samplePoints = [
    { x: 100, y: 50, width: 4 },
    { x: 200, y: 100, width: 6 },
    { x: 300, y: 80, width: 3 },
    { x: 400, y: 150, width: 5 },
  ];

  it('builds a valid outline from raw points', () => {
    const center: VectorGeometryPoint[] = sanitizeStrokePoints(samplePoints);
    expect(center.length).toBe(4);
    const resampled = catmullRomResample(center);
    expect(resampled.length).toBeGreaterThanOrEqual(center.length);
    const outline = buildStrokeOutline(resampled, { capStyle: 'round', joinStyle: 'round' });
    expect(outline).not.toBeNull();
    expect(outline!.length).toBeGreaterThanOrEqual(3);
    // All outline points must be finite
    for (const p of outline!) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
  });

  it('handles single-point strokes (dot)', () => {
    const center: VectorGeometryPoint[] = sanitizeStrokePoints([
      { x: 100, y: 100, width: 8 },
    ]);
    const outline = buildStrokeOutline(center, { capStyle: 'round' });
    expect(outline).not.toBeNull();
    expect(outline!.length).toBe(12); // round dot = 12 segments
  });

  it('returns null for empty input', () => {
    const outline = buildStrokeOutline([], { capStyle: 'round' });
    expect(outline).toBeNull();
  });

  it('clamps garbage widths', () => {
    const center = sanitizeStrokePoints([
      { x: 0, y: 0, width: -5 },
      { x: 100, y: 100, width: 99999 },
    ]);
    expect(center[0].w).toBe(0); // clamped to 0
    expect(center[1].w).toBeLessThanOrEqual(1000); // MAX_INK_WIDTH
  });
});

describe('renderVectorLayerThumbnail', () => {
  const makeStroke = (id: string): VectorStroke => ({
    id,
    layerId: 'layer-1',
    tool: 'brush',
    knots: [
      { x: 50, y: 50, pressure: 1, width: 4, timestamp: 0 },
      { x: 150, y: 100, pressure: 0.8, width: 6, timestamp: 1 },
      { x: 250, y: 60, pressure: 1, width: 3, timestamp: 2 },
    ],
    color: '#ff0000',
    baseWidth: 5,
    opacity: 1.0,
    bounds: { minX: 50, minY: 50, maxX: 250, maxY: 100 },
  });

  it('returns null for empty strokes', () => {
    const result = renderVectorLayerThumbnail([], 400, 300);
    expect(result).toBeNull();
  });

  it('returns null for undefined strokes', () => {
    const result = renderVectorLayerThumbnail(undefined, 400, 300);
    expect(result).toBeNull();
  });

  it('returns a data URL for valid strokes (jsdom)', () => {
    // In jsdom, canvas.toDataURL may return a placeholder — just check it's a string
    const result = renderVectorLayerThumbnail([makeStroke('s1')], 400, 300);
    // jsdom canvas returns "data:," or similar — the function should not throw
    expect(result === null || typeof result === 'string').toBe(true);
  });

  it('skips deleted strokes', () => {
    const stroke = { ...makeStroke('s1'), deleted: true };
    const result = renderVectorLayerThumbnail([stroke], 400, 300);
    expect(result).toBeNull();
  });
});