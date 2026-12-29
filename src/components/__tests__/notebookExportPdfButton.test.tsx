/**
 * INK-NB-VEC — NotebookPageNav "Export PDF" button tests (goal 3).
 * Repo convention: no jsdom; renderToStaticMarkup static-markup assertions
 * (precedents: exportProgressDialog.test.tsx, notebookColdStartReopen.test.tsx).
 *
 * Pins: the labeled Export PDF button (visible text + testid + aria-label),
 * its absence when the caller cannot export, and the flex-wrap root row that
 * keeps the button reachable on narrow viewports.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NotebookPageNav } from '../NotebookPageNav';
import type { NotebookDocumentMeta } from '../../types/editor';

function makeNotebook(pages?: number): NotebookDocumentMeta {
  const count = pages ?? 3;
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'My Notebook',
    pages: Array.from({ length: count }, (_, i) => ({
      id: `page-${i}`,
      dimensions: { width: 893, height: 1263, dpi: 108 },
      ink: `layers/page-${i}.json`,}))
    ,
    sources: [],
    activePageIndex: 0,
  };
}

describe('NotebookPageNav — Export PDF button', () => {
  it('renders a labeled "Export PDF" button when the caller can export', () => {
    const html = renderToStaticMarkup(
      <NotebookPageNav notebook={makeNotebook()} visible={true} onExportPdf={() => {}} />
    );
    expect(html).toContain('data-testid="notebook-export-pdf"');
    expect(html).toContain('>Export PDF<'); // visible label, not icon-only
    expect(html).toContain('aria-label="Export PDF"');
    expect(html).toContain('title="Export Hybrid PDF"'); // descriptive tooltip kept
  });

  it('hides the button when onExportPdf is absent (cannot export)', () => {
    const html = renderToStaticMarkup(
      <NotebookPageNav notebook={makeNotebook()} visible={true} />
    );
    expect(html).not.toContain('notebook-export-pdf');
  });

  it('shows the button for a blank single-page notebook (vector-layer case)', () => {
    const html = renderToStaticMarkup(
      <NotebookPageNav
        notebook={makeNotebook(1)}
        visible={true} // notebook mode → nav visible even with 1 page
        onExportPdf={() => {}}
      />
    );
    expect(html).toContain('data-testid="notebook-page-nav"');
    expect(html).toContain('data-page-count="1"');
    expect(html).toContain('data-testid="notebook-export-pdf"');
  });

  it('root row wraps on narrow viewports so the button stays reachable', () => {
    const html = renderToStaticMarkup(
      <NotebookPageNav notebook={makeNotebook(4)} visible={true} onExportPdf={() => {}} />
    );
    expect(html).toContain('flex-wrap');
  });

  it('renders nothing when the document is not a notebook and not visible', () => {
    const html = renderToStaticMarkup(
      <NotebookPageNav notebook={null} visible={false} onExportPdf={() => {}} />
    );
    expect(html).toBe('');
  });
});