/**
 * Continuous Scroll — Canvas Navigator `[n-1, n, n+1]` strip geometry (pure).
 *
 * When Continuous Scroll is active for a notebook, the Navigator panel renders a
 * 3-page local window centered on the ANCHOR page (hysteresis-resolved during
 * pans) instead of the single active artboard:
 *
 *  - {@link computeNavigatorStripWindow} slices `[anchor-1, anchor, anchor+1]`,
 *    clamped at the notebook's first/last page.
 *  - {@link computeStripWorldBounds} unions the window's World rects (the strip
 *    keeps the layout's real `pageGap`, so vertical/horizontal direction and
 *    per-page sizes are respected).
 *  - {@link computeStripMetrics} fits the strip bounds into the Navigator stage
 *    (same fit/centering math as `computePreviewBoxMetrics`).
 *  - {@link worldPointToStrip} / {@link stripPointToWorld} map between World
 *    Space and stage-local px (drag-to-pan sync).
 *  - {@link computeStripViewportQuad} projects the main viewport's World rect
 *    (from `computeViewportWorldRect`) into the strip so the red indicator
 *    slides smoothly across page boundaries while panning.
 *
 * Single-page mode (`doc.notebook == null`) never touches this module — the
 * Navigator keeps its original single-artboard behavior byte-for-byte.
 */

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