/**
 * Vector Inking Engine & Vector Eraser
 *
 * Implements Clip Studio Paint-grade vector inking with parametric Catmull-Rom splines,
 * variable-width pressure ribbons, spatial segment indexing, and authentic
 * "Erase Up to Intersection" vector erasing.
 */

import { VectorKnot, VectorStroke } from '../types/editor';
import {
  computeBezierPathBounds,
  isUniformWidthBezier,
  tessellateBezierStroke,
  traceBezierPathOnContext,
} from './bezierEngine';

export interface Point2D {
  x: number;
  y: number;
}

export interface SegmentRef {
  strokeId: string;
  segIndex: number;
  p1: VectorKnot;
  p2: VectorKnot;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface IntersectionPoint {
  point: Point2D;
  strokeIdA: string;
  segIndexA: number;
  tA: number; // 0..1 along segment A
  strokeIdB: string;
  segIndexB: number;
  tB: number; // 0..1 along segment B
}

/**
 * Centripetal Catmull-Rom cubic spline interpolation between p1 and p2 using control points p0 and p3.
 * Prevents self-intersecting loops and cusps on uneven knot spacing while preserving monotonic width.
 */
export function evaluateCatmullRom(
  p0: VectorKnot,
  p1: VectorKnot,
  p2: VectorKnot,
  p3: VectorKnot,
  t: number
): VectorKnot {
  const d01 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  const d12 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  const d23 = Math.hypot(p3.x - p2.x, p3.y - p2.y);

  const dt0 = Math.max(1e-4, Math.sqrt(d01));
  const dt1 = Math.max(1e-4, Math.sqrt(d12));
  const dt2 = Math.max(1e-4, Math.sqrt(d23));

  const t1x = (p2.x - p1.x) / dt1 - (p1.x - p0.x) / dt0 + (p2.x - p0.x) / (dt0 + dt1);
  const t1y = (p2.y - p1.y) / dt1 - (p1.y - p0.y) / dt0 + (p2.y - p0.y) / (dt0 + dt1);
  const t2x = (p3.x - p2.x) / dt2 - (p2.x - p1.x) / dt1 + (p3.x - p1.x) / (dt1 + dt2);
  const t2y = (p3.y - p2.y) / dt2 - (p2.y - p1.y) / dt1 + (p3.y - p1.y) / (dt1 + dt2);

  let dx1 = (t1x * dt1) / 3;
  let dy1 = (t1y * dt1) / 3;
  let dx2 = (t2x * dt1) / 3;
  let dy2 = (t2y * dt1) / 3;

  if (d12 > 1e-3) {
    const maxHandle = d12 * 0.48;
    const len1 = Math.hypot(dx1, dy1);
    if (len1 > maxHandle) {
      const s = maxHandle / len1;
      dx1 *= s;
      dy1 *= s;
    }
    const len2 = Math.hypot(dx2, dy2);
    if (len2 > maxHandle) {
      const s = maxHandle / len2;
      dx2 *= s;
      dy2 *= s;
    }
  }

  const c1x = p1.x + dx1;
  const c1y = p1.y + dy1;
  const c2x = p2.x - dx2;
  const c2y = p2.y - dy2;

  const invT = 1.0 - t;
  const invT2 = invT * invT;
  const invT3 = invT2 * invT;
  const t2 = t * t;
  const t3 = t2 * t;

  const a = invT3;
  const b = 3.0 * invT2 * t;
  const c = 3.0 * invT * t2;
  const d = t3;

  const p0p = p0.pressure ?? 1;
  const p1p = p1.pressure ?? 1;
  const p2p = p2.pressure ?? 1;
  const p3p = p3.pressure ?? 1;
  const p0w = p0.width ?? 1;
  const p1w = p1.width ?? 1;
  const p2w = p2.width ?? 1;
  const p3w = p3.width ?? 1;
  const p1t = p1.timestamp ?? 0;
  const p2t = p2.timestamp ?? 0;

  const minP = Math.min(p1p, p2p);
  const maxP = Math.max(p1p, p2p);
  const c1p = Math.max(minP, Math.min(maxP, p1p + (p2p - p0p) / 6));
  const c2p = Math.max(minP, Math.min(maxP, p2p - (p3p - p1p) / 6));

  const minW = Math.min(p1w, p2w);
  const maxW = Math.max(p1w, p2w);
  const c1w = Math.max(minW, Math.min(maxW, p1w + (p2w - p0w) / 6));
  const c2w = Math.max(minW, Math.min(maxW, p2w - (p3w - p1w) / 6));

  return {
    x: a * p1.x + b * c1x + c * c2x + d * p2.x,
    y: a * p1.y + b * c1y + c * c2y + d * p2.y,
    pressure: Math.max(0, Math.min(1, a * p1p + b * c1p + c * c2p + d * p2p)),
    width: Math.max(0.5, a * p1w + b * c1w + c * c2w + d * p2w),
    angle: p1.angle,
    timestamp: p1t + (p2t - p1t) * t,
  };
}

/**
 * Discretize a spline stroke into fine polyline segments for accurate rendering and intersection checks.
 * Supports both Catmull-Rom freehand strokes and true cubic Bézier paths with explicit handles.
 */
export function tessellateStroke(stroke: VectorStroke, stepsPerSegment = 6): VectorKnot[] {
  if (stroke.curveType === 'bezier') {
    return tessellateBezierStroke(stroke, stepsPerSegment);
  }
  const knots = stroke.knots;
  if (knots.length === 0) return [];
  if (knots.length === 1) return [knots[0]];
  if (knots.length === 2) return [knots[0], knots[1]];

  const result: VectorKnot[] = [];

  for (let i = 0; i < knots.length - 1; i++) {
    const p0 = i > 0 ? knots[i - 1] : knots[0];
    const p1 = knots[i];
    const p2 = knots[i + 1];
    const p3 = i + 2 < knots.length ? knots[i + 2] : p2;

    const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const steps = Math.max(stepsPerSegment, Math.min(24, Math.ceil(chord / 3)));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      result.push(evaluateCatmullRom(p0, p1, p2, p3, t));
    }
  }

  result.push(knots[knots.length - 1]);
  return result;
}

/**
 * Compute axis-aligned bounding box of a list of knots (uses analytical cubic extrema for Bézier paths).
 */
export function computeStrokeBounds(
  knots: VectorKnot[],
  closed = false,
  curveType?: 'catmull-rom' | 'bezier'
): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  if (knots.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  const hasBezierHandles =
    curveType === 'bezier' ||
    knots.some((k) => Boolean(k.handleIn) || Boolean(k.handleOut));
  if (hasBezierHandles) {
    return computeBezierPathBounds(knots, closed);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const k of knots) {
    const r = (k.width || 2) * 0.5;
    if (k.x - r < minX) minX = k.x - r;
    if (k.y - r < minY) minY = k.y - r;
    if (k.x + r > maxX) maxX = k.x + r;
    if (k.y + r > maxY) maxY = k.y + r;
  }

  return { minX, minY, maxX, maxY };
}

/**
 * Segment intersection test between A(p1, p2) and B(p3, p4).
 * Returns intersection parameter tA, tB in [0, 1] if intersecting, or null.
 */
export function findSegmentIntersection(
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  p4: Point2D
): { point: Point2D; tA: number; tB: number } | null {
  const dX_A = p2.x - p1.x;
  const dY_A = p2.y - p1.y;
  const dX_B = p4.x - p3.x;
  const dY_B = p4.y - p3.y;

  const denom = dX_A * dY_B - dY_A * dX_B;
  if (Math.abs(denom) < 1e-9) {
    return null; // Parallel or collinear
  }

  const dX_C = p1.x - p3.x;
  const dY_C = p1.y - p3.y;

  const tA = (dX_B * dY_C - dY_B * dX_C) / denom;
  const tB = (dX_A * dY_C - dY_A * dX_C) / denom;

  if (tA >= 0 && tA <= 1 && tB >= 0 && tB <= 1) {
    return {
      point: {
        x: p1.x + tA * dX_A,
        y: p1.y + tA * dY_A,
      },
      tA,
      tB,
    };
  }

  return null;
}

/**
 * Spatial Grid index for high-speed collision and intersection queries on vector strokes.
 */
export class VectorSpatialGrid {
  private cellSize = 128;
  private cells: Map<string, SegmentRef[]> = new Map();

  constructor(cellSize = 128) {
    this.cellSize = cellSize;
  }

  private cellKey(cx: number, cy: number): string {
    return `${cx}:${cy}`;
  }

  public clear(): void {
    this.cells.clear();
  }

  public insertStroke(stroke: VectorStroke): void {
    if (stroke.visible === false || stroke.knots.length < 2) return;

    for (let i = 0; i < stroke.knots.length - 1; i++) {
      const p1 = stroke.knots[i];
      const p2 = stroke.knots[i + 1];
      const r = Math.max(p1.width ?? 1, p2.width ?? 1) * 0.5;

      const minX = Math.min(p1.x, p2.x) - r;
      const minY = Math.min(p1.y, p2.y) - r;
      const maxX = Math.max(p1.x, p2.x) + r;
      const maxY = Math.max(p1.y, p2.y) + r;

      const segRef: SegmentRef = {
        strokeId: String(stroke.vecNum),
        segIndex: i,
        p1,
        p2,
        bounds: { minX, minY, maxX, maxY },
      };

      const minCX = Math.floor(minX / this.cellSize);
      const minCY = Math.floor(minY / this.cellSize);
      const maxCX = Math.floor(maxX / this.cellSize);
      const maxCY = Math.floor(maxY / this.cellSize);

      for (let cy = minCY; cy <= maxCY; cy++) {
        for (let cx = minCX; cx <= maxCX; cx++) {
          const key = this.cellKey(cx, cy);
          let list = this.cells.get(key);
          if (!list) {
            list = [];
            this.cells.set(key, list);
          }
          list.push(segRef);
        }
      }
    }
  }

  public queryBox(minX: number, minY: number, maxX: number, maxY: number): SegmentRef[] {
    const minCX = Math.floor(minX / this.cellSize);
    const minCY = Math.floor(minY / this.cellSize);
    const maxCX = Math.floor(maxX / this.cellSize);
    const maxCY = Math.floor(maxY / this.cellSize);

    const seen = new Set<string>();
    const results: SegmentRef[] = [];

    for (let cy = minCY; cy <= maxCY; cy++) {
      for (let cx = minCX; cx <= maxCX; cx++) {
        const list = this.cells.get(this.cellKey(cx, cy));
        if (list) {
          for (const item of list) {
            const id = `${item.strokeId}:${item.segIndex}`;
            if (!seen.has(id)) {
              seen.add(id);
              // Quick AABB overlap check
              if (
                item.bounds.maxX >= minX &&
                item.bounds.minX <= maxX &&
                item.bounds.maxY >= minY &&
                item.bounds.minY <= maxY
              ) {
                results.push(item);
              }
            }
          }
        }
      }
    }

    return results;
  }
}

/**
 * Finds all intersections of a given stroke with all other strokes in the layer.
 */
export function findStrokeIntersections(
  targetStroke: VectorStroke,
  allStrokes: VectorStroke[]
): IntersectionPoint[] {
  const intersections: IntersectionPoint[] = [];
  const tKnots = targetStroke.knots;
  if (tKnots.length < 2) return intersections;

  const otherStrokes = allStrokes.filter(
    (s) => s.vecNum !== targetStroke.vecNum && s.visible !== false
  );
  if (otherStrokes.length === 0) return intersections;

  const grid = new VectorSpatialGrid(128);
  for (const s of otherStrokes) {
    grid.insertStroke(s);
  }

  for (let i = 0; i < tKnots.length - 1; i++) {
    const p1 = tKnots[i];
    const p2 = tKnots[i + 1];

    const minX = Math.min(p1.x, p2.x);
    const minY = Math.min(p1.y, p2.y);
    const maxX = Math.max(p1.x, p2.x);
    const maxY = Math.max(p1.y, p2.y);

    const candidates = grid.queryBox(minX, minY, maxX, maxY);

    for (const cand of candidates) {
      const hit = findSegmentIntersection(p1, p2, cand.p1, cand.p2);
      if (hit) {
        intersections.push({
          point: hit.point,
          strokeIdA: String(targetStroke.vecNum),
          segIndexA: i,
          tA: hit.tA,
          strokeIdB: cand.strokeId,
          segIndexB: cand.segIndex,
          tB: hit.tB,
        });
      }
    }
  }

  return intersections;
}

/**
 * Distance between point (px, py) and segment (x1, y1)-(x2, y2).
 */
export function pointToSegmentDistance(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): { distance: number; t: number; projX: number; projY: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;

  if (lenSq < 1e-9) {
    const d = Math.hypot(px - x1, py - y1);
    return { distance: d, t: 0, projX: x1, projY: y1 };
  }

  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));

  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  const distance = Math.hypot(px - projX, py - projY);

  return { distance, t, projX, projY };
}

export type VectorEraserMode = 'intersection' | 'touch' | 'portion';

/**
 * Splits a target stroke at its intersections with other strokes,
 * removing the sub-segment that contains the hit point / continuous parameter.
 * Returns the surviving strokes (e.g. before the left intersection and/or after the right intersection).
 */
export function splitStrokeAtIntersection(
  targetStroke: VectorStroke,
  hitContinuousParam: number,
  allStrokes: VectorStroke[]
): { remainingStrokes: VectorStroke[]; deletedStrokeId: string } {
  const allIntersections = findStrokeIntersections(targetStroke, allStrokes);

  // Map intersections to continuous curve parameter: idx + t
  const junctionParams: number[] = [0]; // Start of stroke
  for (const inter of allIntersections) {
    junctionParams.push(inter.segIndexA + inter.tA);
  }
  junctionParams.push(targetStroke.knots.length - 1); // End of stroke

  // Sort unique junction parameters
  junctionParams.sort((a, b) => a - b);
  const uniqueJunctions = junctionParams.filter(
    (val, idx, arr) => idx === 0 || val - arr[idx - 1] > 0.05
  );

  // Find which segment interval contains the hit point
  let leftJunction = 0;
  let rightJunction = targetStroke.knots.length - 1;

  for (let j = 0; j < uniqueJunctions.length - 1; j++) {
    if (hitContinuousParam >= uniqueJunctions[j] && hitContinuousParam <= uniqueJunctions[j + 1]) {
      leftJunction = uniqueJunctions[j];
      rightJunction = uniqueJunctions[j + 1];
      break;
    }
  }

  const remainingStrokes: VectorStroke[] = [];

  const interpolateKnotAt = (param: number): VectorKnot => {
    const idx = Math.max(0, Math.min(targetStroke.knots.length - 2, Math.floor(param)));
    const frac = Math.max(0, Math.min(1, param - idx));
    const kA = targetStroke.knots[idx];
    const kB = targetStroke.knots[idx + 1] || kA;
    return {
      x: kA.x + (kB.x - kA.x) * frac,
      y: kA.y + (kB.y - kA.y) * frac,
      pressure: (kA.pressure ?? 1) + ((kB.pressure ?? 1) - (kA.pressure ?? 1)) * frac,
      width: (kA.width ?? 1) + ((kB.width ?? 1) - (kA.width ?? 1)) * frac,
      timestamp: Math.round((kA.timestamp ?? 0) + ((kB.timestamp ?? 0) - (kA.timestamp ?? 0)) * frac),
    };
  };

  // Keep part before leftJunction if significant
  if (leftJunction > 0.05) {
    const leftEndIdx = Math.floor(leftJunction);
    const subKnots = targetStroke.knots.slice(0, leftEndIdx + 1);
    if (leftJunction - leftEndIdx > 0.02) {
      subKnots.push(interpolateKnotAt(leftJunction));
    }
    if (subKnots.length >= 2) {
      remainingStrokes.push({
        ...targetStroke,
        vecNum: 0,
        knots: subKnots,
        bounds: computeStrokeBounds(subKnots),
      });
    }
  }

  // Keep part after rightJunction if significant
  if (rightJunction < targetStroke.knots.length - 1.05) {
    const rightStartIdx = Math.ceil(rightJunction);
    const subKnots = targetStroke.knots.slice(rightStartIdx);
    if (rightStartIdx - rightJunction > 0.02) {
      subKnots.unshift(interpolateKnotAt(rightJunction));
    }
    if (subKnots.length >= 2) {
      remainingStrokes.push({
        ...targetStroke,
        vecNum: 0,
        knots: subKnots,
        bounds: computeStrokeBounds(subKnots),
      });
    }
  }

  return { remainingStrokes, deletedStrokeId: String(targetStroke.vecNum) };
}

/**
 * Execute vector erasing operation across strokes in a layer.
 *
 * In "intersection" mode (Clip Studio Paint style):
 * When eraser hits a stroke, it locates the two nearest bounding intersections
 * (or curve endpoints) and deletes exactly that branch/junction segment!
 */
export function applyVectorEraser(
  eraserKnots: Point2D[],
  eraserRadius: number,
  strokes: VectorStroke[],
  mode: VectorEraserMode = 'intersection'
): { updatedStrokes: VectorStroke[]; deletedIds: string[]; createdStrokes: VectorStroke[] } {
  if (eraserKnots.length === 0 || strokes.length === 0) {
    return { updatedStrokes: strokes, deletedIds: [], createdStrokes: [] };
  }

  const resultStrokes: VectorStroke[] = [];
  const deletedIds: string[] = [];
  const createdStrokes: VectorStroke[] = [];

  for (const stroke of strokes) {
    if (stroke.knots.length < 2) {
      resultStrokes.push(stroke);
      continue;
    }
    // Hidden strokes are preserved but not erasable
    if (stroke.visible === false) {
      resultStrokes.push(stroke);
      continue;
    }

    // Check if eraser trajectory hits this stroke
    let hitSegIndex = -1;
    let hitParam = 0;

    for (let i = 0; i < stroke.knots.length - 1; i++) {
      const p1 = stroke.knots[i];
      const p2 = stroke.knots[i + 1];

      for (const ePt of eraserKnots) {
        const { distance, t } = pointToSegmentDistance(ePt.x, ePt.y, p1.x, p1.y, p2.x, p2.y);
        const strokeRadius = ((p1.width ?? 1) * (1 - t) + (p2.width ?? 1) * t) * 0.5;
        if (distance <= eraserRadius + strokeRadius) {
          hitSegIndex = i;
          hitParam = t;
          break;
        }
      }
      if (hitSegIndex >= 0) break;
    }

    if (hitSegIndex === -1) {
      // Not touched
      resultStrokes.push(stroke);
      continue;
    }

    // Touched!
    if (mode === 'touch') {
      deletedIds.push(String(stroke.vecNum));
      continue;
    }

    if (mode === 'intersection') {
      const { remainingStrokes, deletedStrokeId } = splitStrokeAtIntersection(
        stroke,
        hitSegIndex + hitParam,
        strokes
      );
      deletedIds.push(deletedStrokeId);
      for (const rem of remainingStrokes) {
        createdStrokes.push(rem);
        resultStrokes.push(rem);
      }
    } else {
      // Portion mode: delete touched slice
      deletedIds.push(String(stroke.vecNum));
      // Cut stroke at hitSegIndex
      if (hitSegIndex >= 2) {
        const leftKnots = stroke.knots.slice(0, hitSegIndex);
        const newStroke: VectorStroke = {
          ...stroke,
          vecNum: 0,
          knots: leftKnots,
          bounds: computeStrokeBounds(leftKnots),
        };
        createdStrokes.push(newStroke);
        resultStrokes.push(newStroke);
      }
      if (hitSegIndex + 2 < stroke.knots.length) {
        const rightKnots = stroke.knots.slice(hitSegIndex + 2);
        const newStroke: VectorStroke = {
          ...stroke,
          vecNum: 0,
          knots: rightKnots,
          bounds: computeStrokeBounds(rightKnots),
        };
        createdStrokes.push(newStroke);
        resultStrokes.push(newStroke);
      }
    }
  }

  return { updatedStrokes: resultStrokes, deletedIds, createdStrokes };
}

/**
 * Render a single vector stroke to a Canvas 2D context.
 * True cubic Bézier paths (`curveType === 'bezier'`) use native `ctx.bezierCurveTo()`
 * for filled paths and uniform-width strokes, and adaptive cubic tessellation for variable widths.
 */
export function renderVectorStroke(
  ctx: CanvasRenderingContext2D,
  stroke: VectorStroke
): void {
  if (stroke.visible === false || stroke.knots.length < 2) return;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = stroke.opacity ?? 1.0;

  if (stroke.curveType === 'bezier') {
    const closed = Boolean(stroke.closed);
    if (closed && stroke.fillColor) {
      traceBezierPathOnContext(ctx, stroke.knots, true);
      ctx.fillStyle = stroke.fillColor;
      ctx.fill();
    }

    if (stroke.baseWidth > 0 && stroke.color && stroke.color !== 'none') {
      ctx.strokeStyle = stroke.color;
      if (isUniformWidthBezier(stroke.knots)) {
        traceBezierPathOnContext(ctx, stroke.knots, closed);
        ctx.lineWidth = Math.max(0.5, stroke.knots[0]?.width ?? stroke.baseWidth);
        ctx.stroke();
        ctx.restore();
        return;
      }
      const tessellated = tessellateBezierStroke(stroke, 8);
      for (let i = 0; i < tessellated.length - 1; i++) {
        const k1 = tessellated[i];
        const k2 = tessellated[i + 1];
        ctx.lineWidth = Math.max(0.5, ((k1.width ?? 1) + (k2.width ?? 1)) * 0.5);
        ctx.beginPath();
        ctx.moveTo(k1.x, k1.y);
        ctx.lineTo(k2.x, k2.y);
        ctx.stroke();
      }
    }

    ctx.restore();
    return;
  }

  const tessellated = tessellateStroke(stroke);
  if (tessellated.length < 2) {
    ctx.restore();
    return;
  }

  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;

  for (let i = 0; i < tessellated.length - 1; i++) {
    const k1 = tessellated[i];
    const k2 = tessellated[i + 1];
    const w = ((k1.width ?? 1) + (k2.width ?? 1)) * 0.5;

    ctx.lineWidth = Math.max(0.5, w);
    ctx.beginPath();
    ctx.moveTo(k1.x, k1.y);
    ctx.lineTo(k2.x, k2.y);
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * Render all vector strokes belonging to a layer.
 */
export function renderVectorLayer(
  ctx: CanvasRenderingContext2D,
  strokes: VectorStroke[],
  viewportBounds?: { minX: number; minY: number; maxX: number; maxY: number }
): void {
  for (const stroke of strokes) {
    if (stroke.visible === false) continue;
    // Frustum culling for vector strokes
    if (viewportBounds) {
      if (
        stroke.bounds.maxX < viewportBounds.minX ||
        stroke.bounds.minX > viewportBounds.maxX ||
        stroke.bounds.maxY < viewportBounds.minY ||
        stroke.bounds.minY > viewportBounds.maxY
      ) {
        continue;
      }
    }
    renderVectorStroke(ctx, stroke);
  }
}

/**
 * Simplify a list of vector knots using the Ramer-Douglas-Peucker algorithm.
 * Removes redundant points along straight or smooth curves while preserving pressure and corner details.
 */
export function simplifyPathPoints(knots: VectorKnot[], tolerance = 1.0): VectorKnot[] {
  if (knots.length <= 2) return [...knots];

  const sqTolerance = tolerance * tolerance;

  function simplifySection(startIdx: number, endIdx: number): VectorKnot[] {
    let maxSqDist = 0;
    let index = startIdx;

    const p1 = knots[startIdx];
    const p2 = knots[endIdx];

    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const lenSq = dx * dx + dy * dy;

    for (let i = startIdx + 1; i < endIdx; i++) {
      const p = knots[i];
      let sqDist: number;

      if (lenSq < 1e-9) {
        const dX = p.x - p1.x;
        const dY = p.y - p1.y;
        const dW = ((p.width ?? 1) - (p1.width ?? 1)) * 0.5;
        sqDist = dX * dX + dY * dY + dW * dW;
      } else {
        const t = Math.max(0, Math.min(1, ((p.x - p1.x) * dx + (p.y - p1.y) * dy) / lenSq));
        const projX = p1.x + t * dx;
        const projY = p1.y + t * dy;
        const projW = (p1.width ?? 1) + t * ((p2.width ?? 1) - (p1.width ?? 1));
        const dX = p.x - projX;
        const dY = p.y - projY;
        const dW = ((p.width ?? 1) - projW) * 0.5;
        sqDist = dX * dX + dY * dY + dW * dW;
      }

      if (sqDist > maxSqDist) {
        maxSqDist = sqDist;
        index = i;
      }
    }

    if (maxSqDist > sqTolerance) {
      const left = simplifySection(startIdx, index);
      const right = simplifySection(index, endIdx);
      return left.slice(0, left.length - 1).concat(right);
    } else {
      return [knots[startIdx], knots[endIdx]];
    }
  }

  return simplifySection(0, knots.length - 1);
}

/**
 * Finds the nearest vector stroke and knot index within a maximum distance.
 */
export function findNearestVectorStroke(
  strokes: VectorStroke[],
  point: Point2D,
  maxDist = 30
): { stroke: VectorStroke; knotIndex: number; distance: number } | null {
  let closest: { stroke: VectorStroke; knotIndex: number; distance: number } | null = null;
  let minDist = maxDist;

  for (const stroke of strokes) {
    if (stroke.visible === false) continue;
    // Bounding box pre-check
    if (
      point.x < stroke.bounds.minX - minDist ||
      point.x > stroke.bounds.maxX + minDist ||
      point.y < stroke.bounds.minY - minDist ||
      point.y > stroke.bounds.maxY + minDist
    ) {
      continue;
    }

    for (let i = 0; i < stroke.knots.length; i++) {
      const k = stroke.knots[i];
      const d = Math.hypot(k.x - point.x, k.y - point.y);
      if (d < minDist) {
        minDist = d;
        closest = { stroke, knotIndex: i, distance: d };
      }
      if (i < stroke.knots.length - 1) {
        const nextK = stroke.knots[i + 1];
        const segRes = pointToSegmentDistance(point.x, point.y, k.x, k.y, nextK.x, nextK.y);
        if (segRes.distance < minDist) {
          minDist = segRes.distance;
          closest = {
            stroke,
            knotIndex: segRes.t < 0.5 ? i : i + 1,
            distance: segRes.distance,
          };
        }
      }
    }
  }

  return closest;
}

export interface ListedStroke {
  index: number;
  /** Stroke id and the number of strokes before it with the same id. */
  key: [string, number];
  stroke: VectorStroke;
}

export interface StrokeListChange {
  removed: ListedStroke[];
  added: ListedStroke[];
}

/** Key of each stroke in a list; ids can be missing or doubled. */
function strokeKeys(strokes: VectorStroke[]): [string, number][] {
  const seen = new Map<string, number>();
  return strokes.map(({ vecNum = 0 }) => {
    const count = seen.get(String(vecNum)) ?? 0;
    seen.set(String(vecNum), count + 1);
    return [String(vecNum), count];
  });
}

/**
 * What an edit changed in the stroke list of a layer; a changed stroke is in both lists. The app
 * and Rust apply such changes to their own list, so strokes that others added stay.
 */
export function strokeListChange(before: VectorStroke[], after: VectorStroke[]): StrokeListChange {
  const missingIn = (list: VectorStroke[], other: VectorStroke[]): ListedStroke[] => {
    const others = new Map(strokeKeys(other).map((key, i) => [JSON.stringify(key), other[i]]));
    return strokeKeys(list)
      .map((key, index) => ({ index, key, stroke: list[index] }))
      .filter(({ key, stroke }) => others.get(JSON.stringify(key)) !== stroke);
  };
  return { removed: missingIn(before, after), added: missingIn(after, before) };
}

export function applyStrokeListChange(
  strokes: VectorStroke[],
  { removed, added }: StrokeListChange
): VectorStroke[] {
  const touched = new Set([...removed, ...added].map((s) => JSON.stringify(s.key)));
  const keys = strokeKeys(strokes);
  const next = strokes.filter((_, i) => !touched.has(JSON.stringify(keys[i])));
  for (const s of added) next.splice(s.index, 0, s.stroke);
  return next;
}
