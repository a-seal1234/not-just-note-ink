/**
 * Continuous Scroll — Phase 1 (Commit C): NotebookPageNav anchor indicator.
 *
 * While panning, the nav indicator follows the pan-resolved ANCHOR page
 * (hysteresis via `resolveAnchorPage`) instead of `activePageIndex`, without
 * resetting the camera. Without an anchor (legacy / single-page mode) the
 * indicator tracks the active page exactly as before.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { NotebookDocumentMeta } from '../../types/editor';
import { NotebookPageNav } from '../NotebookPageNav';

function notebook(over: Partial<NotebookDocumentMeta> = {}): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'Test notebook',
    pages: [
      { id: 'p1', dimensions: { width: 2480, height: 3508 }, ink: 'layers/p1.json' },
      { id: 'p2', dimensions: { width: 2480, height: 3508 }, ink: 'layers/p2.json' },
      { id: 'p3', dimensions: { width: 1920, height: 1080 }, ink: 'layers/p3.json' },
    ],
    sources: [],
    activePageIndex: 0,
    ...over,
  };
}

function render(
  notebookOver: Partial<NotebookDocumentMeta> = {},
  props: Partial<React.ComponentProps<typeof NotebookPageNav>> = {}
): string {
  return renderToStaticMarkup(
    <NotebookPageNav notebook={notebook(notebookOver)} visible={true} {...props} />
  );
}

describe('NotebookPageNav anchor indicator (Continuous Scroll)', () => {
  it('tracks the active page when no anchor is provided (legacy behavior)', () => {
    const html = render({ activePageIndex: 1 });
    expect(html).toContain('data-active-page="1"');
    const thumb1 = html.split('data-testid="notebook-page-thumb-1"')[1]?.slice(0, 400) ?? '';
    expect(thumb1).toContain('data-active="true"');
  });

  it('follows the anchor page while panning (active page stays 0)', () => {
    // User panned down: viewport is anchored on page 3 (index 2) but the
    // active page is still index 0 — the indicator must show the anchor.
    const html = render({ activePageIndex: 0 }, { anchorPageIndex: 2 });
    expect(html).toContain('data-active-page="2"');
    const thumb2 = html.split('data-testid="notebook-page-thumb-2"')[1]?.slice(0, 400) ?? '';
    expect(thumb2).toContain('data-active="true"');
    const thumb0 = html.split('data-testid="notebook-page-thumb-0"')[1]?.slice(0, 400) ?? '';
    expect(thumb0).toContain('data-active="false"');
  });

  it('highlights exactly one thumbnail — the anchored one', () => {
    const html = render({}, { anchorPageIndex: 1 });
    const activeMatches = html.match(/data-active="true"/g) ?? [];
    expect(activeMatches).toHaveLength(1);
  });

  it('falls back to the active page for invalid anchor values', () => {
    for (const bad of [null, undefined, -1, 3, NaN]) {
      const html = render({ activePageIndex: 1 }, { anchorPageIndex: bad });
      expect(html).toContain('data-active-page="1"');
    }
  });

  it('floors a fractional anchor index into range', () => {
    const html = render({ activePageIndex: 0 }, { anchorPageIndex: 1.7 });
    expect(html).toContain('data-active-page="1"');
  });
});