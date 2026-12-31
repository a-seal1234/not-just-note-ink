/**
 * INK-NB-VEC — convertVectorStrokesToOverlay parity tests (goal 2 + 3).
 *
 * Pins the capture path that feeds the Hybrid PDF exporter:
 *  - cap/join forwarding (and backward compat: unset → absent, old files
 *    export byte-identically),
 *  - the SHARED width formula (knot.width preferred, else baseWidth ×
 *    pressure — the same resolveKnotWidth the web bake uses),
 *  - skip rules (eraser/deleted/empty/zero-width) and blend/opacity/color
 *    normalization.
 * Pure logic — identity canvas→PDF mapping keeps the math readable.
 */
import { describe, expect, it } from 'vitest';
import { convertVectorStrokesToOverlay, sanitizeManifestStroke } from '../notebookInkCapture';
import type { CanvasToPdfMapping, StrokeOverlaySource } from '../notebookInkCapture';
import type { VectorKnot, VectorStroke } from '../../types/editor';

const identityMapping: CanvasToPdfMapping = {
  overlayWidth: 800,
  overlayHeight: 600,
  mapPoint: (x, y) => ({ x, y }),
  scaleLength: (px) => px,
};

function makeKnot(x: number, y: number, extra?: Partial<VectorKnot>): VectorKnot {
  return { x, y, pressure: 1, width: 4, timestamp: 0, ...extra };
}

function makeStroke(overrides: Partial<VectorStroke> & { knots: VectorKnot[] }): VectorStroke {
  return {
    vecNum: 1,
    layerId: 'L1',
    visible: true,
    locked: false,
    tool: 'brush',
    curveType: 'catmull-rom',
    closed: false,
    capStyle: 'round',
    joinStyle: 'round',
    transform: [1, 0, 0, 1, 0, 0],
    rev: 0,
    color: '#123456',
    baseWidth: 10,
    opacity: 0.8,
    bounds: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
    ...overrides,
  };
}

describe('convertVectorStrokesToOverlay — cap/join parity', () => {
  it('forwards explicitly-set cap/join styles onto the PDF stroke path', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            knots: [makeKnot(0, 0), makeKnot(10, 0)],
            capStyle: 'square',
            joinStyle: 'round',
          }),
        },
      ],
      identityMapping
    );
    expect(overlay).not.toBeNull();
    expect(overlay!.paths[0].capStyle).toBe('square');
    expect(overlay!.paths[0].joinStyle).toBe('round');
  });

  it('forwards v2 default cap/join styles onto the PDF stroke path', () => {
    const overlay = convertVectorStrokesToOverlay(
      [{ stroke: makeStroke({ knots: [makeKnot(0, 0), makeKnot(10, 0)] }) }],
      identityMapping
    );
    expect(overlay).not.toBeNull();
    expect(overlay!.paths[0].capStyle).toBe('round');
    expect(overlay!.paths[0].joinStyle).toBe('round');
  });
});

describe('convertVectorStrokesToOverlay — shared width formula', () => {
  it('prefers the knot width over baseWidth × pressure', () => {
    const overlay = convertVectorStrokesToOverlay(
      [{ stroke: makeStroke({ knots: [makeKnot(0, 0, { width: 6, pressure: 0.2 })] }) }],
      identityMapping
    );
    expect(overlay!.paths[0].points[0].width).toBe(6);
  });

  it('falls back to baseWidth × pressure when the knot width is zero', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            baseWidth: 8,
            knots: [makeKnot(0, 0, { width: 0, pressure: 0.5 })],
          }),
        },
      ],
      identityMapping
    );
    expect(overlay!.paths[0].points[0].width).toBe(4); // 8 × 0.5
  });

  it('pressure-modulated widths flow through per knot (pressure chain)', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            baseWidth: 10,
            knots: [
              makeKnot(0, 0, { width: 0, pressure: 0.25 }),
              makeKnot(10, 0, { width: 0, pressure: 1 }),
            ],
          }),
        },
      ],
      identityMapping
    );
    const widths = overlay!.paths[0].points.map((p) => p.width);
    expect(widths).toEqual([2.5, 10]);
  });
});

describe('convertVectorStrokesToOverlay — derived (bakedWidths === false) widths', () => {
  it('derives pressure x taper widths instead of knot.width for non-baked strokes', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            baseWidth: 10,
            bakedWidths: false,
            brushOverrides: {
              usePressure: true,
              minSizeFactor: 0.2,
              taper: {
                useIn: true,
                inLength: 10,
                inRatio: 0,
                useOut: false,
                outLength: 0,
                outRatio: 1,
                inOutType: 2,
                startingSharpness: 0.5,
              },
            },
            knots: [
              makeKnot(0, 0, { width: 99, pressure: 0.5 }),
              makeKnot(10, 0, { width: 99, pressure: 1 }),
            ],
          }),
        },
      ],
      identityMapping
    );
    const widths = overlay!.paths[0].points.map((p) => p.width);
    // First knot: p=0.5 -> pressure width 6; taper factor at cum=0 is 0 -> 0.
    expect(widths[0]).toBeCloseTo(0, 6);
    // Second knot: cum=10 >= inLength -> factor 1; p=1 -> pressure width 10.
    expect(widths[1]).toBeCloseTo(10, 6);
  });

  it('keeps baked strokes on knot.width formula unchanged', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            baseWidth: 10,
            bakedWidths: true,
            brushOverrides: {
              taper: { useIn: true, inLength: 10, inRatio: 0, outLength: 0, outRatio: 1, inOutType: 2 },
            },
            knots: [makeKnot(0, 0, { width: 9, pressure: 0.5 })],
          }),
        },
      ],
      identityMapping
    );
    expect(overlay!.paths[0].points[0].width).toBe(9);
  });
});

describe('convertVectorStrokesToOverlay — skip rules & normalization', () => {
  it('skips eraser strokes, deleted strokes, and empty-knot strokes', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        { stroke: makeStroke({ tool: 'eraser', knots: [makeKnot(0, 0)] }) },
        { stroke: makeStroke({ visible: false, knots: [makeKnot(0, 0)] }) },
        { stroke: makeStroke({ knots: [] }) },
      ],
      identityMapping
    );
    expect(overlay).toBeNull();
  });

  it('drops non-finite knots and zero-width-only strokes', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            baseWidth: 0,
            knots: [
              makeKnot(NaN, 0, { width: 0 }),
              makeKnot(0, 0, { width: 0, pressure: 0 }),
            ],
          }),
        },
      ],
      identityMapping
    );
    expect(overlay).toBeNull();
  });

  it('maps multiply blend mode and clamps opacity', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            knots: [makeKnot(0, 0), makeKnot(10, 0)],
            opacity: 1.5,
          }),
          layerBlendMode: 'multiply',
        },
      ],
      identityMapping
    );
    expect(overlay!.paths[0].blend).toBe('multiply');
    expect(overlay!.paths[0].opacity).toBe(1);
  });

  it('falls back to black for a non-string color and omits non-finite opacity', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        {
          stroke: makeStroke({
            knots: [makeKnot(0, 0), makeKnot(10, 0)],
            color: undefined as unknown as string,
            opacity: NaN,
          }),
        },
      ],
      identityMapping
    );
    expect(overlay!.paths[0].color).toBe('#000000');
    expect('opacity' in overlay!.paths[0]).toBe(false);
  });

  it('reports overlay dimensions and maps multiple strokes in order', () => {
    const sources: StrokeOverlaySource[] = [
      { stroke: makeStroke({ vecNum: 1, knots: [makeKnot(0, 0), makeKnot(5, 0)] }) },
      { stroke: makeStroke({ vecNum: 2, knots: [makeKnot(10, 10), makeKnot(20, 10)] }) },
    ];
    const overlay = convertVectorStrokesToOverlay(sources, identityMapping);
    expect(overlay!.width).toBe(800);
    expect(overlay!.height).toBe(600);
    expect(overlay!.paths).toHaveLength(2);
    expect(overlay!.paths[1].points[0]).toEqual({ x: 10, y: 10, width: 4 });
  });


  it('preserves Phase C content refs (brushHash/assetHash/activeMaskHash) + seed when sanitizing manifest strokes', () => {
    const raw = {
      ...makeStroke({ knots: [makeKnot(0, 0), makeKnot(10, 0)] }),
      brushHash: 'a'.repeat(64),
      assetHash: 'b'.repeat(64),
      activeMaskHash: 'c'.repeat(64),
      seed: 42,
    };
    const sanitized = sanitizeManifestStroke(raw);
    expect(sanitized?.brushHash).toBe('a'.repeat(64));
    expect(sanitized?.assetHash).toBe('b'.repeat(64));
    expect(sanitized?.activeMaskHash).toBe('c'.repeat(64));
    expect(sanitized?.seed).toBe(42);
  });

  it('drops empty content hashes from sanitized strokes', () => {
    const raw = {
      ...makeStroke({ knots: [makeKnot(0, 0), makeKnot(10, 0)] }),
      brushHash: '',
      assetHash: '',
      activeMaskHash: '',
    };
    const sanitized = sanitizeManifestStroke(raw);
    expect(sanitized).not.toBeNull();
    expect('brushHash' in sanitized!).toBe(false);
    expect('assetHash' in sanitized!).toBe(false);
    expect('activeMaskHash' in sanitized!).toBe(false);
  });
});