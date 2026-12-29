import type { ComicFrame, Point2D } from '../types/editor';
import { isPointInsidePolygon, signedPolygonArea } from './frameEngine';

/** A frame folder's panels, in layer-stack order (topmost folder first). */
export interface FrameFolderFrames {
  folderId: string;
  frames: ComicFrame[];
}

export interface FrameRef {
  folderId: string;
  frameId: string;
}

/** `edge` / `extend` index i addresses the edge polygon[i] -> polygon[i + 1]. */
export type FrameHandle =
  | { kind: 'vertex'; index: number }
  | { kind: 'edge'; index: number }
  | { kind: 'extend'; index: number }
  | { kind: 'body' };

export interface FrameHit extends FrameRef {
  handle: FrameHandle;
}

/** An edge of another panel on the same gutter line as the dragged edge; it moves along. */
export interface FollowerEdge extends FrameRef {
  edgeIndex: number;
}

export const MIN_FRAME_AREA = 64;

// Screen-pixel sizes of the edit handles; divided by zoom for document space.
export const FRAME_HANDLE_SIZE_PX = 12;
export const FRAME_HANDLE_HIT_PX = 14;
export const FRAME_EXTEND_OFFSET_PX = 26;
export const FRAME_EXTEND_SIZE_PX = 13;
/** Reach of the border of a panel that is not selected, and slack when looking for neighbors. */
const FRAME_BORDER_HIT_PX = 8;

const PARALLEL_COS = Math.cos((2 * Math.PI) / 180);

// Geometry primitives

function sub(a: Point2D, b: Point2D): Point2D {
  return { x: a.x - b.x, y: a.y - b.y };
}

function dot(a: Point2D, b: Point2D): number {
  return a.x * b.x + a.y * b.y;
}

function cross(a: Point2D, b: Point2D): number {
  return a.x * b.y - a.y * b.x;
}

function distToSegment(p: Point2D, a: Point2D, b: Point2D): number {
  const ab = sub(b, a);
  const len2 = dot(ab, ab);
  const t = len2 > 0 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / len2)) : 0;
  return Math.hypot(p.x - (a.x + ab.x * t), p.y - (a.y + ab.y * t));
}

/** Intersection of the infinite lines p1 + t*d1 and p2 + s*d2, or null when parallel. */
function intersectLines(p1: Point2D, d1: Point2D, p2: Point2D, d2: Point2D): Point2D | null {
  const den = cross(d1, d2);
  if (Math.abs(den) < 1e-9) return null;
  const t = cross(sub(p2, p1), d2) / den;
  return { x: p1.x + d1.x * t, y: p1.y + d1.y * t };
}

function segmentsCross(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  const d1 = cross(sub(b, a), sub(c, a));
  const d2 = cross(sub(b, a), sub(d, a));
  const d3 = cross(sub(d, c), sub(a, c));
  const d4 = cross(sub(d, c), sub(b, c));
  return d1 * d2 < 0 && d3 * d4 < 0;
}

/** Unit outward normal of edge i, independent of the polygon's winding. */
export function edgeOutwardNormal(polygon: Point2D[], index: number): Point2D {
  const a = polygon[index];
  const b = polygon[(index + 1) % polygon.length];
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const sign = signedPolygonArea(polygon) >= 0 ? 1 : -1;
  return { x: (sign * (b.y - a.y)) / len, y: (sign * -(b.x - a.x)) / len };
}

export function edgeMidpoint(polygon: Point2D[], index: number): Point2D {
  const a = polygon[index];
  const b = polygon[(index + 1) % polygon.length];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** Center of the yellow extend triangle drawn outside edge i. */
export function extendHandleCenter(polygon: Point2D[], index: number, zoom: number): Point2D {
  const m = edgeMidpoint(polygon, index);
  const n = edgeOutwardNormal(polygon, index);
  const off = FRAME_EXTEND_OFFSET_PX / zoom;
  return { x: m.x + n.x * off, y: m.y + n.y * off };
}

/** Simple, non-degenerate polygon with the original winding. */
export function isValidFramePolygon(polygon: Point2D[], originalSign: number): boolean {
  const n = polygon.length;
  if (n < 3) return false;
  const area = signedPolygonArea(polygon);
  if (Math.sign(area) !== originalSign || Math.abs(area) < MIN_FRAME_AREA) return false;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsCross(polygon[i], polygon[(i + 1) % n], polygon[j], polygon[(j + 1) % n])) {
        return false;
      }
    }
  }
  return true;
}

// Polygon edits

export function translatePolygon(polygon: Point2D[], dx: number, dy: number): Point2D[] {
  return polygon.map((p) => ({ x: p.x + dx, y: p.y + dy }));
}

export function moveVertex(polygon: Point2D[], index: number, to: Point2D): Point2D[] {
  return polygon.map((p, i) => (i === index ? { x: to.x, y: to.y } : p));
}

/**
 * Shifts edge i outward by `delta` along its normal. Its end points slide along the
 * adjacent edges' lines, so neighboring edges keep their angle.
 */
export function moveEdge(polygon: Point2D[], index: number, delta: number): Point2D[] {
  const n = polygon.length;
  const ia = index;
  const ib = (index + 1) % n;
  const a = polygon[ia];
  const b = polygon[ib];
  const nrm = edgeOutwardNormal(polygon, index);
  const dir = sub(b, a);
  const shifted = { x: a.x + nrm.x * delta, y: a.y + nrm.y * delta };
  const prev = polygon[(ia - 1 + n) % n];
  const next = polygon[(ib + 1) % n];
  const na =
    intersectLines(shifted, dir, prev, sub(a, prev)) ?? { x: shifted.x, y: shifted.y };
  const nb =
    intersectLines(shifted, dir, next, sub(b, next)) ??
    { x: b.x + nrm.x * delta, y: b.y + nrm.y * delta };
  return polygon.map((p, i) => (i === ia ? na : i === ib ? nb : p));
}

// Lookup

export function findFrame(
  folders: FrameFolderFrames[],
  ref: FrameRef
): ComicFrame | undefined {
  return folders
    .find((f) => f.folderId === ref.folderId)
    ?.frames.find((fr) => fr.id === ref.frameId);
}

/** Reach of the selected panel's handles, smaller on small panels so their inside can be grabbed. */
function handleReach(polygon: Point2D[], zoom: number): number {
  const shortest = Math.min(
    ...polygon.map((p, i) => {
      const q = polygon[(i + 1) % polygon.length];
      return Math.hypot(q.x - p.x, q.y - p.y);
    })
  );
  const px = Math.min(FRAME_HANDLE_HIT_PX, (shortest * zoom) / 4);
  return Math.max(FRAME_BORDER_HIT_PX, px) / zoom;
}

/**
 * Resolves the handle under `pt`. Handles of the selected panel win; otherwise the
 * topmost panel whose border or interior is hit is returned as a `body` hit.
 */
export function hitTestFrames(
  folders: FrameFolderFrames[],
  selected: FrameRef | null,
  pt: Point2D,
  zoom: number
): FrameHit | null {
  const borderTol = FRAME_BORDER_HIT_PX / zoom;
  const sel = selected ? findFrame(folders, selected) : undefined;
  if (selected && sel && sel.polygon.length >= 3) {
    const poly = sel.polygon;
    const tol = handleReach(poly, zoom);
    const extendTol = FRAME_EXTEND_SIZE_PX / zoom;
    for (let i = 0; i < poly.length; i++) {
      const c = extendHandleCenter(poly, i, zoom);
      if (Math.hypot(pt.x - c.x, pt.y - c.y) <= extendTol) {
        return { ...selected, handle: { kind: 'extend', index: i } };
      }
    }
    for (let i = 0; i < poly.length; i++) {
      if (Math.hypot(pt.x - poly[i].x, pt.y - poly[i].y) <= tol) {
        return { ...selected, handle: { kind: 'vertex', index: i } };
      }
    }
    for (let i = 0; i < poly.length; i++) {
      if (distToSegment(pt, poly[i], poly[(i + 1) % poly.length]) <= tol) {
        return { ...selected, handle: { kind: 'edge', index: i } };
      }
    }
    if (isPointInsidePolygon(pt, poly)) {
      return { ...selected, handle: { kind: 'body' } };
    }
  }
  for (const folder of folders) {
    for (const frame of folder.frames) {
      const poly = frame.polygon;
      if (poly.length < 3) continue;
      let onBorder = false;
      for (let i = 0; i < poly.length && !onBorder; i++) {
        onBorder = distToSegment(pt, poly[i], poly[(i + 1) % poly.length]) <= borderTol;
      }
      if (onBorder || isPointInsidePolygon(pt, poly)) {
        return { folderId: folder.folderId, frameId: frame.id, handle: { kind: 'body' } };
      }
    }
  }
  return null;
}

// Neighbor detection

/** Gutter a panel keeps across an edge: vertical gutter for left/right neighbors. */
export function edgeGutter(frame: ComicFrame, normal: Point2D): number {
  return Math.abs(normal.x) >= Math.abs(normal.y) ? frame.gutterVertical : frame.gutterHorizontal;
}

interface FacingEdge extends FollowerEdge {
  /** Distance from the source edge's line to this edge's line, along the source normal. */
  distance: number;
}

/** Edges of other panels parallel to and facing edge `edgeIndex`, overlapping it along its length. */
function facingEdges(
  folders: FrameFolderFrames[],
  ref: FrameRef,
  polygon: Point2D[],
  edgeIndex: number
): FacingEdge[] {
  const a = polygon[edgeIndex];
  const b = polygon[(edgeIndex + 1) % polygon.length];
  const nrm = edgeOutwardNormal(polygon, edgeIndex);
  const dir = sub(b, a);
  const len = Math.hypot(dir.x, dir.y);
  if (len < 1e-6) return [];
  const u = { x: dir.x / len, y: dir.y / len };
  const out: FacingEdge[] = [];
  for (const folder of folders) {
    for (const frame of folder.frames) {
      if (folder.folderId === ref.folderId && frame.id === ref.frameId) continue;
      const poly = frame.polygon;
      if (poly.length < 3) continue;
      for (let j = 0; j < poly.length; j++) {
        const c = poly[j];
        const d = poly[(j + 1) % poly.length];
        if (dot(edgeOutwardNormal(poly, j), nrm) > -PARALLEL_COS) continue;
        const t0 = dot(sub(c, a), u);
        const t1 = dot(sub(d, a), u);
        if (Math.min(Math.max(t0, t1), len) - Math.max(Math.min(t0, t1), 0) <= 1) continue;
        out.push({
          folderId: folder.folderId,
          frameId: frame.id,
          edgeIndex: j,
          distance: (dot(sub(c, a), nrm) + dot(sub(d, a), nrm)) / 2,
        });
      }
    }
  }
  return out;
}

/** Edges facing edge `edgeIndex` across no more than the panel's gutter plus a tolerance. */
function gutterNeighbors(
  folders: FrameFolderFrames[],
  ref: FrameRef,
  edgeIndex: number,
  zoom: number
): FollowerEdge[] {
  const frame = findFrame(folders, ref);
  if (!frame || frame.polygon.length < 3) return [];
  const nrm = edgeOutwardNormal(frame.polygon, edgeIndex);
  const maxGap = edgeGutter(frame, nrm) * 1.5 + frame.borderWidth + FRAME_BORDER_HIT_PX / zoom;
  return facingEdges(folders, ref, frame.polygon, edgeIndex)
    .filter((e) => e.distance > -1 && e.distance <= maxGap)
    .map(({ folderId, frameId, edgeIndex: idx }) => ({ folderId, frameId, edgeIndex: idx }));
}

/**
 * All edges on the gutter line of edge `edgeIndex`, on both sides. A neighbor can border further
 * panels on the dragged panel's side; they move too, or the neighbor would overlap them.
 */
export function findFollowerEdges(
  folders: FrameFolderFrames[],
  ref: FrameRef,
  edgeIndex: number,
  zoom: number
): FollowerEdge[] {
  const id = (e: FollowerEdge) => `${e.folderId}\u0000${e.frameId}\u0000${e.edgeIndex}`;
  const line: FollowerEdge[] = [{ ...ref, edgeIndex }];
  const seen = new Set(line.map(id));
  for (let i = 0; i < line.length; i++) {
    for (const next of gutterNeighbors(folders, line[i], line[i].edgeIndex, zoom)) {
      if (seen.has(id(next))) continue;
      seen.add(id(next));
      line.push(next);
    }
  }
  return line.slice(1);
}

/** Distance along `nrm` from `p` to the border of the page rectangle (0 when outside). */
function distanceToPageEdge(p: Point2D, nrm: Point2D, width: number, height: number): number {
  let t = Infinity;
  if (nrm.x > 1e-9) t = Math.min(t, (width - p.x) / nrm.x);
  if (nrm.x < -1e-9) t = Math.min(t, -p.x / nrm.x);
  if (nrm.y > 1e-9) t = Math.min(t, (height - p.y) / nrm.y);
  if (nrm.y < -1e-9) t = Math.min(t, -p.y / nrm.y);
  return Number.isFinite(t) ? Math.max(0, t) : 0;
}

/**
 * Outward shift for the yellow extend triangle. The nearest facing panel in front blocks:
 * the edge stops one gutter short of it. With none in front, the edge goes to the page edge.
 * Returns 0 when the edge cannot grow.
 */
export function computeExtendDelta(
  folders: FrameFolderFrames[],
  ref: FrameRef,
  edgeIndex: number,
  pageWidth: number,
  pageHeight: number
): number {
  const frame = findFrame(folders, ref);
  if (!frame || frame.polygon.length < 3) return 0;
  const poly = frame.polygon;
  const nrm = edgeOutwardNormal(poly, edgeIndex);
  const ahead = facingEdges(folders, ref, poly, edgeIndex)
    .map((e) => e.distance)
    .filter((d) => d > 0);
  let delta: number;
  if (ahead.length) {
    delta = Math.min(...ahead) - edgeGutter(frame, nrm);
  } else {
    const a = poly[edgeIndex];
    const b = poly[(edgeIndex + 1) % poly.length];
    delta = Math.max(
      distanceToPageEdge(a, nrm, pageWidth, pageHeight),
      distanceToPageEdge(b, nrm, pageWidth, pageHeight)
    );
  }
  return delta > 1 ? delta : 0;
}

// Folder-level edits

export type FrameEditOp =
  | { kind: 'vertex'; index: number; to: Point2D }
  | { kind: 'edge'; index: number; delta: number; followers: FollowerEdge[] }
  | { kind: 'translate'; dx: number; dy: number };

/**
 * Applies an edit to `base` and returns the changed folders' full frame lists, or null when
 * any resulting polygon would be degenerate or self-intersecting.
 */
export function applyFrameEdit(
  base: FrameFolderFrames[],
  ref: FrameRef,
  op: FrameEditOp
): FrameFolderFrames[] | null {
  const edits = new Map<string, Point2D[]>();
  const key = (r: FrameRef) => `${r.folderId}\u0000${r.frameId}`;
  const target = findFrame(base, ref);
  if (!target) return null;

  if (op.kind === 'vertex') {
    edits.set(key(ref), moveVertex(target.polygon, op.index, op.to));
  } else if (op.kind === 'translate') {
    edits.set(key(ref), translatePolygon(target.polygon, op.dx, op.dy));
  } else {
    const nrm = edgeOutwardNormal(target.polygon, op.index);
    edits.set(key(ref), moveEdge(target.polygon, op.index, op.delta));
    for (const f of op.followers) {
      const k = key(f);
      const poly = edits.get(k) ?? findFrame(base, f)?.polygon;
      if (!poly) continue;
      // Edges across the gutter face the dragged one and shift the opposite way
      const sign = dot(edgeOutwardNormal(poly, f.edgeIndex), nrm) < 0 ? -1 : 1;
      edits.set(k, moveEdge(poly, f.edgeIndex, sign * op.delta));
    }
  }

  const changed: FrameFolderFrames[] = [];
  for (const folder of base) {
    let touched = false;
    const frames = folder.frames.map((fr) => {
      const next = edits.get(key({ folderId: folder.folderId, frameId: fr.id }));
      if (!next) return fr;
      touched = true;
      return { ...fr, polygon: next };
    });
    if (!touched) continue;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i] === folder.frames[i]) continue;
      const sign = Math.sign(signedPolygonArea(folder.frames[i].polygon));
      if (!isValidFramePolygon(frames[i].polygon, sign)) return null;
    }
    changed.push({ folderId: folder.folderId, frames });
  }
  return changed;
}

/** What the canvas overlay draws for the Frame tool's Edit mode. */
export interface FrameEditOverlay {
  selectedPolygon: Point2D[] | null;
  /** Other panels reshaped by the drag in progress (neighbor follow). */
  previewPolygons: Point2D[][];
}
