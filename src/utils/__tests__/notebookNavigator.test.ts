import { describe, expect, it } from 'vitest';
import {
  computeFocusWindow,
  computeFocusWindowBounds,
  computeFocusWindowSlots,
  computeNavigatorStripWindow,
  computeStripMetrics,
  computeStripViewportQuad,
  computeStripWorldBounds,
  focusWindowSlotAtPoint,
  stripPointToPageIndex,
  stripPointToWorld,
  stripWindowRects,
  worldPointToStrip,
} from '../notebookNavigator';
import {
  computeViewportWorldRect,
  panToCenterWorldPoint,
  worldPointToScreen,
  type WorldCameraState,
} from '../notebookWorldCamera';
import { computeNotebookWorldLayout } from '../notebookLayout';
import type { NotebookGridSize } from '../notebookContracts';

const A4 = { width: 2480, height: 3508 };
const PAGE_GAP = 28;

function layoutOf(pageCount: number) {
  return computeNotebookWorldLayout(
    Array.from({ length: pageCount }, (_, i) => ({ id: `p${i + 1}`, dimensions: A4 }))
  );
}

function layoutOfPages(
  pageCount: number,
  arrangement: 'linear' | 'spread' | 'grid' | 'cross',
  centerSize: NotebookGridSize = 3
) {
  return computeNotebookWorldLayout(
    Array.from({ length: pageCount }, (_, i) => ({ id: `p${i + 1}`, dimensions: A4 })),
    { arrangement, centerSize }
  );
}

function cam(over: Partial<WorldCameraState> = {}): WorldCameraState {
  return { pan: { x: 0, y: 0 }, zoom: 1, rotation: 0, ...over };
}

describe('computeNavigatorStripWindow', () => {
  it('slices the middle of the notebook as [n-1, n, n+1]', () => {
    const win = computeNavigatorStripWindow(2, 5);
    expect(win).toEqual({ start: 1, end: 3, anchorIndex: 2 });
  });

  it('omits the out-of-bounds page at the notebook start', () => {
    const win = computeNavigatorStripWindow(0, 5);
    expect(win).toEqual({ start: 0, end: 1, anchorIndex: 0 });
  });

  it('omits the out-of-bounds page at the notebook end', () => {
    const win = computeNavigatorStripWindow(4, 5);
    expect(win).toEqual({ start: 3, end: 4, anchorIndex: 4 });
  });

  it('degrades to a single page for a one-page notebook', () => {
    expect(computeNavigatorStripWindow(0, 1)).toEqual({ start: 0, end: 0, anchorIndex: 0 });
  });

  it('clamps out-of-range anchors and invalid input safely', () => {
    expect(computeNavigatorStripWindow(99, 3)).toEqual({ start: 1, end: 2, anchorIndex: 2 });
    expect(computeNavigatorStripWindow(-4, 3)).toEqual({ start: 0, end: 1, anchorIndex: 0 });
    expect(computeNavigatorStripWindow(Number.NaN, 3)).toEqual({
      start: 0,
      end: 1,
      anchorIndex: 0,
    });
    expect(computeNavigatorStripWindow(1, 0)).toEqual({ start: 0, end: 0, anchorIndex: 0 });
  });
});

describe('computeStripWorldBounds', () => {
  it('unions the window rects keeping the layout gap', () => {
    const layout = layoutOf(5);
    const win = computeNavigatorStripWindow(2, 5);
    const bounds = computeStripWorldBounds(layout, win);
    const r1 = layout.rects[1];
    const r3 = layout.rects[3];
    // Vertical stack: union spans from the first window page's top to the last
    // page's bottom, at the single-column width.
    expect(bounds.x).toBe(r1.x);
    expect(bounds.y).toBe(r1.y);
    expect(bounds.width).toBe(A4.width);
    expect(bounds.height).toBe(r3.y + r3.height - r1.y);
  });

  it('grows symmetrically with padding', () => {
    const layout = layoutOf(3);
    const win = computeNavigatorStripWindow(1, 3);
    const plain = computeStripWorldBounds(layout, win);
    const padded = computeStripWorldBounds(layout, win, 10);
    expect(padded.x).toBe(plain.x - 10);
    expect(padded.y).toBe(plain.y - 10);
    expect(padded.width).toBe(plain.width + 20);
    expect(padded.height).toBe(plain.height + 20);
  });

  it('clamps a window beyond the layout and degrades on empty rects', () => {
    const layout = layoutOf(2);
    const bounds = computeStripWorldBounds(layout, { start: 0, end: 9, anchorIndex: 0 });
    expect(bounds.height).toBe(layout.bounds.height);
    const empty = computeStripWorldBounds(
      {
        arrangement: 'linear',
        direction: 'vertical',
        centerSize: 3,
        pageGap: PAGE_GAP,
        slots: [],
        rects: [],
        bounds: layout.bounds,
      },
      { start: 0, end: 0, anchorIndex: 0 }
    );
    expect(empty).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });
});

describe('computeStripMetrics', () => {
  it('fits the strip uniformly and centers it in the stage', () => {
    const layout = layoutOf(3);
    const win = computeNavigatorStripWindow(1, 3);
    const bounds = computeStripWorldBounds(layout, win);
    const metrics = computeStripMetrics(200, 120, bounds);
    // Uniform scale (same factor on both axes), centered with padding.
    const scaleX = (metrics.drawW) / bounds.width;
    const scaleY = (metrics.drawH) / bounds.height;
    expect(scaleX).toBeCloseTo(scaleY, 6);
    expect(metrics.offsetX).toBeCloseTo((200 - metrics.drawW) / 2, 6);
    expect(metrics.offsetY).toBeCloseTo((120 - metrics.drawH) / 2, 6);
    expect(metrics.bounds).toEqual(bounds);
  });

  it('round-trips world points through the strip mapping', () => {
    const layout = layoutOf(3);
    const win = computeNavigatorStripWindow(1, 3);
    const metrics = computeStripMetrics(200, 120, computeStripWorldBounds(layout, win));
    const pts = [
      { x: layout.rects[0].x, y: layout.rects[0].y },
      { x: layout.rects[2].x + layout.rects[2].width, y: layout.rects[2].y + layout.rects[2].height },
      { x: 1234.5, y: 4321.25 },
    ];
    for (const p of pts) {
      const back = stripPointToWorld(worldPointToStrip(p, metrics), metrics);
      expect(back.x).toBeCloseTo(p.x, 6);
      expect(back.y).toBeCloseTo(p.y, 6);
    }
  });
});

describe('computeStripViewportQuad', () => {
  it('projects the viewport World rect across page boundaries', () => {
    const layout = layoutOf(5);
    const [p2] = [layout.rects[1]];
    // Camera centered on page 2 at a zoom where the viewport spans ~1.3 pages
    // vertically: the World rect must cross into the neighbor pages' rects.
    const zoom = 0.15;
    const camera = cam({
      pan: { x: 500, y: 400 },
      zoom,
    });
    const viewportWorld = computeViewportWorldRect(camera, p2, 1000, 700);
    const win = computeNavigatorStripWindow(1, 5);
    const metrics = computeStripMetrics(200, 120, computeStripWorldBounds(layout, win));
    const quad = computeStripViewportQuad(viewportWorld, metrics);

    expect(quad).toHaveLength(4);
    for (const c of quad) {
      expect(Number.isFinite(c.x)).toBe(true);
      expect(Number.isFinite(c.y)).toBe(true);
    }
    // The viewport is wider than one page at this zoom → the quad spans more
    // than a single page's stage height (slides across boundaries).
    const pageStageH = layout.rects[1].height * metrics.scale;
    const quadH = Math.abs(quad[2].y - quad[0].y);
    expect(quadH).toBeGreaterThan(pageStageH);
  });

  it('slides the projected quad as the camera pans', () => {
    const layout = layoutOf(5);
    const [p1] = [layout.rects[0]];
    const win = computeNavigatorStripWindow(0, 5);
    const metrics = computeStripMetrics(200, 120, computeStripWorldBounds(layout, win));
    const cameraA = cam({ pan: { x: 500, y: 300 }, zoom: 0.3 });
    const cameraB = cam({ pan: { x: 500, y: 100 }, zoom: 0.3 });
    const quadA = computeStripViewportQuad(computeViewportWorldRect(cameraA, p1, 1000, 700), metrics);
    const quadB = computeStripViewportQuad(computeViewportWorldRect(cameraB, p1, 1000, 700), metrics);
    // Panning down (pan.y decreases) moves the viewport footprint down the
    // World stack → the strip-local quad shifts down.
    expect(quadB[0].y).toBeGreaterThan(quadA[0].y);
  });
});

describe('Navigator drag-to-pan sync', () => {
  it('centers the clicked World point via panToCenterWorldPoint', () => {
    const layout = layoutOf(5);
    const [p1] = [layout.rects[0]];
    const win = computeNavigatorStripWindow(0, 5);
    const metrics = computeStripMetrics(200, 120, computeStripWorldBounds(layout, win));
    const camera = cam({ pan: { x: 120, y: -260 }, zoom: 0.4, rotation: 15 });

    // Click somewhere on page 3 in the strip: stage-local point → World point →
    // pan that centers it.
    const page3 = layout.rects[2];
    const stageLocal = worldPointToStrip(
      { x: page3.x + 400, y: page3.y + 600 },
      metrics
    );
    const target = stripPointToWorld(stageLocal, metrics);
    const nextPan = panToCenterWorldPoint(target, camera, p1, 1000, 700);
    const centered = worldPointToScreen(target, { ...camera, pan: nextPan }, p1);
    expect(centered.x).toBeCloseTo(500, 3);
    expect(centered.y).toBeCloseTo(350, 3);
  });

  it('maps a strip-local drag point back to the same World point', () => {
    const layout = layoutOf(3);
    const win = computeNavigatorStripWindow(1, 3);
    const metrics = computeStripMetrics(240, 160, computeStripWorldBounds(layout, win));
    const local = { x: metrics.offsetX + metrics.drawW * 0.5, y: metrics.offsetY + metrics.drawH * 0.25 };
    const world = stripPointToWorld(local, metrics);
    const back = worldPointToStrip(world, metrics);
    expect(back.x).toBeCloseTo(local.x, 6);
    expect(back.y).toBeCloseTo(local.y, 6);
  });
});

describe('stripPointToPageIndex / stripWindowRects', () => {
  it('hit-tests window pages and returns null in the gap', () => {
    const layout = layoutOf(3);
    const win = computeNavigatorStripWindow(1, 3);
    const metrics = computeStripMetrics(200, 120, computeStripWorldBounds(layout, win));
    const mid = layout.rects[1];
    const inside = worldPointToStrip(
      { x: mid.x + mid.width / 2, y: mid.y + mid.height / 2 },
      metrics
    );
    expect(stripPointToPageIndex(inside, metrics, layout, win)).toBe(1);
    // A point in the gap between page 1 and page 2 hits nothing.
    const gapY = layout.rects[0].y + layout.rects[0].height + PAGE_GAP / 2;
    const inGap = worldPointToStrip({ x: mid.x + mid.width / 2, y: gapY }, metrics);
    expect(stripPointToPageIndex(inGap, metrics, layout, win)).toBeNull();
  });

  it('lists window rects in order, clamped to the notebook', () => {
    const layout = layoutOf(3);
    const rects = stripWindowRects(layout, computeNavigatorStripWindow(2, 3));
    expect(rects.map((r) => r.index)).toEqual([1, 2]);
  });
});

// ---------------------------------------------------------------------------
// Phase 2A — layout-driven focus window (any arrangement mode)
// ---------------------------------------------------------------------------

describe('computeFocusWindowSlots / computeFocusWindowBounds — linear', () => {
  it('matches the Phase 1 [n-1, n, n+1] window for centerSize 3', () => {
    const layout = layoutOf(5);
    const focus = computeFocusWindowSlots(layout, 2);
    expect(focus.map((s) => s.pageIndex)).toEqual([1, 2, 3]);
    // Focus-window bounds === Phase 1 strip-window bounds, exactly.
    const win = computeNavigatorStripWindow(2, 5);
    expect(computeFocusWindowBounds(layout, 2)).toEqual(computeStripWorldBounds(layout, win));
  });

  it('clamps at the notebook edges and widens with centerSize', () => {
    const layout = layoutOf(5);
    expect(computeFocusWindowSlots(layout, 0).map((s) => s.pageIndex)).toEqual([0, 1]);
    expect(computeFocusWindowSlots(layout, 4).map((s) => s.pageIndex)).toEqual([3, 4]);
    const k5 = layoutOfPages(9, 'linear', 5);
    expect(computeFocusWindowSlots(k5, 4).map((s) => s.pageIndex)).toEqual([2, 3, 4, 5, 6]);
  });

  it('degrades safely on invalid anchors and empty layouts', () => {
    const layout = layoutOf(3);
    expect(computeFocusWindow(layout, Number.NaN).anchorIndex).toBe(0);
    expect(computeFocusWindow(layout, 99).anchorIndex).toBe(2);
    const empty = layoutOfPages(0, 'linear');
    expect(computeFocusWindowSlots(empty, 0)).toEqual([]);
    expect(computeFocusWindowBounds(empty, 0)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });

  it('grows symmetrically with padding', () => {
    const layout = layoutOf(3);
    const plain = computeFocusWindowBounds(layout, 1);
    const padded = computeFocusWindowBounds(layout, 1, 10);
    expect(padded.x).toBe(plain.x - 10);
    expect(padded.y).toBe(plain.y - 10);
    expect(padded.width).toBe(plain.width + 20);
    expect(padded.height).toBe(plain.height + 20);
  });
});

describe('computeFocusWindowSlots — spread', () => {
  it('shows the anchor spread plus its neighbors (r spreads each side)', () => {
    // 6 pages = 3 spreads; anchor page 2 lives in spread 1 → window = all 3 spreads.
    const layout = layoutOfPages(6, 'spread');
    expect(computeFocusWindowSlots(layout, 2).map((s) => s.pageIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    // Anchor page 0 (spread 0) → spreads [0, 1] (no spread -1).
    expect(computeFocusWindowSlots(layout, 0).map((s) => s.pageIndex)).toEqual([0, 1, 2, 3]);
    // Bounds cover the window's rects.
    const bounds = computeFocusWindowBounds(layout, 0);
    expect(bounds.height).toBeLessThan(layout.bounds.height);
  });
});

describe('computeFocusWindowSlots — grid', () => {
  it('shows the K×K Chebyshev neighborhood around the anchor cell', () => {
    const layout = layoutOfPages(9, 'grid');
    // Anchor page 4 = center cell (1,1) → all 9 slots.
    expect(computeFocusWindowSlots(layout, 4).map((s) => s.pageIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // Anchor page 0 = cell (0,0) → cells (0,0),(1,0),(0,1),(1,1) = pages 0,1,3,4.
    expect(computeFocusWindowSlots(layout, 0).map((s) => s.pageIndex)).toEqual([0, 1, 3, 4]);
  });

  it('keeps the world↔strip projection valid for grid windows', () => {
    const layout = layoutOfPages(9, 'grid');
    const bounds = computeFocusWindowBounds(layout, 4);
    const metrics = computeStripMetrics(200, 120, bounds);
    const p4 = layout.rects[4];
    const world = { x: p4.x + p4.width / 2, y: p4.y + p4.height / 2 };
    const back = stripPointToWorld(worldPointToStrip(world, metrics), metrics);
    expect(back.x).toBeCloseTo(world.x, 6);
    expect(back.y).toBeCloseTo(world.y, 6);
  });
});

describe('computeFocusWindowSlots — cross', () => {
  it('shows the anchor cell neighborhood without diagonal quadrants', () => {
    // 12 pages, K=3, focus page 4: the focus page owns the center cell (0,0),
    // so anchoring on it yields the 9 center-block slots. Arm cells sit at
    // Chebyshev distance 2 (excluded) and the diagonal quadrants are empty.
    const layout = computeNotebookWorldLayout(
      Array.from({ length: 12 }, (_, i) => ({ id: `p${i + 1}`, dimensions: A4 })),
      { arrangement: 'cross', centerSize: 3, focusIndex: 4 }
    );
    const window = computeFocusWindowSlots(layout, 4);
    expect(window).toHaveLength(9);
    for (const slot of window) {
      const { gx, gy } = slot.gridCoord!;
      expect(Math.abs(gx) > 1 && Math.abs(gy) > 1).toBe(false);
    }
  });

  it('shows arm slots around an arm anchor (no diagonal drift)', () => {
    const layout = layoutOfPages(12, 'cross');
    // focus=0: the center block holds pages 0-4 and the ↓ arm's first cell
    // (0,2) holds page 5 (c6). Anchoring on it → window = the cells within
    // Chebyshev distance 1: the center-block row (−1,1),(0,1),(1,1) plus the
    // arm cells (0,2),(0,3). The diagonal neighbors (±1,2)/(±1,3) never
    // receive slots in cross, so nothing drifts into the matte.
    const window = computeFocusWindowSlots(layout, 5);
    expect(window.map((s) => s.gridCoord)).toEqual([
      { gx: -1, gy: 1 },
      { gx: 0, gy: 1 },
      { gx: 1, gy: 1 },
      { gx: 0, gy: 2 },
      { gx: 0, gy: 3 },
    ]);
    expect(window.map((s) => s.pageId)).toEqual(['p3', 'p4', 'p5', 'p6', 'p7']);
  });

  it('hit-tests window slots via focusWindowSlotAtPoint (unique slot keys)', () => {
    const layout = layoutOfPages(12, 'cross');
    const window = computeFocusWindowSlots(layout, 4);
    const bounds = computeFocusWindowBounds(layout, 4);
    const metrics = computeStripMetrics(200, 120, bounds);
    // A point inside the center-block slot for page 4 (cell (0,0)).
    const centerSlot = window.find((s) => s.pageIndex === 4)!;
    const inside = worldPointToStrip(
      { x: centerSlot.rect.x + centerSlot.rect.width / 2, y: centerSlot.rect.y + centerSlot.rect.height / 2 },
      metrics
    );
    expect(focusWindowSlotAtPoint(inside, metrics, window)?.slotId).toBe(centerSlot.slotId);
    // A point outside every window slot hits nothing.
    const outside = worldPointToStrip({ x: bounds.x - 50, y: bounds.y - 50 }, metrics);
    expect(focusWindowSlotAtPoint(outside, metrics, window)).toBeNull();
  });
});