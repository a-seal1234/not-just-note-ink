import { describe, expect, it } from 'vitest';
import type { PageNumbers, ProjectLayout, ProjectPage } from '../../types/project';
import { DEFAULT_PAGE_NUMBERS, getPageMarks, placeNumber } from '../pageNumbers';
import { arrangePages } from '../projectLayout';

const numbers = DEFAULT_PAGE_NUMBERS;

const page = (id: number, spread = false): ProjectPage => ({ id: `${id}`, path: '', missing: false, spread });
const pages = [0, 1, 2, 3, 4].map((id) => page(id));
const facing: ProjectLayout = { facing: true, binding: 'left', startSide: 'right' };

describe('getPageMarks', () => {
  const texts = (settings: PageNumbers, list = pages) =>
    getPageMarks(settings, list, facing).map((marks) => marks.map((m) => m.text).join());

  it('counts from the first number and skips the first pages', () => {
    expect(texts({ ...numbers, start: 25, firstPage: 2 })).toEqual(['', '26', '27', '28', '29']);
    expect(texts({ ...numbers, start: 0 })[0]).toBe('0');
  });

  it('is empty when switched off or not set up', () => {
    expect(texts({ ...numbers, enabled: false })).toEqual(['', '', '', '', '']);
    expect(getPageMarks(null, pages, facing).flat()).toEqual([]);
  });

  it('puts outer numbers on the side each page has in the Pages panel', () => {
    for (const binding of ['left', 'right'] as const) {
      for (const startSide of ['left', 'right'] as const) {
        const layout: ProjectLayout = { facing: true, binding, startSide };
        const align = (place: PageNumbers['place'], index: number) =>
          getPageMarks({ ...numbers, place }, pages, layout)[index][0].align;
        for (const row of arrangePages(pages, layout)) {
          for (const side of ['left', 'right'] as const) {
            const slot = row[side];
            if (!slot) continue;
            expect(align('outer', slot.index)).toBe(side);
            expect(align('inner', slot.index)).toBe(side === 'left' ? 'right' : 'left');
            expect(align('center', slot.index)).toBe('center');
          }
        }
      }
    }
  });

  it('does not depend on the page view', () => {
    const layout: ProjectLayout = { facing: false, binding: 'right', startSide: 'left' };
    const aligns = (place: PageNumbers['place']) =>
      getPageMarks({ ...numbers, place }, pages, layout).map(([m]) => m.align);
    expect(aligns('outer').slice(0, 2)).toEqual(['left', 'right']);
    expect(aligns('inner').slice(0, 2)).toEqual(['right', 'left']);
  });

  it('gives each half of a spread its own number, in reading direction', () => {
    const list = [page(0), page(1, true), page(2), page(3)];
    const mark = (text: string, align: string, half: string | null = null) => ({ text, align, half });
    expect(getPageMarks(numbers, list, facing)).toEqual([
      [mark('1', 'right')],
      [mark('2', 'left', 'left'), mark('3', 'right', 'right')],
      [mark('4', 'left')],
      [mark('5', 'right')],
    ]);
    const manga: ProjectLayout = { facing: true, binding: 'right', startSide: 'left' };
    expect(getPageMarks({ ...numbers, firstPage: 3, place: 'inner' }, list, manga)).toEqual([
      [],
      [mark('3', 'right', 'left')],
      [mark('4', 'left')],
      [mark('5', 'right')],
    ]);
  });
});

// Same page, distances and results as `places_page_numbers_from_the_trim_or_paper_edge` in Rust
describe('placeNumber', () => {
  const size = { width: 300, height: 400, dpi: 100 };
  const guides = { trimWidthMm: 50.8, trimHeightMm: 76.2, bleedMm: 0, innerWidthMm: 10, innerHeightMm: 10 };
  const image = { width: 20, height: 10 };
  const place = (align: 'left' | 'center' | 'right', edge: 'top' | 'bottom', withGuides = true, half: 'left' | 'right' | null = null) => {
    const { x, y } = placeNumber(
      { ...numbers, edge, marginXMm: 25.4, marginYMm: 12.7 },
      { align, half },
      half ? { ...size, width: 600 } : size,
      withGuides ? guides : null,
      image
    );
    return [Math.round(x), Math.round(y)];
  };

  it('measures from the trim edge, or from the paper edge without guides', () => {
    expect(place('left', 'top')).toEqual([150, 100]);
    expect(place('right', 'bottom')).toEqual([130, 290]);
    expect(place('center', 'bottom')).toEqual([140, 290]);
    expect(place('left', 'top', false)).toEqual([100, 50]);
  });

  it('measures from the trim edge of its half on a spread', () => {
    expect(place('left', 'top', true, 'left')).toEqual([150, 100]);
    expect(place('left', 'top', true, 'right')).toEqual([450, 100]);
    expect(place('center', 'top', true, 'right')).toEqual([440, 100]);
  });
});
