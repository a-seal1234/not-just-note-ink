/**
 * Continuous Scroll — Canvas Navigator strip geometry (pure).
 *
 * When Continuous Scroll is active for a notebook, the Navigator panel renders
 * a local window of slots centered on the ANCHOR page (hysteresis-resolved
 * during pans) instead of the single active artboard:
 *
 *  - {@link computeNavigatorStripWindow} slices `[anchor-1, anchor, anchor+1]`
 *    (the Phase 1 linear window), clamped at the notebook's first/last page.
 *  - Phase 2A generalizes the window to ANY arrangement mode via
 *    {@link computeFocusWindowSlots} / {@link computeFocusWindowBounds}: the
 *    slots shown around the anchor for `linear` / `spread` / `grid` / `cross`
 *    (for `linear` + centerSize 3 the focus window IS `[n-1, n, n+1]`, so
 *    Phase 1 behavior is preserved exactly).
 *  - {@link computeStripWorldBounds} unions the window's World rects (the strip
 *    keeps the layout's real `pageGap`, so vertical/horizontal direction and
 *    per-page sizes are respected).
 *  - {@link computeStripMetrics} fits the strip bounds into the Navigator stage
 *    (same fit/centering math as `computePreviewBoxMetrics`).
 *  - {@link worldPointToStrip} / {@link stripPointToWorld} map between World
 *    Space and stage-local px (drag-to-pan sync) — arrangement-agnostic (they
 *    only depend on the fitted bounds).
 *  - {@link computeStripViewportQuad} projects the main viewport's World rect
 *    (from `computeViewportWorldRect`) into the strip so the red indicator
 *    slides smoothly across page boundaries while panning.
 *
 * Single-page mode (`doc.notebook == null`) never touches this module — the
 * Navigator keeps its original single-artboard behavior byte-for-byte.
 */

import type { LayoutSlot, NotebookSlotLayout } from './notebookContracts';
import type {
  NotebookWorldLayout,
  PageWorldRect,
  WorldBounds,
  WorldPoint,
  WorldRect,
} from './notebookLayout';

/** Stage-local padding around the strip (matches the Navigator's PREVIEW_PADDING). */
export const STRIP_PREVIEW_PADDING = 8;

/** The `[n-1, n, n+1]` local window, clamped to the notebook bounds. */
export interface NavigatorStripWindow {
  /** Inclusive first page index in the window. */
  start: number;
  /** Inclusive last page index in the window. */
  end: number;
  /** Anchor page index the window is centered on (clamped into the notebook). */
  anchorIndex: number;
}

/** Strip fit metrics: World bounds → stage-local px mapping. */
export interface StripMetrics {
  stageW: number;
  stageH: number;
  /** Stage px position of the strip bounds' top-left corner. */
  offsetX: number;
  offsetY: number;
  /** Strip bounds' stage-px size. */
  drawW: number;
  drawH: number;
  /** World px → stage px scale. */
  scale: number;
  /** The strip World bounds these metrics were fitted to. */
  bounds: WorldBounds;
}

/**
 * Slice the 3-page local window `[n-1, n, n+1]` centered on `anchorIndex`,
 * clamped to `[0, pageCount-1]` (out-of-bounds pages are omitted at the
 * notebook's start/end). Invalid input degrades to a safe single-page window.
 */
export function computeNavigatorStripWindow(
  anchorIndex: number,
  pageCount: number
): NavigatorStripWindow {
  if (!Number.isFinite(pageCount) || pageCount <= 0) {
    return { start: 0, end: 0, anchorIndex: 0 };
  }
  const safeCount = Math.floor(pageCount);
  const n = Number.isFinite(anchorIndex)
    ? Math.min(Math.max(Math.round(anchorIndex), 0), safeCount - 1)
    : 0;
  return {
    start: Math.max(0, n - 1),
    end: Math.min(safeCount - 1, n + 1),
    anchorIndex: n,
  };
}

// ---------------------------------------------------------------------------
// Phase 2A — layout-driven focus window (any arrangement mode)
// ---------------------------------------------------------------------------

/** Clamp an anchor page index into `[0, pageCount-1]` (invalid → 0). */
function clampAnchorIndex(anchorPageIndex: number, pageCount: number): number {
  if (!Number.isFinite(pageCount) || pageCount <= 0) return 0;
  const safeCount = Math.floor(pageCount);
  if (!Number.isFinite(anchorPageIndex)) return 0;
  return Math.min(Math.max(Math.round(anchorPageIndex), 0), safeCount - 1);
}

/**
 * The Navigator's FOCUS WINDOW: the slots shown around the anchor page for
 * ANY arrangement mode (Phase 2A generalization of the Phase 1
 * `[n-1, n, n+1]` strip).
 *
 * Window rules (r = (centerSize − 1) / 2, anchor clamped into the notebook):
 * - `linear`: pages [n−r … n+r] — for the default K=3 this is exactly the
 *   Phase 1 `[n−1, n, n+1]` window.
 * - `spread`: spreads [s−r … s+r] (s = floor(n/2)) — every slot of those
 *   spreads (the anchor's facing pair plus the neighboring spreads).
 * - `grid` / `cross`: every slot whose gridCoord lies within Chebyshev
 *   distance r of the anchor page's PRIMARY cell (its first slot occurrence) —
 *   the K×K neighborhood around the anchor's cell. Empty diagonal quadrants
 *   in `cross` simply contribute no slots.
 */
export interface NavigatorFocusWindow {
  /** The window's slots, in layout slot order. */
  slots: LayoutSlot[];
  /** Anchor page index the window is centered on (clamped into the notebook). */
  anchorIndex: number;
}

/** The focus window's slots for `anchorPageIndex` (empty for an empty layout). */
export function computeFocusWindowSlots(
  layout: NotebookSlotLayout,
  anchorPageIndex: number
): LayoutSlot[] {
  const slotList = Array.isArray(layout?.slots) ? layout.slots : [];
  const rectCount = Array.isArray(layout?.rects) ? layout.rects.length : 0;
  if (slotList.length === 0 || rectCount === 0) return [];
  const n = clampAnchorIndex(anchorPageIndex, rectCount);
  const arrangement = layout.arrangement ?? 'linear';
  const k = layout.centerSize === 1 || layout.centerSize === 5 ? layout.centerSize : 3;
  const r = (k - 1) / 2;

  if (arrangement === 'linear') {
    const start = n - r;
    const end = n + r;
    // Linear slots are page-ordered (`slot:<pageIndex>`), one per page.
    return slotList.filter((slot) => slot.pageIndex >= start && slot.pageIndex <= end);
  }

  if (arrangement === 'spread') {
    const spreadOf = (pageIndex: number) => Math.floor(pageIndex / 2);
    const s = spreadOf(n);
    const startSpread = s - r;
    const endSpread = s + r;
    return slotList.filter((slot) => {
      const sp = spreadOf(slot.pageIndex);
      return sp >= startSpread && sp <= endSpread;
    });
  }

  // grid / cross: Chebyshev neighborhood around the anchor's primary cell.
  const primary = slotList.find((slot) => slot.pageIndex === n && slot.gridCoord);
  if (!primary?.gridCoord) {
    // No grid-coordinated slot for the anchor (cannot happen for grid/cross):
    // degrade to the anchor page's own slots.
    return slotList.filter((slot) => slot.pageIndex === n);
  }
  const { gx, gy } = primary.gridCoord;
  return slotList.filter((slot) => {
    const coord = slot.gridCoord;
    if (!coord) return false;
    return Math.abs(coord.gx - gx) <= r && Math.abs(coord.gy - gy) <= r;
  });
}

/** The full focus window (slots + clamped anchor index). */
export function computeFocusWindow(
  layout: NotebookSlotLayout,
  anchorPageIndex: number
): NavigatorFocusWindow {
  const rectCount = Array.isArray(layout?.rects) ? layout.rects.length : 0;
  return {
    slots: computeFocusWindowSlots(layout, anchorPageIndex),
    anchorIndex: clampAnchorIndex(anchorPageIndex, rectCount),
  };
}

/**
 * AABB of the focus window's slot rects (+ optional symmetric padding) — the
 * strip bounds the Navigator fits into its stage. For `linear` + centerSize 3
 * this equals the Phase 1 `[n−1, n, n+1]` window bounds exactly; empty window
 * degrades to a unit bounds at the origin (same contract as
 * {@link computeStripWorldBounds}).
 */
export function computeFocusWindowBounds(
  layout: NotebookSlotLayout,
  anchorPageIndex: number,
  paddingPx = 0
): WorldBounds {
  const slots = computeFocusWindowSlots(layout, anchorPageIndex);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const slot of slots) {
    const rect = slot?.rect;
    if (!rect) continue;
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { x: 0, y: 0, width: 1, height: 1 };
  }
  const pad = Number.isFinite(paddingPx) && paddingPx > 0 ? paddingPx : 0;
  return {
    x: minX - pad,
    y: minY - pad,
    width: maxX - minX + pad * 2,
    height: maxY - minY + pad * 2,
  };
}

/**
 * Union of the window's page World rects — the strip's World bounds. Keeps the
 * layout's real gaps and per-page sizes (vertical/horizontal direction
 * respected); `paddingPx` grows the union symmetrically (default 0).
 */
export function computeStripWorldBounds(
  layout: NotebookWorldLayout,
  window: NavigatorStripWindow,
  paddingPx = 0
): WorldBounds {
  const rects = layout?.rects ?? [];
  const start = Math.max(0, Math.min(window.start, rects.length - 1));
  const end = Math.max(start, Math.min(window.end, rects.length - 1));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = start; i <= end; i++) {
    const r = rects[i];
    if (!r) continue;
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    // Empty window (no rects): degenerate unit bounds at the origin.
    return { x: 0, y: 0, width: 1, height: 1 };
  }
  const pad = Number.isFinite(paddingPx) && paddingPx > 0 ? paddingPx : 0;
  return {
    x: minX - pad,
    y: minY - pad,
    width: maxX - minX + pad * 2,
    height: maxY - minY + pad * 2,
  };
}

/**
 * Fit the strip World bounds into a `(stageW, stageH)` Navigator stage —
 * same fit/centering math as `computePreviewBoxMetrics` (uniform scale,
 * centered, padded).
 */
export function computeStripMetrics(
  stageW: number,
  stageH: number,
  stripBounds: WorldBounds,
  paddingPx = STRIP_PREVIEW_PADDING
): StripMetrics {
  const safeW = Math.max(24, Number.isFinite(stageW) ? stageW : 24);
  const safeH = Math.max(24, Number.isFinite(stageH) ? stageH : 24);
  const boundsW = Math.max(1, stripBounds.width);
  const boundsH = Math.max(1, stripBounds.height);
  const availW = Math.max(12, safeW - paddingPx * 2);
  const availH = Math.max(12, safeH - paddingPx * 2);
  const scale = Math.min(availW / boundsW, availH / boundsH);
  const drawW = Math.max(1, boundsW * scale);
  const drawH = Math.max(1, boundsH * scale);
  return {
    stageW: safeW,
    stageH: safeH,
    offsetX: (safeW - drawW) / 2,
    offsetY: (safeH - drawH) / 2,
    drawW,
    drawH,
    scale,
    bounds: stripBounds,
  };
}

/** World Space point → strip-local stage px. */
export function worldPointToStrip(pt: WorldPoint, metrics: StripMetrics): WorldPoint {
  return {
    x: metrics.offsetX + (pt.x - metrics.bounds.x) * metrics.scale,
    y: metrics.offsetY + (pt.y - metrics.bounds.y) * metrics.scale,
  };
}

/** Strip-local stage px → World Space point. */
export function stripPointToWorld(pt: WorldPoint, metrics: StripMetrics): WorldPoint {
  const scale = Math.max(1e-9, metrics.scale);
  return {
    x: metrics.bounds.x + (pt.x - metrics.offsetX) / scale,
    y: metrics.bounds.y + (pt.y - metrics.offsetY) / scale,
  };
}

/**
 * Project a World-Space rect (the main viewport's World footprint, from
 * `computeViewportWorldRect`) into the strip as stage-local corners
 * `[TL, TR, BR, BL]`. The rect is an axis-aligned World box (rotation folded
 * in upstream), so the quad slides smoothly across page boundaries as the
 * camera pans — even before pen-down switches `activePage`.
 */
export function computeStripViewportQuad(
  viewportWorld: WorldRect,
  metrics: StripMetrics
): [WorldPoint, WorldPoint, WorldPoint, WorldPoint] {
  const tl = worldPointToStrip({ x: viewportWorld.x, y: viewportWorld.y }, metrics);
  const tr = worldPointToStrip(
    { x: viewportWorld.x + viewportWorld.width, y: viewportWorld.y },
    metrics
  );
  const br = worldPointToStrip(
    { x: viewportWorld.x + viewportWorld.width, y: viewportWorld.y + viewportWorld.height },
    metrics
  );
  const bl = worldPointToStrip({ x: viewportWorld.x, y: viewportWorld.y + viewportWorld.height }, metrics);
  return [tl, tr, br, bl];
}

/**
 * Page index whose World rect contains the strip-local point (drag hit-test),
 * or null when the point lands outside every window page (gap/matte).
 */
export function stripPointToPageIndex(
  pt: WorldPoint,
  metrics: StripMetrics,
  layout: NotebookWorldLayout,
  window: NavigatorStripWindow
): number | null {
  const world = stripPointToWorld(pt, metrics);
  const rects = layout?.rects ?? [];
  for (let i = Math.max(0, window.start); i <= Math.min(window.end, rects.length - 1); i++) {
    const r = rects[i];
    if (!r) continue;
    if (world.x >= r.x && world.x < r.x + r.width && world.y >= r.y && world.y < r.y + r.height) {
      return i;
    }
  }
  return null;
}

/**
 * Phase 2A — slot-based drag hit-test for ANY arrangement mode: the first
 * focus-window slot whose World rect contains the strip-local point, or null
 * when the point lands outside every window slot (gap/matte). Unlike
 * {@link stripPointToPageIndex} this is unambiguous for `cross` layouts
 * (arms may repeat pageIds — the SLOT is the unique key).
 */
export function focusWindowSlotAtPoint(
  pt: WorldPoint,
  metrics: StripMetrics,
  slots: ReadonlyArray<LayoutSlot>
): LayoutSlot | null {
  const world = stripPointToWorld(pt, metrics);
  for (const slot of slots) {
    const rect = slot?.rect;
    if (!rect) continue;
    if (
      world.x >= rect.x &&
      world.x < rect.x + rect.width &&
      world.y >= rect.y &&
      world.y < rect.y + rect.height
    ) {
      return slot;
    }
  }
  return null;
}

/** Convenience: the window's page rects (in window order). */
export function stripWindowRects(
  layout: NotebookWorldLayout,
  window: NavigatorStripWindow
): PageWorldRect[] {
  const rects = layout?.rects ?? [];
  const out: PageWorldRect[] = [];
  for (let i = Math.max(0, window.start); i <= Math.min(window.end, rects.length - 1); i++) {
    const r = rects[i];
    if (r) out.push(r);
  }
  return out;
}