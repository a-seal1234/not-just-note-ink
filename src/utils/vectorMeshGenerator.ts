/**
 * Vector stroke mesh generator — triangulates committed vector strokes into
 * flat 2D triangles for the GPU vector pass (Phase 2).
 *
 * Single source of truth: uses `vectorStrokeGeometry` for the outline (same
 * Catmull-Rom / pressure / taper / cap/join pipeline as the bake and PDF
 * export), then triangulates the closed polygon into a vertex + index buffer.
 *
 * The mesh is transient runtime data — never persisted to OPFS. Regenerated
 * on commit / load / erase / undo-redo.
 */

import type { VectorStroke } from '../types/editor';
import {
  sanitizeStrokePoints,
  catmullRomResample,
  buildStrokeOutline,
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
 * Triangulate a closed polygon using fan triangulation from vertex 0.
 * Works for convex polygons and most stroke outlines (simple closed curves).
 * Returns null if the polygon has fewer than 3 vertices.
 */
function fanTriangulate(outline: VectorOutlinePoint[]): { vertices: number[]; indices: number[] } | null {
  const n = outline.length;
  if (n < 3) return null;

  const vertices: number[] = [];
  for (const p of outline) {
    vertices.push(p.x, p.y);
  }

  const indices: number[] = [];
  for (let i = 1; i < n - 1; i++) {
    indices.push(0, i, i + 1);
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
    if (stroke.deleted || stroke.knots.length === 0) continue;

    const rawPoints = stroke.knots.map((k) => ({
      x: k.x,
      y: k.y,
      width: k.width,
    }));
    const center: VectorGeometryPoint[] = sanitizeStrokePoints(rawPoints);
    if (center.length === 0) continue;

    const resampled = center.length >= 2 ? catmullRomResample(center) : center;
    const outline = buildStrokeOutline(resampled, {
      capStyle: resolveStrokeCapStyle(stroke),
      joinStyle: resolveStrokeJoinStyle(stroke),
    });
    if (!outline || outline.length < 3) continue;

    const tri = fanTriangulate(outline);
    if (!tri) continue;

    allVertices.push(...tri.vertices);
    for (const idx of tri.indices) {
      allIndices.push(idx + vertexOffset);
    }
    vertexOffset += outline.length;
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