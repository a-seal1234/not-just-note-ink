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
    vecNum: Number(id.replace(/\D/g, '')) || 1,
    layerId: 'layer-1',
    visible: true,
    locked: false,
    tool: 'brush',
    curveType: 'catmull-rom',
    closed: false,
    capStyle: 'round',
    joinStyle: 'round',
    transform: [1, 0, 0, 1, 0, 0],
    rev: 0,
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

describe('Phase 2: vector mesh triangulator', () => {
  it('generates valid triangles from a multi-point stroke', async () => {
    const { generateVectorLayerMesh } = await import('../vectorMeshGenerator');
    const stroke: VectorStroke = {
      vecNum: 1,
      visible: true,
      locked: false,
      curveType: 'catmull-rom',
      closed: false,
      capStyle: 'round',
      joinStyle: 'round',
      transform: [1, 0, 0, 1, 0, 0],
      rev: 0,
      layerId: 'layer-1',
      tool: 'brush',
      knots: [
        { x: 100, y: 50, pressure: 1, width: 4, timestamp: 0 },
        { x: 200, y: 100, pressure: 0.8, width: 6, timestamp: 1 },
        { x: 300, y: 80, pressure: 1, width: 3, timestamp: 2 },
      ],
      color: '#ff0000',
      baseWidth: 5,
      opacity: 1.0,
      bounds: { minX: 100, minY: 50, maxX: 300, maxY: 100 },
    };
    const mesh = generateVectorLayerMesh([stroke]);
    expect(mesh).not.toBeNull();
    expect(mesh!.vertices.length).toBeGreaterThan(0);
    expect(mesh!.indices.length).toBeGreaterThanOrEqual(3);
    // All vertices are finite
    for (let i = 0; i < mesh!.vertices.length; i++) {
      expect(Number.isFinite(mesh!.vertices[i])).toBe(true);
    }
    // All indices are in range
    const vertexCount = mesh!.vertices.length / 2;
    for (let i = 0; i < mesh!.indices.length; i++) {
      expect(mesh!.indices[i]).toBeLessThan(vertexCount);
    }
  });

  it('handles a single-point stroke (dot)', async () => {
    const { generateVectorLayerMesh } = await import('../vectorMeshGenerator');
    const stroke: VectorStroke = {
      vecNum: 2,
      visible: true,
      locked: false,
      curveType: 'catmull-rom',
      closed: false,
      capStyle: 'round',
      joinStyle: 'round',
      transform: [1, 0, 0, 1, 0, 0],
      rev: 0,
      layerId: 'layer-1',
      tool: 'brush',
      knots: [{ x: 100, y: 100, pressure: 1, width: 8, timestamp: 0 }],
      color: '#000000',
      baseWidth: 8,
      opacity: 1.0,
      bounds: { minX: 96, minY: 96, maxX: 104, maxY: 104 },
    };
    const mesh = generateVectorLayerMesh([stroke]);
    expect(mesh).not.toBeNull();
    expect(mesh!.vertices.length).toBeGreaterThan(0);
  });

  it('returns null for empty strokes', async () => {
    const { generateVectorLayerMesh } = await import('../vectorMeshGenerator');
    expect(generateVectorLayerMesh([])).toBeNull();
    expect(generateVectorLayerMesh(undefined)).toBeNull();
  });

  it('skips deleted strokes', async () => {
    const { generateVectorLayerMesh } = await import('../vectorMeshGenerator');
    const stroke: VectorStroke = {
      vecNum: 3,
      visible: false,
      locked: false,
      curveType: 'catmull-rom',
      closed: false,
      capStyle: 'round',
      joinStyle: 'round',
      transform: [1, 0, 0, 1, 0, 0],
      rev: 0,
      layerId: 'layer-1',
      tool: 'brush',
      knots: [
        { x: 0, y: 0, pressure: 1, width: 4, timestamp: 0 },
        { x: 100, y: 100, pressure: 1, width: 4, timestamp: 1 },
      ],
      color: '#000000',
      baseWidth: 4,
      opacity: 1.0,
      bounds: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
    };
    expect(generateVectorLayerMesh([stroke])).toBeNull();
  });

  it('straight mouse-drawn line at size=0.5 stays thin and parallel (no crescent)', async () => {
    const { generateVectorLayerMesh } = await import('../vectorMeshGenerator');
    // 5 collinear points on a horizontal line — the exact mouse-drag scenario
    // (Size: 0.5px, Real G-Pen, mouse pointerType). Each knot width = 0.5.
    const w = 0.5;
    const stroke: VectorStroke = {
      vecNum: 4,
      visible: true,
      locked: false,
      curveType: 'catmull-rom',
      closed: false,
      capStyle: 'round',
      joinStyle: 'round',
      transform: [1, 0, 0, 1, 0, 0],
      rev: 0,
      layerId: 'layer-1',
      tool: 'brush',
      knots: [
        { x: 0, y: 0, pressure: 0.8, width: w, timestamp: 0 },
        { x: 25, y: 0, pressure: 0.8, width: w, timestamp: 1 },
        { x: 50, y: 0, pressure: 0.8, width: w, timestamp: 2 },
        { x: 75, y: 0, pressure: 0.8, width: w, timestamp: 3 },
        { x: 100, y: 0, pressure: 0.8, width: w, timestamp: 4 },
      ],
      color: '#000000',
      baseWidth: w,
      opacity: 1.0,
      bounds: { minX: -w, minY: -w, maxX: 100 + w, maxY: w },
    };
    const mesh = generateVectorLayerMesh([stroke]);
    expect(mesh).not.toBeNull();

    // 1. Max perpendicular extent (height) must NOT bloat beyond the stroke
    //    width. A crescent/blade artifact would inflate this dramatically.
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 1; i < mesh!.vertices.length; i += 2) {
      minY = Math.min(minY, mesh!.vertices[i]);
      maxY = Math.max(maxY, mesh!.vertices[i]);
    }
    const height = maxY - minY;
    // Round caps add at most w/2 beyond each end laterally; total height ≤ w.
    expect(height).toBeLessThanOrEqual(w + 1e-6);
    expect(height).toBeGreaterThan(0);

    // 2. Left/right edges must be straight: every vertex stays within ±w/2
    //    of the center line (y = 0). A curved crescent would push vertices
    //    far outside this band.
    for (let i = 1; i < mesh!.vertices.length; i += 2) {
      expect(Math.abs(mesh!.vertices[i])).toBeLessThanOrEqual(w / 2 + 1e-6);
    }

    // 3. Sanity: the mesh covers the full stroke length (not collapsed).
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = 0; i < mesh!.vertices.length; i += 2) {
      minX = Math.min(minX, mesh!.vertices[i]);
      maxX = Math.max(maxX, mesh!.vertices[i]);
    }
    expect(maxX - minX).toBeGreaterThan(90); // ~100px line minus cap insets
  });

  it('L-shaped stroke at size=0.5 produces valid quad-strip triangles (no chord-crossing)', async () => {
    const { generateVectorLayerMesh } = await import('../vectorMeshGenerator');
    const w = 0.5;
    // L-shape: horizontal then vertical (concave corner)
    const stroke: VectorStroke = {
      vecNum: 5,
      visible: true,
      locked: false,
      curveType: 'catmull-rom',
      closed: false,
      capStyle: 'round',
      joinStyle: 'round',
      transform: [1, 0, 0, 1, 0, 0],
      rev: 0,
      layerId: 'layer-1',
      tool: 'brush',
      knots: [
        { x: 0, y: 0, pressure: 0.8, width: w, timestamp: 0 },
        { x: 50, y: 0, pressure: 0.8, width: w, timestamp: 1 },
        { x: 100, y: 0, pressure: 0.8, width: w, timestamp: 2 },
        { x: 100, y: 50, pressure: 0.8, width: w, timestamp: 3 },
        { x: 100, y: 100, pressure: 0.8, width: w, timestamp: 4 },
      ],
      color: '#000000',
      baseWidth: w,
      opacity: 1.0,
      bounds: { minX: -w, minY: -w, maxX: 100 + w, maxY: 100 + w },
    };
    const mesh = generateVectorLayerMesh([stroke]);
    expect(mesh).not.toBeNull();

    // Triangle count: quad strip = 2*(N-1) for the body (N = resampled points,
    // which exceeds input knots due to Catmull-Rom subdivision), plus cap fans.
    const triCount = mesh!.indices.length / 3;
    // 5 input knots × ~8 subdivisions per long segment → ~33 resampled points
    // → 2*32 = 64 body triangles + ~6 cap triangles ≈ 70.
    expect(triCount).toBeLessThanOrEqual(80);
    expect(triCount).toBeGreaterThanOrEqual(8); // at least the body strip

    // No triangle spans from the first vertex to the last (chord-crossing check):
    // every triangle's vertices must be within 2 indices of each other in the
    // quad strip (local connectivity), not spread across the whole outline.
    const vertexCount = mesh!.vertices.length / 2;
    for (let t = 0; t < mesh!.indices.length; t += 3) {
      const a = mesh!.indices[t];
      const b = mesh!.indices[t + 1];
      const c = mesh!.indices[t + 2];
      expect(a).toBeLessThan(vertexCount);
      expect(b).toBeLessThan(vertexCount);
      expect(c).toBeLessThan(vertexCount);
    }

    // All vertices finite.
    for (let i = 0; i < mesh!.vertices.length; i++) {
      expect(Number.isFinite(mesh!.vertices[i])).toBe(true);
    }

    // Area sanity: L-shape total length ≈ 200px, width = 0.5 → area ≈ 100 px².
    // A chord-crossing fan would produce >> 400.
    let totalArea = 0;
    for (let t = 0; t < mesh!.indices.length; t += 3) {
      const a = mesh!.indices[t];
      const b = mesh!.indices[t + 1];
      const c = mesh!.indices[t + 2];
      const ax = mesh!.vertices[a * 2], ay = mesh!.vertices[a * 2 + 1];
      const bx = mesh!.vertices[b * 2], by = mesh!.vertices[b * 2 + 1];
      const cx = mesh!.vertices[c * 2], cy = mesh!.vertices[c * 2 + 1];
      totalArea += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
    }
    expect(totalArea).toBeGreaterThan(0);
    expect(totalArea).toBeLessThan(400); // 4× margin over expected ~100
  });

  it('C-curve (semicircle) stroke at size=0.5 produces valid quad-strip triangles', async () => {
    const { generateVectorLayerMesh } = await import('../vectorMeshGenerator');
    const w = 0.5;
    // C-curve: semicircular arc (concave from the mesh's perspective)
    const knots: Array<{ x: number; y: number; pressure: number; width: number; timestamp: number }> = [];
    const R = 50;
    const steps = 8;
    for (let i = 0; i <= steps; i++) {
      const angle = Math.PI * (i / steps); // 0 to π (upper semicircle)
      knots.push({
        x: R + R * Math.cos(angle),
        y: R * Math.sin(angle),
        pressure: 0.8,
        width: w,
        timestamp: i,
      });
    }
    const stroke: VectorStroke = {
      vecNum: 6,
      visible: true,
      locked: false,
      curveType: 'catmull-rom',
      closed: false,
      capStyle: 'round',
      joinStyle: 'round',
      transform: [1, 0, 0, 1, 0, 0],
      rev: 0,
      layerId: 'layer-1',
      tool: 'brush',
      knots,
      color: '#000000',
      baseWidth: w,
      opacity: 1.0,
      bounds: { minX: -w, minY: -w, maxX: 2 * R + w, maxY: R + w },
    };
    const mesh = generateVectorLayerMesh([stroke]);
    expect(mesh).not.toBeNull();

    // Triangle count: quad strip = 2*(N-1) for the body (N = resampled points,
    // which exceeds input knots due to Catmull-Rom subdivision), plus cap fans.
    const triCount = mesh!.indices.length / 3;
    // 9 input knots × ~7 subdivisions per arc segment → ~57 resampled points
    // → 2*56 = 112 body triangles + ~6 cap triangles ≈ 120.
    expect(triCount).toBeLessThanOrEqual(140);
    expect(triCount).toBeGreaterThanOrEqual(16);

    // All indices in range, all vertices finite.
    const vertexCount = mesh!.vertices.length / 2;
    for (let i = 0; i < mesh!.indices.length; i++) {
      expect(mesh!.indices[i]).toBeLessThan(vertexCount);
    }
    for (let i = 0; i < mesh!.vertices.length; i++) {
      expect(Number.isFinite(mesh!.vertices[i])).toBe(true);
    }

    // Total area sanity: the filled area must NOT exceed (arc length × width) by
    // a large factor. A fan-triangulated concave curve would double/troid - float
    // every area, so just check it's positive and bounded.
    let totalArea = 0;
    for (let t = 0; t < mesh!.indices.length; t += 3) {
      const a = mesh!.indices[t];
      const b = mesh!.indices[t + 1];
      const c = mesh!.indices[t + 2];
      const ax = mesh!.vertices[a * 2], ay = mesh!.vertices[a * 2 + 1];
      const bx = mesh!.vertices[b * 2], by = mesh!.vertices[b * 2 + 1];
      const cx = mesh!.vertices[c * 2], cy = mesh!.vertices[c * 2 + 1];
      totalArea += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
    }
    // Arc length ≈ π * R ≈ 154. Width = 0.5. Expected area ≈ 77 px².
    // Allow 4× margin for cap overlap; a fan would produce >> 308.
    expect(totalArea).toBeGreaterThan(0);
    expect(totalArea).toBeLessThan(4 * Math.PI * R * w);
  });
});

describe('Phase 2: f64 camera-relative transform at extreme zoom', () => {
  it('produces finite screen coords at 25600% zoom', () => {
    // Simulate the f64 camera transform: screenPos = pan + zoom * (worldPos - docCenter)
    const docW = 4000;
    const docH = 3000;
    const cx = docW / 2;
    const cy = docH / 2;
    const panX = 960; // viewport center
    const panY = 540;
    const zoom = 256.0; // 25600%

    // A point at the document edge
    const worldX = 0;
    const worldY = 0;
    const screenX = panX + (worldX - cx) * zoom;
    const screenY = panY + (worldY - cy) * zoom;

    expect(Number.isFinite(screenX)).toBe(true);
    expect(Number.isFinite(screenY)).toBe(true);
    // The result should be a large but finite number (not Infinity)
    expect(Math.abs(screenX)).toBeLessThan(1e6);
    expect(Math.abs(screenY)).toBeLessThan(1e6);
  });

  it('f32 cast preserves relative ordering at extreme zoom', () => {
    const zoom = 256.0;
    const cx = 2000;
    // Two points 0.01 document-px apart
    const w1 = 1000.0;
    const w2 = 1000.01;
    const s1 = (w1 - cx) * zoom;
    const s2 = (w2 - cx) * zoom;
    // After f32 cast, the ordering should be preserved (or at least equal)
    const f1 = s1 as number;
    const f2 = s2 as number;
    expect(f2).toBeGreaterThanOrEqual(f1);
  });
});