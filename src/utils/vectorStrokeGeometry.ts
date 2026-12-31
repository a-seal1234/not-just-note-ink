/**
 * Shared variable-width stroke geometry — the SINGLE SOURCE OF TRUTH for how
 * a `VectorStroke` centerline + per-knot widths become a filled outline.
 *
 * Parity contract (task VECTOR-UI-F64-20261223): the web vector bake
 * (`vectorLayerRenderer.bakeVectorStrokeRegionToGrid`) and the Hybrid PDF
 * exporter (`services/hybridPdfExport.ts`) both run the SAME pipeline —
 *
 *   sanitize → (optional) Catmull-Rom resample → outline (caps + joins) → fill
 *
 * — so a stroke looks identical on screen and in the exported PDF. This module
 * must stay dependency-free (no pdf-lib, no DOM) so main-bundle code can use
 * it without dragging lazy-chunk dependencies into the main bundle
 * (Invariant 1: pdfium/pdf-lib refs must never land in `main-*.js`).
 *
 * Coordinate spaces are caller-chosen (canvas px for the bake, PDF points for
 * the export); every function here is space-agnostic pure 2D math.
 */

import type {
  BrushOverrides,
  CspTaperSettings,
  Point,
  VectorCapStyle,
  VectorJoinStyle,
  VectorKnot,
  VectorStroke,
} from '../types/editor';
import { evaluateFastSpline } from './brushMath';

/** A centerline sample: position + full stroke width in the target space. */
export interface VectorGeometryPoint {
  x: number;
  y: number;
  /** Full stroke width at this point. */
  w: number;
}

/** A point on the closed filled outline polygon. */
export interface VectorOutlinePoint {
  x: number;
  y: number;
}

/** Sanity cap for garbage widths (target-space units, not inches). */
export const MAX_INK_WIDTH = 1000;

/** Round to 2 decimals; keeps content streams compact and avoids "-0". */
export function round2(v: number): number {
  const r = Math.round(v * 100) / 100;
  return r === 0 ? 0 : r;
}

/** Default cap/join for strokes persisted before the style fields existed. */
export const DEFAULT_CAP_STYLE: VectorCapStyle = 'round';
export const DEFAULT_JOIN_STYLE: VectorJoinStyle = 'miter';

export function resolveStrokeCapStyle(
  stroke: Pick<VectorStroke, 'capStyle'>
): VectorCapStyle {
  return stroke.capStyle ?? DEFAULT_CAP_STYLE;
}

export function resolveStrokeJoinStyle(
  stroke: Pick<VectorStroke, 'joinStyle'>
): VectorJoinStyle {
  return stroke.joinStyle ?? DEFAULT_JOIN_STYLE;
}

/**
 * Sanitize raw dense samples: drop non-finite points, clamp widths,
 * collapse consecutive duplicates, and optionally flip Y (canvas top-left
 * origin → PDF bottom-left origin). Pass `flipYFrom` (the overlay height) to
 * flip; omit it for canvas-space consumers (web bake) where Y already matches.
 */
export function sanitizeStrokePoints(
  points: ReadonlyArray<{ x: number; y: number; width?: number }>,
  flipYFrom?: number
): VectorGeometryPoint[] {
  const out: VectorGeometryPoint[] = [];
  const doFlip = typeof flipYFrom === 'number' && Number.isFinite(flipYFrom);
  for (const p of points) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const w =
      typeof p.width === 'number' && Number.isFinite(p.width)
        ? Math.min(Math.max(p.width, 0), MAX_INK_WIDTH)
        : 1;
    const y = doFlip ? (flipYFrom as number) - p.y : p.y;
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-9 && Math.abs(last.y - y) < 1e-9) {
      continue;
    }
    out.push({ x: p.x, y, w });
  }
  return out;
}

/**
 * Evaluate a centripetal Catmull-Rom spline segment (p1 → p2) at t ∈ [0,1].
 * The centripetal parameterization (alpha = 0.5) avoids cusps and
 * self-intersections at sharp direction changes — important because the
 * centerline is offset into an outline. Widths interpolate linearly (no
 * overshoot).
 */
export function catmullRomEval(
  p0: VectorGeometryPoint,
  p1: VectorGeometryPoint,
  p2: VectorGeometryPoint,
  p3: VectorGeometryPoint,
  t: number
): VectorGeometryPoint {
  const alpha = 0.5;
  const d01 = Math.pow(Math.hypot(p1.x - p0.x, p1.y - p0.y), alpha) || 1e-6;
  const d12 = Math.pow(Math.hypot(p2.x - p1.x, p2.y - p1.y), alpha) || 1e-6;
  const d23 = Math.pow(Math.hypot(p3.x - p2.x, p3.y - p2.y), alpha) || 1e-6;
  const t0 = 0;
  const t1 = t0 + d01;
  const t2 = t1 + d12;
  const t3 = t2 + d23;
  const u = t1 + t * (t2 - t1);
  const mix = (a: number, b: number, f: number) => a + (b - a) * f;
  const ax = mix(p0.x, p1.x, (u - t0) / (t1 - t0));
  const ay = mix(p0.y, p1.y, (u - t0) / (t1 - t0));
  const bx = mix(p1.x, p2.x, (u - t1) / (t2 - t1));
  const by = mix(p1.y, p2.y, (u - t1) / (t2 - t1));
  const cx = mix(p2.x, p3.x, (u - t2) / (t3 - t2));
  const cy = mix(p2.y, p3.y, (u - t2) / (t3 - t2));
  const dx = mix(ax, bx, (u - t0) / (t2 - t0));
  const dy = mix(ay, by, (u - t0) / (t2 - t0));
  const ex = mix(bx, cx, (u - t1) / (t3 - t1));
  const ey = mix(by, cy, (u - t1) / (t3 - t1));
  return {
    x: mix(dx, ex, (u - t1) / (t2 - t1)),
    y: mix(dy, ey, (u - t1) / (t2 - t1)),
    w: mix(p1.w, p2.w, t),
  };
}

/**
 * Resample the raw dense samples along a centripetal Catmull-Rom spline.
 * Segments are adaptively subdivided (long/sparse segments get more
 * samples; already-dense segments pass through essentially unchanged), so
 * smoothing cost stays proportional to the ink's complexity.
 */
export function catmullRomResample(pts: VectorGeometryPoint[]): VectorGeometryPoint[] {
  const n = pts.length;
  if (n < 3) return pts; // straight segments need no smoothing
  const out: VectorGeometryPoint[] = [];
  const at = (i: number): VectorGeometryPoint =>
    pts[i < 0 ? 0 : i > n - 1 ? n - 1 : i];
  for (let i = 0; i < n - 1; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    const segLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const subdiv =
      segLen <= 2 ? 1 : segLen <= 6 ? 2 : Math.min(8, Math.ceil(segLen / 3));
    for (let s = 0; s < subdiv; s++) {
      out.push(catmullRomEval(p0, p1, p2, p3, s / subdiv));
    }
  }
  out.push(pts[n - 1]);
  return out;
}

/**
 * Append an end cap to the outline at `c` along tangent `t`.
 * `dir = +1` bulges past the stroke end, `dir = -1` bulges against the start.
 * The two endpoint side points (and closePath for the start) already provide
 * the cap's base — styles:
 *  - 'round': semicircle of radius w/2 (historical default, byte-compatible
 *    with the pre-parity PDF exporter).
 *  - 'butt': no geometry — the polygon closes flat across the endpoint.
 *  - 'square': extend the endpoint by w/2 along the tangent (two corners).
 */
export function pushCap(
  outline: VectorOutlinePoint[],
  c: VectorGeometryPoint,
  t: { x: number; y: number },
  dir: 1 | -1,
  capStyle: VectorCapStyle
): void {
  const h = c.w / 2;
  if (h <= 0) return; // zero width: degenerate pinch, no cap geometry
  if (capStyle === 'butt') return; // flat end: polygon closes across the tip
  const nx = -t.y;
  const ny = t.x;
  if (capStyle === 'square') {
    // Two corners: the endpoint rectangle extended by h along dir*t.
    outline.push({ x: c.x + nx * h + t.x * dir * h, y: c.y + ny * h + t.y * dir * h });
    outline.push({ x: c.x - nx * h + t.x * dir * h, y: c.y - ny * h + t.y * dir * h });
    return;
  }
  // round (default): semicircle sweep, endpoints excluded (caller provides them)
  const segs = Math.min(16, Math.max(4, Math.round(h)));
  for (let k = 1; k < segs; k++) {
    const theta = (Math.PI * k) / segs;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    outline.push({
      x: c.x + h * (cos * nx + dir * sin * t.x),
      y: c.y + h * (cos * ny + dir * sin * t.y),
    });
  }
}

/**
 * Round the sharp corners of one offset side polyline (quadratic Bézier
 * corner rounding). Shared by BOTH renderers so 'round' join means reality
 * in screen space AND file space alike. Only corners sharper than ~23°
 * are touched — dense freehand ink passes through unchanged.
 */
function roundSideCorners(
  pts: VectorOutlinePoint[],
  halfWidthAt: (i: number) => number
): VectorOutlinePoint[] {
  const n = pts.length;
  if (n < 3) return pts;
  const out: VectorOutlinePoint[] = [];
  // Corners sharper than this cosine (~23° turn) get rounded; gentler
  // corners stay sharp so dense freehand ink is untouched.
  const COS_THRESHOLD = 0.92;
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1) {
      out.push(pts[i]);
      continue;
    }
    const dinX = pts[i].x - pts[i - 1].x;
    const dinY = pts[i].y - pts[i - 1].y;
    const doutX = pts[i + 1].x - pts[i].x;
    const doutY = pts[i + 1].y - pts[i].y;
    const lenIn = Math.hypot(dinX, dinY);
    const lenOut = Math.hypot(doutX, doutY);
    if (lenIn < 1e-9 || lenOut < 1e-9) {
      out.push(pts[i]);
      continue;
    }
    const ux = dinX / lenIn;
    const uy = dinY / lenIn;
    const vx = doutX / lenOut;
    const vy = doutY / lenOut;
    const cosTurn = ux * vx + uy * vy;
    if (cosTurn >= COS_THRESHOLD) {
      out.push(pts[i]); // gentle corner — leave sharp (parity with miter)
      continue;
    }
    const r = Math.min(
      Math.max(halfWidthAt(i), 0.5) * 1.5,
      0.35 * Math.min(lenIn, lenOut)
    );
    if (r <= 0) {
      out.push(pts[i]);
      continue;
    }
    const pIn = { x: pts[i].x - ux * r, y: pts[i].y - uy * r };
    const pOut = { x: pts[i].x + vx * r, y: pts[i].y + vy * r };
    out.push(pIn);
    for (const t of [1 / 3, 2 / 3]) {
      const mt = 1 - t;
      out.push({
        x: mt * mt * pIn.x + 2 * mt * t * pts[i].x + t * t * pOut.x,
        y: mt * mt * pIn.y + 2 * mt * t * pts[i].y + t * t * pOut.y,
      });
    }
    out.push(pOut);
  }
  return out;
}

/**
 * Compute the left and right offset polylines for a variable-width stroke
 * WITHOUT caps. Shared by `buildStrokeOutline` (closed polygon) and the GPU
 * mesh generator (quad-strip triangulation). Returns null for degenerate input.
 */
export function computeStrokeSides(
  center: VectorGeometryPoint[],
  joinStyle?: VectorJoinStyle
): { left: VectorOutlinePoint[]; right: VectorOutlinePoint[] } | null {
  const n = center.length;
  if (n === 0) return null;

  // Unit tangents: central differences, one-sided at the ends.
  const tangents: Array<{ x: number; y: number }> = new Array(n);
  for (let i = 0; i < n; i++) {
    let tx: number;
    let ty: number;
    if (i === 0) {
      tx = center[1].x - center[0].x;
      ty = center[1].y - center[0].y;
    } else if (i === n - 1) {
      tx = center[n - 1].x - center[n - 2].x;
      ty = center[n - 1].y - center[n - 2].y;
    } else {
      tx = center[i + 1].x - center[i - 1].x;
      ty = center[i + 1].y - center[i - 1].y;
    }
    let len = Math.hypot(tx, ty);
    if (len < 1e-9) {
      tx = 0;
      ty = 0;
      len = 0;
      for (let k = i + 1; k < n && !len; k++) {
        const ddx = center[k].x - center[i].x;
        const ddy = center[k].y - center[i].y;
        const dl = Math.hypot(ddx, ddy);
        if (dl > 1e-9) { tx = ddx; ty = ddy; len = dl; }
      }
      for (let k = i - 1; k >= 0 && !len; k--) {
        const ddx = center[i].x - center[k].x;
        const ddy = center[i].y - center[k].y;
        const dl = Math.hypot(ddx, ddy);
        if (dl > 1e-9) { tx = ddx; ty = ddy; len = dl; }
      }
    }
    if (len < 1e-9) { tx = 1; ty = 0; len = 1; }
    tangents[i] = { x: tx / len, y: ty / len };
  }

  const halfW = (i: number) => center[i].w / 2;
  let left: VectorOutlinePoint[] = new Array(n);
  let right: VectorOutlinePoint[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const { x, y } = center[i];
    const t = tangents[i];
    const nx = -t.y;
    const ny = t.x;
    const h = halfW(i);
    left[i] = { x: x + nx * h, y: y + ny * h };
    right[i] = { x: x - nx * h, y: y - ny * h };
  }
  if (joinStyle === 'round') {
    left = roundSideCorners(left, halfW);
    right = roundSideCorners(right, halfW);
  }
  return { left, right };
}

/**
 * Build the closed filled outline polygon for a variable-width stroke:
 * offset the smoothed centerline by ±w/2 along its normal, round corners
 * when `joinStyle === 'round'`, and close with caps at both ends per
 * `capStyle`. The result is emitted as ONE filled path (`m … l … h f` in
 * PDF, one `fill()` in Canvas2D) — never as constant-width stroke lines.
 *
 * `joinStyle` default is 'miter' (sharp offset) so strokes persisted before
 * the join field keep exporting byte-idently; `capStyle` default 'round'
 * matches the historical cap geometry.
 */
export function buildStrokeOutline(
  center: VectorGeometryPoint[],
  options?: {
    capStyle?: VectorCapStyle;
    joinStyle?: VectorJoinStyle;
  }
): VectorOutlinePoint[] | null {
  const capStyle = options?.capStyle ?? DEFAULT_CAP_STYLE;
  const joinStyle = options?.joinStyle ?? DEFAULT_JOIN_STYLE;
  const n = center.length;
  if (n === 0) return null;
  if (n === 1) {
    // A single tap: a filled dot (round cap of zero length).
    const r = center[0].w / 2;
    if (r <= 0) return null;
    if (capStyle === 'butt') return null; // zero-length butt stroke = no ink
    const dot: VectorOutlinePoint[] = [];
    if (capStyle === 'square') {
      dot.push(
        { x: center[0].x - r, y: center[0].y - r },
        { x: center[0].x + r, y: center[0].y - r },
        { x: center[0].x + r, y: center[0].y + r },
        { x: center[0].x - r, y: center[0].y + r }
      );
      return dot;
    }
    const segs = 12;
    for (let k = 0; k < segs; k++) {
      const a = (2 * Math.PI * k) / segs;
      dot.push({
        x: center[0].x + r * Math.cos(a),
        y: center[0].y + r * Math.sin(a),
      });
    }
    return dot;
  }

  // Unit tangents: central differences, one-sided at the ends.
  const tangents: Array<{ x: number; y: number }> = new Array(n);
  for (let i = 0; i < n; i++) {
    let tx: number;
    let ty: number;
    if (i === 0) {
      tx = center[1].x - center[0].x;
      ty = center[1].y - center[0].y;
    } else if (i === n - 1) {
      tx = center[n - 1].x - center[n - 2].x;
      ty = center[n - 1].y - center[n - 2].y;
    } else {
      tx = center[i + 1].x - center[i - 1].x;
      ty = center[i + 1].y - center[i - 1].y;
    }
    let len = Math.hypot(tx, ty);
    if (len < 1e-9) {
      // Degenerate tangent: search outward for a usable direction.
      tx = 0;
      ty = 0;
      len = 0;
      for (let k = i + 1; k < n && !len; k++) {
        const ddx = center[k].x - center[i].x;
        const ddy = center[k].y - center[i].y;
        const dl = Math.hypot(ddx, ddy);
        if (dl > 1e-9) {
          tx = ddx;
          ty = ddy;
          len = dl;
        }
      }
      for (let k = i - 1; k >= 0 && !len; k--) {
        const ddx = center[i].x - center[k].x;
        const ddy = center[i].y - center[k].y;
        const dl = Math.hypot(ddx, ddy);
        if (dl > 1e-9) {
          tx = ddx;
          ty = ddy;
          len = dl;
        }
      }
    }
    if (len < 1e-9) {
      tx = 1;
      ty = 0;
      len = 1;
    }
    tangents[i] = { x: tx / len, y: ty / len };
  }

  const halfW = (i: number) => center[i].w / 2;
  let left: VectorOutlinePoint[] = new Array(n);
  let right: VectorOutlinePoint[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const { x, y } = center[i];
    const t = tangents[i];
    const nx = -t.y;
    const ny = t.x;
    const h = halfW(i);
    left[i] = { x: x + nx * h, y: y + ny * h };
    right[i] = { x: x - nx * h, y: y - ny * h };
  }
  if (joinStyle === 'round') {
    left = roundSideCorners(left, halfW);
    right = roundSideCorners(right, halfW);
  }

  const outline: VectorOutlinePoint[] = [];
  // Left side, start → end.
  for (let i = 0; i < left.length; i++) outline.push(left[i]);
  // End cap, from left tail around the tip toward the right tail.
  pushCap(outline, center[n - 1], tangents[n - 1], 1, capStyle);
  // Right side, end → start.
  for (let i = right.length - 1; i >= 0; i--) outline.push(right[i]);
  // Start cap, from the right head around the tail back toward the left
  // head (closePath() closes the final gap).
  pushCap(outline, center[0], tangents[0], -1, capStyle);
  return outline;
}

// ---------------------------------------------------------------------------
// Brush-geometry authoring transforms (commit-time transforms)
// ---------------------------------------------------------------------------

/**
 * Stabilization point smoothing (exponential moving average) for freshly
 * collected stroke points. `stabilization` is the 0–50 brush-stabilizer
 * value: 0 → passthrough, 50 → strongest lag smoothing. Only x/y are
 * smoothed; pressure/width/timestamp ride along from the source point.
 * Shared by the web bake path AND (through committed knots) the PDF export,
 * so screen and file see the same smoothed centerline.
 */
export function stabilizeVectorPoints(
  points: ReadonlyArray<Point>,
  smoothing: boolean | undefined,
  stabilization: number | undefined
): Point[] {
  if (!smoothing || !points || points.length < 2) return points as Point[];
  const strength = Math.min(50, Math.max(0, stabilization ?? 0)) / 50; // 0..1
  if (strength <= 0) return points as Point[];
  const k = 1 - strength * 0.85; // 1 = passthrough … 0.15 = heavy smoothing
  const out: Point[] = new Array(points.length);
  out[0] = points[0];
  for (let i = 1; i < points.length; i++) {
    const prev = out[i - 1];
    const cur = points[i];
    out[i] = {
      ...cur,
      x: prev.x + (cur.x - prev.x) * k,
      y: prev.y + (cur.y - prev.y) * k,
    };
  }
  return out;
}

/**
 * Resolve the full stroke width at one knot — the SHARED width formula used
 * by both the web bake and the Hybrid PDF export so screen and file agree:
 * `knot.width` when positive, else `baseWidth * pressure` (pressure defaults
 * to 1). Mirrors the historical `convertVectorStrokesToOverlay` formula.
 */
export function resolveKnotWidth(
  knot: { width?: number; pressure?: number },
  baseWidth: number
): number {
  const base = Math.max(0, Number.isFinite(baseWidth) ? baseWidth : 0);
  const pressure = Number.isFinite(knot.pressure) ? (knot.pressure as number) : 1;
  const fallback = base * pressure;
  return Number.isFinite(knot.width) && (knot.width as number) > 0
    ? (knot.width as number)
    : fallback;
}

/**
 * Apply CSP taper (head/tail width modulation) to committed knots.
 * Width scales linearly from `inRatio` at the very start to 1× at
 * `inLength` px along the path (and mirrors for the out taper). Respects
 * `useIn`/`useOut` flags and `affectSize === false` (opt-out). Returns a
 * new array; input knots are never mutated.
 */
export function applyTaperToKnots(
  knots: ReadonlyArray<VectorKnot>,
  taper: CspTaperSettings | undefined | null
): VectorKnot[] {
  if (!taper) return knots as VectorKnot[];
  if (taper.affectSize === false) return knots as VectorKnot[];
  const useIn = Boolean(taper.useIn);
  const useOut = Boolean(taper.useOut);
  if (!useIn && !useOut) return knots as VectorKnot[];
  const n = knots.length;
  if (n < 2) return knots as VectorKnot[]; // a tap has no length to taper

  // Cumulative arc length along the centerline.
  const cum = new Array<number>(n);
  cum[0] = 0;
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(knots[i].x - knots[i - 1].x, knots[i].y - knots[i - 1].y);
  }
  const total = cum[n - 1];
  if (total <= 1e-9) return knots as VectorKnot[];

  const inLength = Math.max(0, taper.inLength ?? 0);
  const outLength = Math.max(0, taper.outLength ?? 0);
  const inRatio = Math.min(1, Math.max(0, taper.inRatio ?? 1));
  const outRatio = Math.min(1, Math.max(0, taper.outRatio ?? 1));

  const out: VectorKnot[] = new Array(n);
  for (let i = 0; i < n; i++) {
    let factor = 1;
    if (useIn && inLength > 0 && cum[i] < inLength) {
      factor *= inRatio + (1 - inRatio) * (cum[i] / inLength);
    }
    if (useOut && outLength > 0) {
      const dEnd = total - cum[i];
      if (dEnd < outLength) {
        factor *= outRatio + (1 - outRatio) * (dEnd / outLength);
      }
    }
    out[i] = factor === 1 ? knots[i] : { ...knots[i], width: Math.max(0, (knots[i].width ?? 0) * factor) };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Phase B: derived width evaluation (parity with Rust)
//
// For legacy/Pen/SVG strokes (`bakedWidths !== false`) the per-knot
// `knot.width` remains authoritative (see `resolveKnotWidth`). New Rust stylus
// strokes (`bakedWidths === false`) store the pressure already calibrated by
// the pipeline and never bake taper/pressure width into `knot.width`; their
// width is derived here so screen bake, thumbnail and Hybrid PDF export all
// resolve identical widths:
//
//   width = calculate_stroke_width(knot.pressure, baseWidth, usePressure,
//                                  minSizeFactor, 1.0, pressureCurve LUT)
//           * evaluate_csp_taper_factors(taper, arc, total, exitVelocity).size
//
// This MUST match `crates/ink-engine/src/stroke/curves.rs`
// (`calculate_stroke_width`), `crates/ink-engine/src/stroke/taper.rs`
// (`evaluate_csp_taper_factors`, `shape_taper_ramp`) and
// `evaluate_csp_taper_factors`'s `is_active()` rule.
// ---------------------------------------------------------------------------

/** CSP taper size factor per knot — mirrors Rust `evaluate_csp_taper_factors(...).size`. */
export function evaluateCspTaperSizeFactors(
  knots: ReadonlyArray<{ x: number; y: number; velocity?: number }>,
  taper: CspTaperSettings | undefined | null,
  exitVelocity?: number
): number[] {
  const n = knots.length;
  if (n === 0) return [];
  if (!taper) return new Array<number>(n).fill(1);
  // Rust vector path (`apply_csp_taper_to_vector_knots`) skips strokes with
  // fewer than 2 knots (a tap has no arc length to taper).
  if (n < 2) return [1];

  const inOutType = taper.inOutType ?? 2;
  const useIn = Boolean(taper.useIn);
  const useOut = Boolean(taper.useOut);
  // Rust `CspTaperSettings::is_active`: in_out_type != 0 && (use_in || use_out)
  if (inOutType === 0 || (!useIn && !useOut)) return new Array<number>(n).fill(1);

  const cum = new Array<number>(n);
  cum[0] = 0;
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(knots[i].x - knots[i - 1].x, knots[i].y - knots[i - 1].y);
  }
  const totalLen = cum[n - 1];
  // Mirrors Rust vector widths evaluation: a degenerate (zero-length) stroke
  // skips taper entirely (`total_len > 1e-9` guard) — every knot stays at 1×.
  if (totalLen <= 1e-9) return new Array<number>(n).fill(1);
  // Finalized strokes always have a known total length; a degenerate (zero
  // length) stroke gets factor 1 everywhere (Rust returns default factors when
  // the span checks never fire).
  const lastKnot = knots[n - 1];
  const exitVel =
    Number.isFinite(exitVelocity)
      ? (exitVelocity as number)
      : Number.isFinite(lastKnot.velocity)
        ? (lastKnot.velocity as number)
        : 0;

  const inRatio = clampFiniteRange(taper.inRatio ?? 0, 0, 0.95);
  const outRatio = clampFiniteRange(taper.outRatio ?? 0, 0, 0.95);
  const inLength = Math.max(0, Number.isFinite(taper.inLength) ? (taper.inLength as number) : 0);
  const outLength = Math.max(0, Number.isFinite(taper.outLength) ? (taper.outLength as number) : 0);
  const startSharp = clampFiniteRange(taper.startingSharpness ?? 0.5, 0, 1);
  const endSharp = clampFiniteRange(taper.endingSharpness ?? 0.5, 0, 1);
  const minSizeRatio = clampFiniteRange(taper.minSizeRatio ?? 0, 0, 1);

  // Speed multiplier for the ending taper: `(0.65 + exit_vel * 0.85).clamp(0.5, 2.2)`.
  const speedMult = taper.inOutBySpeed
    ? Math.min(2.2, Math.max(0.5, 0.65 + exitVel * 0.85))
    : 1;

  const inSpan =
    inOutType === 1 ? totalLen * inRatio : inOutType === 2 || inOutType === 3 ? inLength : 0;
  const outSpan =
    inOutType === 1
      ? totalLen * outRatio * speedMult
      : inOutType === 2 || inOutType === 3
        ? outLength * speedMult
        : 0;

  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let factor = 1;
    if (useIn && inSpan > 1e-4 && cum[i] < inSpan) {
      const t = Math.min(1, Math.max(0, cum[i] / inSpan));
      factor = Math.min(factor, shapeTaperRamp(t, startSharp));
    }
    if (useOut) {
      const distFromEnd = Math.max(0, totalLen - cum[i]);
      if (outSpan > 1e-4 && distFromEnd < outSpan) {
        const t = Math.min(1, Math.max(0, distFromEnd / outSpan));
        factor = Math.min(factor, shapeTaperRamp(t, endSharp));
      }
    }
    // Rust: `size = affect_size ? lerp_min(min_size_ratio, factor) : 1.0`
    out[i] =
      taper.affectSize === false ? 1 : minSizeRatio + (1 - minSizeRatio) * factor;
  }
  return out;
}

/** Shapes a linear [0, 1] taper ramp by CSP sharpness — mirror of Rust `shape_taper_ramp`. */
function shapeTaperRamp(t: number, sharpness: number): number {
  const tc = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  const s = Math.min(1, Math.max(0, Number.isFinite(sharpness) ? sharpness : 0.5));
  const exp = s < 0.5 ? 0.45 + (s / 0.5) * 0.55 : 1.0 + ((s - 0.5) / 0.5) * 1.1;
  const curved = Math.pow(tc, exp);
  const smooth = (() => {
    const u = Math.min(1, Math.max(0, tc));
    return u * u * (3 - 2 * u);
  })();
  return curved * 0.8 + smooth * 0.2;
}

/**
 * Pressure-derived full stroke width at one knot — mirror of Rust
 * `calculate_stroke_width(raw_pressure, base_size, use_pressure,
 * min_size_factor, pressure_curve_gamma, brush_curve_lut)`.
 *
 * The knot pressure stored on a derived-width stroke is already calibrated by
 * the Rust pipeline (pen input range + global pressure curve), so callers pass
 * `pressureCurveGamma = 1.0` and the optional brush curve LUT from
 * `brushOverrides.pressureCurve`; gamma / input min/max are provenance only.
 */
export function evaluatePressureWidth(
  rawPressure: number,
  baseWidth: number,
  usePressure: boolean,
  minSizeFactor: number,
  pressureCurveGamma = 1.0,
  pressureCurve?: readonly [number, number][]
): number {
  const base = Number.isFinite(baseWidth) ? Math.max(0.1, baseWidth) : 0.1;
  if (!usePressure) return base;

  const p = Number.isFinite(rawPressure) ? Math.min(1, Math.max(0, rawPressure)) : 0;
  const minF = Number.isFinite(minSizeFactor) ? Math.min(1, Math.max(0, minSizeFactor)) : 0.05;

  // Gamma sensitivity first (callers pass 1.0 for calibrated pressure), then
  // the brush pressure curve LUT if provided. Mirrors Rust:
  //   g = gamma.is_finite() ? gamma.clamp(0.2, 5.0) : 1.0
  //   gamma_p = |g - 1| > 1e-4 ? p.powf(g).clamp(0,1) : p
  //   mapped = lut ? lut.evaluate(gamma_p) : gamma_p
  const g = Number.isFinite(pressureCurveGamma)
    ? Math.min(5, Math.max(0.2, pressureCurveGamma))
    : 1.0;
  const gammaP = Math.abs(g - 1) > 1e-4 ? Math.min(1, Math.max(0, Math.pow(p, g))) : p;
  const mapped =
    Array.isArray(pressureCurve) && pressureCurve.length >= 2
      ? evaluateFastSpline(gammaP, pressureCurve)
      : gammaP;

  const factor = minF + (1 - minF) * mapped;
  const rawWidth = base * factor;

  // Light-pressure anti-collapse floor (mirrors calculate_stroke_width exactly):
  // real contact (p > 0.005) keeps a perceptible 0.25px hairline capped at
  // 2× base; near-zero exit pressure may taper down to 0.1px.
  if (p > 0.005) {
    const contactFloor = Math.max(0.25, Math.min(base * minF, base));
    return Math.min(Math.max(rawWidth, contactFloor), base * 2.0);
  }
  return Math.max(rawWidth, 0.1);
}

function clampFiniteRange(v: number, min: number, max: number): number {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;
}

/**
 * Resolve the full stroke width for every knot of a `VectorStroke` — the SINGLE
 * width resolver for the web bake (`vectorLayerRenderer`), thumbnail
 * (`vectorThumbnail`) and Hybrid PDF export (`notebookInkCapture`).
 *
 * - `bakedWidths !== false` (legacy / Pen / SVG): identical to
 *   `resolveKnotWidth(knot, baseWidth)` per knot — `knot.width` when positive,
 *   else `baseWidth * pressure`.
 * - `bakedWidths === false` (new Rust stylus strokes): width is derived from
 *   the calibrated `knot.pressure`, `brushOverrides.usePressure` /
 *   `minSizeFactor` / `pressureCurve` (gamma 1.0) and the CSP taper size factor
 *   from `brushOverrides.taper` using the last knot's `velocity ?? 0` as the
 *   exit velocity.
 */
export function evaluateStrokeWidths(stroke: VectorStroke): number[] {
  const knots = stroke.knots ?? [];
  const n = knots.length;
  if (n === 0) return [];

  if (stroke.bakedWidths !== false) {
    return knots.map((k) => resolveKnotWidth(k, stroke.baseWidth));
  }

  const overrides: BrushOverrides | undefined = stroke.brushOverrides ?? undefined;
  const baseWidth = Number.isFinite(stroke.baseWidth) ? stroke.baseWidth : 0;
  const usePressure = overrides?.usePressure ?? true;
  const minFactor = Number.isFinite(overrides?.minSizeFactor)
    ? Math.min(1, Math.max(0, overrides?.minSizeFactor as number))
    : 0.05;
  const pressureCurve = overrides?.pressureCurve;

  const widths = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const k = knots[i];
    // Pressure stored on derived-width strokes is already calibrated: gamma 1.0.
    widths[i] = Math.min(
      1000,
      Math.max(
        0,
        evaluatePressureWidth(
          k.pressure as number,
          baseWidth,
          usePressure,
          minFactor,
          1.0,
          pressureCurve
        )
      )
    );
  }

  const taper = overrides?.taper;
  if (taper) {
    const exitVel =
      Number.isFinite(knots[n - 1].velocity) ? (knots[n - 1].velocity as number) : 0;
    const factors = evaluateCspTaperSizeFactors(knots, taper, exitVel);
    for (let i = 0; i < n; i++) {
      widths[i] = Math.min(1000, Math.max(0, widths[i] * factors[i]));
    }
  }
  return widths;
}