/**
 * Continuous Scroll — Phase 1 (Commit C) + Phase 2A: World-Space camera
 * mapping tests.
 *
 * Verifies world↔screen round-trips (rotation/flip/zoom), viewport-center
 * resolution for anchor hysteresis, center-on-page pans (NotebookPageNav
 * jumps), the continuous-scroll world-bounds pan clamp, the Phase 2A dynamic
 * minZoom formula and the arm-aware cross clamp.
 */

import { describe, expect, it } from 'vitest';
import { canvasToScreen } from '../canvasUtils';
import {
  buildEngineNeighborSlots,
  buildEngineWorldLayout,
  clampPanToWorldBounds,
  clampPanToWorldClamp,
  computeDynamicMinZoom,
  computeRecenteredCamera,
  computeViewportWorldRect,
  computeWorldMinVisibleMargin,
  handoffPanCompensation,
  pageWorldCenter,
  panToCenterWorldPoint,
  screenToWorldPoint,
  toActiveRelativeTuple,
  viewportCenterToWorld,
  worldPointToScreen,
  WORLD_MIN_VISIBLE_MARGIN_PX,
  type WorldCameraState,
} from '../notebookWorldCamera';
import { computeNotebookWorldLayout, resolveAnchorPage } from '../notebookLayout';
import { DYNAMIC_MIN_ZOOM_FLOOR } from '../notebookContracts';

const A4 = { width: 2480, height: 3508 };

function cam(over: Partial<WorldCameraState> = {}): WorldCameraState {
  return {
    pan: { x: 500, y: 325 },
    zoom: 1,
    rotation: 0,
    flipX: false,
    flipY: false,
    ...over,
  };
}

describe('worldPointToScreen / screenToWorldPoint', () => {
  const layout = computeNotebookWorldLayout([
    { id: 'p1', dimensions: A4 },
    { id: 'p2', dimensions: A4 },
  ]);
  const p1 = layout.rects[0];
  const p2 = layout.rects[1];

  it('round-trips world points across rotations, flips and zooms', () => {
    const cams: WorldCameraState[] = [
      cam(),
      cam({ zoom: 2.75, rotation: 37.5 }),
      cam({ zoom: 0.15, rotation: -142.25, flipY: true }),
      cam({ zoom: 4, rotation: 180, flipX: true, flipY: true }),
    ];
    const points = [
      { x: p1.x, y: p1.y },
      { x: p2.x + p2.width, y: p2.y + p2.height },
      pageWorldCenter(p2),
      { x: p1.x + 317.25, y: p1.y + 1189.75 },
    ];
    for (const c of cams) {
      for (const pt of points) {
        const screen = worldPointToScreen(pt, c, p1);
        const back = screenToWorldPoint(screen, c, p1);
        expect(back.x).toBeCloseTo(pt.x, 6);
        expect(back.y).toBeCloseTo(pt.y, 6);
      }
    }
  });

  it('matches canvasToScreen composed with the active page offset', () => {
    const c = cam({ zoom: 1.5, rotation: 30 });
    const world = { x: p2.x + 100, y: p2.y + 200 };
    const viaHelper = worldPointToScreen(world, c, p1);
    const viaUtil = canvasToScreen(
      world.x - p1.x,
      world.y - p1.y,
      c.pan,
      c.zoom,
      c.rotation,
      { width: p1.width, height: p1.height },
      false,
      false
    );
    expect(viaHelper).toEqual(viaUtil);
  });

  it('maps the active page center to `pan` (rotation 0)', () => {
    const c = cam({ pan: { x: 412.5, y: 298.75 }, zoom: 3.5 });
    const screen = worldPointToScreen(pageWorldCenter(p1), c, p1);
    expect(screen.x).toBeCloseTo(412.5, 6);
    expect(screen.y).toBeCloseTo(298.75, 6);
  });
});

describe('viewportCenterToWorld', () => {
  const layout = computeNotebookWorldLayout([{ id: 'p1', dimensions: A4 }]);
  const p1 = layout.rects[0];

  it('returns the active page center when pan sits at the viewport center', () => {
    const c = cam({ pan: { x: 500, y: 325 }, zoom: 2 });
    const center = viewportCenterToWorld(c, p1, 1000, 650);
    expect(center.x).toBeCloseTo(pageWorldCenter(p1).x, 6);
    expect(center.y).toBeCloseTo(pageWorldCenter(p1).y, 6);
  });

  it('tracks world position as the camera pans (anchor hysteresis input)', () => {
    const twoPage = computeNotebookWorldLayout([
      { id: 'p1', dimensions: A4 },
      { id: 'p2', dimensions: A4 },
    ]);
    const rect = twoPage.rects[0];
    // Pan the artboard DOWN by 400px → the viewport center moves UP in world
    // space (pan.y increase = content moves down = camera moves up).
    const c = cam({ pan: { x: 500, y: 325 + 400 }, zoom: 1 });
    const center = viewportCenterToWorld(c, rect, 1000, 650);
    expect(center.y).toBeCloseTo(pageWorldCenter(rect).y - 400, 6);
  });
});

describe('computeViewportWorldRect', () => {
  const layout = computeNotebookWorldLayout([{ id: 'p1', dimensions: A4 }]);
  const p1 = layout.rects[0];

  it('spans exactly one viewport at zoom 1, rotation 0', () => {
    // Pan = artboard center's SCREEN position; (400,300) puts the page center
    // at the center of an 800x600 viewport.
    const c = cam({ pan: { x: 400, y: 300 }, zoom: 1 });
    const view = computeViewportWorldRect(c, p1, 800, 600);
    expect(view.x).toBeCloseTo(1240 - 400, 6);
    expect(view.y).toBeCloseTo(1754 - 300, 6);
    expect(view.width).toBeCloseTo(800, 6);
    expect(view.height).toBeCloseTo(600, 6);
  });

  it('scales with zoom and swaps axes under 90° rotation', () => {
    const c = cam({ pan: { x: 400, y: 300 }, zoom: 2, rotation: 90 });
    const view = computeViewportWorldRect(c, p1, 800, 600);
    // At zoom 2 the viewport covers 400x300 doc px; rotated 90° the AABB swaps.
    expect(view.width).toBeCloseTo(300, 6);
    expect(view.height).toBeCloseTo(400, 6);
  });

  it('recovers a sane zero-sized rect on a degenerate camera', () => {
    const c = cam({
      pan: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
      zoom: 0,
      rotation: Number.NaN,
    });
    const view = computeViewportWorldRect(c, p1, 800, 600);
    // Degenerate pan => fallback centers the viewport on the active page.
    const center = pageWorldCenter(p1);
    expect(view.x).toBeCloseTo(center.x, 6);
    expect(view.y).toBeCloseTo(center.y, 6);
    expect(view.width).toBe(0);
    expect(view.height).toBe(0);
  });
});

describe('panToCenterWorldPoint', () => {
  const layout = computeNotebookWorldLayout([
    { id: 'p1', dimensions: A4 },
    { id: 'p2', dimensions: A4 },
    { id: 'p3', dimensions: A4 },
  ]);
  const [p1, , p3] = layout.rects;

  it('centers the target world point without touching zoom/rotation', () => {
    const c = cam({ zoom: 0.4, rotation: 25 });
    const target = pageWorldCenter(p3);
    const pan = panToCenterWorldPoint(target, c, p1, 1000, 650);
    const screen = worldPointToScreen(target, { ...c, pan }, p1);
    expect(screen.x).toBeCloseTo(500, 6);
    expect(screen.y).toBeCloseTo(325, 6);
  });

  it('keeps the camera on the active page (no world jump) for same-page targets', () => {
    const c = cam({ pan: { x: 480, y: 300 }, zoom: 1.2, rotation: 10 });
    const target = pageWorldCenter(p1);
    const pan = panToCenterWorldPoint(target, c, p1, 1000, 650);
    // Centering the active page's own center at the viewport center is a pure
    // pan translation — zoom/rotation are untouched by construction.
    expect(pan.x).not.toBe(c.pan.x);
    const screen = worldPointToScreen(target, { ...c, pan }, p1);
    expect(screen.x).toBeCloseTo(500, 6);
  });
});

describe('clampPanToWorldBounds', () => {
  const layout = computeNotebookWorldLayout([
    { id: 'p1', dimensions: A4 },
    { id: 'p2', dimensions: A4 },
    { id: 'p3', dimensions: A4 },
  ]);
  const [p1] = layout.rects;
  const bounds = layout.bounds; // 2480 × 10580, active page = top page

  it('passes through pans that keep the world bounds comfortably visible', () => {
    const c = { zoom: 0.05, rotation: 0 };
    const pan = { x: 400, y: 325 };
    expect(clampPanToWorldBounds(pan, c.zoom, c.rotation, bounds, p1, 1000, 650)).toEqual(pan);
  });

  it('clamps extreme down-scroll so a viewport-relative strip of the world bounds stays visible', () => {
    const zoom = 0.312;
    const clamped = clampPanToWorldBounds(
      { x: 0, y: -100_000 },
      zoom,
      0,
      bounds,
      p1,
      1000,
      650
    );
    // World bounds' bottom edge must sit inside the top viewport edge by at
    // least the viewport-relative margin (35% of 650px, floor 64px) — the
    // overscroll into empty matte past the last page stays bounded.
    const minVisY = computeWorldMinVisibleMargin(650);
    const bottomScreen = worldPointToScreen(
      { x: 0, y: bounds.y + bounds.height },
      { pan: clamped, zoom, rotation: 0 },
      p1
    );
    expect(bottomScreen.y).toBeGreaterThanOrEqual(minVisY - 1e-3);
    expect(minVisY).toBeGreaterThan(WORLD_MIN_VISIBLE_MARGIN_PX);
    // ...and the clamp must actually engage (extreme pan was reduced).
    expect(clamped.y).toBeGreaterThan(-100_000);
  });

  it('clamps extreme up-scroll so a viewport-relative strip stays visible', () => {
    const zoom = 0.312;
    const clamped = clampPanToWorldBounds(
      { x: 0, y: 100_000 },
      zoom,
      0,
      bounds,
      p1,
      1000,
      650
    );
    const minVisY = computeWorldMinVisibleMargin(650);
    const topScreen = worldPointToScreen(
      { x: 0, y: bounds.y },
      { pan: clamped, zoom, rotation: 0 },
      p1
    );
    expect(topScreen.y).toBeLessThanOrEqual(650 - minVisY + 1e-3);
  });

  it('caps the viewport-relative margin at half the viewport extent', () => {
    // 35% of a huge extent stays under the 50% cap.
    expect(computeWorldMinVisibleMargin(4000)).toBe(1400);
    // An oversized explicit margin is capped at half the extent.
    expect(computeWorldMinVisibleMargin(4000, 3000)).toBe(2000);
    // Tiny extent: the half-extent cap binds before the 64px floor.
    expect(computeWorldMinVisibleMargin(100)).toBe(50);
    // Mid extent: the 64px floor wins over 35%.
    expect(computeWorldMinVisibleMargin(150)).toBe(64);
    // Invalid extent: fall back to the floor.
    expect(computeWorldMinVisibleMargin(Number.NaN)).toBe(WORLD_MIN_VISIBLE_MARGIN_PX);
  });

  it('reaches deeper than the single-page clamp (multi-page world space)', () => {
    const zoom = 0.312;
    // Single-page clamp minimum for the artboard alone:
    const singleMinY =
      Math.min(WORLD_MIN_VISIBLE_MARGIN_PX, A4.height * zoom) - A4.height * 0.5 * zoom;
    const clamped = clampPanToWorldBounds(
      { x: 0, y: -100_000 },
      zoom,
      0,
      bounds,
      p1,
      1000,
      650
    );
    // The world stack is taller → the camera can travel further down.
    expect(clamped.y).toBeLessThan(singleMinY);
  });

  it('recovers non-finite pan by centering the world bounds', () => {
    const zoom = 0.2;
    const clamped = clampPanToWorldBounds(
      { x: Number.NaN, y: Number.POSITIVE_INFINITY },
      zoom,
      0,
      bounds,
      p1,
      1000,
      650
    );
    const centerScreen = worldPointToScreen(
      { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
      { pan: clamped, zoom, rotation: 0 },
      p1
    );
    expect(centerScreen.x).toBeCloseTo(500, 3);
    expect(centerScreen.y).toBeCloseTo(325, 3);
  });

  it('accounts for rotation (90° swaps the extents)', () => {
    const zoom = 0.3;
    const straight = clampPanToWorldBounds({ x: -100_000, y: 0 }, zoom, 0, bounds, p1, 1000, 650);
    const rotated = clampPanToWorldBounds(
      { x: -100_000, y: 0 },
      zoom,
      90,
      bounds,
      p1,
      1000,
      650
    );
    // At 90° the tall stack lies along the viewport's wide axis → the x
    // clamp range is wider than the unrotated one.
    expect(rotated.x).toBeLessThan(straight.x);
  });

  it('sanitizes only when bounds or viewport are invalid', () => {
    const zeroBounds = { x: 0, y: 0, width: 0, height: 0 };
    expect(
      clampPanToWorldBounds({ x: 12, y: 34 }, 1, 0, zeroBounds, p1, 1000, 650)
    ).toEqual({ x: 12, y: 34 });
    // Non-finite pan with invalid viewport → sanitized to 0 fallback.
    expect(
      clampPanToWorldBounds({ x: Number.NaN, y: 5 }, 1, 0, bounds, p1, 0, 650)
    ).toEqual({ x: 0, y: 5 });
  });

  it('shifts the clamp range when the active page is not the world center', () => {
    // Horizontal layout, active = leftmost page → world bounds extend right.
    const hLayout = computeNotebookWorldLayout(
      [{ id: 'p1', dimensions: A4 }, { id: 'p2', dimensions: A4 }],
      { direction: 'horizontal' }
    );
    const [h1] = hLayout.rects;
    const zoom = 0.3;
    // Scrolling RIGHT through the notebook means DECREASING pan.x (content
    // moves right, camera travels left-to-right through the world stack).
    const clamped = clampPanToWorldBounds(
      { x: -100_000, y: 0 },
      zoom,
      0,
      hLayout.bounds,
      h1,
      1000,
      650
    );
    // Scrolling right means decreasing pan.x; the reachable minimum must be
    // lower than the single-page minimum (offset folded in).
    const singleMinX =
      Math.min(WORLD_MIN_VISIBLE_MARGIN_PX, A4.width * zoom) - A4.width * 0.5 * zoom;
    expect(clamped.x).toBeLessThan(singleMinX);
    // World bounds' right edge stays ≥ 64px inside the left viewport edge.
    const rightScreen = worldPointToScreen(
      { x: hLayout.bounds.x + hLayout.bounds.width, y: 0 },
      { pan: clamped, zoom, rotation: 0 },
      h1
    );
    expect(rightScreen.x).toBeGreaterThanOrEqual(WORLD_MIN_VISIBLE_MARGIN_PX - 1e-3);
  });
});

describe('handoffPanCompensation (seamless active-page handoff)', () => {
  const vLayout = computeNotebookWorldLayout([
    { id: 'p1', dimensions: A4 },
    { id: 'p2', dimensions: A4 },
    { id: 'p3', dimensions: { width: 1920, height: 1080 } },
  ]);
  const [r1, r2, r3] = vLayout.rects;

  /** Every world point must project to the SAME screen px before/after handoff. */
  function assertFrozenView(
    oldRect: (typeof vLayout)['rects'][number],
    newRect: (typeof vLayout)['rects'][number],
    camera: WorldCameraState
  ) {
    const camNew: WorldCameraState = {
      ...camera,
      pan: handoffPanCompensation(oldRect, newRect, camera),
    };
    const probes = [
      { x: oldRect.x, y: oldRect.y },
      { x: oldRect.x + oldRect.width, y: oldRect.y + oldRect.height },
      pageWorldCenter(oldRect),
      pageWorldCenter(newRect),
      { x: newRect.x + newRect.width / 2, y: newRect.y - 500 },
      { x: -3000, y: 9000 },
    ];
    for (const p of probes) {
      const before = worldPointToScreen(p, camera, oldRect);
      const after = worldPointToScreen(p, camNew, newRect);
      expect(Math.abs(after.x - before.x)).toBeLessThan(1e-6);
      expect(Math.abs(after.y - before.y)).toBeLessThan(1e-6);
    }
  }

  it('keeps the world view 0-px frozen for a plain vertical handoff (p1 → p2)', () => {
    assertFrozenView(r1, r2, cam({ pan: { x: 480, y: 300 }, zoom: 1, rotation: 0 }));
  });

  it('keeps the world view frozen under rotation, zoom and flips (general case)', () => {
    assertFrozenView(r1, r2, cam({ pan: { x: 620, y: 410 }, zoom: 0.7, rotation: 37, flipX: true }));
    assertFrozenView(r2, r3, cam({ pan: { x: 150, y: 90 }, zoom: 2.5, rotation: -115, flipY: true }));
  });

  it('keeps the world view frozen across mixed page sizes (A4 → slide)', () => {
    assertFrozenView(r2, r3, cam({ pan: { x: 500, y: 325 }, zoom: 0.35, rotation: 12 }));
  });

  it('compensates by the screen-space center delta (rotation 0, zoom 1)', () => {
    const camera = cam({ pan: { x: 480, y: 300 }, zoom: 1, rotation: 0 });
    const next = handoffPanCompensation(r1, r2, camera);
    // Same-size vertical pages: pure y delta = page height + gap.
    expect(next.x).toBeCloseTo(camera.pan.x, 6);
    expect(next.y).toBeCloseTo(camera.pan.y + (A4.height + vLayout.pageGap), 6);
  });

  it('is a no-op when handing off to the same page', () => {
    const camera = cam({ pan: { x: 480, y: 300 }, zoom: 1.3, rotation: 20 });
    const next = handoffPanCompensation(r1, r1, camera);
    expect(next.x).toBeCloseTo(camera.pan.x, 6);
    expect(next.y).toBeCloseTo(camera.pan.y, 6);
  });
});

describe('active-page-relative engine payloads', () => {
  const layout = computeNotebookWorldLayout([
    { id: 'p1', dimensions: A4 },
    { id: 'p2', dimensions: A4 },
  ]);
  const [r1, r2] = layout.rects;

  it('places the active page at [0, 0, w, h] and shifts bounds by its origin', () => {
    const payload = buildEngineWorldLayout(layout.bounds, r2);
    expect(payload.activeRect).toEqual([0, 0, A4.width, A4.height]);
    // p2 sits below p1: relative bounds start one page+gap above the active page.
    expect(payload.bounds[0]).toBeCloseTo(r1.x - r2.x, 6);
    expect(payload.bounds[1]).toBeCloseTo(r1.y - r2.y, 6);
    expect(payload.bounds[2]).toBe(layout.bounds.width);
    expect(payload.bounds[3]).toBe(layout.bounds.height);
  });

  it('toActiveRelativeTuple expresses neighbor rects around the active page', () => {
    expect(toActiveRelativeTuple(r1, r2)).toEqual([r1.x - r2.x, r1.y - r2.y, r1.width, r1.height]);
    expect(toActiveRelativeTuple(r2, r2)).toEqual([0, 0, r2.width, r2.height]);
  });

  it('buildEngineNeighborSlots skips the active page and passes backdrops through', () => {
    const backdropOf = (pageId: string): [number, number, number, number] =>
      pageId === 'p1' ? [0.98, 0.97, 0.94, 1] : [1, 1, 1, 1];
    const slots = buildEngineNeighborSlots([r1, r2], r2, backdropOf, 0.85);
    expect(slots).toHaveLength(1);
    expect(slots[0].pageId).toBe('p1');
    expect(slots[0].worldRect).toEqual(toActiveRelativeTuple(r1, r2));
    expect(slots[0].backdrop).toEqual([0.98, 0.97, 0.94, 1]);
    expect(slots[0].opacity).toBe(0.85);
  });

  it('buildEngineNeighborSlots sanitizes bad backdrops and opacity', () => {
    const slots = buildEngineNeighborSlots([r1], r2, () => [NaN, Infinity, -1, 0.5], -3);
    // Non-finite components default to white (1); finite ones clamp into 0..1.
    expect(slots[0].backdrop).toEqual([1, 1, 0, 0.5]);
    expect(slots[0].opacity).toBe(1);
    const clamped = buildEngineNeighborSlots([r1], r2, () => [1, 1, 1, 1], 42);
    expect(clamped[0].opacity).toBe(1);
  });
});

describe('anchor hysteresis during pans (viewportCenterToWorld + resolveAnchorPage)', () => {
  const layout = computeNotebookWorldLayout([
    { id: 'p1', dimensions: A4 },
    { id: 'p2', dimensions: A4 },
    { id: 'p3', dimensions: A4 },
  ]);
  const [r1] = layout.rects;
  const viewport = { w: 1000, h: 650 };
  // Deadzone = 0.12 × A4 height = 420.96 doc px (hysteresis band past a page edge).

  function anchorForPan(panY: number, currentAnchorId: string | null): string | null {
    const camera = cam({ pan: { x: 500, y: panY }, zoom: 1, rotation: 0 });
    const center = viewportCenterToWorld(camera, r1, viewport.w, viewport.h);
    return resolveAnchorPage(center, layout, currentAnchorId, 0.12);
  }

  it('holds the anchor inside the deadzone even when the center is over the next page', () => {
    // World center y = 1754 + (325 - panY). panY = -1800 → center y = 3879,
    // already INSIDE p2 (y ≥ 3536) but only 371 px past p1's bottom edge —
    // below the 420.96 px deadzone → anchor must stay p1.
    const center = viewportCenterToWorld(cam({ pan: { x: 500, y: -1800 } }), r1, viewport.w, viewport.h);
    expect(center.y).toBeGreaterThan(r2Top());
    expect(anchorForPan(-1800, 'p1')).toBe('p1');
  });

  it('switches the anchor once the center leaves the deadzone band', () => {
    // panY = -1900 → center y = 3979 → overshoot 471 ≥ 420.96 → anchor p2.
    expect(anchorForPan(-1900, 'p1')).toBe('p2');
  });

  it('keeps the anchor stable through small pan jitter', () => {
    let anchor: string | null = 'p1';
    for (const panY of [-1700, -1750, -1680, -1820, -1790]) {
      anchor = anchorForPan(panY, anchor);
    }
    expect(anchor).toBe('p1');
  });

  function r2Top(): number {
    return layout.rects[1].y;
  }
});

describe('NotebookPageNav jump (panToCenterWorldPoint on a laid-out page)', () => {
  it('clicking page 3 of 5 pans the camera onto page 3 world center', () => {
    const layout = computeNotebookWorldLayout([
      { id: 'p1', dimensions: A4 },
      { id: 'p2', dimensions: A4 },
      { id: 'p3', dimensions: A4 },
      { id: 'p4', dimensions: A4 },
      { id: 'p5', dimensions: A4 },
    ]);
    const [r1, , r3] = layout.rects;
    const camera = cam({ pan: { x: 500, y: 325 }, zoom: 0.8, rotation: 0 });
    const target = pageWorldCenter(r3);
    const nextPan = panToCenterWorldPoint(target, camera, r1, 1000, 650);
    const screen = worldPointToScreen(target, { ...camera, pan: nextPan }, r1);
    expect(screen.x).toBeCloseTo(500, 6);
    expect(screen.y).toBeCloseTo(325, 6);
  });
});

// ---------------------------------------------------------------------------
// Phase 2A — dynamic minZoom + arm-aware cross clamp
// ---------------------------------------------------------------------------

describe('computeDynamicMinZoom', () => {
  it('applies the formula max(floor, min(vpW/boxW, vpH/boxH) × 0.85)', () => {
    // min(1000/1000, 650/1000) = 0.65 → 0.65 × 0.85 = 0.5525 > floor.
    expect(computeDynamicMinZoom(1000, 1000, 1000, 650)).toBeCloseTo(0.5525, 10);
    // The binding axis is the smaller ratio (here the height axis).
    expect(computeDynamicMinZoom(500, 2000, 1000, 650)).toBeCloseTo((650 / 2000) * 0.85, 10);
  });

  it('never zooms out below the 0.15 floor (notebook mode must not hit 1%)', () => {
    // Huge layout: raw fit ratio is far below the floor.
    expect(computeDynamicMinZoom(100_000, 100_000, 1000, 650)).toBe(DYNAMIC_MIN_ZOOM_FLOOR);
    expect(DYNAMIC_MIN_ZOOM_FLOOR).toBe(0.15);
    // Boundary: ratio × 0.85 == floor exactly → stays at the floor.
    const boundaryVp = (1000 * DYNAMIC_MIN_ZOOM_FLOOR) / 0.85;
    expect(computeDynamicMinZoom(1000, 1000, boundaryVp, 1000)).toBeCloseTo(DYNAMIC_MIN_ZOOM_FLOOR, 10);
  });

  it('degrades to the floor on non-finite or non-positive inputs', () => {
    expect(computeDynamicMinZoom(0, 1000, 1000, 650)).toBe(DYNAMIC_MIN_ZOOM_FLOOR);
    expect(computeDynamicMinZoom(1000, -5, 1000, 650)).toBe(DYNAMIC_MIN_ZOOM_FLOOR);
    expect(computeDynamicMinZoom(1000, 1000, 0, 650)).toBe(DYNAMIC_MIN_ZOOM_FLOOR);
    expect(computeDynamicMinZoom(1000, 1000, 1000, Number.NaN)).toBe(DYNAMIC_MIN_ZOOM_FLOOR);
    expect(computeDynamicMinZoom(Number.POSITIVE_INFINITY, 1000, 1000, 650)).toBe(DYNAMIC_MIN_ZOOM_FLOOR);
    expect(computeDynamicMinZoom(1000, 1000, -1, 650)).toBe(DYNAMIC_MIN_ZOOM_FLOOR);
  });
});

describe('clampPanToWorldClamp (arm-aware cross clamp)', () => {
  // Focus-centered cross (Focus Cross UX): an explicit focusIndex keeps the
  // geometry deterministic — the hook always passes the active page index, so
  // the focus page (c6, index 5) owns the center cell (0, 0).
  const crossLayout = computeNotebookWorldLayout(
    Array.from({ length: 12 }, (_, i) => ({ id: `c${i + 1}`, dimensions: A4 })),
    { arrangement: 'cross', centerSize: 3, focusIndex: 5 }
  );
  const activeRect = crossLayout.rects[5]; // center cell (0,0) = focus page c6
  const crossClamp = {
    bounds: crossLayout.bounds,
    activeRect,
    arrangement: 'cross' as const,
    slots: crossLayout.slots,
  };
  const viewport = { w: 1000, h: 650 };

  /** True when the viewport World rect overlaps at least one slot rect. */
  function viewportTouchesSlot(pan: { x: number; y: number }, zoom: number): boolean {
    const view = computeViewportWorldRect(
      { pan, zoom, rotation: 0 },
      activeRect,
      viewport.w,
      viewport.h
    );
    return crossLayout.slots.some((slot) => {
      const r = slot.rect;
      return (
        view.x < r.x + r.width &&
        view.x + view.width > r.x &&
        view.y < r.y + r.height &&
        view.y + view.height > r.y
      );
    });
  }

  it('passes through pans whose viewport overlaps content', () => {
    // Center the camera on the active page → viewport sits on the center block.
    const pan = panToCenterWorldPoint(
      pageWorldCenter(activeRect),
      cam({ zoom: 1, rotation: 0 }),
      activeRect,
      viewport.w,
      viewport.h
    );
    expect(clampPanToWorldClamp(pan, 1, 0, crossClamp, viewport.w, viewport.h)).toEqual(pan);
  });

  it('snaps a viewport drifting deep into the empty diagonal matte', () => {
    // Zoom 1 → the 1000×650 viewport is smaller than the arm spacing, so it
    // can sit entirely in empty matte (the diagonal quadrants are empty by
    // design in the focus-centered cross). Scan for such a point instead of
    // hardcoding coordinates, so the test tracks the layout geometry.
    const zoom = 1;
    const viewW = viewport.w / zoom;
    const viewH = viewport.h / zoom;
    const touchesAt = (x: number, y: number): boolean =>
      crossLayout.slots.some((slot) => {
        const r = slot.rect;
        return (
          x - viewW / 2 < r.x + r.width &&
          x + viewW / 2 > r.x &&
          y - viewH / 2 < r.y + r.height &&
          y + viewH / 2 > r.y
        );
      });
    let mattePoint: { x: number; y: number } | null = null;
    outer: for (
      let y = crossLayout.bounds.y + viewH / 2;
      y <= crossLayout.bounds.y + crossLayout.bounds.height - viewH / 2;
      y += 250
    ) {
      for (
        let x = crossLayout.bounds.x + viewW / 2;
        x <= crossLayout.bounds.x + crossLayout.bounds.width - viewW / 2;
        x += 250
      ) {
        if (!touchesAt(x, y)) {
          mattePoint = { x, y };
          break outer;
        }
      }
    }
    expect(mattePoint).not.toBeNull();
    const driftingPan = panToCenterWorldPoint(
      mattePoint!,
      cam({ zoom, rotation: 0 }),
      activeRect,
      viewport.w,
      viewport.h
    );
    expect(viewportTouchesSlot(driftingPan, zoom)).toBe(false);
    const clamped = clampPanToWorldClamp(driftingPan, zoom, 0, crossClamp, viewport.w, viewport.h);
    // The clamp engaged and pulled the viewport back onto content.
    expect(clamped.x).not.toBe(driftingPan.x);
    expect(clamped.y).not.toBe(driftingPan.y);
    expect(viewportTouchesSlot(clamped, zoom)).toBe(true);
  });

  it('keeps the Phase 1 AABB clamp byte-for-byte for non-cross arrangements', () => {
    const linearLayout = computeNotebookWorldLayout(
      Array.from({ length: 3 }, (_, i) => ({ id: `p${i + 1}`, dimensions: A4 }))
    );
    const linearClamp = {
      bounds: linearLayout.bounds,
      activeRect: linearLayout.rects[0],
      arrangement: 'linear' as const,
      slots: linearLayout.slots,
    };
    for (const pan of [
      { x: 0, y: -100_000 },
      { x: 400, y: 325 },
      { x: -100_000, y: 100_000 },
    ]) {
      expect(
        clampPanToWorldClamp(pan, 0.312, 0, linearClamp, viewport.w, viewport.h)
      ).toEqual(
        clampPanToWorldBounds(pan, 0.312, 0, linearClamp.bounds, linearClamp.activeRect, viewport.w, viewport.h)
      );
    }
    // Cross arrangement WITHOUT slots also falls back to the AABB clamp.
    const noSlots = { bounds: crossLayout.bounds, activeRect, arrangement: 'cross' as const };
    expect(
      clampPanToWorldClamp({ x: 0, y: -100_000 }, 0.312, 0, noSlots, viewport.w, viewport.h)
    ).toEqual(
      clampPanToWorldBounds({ x: 0, y: -100_000 }, 0.312, 0, crossLayout.bounds, activeRect, viewport.w, viewport.h)
    );
  });

  it('recovers non-finite pans by centering the world bounds (Phase 1 contract)', () => {
    const clamped = clampPanToWorldClamp(
      { x: Number.NaN, y: Number.POSITIVE_INFINITY },
      0.3,
      0,
      crossClamp,
      viewport.w,
      viewport.h
    );
    expect(Number.isFinite(clamped.x)).toBe(true);
    expect(Number.isFinite(clamped.y)).toBe(true);
    // Centering the bounds lands on the center block → content visible.
    expect(viewportTouchesSlot(clamped, 0.3)).toBe(true);
  });

  it('sanitizes only when bounds or viewport are invalid', () => {
    const zeroBounds = { x: 0, y: 0, width: 0, height: 0 };
    expect(
      clampPanToWorldClamp({ x: 12, y: 34 }, 1, 0, { ...crossClamp, bounds: zeroBounds }, viewport.w, viewport.h)
    ).toEqual({ x: 12, y: 34 });
    expect(
      clampPanToWorldClamp({ x: Number.NaN, y: 5 }, 1, 0, crossClamp, 0, viewport.h)
    ).toEqual({ x: 0, y: 5 });
  });
});

describe('computeRecenteredCamera (Focus Cross auto re-center)', () => {
  const rect = { pageId: 'r1', index: 0, x: 0, y: 0, width: 100, height: 200 };
  const vp = { width: 800, height: 600 };

  it('centers the page: the page world center lands on the viewport center', () => {
    const next = computeRecenteredCamera({
      rect,
      camera: cam(),
      currentZoom: 1,
      minZoom: undefined,
      viewport: vp,
      fit: false,
    });
    expect(next).not.toBeNull();
    expect(next!.zoom).toBe(1);
    // Round-trip: with the computed pan/zoom the page center maps to the
    // viewport center.
    const screen = worldPointToScreen(
      pageWorldCenter(rect),
      { ...cam(), pan: next!.pan, zoom: next!.zoom },
      rect
    );
    expect(screen.x).toBeCloseTo(vp.width / 2, 6);
    expect(screen.y).toBeCloseTo(vp.height / 2, 6);
  });

  it('centers offset pages regardless of world origin', () => {
    const offset = { pageId: 'r2', index: 1, x: 5000, y: -3000, width: 100, height: 200 };
    const next = computeRecenteredCamera({
      rect: offset,
      camera: cam(),
      currentZoom: 0.7,
      minZoom: undefined,
      viewport: vp,
      fit: false,
    });
    const screen = worldPointToScreen(
      pageWorldCenter(offset),
      { ...cam(), pan: next!.pan, zoom: next!.zoom },
      offset
    );
    expect(screen.x).toBeCloseTo(vp.width / 2, 6);
    expect(screen.y).toBeCloseTo(vp.height / 2, 6);
  });

  it('enforces the minZoom floor (viewport never stranded in empty matte)', () => {
    const next = computeRecenteredCamera({
      rect,
      camera: cam(),
      currentZoom: 0.5,
      minZoom: 0.8,
      viewport: vp,
      fit: false,
    });
    expect(next!.zoom).toBe(0.8);
  });

  it('fit scales the page to the viewport (contain)', () => {
    const next = computeRecenteredCamera({
      rect,
      camera: cam(),
      currentZoom: 1,
      minZoom: undefined,
      viewport: vp,
      fit: true,
    });
    expect(next!.zoom).toBeCloseTo(Math.min(vp.width / 100, vp.height / 200), 6); // 3
  });

  it('fit respects the minZoom floor', () => {
    const next = computeRecenteredCamera({
      rect,
      camera: cam(),
      currentZoom: 1,
      minZoom: 5,
      viewport: vp,
      fit: true,
    });
    expect(next!.zoom).toBe(5);
  });

  it('falls back to the camera zoom when currentZoom is invalid', () => {
    const next = computeRecenteredCamera({
      rect,
      camera: cam({ zoom: 1.25 }),
      currentZoom: 0,
      minZoom: undefined,
      viewport: vp,
      fit: false,
    });
    expect(next!.zoom).toBe(1.25);
  });

  it('returns null for an invalid viewport', () => {
    expect(
      computeRecenteredCamera({
        rect, camera: cam(), currentZoom: 1, minZoom: undefined,
        viewport: { width: 0, height: 600 }, fit: false,
      })
    ).toBeNull();
    expect(
      computeRecenteredCamera({
        rect, camera: cam(), currentZoom: 1, minZoom: undefined,
        viewport: { width: 800, height: -1 }, fit: false,
      })
    ).toBeNull();
  });

  it('cross 1×1: re-centering the focus page centers the center cell', () => {
    // Focus-centered cross layout: the active page (index 3) sits in the
    // center cell; re-centering its rect must land the page center on the
    // viewport center (the auto re-center on layout switch / page change).
    const pages = Array.from({ length: 7 }, (_, i) => ({ id: `p${i}`, dimensions: A4 }));
    const layout = computeNotebookWorldLayout(pages, {
      arrangement: 'cross',
      centerSize: 1,
      focusIndex: 3,
    });
    expect(layout.arrangement).toBe('cross');
    // Center cell (first slot, row-major center block) is the focus page.
    const focusSlot = layout.slots[0];
    expect(focusSlot.pageId).toBe('p3');
    // The focus page's primary rect IS the center cell.
    const focusRect = layout.rects[3];
    expect(focusRect.x).toBe(focusSlot.rect.x);
    expect(focusRect.y).toBe(focusSlot.rect.y);
    const next = computeRecenteredCamera({
      rect: focusRect,
      camera: cam(),
      currentZoom: 1,
      minZoom: undefined,
      viewport: vp,
      fit: false,
    });
    const screen = worldPointToScreen(
      pageWorldCenter(focusRect),
      { ...cam(), pan: next!.pan, zoom: next!.zoom },
      focusRect
    );
    expect(screen.x).toBeCloseTo(vp.width / 2, 6);
    expect(screen.y).toBeCloseTo(vp.height / 2, 6);
  });
});