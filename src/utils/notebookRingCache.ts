/**
 * Continuous Scroll — Phase 2B: 3-tier ghost ring cache + VRAM budget +
 * cancellable priority render queue.
 *
 * Pure logic only (no React, no engine imports): the orchestrator wires this
 * into the ghost flow (useNotebookContinuousScroll → loadGhostTexture →
 * setNativeNeighborPageSlots / setNativeNeighborSlotTexture). Single-page
 * Canvas mode (doc.notebook == null) never touches this module.
 *
 * GPU-side dedup already exists: the engine keys ghost textures by page_id
 * (`Document::neighbor_textures: HashMap<String, NeighborSlotTexture>` in
 * crates/ink-engine/src/document/doc.rs; set_neighbor_slot_texture /
 * neighbor_slot_texture both key by page_id). Therefore the JS side must
 * never upload or count the same pageId twice — one texture per unique
 * pageId, no matter how many slots display it (cross-mode arms repeat
 * pageIds). Evicted pageIds mean "out of range": the caller releases the GPU
 * texture and drops the JS bitmaps for every slot of that page.
 */

import {
  DEFAULT_GHOST_VRAM_BUDGET_BYTES,
  RING_TIER_ACTIVE,
  RING_TIER_CORE,
  RING_TIER_OUTER,
  type GhostCacheBudget,
  type GhostRenderQueueOptions,
  type GhostRenderRequest,
  type LayoutSlot,
  type RingTier,
  type RingTierAssignment,
} from './notebookContracts';
import type { WorldRect } from './notebookLayout';

/** RGBA8 ghost texture cost in bytes for one w×h page. */
export function estimateGhostVramBytes(width: number, height: number): number {
  const w = Number.isFinite(width) && width > 0 ? Math.floor(width) : 0;
  const h = Number.isFinite(height) && height > 0 ? Math.floor(height) : 0;
  return w * h * 4;
}

function sanitizeCoord(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function rectCenter(rect: WorldRect): { x: number; y: number } {
  return {
    x: sanitizeCoord(rect.x) + sanitizeCoord(rect.width) / 2,
    y: sanitizeCoord(rect.y) + sanitizeCoord(rect.height) / 2,
  };
}

function worldDistance(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return Math.sqrt(dx * dx + dy * dy);
}

/** Chebyshev distance between two grid coordinates (king-move metric). */
function chebyshev(ax: number, ay: number, bx: number, by: number): number {
  return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function sanitizeBudgetBytes(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_GHOST_VRAM_BUDGET_BYTES;
}

/**
 * Anchor-centric tier assignment + strict VRAM budgeting for the ghost ring.
 *
 * Tier rules (LOCKED by the Phase 2B spec):
 * - 3 (active): every slot whose pageIndex === anchorPageIndex. Cross mode
 *   may yield several (arms repeat the anchor pageId) — all are tier 3.
 * - 2 (core ring): slots within Chebyshev distance ≤ 1 of the anchor slot's
 *   gridCoord (grid/cross), or |pageIndex − anchorPageIndex| ≤ 1 when no
 *   gridCoord is present (linear/spread).
 * - 1 (outer ring): all remaining slots.
 *
 * distanceFromAnchor is the world-px distance between the slot center and
 * the anchor slot center. The anchor slot is the tier-3 slot closest to the
 * layout center (or the first tier-3 slot when no layout center is known).
 */
export class NotebookRingCache {
  private readonly maxVramBytes: number;
  /** Slot rects from the most recent assignRings() call (for applyBudget). */
  private lastSlots: LayoutSlot[] = [];

  constructor(budget?: Partial<GhostCacheBudget>) {
    this.maxVramBytes = sanitizeBudgetBytes(budget?.maxVramBytes);
  }

  /** Effective VRAM budget in bytes (default 64 MB, configurable). */
  get budgetBytes(): number {
    return this.maxVramBytes;
  }

  /**
   * Assigns a ring tier to every slot, anchored on `anchorPageIndex`.
   * Deterministic: output order matches input slot order.
   */
  assignRings(slots: LayoutSlot[], anchorPageIndex: number): RingTierAssignment[] {
    if (!Array.isArray(slots) || slots.length === 0) {
      this.lastSlots = [];
      return [];
    }
    this.lastSlots = slots;
    const safeAnchor =
      Number.isFinite(anchorPageIndex) ? Math.trunc(anchorPageIndex) : slots[0].pageIndex;

    // Tier-3 slots: every slot displaying the anchor page (cross arms repeat it).
    const activeSlots = slots.filter((slot) => slot.pageIndex === safeAnchor);

    // Anchor slot = tier-3 slot closest to the layout center; first tier-3
    // slot otherwise (layout center is derived from the slot union below).
    const anchorSlot = this.pickAnchorSlot(activeSlots, slots);
    const anchorCenter = rectCenter(anchorSlot.rect);

    return slots.map((slot) => {
      const center = rectCenter(slot.rect);
      const distanceFromAnchor = worldDistance(center.x, center.y, anchorCenter.x, anchorCenter.y);
      return {
        slotId: slot.slotId,
        pageIndex: slot.pageIndex,
        pageId: slot.pageId,
        tier: this.resolveTier(slot, anchorSlot, safeAnchor),
        distanceFromAnchor,
      };
    });
  }

  /**
   * Evicts FARTHEST-from-anchor first (LRU by distanceFromAnchor) until the
   * estimated VRAM fits the budget. VRAM is counted once per UNIQUE pageId
   * (the engine dedups textures by page_id), sized from the first slot rect
   * carrying that pageId. Returns the accepted assignments plus the evicted
   * pageIds ('out of range' — caller releases GPU texture + JS bitmaps).
   */
  applyBudget(
    assignments: RingTierAssignment[],
    budgetBytes?: number
  ): { accepted: RingTierAssignment[]; evictedPageIds: string[] } {
    if (!Array.isArray(assignments) || assignments.length === 0) {
      return { accepted: [], evictedPageIds: [] };
    }
    const budget = sanitizeBudgetBytes(budgetBytes ?? this.maxVramBytes);

    // VRAM cost per unique pageId: first slot rect wins (dedup — a page shown
    // in 3 slots costs exactly one RGBA8 texture).
    const costByPageId = new Map<string, number>();
    for (const assignment of assignments) {
      if (costByPageId.has(assignment.pageId)) continue;
      const slot = this.findSlotRect(assignment);
      costByPageId.set(assignment.pageId, slot ? estimateGhostVramBytes(slot.width, slot.height) : 0);
    }

    let total = 0;
    for (const cost of costByPageId.values()) total += cost;

    // LRU eviction: farthest-from-anchor page first, until within budget.
    // BUG #19: group by pageId and use the MINIMUM distance across all slots
    // of that page — a cross-mode anchor/core page repeated in multiple slots
    // must not be evicted ahead of a single outer-ring page just because one
    // of its arm slots happens to be far. Ties break deterministically by pageId.
    const evictedPageIds: string[] = [];
    if (total > budget) {
      const minDistByPageId = new Map<string, number>();
      for (const assignment of assignments) {
        const cur = minDistByPageId.get(assignment.pageId);
        if (cur === undefined || assignment.distanceFromAnchor < cur) {
          minDistByPageId.set(assignment.pageId, assignment.distanceFromAnchor);
        }
      }
      const pagesByDistance = [...minDistByPageId.entries()].sort((a, b) => {
        if (a[1] !== b[1]) return b[1] - a[1];
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
      });
      for (const [pageId] of pagesByDistance) {
        if (total <= budget) break;
        const cost = costByPageId.get(pageId) ?? 0;
        evictedPageIds.push(pageId);
        total -= cost;
      }
    }

    if (evictedPageIds.length === 0) {
      return { accepted: [...assignments], evictedPageIds: [] };
    }
    const evictedSet = new Set(evictedPageIds);
    const accepted = assignments.filter((assignment) => !evictedSet.has(assignment.pageId));
    return { accepted, evictedPageIds };
  }

  /**
   * Zero-copy dedup: pageId → slotIds. One GPU texture per pageId no matter
   * how many slots display it (cross-mode arms repeat pageIds).
   */
  dedupeByPageId(assignments: RingTierAssignment[]): Map<string, string[]> {
    const byPageId = new Map<string, string[]>();
    if (!Array.isArray(assignments)) return byPageId;
    for (const assignment of assignments) {
      const slotIds = byPageId.get(assignment.pageId);
      if (slotIds) {
        slotIds.push(assignment.slotId);
      } else {
        byPageId.set(assignment.pageId, [assignment.slotId]);
      }
    }
    return byPageId;
  }

  /** RGBA8 estimate: width × height × 4 bytes (NaN/Infinity/negative → 0). */
  estimateVramBytes(width: number, height: number): number {
    return estimateGhostVramBytes(width, height);
  }

  // ---------------------------------------------------------------------
  // internals
  // ---------------------------------------------------------------------

  private resolveTier(slot: LayoutSlot, anchorSlot: LayoutSlot, anchorPageIndex: number): RingTier {
    if (slot.pageIndex === anchorPageIndex) return RING_TIER_ACTIVE;
    const slotGrid = slot.gridCoord;
    const anchorGrid = anchorSlot.gridCoord;
    if (slotGrid && anchorGrid) {
      // Grid/cross: Chebyshev ≤ 1 around the anchor slot's grid coordinate.
      return chebyshev(slotGrid.gx, slotGrid.gy, anchorGrid.gx, anchorGrid.gy) <= 1
        ? RING_TIER_CORE
        : RING_TIER_OUTER;
    }
    // Linear/spread (no gridCoord): page-index adjacency.
    return Math.abs(slot.pageIndex - anchorPageIndex) <= 1 ? RING_TIER_CORE : RING_TIER_OUTER;
  }

  private pickAnchorSlot(activeSlots: LayoutSlot[], allSlots: LayoutSlot[]): LayoutSlot {
    if (activeSlots.length === 0) return allSlots[0];
    if (activeSlots.length === 1) return activeSlots[0];
    // Layout center = center of the union AABB of all slot rects.
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const slot of allSlots) {
      minX = Math.min(minX, slot.rect.x);
      minY = Math.min(minY, slot.rect.y);
      maxX = Math.max(maxX, slot.rect.x + slot.rect.width);
      maxY = Math.max(maxY, slot.rect.y + slot.rect.height);
    }
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    let best = activeSlots[0];
    let bestDistance = Infinity;
    for (const slot of activeSlots) {
      const center = rectCenter(slot.rect);
      const distance = worldDistance(center.x, center.y, centerX, centerY);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = slot;
      }
    }
    return best;
  }

  /**
   * applyBudget only receives assignments (no rects), so slot rects are
   * resolved lazily from the last assignRings() input; unknown slots cost 0.
   */
  private findSlotRect(assignment: RingTierAssignment): WorldRect | null {
    for (const slot of this.lastSlots) {
      if (slot.slotId === assignment.slotId) return slot.rect;
    }
    return null;
  }
}

/**
 * Cancellable priority queue for ghost renders (pdfWorker tiles / flattened
 * ink previews). Smaller priority number = closer to anchor = rendered first.
 *
 * Generation semantics (fast-scroll abort):
 * - submit() drops requests whose generation is older than the current one.
 * - nextGeneration() bumps the generation, invalidating everything submitted
 *   before (pending entries for old generations are dropped on dequeue).
 * - cancelGeneration(g) drops all pending requests for that generation.
 * - complete()/fail() free an in-flight slot; fail() does NOT retry.
 */
export class GhostRenderQueue {
  private readonly maxConcurrent: number;
  private generation = 0;
  private pending: GhostRenderRequest[] = [];
  private inFlightRequests: GhostRenderRequest[] = [];

  constructor(options?: GhostRenderQueueOptions) {
    const raw = options?.maxConcurrent;
    this.maxConcurrent =
      typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 2;
  }

  /** Number of renders currently occupying worker slots. */
  get inFlight(): number {
    return this.inFlightRequests.length;
  }

  /** Current generation (bumped by nextGeneration()). */
  get currentGeneration(): number {
    return this.generation;
  }

  /** Queues a request; drops it when its generation is already stale. */
  submit(request: GhostRenderRequest): void {
    if (!request || typeof request.pageId !== 'string' || request.pageId.length === 0) return;
    const generation = Number.isFinite(request.generation) ? Math.trunc(request.generation) : 0;
    if (generation < this.generation) return; // stale — fast scroll already moved on
    this.pending.push({ ...request, generation });
  }

  /** Drops all pending requests for `generation` (in-flight renders finish). */
  cancelGeneration(generation: number): void {
    if (!Number.isFinite(generation)) return;
    const target = Math.trunc(generation);
    this.pending = this.pending.filter((request) => request.generation !== target);
  }

  /** Bumps + returns the current generation (invalidates prior submissions). */
  nextGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  /**
   * Next request to render: smallest priority number first when an in-flight
   * slot is free, else null. Stale pending entries are skipped (dropped).
   */
  dequeue(): GhostRenderRequest | null {
    if (this.inFlightRequests.length >= this.maxConcurrent) return null;
    // Drop stale pending entries (generation older than current).
    this.pending = this.pending.filter((request) => request.generation >= this.generation);
    if (this.pending.length === 0) return null;
    let bestIndex = 0;
    for (let i = 1; i < this.pending.length; i += 1) {
      if (this.pending[i].priority < this.pending[bestIndex].priority) bestIndex = i;
    }
    const [request] = this.pending.splice(bestIndex, 1);
    this.inFlightRequests.push(request);
    return request;
  }

  /** Frees the in-flight slot for `pageId` (render succeeded). */
  complete(pageId: string): void {
    const index = this.inFlightRequests.findIndex((request) => request.pageId === pageId);
    if (index >= 0) this.inFlightRequests.splice(index, 1);
  }

  /** Frees the in-flight slot for `pageId` (render failed — no retry). */
  fail(pageId: string): void {
    this.complete(pageId);
  }
}