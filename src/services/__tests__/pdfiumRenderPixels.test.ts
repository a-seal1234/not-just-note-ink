/**
 * TASK-214 regression guard: the solid-white PDFium render bug.
 *
 * Live `/beta/` testing reported a 37-page A4 PDF rendering as a solid opaque
 * white box with no error badge. Root cause (verified 2026-12-19): the
 * pre-`f3c169d` build resolved `pdfium.wasm` against the wrong base under the
 * `/not-just-note-ink/beta/` subpath, so the worker's `init()` fetch 404'd;
 * the old overlay swallowed the rejection (console.warn only) and painted its
 * opaque white container background over a never-rendered canvas — a white
 * box with no badge. `f3c169d` fixed the URL resolution
 * (`resolvePdfiumWasmUrlForContext`) and surfaced tile errors as a badge.
 *
 * These tests pin the rendering contract end-to-end against the REAL
 * `@embedpdf/pdfium` WASM in Node (the same code path `pdfWorker.ts` runs):
 *  1. A text+color PDF renders non-white pixels (never a blank white tile).
 *  2. RGB byte order survives the copy path — a pure-blue fill stays blue
 *     (guards the empirically-verified `FPDF_REVERSE_BYTE_ORDER = 0x10`
 *     fast-path copy in `pdfiumBackend.renderPage`).
 *  3. `renderBg: 'transparent'` keeps page corners transparent while content
 *     stays opaque.
 *  4. Garbage bytes reject with a clear error instead of a silent white tile.
 */
// @ts-expect-error node built-in available in vitest runtime without @types/node
import { readFileSync } from 'node:fs';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PdfiumRenderBackend } from '../pdf/pdfiumBackend';
import type { PdfRenderRequest } from '../pdf/types';

const nodeGlobals = globalThis as unknown as {
  process?: { cwd?: () => string };
  Buffer?: { from: (b64: string, enc: string) => Uint8Array };
};

/**
 * One A4 page (595.28 x 841.89 pt), generated offline:
 *  - black Helvetica text line at y≈750 (top area),
 *  - pure-blue filled rect RGB(0,0,255) at PDF coords x 72..272, y 500..600,
 *  - black 2pt-stroke rect outline at x 72..272, y 400..460.
 * At zoomTier 1 the backend renders at 1.5 px/pt → 893 x 1263 px, top-down;
 * the blue rect center lands at row≈438, col≈258.
 */
const FIXTURE_PDF_BASE64 =
  'JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL0xlbmd0aCAxMzkgPj4Kc3RyZWFtCkJUIC9GMSAyNCBUZiAxIDAgMCAxIDcyIDc1MCBUbSAoUERGIHJlbmRlciByZWdyZXNzaW9uIGZpeHR1cmUgbGluZSBvbmUpIFRqIEVUCjAgMCAxIHJnIDcyIDUwMCAyMDAgMTAwIHJlIGYKMCAwIDAgUkcgMiB3IDcyIDQwMCAyMDAgNjAgcmUgUwoKZW5kc3RyZWFtCmVuZG9iagozIDAgb2JqCjw8IC9UeXBlIC9QYWdlcyAvS2lkcyBbNCAwIFJdIC9Db3VudCAxID4+CmVuZG9iago0IDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgMyAwIFIgL01lZGlhQm94IFswIDAgNTk1LjI4IDg0MS44OV0gL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgMSAwIFIgPj4gPj4gL0NvbnRlbnRzIDIgMCBSID4+CmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9DYXRhbG9nIC9QYWdlcyAzIDAgUiA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwODUgMDAwMDAgbiAKMDAwMDAwMDI3NSAwMDAwMCBuIAowMDAwMDAwMzMyIDAwMDAwIG4gCjAwMDAwMDA0NjQgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDUgMCBSID4+CnN0YXJ0eHJlZgo1MTMKJSVFT0YK';

function fixtureBytes(): Uint8Array {
  const BufferCtor = nodeGlobals.Buffer;
  if (!BufferCtor) throw new Error('Buffer unavailable in test runtime');
  return Uint8Array.from(BufferCtor.from(FIXTURE_PDF_BASE64, 'base64'));
}

const REQUEST: PdfRenderRequest = {
  sourceId: 'regression-fixture',
  pageIndex: 0,
  cropRect: null,
  zoomTier: 1,
  renderBg: 'opaque',
};

describe('PdfiumRenderBackend pixel regression (TASK-214 white-render bug)', () => {
  const backend = new PdfiumRenderBackend();

  beforeAll(async () => {
    // Serve the real pdfium.wasm from node_modules through the backend's
    // fetch-based init (the worker path); no network involved.
    const wasm = readFileSync(
      resolve(nodeGlobals.process?.cwd?.() ?? '.', 'node_modules/@embedpdf/pdfium/dist/pdfium.wasm')
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () =>
          wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength),
      }))
    );
    await backend.init('mock://pdfium.wasm');
    const { pageCount } = await backend.loadDocument('regression-fixture', fixtureBytes());
    expect(pageCount).toBe(1);
  }, 120_000);

  afterAll(() => {
    backend.dispose();
    vi.unstubAllGlobals();
  });

  it('renders non-white content instead of a solid white tile', async () => {
    const tile = await backend.renderPage(REQUEST);
    expect(tile.width).toBeGreaterThan(0);
    expect(tile.height).toBeGreaterThan(0);
    const d = tile.rgba;
    expect(d.length).toBe(tile.width * tile.height * 4);
    let nonWhite = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (!(d[i] === 255 && d[i + 1] === 255 && d[i + 2] === 255)) nonWhite++;
    }
    const total = tile.width * tile.height;
    // Text + blue fill + outline cover a solid fraction of an A4 page; a
    // white-box regression would drive this to ~0.
    expect(nonWhite).toBeGreaterThan(total * 0.005);
  });

  it('keeps RGB byte order intact (pure-blue rect stays blue)', async () => {
    const tile = await backend.renderPage(REQUEST);
    // Blue rect center at zoomTier 1 (1.5 px/pt, top-down): row≈438, col≈258.
    const i = (438 * tile.width + 258) * 4;
    expect(tile.rgba[i + 3]).toBe(255); // alpha
    // Correct RGBA order: B=255 > R=0. A BGRA-as-RGBA mixup flips this.
    expect(tile.rgba[i + 2]).toBeGreaterThan(tile.rgba[i]);
  });

  it('transparent background keeps corners transparent and content opaque', async () => {
    const tile = await backend.renderPage({ ...REQUEST, renderBg: 'transparent' });
    const corner = (0 * tile.width + 0) * 4;
    expect(tile.rgba[corner + 3]).toBe(0); // empty corner fully transparent
    const center = (438 * tile.width + 258) * 4;
    expect(tile.rgba[center + 3]).toBe(255); // blue fill stays opaque
  });

  it('rejects garbage bytes with a clear error instead of a silent white tile', async () => {
    await expect(
      backend.loadDocument('garbage-fixture', new Uint8Array([1, 2, 3, 4]))
    ).rejects.toThrow(/failed to load document/i);
  });
});
