/**
 * SVG → vector-stroke import (INK-NB-VEC follow-up).
 *
 * Converts an SVG document's stroked/filled geometry into the app's
 * `VectorStroke`-ready point data so imported artwork lands on a Vector
 * layer as editable ink (instead of being rasterized like bitmap images).
 *
 * Strategy:
 *  - Parse with DOMParser (image/svg+xml).
 *  - Sample every geometry element (path/line/polyline/polygon/circle/
 *    ellipse/rect) via the SVG geometry API (getTotalLength /
 *    getPointAtLength) through an injectable `SvgGeometrySampler` — the
 *    default sampler attaches the parsed root to a hidden host element so
 *    the geometry APIs work across browsers; tests inject a fake sampler
 *    (jsdom has no SVG geometry implementation).
 *  - Accumulate `transform` attributes from the element up to the root so
 *    points land in root user space (viewBox space).
 *  - Resolve stroke/fill paints (attribute + ancestor inheritance,
 *    `url(#gradient)` → first stop color, `none` → skipped).
 *
 * Known MVP limitations (documented, deliberate):
 *  - `<text>`, `<use>`, `<image>`, masks/filters/clips are not converted.
 *  - Gradient/pattern paints resolve to their first stop color (solid).
 *  - `skewX`/`skewY` transforms are ignored (matrix/translate/scale/rotate
 *    are supported).
 */

import type { VectorStroke, VectorKnot } from '../types/editor';

export interface SvgPoint {
  x: number;
  y: number;
}

/** One sampled SVG shape, in root user space (viewBox space). */
export interface ParsedSvgStroke {
  points: SvgPoint[];
  closed: boolean;
  /** Stroke paint color (#rrggbb). */
  color: string;
  /** Stroke width in user units. */
  width: number;
  /** Fill paint color when the shape is filled, else null. */
  fillColor: string | null;
  /** stroke-opacity (0..1). */
  opacity: number;
}

export interface SvgImportParseResult {
  strokes: ParsedSvgStroke[];
  /** Elements skipped (no paint, zero length, unsupported, over caps). */
  skipped: number;
  viewBox: { x: number; y: number; width: number; height: number } | null;
  /** Intrinsic size in user units (width/height attrs, viewBox fallback). */
  width: number;
  height: number;
}

/**
 * Geometry sampler abstraction — the default implementation queries the
 * browser's SVG geometry API; tests inject a deterministic fake.
 */
export interface SvgGeometrySampler {
  /** Prepare the parsed root for geometry queries (default: hidden attach). */
  prepare?(root: SVGSVGElement): void;
  getTotalLength(el: Element): number;
  getPointAtLength(el: Element, distance: number): SvgPoint | null;
  /** Tear down anything `prepare` set up. */
  release?(): void;
}

export interface ParseSvgOptions {
  sampler?: SvgGeometrySampler;
  /** Sampling step in user units (default 2). */
  sampleStep?: number;
  /** Max knots per stroke (default 1200). */
  maxKnotsPerStroke?: number;
  /** Max strokes imported (default 5000). */
  maxStrokes?: number;
}

const SHAPE_TAGS = new Set([
  'path',
  'line',
  'polyline',
  'polygon',
  'circle',
  'ellipse',
  'rect',
]);

const CLOSED_BY_DEFINITION = new Set(['polygon', 'circle', 'ellipse', 'rect']);

/** px-per-unit table for SVG length attributes (CSS px is the user unit). */
const LENGTH_UNITS: Record<string, number> = {
  px: 1,
  pt: 96 / 72,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 40 / 2.54,
};

export function isSvgFile(fileOrName: File | string): boolean {
  const name = typeof fileOrName === 'string' ? fileOrName : fileOrName.name;
  if (/\.svg$/i.test(name)) return true;
  if (typeof fileOrName !== 'string') {
    const type = (fileOrName.type || '').toLowerCase();
    if (type === 'image/svg+xml') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 2D affine matrices (a b c d e f), SVG transform order.
// ---------------------------------------------------------------------------

export interface SvgMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export const IDENTITY_MATRIX: SvgMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** Multiply m1 * m2 (m2 applied first to the point). */
export function multiplyMatrices(m1: SvgMatrix, m2: SvgMatrix): SvgMatrix {
  return {
    a: m1.a * m2.a + m1.c * m2.b,
    b: m1.b * m2.a + m1.d * m2.b,
    c: m1.a * m2.c + m1.c * m2.d,
    d: m1.b * m2.c + m1.d * m2.d,
    e: m1.a * m2.e + m1.c * m2.f + m1.e,
    f: m1.b * m2.e + m1.d * m2.f + m1.f,
  };
}

export function applyMatrix(m: SvgMatrix, p: SvgPoint): SvgPoint {
  return { x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f };
}

function parseNumberList(raw: string): number[] {
  // Extract every signed number — handles compact negatives like
  // `translate(10-20)` (the `-` starts the next negative operand) instead of
  // splitting on whitespace/commas only.
  const matches = raw.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (!matches) return [];
  return matches.map((s) => Number(s)).filter((n) => Number.isFinite(n));
}

/**
 * Parse an SVG `transform` attribute into a single matrix. Supports
 * matrix(), translate(), scale(), rotate() (with optional center). Unknown
 * functions (skewX/skewY) are ignored per the MVP limitation note.
 */
export function parseTransformAttr(raw: string | null): SvgMatrix {
  if (!raw) return { ...IDENTITY_MATRIX };
  let result: SvgMatrix = { ...IDENTITY_MATRIX };
  const fnRe = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(raw)) !== null) {
    const fn = match[1].toLowerCase();
    const args = parseNumberList(match[2]);
    let m: SvgMatrix | null = null;
    if (fn === 'matrix' && args.length >= 6) {
      m = { a: args[0], b: args[1], c: args[2], d: args[3], e: args[4], f: args[5] };
    } else if (fn === 'translate') {
      m = { ...IDENTITY_MATRIX, e: args[0] || 0, f: args[1] || 0 };
    } else if (fn === 'scale') {
      const sx = args[0] ?? 1;
      const sy = args[1] ?? sx;
      m = { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
    } else if (fn === 'rotate' && args.length >= 1) {
      const rad = (args[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rot: SvgMatrix = { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 };
      if (args.length >= 3) {
        // rotate(angle, cx, cy)
        const cx = args[1];
        const cy = args[2];
        const tx: SvgMatrix = { ...IDENTITY_MATRIX, e: cx, f: cy };
        const txInv: SvgMatrix = { ...IDENTITY_MATRIX, e: -cx, f: -cy };
        m = multiplyMatrices(tx, multiplyMatrices(rot, txInv));
      } else {
        m = rot;
      }
    }
    if (m) result = multiplyMatrices(result, m);
  }
  return result;
}

/**
 * Cumulative transform from an element up to (exclusive) the root <svg>:
 * C = T_rootmost … * T_parent * T_element, so applyMatrix(C, localPoint)
 * yields root user-space coordinates.
 */
export function cumulativeTransform(el: Element, root: Element): SvgMatrix {
  let chain: SvgMatrix = { ...IDENTITY_MATRIX };
  let cur: Element | null = el;
  while (cur && cur !== root) {
    const t = parseTransformAttr(cur.getAttribute('transform'));
    // Ancestors wrap the element: pre-multiply (ancestor on the left).
    chain = multiplyMatrices(t, chain);
    cur = cur.parentElement;
  }
  return chain;
}

// ---------------------------------------------------------------------------
// Length / viewBox parsing
// ---------------------------------------------------------------------------

export function parseSvgLength(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const m = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z%]*)$/);
  if (!m) return fallback;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return fallback;
  const unit = (m[2] || 'px').toLowerCase();
  if (unit === '%' || unit === '') return unit === '%' ? NaN : value; // % unresolvable without viewport
  const perUnit = LENGTH_UNITS[unit];
  return perUnit !== undefined ? value * perUnit : value;
}

export function parseViewBox(raw: string | null): { x: number; y: number; width: number; height: number } | null {
  if (!raw) return null;
  const nums = parseNumberList(raw);
  if (nums.length < 4) return null;
  const [x, y, width, height] = nums;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

// ---------------------------------------------------------------------------
// Paint resolution
// ---------------------------------------------------------------------------

function resolveUrlPaint(doc: Document, paint: string): string | null {
  // url(#gradientId) → first stop color (solid approximation).
  const m = paint.match(/url\(\s*['"]?#([^'")]+)['"]?\s*\)/i);
  if (!m) return null;
  const grad = doc.getElementById(m[1]);
  if (!grad) return null;
  const stops = grad.querySelectorAll('stop');
  for (const stop of Array.from(stops)) {
    const attrColor = stop.getAttribute('stop-color');
    if (attrColor && attrColor !== 'inherit') return normalizeColor(attrColor);
    const styleColor = (stop.getAttribute('style') || '').match(/stop-color\s*:\s*([^;]+)/i);
    if (styleColor) return normalizeColor(styleColor[1].trim());
  }
  return null;
}

const NAMED_COLORS: Record<string, string> = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  gray: '#808080',
  grey: '#808080',
  orange: '#ffa500',
  purple: '#800080',
  pink: '#ffc0cb',
  brown: '#a52a2a',
  cyan: '#00ffff',
  magenta: '#ff00ff',
  silver: '#c0c0c0',
  gold: '#ffd700',
};

export function normalizeColor(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (NAMED_COLORS[v]) return NAMED_COLORS[v];
  if (v.startsWith('#')) {
    if (/^#[0-9a-f]{3}$/.test(v)) {
      return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
    }
    if (/^#[0-9a-f]{6}$/.test(v)) return v;
    if (/^#[0-9a-f]{8}$/.test(v)) return v.slice(0, 7);
    return '#000000';
  }
  const rgb = v.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/);
  if (rgb) {
    const toHex = (s: string) => Math.max(0, Math.min(255, Math.round(Number(s)))).toString(16).padStart(2, '0');
    return `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}`;
  }
  return '#000000';
}

/**
 * Read one CSS property from an inline `style` attribute with an EXEXACT
 * property-name match (a plain substring regex would let `opacity` match
 * `fill-opacity` / `stroke-opacity`). Returns null when absent.
 */
function readStyleProperty(style: string | null, prop: string): string | null {
  if (!style) return null;
  const target = prop.toLowerCase();
  for (const decl of style.split(';')) {
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    const name = decl.slice(0, idx).trim().toLowerCase();
    if (name === target) {
      const value = decl.slice(idx + 1).trim();
      if (value !== '') return value;
    }
  }
  return null;
}

/**
 * Resolve a presentation attribute (stroke/fill/stroke-width/stroke-opacity)
 * with SVG inheritance: inline `style` → element attribute → nearest ancestor
 * → default. The inline style wins over the presentation attribute (CSS
 * cascade); `"inherit"` never stops the walk — it defers to the ancestor
 * chain (a bare `Number('inherit')` would otherwise collapse opacity to 0).
 * The walk STOPS at the SVG root: presentation inheritance never crosses into
 * the host document (the sampler attaches the parsed root inside a hidden host
 * div whose styles must not leak in).
 */
function inheritAttr(el: Element, attr: string, root: Element): string | null {
  let cur: Element | null = el;
  while (cur) {
    // Inline style takes precedence over presentation attributes.
    const styleValue = readStyleProperty(cur.getAttribute('style'), attr);
    if (styleValue !== null && styleValue !== 'inherit') return styleValue;
    const v = cur.getAttribute(attr);
    if (v !== null && v.trim() !== '' && v.trim() !== 'inherit') return v.trim();
    // `inherit` (either source) → keep walking up the chain.
    if (cur === root) break;
    cur = cur.parentElement;
  }
  return null;
}

function isNonePaint(v: string | null): boolean {
  if (v === null) return false;
  const s = v.trim().toLowerCase();
  return s === 'none' || s === 'transparent';
}

// ---------------------------------------------------------------------------
// Main parse
// ---------------------------------------------------------------------------

/** Default sampler: attaches the parsed root to a hidden host so the SVG
 * geometry API works in every browser (some require document attachment). */
export function createDomSampler(): SvgGeometrySampler {
  let host: HTMLElement | null = null;
  return {
    prepare(root) {
      if (typeof document === 'undefined') return;
      host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText =
        'position:fixed;left:-10000px;top:0;width:10px;height:10px;overflow:hidden;visibility:hidden;pointer-events:none;';
      host.appendChild(root);
      document.body.appendChild(host);
    },
    getTotalLength(el) {
      const g = el as SVGGeometryElement;
      try {
        return typeof g.getTotalLength === 'function' ? g.getTotalLength() : 0;
      } catch {
        return 0;
      }
    },
    getPointAtLength(el, distance) {
      const g = el as SVGGeometryElement;
      try {
        const p = g.getPointAtLength(distance);
        return { x: p.x, y: p.y };
      } catch {
        return null;
      }
    },
    release() {
      host?.remove();
      host = null;
    },
  };
}

function pathIsClosed(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (CLOSED_BY_DEFINITION.has(tag)) return true;
  if (tag === 'path') {
    const d = (el.getAttribute('d') || '').trim();
    return /[zZ]\s*$/.test(d);
  }
  return false;
}

/**
 * Containers whose children are DEFINITIONS / clips / masks — never rendered
 * directly. Shapes inside them (defs, clipPath, mask, symbol, pattern, marker)
 * must NOT be imported as visible ink (they would land as solid black fills).
 */
const NON_RENDERING_CONTAINERS = new Set([
  'defs',
  'clippath',
  'mask',
  'symbol',
  'pattern',
  'marker',
]);

function isInsideNonRenderingContainer(el: Element): boolean {
  let cur: Element | null = el.parentElement;
  while (cur) {
    if (NON_RENDERING_CONTAINERS.has(cur.tagName.toLowerCase())) return true;
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Uniform scale factor of a 2D linear map: sqrt(|det|) — the geometric mean of
 * the singular values. Used to scale stroke widths and sampling steps from
 * local user units into root (viewBox) user units. Degenerate matrices → 1.
 */
function matrixAvgScale(m: SvgMatrix): number {
  const det = m.a * m.d - m.b * m.c;
  const s = Math.sqrt(Math.abs(det));
  return Number.isFinite(s) && s > 0 ? s : 1;
}

export function parseSvgToVectorStrokes(svgText: string, opts: ParseSvgOptions = {}): SvgImportParseResult {
  const sampleStep = opts.sampleStep ?? 2;
  const maxKnotsPerStroke = opts.maxKnotsPerStroke ?? 1200;
  const maxStrokes = opts.maxStrokes ?? 5000;
  const sampler = opts.sampler ?? createDomSampler();

  const empty: SvgImportParseResult = { strokes: [], skipped: 0, viewBox: null, width: 300, height: 150 };

  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (doc.querySelector('parsererror')) return empty;
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg') return empty;

  const viewBox = parseViewBox(root.getAttribute('viewBox'));
  let width = parseSvgLength(root.getAttribute('width'), NaN);
  let height = parseSvgLength(root.getAttribute('height'), NaN);
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    width = viewBox ? viewBox.width : 300;
    height = viewBox ? viewBox.height : 150;
  }

  const shapes = Array.from(root.querySelectorAll('*')).filter(
    (el) => SHAPE_TAGS.has(el.tagName.toLowerCase()) && !isInsideNonRenderingContainer(el)
  );

  const strokes: ParsedSvgStroke[] = [];
  let skipped = 0;

  sampler.prepare?.(root as unknown as SVGSVGElement);
  try {
    for (const el of shapes) {
      if (strokes.length >= maxStrokes) {
        skipped += shapes.length - shapes.indexOf(el);
        break;
      }
      // Hidden elements are not drawn.
      const display = inheritAttr(el, 'display', root);
      const visibility = inheritAttr(el, 'visibility', root);
      if (display === 'none' || (visibility && visibility !== 'visible')) {
        skipped++;
        continue;
      }

      // SVG initial values: stroke=none, fill=black (presentation attributes
      // inherit from ancestors; inheritAttr already walks the chain).
      const strokePaint = inheritAttr(el, 'stroke', root) ?? 'none';
      const fillPaint = inheritAttr(el, 'fill', root) ?? 'black';
      const hasStroke = !isNonePaint(strokePaint);
      const hasFill = !isNonePaint(fillPaint);
      if (!hasStroke && !hasFill) {
        skipped++; // explicitly fill="none" stroke="none" → nothing drawn
        continue;
      }

      const matrix = cumulativeTransform(el, root);
      // Root-user-space scale of the accumulated transform: stroke widths and
      // the sampling step are specified in LOCAL user units but the artwork
      // lands in ROOT (viewBox) space — both must scale with it.
      const avgScale = matrixAvgScale(matrix);

      const total = sampler.getTotalLength(el);
      if (!Number.isFinite(total) || total <= 0) {
        skipped++;
        continue;
      }

      // Sampling step is a ROOT-space target (user units); convert it to the
      // local step by dividing by the transform scale so post-transform
      // spacing stays ~sampleStep regardless of zoom.
      const localStep = Math.max(sampleStep / avgScale, total / maxKnotsPerStroke);
      const steps = Math.max(1, Math.ceil(total / localStep));
      const localPoints: SvgPoint[] = [];
      for (let i = 0; i <= steps; i++) {
        const d = (total * i) / steps;
        const p = sampler.getPointAtLength(el, d);
        if (!p) {
          localPoints.length = 0;
          break;
        }
        localPoints.push(p);
      }
      if (localPoints.length < 2) {
        skipped++;
        continue;
      }

      const points = localPoints.map((p) => applyMatrix(matrix, p));

      const strokeWidthRaw = inheritAttr(el, 'stroke-width', root);
      const strokeWidth = (strokeWidthRaw ? parseSvgLength(strokeWidthRaw, 1) : 1) * avgScale;
      const opacityRaw = inheritAttr(el, 'stroke-opacity', root) ?? inheritAttr(el, 'opacity', root);
      const opacity = opacityRaw !== null && opacityRaw !== undefined ? Math.max(0, Math.min(1, Number(opacityRaw) || 0)) : 1;

      let color = '#000000';
      if (hasStroke) {
        const urlColor = strokePaint.trim().startsWith('url(') ? resolveUrlPaint(doc, strokePaint) : null;
        color = urlColor ?? normalizeColor(strokePaint);
      }
      let fillColor: string | null = null;
      if (hasFill) {
        const urlColor = fillPaint.trim().startsWith('url(') ? resolveUrlPaint(doc, fillPaint) : null;
        fillColor = urlColor ?? normalizeColor(fillPaint);
      }

      strokes.push({
        points,
        closed: pathIsClosed(el),
        color: hasStroke ? color : (fillColor ?? '#000000'),
        width: Math.max(0.1, Number.isFinite(strokeWidth) ? strokeWidth : 1),
        fillColor,
        opacity: Number.isFinite(opacity) ? opacity : 1,
      });
    }
  } finally {
    sampler.release?.();
  }

  return { strokes, skipped, viewBox, width, height };
}

// ---------------------------------------------------------------------------
// Canvas mapping
// ---------------------------------------------------------------------------

export interface MappedSvgStroke extends ParsedSvgStroke {
  /** Points already mapped into canvas pixels. */
}

export interface SvgCanvasMapping {
  strokes: MappedSvgStroke[];
  scale: number;
  offsetX: number;
  offsetY: number;
}

/**
 * Contain-fit the SVG's user-space box into the canvas (centered, with a
 * margin), scaling stroke widths with the same factor.
 */
export function mapSvgStrokesToCanvas(
  parsed: SvgImportParseResult,
  canvas: { width: number; height: number },
  opts: { margin?: number } = {}
): SvgCanvasMapping {
  const box = parsed.viewBox ?? { x: 0, y: 0, width: parsed.width, height: parsed.height };
  if (box.width <= 0 || box.height <= 0 || canvas.width <= 0 || canvas.height <= 0) {
    return { strokes: [], scale: 1, offsetX: 0, offsetY: 0 };
  }
  const margin = opts.margin ?? 0.05;
  const availW = canvas.width * (1 - 2 * margin);
  const availH = canvas.height * (1 - 2 * margin);
  const scale = Math.min(availW / box.width, availH / box.height);
  const offsetX = (canvas.width - box.width * scale) / 2 - box.x * scale;
  const offsetY = (canvas.height - box.height * scale) / 2 - box.y * scale;
  const strokes = parsed.strokes.map((s) => ({
    ...s,
    points: s.points.map((p) => ({ x: p.x * scale + offsetX, y: p.y * scale + offsetY })),
    width: Math.max(0.5, s.width * scale),
  }));
  return { strokes, scale, offsetX, offsetY };
}

/** Build an app `VectorStroke` from a mapped SVG stroke. */
export function mappedStrokeToVectorStroke(
  s: MappedSvgStroke,
  layerId: string,
  index: number,
  now: number = Date.now()
): VectorStroke {
  const knots: VectorKnot[] = s.points.map((p, i) => ({
    x: p.x,
    y: p.y,
    pressure: 1,
    width: s.width,
    timestamp: now + index * 100000 + i,
  }));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const k of knots) {
    if (k.x < minX) minX = k.x;
    if (k.y < minY) minY = k.y;
    if (k.x > maxX) maxX = k.x;
    if (k.y > maxY) maxY = k.y;
  }
  return {
    vecNum: 0,
    layerId,
    visible: true,
    locked: false,
    tool: 'brush',
    curveType: 'catmull-rom',
    closed: s.closed ?? false,
    fillColor: s.fillColor ?? undefined,
    knots,
    color: s.color,
    baseWidth: s.width,
    opacity: s.opacity,
    capStyle: 'round',
    joinStyle: 'round',
    transform: [1, 0, 0, 1, 0, 0],
    bounds: { minX, minY, maxX, maxY },
    rev: 0,
  };
}