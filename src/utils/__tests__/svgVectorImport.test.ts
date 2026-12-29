// @vitest-environment jsdom
// SVG parser tests need a real DOM (DOMParser + element traversal); the rest
// of the repo's suite stays in the node environment.
import { describe, expect, it } from 'vitest';
import {
  applyMatrix,
  cumulativeTransform,
  isSvgFile,
  mapSvgStrokesToCanvas,
  mappedStrokeToVectorStroke,
  multiplyMatrices,
  normalizeColor,
  parseSvgLength,
  parseSvgToVectorStrokes,
  parseTransformAttr,
  parseViewBox,
  type SvgGeometrySampler,
} from '../svgVectorImport';

/**
 * jsdom has no SVG geometry API (getTotalLength/getPointAtLength), so tests
 * inject a deterministic fake sampler keyed on `data-len`/`data-x0`/`data-y0`
 * attributes: geometry is a horizontal line starting at (x0, y0) with the
 * given length. The real DOM sampler is browser-only.
 */
const fakeSampler: SvgGeometrySampler = {
  getTotalLength(el) {
    return Number(el.getAttribute('data-len') || '0');
  },
  getPointAtLength(el, dist) {
    const x0 = Number(el.getAttribute('data-x0') || '0');
    const y0 = Number(el.getAttribute('data-y0') || '0');
    return { x: x0 + dist, y: y0 };
  },
};

function svg(body: string, attrs = ''): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${body}</svg>`;
}

describe('isSvgFile', () => {
  it('detects .svg by extension', () => {
    expect(isSvgFile('logo.svg')).toBe(true);
    expect(isSvgFile('LOGO.SVG')).toBe(true);
    expect(isSvgFile('logo.svg.png')).toBe(false);
    expect(isSvgFile('photo.jpg')).toBe(false);
  });

  it('detects image/svg+xml MIME type', () => {
    const file = new File(['<svg/>'], 'art.bin', { type: 'image/svg+xml' });
    expect(isSvgFile(file)).toBe(true);
  });

  it('rejects non-SVG files', () => {
    const file = new File(['x'], 'photo.png', { type: 'image/png' });
    expect(isSvgFile(file)).toBe(false);
  });
});

describe('matrix helpers', () => {
  it('parses translate/scale/rotate/matrix and composes lists', () => {
    expect(parseTransformAttr('translate(10, 20)')).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 10, f: 20 });
    expect(parseTransformAttr('scale(2)')).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
    expect(parseTransformAttr('matrix(1,2,3,4,5,6)')).toEqual({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 });
    // translate ∘ scale: scale applied first → point (1,1) → (2,2) → (12,22)
    const m = parseTransformAttr('translate(10,20) scale(2)');
    expect(applyMatrix(m, { x: 1, y: 1 })).toEqual({ x: 12, y: 22 });
  });

  it('rotate with center keeps the center fixed', () => {
    const m = parseTransformAttr('rotate(90, 10, 10)');
    const p = applyMatrix(m, { x: 10, y: 10 });
    expect(p.x).toBeCloseTo(10, 6);
    expect(p.y).toBeCloseTo(10, 6);
    // (20,10) rotated 90° CCW around (10,10) → (10,20) in SVG coords (y down)
    const q = applyMatrix(m, { x: 20, y: 10 });
    expect(q.x).toBeCloseTo(10, 6);
    expect(q.y).toBeCloseTo(20, 6);
  });

  it('returns identity for null/empty/unknown transforms', () => {
    expect(parseTransformAttr(null)).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(parseTransformAttr('')).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(parseTransformAttr('skewX(20)')).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  });

  it('multiplyMatrices applies m2 first', () => {
    const t = parseTransformAttr('translate(5,0)');
    const s = parseTransformAttr('scale(2)');
    const m = multiplyMatrices(t, s);
    expect(applyMatrix(m, { x: 1, y: 0 })).toEqual({ x: 7, y: 0 });
  });

  it('cumulativeTransform puts ancestors on the left', () => {
    const doc = new DOMParser().parseFromString(
      svg('<g transform="translate(100,0)"><path transform="scale(2)" d="M0 0"/></g>'),
      'image/svg+xml'
    );
    const root = doc.documentElement;
    const path = doc.querySelector('path')!;
    const chain = cumulativeTransform(path, root);
    // scale(2) first → (3,4) → (6,8); then translate → (106,8)
    expect(applyMatrix(chain, { x: 3, y: 4 })).toEqual({ x: 106, y: 8 });
  });
});

describe('parseSvgLength / parseViewBox / normalizeColor', () => {
  it('converts unit lengths to px', () => {
    expect(parseSvgLength('100', 0)).toBe(100);
    expect(parseSvgLength('100px', 0)).toBe(100);
    expect(parseSvgLength('1in', 0)).toBe(96);
    expect(parseSvgLength('25.4mm', 0)).toBeCloseTo(96, 6);
    expect(parseSvgLength('72pt', 0)).toBeCloseTo(96, 6);
  });

  it('percent is unresolvable → NaN; garbage → fallback', () => {
    expect(parseSvgLength('100%', 0)).toBeNaN();
    expect(parseSvgLength('abc', 42)).toBe(42);
    expect(parseSvgLength(null, 7)).toBe(7);
  });

  it('parses viewBox and rejects degenerate boxes', () => {
    expect(parseViewBox('0 0 200 100')).toEqual({ x: 0, y: 0, width: 200, height: 100 });
    expect(parseViewBox('-10,-20, 50 60')).toEqual({ x: -10, y: -20, width: 50, height: 60 });
    expect(parseViewBox('0 0 0 100')).toBeNull();
    expect(parseViewBox('0 0')).toBeNull();
    expect(parseViewBox(null)).toBeNull();
  });

  it('normalizes colors', () => {
    expect(normalizeColor('#abc')).toBe('#aabbcc');
    expect(normalizeColor('#AABBCC')).toBe('#aabbcc');
    expect(normalizeColor('red')).toBe('#ff0000');
    expect(normalizeColor('rgb(255, 0, 0)')).toBe('#ff0000');
    expect(normalizeColor('rgba(0, 128, 255, 0.5)')).toBe('#0080ff');
    expect(normalizeColor('garbage')).toBe('#000000');
  });
});

describe('parseSvgToVectorStrokes', () => {
  it('samples a stroked path with attribute paint', () => {
    const result = parseSvgToVectorStrokes(
      svg('<path data-len="10" d="M0 0 L10 0" stroke="#ff0000" stroke-width="3" fill="none"/>'),
      { sampler: fakeSampler }
    );
    expect(result.strokes).toHaveLength(1);
    const s = result.strokes[0];
    expect(s.color).toBe('#ff0000');
    expect(s.width).toBe(3);
    expect(s.fillColor).toBeNull();
    expect(s.closed).toBe(false);
    // step=2 over length 10 → 6 knots (0,2,4,6,8,10)
    expect(s.points).toHaveLength(6);
    expect(s.points[0]).toEqual({ x: 0, y: 0 });
    expect(s.points[s.points.length - 1]).toEqual({ x: 10, y: 0 });
  });

  it('inherits stroke paint from ancestor <g> and applies its transform', () => {
    const result = parseSvgToVectorStrokes(
      svg('<g transform="translate(50,60)" stroke="blue" stroke-width="2" fill="none">' +
        '<path data-len="4" d="M0 0 L4 0"/></g>'),
      { sampler: fakeSampler }
    );
    expect(result.strokes).toHaveLength(1);
    const s = result.strokes[0];
    expect(s.color).toBe('#0000ff');
    expect(s.width).toBe(2);
    expect(s.points[0]).toEqual({ x: 50, y: 60 });
    expect(s.points[s.points.length - 1]).toEqual({ x: 54, y: 60 });
  });

  it('applies element transform on top of ancestor transform', () => {
    const result = parseSvgToVectorStrokes(
      svg('<g transform="translate(10,0)"><path data-len="4" transform="scale(2)" d="M0 0 L4 0" stroke="black" fill="none"/></g>'),
      { sampler: fakeSampler }
    );
    const s = result.strokes[0];
    // local (2,0) → scale(2) → (4,0) → translate → (14,0)
    expect(s.points[1]).toEqual({ x: 14, y: 0 });
  });

  it('marks closed shapes (Z-suffix path, polygon) and keeps polylines open', () => {
    const result = parseSvgToVectorStrokes(
      svg(
        '<path data-len="10" d="M0 0 L10 0 Z" stroke="black" fill="none"/>' +
          '<polygon data-len="10" points="0,0 10,0 10,10" stroke="black" fill="none"/>' +
          '<polyline data-len="10" points="0,0 10,0" stroke="black" fill="none"/>'
      ),
      { sampler: fakeSampler }
    );
    expect(result.strokes.map((s) => s.closed)).toEqual([true, true, false]);
  });

  it('skips fill="none" stroke="none" and zero-length geometry', () => {
    const result = parseSvgToVectorStrokes(
      svg(
        '<path data-len="10" d="M0 0" stroke="none" fill="none"/>' +
          '<path data-len="0" d="M0 0" stroke="red" fill="none"/>'
      ),
      { sampler: fakeSampler }
    );
    expect(result.strokes).toHaveLength(0);
    expect(result.skipped).toBe(2);
  });

  it('skips display:none subtrees', () => {
    const result = parseSvgToVectorStrokes(
      svg('<g display="none"><path data-len="10" d="M0 0" stroke="red" fill="none"/></g>'),
      { sampler: fakeSampler }
    );
    expect(result.strokes).toHaveLength(0);
  });

  it('imports fill-only shapes with fillColor and default black fill', () => {
    const result = parseSvgToVectorStrokes(
      svg('<rect data-len="40" x="0" y="0" width="10" height="10" fill="#00ff00" stroke="none"/>'),
      { sampler: fakeSampler }
    );
    expect(result.strokes).toHaveLength(1);
    const s = result.strokes[0];
    expect(s.fillColor).toBe('#00ff00');
    expect(s.color).toBe('#00ff00');
    expect(s.closed).toBe(true);
  });

  it('bare path (no paint attrs) gets the SVG-initial black fill', () => {
    const result = parseSvgToVectorStrokes(svg('<path data-len="8" d="M0 0 L8 0"/>'), {
      sampler: fakeSampler,
    });
    expect(result.strokes).toHaveLength(1);
    expect(result.strokes[0].fillColor).toBe('#000000');
  });

  it('resolves url(#gradient) stroke to the first stop color', () => {
    const result = parseSvgToVectorStrokes(
      svg(
        '<defs><linearGradient id="g1"><stop stop-color="#123456"/><stop stop-color="#654321"/></linearGradient></defs>' +
          '<path data-len="6" d="M0 0 L6 0" stroke="url(#g1)" fill="none"/>'
      ),
      { sampler: fakeSampler }
    );
    expect(result.strokes[0].color).toBe('#123456');
  });

  it('honors stroke-opacity', () => {
    const result = parseSvgToVectorStrokes(
      svg('<path data-len="4" d="M0 0" stroke="red" stroke-opacity="0.5" fill="none"/>'),
      { sampler: fakeSampler }
    );
    expect(result.strokes[0].opacity).toBe(0.5);
  });

  it('caps stroke count at maxStrokes', () => {
    const body = Array.from({ length: 5 }, () => `<path data-len="2" d="M0 0" stroke="red" fill="none"/>`).join('');
    const result = parseSvgToVectorStrokes(svg(body), { sampler: fakeSampler, maxStrokes: 3 });
    expect(result.strokes).toHaveLength(3);
    expect(result.skipped).toBeGreaterThan(0);
  });

  it('respects sampleStep and maxKnotsPerStroke', () => {
    const result = parseSvgToVectorStrokes(
      svg('<path data-len="100" d="M0 0 L100 0" stroke="red" fill="none"/>'),
      { sampler: fakeSampler, sampleStep: 10 }
    );
    // 100/10 → 11 knots
    expect(result.strokes[0].points).toHaveLength(11);

    const capped = parseSvgToVectorStrokes(
      svg('<path data-len="1000" d="M0 0 L1000 0" stroke="red" fill="none"/>'),
      { sampler: fakeSampler, sampleStep: 1, maxKnotsPerStroke: 50 }
    );
    expect(capped.strokes[0].points.length).toBeLessThanOrEqual(51);
  });

  it('reads viewBox and intrinsic size (mm units, % fallback)', () => {
    const withBox = parseSvgToVectorStrokes(svg('', 'viewBox="0 0 200 100" width="200mm" height="100mm"'), {
      sampler: fakeSampler,
    });
    expect(withBox.viewBox).toEqual({ x: 0, y: 0, width: 200, height: 100 });
    expect(withBox.width).toBeCloseTo(200 * (96 / 25.4), 6);
    expect(withBox.height).toBeCloseTo(100 * (96 / 25.4), 6);

    const pct = parseSvgToVectorStrokes(svg('', 'viewBox="5 5 80 40" width="100%" height="100%"'), {
      sampler: fakeSampler,
    });
    // % unresolvable → fall back to viewBox size
    expect(pct.width).toBe(80);
    expect(pct.height).toBe(40);

    const bare = parseSvgToVectorStrokes(svg(''), { sampler: fakeSampler });
    expect(bare.width).toBe(300);
    expect(bare.height).toBe(150);
  });

  it('returns empty for non-SVG roots and malformed input', () => {
    const html = parseSvgToVectorStrokes('<html><body><path d="M0 0"/></body></html>', {
      sampler: fakeSampler,
    });
    expect(html.strokes).toHaveLength(0);
    const garbage = parseSvgToVectorStrokes('not xml at all <<<', { sampler: fakeSampler });
    expect(garbage.strokes).toHaveLength(0);
  });
});

describe('mapSvgStrokesToCanvas', () => {
  it('contain-fits and centers, scaling widths', () => {
    const parsed = parseSvgToVectorStrokes(
      svg('<path data-len="100" d="M0 0 L100 0" stroke="red" stroke-width="2" fill="none"/>', 'viewBox="0 0 100 50"'),
      { sampler: fakeSampler, sampleStep: 100 }
    );
    const mapping = mapSvgStrokesToCanvas(parsed, { width: 400, height: 400 }, { margin: 0 });
    // contain: scale = min(400/100, 400/50) = 4
    expect(mapping.scale).toBe(4);
    // centered vertically: offsetY = (400 - 50*4)/2 = 100
    expect(mapping.offsetY).toBe(100);
    expect(mapping.offsetX).toBe(0);
    const s = mapping.strokes[0];
    expect(s.width).toBe(8); // 2 * 4
    expect(s.points[0]).toEqual({ x: 0, y: 100 });
    expect(s.points[1]).toEqual({ x: 400, y: 100 });
  });

  it('applies margin and viewBox offset', () => {
    const parsed = parseSvgToVectorStrokes(
      svg('<path data-len="10" data-x0="10" data-y0="10" d="M10 10 L20 10" stroke="red" fill="none"/>', 'viewBox="10 10 10 10"'),
      { sampler: fakeSampler, sampleStep: 10 }
    );
    const mapping = mapSvgStrokesToCanvas(parsed, { width: 200, height: 200 }, { margin: 0.1 });
    // avail = 200*0.8 = 160 → scale 16
    expect(mapping.scale).toBe(16);
    // offsetX = (200 - 10*16)/2 - 10*16 = 20 - 160 = -140
    expect(mapping.offsetX).toBe(-140);
    // point (10,10) → (10*16 - 140, ...) = (20, 20)
    expect(mapping.strokes[0].points[0]).toEqual({ x: 20, y: 20 });
  });

  it('returns empty mapping for degenerate boxes', () => {
    const mapping = mapSvgStrokesToCanvas(
      { strokes: [], skipped: 0, viewBox: { x: 0, y: 0, width: 0, height: 0 }, width: 0, height: 0 },
      { width: 100, height: 100 }
    );
    expect(mapping.strokes).toHaveLength(0);
  });
});

describe('mappedStrokeToVectorStroke', () => {
  it('builds knots, bounds, and paint passthrough', () => {
    const mapped = {
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 20 },
      ],
      closed: true,
      color: '#ff0000',
      width: 4,
      fillColor: '#00ff00',
      opacity: 0.75,
    };
    const stroke = mappedStrokeToVectorStroke(mapped, 'layer-1', 2, 1000);
    expect(stroke.tool).toBe('brush');
    expect(stroke.layerId).toBe('layer-1');
    expect(stroke.closed).toBe(true);
    expect(stroke.color).toBe('#ff0000');
    expect(stroke.fillColor).toBe('#00ff00');
    expect(stroke.baseWidth).toBe(4);
    expect(stroke.opacity).toBe(0.75);
    expect(stroke.knots).toHaveLength(3);
    expect(stroke.knots.every((k) => k.pressure === 1 && k.width === 4)).toBe(true);
    expect(stroke.bounds).toEqual({ minX: 0, minY: 0, maxX: 10, maxY: 20 });
    expect(stroke.vecNum).toBe(0);
    expect(stroke.visible).toBe(true);
  });
});