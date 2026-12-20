/**
 * Continuous Scroll — Phase 1 (Commit A): World-Space multi-page layout tests.
 *
 * Covers mixed A4/slide page sizes, vertical/horizontal modes, the anchor
 * hysteresis deadzone, world-point hit-testing and the visible-page set.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAGE_GAP,
  computeNotebookWorldLayout,
  computeNotebookWorldBounds,
  findPageWorldRect,
  getVisiblePages,
  hitTestPageAtWorldPoint,
  resolveAnchorPage,
  type NotebookLayoutPage,
  type PageWorldRect,
} from '../notebookLayout';

/** A4 portrait @300dpi (matches NOTEBOOK_PRESETS 'nb-a4-portrait-300'). */
const A4 = { width: 2480, height: 3508 };
/** 16:9 slides preset (matches NOTEBOOK_PRESETS 'nb-slides-16-9'). */
const SLIDE = { width: 1920, height: 1080 };

function page(id: string, dimensions: { width: number; height: number }): NotebookLayoutPage {
  return { id, dimensions };
}

const MIXED_PAGES: NotebookLayoutPage[] = [
  page('p1', A4),
  page('p2', SLIDE),
  page('p3', A4),
];

describe('computeNotebookWorldLayout — vertical (default)', () => {
  it('stacks pages top→bottom in index order with the default gap', () => {
    const layout = computeNotebookWorldLayout([page('p1', A4), page('p2', A4), page('p3', A4)]);
    expect(layout.mode).toBe('vertical');
    expect(layout.pageGap).toBe(DEFAULT_PAGE_GAP);
    expect(layout.rects.map((r) => r.y)).toEqual([0, A4.height + DEFAULT_PAGE_GAP, 2 * (A4.height + DEFAULT_PAGE_GAP)]);
    // Same width → no horizontal centering offset.
    expect(layout.rects.every((r) => r.x === 0)).toBe(true);
    expect(layout.bounds).toEqual({
      x: 0,
      y: 0,
      width: A4.width,
      height: 3 * A4.height + 2 * DEFAULT_PAGE_GAP,
    });
  });

  it('centers mixed page widths on the widest page column', () => {
    const layout = computeNotebookWorldLayout(MIXED_PAGES);
    const [a4, slide, a4b] = layout.rects;
    expect(a4.x).toBe(0);
    expect(a4b.x).toBe(0);
    // Slide is narrower → centered on the 2480px column.
    expect(slide.x).toBe((A4.width - SLIDE.width) / 2);
    expect(slide.width).toBe(SLIDE.width);
    expect(layout.bounds.width).toBe(A4.width);
  });

  it('honours a configurable page gap', () => {
    const layout = computeNotebookWorldLayout([page('p1', A4), page('p2', A4)], { pageGap: 32 });
    expect(layout.rects[1].y).toBe(A4.height + 32);
    expect(layout.bounds.height).toBe(2 * A4.height + 32);
  });

  it('falls back to the default gap for invalid gaps', () => {
    const layout = computeNotebookWorldLayout([page('p1', A4), page('p2', A4)], { pageGap: -5 });
    expect(layout.pageGap).toBe(DEFAULT_PAGE_GAP);
  });

  it('is deterministic (same input → identical rects)', () => {
    const a = computeNotebookWorldLayout(MIXED_PAGES, { pageGap: 24 });
    const b = computeNotebookWorldLayout(MIXED_PAGES, { pageGap: 24 });
    expect(a).toEqual(b);
  });

  it('handles an empty notebook and a single page', () => {
    const empty = computeNotebookWorldLayout([]);
    expect(empty.rects).toEqual([]);
    expect(empty.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });

    const single = computeNotebookWorldLayout([page('p1', SLIDE)]);
    expect(single.rects).toHaveLength(1);
    expect(single.bounds).toEqual({ x: 0, y: 0, width: SLIDE.width, height: SLIDE.height });
  });

  it('sanitizes non-finite page dimensions to zero', () => {
    const layout = computeNotebookWorldLayout([
      page('p1', { width: Number.NaN, height: 100 }),
      page('p2', A4),
    ]);
    expect(layout.rects[0].width).toBe(0);
    // Zero-width page is centered in the 2480px column; the A4 page is not.
    expect(layout.rects[0].x).toBe(A4.width / 2);
    expect(layout.rects[1].x).toBe(0);
  });
});

describe('computeNotebookWorldLayout — horizontal', () => {
  it('stacks pages left→right in index order', () => {
    const layout = computeNotebookWorldLayout([page('p1', A4), page('p2', A4)], {
      mode: 'horizontal',
      pageGap: 24,
    });
    expect(layout.mode).toBe('horizontal');
    expect(layout.rects.map((r) => r.x)).toEqual([0, A4.width + 24]);
    expect(layout.rects.every((r) => r.y === 0)).toBe(true);
    expect(layout.bounds).toEqual({
      x: 0,
      y: 0,
      width: 2 * A4.width + 24,
      height: A4.height,
    });
  });

  it('centers mixed page heights on the tallest page row', () => {
    const layout = computeNotebookWorldLayout(MIXED_PAGES, { mode: 'horizontal' });
    const [, slide] = layout.rects;
    expect(slide.y).toBe((A4.height - SLIDE.height) / 2);
    expect(layout.bounds.height).toBe(A4.height);
  });
});

describe('findPageWorldRect', () => {
  it('finds rects by id and returns null for unknown/absent ids', () => {
    const layout = computeNotebookWorldLayout(MIXED_PAGES);
    expect(findPageWorldRect(layout, 'p2')?.index).toBe(1);
    expect(findPageWorldRect(layout, 'nope')).toBeNull();
    expect(findPageWorldRect(layout, null)).toBeNull();
  });
});

describe('hitTestPageAtWorldPoint', () => {
  const layout = computeNotebookWorldLayout(MIXED_PAGES);
  const p1RowProbeY = (l: typeof layout) => l.rects[0].y + l.rects[0].height / 2;

  it('hits the page containing the point (including centered narrow pages)', () => {
    const slide = layout.rects[1];
    // Inside the slide rect.
    expect(hitTestPageAtWorldPoint(slide.x + 10, slide.y + 10, layout)?.pageId).toBe('p2');
    // The column margin beside the centered slide on the slide's row is empty
    // space (page 1 lives on a different row) → no hit.
    expect(hitTestPageAtWorldPoint(10, slide.y + 10, layout)).toBeNull();
    // Inside page 1's own row.
    expect(hitTestPageAtWorldPoint(10, p1RowProbeY(layout), layout)?.pageId).toBe('p1');
  });

  it('returns null in page gaps and outside the stack', () => {
    const [p1] = layout.rects;
    // Mid-gap between page 1 and page 2 (vertical axis).
    const gapY = p1.y + p1.height + layout.pageGap / 2;
    expect(hitTestPageAtWorldPoint(p1.x + 10, gapY, layout)).toBeNull();
    // Above the stack / below the stack.
    expect(hitTestPageAtWorldPoint(10, -10, layout)).toBeNull();
    expect(hitTestPageAtWorldPoint(10, layout.bounds.height + 10, layout)).toBeNull();
    // Non-finite input.
    expect(hitTestPageAtWorldPoint(Number.NaN, 0, layout)).toBeNull();
  });

  it('treats intervals as half-open on the max edge', () => {
    const [, p2] = layout.rects;
    // Exactly on page 2's start edge → page 2 (not page 1).
    expect(hitTestPageAtWorldPoint(p2.x + 1, p2.y, layout)?.pageId).toBe('p2');
    // Exactly one px above page 2's start edge → still page 1's gap side (null).
    expect(hitTestPageAtWorldPoint(p2.x + 1, p2.y - 1, layout)).toBeNull();
  });
});

describe('getVisiblePages', () => {
  const layout = computeNotebookWorldLayout(MIXED_PAGES);

  it('returns pages intersecting the viewport rect in layout order', () => {
    // Viewport covering only page 2 (the slide).
    const slide = layout.rects[1];
    const visible = getVisiblePages(
      { x: slide.x, y: slide.y, width: slide.width, height: slide.height },
      layout
    );
    expect(visible.map((r) => r.pageId)).toEqual(['p2']);
  });

  it('includes neighbors within the overscan margin', () => {
    const [p1, p2] = layout.rects;
    const vp = { x: p2.x, y: p2.y, width: p2.width, height: p2.height };
    // No overscan → only the page the viewport sits on.
    expect(getVisiblePages(vp, layout, 0).map((r) => r.pageId)).toEqual(['p2']);
    // Overscan reaches both neighbors (each is one gap away from the slide).
    expect(getVisiblePages(vp, layout, 100).map((r) => r.pageId)).toEqual(['p1', 'p2', 'p3']);
    // A viewport straddling the p1/p2 boundary includes both without overscan.
    const straddle = {
      x: p1.x,
      y: p1.y + p1.height - 100,
      width: p1.width,
      height: 200 + layout.pageGap,
    };
    expect(getVisiblePages(straddle, layout, 0).map((r) => r.pageId)).toEqual(['p1', 'p2']);
  });

  it('excludes pages that merely touch the expanded edge', () => {
    const [p1] = layout.rects;
    // Viewport starts exactly at page 1's bottom edge, zero overscan → no intersection.
    const visible = getVisiblePages({ x: 0, y: p1.y + p1.height, width: 100, height: 100 }, layout, 0);
    expect(visible).toEqual([]);
  });

  it('handles an empty layout', () => {
    const empty = computeNotebookWorldLayout([]);
    expect(getVisiblePages({ x: 0, y: 0, width: 100, height: 100 }, empty, 50)).toEqual([]);
  });
});

describe('resolveAnchorPage — hysteresis deadzone', () => {
  const layout = computeNotebookWorldLayout([page('p1', A4), page('p2', A4), page('p3', A4)]);
  const p1 = layout.rects[0];
  const p2 = layout.rects[1];
  const p3 = layout.rects[2];
  const deadzone = 0.12 * A4.height; // 420.96 px

  const centerX = (rect: PageWorldRect) => rect.x + rect.width / 2;

  it('returns the containing page when the center is well inside it', () => {
    // "Well inside" = past the 12% deadzone band of the previous page edge.
    expect(
      resolveAnchorPage({ x: centerX(p2), y: p2.y + deadzone + 100 }, layout, 'p1')
    ).toBe('p2');
    expect(resolveAnchorPage({ x: centerX(p1), y: p1.y + 100 }, layout, 'p1')).toBe('p1');
  });

  it('keeps the current anchor while the center rests inside the deadzone past the boundary', () => {
    // Just past page 1's bottom edge (inside the gap) → still p1.
    const justPast = p1.y + p1.height + layout.pageGap / 2;
    expect(resolveAnchorPage({ x: centerX(p1), y: justPast }, layout, 'p1')).toBe('p1');
    // Inside page 2 but less than the deadzone past page 1's edge → still p1.
    const shallow = p1.y + p1.height + deadzone / 2;
    expect(resolveAnchorPage({ x: centerX(p2), y: shallow }, layout, 'p1')).toBe('p1');
  });

  it('switches once the center leaves the current page by ≥ the deadzone', () => {
    const past = p1.y + p1.height + deadzone + 1;
    expect(resolveAnchorPage({ x: centerX(p2), y: past }, layout, 'p1')).toBe('p2');
    // And back again: resting just inside page 2 keeps p2 until the reverse
    // deadzone is crossed.
    expect(resolveAnchorPage({ x: centerX(p2), y: p2.y + 10 }, layout, 'p2')).toBe('p2');
    const backShallow = p2.y + p2.height - deadzone / 2; // still inside p2
    expect(resolveAnchorPage({ x: centerX(p2), y: backShallow }, layout, 'p2')).toBe('p2');
    const backPast = p2.y + p2.height + deadzone / 2; // past p2's bottom, inside p3
    expect(resolveAnchorPage({ x: centerX(p2), y: backPast }, layout, 'p2')).toBe('p2');
    expect(
      resolveAnchorPage({ x: centerX(p3), y: p2.y + p2.height + deadzone + 1 }, layout, 'p2')
    ).toBe('p3');
  });

  it('does not thrash-flip on jitter around a page gap', () => {
    // Center jittering ±3px around the middle of the p1/p2 gap never flips.
    const gapMid = p1.y + p1.height + layout.pageGap / 2;
    for (const jitter of [-3, 0, 3]) {
      expect(resolveAnchorPage({ x: centerX(p1), y: gapMid + jitter }, layout, 'p1')).toBe('p1');
    }
  });

  it('jumps straight to a far page on fast scroll', () => {
    // Deep inside page 3 → crossed page 1's boundary by far more than the deadzone.
    expect(resolveAnchorPage({ x: centerX(p3), y: p3.y + p3.height / 2 }, layout, 'p1')).toBe('p3');
  });

  it('resolves fresh when currentAnchorId is unknown or missing', () => {
    expect(resolveAnchorPage({ x: centerX(p2), y: p2.y + 10 }, layout, 'nope')).toBe('p2');
    expect(resolveAnchorPage({ x: centerX(p3), y: p3.y + 10 }, layout, null)).toBe('p3');
    // Center in a gap with no current anchor → nearest page on the axis.
    const gapMid = p1.y + p1.height + layout.pageGap / 2;
    expect(resolveAnchorPage({ x: centerX(p1), y: gapMid }, layout, undefined)).toBe('p1');
  });

  it('clamps to the nearest page when the center is outside the stack', () => {
    expect(resolveAnchorPage({ x: centerX(p1), y: -500 }, layout, 'p2')).toBe('p1');
    expect(
      resolveAnchorPage({ x: centerX(p3), y: layout.bounds.height + 500 }, layout, 'p2')
    ).toBe('p3');
  });

  it('honours a custom hysteresis ratio', () => {
    // ratio 0.5 → deadzone = 1754px; shallow entry into p2 keeps p1.
    const shallow = p1.y + p1.height + 100;
    expect(resolveAnchorPage({ x: centerX(p2), y: shallow }, layout, 'p1', 0.5)).toBe('p1');
    // ratio 0 → no deadzone: any crossing switches.
    expect(resolveAnchorPage({ x: centerX(p2), y: shallow }, layout, 'p1', 0)).toBe('p2');
  });

  it('uses the horizontal axis in horizontal mode', () => {
    const hLayout = computeNotebookWorldLayout([page('p1', A4), page('p2', A4)], {
      mode: 'horizontal',
    });
    const [h1, h2] = hLayout.rects;
    const midY = h1.y + h1.height / 2;
    // Center just past h1's right edge (inside the gap) → stays p1.
    expect(resolveAnchorPage({ x: h1.x + h1.width + 10, y: midY }, hLayout, 'p1')).toBe('p1');
    // Deep inside h2 → switches.
    expect(resolveAnchorPage({ x: h2.x + h2.width / 2, y: midY }, hLayout, 'p1')).toBe('p2');
  });

  it('returns null for an empty layout', () => {
    const empty = computeNotebookWorldLayout([]);
    expect(resolveAnchorPage({ x: 0, y: 0 }, empty, 'p1')).toBeNull();
  });
});

describe('computeNotebookWorldBounds', () => {
  it('matches the layout bounds', () => {
    expect(computeNotebookWorldBounds(MIXED_PAGES)).toEqual(
      computeNotebookWorldLayout(MIXED_PAGES).bounds
    );
    expect(computeNotebookWorldBounds([])).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });
});