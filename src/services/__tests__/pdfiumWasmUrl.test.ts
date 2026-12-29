import { describe, expect, it } from 'vitest';
import {
  resolveDefaultPdfiumWasmUrl,
  resolvePdfiumWasmUrlForContext,
} from '../pdf/pdfiumBackend';

/**
 * TASK-214 follow-up — pdfium asset URL resolution under a non-root base path.
 *
 * The web build is deployed to GitHub Pages under `/not-just-note-ink/`
 * (`INK_WEB_BASE=/not-just-note-ink/ npx vite build`). Vite emits asset URLs
 * as base-prefixed absolute paths, and `PdfiumRenderBackend.init` fetches the
 * wasm from inside the pdfWorker — these tests pin that the resolution keeps
 * the subpath intact (no double-prefixing, no loss of the base) for both the
 * default Vite asset URL and custom `wasmUrl` overrides.
 */

const SUBPATH_BASE = '/not-just-note-ink/';
const WORKER_HREF = 'https://example.com/not-just-note-ink/assets/pdfWorker-C-Z3_Ypl.js';
const DOCUMENT_HREF = 'https://example.com/not-just-note-ink/';

describe('pdfium wasm URL resolution (non-root base path)', () => {
  it('exposes the Vite-emitted pdfium.wasm asset URL', () => {
    const url = resolveDefaultPdfiumWasmUrl();
    expect(typeof url).toBe('string');
    expect(url.length).toBeGreaterThan(0);
    expect(url.endsWith('.wasm')).toBe(true);
  });

  it('keeps the /not-just-note-ink/ subpath when resolving from the worker', () => {
    const assetUrl = `${SUBPATH_BASE}assets/pdfium-BJ2Yip8Q.wasm`;
    const resolved = resolvePdfiumWasmUrlForContext(assetUrl, WORKER_HREF);
    expect(resolved).toBe('https://example.com/not-just-note-ink/assets/pdfium-BJ2Yip8Q.wasm');
    // The classic subpath failure mode: the base prefix applied twice.
    expect(resolved).not.toContain('/not-just-note-ink/not-just-note-ink');
  });

  it('keeps the subpath when resolving from the document location', () => {
    const assetUrl = `${SUBPATH_BASE}assets/pdfium-BJ2Yip8Q.wasm`;
    const resolved = resolvePdfiumWasmUrlForContext(assetUrl, DOCUMENT_HREF);
    expect(resolved).toBe('https://example.com/not-just-note-ink/assets/pdfium-BJ2Yip8Q.wasm');
  });

  it('resolves a root-base asset URL cleanly (no subpath regression)', () => {
    const resolved = resolvePdfiumWasmUrlForContext(
      '/assets/pdfium-abc123.wasm',
      'https://example.com/assets/pdfWorker-def456.js'
    );
    expect(resolved).toBe('https://example.com/assets/pdfium-abc123.wasm');
  });

  it('resolves relative asset URLs against the worker directory', () => {
    // If a bundler ever emits a relative asset URL, it must resolve next to the
    // worker script — not against the site root.
    const resolved = resolvePdfiumWasmUrlForContext(
      'assets/pdfium-abc123.wasm',
      'https://example.com/not-just-note-ink/pdfWorker.js'
    );
    expect(resolved).toBe('https://example.com/not-just-note-ink/assets/pdfium-abc123.wasm');
  });

  it('applies the same resolution to custom wasmUrl overrides', () => {
    const resolved = resolvePdfiumWasmUrlForContext(
      '/not-just-note-ink/mirror/pdfium.wasm',
      WORKER_HREF
    );
    expect(resolved).toBe('https://example.com/not-just-note-ink/mirror/pdfium.wasm');
  });

  it('falls back to the default asset URL when no candidate is given', () => {
    const resolved = resolvePdfiumWasmUrlForContext(undefined, WORKER_HREF);
    expect(resolved.endsWith('.wasm')).toBe(true);
    // Absolute-path asset URLs keep their path regardless of the context path.
    expect(resolved.startsWith('https://example.com/')).toBe(true);
  });

  it('returns the raw URL when no context is available (node/SSR)', () => {
    const assetUrl = `${SUBPATH_BASE}assets/pdfium-BJ2Yip8Q.wasm`;
    expect(resolvePdfiumWasmUrlForContext(assetUrl, undefined)).toBe(assetUrl);
    expect(resolvePdfiumWasmUrlForContext(undefined, undefined)).toBe(
      resolveDefaultPdfiumWasmUrl()
    );
  });
});