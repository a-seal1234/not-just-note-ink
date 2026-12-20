/**
 * Continuous Scroll Phase 2/3 — SHARED CONTRACTS (locked by the Orchestrator,
 * Wave 0). Both Phase 2A (layout strategies) and Phase 2B (ring cache) subagents
 * import from here; NEITHER may modify this file. Request changes through the
 * Orchestrator instead.
 *
 * All exports are types/constants only (erased at runtime — no import cycles
 * with notebookLayout.ts, which imports these types back).
 */

import type { PageWorldRect, WorldBounds, WorldRect } from './notebookLayout';

// ---------------------------------------------------------------------------
// Phase 2A — layout arrangement strategies
// ---------------------------------------------------------------------------

/** Layout axis direction (renamed from the Phase 1 `NotebookLayoutMode`). */
export type NotebookLayoutDirection = 'vertical' | 'horizontal';

/**
 * Arrangement strategy for a notebook's World-Space layout.
 * - `linear`: Phase 1 behavior — one column/row, pages in order.
 * - `spread`: 2-page book pairs (facing spreads).
 * - `grid`: K×K non-repeating grid across all pages (±1 horizontal neighbor,
 *   ±K vertical neighbor).
 * - `cross`: center K×K block (r = (K-1)/2) with 4 arms (↑ ↓ ← →) extending to
 *   page 0 (top/left = negative direction) and the last page (bottom/right =
 *   positive direction); empty diagonal quadrants (|gx| > r && |gy| > r);
 *   `slotId` is distinct from `pageId` (arms may repeat a pageId).
 */
export type NotebookLayoutMode = 'linear' | 'spread' | 'grid' | 'cross';

/** Center block size K for grid/cross (navigator window radius r = (K-1)/2). */
export type NotebookGridSize = 1 | 3 | 5;

export const DEFAULT_NOTEBOOK_LAYOUT_MODE: NotebookLayoutMode = 'linear';
/** Default K — preserves the Phase 1 `[n-1, n, n+1]` navigator strip (r = 1). */
export const DEFAULT_NOTEBOOK_GRID_SIZE: NotebookGridSize = 3;

/** Grid coordinate of a slot (grid/cross modes; undefined for linear/spread). */
export interface LayoutSlotGridCoord {
  gx: number;
  gy: number;
}

/**
 * One display slot in World Space. A slot shows one notebook page; in `cross`
 * mode the same `pageId` may appear in multiple slots (arms), so `slotId` —
 * never `pageId` — is the unique key for hit-testing and handoff.
 */
export interface LayoutSlot {
  /** Unique slot key (e.g. `slot:<pageIndex>` or `slot:<gx>:<gy>`). */
  slotId: string;
  /** Notebook page index this slot displays. */
  pageIndex: number;
  /** Notebook page id this slot displays. */
  pageId: string;
  /** World-Space rect (pure geometry — page identity lives on the slot). */
  rect: WorldRect;
  /** Grid coordinate (grid/cross modes only). */
  gridCoord?: LayoutSlotGridCoord;
}

/**
 * Full slot-driven layout result. Superset of the Phase 1 `NotebookWorldLayout`
 * shape: `rects` (primary rect per page = first slot occurrence) and `bounds`
 * (union of ALL slot rects) keep Phase 1 consumers working.
 */
export interface NotebookSlotLayout {
  arrangement: NotebookLayoutMode;
  direction: NotebookLayoutDirection;
  centerSize: NotebookGridSize;
  pageGap: number;
  /** All display slots, deterministic order. */
  slots: LayoutSlot[];
  /** Primary rect per page (first slot occurrence) — Phase 1 compatibility. */
  rects: PageWorldRect[];
  /** Union of all slot rects. */
  bounds: WorldBounds;
}

// ---------------------------------------------------------------------------
// Phase 2A — dynamic minZoom + clamp extensions (additive, optional)
// ---------------------------------------------------------------------------

/** Safe floor for the dynamic notebook minZoom (never zoom out past ~15%). */
export const DYNAMIC_MIN_ZOOM_FLOOR = 0.15;

// `NotebookWorldClamp` (notebookWorldCamera.ts) gains OPTIONAL fields:
//   minZoom?: number;                       // dynamic zoom floor (hook-set)
//   arrangement?: NotebookLayoutMode;       // arm-aware clamp switch
//   slots?: LayoutSlot[];                   // slot rects for cross clamp
// `clampPanToWorldBounds` signature is UNCHANGED.

// ---------------------------------------------------------------------------
// Phase 2B — ring cache tiers, VRAM budget, render queue
// ---------------------------------------------------------------------------

/**
 * Ghost render tier (higher = crisper/more expensive):
 * - 3 (active): the anchor page's slot(s) — live Document + full LOD.
 * - 2 (core ring): immediate neighbors / center 3×3 — crisp ghost preview.
 * - 1 (outer ring): visible arms / rest of layout — low-res fast preview.
 * Slots evicted by the VRAM budget leave all tiers (GPU texture released,
 * JS bitmaps dropped).
 */
export type RingTier = 3 | 2 | 1;
export const RING_TIER_ACTIVE: RingTier = 3;
export const RING_TIER_CORE: RingTier = 2;
export const RING_TIER_OUTER: RingTier = 1;

/** Strict ghost VRAM budget (default 64 MB, configurable). */
export interface GhostCacheBudget {
  maxVramBytes: number;
}
export const DEFAULT_GHOST_VRAM_BUDGET_BYTES = 64 * 1024 * 1024;

/** Ring-cache assignment for one slot (anchor-centric). */
export interface RingTierAssignment {
  slotId: string;
  pageIndex: number;
  pageId: string;
  tier: RingTier;
  /** World-px distance from the slot center to the anchor slot center. */
  distanceFromAnchor: number;
}

/** One pdfWorker ghost-render request (priority queue entry). */
export interface GhostRenderRequest {
  pageId: string;
  slotId: string;
  /** Smaller = closer to anchor = higher priority. */
  priority: number;
  /** Stale generations must be dropped on fast scroll (abort cancellation). */
  generation: number;
}

export interface GhostRenderQueueOptions {
  /** Max concurrent renders (default 2). */
  maxConcurrent?: number;
}