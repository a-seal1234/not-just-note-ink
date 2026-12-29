import { describe, expect, it } from 'vitest';
import type { ComicFrame, Point2D } from '../../types/editor';
import {
  applyFrameEdit,
  computeExtendDelta,
  edgeOutwardNormal,
  findFollowerEdges,
  hitTestFrames,
  isValidFramePolygon,
  moveEdge,
  type FrameFolderFrames,
} from '../frameEditGeometry';

// Rect edges: 0 top, 1 right, 2 bottom, 3 left
function rect(id: string, folderId: string, x: number, y: number, w: number, h: number): ComicFrame {
  return {
    id,
    layerId: folderId,
    polygon: [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ],
    borderWidth: 4,
    gutterVertical: 40,
    gutterHorizontal: 60,
    clipChildren: true,
    fillBackground: true,
    fillColor: '#ffffff',
    strokeColor: '#000000',
  };
}

const PAGE = 1000;

// Two panels side by side with a 40 px vertical gutter, a third below them in another folder
function layout(): FrameFolderFrames[] {
  return [
    {
      folderId: 'f1',
      frames: [rect('a', 'f1', 100, 100, 380, 400), rect('b', 'f1', 520, 100, 380, 400)],
    },
    { folderId: 'f2', frames: [rect('c', 'f2', 100, 560, 800, 340)] },
  ];
}

const A = { folderId: 'f1', frameId: 'a' };
const B = { folderId: 'f1', frameId: 'b' };
const C = { folderId: 'f2', frameId: 'c' };

function frameOf(folders: FrameFolderFrames[], folderId: string, id: string): Point2D[] {
  const f = folders.find((x) => x.folderId === folderId)?.frames.find((fr) => fr.id === id);
  if (!f) throw new Error(`missing ${id}`);
  return f.polygon;
}

describe('frameEditGeometry', () => {
  it('computes outward normals for both windings', () => {
    const cw = rect('a', 'f', 0, 0, 100, 100).polygon;
    expect(edgeOutwardNormal(cw, 0).y).toBeCloseTo(-1);
    expect(edgeOutwardNormal(cw, 1).x).toBeCloseTo(1);
    const ccw = [...cw].reverse();
    // Reversed: edge 0 runs along the bottom side, its outside is +y
    expect(edgeOutwardNormal(ccw, 0).y).toBeCloseTo(1);
    expect(edgeOutwardNormal(ccw, 1).x).toBeCloseTo(1);
  });

  it('moves an edge along its normal and keeps adjacent edge angles', () => {
    const square = rect('a', 'f', 0, 0, 100, 100).polygon;
    expect(moveEdge(square, 1, 20)).toEqual([
      { x: 0, y: 0 },
      { x: 120, y: 0 },
      { x: 120, y: 100 },
      { x: 0, y: 100 },
    ]);
    // Trapezoid: the moved bottom edge's corners slide along the slanted sides
    const trap = [
      { x: 20, y: 0 },
      { x: 80, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    const moved = moveEdge(trap, 2, 50);
    expect(moved[2].x).toBeCloseTo(110);
    expect(moved[2].y).toBeCloseTo(150);
    expect(moved[3].x).toBeCloseTo(-10);
    expect(moved[3].y).toBeCloseTo(150);
  });

  it('rejects collapsed and self-intersecting polygons', () => {
    const square = rect('a', 'f', 0, 0, 100, 100).polygon;
    expect(isValidFramePolygon(square, 1)).toBe(true);
    expect(isValidFramePolygon(moveEdge(square, 1, -100), 1)).toBe(false);
    const bowtie = [square[0], square[2], square[1], square[3]];
    expect(isValidFramePolygon(bowtie, Math.sign(1))).toBe(false);
  });

  it('hit-tests handles of the selected panel before other panels', () => {
    const folders = layout();
    // Unselected: any border or interior hit selects the topmost panel
    expect(hitTestFrames(folders, null, { x: 300, y: 300 }, 1)).toEqual({
      ...A,
      handle: { kind: 'body' },
    });
    expect(hitTestFrames(folders, null, { x: 500, y: 300 }, 1)).toBeNull();
    // Selected: vertex, edge and extend triangle (26 px outside the right edge midpoint)
    expect(hitTestFrames(folders, A, { x: 103, y: 98 }, 1)?.handle).toEqual({
      kind: 'vertex',
      index: 0,
    });
    expect(hitTestFrames(folders, A, { x: 482, y: 200 }, 1)?.handle).toEqual({
      kind: 'edge',
      index: 1,
    });
    expect(hitTestFrames(folders, A, { x: 506, y: 300 }, 1)?.handle).toEqual({
      kind: 'extend',
      index: 1,
    });
    // Handles are easy to hit: 12 px next to the corner or the edge is enough
    expect(hitTestFrames(folders, A, { x: 88, y: 100 }, 1)?.handle.kind).toBe('vertex');
    expect(hitTestFrames(folders, A, { x: 468, y: 200 }, 1)?.handle.kind).toBe('edge');
    // A panel that is small on the screen can still be moved by its inside
    expect(hitTestFrames(folders, A, { x: 290, y: 300 }, 0.06)?.handle.kind).toBe('body');
    // Tolerance scales with zoom: 10 doc px is a miss at 2x zoom
    expect(hitTestFrames(folders, A, { x: 490, y: 200 }, 2)?.handle.kind).not.toBe('edge');
  });

  it('finds panels across the gutter, including other folders', () => {
    const folders = layout();
    expect(findFollowerEdges(folders, A, 1, 1)).toEqual([{ ...B, edgeIndex: 3 }]);
    // Bottom of A faces the top of C (60 px horizontal gutter, other folder), which also borders B
    expect(findFollowerEdges(folders, A, 2, 1)).toEqual([
      { ...C, edgeIndex: 0 },
      { ...B, edgeIndex: 2 },
    ]);
    // Top of A faces nothing
    expect(findFollowerEdges(folders, A, 0, 1)).toEqual([]);
  });

  it('drags an edge with its neighbor so the gutter stays constant', () => {
    const folders = layout();
    const followers = findFollowerEdges(folders, A, 1, 1);
    const result = applyFrameEdit(folders, A, { kind: 'edge', index: 1, delta: 50, followers });
    expect(result).not.toBeNull();
    const a = frameOf(result!, 'f1', 'a');
    const b = frameOf(result!, 'f1', 'b');
    expect(a[1].x).toBeCloseTo(530);
    expect(b[0].x).toBeCloseTo(570);
    expect(b[0].x - a[1].x).toBeCloseTo(40);
    // Only the folder that changed is returned
    expect(result!.map((f) => f.folderId)).toEqual(['f1']);
  });

  it('returns every changed folder when a follower lives in another folder', () => {
    const folders = layout();
    const followers = findFollowerEdges(folders, A, 2, 1);
    const result = applyFrameEdit(folders, A, { kind: 'edge', index: 2, delta: -30, followers });
    expect(result!.map((f) => f.folderId).sort()).toEqual(['f1', 'f2']);
    expect(frameOf(result!, 'f2', 'c')[0].y).toBeCloseTo(530);
  });

  it('moves every panel on the gutter line so none overlap', () => {
    // C spans the full width below A and B: dragging A's bottom moves C's top and B's bottom
    const folders = layout();
    const followers = findFollowerEdges(folders, A, 2, 1);
    expect(followers).toHaveLength(2);
    const result = applyFrameEdit(folders, A, { kind: 'edge', index: 2, delta: -30, followers })!;
    expect(frameOf(result, 'f1', 'a')[2].y).toBeCloseTo(470);
    expect(frameOf(result, 'f1', 'b')[2].y).toBeCloseTo(470);
    expect(frameOf(result, 'f2', 'c')[0].y).toBeCloseTo(530);
  });

  it('refuses an edit that collapses a follower', () => {
    const folders = layout();
    const followers = findFollowerEdges(folders, A, 1, 1);
    expect(
      applyFrameEdit(folders, A, { kind: 'edge', index: 1, delta: 400, followers })
    ).toBeNull();
  });

  it('moves a corner or the whole panel on its own', () => {
    const folders = layout();
    const corner = applyFrameEdit(folders, A, { kind: 'vertex', index: 2, to: { x: 450, y: 520 } });
    expect(frameOf(corner!, 'f1', 'a')[2]).toEqual({ x: 450, y: 520 });
    const moved = applyFrameEdit(folders, B, { kind: 'translate', dx: 10, dy: -5 });
    expect(frameOf(moved!, 'f1', 'b')[0]).toEqual({ x: 530, y: 95 });
    expect(frameOf(moved!, 'f1', 'a')).toBe(frameOf(folders, 'f1', 'a'));
  });

  it('extends toward the nearest panel minus the gutter, else to the page edge', () => {
    const folders = layout();
    // A's right edge already sits one gutter from B: B blocks, nothing to do
    expect(computeExtendDelta(folders, A, 1, PAGE, PAGE)).toBe(0);
    // B's right edge has no panel in front: grows to the page edge
    expect(computeExtendDelta(folders, B, 1, PAGE, PAGE)).toBeCloseTo(100);
    // A's top edge has no panel above: grows to the page edge
    expect(computeExtendDelta(folders, A, 0, PAGE, PAGE)).toBeCloseTo(100);
    // Shrink A, then its right edge stops one gutter short of B
    const narrowed = applyFrameEdit(folders, A, { kind: 'edge', index: 1, delta: -100, followers: [] })!;
    const merged = [narrowed[0], folders[1]];
    expect(computeExtendDelta(merged, A, 1, PAGE, PAGE)).toBeCloseTo(100);
  });
});
