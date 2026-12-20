/**
 * Continuous Scroll — Phase 1 (Commit A): pure World-Space multi-page layout.
 *
 * A notebook's pages are laid out into ONE deterministic World Space frame
 * (y grows downward, screen convention; the layout bounding box starts at
 * (0, 0)). Persistence stays strictly per-page (`pages/<pageId>.ink`,
 * `sources/pdf/*`, `doc-meta.json`) — this module only describes WHERE each
 * page sits for display, so inserting/deleting/reordering pages or mixing
 * per-page DPI/sizes never breaks storage.
 *
 * Layout modes:
 * - `vertical` (default): page N-1 above page N, page N+1 below (index order
 *   top → bottom). Mixed page widths are centered horizontally on the widest
 *   page's column.
 * - `horizontal`: page N-1 left of page N, page N+1 right (index order
 *   left → right). Mixed page heights are centered vertically on the tallest
 *   page's row.
 *
 * Everything here is pure and unit-testable (no DOM, no engine, no storage):
 * the camera/anchor/hit-test helpers in this module drive the Continuous
 * Scroll compositor wiring (Commits B/C) and `NotebookPageNav`.
 */

import type { NoteinkPageMeta } from '../types/editor';

/** Axis along which consecutive pages are stacked. */
export type NotebookLayoutMode = 'vertical' | 'horizontal';

/** Minimal page shape the layout needs (structural subset of NoteinkPageMeta). */
export type NotebookLayoutPage = Pick<NoteinkPageMeta, 'id' | 'dimensions'>;

export interface NotebookLayoutOptions {
  /** Stacking axis. Defaults to `'vertical'`. */
  mode?: NotebookLayoutMode;
  /** Gap between consecutive pages in doc px. Defaults to {@link DEFAULT_PAGE_GAP}. */
  pageGap?: number;
}

/** Default gap between consecutive pages (doc px), per the Phase 1 spec (24–32). */
export const DEFAULT_PAGE_GAP = 28;

/** Deterministic World Space AABB of one laid-out page. */
export interface PageWorldRect {
  pageId: string;
  /** Index into the notebook `pages[]` array. */
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Union AABB of every laid-out page (zero-sized for an empty notebook). */
export interface WorldBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NotebookWorldLayout {
  mode: NotebookLayoutMode;
  pageGap: number;
  /** One rect per page, in `pages[]` order. */
  rects: PageWorldRect[];
  bounds: WorldBounds;
}

/** A point in World Space (used for viewport centers / pointer positions). */
export interface WorldPoint {
  x: number;
  y: number;
}

/** An axis-aligned World Space rect (viewport rect, overscan-expanded, …). */
export interface WorldRect extends WorldPoint {
  width: number;
  height: number;
}

function sanitizeExtent(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Computes the deterministic World Space layout for every page of a
 * notebook. Pure: same input always produces the same rects/bounds.
 */
export function computeNotebookWorldLayout(
  pages: ReadonlyArray<NotebookLayoutPage> | null | undefined,
  options: NotebookLayoutOptions = {}
): NotebookWorldLayout {
  const mode: NotebookLayoutMode = options.mode === 'horizontal' ? 'horizontal' : 'vertical';
  const rawGap = options.pageGap;
  const pageGap =
    typeof rawGap === 'number' && Number.isFinite(rawGap) && rawGap > 0 ? rawGap : DEFAULT_PAGE_GAP;

  const list = Array.isArray(pages) ? pages : [];
  const rects: PageWorldRect[] = list.map((page, index) => ({
    pageId: page.id,
    index,
    x: 0,
    y: 0,
    width: sanitizeExtent(page.dimensions?.width ?? 0),
    height: sanitizeExtent(page.dimensions?.height ?? 0),
  }));

  if (rects.length === 0) {
    return { mode, pageGap, rects, bounds: { x: 0, y: 0, width: 0, height: 0 } };
  }

  if (mode === 'vertical') {
    // Column width = widest page; every page is centered on the column.
    const columnWidth = rects.reduce((max, r) => Math.max(max, r.width), 0);
    let cursorY = 0;
    for (const rect of rects) {
      rect.x = (columnWidth - rect.width) / 2;
      rect.y = cursorY;
      cursorY += rect.height + pageGap;
    }
    // The trailing gap after the last page is not part of the content.
    const contentHeight = Math.max(0, cursorY - pageGap);
    return {
      mode,
      pageGap,
      rects,
      bounds: { x: 0, y: 0, width: columnWidth, height: contentHeight },
    };
  }

  // horizontal: row height = tallest page; every page is centered on the row.
  const rowHeight = rects.reduce((max, r) => Math.max(max, r.height), 0);
  let cursorX = 0;
  for (const rect of rects) {
    rect.x = cursorX;
    rect.y = (rowHeight - rect.height) / 2;
    cursorX += rect.width + pageGap;
  }
  const contentWidth = Math.max(0, cursorX - pageGap);
  return {
    mode,
    pageGap,
    rects,
    bounds: { x: 0, y: 0, width: contentWidth, height: rowHeight },
  };
}

/** Looks up a laid-out page rect by page id (null when absent). */
export function findPageWorldRect(
  layout: NotebookWorldLayout,
  pageId: string | null | undefined
): PageWorldRect | null {
  if (!pageId) return null;
  return layout.rects.find((rect) => rect.pageId === pageId) ?? null;
}

/**
 * The page whose rect contains the world point, or null when the point falls
 * in a page gap / outside the laid-out stack. Rect intervals are half-open
 * on the max edge (`[min, max)`), so a point exactly on a page's start edge
 * belongs to that page.
 */
export function hitTestPageAtWorldPoint(
  worldX: number,
  worldY: number,
  layout: NotebookWorldLayout
): PageWorldRect | null {
  if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) return null;
  for (const rect of layout.rects) {
    if (
      worldX >= rect.x &&
      worldX < rect.x + rect.width &&
      worldY >= rect.y &&
      worldY < rect.y + rect.height
    ) {
      return rect;
    }
  }
  return null;
}

/** All pages whose rect intersects `viewportWorldRect` expanded by `overscanMargin`. */
export function getVisiblePages(
  viewportWorldRect: WorldRect,
  layout: NotebookWorldLayout,
  overscanMargin = 0
): PageWorldRect[] {
  const margin = Number.isFinite(overscanMargin) && overscanMargin > 0 ? overscanMargin : 0;
  const vx1 = viewportWorldRect.x - margin;
  const vy1 = viewportWorldRect.y - margin;
  const vx2 = viewportWorldRect.x + viewportWorldRect.width + margin;
  const vy2 = viewportWorldRect.y + viewportWorldRect.height + margin;
  return layout.rects.filter((rect) => {
    // Strict intersection: a page merely touching the expanded edge is not visible.
    return rect.x < vx2 && rect.x + rect.width > vx1 && rect.y < vy2 && rect.y + rect.height > vy1;
  });
}

/** Signed distance from `coord` to the page's interval along the layout axis (0 inside). */
function axisIntervalDistance(rect: PageWorldRect, mode: NotebookLayoutMode, coord: number): number {
  const min = mode === 'vertical' ? rect.y : rect.x;
  const extent = mode === 'vertical' ? rect.height : rect.width;
  const max = min + extent;
  if (coord < min) return min - coord;
  if (coord > max) return coord - max;
  return 0;
}

/** The page rect nearest to `coord` along the layout axis (ties → earlier index). */
function nearestPageOnAxis(
  layout: NotebookWorldLayout,
  mode: NotebookLayoutMode,
  coord: number
): PageWorldRect | null {
  let best: PageWorldRect | null = null;
  let bestDist = Infinity;
  for (const rect of layout.rects) {
    const dist = axisIntervalDistance(rect, mode, coord);
    if (dist < bestDist) {
      bestDist = dist;
      best = rect;
    }
  }
  return best;
}

/**
 * Resolves which page the camera should treat as the ANCHOR page (drives
 * neighbor loading and the `NotebookPageNav` indicator) given the viewport
 * center in World Space.
 *
 * Hysteresis: the anchor only changes once the viewport center leaves the
 * CURRENT page's axis interval by at least
 * `hysteresisRatio × current page extent` (the boundary deadzone). Resting
 * near a page gap therefore never thrash-flips `anchorPage`: small jitter
 * inside the deadzone keeps the previous anchor.
 *
 * Returns the anchor page id, or null for an empty layout. An unknown
 * `currentAnchorId` falls back to a fresh resolve (containing page, else the
 * nearest page on the axis).
 */
export function resolveAnchorPage(
  viewportCenterWorld: WorldPoint,
  layout: NotebookWorldLayout,
  currentAnchorId: string | null | undefined,
  hysteresisRatio = 0.12
): string | null {
  if (layout.rects.length === 0) return null;
  const mode = layout.mode;
  const coord = mode === 'vertical' ? viewportCenterWorld.y : viewportCenterWorld.x;
  if (!Number.isFinite(coord)) return currentAnchorId ?? layout.rects[0].pageId;

  const current = findPageWorldRect(layout, currentAnchorId);
  if (!current) {
    // Fresh resolve: containing page, else nearest on the axis.
    const hit = hitTestPageAtWorldPoint(viewportCenterWorld.x, viewportCenterWorld.y, layout);
    return (hit ?? nearestPageOnAxis(layout, mode, coord))?.pageId ?? layout.rects[0].pageId;
  }

  const hit = hitTestPageAtWorldPoint(viewportCenterWorld.x, viewportCenterWorld.y, layout);
  if (hit && hit.index === current.index) return current.pageId;

  const candidate = hit ?? nearestPageOnAxis(layout, mode, coord);
  if (!candidate || candidate.index === current.index) return current.pageId;

  // Boundary deadzone: require the center to leave the current page's axis
  // interval by hysteresisRatio × its extent before the anchor may switch.
  // A ratio of 0 is valid and means "no deadzone" (switch on any crossing).
  const ratio = Number.isFinite(hysteresisRatio) && hysteresisRatio >= 0 ? hysteresisRatio : 0.12;
  const currentExtent = mode === 'vertical' ? current.height : current.width;
  const deadzone = ratio * currentExtent;
  const overshoot = axisIntervalDistance(current, mode, coord);
  return overshoot >= deadzone ? candidate.pageId : current.pageId;
}

/** Convenience: the World Space bounds of a notebook (zero-sized when empty). */
export function computeNotebookWorldBounds(
  pages: ReadonlyArray<NotebookLayoutPage> | null | undefined,
  options: NotebookLayoutOptions = {}
): WorldBounds {
  return computeNotebookWorldLayout(pages, options).bounds;
}