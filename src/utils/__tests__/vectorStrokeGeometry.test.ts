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
  evaluateCspTaperSizeFactors,
  evaluatePressureWidth,
  evaluateStrokeWidths,
  resolveKnotWidth,
  resolveStrokeCapStyle,
  resolveStrokeJoinStyle,
  round2,
  sanitizeStrokePoints,
  stabilizeVectorPoints,
} from '../vectorStrokeGeometry';
import type { VectorGeometryPoint } from '../vectorStrokeGeometry';
import type { BrushOverrides, CspTaperSettings, VectorKnot, VectorStroke } from '../../types/editor';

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
// ---------------------------------------------------------------------------
// Phase B: derived widths for non-baked (`bakedWidths === false`) strokes
// ---------------------------------------------------------------------------

function makeStroke(
  knots: VectorKnot[],
  opts: { baseWidth?: number; bakedWidths?: boolean; brushOverrides?: BrushOverrides } = {}
): VectorStroke {
  return {
    vecNum: 0,
    layerId: 'l1',
    visible: true,
    locked: false,
    tool: 'brush',
    curveType: 'catmull-rom',
    closed: false,
    color: '#000000',
    baseWidth: opts.baseWidth ?? 10,
    opacity: 1,
    capStyle: 'round',
    joinStyle: 'miter',
    knots,
    transform: [1, 0, 0, 1, 0, 0],
    bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    rev: 0,
    ...(opts.bakedWidths === undefined ? {} : { bakedWidths: opts.bakedWidths }),
    ...(opts.brushOverrides ? { brushOverrides: opts.brushOverrides } : {}),
  };
}

describe('evaluateStrokeWidths — baked legacy parity', () => {
  it('matches resolveKnotWidth per knot for legacy (baked) strokes', () => {
    const stroke = makeStroke(
      [
        { x: 0, y: 0, pressure: 0.2, width: 6 },
        { x: 10, y: 0, pressure: 0.5, width: 0 },
        { x: 20, y: 0, pressure: 1, width: -1 },
        { x: 30, y: 0, pressure: NaN },
      ],
      { baseWidth: 10, bakedWidths: true }
    );
    expect(evaluateStrokeWidths(stroke)).toEqual(
      stroke.knots.map((k) => resolveKnotWidth(k, 10))
    );
    expect(evaluateStrokeWidths(stroke)).toEqual([6, 5, 10, 10]);
  });

  it('treats missing bakedWidths as baked (legacy default true)', () => {
    const stroke = makeStroke([{ x: 0, y: 0, pressure: 0.2, width: 7 }], { baseWidth: 10 });
    expect(evaluateStrokeWidths(stroke)).toEqual([7]);
  });

  it('ignores derived brushOverrides taper on baked strokes', () => {
    const stroke = makeStroke([{ x: 0, y: 0, pressure: 0.2, width: 8 }], {
      baseWidth: 10,
      bakedWidths: true,
      brushOverrides: { taper: taper({ useIn: true, inLength: 10, inRatio: 0.1 }) },
    });
    expect(evaluateStrokeWidths(stroke)).toEqual([8]);
  });

  it('returns [] for an empty knot list', () => {
    expect(evaluateStrokeWidths(makeStroke([]))).toEqual([]);
  });
});

describe('evaluatePressureWidth — mirrors Rust calculate_stroke_width', () => {
  it('returns base when usePressure is false', () => {
    expect(evaluatePressureWidth(0.3, 20, false, 0.1)).toBe(20);
  });

  it('gamma=1 linear: minF + (1-minF) * p', () => {
    // base 10, minF 0.2, p 0.5 -> factor 0.2 + 0.8*0.5 = 0.6 -> width 6
    expect(evaluatePressureWidth(0.5, 10, true, 0.2)).toBeCloseTo(6, 6);
  });

  it('applies the brush pressure curve LUT after gamma', () => {
    const curve: [number, number][] = [
      [0, 0],
      [0.5, 0.8],
      [1, 1],
    ];
    const linear = evaluatePressureWidth(0.5, 10, true, 0, 1.0);
    const curved = evaluatePressureWidth(0.5, 10, true, 0, 1.0, curve);
    expect(linear).toBeCloseTo(5, 6); // (0.5)*10
    expect(curved).toBeGreaterThan(linear); // curve pushes 0.5 -> 0.8
    expect(curved).toBeCloseTo(8, 1);
  });

  it('forces the 0.25px light-pressure contact floor when p > 0.005', () => {
    // Steep curve at p=0.05, minF 0: raw 0.5 already above floor 0.25.
    expect(evaluatePressureWidth(0.05, 10, true, 0)).toBeCloseTo(0.5, 6);
    // A curve pushing mapped to 0 at p=0.01: raw 0 -> lifted to 0.25 floor.
    expect(
      evaluatePressureWidth(0.01, 10, true, 0, 1.0, [[0, 0], [0.01, 0], [1, 1]])
    ).toBeCloseTo(0.25, 6);
  });

  it('caps the floor at base * 2.0 for huge widths', () => {
    expect(evaluatePressureWidth(0.05, 10, true, 0, 1.0, [[0, 0], [0.05, 0], [1, 1]])).toBeLessThanOrEqual(20);
    expect(evaluatePressureWidth(1.0, 10, true, 0.5)).toBeCloseTo(10, 6);
  });

  it('allows p <= 0.005 to taper down to 0.1px', () => {
    expect(evaluatePressureWidth(0.0, 10, true, 0)).toBeCloseTo(0.1, 6);
    expect(evaluatePressureWidth(0.005, 10, true, 0)).toBeCloseTo(0.1, 6);
  });

  it('clamps base to >= 0.1 and caps the contact floor at 2x base', () => {
    // base=0.1; p=0.5, minF=0 -> raw 0.05 lifted to floor 0.25 -> capped at 0.2.
    expect(evaluatePressureWidth(0.5, 0, true, 0)).toBeCloseTo(0.2, 6);
  });
});

describe('evaluateStrokeWidths — derived (bakedWidths === false)', () => {
  it('derives pressure widths at gamma 1 with no re-calibration', () => {
    const stroke = makeStroke(
      [
        { x: 0, y: 0, pressure: 0.25 },
        { x: 10, y: 0, pressure: 0.5 },
        { x: 20, y: 0, pressure: 1 },
      ],
      {
        baseWidth: 10,
        bakedWidths: false,
        brushOverrides: { usePressure: true, minSizeFactor: 0.2 },
      }
    );
    // minF 0.2: p 0.25 -> 0.2+0.8*0.25=0.4 -> 4; p 0.5 -> 6; p 1 -> 10
    const widths = evaluateStrokeWidths(stroke);
    expect(widths[0]).toBeCloseTo(4, 6);
    expect(widths[1]).toBeCloseTo(6, 6);
    expect(widths[2]).toBeCloseTo(10, 6);
  });

  it('returns flat baseWidth when usePressure is false, ignoring pressure', () => {
    const stroke = makeStroke(
      [
        { x: 0, y: 0, pressure: 0.05 },
        { x: 10, y: 0, pressure: 0.9 },
      ],
      { baseWidth: 12, bakedWidths: false, brushOverrides: { usePressure: false } }
    );
    expect(evaluateStrokeWidths(stroke)).toEqual([12, 12]);
  });

  it('applies the CSP taper size factor on top of pressure widths', () => {
    // 20px path along x; inLength 10, inRatio 0.2 -> cum 0 factor 0.2 at start.
    const stroke = makeStroke(
      [
        { x: 0, y: 0, pressure: 1 },
        { x: 5, y: 0, pressure: 1 },
        { x: 10, y: 0, pressure: 1 },
        { x: 20, y: 0, pressure: 1 },
      ],
      {
        baseWidth: 10,
        bakedWidths: false,
        brushOverrides: {
          usePressure: true,
          minSizeFactor: 0.1,
          taper: taper({
            useIn: true,
            inLength: 10,
            inRatio: 0.2,
            inOutType: 2,
            startingSharpness: 1,
            affectSize: true,
            minSizeRatio: 0,
          }),
        },
      }
    );
    const widths = evaluateStrokeWidths(stroke);
    // p=1 -> pressure width 10; start factor = shape_taper_ramp(0, 1) = 0
    expect(widths[0]).toBeCloseTo(0, 6);
    expect(widths[3]).toBeCloseTo(10, 6); // past inLength
  });

  it('uses inOutType 1 (percentage span) and minSizeRatio', () => {
    const t = taper({
      useIn: true,
      inOutType: 1,
      inRatio: 0.5,
      startingSharpness: 0.5,
      minSizeRatio: 0.5,
      affectSize: true,
    });
    // 100px path; inSpan = 100 * 0.5 = 50px. At cum=0: raw 0 -> size 0.5.
    const factors = evaluateCspTaperSizeFactors(
      [
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 100, y: 0 },
      ],
      t
    );
    expect(factors[0]).toBeCloseTo(0.5, 6);
    expect(factors[1]).toBeCloseTo(1, 6);
    expect(factors[2]).toBeCloseTo(1, 6);
  });

  it('scales the out taper length by exit velocity when inOutBySpeed is on', () => {
    const knots = [
      { x: 0, y: 0, velocity: 0 },
      { x: 50, y: 0, velocity: 0 },
      { x: 100, y: 0, velocity: 2 },
    ];
    const baseTaper = taper({
      useOut: true,
      outLength: 20,
      outRatio: 0,
      inOutType: 2,
      endingSharpness: 0.5,
      inOutBySpeed: true,
    });
    const fast = evaluateCspTaperSizeFactors(knots, baseTaper, 2);
    // speedMult = clamp(0.65 + 2*0.85) = 2.2 -> outSpan 44px.
    // At last knot dEnd=0 -> factor 0 (raw shape_ramp(0) = 0)
    expect(fast[2]).toBeCloseTo(0, 6);
    // At x=50 dEnd=50 > 44 -> factor 1
    expect(fast[1]).toBeCloseTo(1, 6);
  });

  it('is inactive when inOutType is 0 or neither useIn/useOut', () => {
    const knots = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ];
    expect(evaluateCspTaperSizeFactors(knots, taper({ inOutType: 0, useIn: true, inLength: 10 }))).toEqual([1, 1]);
    expect(evaluateCspTaperSizeFactors(knots, taper({ inOutType: 2 }))).toEqual([1, 1]);
  });
});
