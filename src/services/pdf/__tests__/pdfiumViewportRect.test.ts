/**
 * PR 6 — Real Node WASM regression test for `PdfiumRenderBackend.renderViewportRect`
 * backed by `@embedpdf/pdfium` 2.15.1 (`FPDF_RenderPageBitmapWithMatrix`).
 *
 * Verifies:
 * 1. Exact top-left displayed coordinate framing on all four quadrants + inset square.
 * 2. Exact framing on a `/Rotate 90` page.
 * 3. Non-white pixels on zoomed sub-rects and RGBA byte order (`0x01 | 0x10`).
 * 4. Clamping to page bounds and `PDF_MAX_LOD_DIMENSION` (2048px).
 * 5. Proper WASM heap cleanup across repeated calls (no unbounded malloc leak).
 */
// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PdfiumRenderBackend } from '../pdfiumBackend';
import { PDF_MAX_LOD_DIMENSION } from '../pdfCoordinates';

const require = createRequire(import.meta.url);

function buildPdf(mediaBox: [number, number, number, number], rotate: number, stream: string): Uint8Array {
  const rotateEntry = rotate ? ` /Rotate ${rotate}` : '';
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [${mediaBox.join(' ')}]${rotateEntry} /Contents 4 0 R >> endobj\n`,
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(pdf.length);
    pdf += o;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

function samplePixel(rgba: Uint8Array, width: number, x: number, y: number): [number, number, number, number] {
  const o = (y * width + x) * 4;
  return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
}

describe('PdfiumRenderBackend.renderViewportRect (real WASM)', () => {
  const backend = new PdfiumRenderBackend();
  const prevFetch = globalThis.fetch;

  beforeAll(async () => {
    const wasmPath = require.resolve('@embedpdf/pdfium/pdfium.wasm');
    const wasmBytes = fs.readFileSync(wasmPath);
    globalThis.fetch = vi.fn(async () =>
      new Response(wasmBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/wasm' },
      })
    ) as unknown as typeof fetch;

    await backend.init('https://example.test/pdfium.wasm');

    // 200x200pt 4-quadrant page (PDF bottom-left origin):
    //   TL (0..100, 100..200)   = RED    (1 0 0)
    //   TR (100..200, 100..200) = GREEN  (0 1 0)
    //   BL (0..100, 0..100)     = BLUE   (0 0 1)
    //   BR (100..200, 0..100)   = YELLOW (1 1 0)
    //   Inset square at top-left display (20..40, 20..40) = BLACK
    const quadPdf = buildPdf(
      [0, 0, 200, 200],
      0,
      [
        '1 0 0 rg 0 100 100 100 re f',
        '0 1 0 rg 100 100 100 100 re f',
        '0 0 1 rg 0 0 100 100 re f',
        '1 1 0 rg 100 0 100 100 re f',
        '0 0 0 rg 20 160 20 20 re f',
      ].join('\n')
    );
    await backend.loadDocument('quad', quadPdf);

    // /Rotate 90 on 200x100 MediaBox -> displayed 100x200 (Red top, Blue bottom).
    const rotPdf = buildPdf(
      [0, 0, 200, 100],
      90,
      '1 0 0 rg 0 0 100 100 re f\n0 0 1 rg 100 0 100 100 re f\n'
    );
    await backend.loadDocument('rot', rotPdf);
  });

  afterAll(() => {
    backend.dispose();
    globalThis.fetch = prevFetch;
  });

  it('frames each quadrant and zoomed black inset square accurately in RGBA order', async () => {
    const cases: Array<{ rect: [number, number, number, number]; expected: [number, number, number, number] }> = [
      { rect: [0, 0, 100, 100], expected: [255, 0, 0, 255] }, // TL Red (wait: corner sample avoids inset)
      { rect: [100, 0, 100, 100], expected: [0, 255, 0, 255] }, // TR Green
      { rect: [0, 100, 100, 100], expected: [0, 0, 255, 255] }, // BL Blue
      { rect: [100, 100, 100, 100], expected: [255, 255, 0, 255] }, // BR Yellow
      { rect: [20, 20, 20, 20], expected: [0, 0, 0, 255] }, // Zoomed black square
    ];

    for (const c of cases) {
      const out = await backend.renderViewportRect({
        sourceId: 'quad',
        pageIndex: 0,
        rectPt: c.rect,
        pixelWidth: 64,
        pixelHeight: 64,
        renderBg: 'opaque',
      });
      expect(out.width).toBe(64);
      expect(out.height).toBe(64);
      expect(out.rectPt).toEqual(c.rect);
      expect(samplePixel(out.rgba, out.width, 4, 4)).toEqual(c.expected);
      expect(samplePixel(out.rgba, out.width, 60, 60)).toEqual(c.expected);
      // Assert non-white pixels present
      const nonWhite = samplePixel(out.rgba, out.width, 4, 4);
      expect(nonWhite[0] === 255 && nonWhite[1] === 255 && nonWhite[2] === 255).toBe(false);
    }
  });

  it('frames a cross-quadrant center sub-rect and a /Rotate 90 page accurately', async () => {
    const cross = await backend.renderViewportRect({
      sourceId: 'quad',
      pageIndex: 0,
      rectPt: [50, 50, 100, 100],
      pixelWidth: 100,
      pixelHeight: 100,
      renderBg: 'opaque',
    });
    expect(samplePixel(cross.rgba, 100, 10, 10)).toEqual([255, 0, 0, 255]);
    expect(samplePixel(cross.rgba, 100, 90, 10)).toEqual([0, 255, 0, 255]);
    expect(samplePixel(cross.rgba, 100, 10, 90)).toEqual([0, 0, 255, 255]);
    expect(samplePixel(cross.rgba, 100, 90, 90)).toEqual([255, 255, 0, 255]);

    const rotTop = await backend.renderViewportRect({
      sourceId: 'rot',
      pageIndex: 0,
      rectPt: [0, 0, 100, 100],
      pixelWidth: 40,
      pixelHeight: 40,
      renderBg: 'opaque',
    });
    expect(rotTop.pageWidthPt).toBe(100);
    expect(rotTop.pageHeightPt).toBe(200);
    expect(samplePixel(rotTop.rgba, 40, 20, 20)).toEqual([255, 0, 0, 255]);

    const rotBot = await backend.renderViewportRect({
      sourceId: 'rot',
      pageIndex: 0,
      rectPt: [0, 100, 100, 100],
      pixelWidth: 40,
      pixelHeight: 40,
      renderBg: 'opaque',
    });
    expect(samplePixel(rotBot.rgba, 40, 20, 20)).toEqual([0, 0, 255, 255]);
  });

  it('clamps out-of-bounds rects and clamps bitmap dimensions to PDF_MAX_LOD_DIMENSION', async () => {
    const clamped = await backend.renderViewportRect({
      sourceId: 'quad',
      pageIndex: 0,
      rectPt: [-50, -50, 200, 200],
      pixelWidth: 4096,
      pixelHeight: 4096,
      renderBg: 'opaque',
    });
    expect(clamped.rectPt).toEqual([0, 0, 150, 150]);
    expect(clamped.width).toBeLessThanOrEqual(PDF_MAX_LOD_DIMENSION);
    expect(clamped.height).toBeLessThanOrEqual(PDF_MAX_LOD_DIMENSION);
    expect(Math.max(clamped.width, clamped.height)).toBe(PDF_MAX_LOD_DIMENSION);
  });

  it('frees WASM heap allocations across repeated renders (zero leak)', async () => {
    const mod = (backend as unknown as {
      module: { pdfium: { HEAPU8: Uint8Array; wasmExports: { malloc: (n: number) => number; free: (p: number) => void } } };
    }).module;

    // Warm up allocator once, then probe pointer stability + linear memory size across 20 renders.
    await backend.renderViewportRect({
      sourceId: 'quad',
      pageIndex: 0,
      rectPt: [20, 20, 40, 40],
      pixelWidth: 128,
      pixelHeight: 128,
      renderBg: 'opaque',
    });
    const probeBefore = mod.pdfium.wasmExports.malloc(24);
    mod.pdfium.wasmExports.free(probeBefore);
    const heapBytesBefore = mod.pdfium.HEAPU8.byteLength;

    for (let i = 0; i < 20; i++) {
      await backend.renderViewportRect({
        sourceId: 'quad',
        pageIndex: 0,
        rectPt: [20, 20, 40, 40],
        pixelWidth: 128,
        pixelHeight: 128,
        renderBg: 'opaque',
      });
    }

    const probeAfter = mod.pdfium.wasmExports.malloc(24);
    mod.pdfium.wasmExports.free(probeAfter);
    expect(probeAfter).toBe(probeBefore);
    expect(mod.pdfium.HEAPU8.byteLength).toBe(heapBytesBefore);
  });
});
