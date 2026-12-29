/**
 * INK-NB-VEC — vectorStrokeGeometry shared-pipeline tests (parity goal 2).
 *
 * Pure-logic tests (no DOM): these helpers are the SINGLE source of truth for
 * variable-width outlines shared by the web bake (vectorLayerRenderer) and the
 * Hybrid PDF exporter (hybridPdfExport), so screen and file must resolve
 * identical geometry. Pins: sanitize/resample, cap styles (round/butt/square),
 * join styles (miter/round), variable width, taper, stabilization, and the
 * shared knot-width formula.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_INK_WIDTH,
  applyTaperToKnots,
  buildStrokeOutline,
  catmullRomResample,
  resolveKnotWidth,
  resolveStrokeCapStyle,
  resolveStrokeJoinStyle,
  round2,
  sanitizeStrokePoints,
  stabilizeVectorPoints,
} from '../vectorStrokeGeometry';
import type { VectorGeometryPoint } from '../vectorStrokeGeometry';
import type { CspTaperSettings, VectorKnot } from '../../types/editor';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const pt = (x: number, y: number, w: number): VectorGeometryPoint => ({ x, y, w });

function makeKnot(x: number, y: number, width: number): VectorKnot {
  return { x, y, pressure: 1, width, timestamp: 0 };
}

function taper(overrides: Partial<CspTaperSettings>): CspTaperSettings {
  return {
    useIn: false,
    inLength: 0,
    inRatio: 1,
    useOut: false,
    outLength: 0,
    outRatio: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// sanitizeStrokePoints
// ---------------------------------------------------------------------------

describe('sanitizeStrokePoints', () => {
  it('drops non-finite points and collapses consecutive duplicates', () => {
    const out = sanitizeStrokePoints([
      { x: NaN, y: 0, width: 2 },
      { x: 0, y: 0, width: 2 },
      { x: 0, y: 0, width: 2 }, // duplicate within 1e-9 → dropped
      { x: 1, y: 1, width: 2 },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ x: 0, y: 0, w: 2 });
    expect(out[1]).toEqual({ x: 1, y: 1, w: 2 });
  });

  it('clamps widths into [0, MAX_INK_WIDTH] and defaults missing width to 1', () => {
    const out = sanitizeStrokePoints([
      { x: 0, y: 0, width: MAX_INK_WIDTH + 500 },
      { x: 1, y: 0 },
      { x: 2, y: 0, width: -5 },
    ]);
    expect(out[0].w).toBe(MAX_INK_WIDTH);
    expect(out[1].w).toBe(1);
    expect(out[2].w).toBe(0);
  });

  it('flips Y when flipYFrom is provided (canvas → PDF bottom-left origin)', () => {
    const out = sanitizeStrokePoints([{ x: 5, y: 10, width: 2 }], 100);
    expect(out[0].y).toBe(90);
  });

  it('keeps Y as-is for canvas-space consumers (no flipYFrom)', () => {
    const out = sanitizeStrokePoints([{ x: 5, y: 10, width: 2 }]);
    expect(out[0].y).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// catmullRomResample
// ---------------------------------------------------------------------------

describe('catmullRomResample', () => {
  it('passes through fewer than 3 points unchanged', () => {
    const two = [pt(0, 0, 2), pt(10, 0, 2)];
    expect(catmullRomResample(two)).toBe(two);
    expect(catmullRomResample([])).toHaveLength(0);
  });

  it('subdivides long segments and preserves endpoints', () => {
    const input = [pt(0, 0, 2), pt(50, 0, 2), pt(100, 0, 2)];
    const out = catmullRomResample(input);
    expect(out.length).toBeGreaterThan(input.length);
    expect(out[0]).toEqual(input[0]);
    expect(out[out.length - 1]).toEqual(input[input.length - 1]);
  });

  it('keeps all points finite (no NaN from the spline evaluation)', () => {
    const input = [pt(0, 0, 4), pt(30, 5, 2), pt(12, 40, 6), pt(60, 30, 3)];
    for (const p of catmullRomResample(input)) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      expect(Number.isFinite(p.w)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// buildStrokeOutline — caps, joins, variable width, determinism
// ---------------------------------------------------------------------------

describe('buildStrokeOutline', () => {
  const flat = [pt(0, 0, 4), pt(10, 0, 4)]; // horizontal, w=4, h=2

  it('returns null for empty input and zero-width taps', () => {
    expect(buildStrokeOutline([])).toBeNull();
    expect(buildStrokeOutline([pt(5, 5, 0)])).toBeNull();
  });

  it('single tap: round → dot, square → square, butt → no ink', () => {
    const round = buildStrokeOutline([pt(5, 5, 4)]);
    const square = buildStrokeOutline([pt(5, 5, 4)], { capStyle: 'square' });
    const butt = buildStrokeOutline([pt(5, 5, 4)], { capStyle: 'butt' });
    expect(round).not.toBeNull();
    expect(round!.length).toBeGreaterThanOrEqual(4);
    expect(square).not.toBeNull();
    expect(square).toHaveLength(4); // rectangle corners
    expect(butt).toBeNull(); // zero-length butt stroke = no ink
  });

  it('butt cap stops at the endpoint; round/square bulge past it', () => {
    const maxX = (outline: ReturnType<typeof buildStrokeOutline>) =>
      Math.max(...outline!.map((p) => p.x));
    const butt = maxX(buildStrokeOutline(flat, { capStyle: 'butt' }));
    const round = maxX(buildStrokeOutline(flat, { capStyle: 'round' }));
    const square = maxX(buildStrokeOutline(flat, { capStyle: 'square' }));
    expect(butt).toBeCloseTo(10, 1); // sides end at the tip
    expect(round).toBeCloseTo(12, 1); // h=2 bulge past the tip
    expect(square).toBeCloseTo(12, 1);
  });

  it('square cap corners differ from the round semicircle sweep', () => {
    const square = buildStrokeOutline(flat, { capStyle: 'square' })!;
    const round = buildStrokeOutline(flat, { capStyle: 'round' })!;
    // Square end cap = two corners at (tip + h along tangent, ±h lateral).
    expect(square.some((p) => Math.abs(p.x - 12) < 1e-9 && Math.abs(p.y - 2) < 1e-9)).toBe(true);
    // Round cap sweeps through (tip + h, 0) instead — no (12, ±2) corner.
    expect(round.some((p) => Math.abs(p.x - 12) < 1e-9 && Math.abs(p.y - 2) < 1e-9)).toBe(false);
    expect(round.some((p) => Math.abs(p.x - 12) < 1e-9 && Math.abs(p.y) < 1e-9)).toBe(true);
  });

  it('round join adds corner-rounding points vs sharp miter on an L stroke', () => {
    const lShape = [pt(0, 0, 4), pt(10, 0, 4), pt(10, 10, 4)];
    const miter = buildStrokeOutline(lShape, { joinStyle: 'miter' })!;
    const round = buildStrokeOutline(lShape, { joinStyle: 'round' })!;
    expect(miter).not.toBeNull();
    expect(round).not.toBeNull();
    expect(round.length).toBeGreaterThan(miter.length);
  });

  it('variable width widens the outline bbox at the wide end only', () => {
    const constant = buildStrokeOutline([pt(0, 0, 4), pt(10, 0, 4)])!;
    const variable = buildStrokeOutline([pt(0, 0, 2), pt(10, 0, 8)])!;
    const heightOf = (o: typeof constant) =>
      Math.max(...o.map((p) => p.y)) - Math.min(...o.map((p) => p.y));
    expect(heightOf(constant)).toBeCloseTo(4, 1);
    expect(heightOf(variable)).toBeCloseTo(8, 1); // wide end dominates
  });

  it('is deterministic — identical input yields byte-identical outlines (parity)', () => {
    const input = [pt(0, 0, 3), pt(20, 5, 5), pt(8, 30, 7), pt(40, 25, 4)];
    const a = JSON.stringify(buildStrokeOutline(input, { capStyle: 'square', joinStyle: 'round' }));
    const b = JSON.stringify(buildStrokeOutline(input, { capStyle: 'square', joinStyle: 'round' }));
    expect(a).toBe(b);
  });

  it('defaults match the historical rendering (round cap, miter join)', () => {
    const dflt = JSON.stringify(buildStrokeOutline(flat));
    const explicit = JSON.stringify(
      buildStrokeOutline(flat, { capStyle: 'round', joinStyle: 'miter' })
    );
    expect(dflt).toBe(explicit);
  });
});

// ---------------------------------------------------------------------------
// resolveKnotWidth — shared width formula (web bake AND PDF export)
// ---------------------------------------------------------------------------

describe('resolveKnotWidth', () => {
  it('prefers an explicit positive knot width', () => {
    expect(resolveKnotWidth({ width: 6, pressure: 0.2 }, 10)).toBe(6);
  });

  it('falls back to baseWidth × pressure when width is missing/zero/negative', () => {
    expect(resolveKnotWidth({ width: 0, pressure: 0.5 }, 10)).toBe(5);
    expect(resolveKnotWidth({ pressure: 0.5 }, 10)).toBe(5);
    expect(resolveKnotWidth({ width: -1, pressure: 1 }, 10)).toBe(10);
  });

  it('defaults pressure to 1 and sanitizes a non-finite baseWidth', () => {
    expect(resolveKnotWidth({}, 10)).toBe(10);
    expect(resolveKnotWidth({ pressure: NaN }, 10)).toBe(10);
    expect(resolveKnotWidth({ pressure: 0.5 }, NaN)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// resolveStrokeCapStyle / resolveStrokeJoinStyle — backward compat defaults
// ---------------------------------------------------------------------------

describe('resolveStrokeCapStyle / resolveStrokeJoinStyle', () => {
  it('defaults unset strokes to round cap / miter join (pre-parity files)', () => {
    expect(resolveStrokeCapStyle({} as Parameters<typeof resolveStrokeCapStyle>[0])).toBe('round');
    expect(resolveStrokeJoinStyle({} as Parameters<typeof resolveStrokeJoinStyle>[0])).toBe('miter');
  });

  it('passes explicit styles through', () => {
    expect(resolveStrokeCapStyle({ capStyle: 'square' })).toBe('square');
    expect(resolveStrokeCapStyle({ capStyle: 'butt' })).toBe('butt');
    expect(resolveStrokeJoinStyle({ joinStyle: 'round' })).toBe('round');
  });
});

// ---------------------------------------------------------------------------
// applyTaperToKnots — head/tail width modulation
// ---------------------------------------------------------------------------

describe('applyTaperToKnots', () => {
  const line = [makeKnot(0, 0, 10), makeKnot(5, 0, 10), makeKnot(10, 0, 10), makeKnot(20, 0, 10)];

  it('returns the input untouched when taper is off or inapplicable', () => {
    expect(applyTaperToKnots(line, undefined)).toBe(line);
    expect(applyTaperToKnots(line, taper({ affectSize: false, useIn: true, inLength: 10 }))).toBe(line);
    expect(applyTaperToKnots(line, taper({}))).toBe(line); // neither useIn nor useOut
    expect(applyTaperToKnots([makeKnot(0, 0, 10)], taper({ useIn: true, inLength: 10 }))).toHaveLength(1);
  });

  it('in-taper scales widths from inRatio at the start up to 1× at inLength', () => {
    const out = applyTaperToKnots(line, taper({ useIn: true, inLength: 10, inRatio: 0.2 }));
    expect(out[0].width).toBeCloseTo(2, 5); // cum=0 → factor 0.2
    expect(out[1].width).toBeCloseTo(6, 5); // cum=5 → factor 0.6
    expect(out[2].width).toBeCloseTo(10, 5); // cum=10 → past inLength
    expect(out[3].width).toBeCloseTo(10, 5);
  });

  it('out-taper scales widths down toward the tail', () => {
    const out = applyTaperToKnots(line, taper({ useOut: true, outLength: 10, outRatio: 0.3 }));
    expect(out[3].width).toBeCloseTo(3, 5); // dEnd=0 → factor 0.3
    expect(out[2].width).toBeCloseTo(10, 5); // dEnd=10 → past outLength
    expect(out[0].width).toBeCloseTo(10, 5);
  });

  it('never mutates the input knots', () => {
    const input = line.map((k) => ({ ...k }));
    applyTaperToKnots(line, taper({ useIn: true, inLength: 10, inRatio: 0.2 }));
    expect(line.map((k) => k.width)).toEqual(input.map((k) => k.width));
  });
});

// ---------------------------------------------------------------------------
// stabilizeVectorPoints — smoothing/stabilization passthrough + smoothing
// ---------------------------------------------------------------------------

describe('stabilizeVectorPoints', () => {
  const pts = [
    { x: 0, y: 0, pressure: 0.5, width: 3 },
    { x: 10, y: 0, pressure: 0.6, width: 4 },
    { x: 20, y: 0, pressure: 0.7, width: 5 },
  ];

  it('passes through when smoothing is off or stabilization is 0', () => {
    expect(stabilizeVectorPoints(pts, false, 50)).toBe(pts);
    expect(stabilizeVectorPoints(pts, true, 0)).toBe(pts);
    const single = [pts[0]];
    expect(stabilizeVectorPoints(single, true, 50)).toBe(single); // <2 points → passthrough
  });

  it('EMA-smooths x/y toward the previous point at strength', () => {
    const out = stabilizeVectorPoints(pts, true, 50); // k = 0.15
    expect(out[0]).toEqual(pts[0]); // first point untouched
    expect(out[1].x).toBeCloseTo(1.5, 5); // 0 + (10-0)*0.15
    expect(out[2].x).toBeCloseTo(1.5 + (20 - 1.5) * 0.15, 5);
  });

  it('rides pressure/width along with the smoothed position', () => {
    const out = stabilizeVectorPoints(pts, true, 50);
    expect(out[1].pressure).toBe(0.6);
    expect(out[1].width).toBe(4);
    expect(out[2].pressure).toBe(0.7);
    expect(out[2].width).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// round2 — compact, "-0"-free output
// ---------------------------------------------------------------------------

describe('round2', () => {
  it('rounds to 2 decimals and normalizes -0 to 0', () => {
    expect(round2(1.2349)).toBe(1.23);
    expect(round2(-0.001)).toBe(0);
    expect(Object.is(round2(-0.001), 0)).toBe(true);
    expect(round2(42)).toBe(42);
  });
});