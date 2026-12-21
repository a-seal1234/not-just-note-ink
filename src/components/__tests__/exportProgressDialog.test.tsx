/**
 * INK-NB-VEC — ExportProgressDialog static-markup smoke tests (repo convention:
 * no jsdom; renderToStaticMarkup). Covers the progress label ("Exporting page
 * X / N…"), the progress bar, and the Cancel button. The cancel→abort wiring
 * itself is covered by notebookHybridExportRunner.test.ts (abortSignal fires a
 * clean HybridPdfExportAbortError).
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExportProgressDialog } from '../ExportProgressDialog';

describe('ExportProgressDialog', () => {
  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      <ExportProgressDialog open={false} done={0} total={3} onCancel={() => {}} />
    );
    expect(html).toBe('');
  });

  it('shows the current page / total and a progress bar', () => {
    const html = renderToStaticMarkup(
      <ExportProgressDialog open={true} done={1} total={3} onCancel={() => {}} />
    );
    expect(html).toContain('data-testid="export-progress-dialog"');
    expect(html).toContain('Exporting page 2 / 3');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('data-testid="export-progress-bar"');
  });

  it('clamps the progress percentage to 0..100', () => {
    const html = renderToStaticMarkup(
      <ExportProgressDialog open={true} done={5} total={3} onCancel={() => {}} />
    );
    // done=5 of total=3 → currentPage clamped to 3, percent clamped to 100.
    expect(html).toContain('Exporting page 3 / 3');
    expect(html).toContain('aria-valuenow="100"');
  });

  it('renders a Cancel button', () => {
    const html = renderToStaticMarkup(
      <ExportProgressDialog open={true} done={0} total={2} onCancel={() => {}} />
    );
    expect(html).toContain('data-testid="export-progress-cancel"');
    expect(html).toContain('Cancel');
  });
});