import { describe, expect, it } from 'vitest';
import type { ProjectLayout, ProjectPage } from '../../types/project';
import { arrangePages, findFacingPair, lastPageNumber, movePages, pageNumber, parsePageRange } from '../projectLayout';
import { guidesFitPaper, mmToWholePixels, PROJECT_PRESETS } from '../projectPresets';
import { findPageIndexOfDocument } from '../../stores/useProjectStore';
import { MAX_CANVAS_DIM } from '../canvasResizeCrop';

const pages = (count: number): ProjectPage[] =>
  Array.from({ length: count }, (_, i) => ({ id: `p${i + 1}`, path: `/x/${i + 1}.ink`, missing: false }));

/** Rows as [left, right] page numbers, 0 for an empty side. */
const rows = (count: number, layout: ProjectLayout) =>
  arrangePages(pages(count), layout).map((r) => [
    r.left ? r.left.index + 1 : 0,
    r.right ? r.right.index + 1 : 0,
  ]);

describe('arrangePages', () => {
  it('pairs a left-bound book with page 1 on the right', () => {
    expect(rows(5, { facing: true, binding: 'left', startSide: 'right' })).toEqual([
      [0, 1],
      [2, 3],
      [4, 5],
    ]);
  });

  it('pairs a right-bound manga with page 1 on the left', () => {
    expect(rows(4, { facing: true, binding: 'right', startSide: 'left' })).toEqual([
      [1, 0],
      [3, 2],
      [0, 4],
    ]);
  });

  it('starts with a full pair when page 1 is on the leading side', () => {
    expect(rows(3, { facing: true, binding: 'left', startSide: 'left' })).toEqual([[1, 2], [3, 0]]);
    expect(rows(3, { facing: true, binding: 'right', startSide: 'right' })).toEqual([[2, 1], [0, 3]]);
  });

  it('lists single pages one per row', () => {
    expect(rows(2, { facing: false, binding: 'right', startSide: 'left' })).toEqual([[1, 0], [2, 0]]);
    expect(rows(0, { facing: true, binding: 'left', startSide: 'right' })).toEqual([]);
  });
});

describe('spreads', () => {
  const manga: ProjectLayout = { facing: true, binding: 'right', startSide: 'left' };
  const withSpreads = (count: number, ...spreads: number[]) =>
    pages(count).map((p, i) => (spreads.includes(i + 1) ? { ...p, spread: true } : p));
  const shape = (list: ProjectPage[]) =>
    arrangePages(list, manga).map((r) => [r.left?.page.id ?? '', r.right?.page.id ?? '']);

  it('gives a spread a row of its own and goes on with a full pair', () => {
    expect(shape(withSpreads(4, 2))).toEqual([['p1', ''], ['p2', ''], ['p4', 'p3']]);
  });

  it('leaves the other side empty when a spread follows half a pair', () => {
    expect(shape(withSpreads(4, 3))).toEqual([['p1', ''], ['', 'p2'], ['p3', ''], ['', 'p4']]);
    expect(shape(withSpreads(2, 1))).toEqual([['p1', ''], ['', 'p2']]);
  });

  it('counts a spread as two pages', () => {
    const list = withSpreads(4, 2);
    expect(list.map((_, i) => pageNumber(list, i))).toEqual(['1', '2-3', '4', '5']);
  });

  it('finds the facing pages of a selection in reading order', () => {
    const list = withSpreads(5, 4);
    const pair = (...ids: string[]) => findFacingPair(list, manga, ids)?.map((p) => p.id) ?? null;
    expect(pair('p2')).toEqual(['p2', 'p3']);
    expect(pair('p3', 'p2')).toEqual(['p2', 'p3']);
    expect(pair('p1')).toBeNull();
    expect(pair('p1', 'p2')).toBeNull();
    expect(pair('p4')).toBeNull();
    expect(pair()).toBeNull();
    list[2].missing = true;
    expect(pair('p2')).toBeNull();
  });
});

describe('movePages', () => {
  const ids = ['a', 'b', 'c', 'd'];

  it('moves pages forward, backward and to the end', () => {
    expect(movePages(ids, new Set(['a']), 2)).toEqual(['b', 'a', 'c', 'd']);
    expect(movePages(ids, new Set(['d']), 0)).toEqual(['d', 'a', 'b', 'c']);
    expect(movePages(ids, new Set(['a', 'c']), 4)).toEqual(['b', 'd', 'a', 'c']);
  });

  it('keeps the order when pages are dropped on themselves', () => {
    expect(movePages(ids, new Set(['b', 'c']), 1)).toEqual(ids);
    expect(movePages(ids, new Set(['b', 'c']), 2)).toEqual(ids);
    expect(movePages(ids, new Set(['b', 'c']), 3)).toEqual(ids);
  });
});

describe('parsePageRange', () => {
  const pages = (count: number) => Array.from({ length: count }, () => ({}));

  it('counts a spread as two pages', () => {
    const list = [{}, { spread: true }, {}];
    expect(lastPageNumber(list)).toBe(4);
    expect(parsePageRange('1-4', list)).toEqual([0, 1, 2]);
    expect(parsePageRange('3', list)).toEqual([1]);
    expect(parsePageRange('4', list)).toEqual([2]);
    expect(parsePageRange('5', list)).toBeNull();
  });

  it('reads single pages and ranges in reading order without repeats', () => {
    expect(parsePageRange('1', pages(1))).toEqual([0]);
    expect(parsePageRange(' 7, 1 - 3,2 ', pages(8))).toEqual([0, 1, 2, 6]);
    expect(parsePageRange('8-8', pages(8))).toEqual([7]);
  });

  it('accepts full-width input and an en dash', () => {
    expect(parsePageRange('\uFF11\uFF0D\uFF13\u30015', pages(8))).toEqual([0, 1, 2, 4]);
    expect(parsePageRange('1\u20132', pages(8))).toEqual([0, 1]);
  });

  it('rejects everything else', () => {
    for (const text of ['', ' ', '0', '9', '3-1', '7-9', '1,', '1-', '-3', 'a', '1.5', '1 2']) {
      expect(parsePageRange(text, pages(8)), text).toBeNull();
    }
  });
});

describe('project presets', () => {
  it('have guides that fit the paper and a page size the app supports', () => {
    for (const p of PROJECT_PRESETS) {
      if (p.guides) expect(guidesFitPaper(p.guides, p.paperWidthMm, p.paperHeightMm), p.id).toBe(true);
      expect(mmToWholePixels(p.paperHeightMm, p.dpi), p.id).toBeLessThanOrEqual(MAX_CANVAS_DIM);
    }
  });

  it('give the expected pixel sizes', () => {
    const size = (id: string) => {
      const p = PROJECT_PRESETS.find((x) => x.id === id)!;
      return [mmToWholePixels(p.paperWidthMm, p.dpi), mmToWholePixels(p.paperHeightMm, p.dpi)];
    };
    expect(size('manga-commercial-b4')).toEqual([6071, 8598]);
    expect(size('webtoon')).toEqual([800, 1280]);
  });
});

describe('findPageIndexOfDocument', () => {
  const project = {
    path: 'C:\\Art\\M\\M.inkproj',
    pageNumbers: null, title: 'M',
    layout: { facing: true, binding: 'left', startSide: 'right' } as ProjectLayout,
    page: {} as never,
    pages: [{ id: 'a', path: 'C:\\Art\\M\\pages\\page_001.ink', missing: false }],
  };

  it('matches paths regardless of slashes and case on Windows', () => {
    expect(findPageIndexOfDocument(project, { sourcePath: 'c:/art/m/pages/PAGE_001.ink' })).toBe(0);
  });

  it('returns -1 for unsaved tabs, other files and no project', () => {
    expect(findPageIndexOfDocument(project, { sourcePath: null })).toBe(-1);
    expect(findPageIndexOfDocument(project, { sourcePath: 'C:/other.ink' })).toBe(-1);
    expect(findPageIndexOfDocument(null, { sourcePath: 'C:/other.ink' })).toBe(-1);
  });
});
