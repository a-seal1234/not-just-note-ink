/**
 * INK-NB-VEC — Hybrid PDF export service tests (pdf-lib).
 *
 * Verifies the upgraded export contract:
 *  - original pages embedded via copyPages (selectable text / vectors preserved);
 *  - variable-width ink strokes emitted as FILLED vector path outlines
 *    (never constant-width stroke lines);
 *  - toggleable OCG layer 'Ink Annotations' (/OCProperties + /OCGs + /D,
 *    page /Properties, /OC /InkOCG BDC … EMC marked content);
 *  - inkOcg:false emits no OCG structures;
 *  - un-inked PDF pages embed 0 ink paths / 0 XObject images;
 *  - raster fallback PNG embedded inside the same OCG; rasterFallback forces it;
 *  - blank-only notebooks export valid multi-page vector PDFs;
 *  - Y-flip correctness in top-left space (portrait + landscape);
 *  - sequential processing + AbortSignal cancellation + onProgress sequence.
 */

import { describe, expect, it } from 'vitest';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRawStream,
  PDFRef,
  PDFString,
  StandardFonts,
  decodePDFRawStream,
} from 'pdf-lib';
import {
  DEFAULT_PDF_PAGE_HEIGHT,
  DEFAULT_PDF_PAGE_WIDTH,
  HybridPdfExportAbortError,
  HybridPdfExportError,
  buildNotebookHybridPdfInput,
  createOpfsPdfSourceProvider,
  exportHybridPdf,
  exportNotebookHybridPdf,
  type HybridPdfStrokeOverlay,
  type PdfSourceProvider,
} from '../hybridPdfExport';
import type { LayerItem, NotebookDocumentMeta } from '../../types/editor';

/** Minimal valid 1x1 transparent PNG. */
const PNG_1X1 = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
), (c) => c.charCodeAt(0));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bytesToLatin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function hexToLatin1(hex: string): string {
  const bytes = new Uint8Array(Math.floor(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytesToLatin1(bytes);
}

/** Decode a page's content stream(s) into one operator-inspection string. */
function streamText(doc: PDFDocument, pageIndex: number): string {
  const page = doc.getPages()[pageIndex];
  const contents = page.node.Contents();
  if (!contents) return '';
  const parts: string[] = [];
  const collect = (obj: PDFObject): void => {
    const resolved = obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
    if (resolved instanceof PDFRawStream) {
      parts.push(bytesToLatin1(decodePDFRawStream(resolved).decode()));
    }
  };
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) collect(contents.get(i));
  } else {
    collect(contents);
  }
  return parts.join('\n');
}

/** Split a content stream into whitespace-separated operator/operand tokens. */
function tokens(text: string): string[] {
  return text.split(/[\s\v\f]+/).filter((t) => t.length > 0);
}

interface Pt {
  x: number;
  y: number;
}

/** Extract the coordinates of every moveTo/lineTo operand pair. */
function pathCoordinates(text: string): Pt[] {
  const toks = tokens(text);
  const coords: Pt[] = [];
  for (let i = 0; i < toks.length; i++) {
    if ((toks[i] === 'm' || toks[i] === 'l') && i >= 2) {
      const x = Number(toks[i - 2]);
      const y = Number(toks[i - 1]);
      if (Number.isFinite(x) && Number.isFinite(y)) coords.push({ x, y });
    }
  }
  return coords;
}

function boundingBox(coords: Pt[]): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const c of coords) {
    minX = Math.min(minX, c.x);
    maxX = Math.max(maxX, c.x);
    minY = Math.min(minY, c.y);
    maxY = Math.max(maxY, c.y);
  }
  return { minX, maxX, minY, maxY };
}

/** Decode pdf-lib hex-string Tj operands back to plain text. */
function decodedTextOps(stream: string): string {
  let out = '';
  const re = /<([0-9a-fA-F]+)>\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stream)) !== null) {
    out += hexToLatin1(m[1]);
  }
  return out;
}

function catalogDict(doc: PDFDocument): PDFDict {
  const root = doc.context.trailerInfo.Root;
  if (!root) throw new Error('PDF has no catalog');
  return doc.context.lookup(root, PDFDict);
}

async function makeSourcePdf(
  width = 400,
  height = 600,
  opts: { text?: boolean; rect?: boolean } = {}
): Promise<Uint8Array> {
  const { text = false, rect = true } = opts;
  const doc = await PDFDocument.create();
  const page = doc.addPage([width, height]);
  if (rect) page.drawRectangle({ x: 50, y: 50, width: 100, height: 100 });
  if (text) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Selectable original text', {
      x: 50,
      y: 500,
      size: 14,
      font,
    });
  }
  const bytes = await doc.save();
  return new Uint8Array(bytes);
}

/** A simple variable-width stroke path used across several tests. */
function sampleStroke(
  width: number,
  height: number
): HybridPdfStrokeOverlay {
  return {
    width,
    height,
    paths: [
      {
        points: [
          { x: width * 0.05, y: height * 0.5, width: 1 },
          { x: width * 0.25, y: height * 0.35, width: 6 },
          { x: width * 0.5, y: height * 0.6, width: 2 },
          { x: width * 0.9, y: height * 0.45, width: 8 },
        ],
        color: '#ff0000',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// exportHybridPdf — core page assembly
// ---------------------------------------------------------------------------

describe('exportHybridPdf', () => {
  it('rejects empty page lists', async () => {
    await expect(exportHybridPdf({ pages: [] })).rejects.toBeInstanceOf(
      HybridPdfExportError
    );
  });

  it('exports blank pages at the requested sizes (default US Letter)', async () => {
    const result = await exportHybridPdf({
      title: 'Notebook',
      pages: [
        { width: 595, height: 842 },
        {},
      ],
    });
    expect(result.pageCount).toBe(2);
    expect(result.fallbackPageIndices).toEqual([]);
    expect(result.bytes.subarray(0, 5)).toEqual(
      Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d]) // '%PDF-'
    );

    const loaded = await PDFDocument.load(result.bytes);
    const sizes = loaded.getPages().map((p) => p.getSize());
    expect(sizes[0]).toEqual({ width: 595, height: 842 });
    expect(sizes[1]).toEqual({
      width: DEFAULT_PDF_PAGE_WIDTH,
      height: DEFAULT_PDF_PAGE_HEIGHT,
    });
    expect(loaded.getTitle()).toBe('Notebook');
  });

  it('embeds the original PDF page (vectors preserved via copyPages)', async () => {
    const sourceBytes = await makeSourcePdf(420, 640);
    const result = await exportHybridPdf({
      pages: [
        { source: { bytes: sourceBytes, pageIndex: 0 }, width: 595, height: 842 },
      ],
    });
    expect(result.pageCount).toBe(1);
    expect(result.fallbackPageIndices).toEqual([]);

    const loaded = await PDFDocument.load(result.bytes);
    // copyPages keeps the ORIGINAL page size, not the requested blank size.
    expect(loaded.getPages()[0].getSize()).toEqual({ width: 420, height: 640 });
  });

  it('preserves original selectable text and page objects from the source', async () => {
    const sourceBytes = await makeSourcePdf(420, 640, { text: true });
    const result = await exportHybridPdf({
      pages: [{ source: { bytes: sourceBytes, pageIndex: 0 } }],
    });
    expect(result.pageCount).toBe(1);

    const loaded = await PDFDocument.load(result.bytes);
    expect(loaded.getPageCount()).toBe(1);
    expect(loaded.getPages()[0].getSize()).toEqual({ width: 420, height: 640 });

    const stream = streamText(loaded, 0);
    const toks = tokens(stream);
    // Text objects + font selection survived the copy (selectable text).
    expect(toks).toContain('BT');
    expect(toks).toContain('ET');
    expect(toks).toContain('Tf');
    expect(toks).toContain('Tj');
    // The actual glyph text is preserved (pdf-lib encodes Tj as hex strings).
    expect(decodedTextOps(stream)).toContain('Selectable original text');
    // Font resource present on the copied page.
    const resources = loaded.getPages()[0].node.Resources();
    expect(resources?.lookupMaybe(PDFName.of('Font'), PDFDict)).toBeDefined();
  });

  it('falls back to a blank page when the source bytes are corrupt', async () => {
    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const result = await exportHybridPdf({
      pages: [
        { source: { bytes: garbage, pageIndex: 0 }, width: 300, height: 500 },
        { source: { bytes: await makeSourcePdf(), pageIndex: 0 } },
      ],
    });
    expect(result.pageCount).toBe(2);
    expect(result.fallbackPageIndices).toEqual([0]);
    const loaded = await PDFDocument.load(result.bytes);
    expect(loaded.getPages()[0].getSize()).toEqual({ width: 300, height: 500 });
  });

  it('clamps out-of-range source page indices', async () => {
    const sourceBytes = await makeSourcePdf();
    const result = await exportHybridPdf({
      pages: [{ source: { bytes: sourceBytes, pageIndex: 99 } }],
    });
    expect(result.pageCount).toBe(1);
    expect(result.fallbackPageIndices).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Variable-width vector outlines
// ---------------------------------------------------------------------------

describe('exportHybridPdf — variable-width vector outlines', () => {
  it('emits filled-path operators for multi-width paths (not stroke lines)', async () => {
    const result = await exportHybridPdf({
      pages: [{ width: 400, height: 400, strokeOverlay: sampleStroke(400, 400) }],
    });
    expect(result.pageCount).toBe(1);

    const loaded = await PDFDocument.load(result.bytes);
    const stream = streamText(loaded, 0);
    const toks = tokens(stream);

    // Filled outline operators present...
    expect(toks).toContain('f'); // fill
    expect(toks).toContain('m'); // moveTo
    expect(toks).toContain('l'); // lineTo (outline polygon)
    expect(toks).toContain('h'); // closePath
    // ...and NOT constant-width stroke lines.
    expect(toks).not.toContain('S'); // stroke
    expect(toks).not.toContain('w'); // setLineWidth
    // The outline is a dense polygon (offset curve + caps + smoothing).
    expect(toks.filter((t) => t === 'l').length).toBeGreaterThan(10);
  });

  it('renders a single-point path as a filled dot', async () => {
    const result = await exportHybridPdf({
      pages: [
        {
          width: 200,
          height: 200,
          strokeOverlay: {
            width: 200,
            height: 200,
            paths: [{ points: [{ x: 100, y: 100, width: 4 }], color: '#000000' }],
          },
        },
      ],
    });
    const loaded = await PDFDocument.load(result.bytes);
    const stream = streamText(loaded, 0);
    const toks = tokens(stream);
    expect(toks).toContain('f');
    expect(toks).not.toContain('S');

    // Dot centered at (100, 200-100=100) with radius 2.
    const bb = boundingBox(pathCoordinates(stream));
    expect(bb.minX).toBeGreaterThanOrEqual(97.9);
    expect(bb.maxX).toBeLessThanOrEqual(102.1);
    expect(bb.minY).toBeGreaterThanOrEqual(97.9);
    expect(bb.maxY).toBeLessThanOrEqual(102.1);
  });

  it('flips Y correctly in top-left space (portrait page)', async () => {
    // Stroke near the TOP of the overlay (small top-left y) must land near
    // the TOP of the PDF page (large bottom-left y).
    const result = await exportHybridPdf({
      pages: [
        {
          width: 400,
          height: 400,
          strokeOverlay: {
            width: 400,
            height: 400,
            paths: [
              {
                points: [
                  { x: 50, y: 20, width: 2 },
                  { x: 350, y: 20, width: 2 },
                ],
                color: '#000000',
              },
            ],
          },
        },
      ],
    });
    const loaded = await PDFDocument.load(result.bytes);
    const bb = boundingBox(pathCoordinates(streamText(loaded, 0)));
    // y=20 (top-left) → PDF y ≈ 400-20 = 380; half-width 1 → [379, 381].
    expect(bb.minY).toBeGreaterThanOrEqual(378.9);
    expect(bb.maxY).toBeLessThanOrEqual(381.1);
    // x spans 50..350 plus round caps (±1).
    expect(bb.minX).toBeGreaterThanOrEqual(48.9);
    expect(bb.maxX).toBeLessThanOrEqual(351.1);
  });

  it('flips Y correctly for landscape (width > height) rotated page sizes', async () => {
    // A 90°-rotated source page mapped by the caller into an 800x600
    // top-left space; verify placement is correct in that given space.
    const result = await exportHybridPdf({
      pages: [
        {
          width: 800,
          height: 600,
          strokeOverlay: {
            width: 800,
            height: 600,
            paths: [
              {
                points: [
                  { x: 40, y: 30, width: 4 },
                  { x: 760, y: 30, width: 4 },
                ],
                color: '#000000',
              },
            ],
          },
        },
      ],
    });
    const loaded = await PDFDocument.load(result.bytes);
    expect(loaded.getPages()[0].getSize()).toEqual({ width: 800, height: 600 });
    const bb = boundingBox(pathCoordinates(streamText(loaded, 0)));
    // y=30 (top-left) → PDF y ≈ 600-30 = 570; half-width 2 → [568, 572].
    expect(bb.minY).toBeGreaterThanOrEqual(567.9);
    expect(bb.maxY).toBeLessThanOrEqual(572.1);
    expect(bb.minX).toBeGreaterThanOrEqual(37.9);
    expect(bb.maxX).toBeLessThanOrEqual(762.1);
  });

  it('still accepts the legacy constant-width polylines contract at runtime', async () => {
    const legacyOverlay = {
      width: 400,
      height: 400,
      polylines: [
        {
          points: [
            { x: 10, y: 10 },
            { x: 100, y: 80 },
            { x: 200, y: 30 },
          ],
          color: '#ff0000',
          width: 2.5,
          opacity: 0.8,
        },
      ],
    } as unknown as HybridPdfStrokeOverlay;
    const result = await exportHybridPdf({
      pages: [{ width: 400, height: 400, strokeOverlay: legacyOverlay }],
    });
    expect(result.pageCount).toBe(1);
    const loaded = await PDFDocument.load(result.bytes);
    const stream = streamText(loaded, 0);
    const toks = tokens(stream);
    expect(toks).toContain('f'); // filled outline, not stroke lines
    expect(toks).not.toContain('S');
    expect(toks).toContain('gs'); // opacity 0.8 → ExtGState applied
  });
});

// ---------------------------------------------------------------------------
// OCG layer 'Ink Annotations'
// ---------------------------------------------------------------------------

describe('exportHybridPdf — OCG layer', () => {
  it('wraps ink in the toggleable OCG layer (catalog + page + operators)', async () => {
    const result = await exportHybridPdf({
      pages: [
        {
          width: 300,
          height: 300,
          strokeOverlay: {
            width: 300,
            height: 300,
            paths: [
              {
                points: [
                  { x: 20, y: 150, width: 2 },
                  { x: 280, y: 150, width: 2 },
                ],
                color: '#000000',
              },
            ],
          },
        },
      ],
    });
    const loaded = await PDFDocument.load(result.bytes);

    // Catalog: /OCProperties with /OCGs + /D default configuration.
    const catalog = catalogDict(loaded);
    const ocProps = catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict);
    expect(ocProps).toBeDefined();
    const ocgs = ocProps!.lookupMaybe(PDFName.of('OCGs'), PDFArray);
    expect(ocgs!.size()).toBe(1);
    const d = ocProps!.lookupMaybe(PDFName.of('D'), PDFDict);
    expect(d).toBeDefined();
    expect(d!.lookupMaybe(PDFName.of('BaseState'), PDFName)?.decodeText()).toBe(
      'ON'
    );
    const on = d!.lookupMaybe(PDFName.of('ON'), PDFArray);
    expect(on!.size()).toBe(1);
    expect(d!.lookupMaybe(PDFName.of('OFF'), PDFArray)!.size()).toBe(0);
    expect(d!.lookupMaybe(PDFName.of('Order'), PDFArray)!.size()).toBe(1);

    // The OCG itself: /Type /OCG + /Name (Ink Annotations).
    const ocgRef = ocgs!.get(0);
    const ocg = ocgRef instanceof PDFRef ? loaded.context.lookup(ocgRef) : ocgRef;
    expect(ocg).toBeInstanceOf(PDFDict);
    expect((ocg as PDFDict).lookupMaybe(PDFName.of('Type'), PDFName)?.decodeText()).toBe(
      'OCG'
    );
    expect(
      (ocg as PDFDict).lookupMaybe(PDFName.of('Name'), PDFString)?.decodeText()
    ).toBe('Ink Annotations');

    // /ON lists the same OCG.
    const onEntry = on!.get(0);
    const onOcg =
      onEntry instanceof PDFRef ? loaded.context.lookup(onEntry) : onEntry;
    expect(onOcg).toBe(ocg);

    // Page: /Resources /Properties /InkOCG → OCG ref.
    const resources = loaded.getPages()[0].node.Resources();
    const props = resources?.lookupMaybe(PDFName.of('Properties'), PDFDict);
    expect(props).toBeDefined();
    const inkPropValue = props!.get(PDFName.of('InkOCG'));
    expect(inkPropValue).toBeInstanceOf(PDFRef);
    expect(loaded.context.lookup(inkPropValue as PDFRef)).toBe(ocg);

    // Operators: /OC /InkOCG BDC … EMC around the ink.
    const stream = streamText(loaded, 0);
    expect(stream).toContain('/OC /InkOCG BDC');
    const toks = tokens(stream);
    const bdcIdx = toks.indexOf('BDC');
    const lastFillIdx = toks.lastIndexOf('f');
    const emcIdx = toks.lastIndexOf('EMC');
    expect(bdcIdx).toBeGreaterThanOrEqual(0);
    expect(lastFillIdx).toBeGreaterThan(bdcIdx);
    expect(emcIdx).toBeGreaterThan(lastFillIdx);
  });

  it('emits no OCG structures when inkOcg is false', async () => {
    const result = await exportHybridPdf(
      {
        pages: [
          {
            width: 300,
            height: 300,
            strokeOverlay: {
              width: 300,
              height: 300,
              paths: [
                {
                  points: [
                    { x: 20, y: 150, width: 2 },
                    { x: 280, y: 150, width: 2 },
                  ],
                  color: '#000000',
                },
              ],
            },
          },
        ],
      },
      { inkOcg: false }
    );
    const loaded = await PDFDocument.load(result.bytes);
    const catalog = catalogDict(loaded);
    expect(catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict)).toBeUndefined();
    const resources = loaded.getPages()[0].node.Resources();
    expect(resources?.lookupMaybe(PDFName.of('Properties'), PDFDict)).toBeUndefined();
    const stream = streamText(loaded, 0);
    expect(stream).not.toContain('BDC');
    expect(stream).not.toContain('EMC');
    expect(tokens(stream)).toContain('f'); // ink still drawn
  });

  it('gives highlighter multiply paths an ExtGState (/BM /Multiply + /ca)', async () => {
    const result = await exportHybridPdf({
      pages: [
        {
          width: 300,
          height: 300,
          strokeOverlay: {
            width: 300,
            height: 300,
            paths: [
              {
                points: [
                  { x: 20, y: 150, width: 12 },
                  { x: 280, y: 150, width: 12 },
                ],
                color: '#ffff00',
                opacity: 0.5,
                blend: 'multiply',
              },
            ],
          },
        },
      ],
    });
    const loaded = await PDFDocument.load(result.bytes);
    const resources = loaded.getPages()[0].node.Resources();
    const extGState = resources?.lookupMaybe(PDFName.of('ExtGState'), PDFDict);
    expect(extGState).toBeDefined();

    let foundMultiply = false;
    for (const [, value] of extGState!.entries()) {
      const dict = value instanceof PDFRef ? loaded.context.lookup(value) : value;
      if (
        dict instanceof PDFDict &&
        dict.lookupMaybe(PDFName.of('BM'), PDFName)?.decodeText() === 'Multiply'
      ) {
        expect(dict.lookupMaybe(PDFName.of('ca'), PDFNumber)?.asNumber()).toBeCloseTo(
          0.5
        );
        foundMultiply = true;
      }
    }
    expect(foundMultiply).toBe(true);

    // The gs operator is applied around the path inside the OCG.
    const toks = tokens(streamText(loaded, 0));
    expect(toks).toContain('gs');
    expect(toks.indexOf('BDC')).toBeLessThan(toks.indexOf('gs'));
    expect(toks.lastIndexOf('gs')).toBeLessThan(toks.lastIndexOf('EMC'));
  });
});

// ---------------------------------------------------------------------------
// Mixed & blank notebooks / raster fallback
// ---------------------------------------------------------------------------

describe('exportHybridPdf — mixed & blank notebooks', () => {
  it('embeds 0 ink paths and 0 XObject images on un-inked PDF pages', async () => {
    // Text-only source: no fill operators in the original content, so any
    // 'f'/'Do'/BDC in the export would come from ink.
    const sourceBytes = await makeSourcePdf(420, 640, { text: true, rect: false });
    const result = await exportHybridPdf({
      pages: [{ source: { bytes: sourceBytes, pageIndex: 0 } }],
    });
    expect(result.pageCount).toBe(1);

    const loaded = await PDFDocument.load(result.bytes);
    const resources = loaded.getPages()[0].node.Resources();
    const xobj = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    expect(xobj == null || xobj.keys().length === 0).toBe(true);
    expect(resources?.lookupMaybe(PDFName.of('Properties'), PDFDict)).toBeUndefined();

    const toks = tokens(streamText(loaded, 0));
    expect(toks).not.toContain('BDC');
    expect(toks).not.toContain('EMC');
    expect(toks).not.toContain('Do');
    expect(toks).not.toContain('f'); // no fill operators added (text-only source)
    expect(toks).toContain('BT'); // original text content preserved
  });

  it('embeds 0 raster PNGs on a vector-only page', async () => {
    const result = await exportHybridPdf({
      pages: [{ width: 300, height: 300, strokeOverlay: sampleStroke(300, 300) }],
    });
    const loaded = await PDFDocument.load(result.bytes);
    const resources = loaded.getPages()[0].node.Resources();
    const xobj = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    expect(xobj == null || xobj.keys().length === 0).toBe(true);
    const toks = tokens(streamText(loaded, 0));
    expect(toks).not.toContain('Do');
    expect(toks).toContain('f');
  });

  it('embeds the raster fallback PNG inside the OCG (XObject + Do between BDC/EMC)', async () => {
    const result = await exportHybridPdf({
      pages: [{ width: 200, height: 200, overlayPng: PNG_1X1 }],
    });
    expect(result.pageCount).toBe(1);

    const loaded = await PDFDocument.load(result.bytes);
    const resources = loaded.getPages()[0].node.Resources();
    const xobj = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    expect(xobj).toBeDefined();
    expect(xobj!.keys().length).toBe(1); // exactly one image XObject

    const stream = streamText(loaded, 0);
    expect(stream).toContain('/OC /InkOCG BDC');
    const toks = tokens(stream);
    expect(toks).toContain('Do');
    expect(toks.indexOf('BDC')).toBeLessThan(toks.indexOf('Do'));
    expect(toks.indexOf('Do')).toBeLessThan(toks.lastIndexOf('EMC'));
    expect(toks).not.toContain('f'); // no vector paths on a raster-only page
  });

  it('rasterFallback forces the raster path (vector outlines skipped)', async () => {
    const result = await exportHybridPdf({
      pages: [
        {
          width: 100,
          height: 100,
          rasterFallback: true,
          overlayPng: PNG_1X1,
          strokeOverlay: {
            width: 100,
            height: 100,
            paths: [
              {
                points: [
                  { x: 0, y: 0, width: 1 },
                  { x: 50, y: 50, width: 1 },
                ],
                color: '#000000',
              },
            ],
          },
        },
      ],
    });
    expect(result.pageCount).toBe(1);
    const loaded = await PDFDocument.load(result.bytes);
    const stream = streamText(loaded, 0);
    const toks = tokens(stream);
    expect(toks).toContain('Do'); // raster drawn
    expect(toks).not.toContain('f'); // vector skipped
    expect(stream).toContain('/OC /InkOCG BDC'); // raster inside the OCG
  });
});

// ---------------------------------------------------------------------------
// Sequential processing + cancellation + progress
// ---------------------------------------------------------------------------

describe('exportHybridPdf — sequential processing & cancellation', () => {
  it('calls onProgress(done, total) after each page', async () => {
    const progress: Array<[number, number]> = [];
    await exportHybridPdf(
      {
        pages: [
          { width: 50, height: 50 },
          { width: 50, height: 50 },
          { width: 50, height: 50 },
        ],
      },
      { onProgress: (done, total) => progress.push([done, total]) }
    );
    expect(progress).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it('cancels between pages via AbortSignal (page 1 processed, then abort)', async () => {
    const controller = new AbortController();
    const progress: Array<[number, number]> = [];
    let caught: unknown = null;
    try {
      await exportHybridPdf(
        {
          pages: [
            { width: 100, height: 100 },
            { width: 100, height: 100 },
            { width: 100, height: 100 },
          ],
        },
        {
          abortSignal: controller.signal,
          onProgress: (done, total) => {
            progress.push([done, total]);
            if (done === 1) controller.abort();
          },
        }
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HybridPdfExportAbortError);
    expect((caught as HybridPdfExportAbortError).pagesCompleted).toBe(1);
    expect((caught as HybridPdfExportAbortError).total).toBe(3);
    expect(progress).toEqual([[1, 3]]);
  });

  it('a pre-aborted signal throws before any page is processed', async () => {
    const controller = new AbortController();
    controller.abort();
    let caught: unknown = null;
    try {
      await exportHybridPdf({ pages: [{}, {}] }, { abortSignal: controller.signal });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HybridPdfExportAbortError);
    expect((caught as HybridPdfExportAbortError).pagesCompleted).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Notebook wiring seam
// ---------------------------------------------------------------------------

describe('notebook wiring seam', () => {
  const rasterLayer: LayerItem = {
    id: 'l1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };

  function makeNotebook(): NotebookDocumentMeta {
    return {
      format: 'noteink-v1',
      schema_version: 1,
      name: 'Lecture Notes',
      pages: [
        { id: 'p1', dimensions: { width: 595, height: 842, dpi: 72 }, ink: 'layers/p1.json' },
        { id: 'p2', dimensions: { width: 595, height: 842, dpi: 72 }, ink: 'layers/p2.json', template: 'ruled' },
      ],
      sources: [
        {
          id: 'src-abc',
          kind: 'pdf',
          path: 'sources/pdf/src-abc.pdf',
          embed_mode: 'full',
          pageCount: 2,
        },
      ],
      activePageIndex: 0,
    };
  }

  it('maps opaque full-page PdfLinked layers to embedded source pages', async () => {
    const sourceBytes = await makeSourcePdf(595, 842);
    const provider: PdfSourceProvider = {
      hasSource: (id) => id === 'src-abc',
      getSourceBytes: async (id) => (id === 'src-abc' ? sourceBytes : null),
    };
    const layersByPage: LayerItem[][] = [
      [
        {
          id: 'pdf-1',
          name: 'PDF Page 1',
          type: 'pdf-linked',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: true,
          parentId: null,
          pdfLinked: {
            sourceId: 'src-abc',
            pageIndex: 0,
            cropRect: null,
            renderBg: 'opaque',
          },
        },
        rasterLayer,
      ],
      [rasterLayer], // ink-only page
    ];

    const input = await buildNotebookHybridPdfInput(makeNotebook(), layersByPage, {
      sourceProvider: provider,
    });
    expect(input.title).toBe('Lecture Notes');
    expect(input.pages).toHaveLength(2);
    expect(input.pages[0].source).toEqual({ bytes: sourceBytes, pageIndex: 0 });
    expect(input.pages[1].source).toBeNull();

    const result = await exportNotebookHybridPdf(makeNotebook(), layersByPage, {
      sourceProvider: provider,
    });
    expect(result.pageCount).toBe(2);
    expect(result.fallbackPageIndices).toEqual([]);
  });

  it('ignores transparent/cropped PdfLinked layers for the background embed', async () => {
    const sourceBytes = await makeSourcePdf();
    const provider: PdfSourceProvider = {
      hasSource: () => true,
      getSourceBytes: async () => sourceBytes,
    };
    const snippetLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-2',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-abc',
        pageIndex: 1,
        cropRect: [10, 10, 100, 100],
        renderBg: 'transparent',
      },
    };
    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[snippetLayer], []], {
      sourceProvider: provider,
    });
    expect(input.pages[0].source).toBeNull();
  });

  it('tolerates a missing source provider (ink-only export)', async () => {
    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[], []], {});
    expect(input.pages.every((p) => p.source === null)).toBe(true);
    const result = await exportHybridPdf(input);
    expect(result.pageCount).toBe(2);
  });

  it('exports a blank-only notebook as a valid multi-page vector PDF', async () => {
    const overlay: HybridPdfStrokeOverlay = {
      width: 595,
      height: 842,
      paths: [
        {
          points: [
            { x: 50, y: 100, width: 2 },
            { x: 300, y: 200, width: 5 },
            { x: 500, y: 150, width: 1.5 },
          ],
          color: '#1a73e8',
        },
      ],
    };
    const result = await exportNotebookHybridPdf(makeNotebook(), [[], []], {
      computePageStrokeOverlay: async () => overlay,
    });
    expect(result.pageCount).toBe(2);
    expect(result.fallbackPageIndices).toEqual([]);

    const loaded = await PDFDocument.load(result.bytes);
    expect(loaded.getPageCount()).toBe(2);
    for (let i = 0; i < 2; i++) {
      expect(loaded.getPages()[i].getSize()).toEqual({ width: 595, height: 842 });
      const stream = streamText(loaded, i);
      const toks = tokens(stream);
      expect(toks).toContain('f'); // vector ink drawn
      expect(stream).toContain('/OC /InkOCG BDC');
      expect(toks).toContain('EMC');
    }
  });
});

// ---------------------------------------------------------------------------
// TASK-214 — OPFS PdfSourceProvider wiring
// ---------------------------------------------------------------------------

describe('TASK-214 — OPFS PdfSourceProvider wiring', () => {
  const rasterLayer: LayerItem = {
    id: 'l1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };

  function makeNotebook(): NotebookDocumentMeta {
    return {
      format: 'noteink-v1',
      schema_version: 1,
      name: 'OPFS Export',
      pages: [
        { id: 'p1', dimensions: { width: 595, height: 842, dpi: 72 }, ink: 'layers/p1.json' },
      ],
      sources: [
        {
          id: 'src-opfs',
          kind: 'pdf',
          path: 'sources/pdf/src-opfs.pdf',
          embed_mode: 'full',
          pageCount: 1,
        },
      ],
      activePageIndex: 0,
    };
  }

  it('createOpfsPdfSourceProvider reads real bytes through the storage helper', async () => {
    const sourceBytes = await makeSourcePdf(595, 842);
    const readCalls: string[] = [];
    // Fake of webDocumentStorage.readPdfSourceBytes: records the sourceId and
    // returns the stored bytes (null for unknown sources, like the real one).
    const fakeReader = async (sourceId: string): Promise<Uint8Array | null> => {
      readCalls.push(sourceId);
      return sourceId === 'src-opfs' ? sourceBytes : null;
    };
    const provider = createOpfsPdfSourceProvider(fakeReader);

    const pdfLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-1',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-opfs',
        pageIndex: 0,
        cropRect: null,
        renderBg: 'opaque',
      },
    };

    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[pdfLayer]], {
      sourceProvider: provider,
    });

    // The provider asked the storage helper for the exact sourceId.
    expect(readCalls).toEqual(['src-opfs']);
    // The page now embeds the real source bytes.
    expect(input.pages[0].source).not.toBeNull();
    expect(Array.from(input.pages[0].source!.bytes)).toEqual(Array.from(sourceBytes));
    expect(input.pages[0].source!.pageIndex).toBe(0);
  });

  it('unknown sources resolve to null → blank-page fallback (no crash)', async () => {
    const provider = createOpfsPdfSourceProvider(async () => null);
    const pdfLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-missing',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-gone',
        pageIndex: 0,
        cropRect: null,
        renderBg: 'opaque',
      },
    };
    const input = await buildNotebookHybridPdfInput(makeNotebook(), [[pdfLayer]], {
      sourceProvider: provider,
    });
    expect(input.pages[0].source).toBeNull();
  });

  it('exportNotebookHybridPdf with the OPFS provider returns valid PDF bytes', async () => {
    const sourceBytes = await makeSourcePdf(595, 842);
    const provider = createOpfsPdfSourceProvider(async (sourceId) =>
      sourceId === 'src-opfs' ? sourceBytes : null
    );
    const pdfLayer: LayerItem = {
      ...rasterLayer,
      id: 'pdf-1',
      type: 'pdf-linked',
      pdfLinked: {
        sourceId: 'src-opfs',
        pageIndex: 0,
        cropRect: null,
        renderBg: 'opaque',
      },
    };
    const result = await exportNotebookHybridPdf(makeNotebook(), [[pdfLayer]], {
      sourceProvider: provider,
    });
    expect(result.pageCount).toBe(1);
    expect(result.fallbackPageIndices).toEqual([]);
    // Valid PDF: starts with the %PDF magic header.
    const header = String.fromCharCode(...Array.from(result.bytes.slice(0, 5)));
    expect(header).toBe('%PDF-');
    expect(result.bytes.byteLength).toBeGreaterThan(0);
  });
});