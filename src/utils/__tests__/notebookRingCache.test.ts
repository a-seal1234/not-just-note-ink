/**
 * Continuous Scroll — Phase 2B: ring cache + ghost render queue tests.
 *
 * Covers the LOCKED tier rules (linear / grid-Chebyshev / cross with duplicate
 * pageIds), LRU eviction under the 64 MB ghost VRAM budget with per-pageId
 * dedup accounting, pageId dedup mapping, and cancellable priority queue
 * semantics (stale generations, cancelGeneration, nextGeneration, maxConcurrent).
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GHOST_VRAM_BUDGET_BYTES,
  RING_TIER_ACTIVE,
  RING_TIER_CORE,
  RING_TIER_OUTER,
  type GhostRenderRequest,
  type LayoutSlot,
  type RingTierAssignment,
} from '../notebookContracts';
import { GhostRenderQueue, NotebookRingCache } from '../notebookRingCache';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/** A slot rect of `w`×`h` at world position (x, y). */
function rect(x: number, y: number, w = 100, h = 200) {
  return { x, y, width: w, height: h };
}

function slot(slotId: string, pageIndex: number, pageId: string, r: LayoutSlot['rect'], gridCoord?: LayoutSlot['gridCoord']): LayoutSlot {
  const s: LayoutSlot = { slotId, pageIndex, pageId, rect: r };
  if (gridCoord) s.gridCoord = gridCoord;
  return s;
}

/** Vertical linear stack: page i at y = i*height, no gap. */
function linearSlots(count: number, w = 100, h = 200): LayoutSlot[] {
  return Array.from({ length: count }, (_, i) =>
    slot(`slot:${i}`, i, `p${i}`, rect(0, i * h, w, h))
  );
}

/** K×K grid centered on (0,0); gridCoord gx,gy ∈ [-(K-1)/2, (K-1)/2]. */
function gridSlots(k: number, pitchX: number, pitchY: number, w = 100, h = 200): LayoutSlot[] {
  const r = (k - 1) / 2;
  const out: LayoutSlot[] = [];
  let idx = 0;
  for (let gy = -r; gy <= r; gy += 1) {
    for (let gx = -r; gx <= r; gx += 1) {
      out.push(slot(`slot:${gx}:${gy}`, idx, `p${idx}`, rect(gx * pitchX, gy * pitchY, w, h), { gx, gy }));
      idx += 1;
    }
  }
  return out;
}

/**
 * Cross layout: center K×K block (r=1) + 4 axis arms. The right-arm inner slot
 * repeats the anchor pageId (p4) to exercise duplicate-pageId tier-3 promotion.
 * No diagonal slots exist (|gx|>1 && |gy|>1 never occurs).
 */
function crossSlots(): LayoutSlot[] {
  const out: LayoutSlot[] = [];
  // Center 3×3 block, row-major: index = (gy+1)*3 + (gx+1).
  for (let gy = -1; gy <= 1; gy += 1) {
    for (let gx = -1; gx <= 1; gx += 1) {
      const idx = (gy + 1) * 3 + (gx + 1);
      out.push(slot(`slot:${gx}:${gy}`, idx, `p${idx}`, rect(gx * 120, gy * 220), { gx, gy }));
    }
  }
  // Arms (axis-only). Right inner arm repeats the anchor page p4.
  out.push(slot('slot:0:-2', 9, 'p9', rect(0, -2 * 220), { gx: 0, gy: -2 }));
  out.push(slot('slot:0:-3', 10, 'p10', rect(0, -3 * 220), { gx: 0, gy: -3 }));
  out.push(slot('slot:0:2', 11, 'p11', rect(0, 2 * 220), { gx: 0, gy: 2 }));
  out.push(slot('slot:0:3', 12, 'p12', rect(0, 3 * 220), { gx: 0, gy: 3 }));
  out.push(slot('slot:-2:0', 13, 'p13', rect(-2 * 120, 0), { gx: -2, gy: 0 }));
  out.push(slot('slot:-3:0', 14, 'p14', rect(-3 * 120, 0), { gx: -3, gy: 0 }));
  out.push(slot('slot:2:0', 4, 'p4', rect(2 * 120, 0), { gx: 2, gy: 0 })); // duplicate anchor pageId
  out.push(slot('slot:3:0', 15, 'p15', rect(3 * 120, 0), { gx: 3, gy: 0 }));
  return out;
}

function req(pageId: string, priority: number, generation = 0, slotId = `slot:${pageId}`): GhostRenderRequest {
  return { pageId, slotId, priority, generation };
}

function tierOf(assignments: RingTierAssignment[], slotId: string): number {
  const a = assignments.find((x) => x.slotId === slotId);
  expect(a, `missing assignment for ${slotId}`).toBeDefined();
  return a!.tier;
}

// ---------------------------------------------------------------------------
// tier assignment
// ---------------------------------------------------------------------------

describe('NotebookRingCache.assignRings — linear (no gridCoord)', () => {
  it('anchors on pageIndex, promotes ±1 to core, rest to outer', () => {
    const cache = new NotebookRingCache();
    const assignments = cache.assignRings(linearSlots(5), 2);

    expect(tierOf(assignments, 'slot:2')).toBe(RING_TIER_ACTIVE);
    expect(tierOf(assignments, 'slot:1')).toBe(RING_TIER_CORE);
    expect(tierOf(assignments, 'slot:3')).toBe(RING_TIER_CORE);
    expect(tierOf(assignments, 'slot:0')).toBe(RING_TIER_OUTER);
    expect(tierOf(assignments, 'slot:4')).toBe(RING_TIER_OUTER);
  });

  it('measures distanceFromAnchor as world-px center-to-center distance', () => {
    const cache = new NotebookRingCache();
    // page height 200, anchor p2 center y = 2*200+100 = 500.
    const assignments = cache.assignRings(linearSlots(5), 2);
    const bySlot = new Map(assignments.map((a) => [a.slotId, a]));

    expect(bySlot.get('slot:2')!.distanceFromAnchor).toBe(0);
    expect(bySlot.get('slot:1')!.distanceFromAnchor).toBe(200);
    expect(bySlot.get('slot:3')!.distanceFromAnchor).toBe(200);
    expect(bySlot.get('slot:0')!.distanceFromAnchor).toBe(400);
    expect(bySlot.get('slot:4')!.distanceFromAnchor).toBe(400);
  });

  it('falls back to the first slot when anchorPageIndex is NaN', () => {
    const cache = new NotebookRingCache();
    const assignments = cache.assignRings(linearSlots(3), Number.NaN);
    expect(tierOf(assignments, 'slot:0')).toBe(RING_TIER_ACTIVE);
    expect(tierOf(assignments, 'slot:1')).toBe(RING_TIER_CORE);
    expect(tierOf(assignments, 'slot:2')).toBe(RING_TIER_OUTER);
  });
});

describe('NotebookRingCache.assignRings — grid (Chebyshev core)', () => {
  it('promotes the 3×3 Chebyshev≤1 neighborhood to core, rest to outer', () => {
    const cache = new NotebookRingCache();
    // 5×5 grid (K=5, r=2): anchor at center (0,0) = pageIndex 12.
    const slots = gridSlots(5, 120, 220);
    const assignments = cache.assignRings(slots, 12);

    expect(tierOf(assignments, 'slot:0:0')).toBe(RING_TIER_ACTIVE);
    // 8 Chebyshev≤1 neighbors → core.
    for (const [gx, gy] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]) {
      expect(tierOf(assignments, `slot:${gx}:${gy}`)).toBe(RING_TIER_CORE);
    }
    // Chebyshev==2 ring → outer (16 slots).
    let outerCount = 0;
    for (const s of slots) {
      const gc = s.gridCoord!;
      if (Math.max(Math.abs(gc.gx), Math.abs(gc.gy)) === 2) {
        expect(tierOf(assignments, s.slotId)).toBe(RING_TIER_OUTER);
        outerCount += 1;
      }
    }
    expect(outerCount).toBe(16);
  });
});

describe('NotebookRingCache.assignRings — cross (duplicate pageIds + arms)', () => {
  it('promotes every anchor-page slot to tier 3, arms to tier 1', () => {
    const cache = new NotebookRingCache();
    const slots = crossSlots();
    const assignments = cache.assignRings(slots, 4); // anchor p4 at (0,0)

    // Both p4 slots (center + right-arm duplicate) are tier 3.
    expect(tierOf(assignments, 'slot:0:0')).toBe(RING_TIER_ACTIVE);
    expect(tierOf(assignments, 'slot:2:0')).toBe(RING_TIER_ACTIVE);

    // 8 Chebyshev≤1 center neighbors → core.
    for (const id of ['slot:-1:-1', 'slot:0:-1', 'slot:1:-1', 'slot:-1:0', 'slot:1:0', 'slot:-1:1', 'slot:0:1', 'slot:1:1']) {
      expect(tierOf(assignments, id)).toBe(RING_TIER_CORE);
    }

    // Axis arms (Chebyshev≥2, non-anchor) → outer.
    for (const id of ['slot:0:-2', 'slot:0:-3', 'slot:0:2', 'slot:0:3', 'slot:-2:0', 'slot:-3:0', 'slot:3:0']) {
      expect(tierOf(assignments, id)).toBe(RING_TIER_OUTER);
    }
  });

  it('has no diagonal slots (empty diagonal quadrants absent)', () => {
    const slots = crossSlots();
    const diagonals = slots.filter((s) => {
      const gc = s.gridCoord!;
      return Math.abs(gc.gx) > 1 && Math.abs(gc.gy) > 1;
    });
    expect(diagonals).toHaveLength(0);
  });

  it('picks the tier-3 slot closest to the layout center as the anchor', () => {
    const cache = new NotebookRingCache();
    const assignments = cache.assignRings(crossSlots(), 4);
    const bySlot = new Map(assignments.map((a) => [a.slotId, a]));
    // (0,0) sits at the union-AABB center → distance 0; (2,0) duplicate is 240px away.
    expect(bySlot.get('slot:0:0')!.distanceFromAnchor).toBe(0);
    expect(bySlot.get('slot:2:0')!.distanceFromAnchor).toBe(240);
  });
});

// ---------------------------------------------------------------------------
// LRU eviction + VRAM budget
// ---------------------------------------------------------------------------

describe('NotebookRingCache.applyBudget — LRU eviction under 64 MB', () => {
  it('evicts farthest-from-anchor pages first until within budget', () => {
    const cache = new NotebookRingCache(); // default 64 MiB
    // 20 pages × 1000×1000 RGBA8 = 4 MB each → 80 MB total.
    const slots = linearSlots(20, 1000, 1000);
    const assignments = cache.assignRings(slots, 9); // anchor middle

    const result = cache.applyBudget(assignments);
    // 80 MB → must shed ≥ 12.9 MB → 4 pages (16 MB) → 64 MB ≤ 67,108,864.
    // Farthest first: p19 (10k), p0/p18 (9k), p1 (8k).
    expect(result.evictedPageIds).toEqual(['p19', 'p0', 'p18', 'p1']);
    expect(result.accepted).toHaveLength(16);
  });

  it('counts a duplicated pageId once (dedup accounting)', () => {
    const cache = new NotebookRingCache();
    // p0..p7 unique + 'dup' repeated across 3 slots → 9 unique pages × 4 MB = 36 MB.
    const slots: LayoutSlot[] = [];
    for (let i = 0; i < 8; i += 1) slots.push(slot(`slot:${i}`, i, `p${i}`, rect(0, i * 1000, 1000, 1000)));
    slots.push(slot('slot:8', 8, 'dup', rect(0, 8000, 1000, 1000)));
    slots.push(slot('slot:9', 9, 'dup', rect(0, 9000, 1000, 1000)));
    slots.push(slot('slot:10', 10, 'dup', rect(0, 10000, 1000, 1000)));
    const assignments = cache.assignRings(slots, 0);

    // Budget exactly equals the deduped total (9 unique × 4 MB) → no eviction
    // (would evict if dup counted 3×).
    const fits = cache.applyBudget(assignments, 36 * 1000 * 1000);
    expect(fits.evictedPageIds).toEqual([]);
    expect(fits.accepted).toHaveLength(11);

    // One page short → evict the farthest pageId ('dup', all 3 slots at once).
    const tight = cache.applyBudget(assignments, 32 * 1000 * 1000);
    expect(tight.evictedPageIds).toEqual(['dup']);
    expect(tight.accepted).toHaveLength(8); // p0..p7 only
  });

  it('honours a configurable constructor budget', () => {
    const cache = new NotebookRingCache({ maxVramBytes: 50 * 1000 * 1000 });
    const assignments = cache.assignRings(linearSlots(20, 1000, 1000), 9);
    const result = cache.applyBudget(assignments);
    // 80 MB → 50 MB needs ≥ 30 MB shed → 8 pages (32 MB) → 48 MB ≤ 50 MB.
    expect(result.evictedPageIds).toHaveLength(8);
    expect(result.evictedPageIds[0]).toBe('p19');
    expect(result.accepted).toHaveLength(12);
  });

  it('returns everything when total fits the budget', () => {
    const cache = new NotebookRingCache();
    const assignments = cache.assignRings(linearSlots(3, 100, 200), 1);
    const result = cache.applyBudget(assignments);
    expect(result.evictedPageIds).toEqual([]);
    expect(result.accepted).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// pageId dedup
// ---------------------------------------------------------------------------

describe('NotebookRingCache.dedupeByPageId', () => {
  it('maps each pageId to its slotIds (zero-copy dedup)', () => {
    const cache = new NotebookRingCache();
    const slots: LayoutSlot[] = [];
    for (let i = 0; i < 8; i += 1) slots.push(slot(`slot:${i}`, i, `p${i}`, rect(0, i * 100, 100, 200)));
    slots.push(slot('slot:8', 8, 'dup', rect(0, 800, 100, 200)));
    slots.push(slot('slot:9', 9, 'dup', rect(0, 900, 100, 200)));
    slots.push(slot('slot:10', 10, 'dup', rect(0, 1000, 100, 200)));
    const assignments = cache.assignRings(slots, 0);

    const byPageId = cache.dedupeByPageId(assignments);
    expect(byPageId.size).toBe(9); // p0..p7 + dup
    expect(byPageId.get('dup')).toEqual(['slot:8', 'slot:9', 'slot:10']);
    expect(byPageId.get('p0')).toEqual(['slot:0']);
  });

  it('counts VRAM once per unique pageId via estimateVramBytes', () => {
    const cache = new NotebookRingCache();
    // One 1000×1000 RGBA8 texture = 4 MB regardless of how many slots show it.
    expect(cache.estimateVramBytes(1000, 1000)).toBe(4 * 1000 * 1000);
    const byPageId = cache.dedupeByPageId([
      { slotId: 'a', pageIndex: 0, pageId: 'x', tier: 3, distanceFromAnchor: 0 },
      { slotId: 'b', pageIndex: 0, pageId: 'x', tier: 1, distanceFromAnchor: 10 },
      { slotId: 'c', pageIndex: 0, pageId: 'x', tier: 1, distanceFromAnchor: 20 },
    ]);
    expect(byPageId.get('x')).toHaveLength(3);
    // A single texture cost, not three.
    expect(cache.estimateVramBytes(1000, 1000)).toBe(4 * 1000 * 1000);
  });
});

// ---------------------------------------------------------------------------
// ghost render queue
// ---------------------------------------------------------------------------

describe('GhostRenderQueue', () => {
  it('defaults to maxConcurrent=2 and dequeues smallest priority first', () => {
    const q = new GhostRenderQueue();
    q.submit(req('a', 5));
    q.submit(req('b', 1));
    q.submit(req('c', 3));

    expect(q.inFlight).toBe(0);
    expect(q.dequeue()!.pageId).toBe('b'); // priority 1
    expect(q.inFlight).toBe(1);
    expect(q.dequeue()!.pageId).toBe('c'); // priority 3
    expect(q.inFlight).toBe(2);
    expect(q.dequeue()).toBeNull(); // both slots busy

    q.complete('b');
    expect(q.inFlight).toBe(1);
    expect(q.dequeue()!.pageId).toBe('a'); // priority 5
    expect(q.dequeue()).toBeNull();
  });

  it('drops submits whose generation is older than the current one', () => {
    const q = new GhostRenderQueue();
    q.nextGeneration(); // → 1
    q.submit(req('stale', 1, 0)); // gen 0 < 1 → dropped
    q.submit(req('fresh', 1, 1)); // gen 1 ≥ 1 → kept
    expect(q.dequeue()!.pageId).toBe('fresh');
    expect(q.dequeue()).toBeNull();
  });

  it('cancelGeneration drops all pending requests for that generation', () => {
    const q = new GhostRenderQueue();
    q.submit(req('x', 1, 1));
    q.submit(req('y', 2, 2));
    q.cancelGeneration(1);
    expect(q.dequeue()!.pageId).toBe('y');
    expect(q.dequeue()).toBeNull();
  });

  it('nextGeneration invalidates previously submitted pending requests', () => {
    const q = new GhostRenderQueue();
    q.submit(req('old', 1, 0));
    q.nextGeneration(); // → 1; pending 'old' (gen 0) is now stale
    expect(q.dequeue()).toBeNull();
  });

  it('fail frees the in-flight slot without retrying', () => {
    const q = new GhostRenderQueue();
    q.submit(req('p', 1, 0));
    expect(q.dequeue()!.pageId).toBe('p');
    expect(q.inFlight).toBe(1);
    q.fail('p');
    expect(q.inFlight).toBe(0);
    expect(q.dequeue()).toBeNull(); // not requeued
  });

  it('drops requests with an empty pageId', () => {
    const q = new GhostRenderQueue();
    q.submit({ pageId: '', slotId: 's', priority: 1, generation: 0 });
    expect(q.dequeue()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// edge cases
// ---------------------------------------------------------------------------

describe('NotebookRingCache — edge cases', () => {
  it('returns an empty assignment list for empty slots', () => {
    const cache = new NotebookRingCache();
    expect(cache.assignRings([], 0)).toEqual([]);
    expect(cache.applyBudget([])).toEqual({ accepted: [], evictedPageIds: [] });
  });

  it('handles a single page (anchor only, distance 0)', () => {
    const cache = new NotebookRingCache();
    const assignments = cache.assignRings([slot('slot:0', 0, 'p0', rect(0, 0))], 0);
    expect(assignments).toHaveLength(1);
    expect(assignments[0].tier).toBe(RING_TIER_ACTIVE);
    expect(assignments[0].distanceFromAnchor).toBe(0);
  });

  it('produces no tier-3 assignment when the anchor page is absent', () => {
    const cache = new NotebookRingCache();
    const assignments = cache.assignRings(linearSlots(3), 99);
    expect(assignments.every((a) => a.tier !== RING_TIER_ACTIVE)).toBe(true);
  });

  it('guards estimateVramBytes against NaN / Infinity / negative', () => {
    const cache = new NotebookRingCache();
    expect(cache.estimateVramBytes(Number.NaN, 100)).toBe(0);
    expect(cache.estimateVramBytes(100, Number.POSITIVE_INFINITY)).toBe(0);
    expect(cache.estimateVramBytes(-5, 100)).toBe(0);
    expect(cache.estimateVramBytes(100, 200)).toBe(80_000);
  });

  it('keeps distanceFromAnchor finite when a slot rect has NaN coords', () => {
    const cache = new NotebookRingCache();
    const slots = [
      slot('slot:0', 0, 'p0', rect(0, 0)),
      slot('slot:1', 1, 'p1', { x: Number.NaN, y: 200, width: 100, height: 200 }),
    ];
    const assignments = cache.assignRings(slots, 0);
    expect(assignments.every((a) => Number.isFinite(a.distanceFromAnchor))).toBe(true);
  });

  it('exposes the default 64 MB budget', () => {
    expect(new NotebookRingCache().budgetBytes).toBe(DEFAULT_GHOST_VRAM_BUDGET_BYTES);
    expect(DEFAULT_GHOST_VRAM_BUDGET_BYTES).toBe(64 * 1024 * 1024);
  });
});