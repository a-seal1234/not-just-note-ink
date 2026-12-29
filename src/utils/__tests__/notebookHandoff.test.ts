/**
 * Continuous Scroll — Phase 3: slot-aware handoff + cross-page stroke
 * continuation PURE math tests (no jsdom / testing-library — pure logic).
 *
 * Covers:
 *  - slot-aware handoff: duplicate pageIds in different slots → the hit-test
 *    returns the EXACT slot; the compensation uses that slot's rect (0-px
 *    freeze identity, cross-checked against the real camera module);
 *  - boundary intersection math: segment vs page rect exit, ray vs rect
 *    entry, fully-inside segments (no crossing);
 *  - pageGap detection: points inside the gap band are flagged (never drawn
 *    as stray marks);
 *  - pointer buffering: fixed capacity (ring overwrite), push/drain order,
 *    pressure/tilt/twist interpolation;
 *  - cross-page handoff sequencing: clip-commit → handoff → replay ordering
 *    with every async dependency mocked.
 */

import { describe, expect, it } from 'vitest';
import type { LayoutSlot } from '../notebookContracts';
import {
  CROSS_PAGE_STROKE_BUFFER_CAPACITY,
  StrokePointBuffer,
  closestPointOnRect,
  computeEntryBlendT,
  computeSlotEntryBoundaryPoint,
  findGapTargetSlot,
  getNotebookStrokeHandoffContext,
  handoffPanCompensationForSlot,
  hitTestSlotAtWorldPoint,
  interpolatePenState,
  isPointInGapBetweenRects,
  isSameWorldRect,
  isWorldPointInsideRect,
  rayRectEntryPoint,
  runCrossPageStrokeHandoff,
  segmentRectExitPoint,
  screenPointFromWorldPoint,
  setNotebookStrokeHandoffContext,
  slotRectToPageWorldRect,
  worldPointFromScreenPoint,
  type CrossPageHandoffDeps,
  type HandoffWorldCamera,
  type PenStateSnapshot,
  type ReplayPenPoint,
} from '../notebookHandoff';
import { handoffPanCompensation, screenToWorldPoint, worldPointToScreen } from '../notebookWorldCamera';
import type { PageWorldRect, WorldPoint, WorldRect } from '../notebookLayout';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function rect(x: number, y: number, w = 100, h = 200): WorldRect {
  return { x, y, width: w, height: h };
}

function pageRect(pageId: string, index: number, x: number, y: number, w = 100, h = 200): PageWorldRect {
  return { pageId, index, x, y, width: w, height: h };
}

function slot(
  slotId: string,
  pageIndex: number,
  pageId: string,
  x: number,
  y: number,
  w = 100,
  h = 200
): LayoutSlot {
  return { slotId, pageIndex, pageId, rect: rect(x, y, w, h) };
}

function cam(over: Partial<HandoffWorldCamera> = {}): HandoffWorldCamera {
  return {
    pan: { x: 500, y: 325 },
    zoom: 1,
    rotation: 0,
    flipX: false,
    flipY: false,
    ...over,
  };
}

function penState(over: Partial<PenStateSnapshot> = {}): PenStateSnapshot {
  return { pressure: 0.5, tiltX: 0, tiltY: 0, twist: 0, ...over };
}

/**
 * A cross-style layout with DUPLICATE pageIds at different rects: page 'p1'
 * occupies the center cell AND the top arm cell (the exact case the Phase 1
 * page-based hit-test got wrong — first-matching pageId ≠ hit slot).
 */
function crossLayout(): { slots: LayoutSlot[]; center: PageWorldRect; topArm: PageWorldRect } {
  const slots: LayoutSlot[] = [
    slot('slot:0:-1', 0, 'p0', 0, -228, 100, 200), // top arm (page 0)
    slot('slot:0:0', 0, 'p1', 0, 0, 100, 200), // center (page 1) — primary
    slot('slot:0:1', 1, 'p1', 0, 228, 100, 200), // bottom arm (page 1, DUPLICATE)
    slot('slot:1:-1', 2, 'p2', 128, 0, 100, 200), // right (page 2)
  ];
  return {
    slots,
    center: pageRect('p1', 1, 0, 0, 100, 200),
    topArm: pageRect('p1', 0, 0, -228, 100, 200),
  };
}

// ---------------------------------------------------------------------------
// slot-aware hit-testing
// ---------------------------------------------------------------------------

describe('hitTestSlotAtWorldPoint', () => {
  it('returns the EXACT slot for duplicate pageIds at different rects', () => {
    const { slots, topArm } = crossLayout();
    // Point inside the bottom arm (pageId 'p1' duplicated at y=228).
    const bottom = hitTestSlotAtWorldPoint(50, 300, slots);
    expect(bottom).not.toBeNull();
    expect(bottom?.slotId).toBe('slot:0:1');
    expect(bottom?.rect).toEqual(rect(0, 228, 100, 200));
    // Point inside the center cell (same pageId, different rect).
    const middle = hitTestSlotAtWorldPoint(50, 100, slots);
    expect(middle?.slotId).toBe('slot:0:0');
    expect(middle?.rect).toEqual(rect(0, 0, 100, 200));
    // Point inside the top arm.
    const top = hitTestSlotAtWorldPoint(50, -150, slots);
    expect(top?.slotId).toBe('slot:0:-1');
    // The hit slot's rect is the one handoffPanCompensationForSlot must use.
    expect(bottom?.rect).not.toEqual(rect(0, 0, 100, 200)); // not the center cell
    expect(top?.rect).not.toEqual(rect(0, 0, 100, 200));
    expect(top?.rect).toEqual(rect(topArm.x, topArm.y, topArm.width, topArm.height));
  });

  it('returns null in the page gap and outside the layout', () => {
    const { slots } = crossLayout();
    // Vertical gap between the center cell (ends y=200) and the bottom arm
    // (starts y=228): pageGap = 28.
    expect(hitTestSlotAtWorldPoint(50, 210, slots)).toBeNull();
    // Outside every slot.
    expect(hitTestSlotAtWorldPoint(5000, 5000, slots)).toBeNull();
    expect(hitTestSlotAtWorldPoint(NaN, 100, slots)).toBeNull();
  });

  it('uses half-open containment ([min, max)) — start edge belongs to the slot', () => {
    const { slots } = crossLayout();
    expect(hitTestSlotAtWorldPoint(0, 0, slots)?.slotId).toBe('slot:0:0');
    // Max edge is exclusive.
    expect(hitTestSlotAtWorldPoint(100, 100, slots)).toBeNull();
  });

  it('is deterministic: first slot in layout order wins overlapping scans', () => {
    // Synthetic overlapping slots (never produced by the layout builders, but
    // the hit-test must stay reproducible).
    const a = slot('a', 0, 'p0', 0, 0, 100, 200);
    const b = slot('b', 1, 'p1', 50, 50, 100, 200);
    expect(hitTestSlotAtWorldPoint(60, 60, [a, b])?.slotId).toBe('a');
    expect(hitTestSlotAtWorldPoint(60, 60, [b, a])?.slotId).toBe('b');
  });

  it('slotRectToPageWorldRect re-expresses the slot rect', () => {
    const s = slot('slot:0:1', 1, 'p1', 0, 228, 100, 200);
    const r = slotRectToPageWorldRect(s);
    expect(r).toEqual({ pageId: 'p1', index: 1, x: 0, y: 228, width: 100, height: 200 });
    expect(isSameWorldRect(r, s.rect)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// camera mirrors (cross-checked against the real notebookWorldCamera module)
// ---------------------------------------------------------------------------

describe('camera mirrors', () => {
  const oldRect = pageRect('p1', 1, 0, 0, 2480, 3508);

  it('worldPointFromScreenPoint matches screenToWorldPoint', () => {
    const cams: HandoffWorldCamera[] = [
      cam(),
      cam({ zoom: 2.75, rotation: 37.5 }),
      cam({ zoom: 0.15, rotation: -142.25, flipY: true }),
      cam({ zoom: 4, rotation: 180, flipX: true, flipY: true }),
    ];
    const points: WorldPoint[] = [
      { x: 0, y: 0 },
      { x: 640, y: 480 },
      { x: -1234.5, y: 9999.25 },
    ];
    for (const c of cams) {
      for (const p of points) {
        const mirror = worldPointFromScreenPoint(p, c, oldRect);
        const real = screenToWorldPoint(p, c, oldRect);
        expect(mirror.x).toBeCloseTo(real.x, 9);
        expect(mirror.y).toBeCloseTo(real.y, 9);
      }
    }
  });

  it('screenPointFromWorldPoint matches worldPointToScreen', () => {
    const cams: HandoffWorldCamera[] = [
      cam(),
      cam({ zoom: 0.5, rotation: 90, flipX: true }),
      cam({ zoom: 3, rotation: -45, flipY: true }),
    ];
    const points: WorldPoint[] = [
      { x: 0, y: 0 },
      { x: 2480, y: 3508 },
      { x: -500, y: 4000 },
    ];
    for (const c of cams) {
      for (const p of points) {
        const mirror = screenPointFromWorldPoint(p, c, oldRect);
        const real = worldPointToScreen(p, c, oldRect);
        expect(mirror.x).toBeCloseTo(real.x, 9);
        expect(mirror.y).toBeCloseTo(real.y, 9);
      }
    }
  });

  it('round-trips screen → world → screen across cameras', () => {
    const cams: HandoffWorldCamera[] = [
      cam(),
      cam({ zoom: 2.75, rotation: 37.5 }),
      cam({ zoom: 0.15, rotation: -142.25, flipY: true }),
    ];
    for (const c of cams) {
      const screen = { x: 640, y: 480 };
      const world = worldPointFromScreenPoint(screen, c, oldRect);
      const back = screenPointFromWorldPoint(world, c, oldRect);
      expect(back.x).toBeCloseTo(screen.x, 6);
      expect(back.y).toBeCloseTo(screen.y, 6);
    }
  });
});

// ---------------------------------------------------------------------------
// slot-aware pan compensation (0-px freeze identity)
// ---------------------------------------------------------------------------

describe('handoffPanCompensationForSlot', () => {
  it('keeps the world view 0-px frozen when compensating to a DUPLICATE-pageId slot rect', () => {
    // The Phase 3 bug class: page 'p1' is duplicated at a different rect; the
    // compensation MUST use the hit slot's rect (not the primary rect), or
    // the viewport jumps by the cell delta.
    const { slots } = crossLayout();
    const oldRect = pageRect('p0', 0, 0, -228, 100, 200); // active: top arm
    const hit = hitTestSlotAtWorldPoint(50, 300, slots); // bottom arm (pageId 'p1')
    expect(hit).not.toBeNull();

    const cams: HandoffWorldCamera[] = [
      cam(),
      cam({ zoom: 1.8, rotation: 33 }),
      cam({ zoom: 0.4, rotation: -120, flipX: true }),
    ];
    const probe = { x: 50, y: 300 }; // world point inside the hit slot
    for (const c of cams) {
      const compensated = handoffPanCompensationForSlot(oldRect, hit!, c);
      const newCam = { ...c, pan: compensated };
      const slotRect = slotRectToPageWorldRect(hit!);
      // Freeze identity: the same world point projects to the same screen
      // position under (old camera, old rect) and (compensated, slot rect).
      const before = screenPointFromWorldPoint(probe, c, oldRect);
      const after = screenPointFromWorldPoint(probe, newCam, slotRect);
      expect(after.x).toBeCloseTo(before.x, 6);
      expect(after.y).toBeCloseTo(before.y, 6);
      // Discriminator: if the compensation had used the page's PRIMARY rect
      // instead of the hit slot's rect, the app re-expressing the camera
      // around the hit slot would jump by the cell delta.
      const primarySlot = slot('x', 1, 'p1', 0, 0, 100, 200);
      const wrongCam = { ...c, pan: handoffPanCompensationForSlot(oldRect, primarySlot, c) };
      const wrongAfter = screenPointFromWorldPoint(probe, wrongCam, slotRect);
      const jumped = Math.abs(wrongAfter.x - before.x) > 1 || Math.abs(wrongAfter.y - before.y) > 1;
      expect(jumped).toBe(true);
    }
  });

  it('matches handoffPanCompensation when the slot rect equals the page rect', () => {
    const oldRect = pageRect('p1', 1, 0, 0, 2480, 3508);
    const targetRect = pageRect('p2', 2, 0, 3536, 2480, 3508);
    const targetSlot = slot('slot:2', 2, 'p2', 0, 3536, 2480, 3508);
    const cams: HandoffWorldCamera[] = [
      cam(),
      cam({ zoom: 2.25, rotation: 61.5 }),
      cam({ zoom: 0.3, rotation: -95, flipY: true }),
    ];
    for (const c of cams) {
      const viaSlot = handoffPanCompensationForSlot(oldRect, targetSlot, c);
      const viaPage = handoffPanCompensation(oldRect, targetRect, c);
      expect(viaSlot.x).toBeCloseTo(viaPage.x, 9);
      expect(viaSlot.y).toBeCloseTo(viaPage.y, 9);
    }
  });

  it('degrades to the current pan for a missing slot rect', () => {
    const c = cam({ pan: { x: 12, y: 34 } });
    const out = handoffPanCompensationForSlot(pageRect('p1', 0, 0, 0, 10, 10), {
      slotId: 'x',
      pageIndex: 0,
      pageId: 'p1',
      rect: undefined as unknown as WorldRect,
    }, c);
    expect(out).toEqual({ x: 12, y: 34 });
  });
});

// ---------------------------------------------------------------------------
// boundary intersection math
// ---------------------------------------------------------------------------

describe('segmentRectExitPoint', () => {
  const r = rect(0, 0, 100, 100);

  it('computes the exit point for a segment crossing a page rect edge', () => {
    // Horizontal exit through the right edge.
    const exit = segmentRectExitPoint({ x: 50, y: 50 }, { x: 150, y: 50 }, r);
    expect(exit).not.toBeNull();
    expect(exit!.x).toBeCloseTo(100, 9);
    expect(exit!.y).toBeCloseTo(50, 9);
    // Vertical exit through the bottom edge.
    const exitDown = segmentRectExitPoint({ x: 20, y: 80 }, { x: 20, y: 160 }, r);
    expect(exitDown!.x).toBeCloseTo(20, 9);
    expect(exitDown!.y).toBeCloseTo(100, 9);
    // Diagonal exit: the segment (60,60)→(120,-20) leaves through the RIGHT
    // edge first (x=100 at t=2/3 → y=60-80·(2/3)=20/3), not the top edge.
    const exitDiag = segmentRectExitPoint({ x: 60, y: 60 }, { x: 120, y: -20 }, r);
    expect(exitDiag!.x).toBeCloseTo(100, 9);
    expect(exitDiag!.y).toBeCloseTo(20 / 3, 9);
  });

  it('returns null for a segment fully inside the rect (no crossing)', () => {
    expect(segmentRectExitPoint({ x: 10, y: 10 }, { x: 90, y: 90 }, r)).toBeNull();
    // Zero-length segment.
    expect(segmentRectExitPoint({ x: 50, y: 50 }, { x: 50, y: 50 }, r)).toBeNull();
  });

  it('returns the segment origin when it starts exactly on the boundary', () => {
    const exit = segmentRectExitPoint({ x: 100, y: 50 }, { x: 150, y: 50 }, r);
    expect(exit).not.toBeNull();
    expect(exit!.x).toBeCloseTo(100, 9);
    expect(exit!.y).toBeCloseTo(50, 9);
  });

  it('degrades for non-finite inputs', () => {
    expect(segmentRectExitPoint({ x: NaN, y: 0 }, { x: 10, y: 0 }, r)).toBeNull();
    expect(segmentRectExitPoint({ x: 0, y: 0 }, { x: Infinity, y: 0 }, r)).toBeNull();
  });
});

describe('rayRectEntryPoint / computeSlotEntryBoundaryPoint', () => {
  const dest = rect(0, 228, 100, 200);

  it('finds the entry point where the ray first meets the destination rect', () => {
    // Ray downward from above the destination.
    const entry = rayRectEntryPoint({ x: 50, y: 100 }, { x: 0, y: 1 }, dest);
    expect(entry).not.toBeNull();
    expect(entry!.x).toBeCloseTo(50, 9);
    expect(entry!.y).toBeCloseTo(228, 9);
    // Ray from inside the destination returns the origin itself.
    const inside = rayRectEntryPoint({ x: 50, y: 300 }, { x: 0, y: 1 }, dest);
    expect(inside).toEqual({ x: 50, y: 300 });
  });

  it('misses return null (parallel-outside / no intersection)', () => {
    // Parallel ray outside the slab.
    expect(rayRectEntryPoint({ x: 500, y: 100 }, { x: 0, y: 1 }, dest)).toBeNull();
    // Ray pointing away.
    expect(rayRectEntryPoint({ x: 50, y: 100 }, { x: 0, y: -1 }, dest)).toBeNull();
  });

  it('computeSlotEntryBoundaryPoint falls back to the nearest boundary point', () => {
    // Ray that misses the destination (points away) → nearest boundary point.
    const entry = computeSlotEntryBoundaryPoint({ x: 50, y: 210 }, { x: 0, y: -1 }, dest);
    expect(entry).toEqual({ x: 50, y: 228 });
    // Ray that hits → the entry point.
    const hit = computeSlotEntryBoundaryPoint({ x: 50, y: 210 }, { x: 0, y: 1 }, dest);
    expect(hit).toEqual({ x: 50, y: 228 });
  });
});

describe('closestPointOnRect', () => {
  const r = rect(0, 0, 100, 100);
  it('clamps outside points onto the boundary', () => {
    expect(closestPointOnRect(r, { x: -20, y: 50 })).toEqual({ x: 0, y: 50 });
    expect(closestPointOnRect(r, { x: 150, y: 250 })).toEqual({ x: 100, y: 100 });
  });
  it('leaves inside points unchanged', () => {
    expect(closestPointOnRect(r, { x: 40, y: 60 })).toEqual({ x: 40, y: 60 });
  });
});

// ---------------------------------------------------------------------------
// pageGap detection
// ---------------------------------------------------------------------------

describe('isPointInGapBetweenRects / findGapTargetSlot', () => {
  const upper = rect(0, 0, 100, 200); // ends y=200
  const lower = rect(0, 228, 100, 200); // starts y=228 → gap band [200, 228]
  const pageGap = 28;

  it('flags points inside the gap band (they are never drawn as stray marks)', () => {
    expect(isPointInGapBetweenRects({ x: 50, y: 210 }, upper, lower, pageGap)).toBe(true);
    // Band edges (shared with the page rects) are inclusive.
    expect(isPointInGapBetweenRects({ x: 50, y: 200 }, upper, lower, pageGap)).toBe(true);
    expect(isPointInGapBetweenRects({ x: 50, y: 228 }, upper, lower, pageGap)).toBe(true);
    // Inside a page rect → not a gap point.
    expect(isPointInGapBetweenRects({ x: 50, y: 100 }, upper, lower, pageGap)).toBe(false);
    // Outside the lateral overlap → not a gap point.
    expect(isPointInGapBetweenRects({ x: 300, y: 210 }, upper, lower, pageGap)).toBe(false);
  });

  it('detects horizontal adjacency too', () => {
    const left = rect(0, 0, 100, 200);
    const right = rect(128, 0, 100, 200); // gap band [100, 128]
    expect(isPointInGapBetweenRects({ x: 110, y: 100 }, left, right, pageGap)).toBe(true);
    expect(isPointInGapBetweenRects({ x: 50, y: 100 }, left, right, pageGap)).toBe(false);
  });

  it('rejects non-adjacent rects (band wider than pageGap)', () => {
    const far = rect(0, 500, 100, 200); // band [200, 500] ≫ 28
    expect(isPointInGapBetweenRects({ x: 50, y: 300 }, upper, far, pageGap)).toBe(false);
    // Non-finite pageGap → no band-width cap (still requires positive band).
    expect(isPointInGapBetweenRects({ x: 50, y: 300 }, upper, far, NaN)).toBe(true);
  });

  it('findGapTargetSlot returns the far-side slot (skips the active rect)', () => {
    const { slots } = crossLayout();
    const active = rect(0, 0, 100, 200); // center cell
    // Point in the gap below the center → the bottom arm slot.
    const target = findGapTargetSlot({ x: 50, y: 214 }, active, slots, pageGap);
    expect(target?.slotId).toBe('slot:0:1');
    // Point in the gap above the center → the top arm slot.
    const above = findGapTargetSlot({ x: 50, y: -14 }, active, slots, pageGap);
    expect(above?.slotId).toBe('slot:0:-1');
    // Point inside a slot (not the gap) → null.
    expect(findGapTargetSlot({ x: 50, y: 100 }, active, slots, pageGap)).toBeNull();
    // Point far outside → null.
    expect(findGapTargetSlot({ x: 5000, y: 5000 }, active, slots, pageGap)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// pointer-point buffering
// ---------------------------------------------------------------------------

describe('StrokePointBuffer', () => {
  it('pushes and drains in FIFO order', () => {
    const buf = new StrokePointBuffer(4);
    buf.push(1, 2, 0.1, 3, 4, 5, 100);
    buf.push(6, 7, 0.2, 8, 9, 10, 200);
    expect(buf.size()).toBe(2);
    expect(buf.isEmpty()).toBe(false);
    const drained = buf.drain();
    expect(drained).toHaveLength(2);
    expect(drained[0]).toEqual({ clientX: 1, clientY: 2, pressure: 0.1, tiltX: 3, tiltY: 4, twist: 5, timestampMs: 100 });
    expect(drained[1]).toEqual({ clientX: 6, clientY: 7, pressure: 0.2, tiltX: 8, tiltY: 9, twist: 10, timestampMs: 200 });
    // drain clears the buffer.
    expect(buf.isEmpty()).toBe(true);
    expect(buf.drain()).toEqual([]);
  });

  it('caps at capacity with ring overwrite (oldest points dropped)', () => {
    const buf = new StrokePointBuffer(3);
    expect(buf.getCapacity()).toBe(3);
    for (let i = 0; i < 5; i++) buf.push(i, i, i / 10, 0, 0, 0, 1000 + i);
    expect(buf.size()).toBe(3); // capacity cap
    const drained = buf.drain();
    // Oldest two (0, 1) were overwritten; newest three survive in order.
    expect(drained.map((p) => p.clientX)).toEqual([2, 3, 4]);
    expect(drained.map((p) => p.timestampMs)).toEqual([1002, 1003, 1004]);
  });

  it('default capacity is the shared constant', () => {
    const buf = new StrokePointBuffer();
    expect(buf.getCapacity()).toBe(CROSS_PAGE_STROKE_BUFFER_CAPACITY);
  });

  it('degrades invalid capacities to the default', () => {
    expect(new StrokePointBuffer(0).getCapacity()).toBe(CROSS_PAGE_STROKE_BUFFER_CAPACITY);
    expect(new StrokePointBuffer(-5).getCapacity()).toBe(CROSS_PAGE_STROKE_BUFFER_CAPACITY);
    expect(new StrokePointBuffer(NaN).getCapacity()).toBe(CROSS_PAGE_STROKE_BUFFER_CAPACITY);
  });

  it('clear resets without draining', () => {
    const buf = new StrokePointBuffer(4);
    buf.push(1, 1, 0.5, 0, 0, 0, 1);
    buf.clear();
    expect(buf.isEmpty()).toBe(true);
    expect(buf.size()).toBe(0);
  });
});

describe('interpolatePenState / computeEntryBlendT', () => {
  it('interpolates pressure/tilt/twist between buffered points', () => {
    const a = penState({ pressure: 0.2, tiltX: 10, tiltY: -5, twist: 1 });
    const b = penState({ pressure: 0.8, tiltX: 20, tiltY: 5, twist: 3 });
    const mid = interpolatePenState(a, b, 0.5);
    expect(mid.pressure).toBeCloseTo(0.5, 9);
    expect(mid.tiltX).toBeCloseTo(15, 9);
    expect(mid.tiltY).toBeCloseTo(0, 9);
    expect(mid.twist).toBeCloseTo(2, 9);
    // Endpoints.
    expect(interpolatePenState(a, b, 0)).toEqual(a);
    expect(interpolatePenState(a, b, 1)).toEqual(b);
  });

  it('clamps t and degrades non-finite values', () => {
    const a = penState({ pressure: 0.2 });
    const b = penState({ pressure: 0.8 });
    expect(interpolatePenState(a, b, -1).pressure).toBeCloseTo(0.2, 9);
    expect(interpolatePenState(a, b, 2).pressure).toBeCloseTo(0.8, 9);
    expect(interpolatePenState(a, b, NaN).pressure).toBeCloseTo(0.2, 9);
    // Non-finite components degrade to 0 — never NaN.
    const out = interpolatePenState(penState({ pressure: NaN }), penState({ pressure: 1 }), 0.5);
    expect(Number.isFinite(out.pressure)).toBe(true);
  });

  it('computeEntryBlendT projects the entry point along exit → ref', () => {
    const exit = { x: 0, y: 0 };
    const ref = { x: 10, y: 0 };
    expect(computeEntryBlendT(exit, { x: 5, y: 0 }, ref)).toBeCloseTo(0.5, 9);
    expect(computeEntryBlendT(exit, { x: 15, y: 0 }, ref)).toBeCloseTo(1, 9); // clamped
    expect(computeEntryBlendT(exit, { x: -5, y: 0 }, ref)).toBeCloseTo(0, 9); // clamped
    // Degenerate segment → safe mid-state default.
    expect(computeEntryBlendT(exit, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(0.5);
  });
});

// ---------------------------------------------------------------------------
// cross-page handoff sequencing (mocked async dependencies)
// ---------------------------------------------------------------------------

describe('runCrossPageStrokeHandoff', () => {
  const destRect = rect(0, 228, 100, 200);
  // Frame consistent with the buffered client points: with pan (50, 328) and
  // the destination-anchored active rect (center (50, 328)), a client point
  // re-projects to ITSELF (rotation 0, zoom 1) — so world == client here and
  // containment checks are readable.
  const frame = {
    camera: cam({ pan: { x: 50, y: 328 } }),
    activeRect: pageRect('p1', 1, 0, 228, 100, 200),
    viewportLeft: 0,
    viewportTop: 0,
  };

  function makeDeps(over: Partial<CrossPageHandoffDeps> = {}) {
    const order: string[] = [];
    const buffer = new StrokePointBuffer(64);
    const emitted: ReplayPenPoint[][] = [];
    const deps: CrossPageHandoffDeps = {
      buffer,
      exitPenState: penState({ pressure: 0.3 }),
      exitTimestampMs: 100,
      exitWorld: { x: 50, y: 200 },
      entryClient: { x: 50, y: 228 },
      destRect,
      getWorldFrame: () => frame,
      pushClipCommit: async () => {
        order.push('clip');
        return true;
      },
      beginHandoff: () => {
        order.push('handoff');
        return true;
      },
      awaitHandoffCompletion: async () => {
        order.push('switch');
        return 'landed';
      },
      isPenUpPending: () => false,
      isCancelled: () => false,
      emitReplay: (points) => {
        order.push('replay');
        emitted.push(points);
      },
      ...over,
    };
    return { deps, order, buffer, emitted };
  }

  it('sequences clip-commit → handoff → switch → replay', async () => {
    const { deps, order, buffer, emitted } = makeDeps();
    buffer.push(50, 240, 0.4, 0, 0, 0, 110);
    buffer.push(50, 260, 0.6, 0, 0, 0, 120);
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('replayed');
    expect(order).toEqual(['clip', 'handoff', 'switch', 'replay']);
    expect(emitted).toHaveLength(1);
    // Buffer drained.
    expect(buffer.isEmpty()).toBe(true);
  });

  it('replay starts at the destination ENTRY boundary with interpolated pen state', async () => {
    const { deps, buffer, emitted } = makeDeps();
    // Two buffered points inside the destination; exit pressure 0.3, first
    // kept point pressure 0.5 → entry blends between them (t ∈ [0,1]).
    buffer.push(50, 240, 0.5, 0, 0, 0, 110);
    buffer.push(50, 260, 0.7, 0, 0, 0, 120);
    await runCrossPageStrokeHandoff(deps);
    const points = emitted[0];
    expect(points[0].phase).toBe(1);
    // Entry sample sits at the entry boundary (client coords), NOT the raw
    // exit point.
    expect(points[0].clientX).toBe(50);
    expect(points[0].clientY).toBe(228);
    expect(points[0].pressure).toBeGreaterThanOrEqual(0.3);
    expect(points[0].pressure).toBeLessThanOrEqual(0.5);
    // Kept points follow as phase 2, in order.
    expect(points[1].phase).toBe(2);
    expect(points[1].clientY).toBe(240);
    expect(points[2].phase).toBe(2);
    expect(points[2].clientY).toBe(260);
    expect(points).toHaveLength(3); // no phase 3 (pen still down)
  });

  it('drops buffered points outside the destination rect (no stray gap marks)', async () => {
    const { deps, buffer, emitted } = makeDeps();
    // One point inside the gap band (y=214 — between origin exit y=200 and
    // destination entry y=228) and one inside the destination.
    buffer.push(50, 214, 0.4, 0, 0, 0, 105); // gap point — must NOT be replayed
    buffer.push(50, 250, 0.6, 0, 0, 0, 115); // inside destination
    await runCrossPageStrokeHandoff(deps);
    const points = emitted[0];
    // Entry + the single kept point; the gap point is gone.
    expect(points).toHaveLength(2);
    expect(points[1].clientY).toBe(250);
  });

  it('emits phase 3 when the pen lifted during the handoff window', async () => {
    const { deps, buffer, emitted } = makeDeps({ isPenUpPending: () => true });
    buffer.push(50, 250, 0.6, 0, 0, 0, 115);
    await runCrossPageStrokeHandoff(deps);
    const points = emitted[0];
    expect(points).toHaveLength(3);
    expect(points[2].phase).toBe(3);
    // Phase 3 sits at the last kept point.
    expect(points[2].clientY).toBe(250);
  });

  it('aborts (no handoff, no replay) when the clip-commit is rejected', async () => {
    const { deps, order, buffer, emitted } = makeDeps({
      pushClipCommit: async () => {
        order.push('clip');
        return false;
      },
    });
    buffer.push(50, 250, 0.6, 0, 0, 0, 115);
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('aborted');
    expect(order).toEqual(['clip']); // handoff never started
    expect(emitted).toHaveLength(0);
    expect(buffer.isEmpty()).toBe(true); // buffer cleared
  });

  it('aborts when the handoff cannot start', async () => {
    const { deps, order, buffer, emitted } = makeDeps({ beginHandoff: () => false });
    buffer.push(50, 250, 0.6, 0, 0, 0, 115);
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('aborted');
    expect(order).toEqual(['clip']);
    expect(emitted).toHaveLength(0);
    expect(buffer.isEmpty()).toBe(true);
  });

  it('aborts when the engine-side switch fails', async () => {
    const { deps, order, buffer, emitted } = makeDeps({
      awaitHandoffCompletion: async () => {
        order.push('switch');
        return 'failed';
      },
    });
    buffer.push(50, 250, 0.6, 0, 0, 0, 115);
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('aborted');
    expect(order).toEqual(['clip', 'handoff', 'switch']);
    expect(emitted).toHaveLength(0);
    expect(buffer.isEmpty()).toBe(true);
  });

  it('drops the replay when the stroke is cancelled mid-window', async () => {
    const { deps, buffer, emitted } = makeDeps({
      isCancelled: (() => {
        let calls = 0;
        return () => {
          calls++;
          // Cancelled from the second check on (after the switch completed).
          return calls >= 2;
        };
      })(),
    });
    buffer.push(50, 250, 0.6, 0, 0, 0, 115);
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('cancelled');
    expect(emitted).toHaveLength(0);
    expect(buffer.isEmpty()).toBe(true);
  });

  it('replays nothing (but succeeds) when no buffered point reaches the destination', async () => {
    const { deps, buffer, emitted } = makeDeps();
    buffer.push(50, 214, 0.4, 0, 0, 0, 105); // gap point only
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('replayed');
    expect(emitted).toHaveLength(0); // nothing to replay
    expect(buffer.isEmpty()).toBe(true);
  });

  it('aborts when the world frame is unavailable at replay time', async () => {
    const { deps, buffer, emitted } = makeDeps({ getWorldFrame: () => null });
    buffer.push(50, 250, 0.6, 0, 0, 0, 115);
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('aborted');
    expect(emitted).toHaveLength(0);
    expect(buffer.isEmpty()).toBe(true);
  });

  it('survives throwing async dependencies (defensive)', async () => {
    const { deps, buffer, emitted } = makeDeps({
      pushClipCommit: async () => {
        throw new Error('engine gone');
      },
    });
    buffer.push(50, 250, 0.6, 0, 0, 0, 115);
    const outcome = await runCrossPageStrokeHandoff(deps);
    expect(outcome).toBe('aborted');
    expect(emitted).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// module-level stroke-handoff seam
// ---------------------------------------------------------------------------

describe('stroke-handoff context seam', () => {
  it('defaults to null (single-page mode short-circuits)', () => {
    // Ensure no leakage from other tests.
    setNotebookStrokeHandoffContext(null);
    expect(getNotebookStrokeHandoffContext()).toBeNull();
  });

  it('registers and clears the context', () => {
    const ctx = {
      getLayout: () => null,
      getActiveRect: () => null,
      getCamera: () => null,
      beginHandoffToSlot: () => false,
      awaitHandoffCompletion: () => Promise.resolve('failed' as const),
    };
    setNotebookStrokeHandoffContext(ctx);
    expect(getNotebookStrokeHandoffContext()).toBe(ctx);
    setNotebookStrokeHandoffContext(null);
    expect(getNotebookStrokeHandoffContext()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// isWorldPointInsideRect
// ---------------------------------------------------------------------------

describe('isWorldPointInsideRect', () => {
  const r = rect(0, 0, 100, 200);
  it('uses half-open containment', () => {
    expect(isWorldPointInsideRect(0, 0, r)).toBe(true);
    expect(isWorldPointInsideRect(99.9, 199.9, r)).toBe(true);
    expect(isWorldPointInsideRect(100, 100, r)).toBe(false); // max edge exclusive
    expect(isWorldPointInsideRect(-1, 100, r)).toBe(false);
  });
});