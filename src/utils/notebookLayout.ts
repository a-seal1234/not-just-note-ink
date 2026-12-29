/**
 * Continuous Scroll — Phase 1 (Commit A) + Phase 2A: pure World-Space
 * multi-page layout.
 *
 * A notebook's pages are laid out into ONE deterministic World Space frame
 * (y grows downward, screen convention; the layout bounding box starts at
 * (0, 0)). Persistence stays strictly per-page (`pages/<pageId>.ink`,
 * `sources/pdf/*`, `doc-meta.json`) — this module only describes WHERE each
 * page sits for display, so inserting/deleting/reordering pages or mixing
 * per-page DPI/sizes never breaks storage.
 *
 * Phase 1 laid pages out in ONE column/row (`direction`: 'vertical' |
 * 'horizontal'). Phase 2A adds the arrangement strategies from
 * `notebookContracts.ts` on top of that axis:
 *
 * - `linear` (default): Phase 1 behavior — one column/row, pages in order.
 * - `spread`: consecutive pages grouped as facing 2-page book spreads.
 * - `grid`: K-column grid (K = centerSize) filled row-major across all pages.
 * - `cross`: center K×K block with 4 arms (↑ ↓ ← →) and empty diagonal
 *   quadrants.
 *
 * Everything here is pure and unit-testable (no DOM, no engine, no storage):
 * the camera/anchor/hit-test helpers in this module drive the Continuous
 * Scroll compositor wiring and `NotebookPageNav`.
 */

import type { NoteinkPageMeta } from '../types/editor';
import type {
  LayoutSlot,
  NotebookGridSize,
  NotebookLayoutDirection,
  NotebookLayoutMode,
  NotebookSlotLayout,
} from './notebookContracts';
import {
  DEFAULT_NOTEBOOK_GRID_SIZE,
  DEFAULT_NOTEBOOK_LAYOUT_MODE,
} from './notebookContracts';

/**
 * Axis along which consecutive pages are stacked. RENAMED in Phase 2A from the
 * old `NotebookLayoutMode` ('vertical' | 'horizontal'); the contract's
 * `NotebookLayoutMode` is now the arrangement strategy ('linear' | 'spread' |
 * 'grid' | 'cross'). Re-exported here so Phase 1 consumers keep a single
 * import point.
 */
export type { NotebookLayoutDirection };

/** Minimal page shape the layout needs (structural subset of NoteinkPageMeta). */
export type NotebookLayoutPage = Pick<NoteinkPageMeta, 'id' | 'dimensions'>;

export interface NotebookLayoutOptions {
  /** Stacking axis. Defaults to `'vertical'`. (Renamed from `mode` in Phase 2A.) */
  direction?: NotebookLayoutDirection;
  /** Arrangement strategy. Defaults to `'linear'` (Phase 1 behavior). */
  arrangement?: NotebookLayoutMode;
  /** Center block / grid size K for `grid`/`cross` arrangements. Defaults to 3. */
  centerSize?: NotebookGridSize;
  /**
   * Focus (active) page index for the `cross` arrangement — the focus page
   * occupies the center cell (0, 0) and the arms fan out around it. Ignored
   * by every other arrangement. `null`/undefined → page 0 (deterministic
   * fallback). Out-of-range values clamp to [0, n-1].
   */
  focusIndex?: number | null;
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

/**
 * Phase 1 layout result shape. Phase 2A makes it an ALIAS of the contract's
 * `NotebookSlotLayout` (a superset: adds `arrangement`/`centerSize`/`slots`
 * and renames `mode` → `direction`), so existing consumers (the continuous
 * scroll hook, Navigator, engine payloads) keep compiling while `rects` /
 * `bounds` semantics stay Phase-1-identical for the default `linear`
 * arrangement.
 */
export type NotebookWorldLayout = NotebookSlotLayout;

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

function normalizeArrangement(arrangement: NotebookLayoutMode | undefined): NotebookLayoutMode {
  return arrangement === 'spread' || arrangement === 'grid' || arrangement === 'cross'
    ? arrangement
    : DEFAULT_NOTEBOOK_LAYOUT_MODE;
}

function normalizeCenterSize(centerSize: NotebookGridSize | undefined): NotebookGridSize {
  return centerSize === 1 || centerSize === 5 ? centerSize : DEFAULT_NOTEBOOK_GRID_SIZE;
}

function normalizePageGap(rawGap: number | undefined): number {
  return typeof rawGap === 'number' && Number.isFinite(rawGap) && rawGap > 0
    ? rawGap
    : DEFAULT_PAGE_GAP;
}

/** Union AABB of every slot rect (zero-sized for an empty slot list). */
function unionSlotBounds(slots: ReadonlyArray<LayoutSlot>): WorldBounds {
  if (slots.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const slot of slots) {
    minX = Math.min(minX, slot.rect.x);
    minY = Math.min(minY, slot.rect.y);
    maxX = Math.max(maxX, slot.rect.x + slot.rect.width);
    maxY = Math.max(maxY, slot.rect.y + slot.rect.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

// ---------------------------------------------------------------------------
// Arrangement builders. Each builder POSITIONS the shared `rects` entries in
// place (linear/spread/grid) or builds independent cell rects (cross) and
// returns the slot list in deterministic order.
// ---------------------------------------------------------------------------

/**
 * `linear` — Phase 1 geometry, byte-for-byte:
 * - `vertical`: page N-1 above page N, page N+1 below (index order top →
 *   bottom). Mixed page widths are centered horizontally on the widest
 *   page's column.
 * - `horizontal`: page N-1 left of page N, page N+1 right (index order left →
 *   right). Mixed page heights are centered vertically on the tallest
 *   page's row.
 * One slot per page (`slot:<pageIndex>`), no gridCoord.
 */
function buildLinearSlots(
  rects: PageWorldRect[],
  pageGap: number,
  direction: NotebookLayoutDirection
): LayoutSlot[] {
  if (direction === 'vertical') {
    // Column width = widest page; every page is centered on the column.
    const columnWidth = rects.reduce((max, r) => Math.max(max, r.width), 0);
    let cursorY = 0;
    for (const rect of rects) {
      rect.x = (columnWidth - rect.width) / 2;
      rect.y = cursorY;
      cursorY += rect.height + pageGap;
    }
  } else {
    // Row height = tallest page; every page is centered on the row.
    const rowHeight = rects.reduce((max, r) => Math.max(max, r.height), 0);
    let cursorX = 0;
    for (const rect of rects) {
      rect.x = cursorX;
      rect.y = (rowHeight - rect.height) / 2;
      cursorX += rect.width + pageGap;
    }
  }
  return rects.map((rect) => ({
    slotId: `slot:${rect.index}`,
    pageIndex: rect.index,
    pageId: rect.pageId,
    rect,
  }));
}

/**
 * `spread` — consecutive pages grouped as facing 2-page book spreads.
 *
 * GAP INTERPRETATION (documented per the Phase 2A spec): the gap between the
 * two facing pages of a spread equals `pageGap` — the same knob as the gap
 * between consecutive spreads. A dedicated inner gutter can be introduced
 * later without changing the slot contract.
 *
 * - `direction: 'vertical'` (default): spreads stack top → bottom; within a
 *   spread the even-index page sits LEFT and the odd page RIGHT.
 * - `direction: 'horizontal'`: spreads flow left → right; within a spread the
 *   even-index page sits TOP and the odd page BOTTOM.
 * - An odd trailing page occupies the FIRST (left/top) position of its spread.
 * - Spreads are centered on the widest spread column / tallest spread row
 *   (mirroring the linear arrangement's column/row centering); pages are
 *   centered inside their spread's row/column extent.
 * One slot per page (`slot:<pageIndex>`), no gridCoord; slot order is
 * spread-major (left/top page first).
 */
function buildSpreadSlots(
  rects: PageWorldRect[],
  pageGap: number,
  direction: NotebookLayoutDirection
): LayoutSlot[] {
  interface SpreadExtent {
    left: PageWorldRect | null;
    right: PageWorldRect | null;
  }
  const spreads: SpreadExtent[] = [];
  for (let s = 0; s * 2 < rects.length; s++) {
    spreads.push({ left: rects[2 * s] ?? null, right: rects[2 * s + 1] ?? null });
  }

  const slots: LayoutSlot[] = [];
  const push = (page: PageWorldRect) =>
    slots.push({
      slotId: `slot:${page.index}`,
      pageIndex: page.index,
      pageId: page.pageId,
      rect: page,
    });

  if (direction === 'vertical') {
    // Facing pages sit side by side: spread width = left + gap + right,
    // spread height = tallest page.
    const widths = spreads.map((s) =>
      s.left ? s.left.width + (s.right ? pageGap + s.right.width : 0) : s.right?.width ?? 0
    );
    const heights = spreads.map((s) =>
      Math.max(s.left?.height ?? 0, s.right?.height ?? 0)
    );
    const maxSpreadWidth = widths.reduce((max, w) => Math.max(max, w), 0);
    let cursorY = 0;
    for (let i = 0; i < spreads.length; i++) {
      const spread = spreads[i];
      const spreadX = (maxSpreadWidth - widths[i]) / 2;
      if (spread.left) {
        spread.left.x = spreadX;
        spread.left.y = cursorY + (heights[i] - spread.left.height) / 2;
        push(spread.left);
      }
      if (spread.right) {
        spread.right.x = spreadX + (spread.left ? spread.left.width + pageGap : 0);
        spread.right.y = cursorY + (heights[i] - spread.right.height) / 2;
        push(spread.right);
      }
      cursorY += heights[i] + pageGap;
    }
    return slots;
  }

  // horizontal: spreads flow left → right, pages face top/bottom inside them.
  // Spread width = widest page; spread height = top + gap + bottom.
  const widths = spreads.map((s) => Math.max(s.left?.width ?? 0, s.right?.width ?? 0));
  const heights = spreads.map((s) =>
    s.left ? s.left.height + (s.right ? pageGap + s.right.height : 0) : s.right?.height ?? 0
  );
  const maxSpreadHeight = heights.reduce((max, h) => Math.max(max, h), 0);
  let cursorX = 0;
  for (let i = 0; i < spreads.length; i++) {
    const spread = spreads[i];
    const spreadY = (maxSpreadHeight - heights[i]) / 2;
    if (spread.left) {
      // Top page.
      spread.left.x = cursorX + (widths[i] - spread.left.width) / 2;
      spread.left.y = spreadY;
      push(spread.left);
    }
    if (spread.right) {
      // Bottom page.
      spread.right.x = cursorX + (widths[i] - spread.right.width) / 2;
      spread.right.y = spreadY + (spread.left ? spread.left.height + pageGap : 0);
      push(spread.right);
    }
    cursorX += widths[i] + pageGap;
  }
  return slots;
}

/**
 * `grid` — a K-column grid (K = centerSize) filled ROW-MAJOR across ALL pages;
 * each page appears exactly once. Page i sits at column `i % K`, row
 * `floor(i / K)`, so the anchor's neighbors are ±1 horizontally (same row) and
 * ±K vertically (next/previous row, same column).
 *
 * Geometry: per-column width = widest page in that column, per-row height =
 * tallest page in that row; pages are centered inside their cell. Columns and
 * rows are separated by `pageGap`. `gridCoord` is 0-based ({gx: column,
 * gy: row}); one slot per page (`slot:<pageIndex>`), slot order row-major.
 */
function buildGridSlots(
  rects: PageWorldRect[],
  pageGap: number,
  centerSize: NotebookGridSize
): LayoutSlot[] {
  const k = centerSize;
  const rowCount = Math.ceil(rects.length / k);
  const colWidths: number[] = new Array(k).fill(0);
  const rowHeights: number[] = new Array(rowCount).fill(0);
  for (const rect of rects) {
    const col = rect.index % k;
    const row = Math.floor(rect.index / k);
    colWidths[col] = Math.max(colWidths[col], rect.width);
    rowHeights[row] = Math.max(rowHeights[row], rect.height);
  }
  const colX: number[] = [];
  let cursorX = 0;
  for (let c = 0; c < k; c++) {
    colX.push(cursorX);
    cursorX += colWidths[c] + pageGap;
  }
  const rowY: number[] = [];
  let cursorY = 0;
  for (let r = 0; r < rowCount; r++) {
    rowY.push(cursorY);
    cursorY += rowHeights[r] + pageGap;
  }
  const slots: LayoutSlot[] = [];
  for (const rect of rects) {
    const col = rect.index % k;
    const row = Math.floor(rect.index / k);
    rect.x = colX[col] + (colWidths[col] - rect.width) / 2;
    rect.y = rowY[row] + (rowHeights[row] - rect.height) / 2;
    slots.push({
      slotId: `slot:${rect.index}`,
      pageIndex: rect.index,
      pageId: rect.pageId,
      rect,
      gridCoord: { gx: col, gy: row },
    });
  }
  return slots;
}

/**
 * `cross` — FOCUS-CENTERED: the focus (active) page occupies the center cell
 * (0, 0) of a K×K block, with 4 one-page-wide arms (↑ ↓ ← →) and EMPTY
 * diagonal quadrants: no slot ever sits where |gx| > r && |gy| > r.
 *
 * INTERPRETATION (Focus Cross refinement — deterministic from the page list
 * plus the focus index):
 *
 * - The center K×K block is the focus page's NEIGHBORHOOD: cell (gx, gy)
 *   holds page `focus + gx + gy·K` (row-major, stride K), clamped to
 *   [0, n−1] — document-start/end pages clamp-repeat at the block edges.
 *   The focus page is ALWAYS the center cell (0, 0).
 * - The arms carry the pages OUTSIDE the block's neighborhood as CONTINUOUS
 *   SEQUENTIAL chains (Focus Cross UX): both arms of an axis walk the SAME
 *   page sequence, so scrolling vertically OR horizontally never skips a page:
 *   * Previous pages (focus−baseOffset … 0): ↑ arm (cells (0, −r−1−j)) AND
 *     ← arm (cells (−r−1−j, 0)) both walk focus−baseOffset, focus−baseOffset−1,
 *     … , 0 in order (j ascending).
 *   * Next pages (focus+baseOffset … n−1): ↓ arm (cells (0, r+1+j)) AND → arm
 *     (cells (r+1+j, 0)) both walk focus+baseOffset, …, n−1 in order.
 *   Offsets start beyond the block neighborhood (|offset| > r·K + r). Because
 *   the two arms of an axis share a sequence, a page legitimately appears on
 *   BOTH arms (duplicate page_id slots — doc.rs shares their textures).
 * - Arms TERMINATE at the document edges (no clamp-repeat there — the chain
 *   "extends toward page 0 / the last page" and stops). This is why
 *   `slotId` — never `pageId` — is the unique key: block-edge clamping and the
 *   shared arm sequences may legitimately repeat pageIds.
 * - Cells are uniform: cell size = widest/tallest page of the notebook; the
 *   laid-out page is centered in its cell; adjacent cells are separated by
 *   `pageGap`. The whole cross is translated so the union of slot rects starts
 *   at (0, 0) (Phase 1 bounds convention).
 * - `slotId` = `slot:<gx>:<gy>` (unique per cell, distinct from pageIds);
 *   `gridCoord` is centered ({gx, gy} with 0 at the focus page's cell).
 * - Slot order: center block row-major, then arms in ↑ ← ↓ → order.
 */
function clampFocusIndex(focusIndex: number | null | undefined, pageCount: number): number {
  if (pageCount <= 0) return 0;
  if (focusIndex == null || !Number.isFinite(focusIndex)) return 0;
  return Math.min(pageCount - 1, Math.max(0, Math.round(focusIndex)));
}

function buildCrossSlots(
  rects: PageWorldRect[],
  pageGap: number,
  centerSize: NotebookGridSize,
  focusIndex: number | null | undefined
): LayoutSlot[] {
  const k = centerSize;
  const r = (k - 1) / 2;
  const n = rects.length;
  const focus = clampFocusIndex(focusIndex, n);

  const cellW = rects.reduce((max, rect) => Math.max(max, rect.width), 0);
  const cellH = rects.reduce((max, rect) => Math.max(max, rect.height), 0);
  const stepX = cellW + pageGap;
  const stepY = cellH + pageGap;

  // Uniform cell: the displayed page centered inside it.
  const cellFor = (gx: number, gy: number, page: PageWorldRect): WorldRect => ({
    x: (gx + r) * stepX + (cellW - page.width) / 2,
    y: (gy + r) * stepY + (cellH - page.height) / 2,
    width: page.width,
    height: page.height,
  });
  const armSlot = (gx: number, gy: number, page: PageWorldRect): LayoutSlot => ({
    slotId: `slot:${gx}:${gy}`,
    pageIndex: page.index,
    pageId: page.pageId,
    rect: cellFor(gx, gy, page),
    gridCoord: { gx, gy },
  });

  const slots: LayoutSlot[] = [];
  // Center block: the focus page's K×K neighborhood (row-major), clamped.
  for (let gy = -r; gy <= r; gy++) {
    for (let gx = -r; gx <= r; gx++) {
      const pageIdx = Math.min(n - 1, Math.max(0, focus + gx + gy * k));
      slots.push(armSlot(gx, gy, rects[pageIdx]));
    }
  }
  // Arms: pages outside the block neighborhood, as CONTINUOUS SEQUENTIAL
  // chains. Both arms of an axis walk the SAME page sequence (Focus Cross UX:
  // vertical/horizontal scrolling never skips a page). Duplicate page_id slots
  // are supported by doc.rs (shared textures). First offset beyond the block:
  // r·K + r + 1 (the block spans ±(r·K + r)).
  const baseOffset = r * k + r + 1;
  // ↑ arm (previous): cells (0, −r−1−j) walk focus−baseOffset … 0 (j ascending).
  for (let d = baseOffset, j = 0; d <= focus; d++, j++) {
    slots.push(armSlot(0, -r - 1 - j, rects[focus - d]));
  }
  // ← arm (previous): the SAME sequence at cells (−r−1−j, 0).
  for (let d = baseOffset, j = 0; d <= focus; d++, j++) {
    slots.push(armSlot(-r - 1 - j, 0, rects[focus - d]));
  }
  // ↓ arm (next): cells (0, r+1+j) walk focus+baseOffset … n−1 (j ascending).
  const nextLimit = n - 1 - focus;
  for (let d = baseOffset, j = 0; d <= nextLimit; d++, j++) {
    slots.push(armSlot(0, r + 1 + j, rects[focus + d]));
  }
  // → arm (next): the SAME sequence at cells (r+1+j, 0).
  for (let d = baseOffset, j = 0; d <= nextLimit; d++, j++) {
    slots.push(armSlot(r + 1 + j, 0, rects[focus + d]));
  }

  // Translate so the union of slot rects starts at (0, 0) (Phase 1 convention).
  let minX = Infinity;
  let minY = Infinity;
  for (const slot of slots) {
    minX = Math.min(minX, slot.rect.x);
    minY = Math.min(minY, slot.rect.y);
  }
  const offX = Number.isFinite(minX) ? -minX : 0;
  const offY = Number.isFinite(minY) ? -minY : 0;
  if (offX !== 0 || offY !== 0) {
    for (const slot of slots) {
      slot.rect.x += offX;
      slot.rect.y += offY;
    }
  }
  return slots;
}

/**
 * Computes the deterministic slot-driven World Space layout for every page of
 * a notebook (Phase 2A core). Pure: same input always produces the same
 * slots/rects/bounds.
 *
 * Result contract (see `notebookContracts.ts`):
 * - `slots`: all display slots in deterministic order (each arrangement's
 *   documented slot order).
 * - `rects`: primary rect per page (FIRST slot occurrence), in `pages[]`
 *   order — Phase 1 compatibility. For linear/spread/grid each page appears
 *   exactly once, so `rects[i]` IS the page's slot rect; for `cross` (arms may
 *   repeat pageIds) the primary rect is the first occurrence's geometry.
 * - `bounds`: union of ALL slot rects.
 */
export function computeNotebookSlotLayout(
  pages: ReadonlyArray<NotebookLayoutPage> | null | undefined,
  options: NotebookLayoutOptions = {}
): NotebookSlotLayout {
  const arrangement = normalizeArrangement(options.arrangement);
  const direction: NotebookLayoutDirection =
    options.direction === 'horizontal' ? 'horizontal' : 'vertical';
  const centerSize = normalizeCenterSize(options.centerSize);
  const pageGap = normalizePageGap(options.pageGap);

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
    return {
      arrangement,
      direction,
      centerSize,
      pageGap,
      slots: [],
      rects,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
    };
  }

  const slots =
    arrangement === 'spread'
      ? buildSpreadSlots(rects, pageGap, direction)
      : arrangement === 'grid'
        ? buildGridSlots(rects, pageGap, centerSize)
        : arrangement === 'cross'
          ? buildCrossSlots(rects, pageGap, centerSize, options.focusIndex)
          : buildLinearSlots(rects, pageGap, direction);

  // Primary rect per page (first slot occurrence) — Phase 1 compatibility.
  // linear/spread/grid position the shared rects[] entries in place (slot.rect
  // IS rects[i]); cross builds independent cell rects, so derive the primary
  // rects from each page's first slot occurrence.
  let primaryRects: PageWorldRect[] = rects;
  if (arrangement === 'cross') {
    const firstByPage = new Map<number, WorldRect>();
    for (const slot of slots) {
      if (!firstByPage.has(slot.pageIndex)) firstByPage.set(slot.pageIndex, slot.rect);
    }
    primaryRects = rects.map((rect) => {
      const first = firstByPage.get(rect.index);
      return {
        pageId: rect.pageId,
        index: rect.index,
        x: first?.x ?? 0,
        y: first?.y ?? 0,
        width: first?.width ?? rect.width,
        height: first?.height ?? rect.height,
      };
    });
    // Focus page's primary rect = the CENTER cell (0, 0): the focus page is
    // always centered, even when document-edge clamping duplicates it in
    // earlier row-major block cells (e.g. focus=0 repeats page 0 top-left).
    const focus = clampFocusIndex(options.focusIndex, rects.length);
    const centerSlot = slots.find((s) => s.gridCoord?.gx === 0 && s.gridCoord?.gy === 0);
    if (centerSlot && primaryRects[focus]) {
      primaryRects[focus] = {
        pageId: rects[focus].pageId,
        index: focus,
        x: centerSlot.rect.x,
        y: centerSlot.rect.y,
        width: centerSlot.rect.width,
        height: centerSlot.rect.height,
      };
    }
  }

  return {
    arrangement,
    direction,
    centerSize,
    pageGap,
    slots,
    rects: primaryRects,
    bounds: unionSlotBounds(slots),
  };
}

/**
 * Computes the deterministic World Space layout for every page of a
 * notebook. Phase 2A: delegates to {@link computeNotebookSlotLayout} — the
 * result is a full `NotebookSlotLayout` (superset of the Phase 1 shape), and
 * `rects`/`bounds` keep Phase 1 semantics for the default `linear`
 * arrangement, so existing consumers keep working unchanged.
 */
export function computeNotebookWorldLayout(
  pages: ReadonlyArray<NotebookLayoutPage> | null | undefined,
  options: NotebookLayoutOptions = {}
): NotebookSlotLayout {
  return computeNotebookSlotLayout(pages, options);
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

/** Signed distance from `coord` to the page's interval along ONE axis (0 inside). */
function axisIntervalDistanceForAxis(
  rect: PageWorldRect,
  axis: 'x' | 'y',
  coord: number
): number {
  const min = axis === 'x' ? rect.x : rect.y;
  const extent = axis === 'x' ? rect.width : rect.height;
  const max = min + extent;
  if (coord < min) return min - coord;
  if (coord > max) return coord - max;
  return 0;
}

/** Signed distance from `coord` to the page's interval along the layout axis (0 inside). */
function axisIntervalDistance(
  rect: PageWorldRect,
  direction: NotebookLayoutDirection,
  coord: number
): number {
  return axisIntervalDistanceForAxis(rect, direction === 'vertical' ? 'y' : 'x', coord);
}

/** The page rect nearest to `coord` along the layout axis (ties → earlier index). */
function nearestPageOnAxis(
  layout: NotebookWorldLayout,
  direction: NotebookLayoutDirection,
  coord: number
): PageWorldRect | null {
  let best: PageWorldRect | null = null;
  let bestDist = Infinity;
  for (const rect of layout.rects) {
    const dist = axisIntervalDistance(rect, direction, coord);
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
  const direction = layout.direction;
  const coord = direction === 'vertical' ? viewportCenterWorld.y : viewportCenterWorld.x;
  if (!Number.isFinite(coord)) return currentAnchorId ?? layout.rects[0].pageId;

  const current = findPageWorldRect(layout, currentAnchorId);
  if (!current) {
    // Fresh resolve: containing page, else nearest on the axis.
    const hit = hitTestPageAtWorldPoint(viewportCenterWorld.x, viewportCenterWorld.y, layout);
    return (hit ?? nearestPageOnAxis(layout, direction, coord))?.pageId ?? layout.rects[0].pageId;
  }

  const hit = hitTestPageAtWorldPoint(viewportCenterWorld.x, viewportCenterWorld.y, layout);
  if (hit && hit.index === current.index) return current.pageId;

  const candidate = hit ?? nearestPageOnAxis(layout, direction, coord);
  if (!candidate || candidate.index === current.index) return current.pageId;

  // Boundary deadzone: require the center to leave the current page's rect
  // by hysteresisRatio × its extent before the anchor may switch. A ratio of
  // 0 is valid and means "no deadzone" (switch on any crossing).
  // BUG #19: the overshoot check is 2D — both axes must be checked, or
  // horizontal anchor updates in `spread`/`grid`/`cross` layouts never fire
  // (the old code only measured along the 1D `direction` axis).
  const ratio = Number.isFinite(hysteresisRatio) && hysteresisRatio >= 0 ? hysteresisRatio : 0.12;
  const deadzoneX = ratio * current.width;
  const deadzoneY = ratio * current.height;
  const overshootX = axisIntervalDistanceForAxis(current, 'x', viewportCenterWorld.x);
  const overshootY = axisIntervalDistanceForAxis(current, 'y', viewportCenterWorld.y);
  return overshootX >= deadzoneX || overshootY >= deadzoneY ? candidate.pageId : current.pageId;
}

/** Convenience: the World Space bounds of a notebook (zero-sized when empty). */
export function computeNotebookWorldBounds(
  pages: ReadonlyArray<NotebookLayoutPage> | null | undefined,
  options: NotebookLayoutOptions = {}
): WorldBounds {
  return computeNotebookSlotLayout(pages, options).bounds;
}