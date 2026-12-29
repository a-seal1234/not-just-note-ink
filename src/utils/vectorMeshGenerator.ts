/**
 * Vector stroke mesh generator — triangulates committed vector strokes into
 * flat 2D triangles for the GPU vector pass (Phase 2).
 *
 * Single source of truth: uses `vectorStrokeGeometry` for the outline (same
 * Catmull-Rom / pressure / taper / cap/join pipeline as the bake and PDF
 * export), then triangulates via a QUAD STRIP along the centerline (not a
 * triangle fan from vertex 0 — that produces chord-crossing triangles on
 * concave outlines like L-shapes and curves).
 *
 * The mesh is transient runtime data — never persisted to OPFS. Regenerated
 * on commit / load / erase / undo-redo.
 */

import type { VectorStroke } from '../types/editor';
import {
  sanitizeStrokePoints,
  catmullRomResample,
  computeStrokeSides,
  resolveStrokeCapStyle,
  resolveStrokeJoinStyle,
  type VectorGeometryPoint,
  type VectorOutlinePoint,
} from './vectorStrokeGeometry';

export interface VectorMeshData {
  /** Vertex positions: [x, y, x, y, ...] in document coordinates (f64). */
  vertices: Float64Array;
  /** Triangle indices: [i0, i1, i2, ...] into the vertex array. */
  indices: Uint32Array;
}

/**
 * Triangulate a stroke as a QUAD STRIP along the centerline + fan-triangulated
 * caps at both ends. Each segment i→i+1 produces exactly 2 triangles:
 *   (left[i], right[i], left[i+1]) and (right[i], right[i+1], left[i+1]).
 *
 * Unlike the old triangle fan from vertex 0, this NEVER creates
 * chord-crossing triangles on concave outlines (L-shapes, C-curves, etc.) —
 * every triangle is a local quad half, so the fill stays inside the stroke.
 */
function quadStripTriangulate(
  left: VectorOutlinePoint[],
  right: VectorOutlinePoint[],
  center: VectorGeometryPoint[],
  capStyle: 'round' | 'butt' | 'square'
): { vertices: number[]; indices: number[] } | null {
  const n = left.length;
  if (n < 2 || right.length !== n) return null;

  const vertices: number[] = [];
  const indices: number[] = [];

  // Vertex layout: left[0..n-1], right[0..n-1], then cap geometry.
  for (let i = 0; i < n; i++) {
    vertices.push(left[i].x, left[i].y);
  }
  const rOff = n; // right side starts at index n
  for (let i = 0; i < n; i++) {
    vertices.push(right[i].x, right[i].y);
  }

  // Quad strip: 2 triangles per segment.
  for (let i = 0; i < n - 1; i++) {
    const l0 = i;
    const r0 = rOff + i;
    const l1 = i + 1;
    const r1 = rOff + i + 1;
    indices.push(l0, r0, l1); // triangle 1
    indices.push(r0, r1, l1); // triangle 2
  }

  // End cap (fan from center[last] through semicircle/square to right[n-1]).
  if (capStyle !== 'butt' && n >= 2 && center.length >= 2) {
    const c = center[center.length - 1];
    const h = c.w / 2;
    if (h > 0) {
      // Tangent at the end (one-sided).
      let tx = c.x - center[center.length - 2].x;
      let ty = c.y - center[center.length - 2].y;
      const tl = Math.hypot(tx, ty);
      if (tl < 1e-9) { tx = 1; ty = 0; } else { tx /= tl; ty /= tl; }
      const nx = -ty;
      const ny = tx;

      const capStart = vertices.length / 2;
      if (capStyle === 'square') {
        // Two corners: extend by h along tangent.
        vertices.push(
          c.x + nx * h + tx * h, c.y + ny * h + ty * h,
          c.x - nx * h + tx * h, c.y - ny * h + ty * h
        );
        // Fan from center: (center, left[n-1], corner+) and (center, corner+, corner-) and (center, corner-, right[n-1])
        // But the quad strip already has left[n-1] and right[n-1]. We add 2 corner vertices.
        const cIdx = capStart; // corner+
        const cIdx2 = capStart + 1; // corner-
        const lLast = n - 1;
        const rLast = rOff + n - 1;
        // The cap quad: left[n-1] → corner+ → corner- → right[n-1]
        indices.push(lLast, cIdx, cIdx2);
        indices.push(lLast, cIdx2, rLast);
      } else {
        // round: semicircle sweep (endpoints excluded — quad strip provides them)
        const segs = Math.min(16, Math.max(4, Math.round(h)));
        for (let k = 1; k < segs; k++) {
          const theta = (Math.PI * k) / segs;
          const cos = Math.cos(theta);
          const sin = Math.sin(theta);
          vertices.push(
            c.x + h * (cos * nx + sin * tx),
            c.y + h * (cos * ny + sin * ty)
          );
        }
        // Fan from center[n-1] (which is center, not in vertex list — use the
        // quad strip's last left/right as the fan base).
        // Actually: fan from the center point. Add center as a vertex.
        const centerIdx = vertices.length / 2;
        vertices.push(c.x, c.y);
        const lLast = n - 1;
        const rLast = rOff + n - 1;
        const semiStart = capStart;
        const semiEnd = semiStart + (segs - 2); // last semicircle point index
        // Fan: (center, left[n-1], semi[0]), (center, semi[0], semi[1]), ..., (center, semi[k], right[n-1])
        indices.push(centerIdx, lLast, semiStart);
        for (let k = semiStart; k < semiEnd; k++) {
          indices.push(centerIdx, k, k + 1);
        }
        indices.push(centerIdx, semiEnd, rLast);
      }
    }
  }

  // Start cap (fan from center[0] through semicircle/square to left[0]).
  if (capStyle !== 'butt' && n >= 2) {
    const c = center[0];
    const h = c.w / 2;
    if (h > 0) {
      // Tangent at the start (one-sided).
      let tx = center[1].x - center[0].x;
      let ty = center[1].y - center[0].y;
      const tl = Math.hypot(tx, ty);
      if (tl < 1e-9) { tx = 1; ty = 0; } else { tx /= tl; ty /= tl; }
      const nx = -ty;
      const ny = tx;

      const capStart = vertices.length / 2;
      if (capStyle === 'square') {
        vertices.push(
          c.x + nx * h - tx * h, c.y + ny * h - ty * h,
          c.x - nx * h - tx * h, c.y - ny * h - ty * h
        );
        const cIdx = capStart;
        const cIdx2 = capStart + 1;
        const lFirst = 0;
        const rFirst = rOff;
        // The cap quad: right[0] → corner- → corner+ → left[0]
        indices.push(rFirst, cIdx2, cIdx);
        indices.push(rFirst, cIdx, lFirst);
      } else {
        // round: semicircle sweep
        const segs = Math.min(16, Math.max(4, Math.round(h)));
        for (let k = 1; k < segs; k++) {
          const theta = (Math.PI * k) / segs;
          const cos = Math.cos(theta);
          const sin = Math.sin(theta);
          vertices.push(
            c.x + h * (cos * nx - sin * tx),
            c.y + h * (cos * ny - sin * ty)
          );
        }
        const centerIdx = vertices.length / 2;
        vertices.push(c.x, c.y);
        const lFirst = 0;
        const rFirst = rOff;
        const semiStart = capStart;
        const semiEnd = semiStart + (segs - 2);
        // Fan: (center, right[0], semi[0]), ..., (center, semi[k], left[0])
        indices.push(centerIdx, rFirst, semiStart);
        for (let k = semiStart; k < semiEnd; k++) {
          indices.push(centerIdx, k, k + 1);
        }
        indices.push(centerIdx, semiEnd, lFirst);
      }
    }
  }

  return { vertices, indices };
}

/**
 * Generate a triangulated mesh for all visible strokes of a vector layer.
 *
 * Each stroke is independently outlined and triangulated. Strokes are
 * concatenated into a single vertex/index buffer (with index offsets).
 * Returns null if there are no visible strokes.
 */
export function generateVectorLayerMesh(strokes: VectorStroke[] | undefined): VectorMeshData | null {
  if (!strokes || strokes.length === 0) return null;

  const allVertices: number[] = [];
  const allIndices: number[] = [];
  let vertexOffset = 0;

  for (const stroke of strokes) {
    if (stroke.visible === false || stroke.knots.length === 0) continue;

    const rawPoints = stroke.knots.map((k) => ({
      x: k.x,
      y: k.y,
      width: k.width,
    }));
    const center: VectorGeometryPoint[] = sanitizeStrokePoints(rawPoints);
    if (center.length === 0) continue;

    const resampled = center.length >= 2 ? catmullRomResample(center) : center;

    // Single-point tap: a filled dot (round cap of zero length).
    if (resampled.length === 1) {
      const r = resampled[0].w / 2;
      if (r <= 0) continue;
      const capStyle = resolveStrokeCapStyle(stroke);
      if (capStyle === 'butt') continue;
      const dot: VectorOutlinePoint[] = [];
      if (capStyle === 'square') {
        dot.push(
          { x: resampled[0].x - r, y: resampled[0].y - r },
          { x: resampled[0].x + r, y: resampled[0].y - r },
          { x: resampled[0].x + r, y: resampled[0].y + r },
          { x: resampled[0].x - r, y: resampled[0].y + r }
        );
      } else {
        const segs = 12;
        for (let k = 0; k < segs; k++) {
          const a = (2 * Math.PI * k) / segs;
          dot.push({
            x: resampled[0].x + r * Math.cos(a),
            y: resampled[0].y + r * Math.sin(a),
          });
        }
      }
      // Fan triangulate the dot (convex — fan is valid).
      for (const p of dot) {
        allVertices.push(p.x, p.y);
      }
      for (let i = 1; i < dot.length - 1; i++) {
        allIndices.push(vertexOffset, vertexOffset + i, vertexOffset + i + 1);
      }
      vertexOffset += dot.length;
      continue;
    }

    const sides = computeStrokeSides(resampled, resolveStrokeJoinStyle(stroke));
    if (!sides) continue;

    const tri = quadStripTriangulate(
      sides.left,
      sides.right,
      resampled,
      resolveStrokeCapStyle(stroke)
    );
    if (!tri) continue;

    allVertices.push(...tri.vertices);
    for (const idx of tri.indices) {
      allIndices.push(idx + vertexOffset);
    }
    vertexOffset += tri.vertices.length / 2;
  }

  if (allVertices.length === 0) return null;

  return {
    vertices: new Float64Array(allVertices),
    indices: new Uint32Array(allIndices),
  };
}

/**
 * Generate a mesh for a single stroke (used for live preview parity checks).
 */
export function generateSingleStrokeMesh(stroke: VectorStroke): VectorMeshData | null {
  return generateVectorLayerMesh([stroke]);
}