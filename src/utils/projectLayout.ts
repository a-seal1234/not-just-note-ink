import type { ProjectLayout, ProjectPage } from '../types/project';

export interface PageSlot {
  page: ProjectPage;
  /** Position in reading order, from 0. */
  index: number;
}

/** One row of the page list. Without facing pages only `left` is set, and so for a spread. */
export interface PageRow {
  left: PageSlot | null;
  right: PageSlot | null;
}

/**
 * Arranges pages the way they lie in the bound book. The side the reader starts on follows the
 * binding; a first page on the other side stands alone. A spread always takes a whole row.
 */
export function arrangePages(pages: readonly ProjectPage[], layout: ProjectLayout): PageRow[] {
  const slots = pages.map((page, index) => ({ page, index }));
  if (!layout.facing) return slots.map((slot) => ({ left: slot, right: null }));

  const pair = (first: PageSlot | null, second: PageSlot | null): PageRow =>
    layout.binding === 'left' ? { left: first, right: second } : { left: second, right: first };
  const rows: PageRow[] = [];
  let first: PageSlot | null = null;
  let isSecondNext = layout.startSide !== layout.binding;
  for (const slot of slots) {
    if (slot.page.spread) {
      if (first) rows.push(pair(first, null));
      rows.push({ left: slot, right: null });
      isSecondNext = false;
    } else if (isSecondNext) {
      rows.push(pair(first, slot));
      isSecondNext = false;
    } else {
      first = slot;
      isSecondNext = true;
      continue;
    }
    first = null;
  }
  if (first) rows.push(pair(first, null));
  return rows;
}

/** Page number to show, like "3", or "3-4" for a spread. */
export function pageNumber(pages: readonly ProjectPage[], index: number): string {
  const first = pages.slice(0, index).reduce((n, p) => n + (p.spread ? 2 : 1), 1);
  return pages[index]?.spread ? `${first}-${first + 1}` : String(first);
}

/**
 * The two pages to combine, in reading order: the ones that face each other in the book. One page
 * of the pair is enough as a selection. Null if the selection is something else.
 */
export function findFacingPair(
  pages: readonly ProjectPage[],
  layout: ProjectLayout,
  ids: readonly string[]
): [ProjectPage, ProjectPage] | null {
  if (ids.length === 0 || ids.length > 2) return null;
  for (const { left, right } of arrangePages(pages, { ...layout, facing: true })) {
    if (!left || !right || left.page.missing || right.page.missing) continue;
    if (ids.every((id) => id === left.page.id || id === right.page.id)) {
      return left.index < right.index ? [left.page, right.page] : [right.page, left.page];
    }
  }
  return null;
}

/**
 * Moves the given pages, in their current order, in front of the page at `targetIndex`
 * (`ids.length` moves them to the end).
 */
export function movePages(
  ids: readonly string[],
  moving: ReadonlySet<string>,
  targetIndex: number
): string[] {
  const before = ids.slice(0, targetIndex).filter((id) => !moving.has(id));
  const after = ids.slice(targetIndex).filter((id) => !moving.has(id));
  return [...before, ...ids.filter((id) => moving.has(id)), ...after];
}

/** The index of the page for each page number. A spread has two numbers. */
function indexesByNumber(pages: readonly Pick<ProjectPage, 'spread'>[]): number[] {
  return pages.flatMap((p, i) => (p.spread ? [i, i] : [i]));
}

/** The highest page number. */
export function lastPageNumber(pages: readonly Pick<ProjectPage, 'spread'>[]): number {
  return indexesByNumber(pages).length;
}

/**
 * Indexes (from 0, in reading order) of the pages in a list of page numbers such as "1-4, 7", or
 * null when the text is not a valid list. Accepts full-width digits and separators.
 */
export function parsePageRange(
  text: string,
  pages: readonly Pick<ProjectPage, 'spread'>[]
): number[] | null {
  const byNumber = indexesByNumber(pages);
  const indexes = new Set<number>();
  for (const part of text.normalize('NFKC').split(/[,\u3001]/)) {
    const match = /^\s*(\d+)\s*(?:[-\u2013]\s*(\d+)\s*)?$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from < 1 || from > to || to > byNumber.length) return null;
    for (let page = from; page <= to; page++) indexes.add(byNumber[page - 1]);
  }
  return [...indexes].sort((a, b) => a - b);
}
