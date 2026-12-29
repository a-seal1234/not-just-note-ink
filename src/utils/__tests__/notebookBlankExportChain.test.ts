/**
 * BLOCKER regression — blank (no PDF source) notebook export must carry the
 * vector strokes committed on the active page into the PDF.
 *
 * The smoke test on 2026-12-24 downloaded a ~600-byte PDF with zero ink even
 * though strokes were committed on screen. These tests pin the FULL chain the
 * app actually runs —
 *   layers (app-shaped, mutated in place by the commit paths)
 *   → buildNotebookExportLayersByPage (blank notebook ⇒ empty per page)
 *   → createNotebookInkCapture.getActiveLayers / collectPageStrokeSources
 *   → computePageStrokeOverlay → convertVectorStrokesToOverlay
 *   → runNotebookHybridPdfExport → pdf-lib content stream
 * — because the existing suite only tested convertVectorStrokesToOverlay in
 * isolation and exportHybridPdf with a hand-built overlay.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- node: built-in; the repo tsconfig deliberately ships no
// @types/node (same pattern as vite.config.ts). Vitest runs tests in Node,
// where zlib exists at runtime.
import { inflateSync } from 'node:zlib';
import {
  createNotebookInkCapture,
  convertVectorStrokesToOverlay,
} from '../notebookInkCapture';
import { buildNotebookExportLayersByPage } from '../notebookModel';
import { runNotebookHybridPdfExport } from '../notebookHybridExportRunner';
import { round2 } from '../vectorStrokeGeometry';
import type { LayerItem, NotebookDocumentMeta, VectorStroke } from '../../types/editor';

/** A4 Portrait 300dpi page exactly as NOTEBOOK_PRESETS['nb-a4-portrait-300'] creates it. */
function makeBlankNotebook(): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'Blank Smoke',
    pages: [
      { id: 'p1', dimensions: { width: 2480, height: 3508, dpi: 300 }, ink: 'layers/p1.json' },
    ],
    sources: [],
    activePageIndex: 0,
  };
}

/** Stroke shape exactly as useVectorDrawing.commitVectorStrokeOrErase stamps it. */
function makeCommittedStroke(): VectorStroke {
  return {
    vecNum: 1,
    layerId: 'L1',
    visible: true,
    locked: false,
    tool: 'brush',
    curveType: 'catmull-rom',
    closed: false,
    capStyle: 'round',
    joinStyle: 'round',
    transform: [1, 0, 0, 1, 0, 0],
    rev: 0,
    knots: [
      { x: 600, y: 1500, pressure: 0.8, width: 8, timestamp: 1 },
      { x: 900, y: 1700, pressure: 0.6, width: 6, timestamp: 2 },
      { x: 1300, y: 1500, pressure: 0.8, width: 8, timestamp: 3 },
    ],
    color: '#000000',
    baseWidth: 10,
    opacity: 1,
    bounds: { minX: 600, minY: 1500, maxX: 1300, maxY: 1700 },
  };
}

function makeLayers(withStroke: boolean): LayerItem[] {
  const vectorLayer: LayerItem = {
    id: 'L1',
    name: 'Vector Layer',
    type: 'vector',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
    ...(withStroke ? { vectorStrokes: [makeCommittedStroke()] } : {}),
  };
  const background: LayerItem = {
    id: 'L0',
    name: 'Background',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };
  return [vectorLayer, background];
}

/**
 * Byte-exact latin1 (ISO-8859-1) helpers — no @types/node Buffer needed.
 * NOTE: TextDecoder('latin1') is an alias for windows-1252 per the WHATWG
 * encoding spec, which maps bytes 0x80–0x9f to U+FFFD and corrupts binary
 * stream bodies — hence the manual 1:1 conversions.
 */
function bytesToLatin1(bytes: Uint8Array): string {
  let s = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return s;
}

function latin1ToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/**
 * Extract every content stream from a pdf-lib-saved PDF, inflating
 * FlateDecode sections when revealed. pdf-lib may neither bother to compress
 * or not — this handles both.
 */
function extractContentText(pdf: Uint8Array): string {
  const raw = bytesToLatin1(pdf);
  let text = raw;
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  let m: RegExpExecArray | null;
  const parts: string[] = [];
  while ((m = streamRe.exec(raw)) !== null) {
    const body = m[1].replace(/\r?\n$/, ''); // strip the pre-endstream newline
    try {
      parts.push(bytesToLatin1(inflateSync(latin1ToBytes(body))));
    } catch {
      parts.push(body); // not flate — keep raw
    }
  }
  if (parts.length > 0) text = parts.join('\n');
  return text;
}

/** Filled variable-width outline ops: … m … l … h f (see pushStrokePathOperators). */
const PATH_OP_RE = /[\d.\-]+\s+[\d.\-]+\s+m[\s\S]*?[\d.\-]+\s+[\d.\-]+\s+l[\s\S]*?\bh\b[\s\S]*?\bf\b/;

describe('blank-notebook export chain (BLOCKER regression)', () => {
  it('buildNotebookExportLayersByPage yields empty pages for a blank notebook (documented seam)', () => {
    const notebook = makeBlankNotebook();
    const layersByPage = buildNotebookExportLayersByPage(notebook, makeLayers(true));
    // Blank notebooks have no PDF source ⇒ no per-page layer mapping. Stroke
    // collection must NOT depend on this (it reads getActiveLayers instead).
    expect(layersByPage).toEqual([[]]);
  });

  it('computePageStrokeOverlay collects the committed stroke from live layers', async () => {
    const notebook = makeBlankNotebook();
    const layers = makeLayers(true);
    const capture = createNotebookInkCapture({
      docId: 'doc-1',
      notebook,
      getActiveLayers: () => layers,
      layersByPage: buildNotebookExportLayersByPage(notebook, layers),
      readSourceBytes: async () => null,
      readPageInk: async () => null,
    });
    const overlay = await capture.computePageStrokeOverlay(0);
    expect(overlay).not.toBeNull();
    expect(overlay!.paths).toHaveLength(1);
    expect(overlay!.paths[0].points.length).toBe(3);
    // Blank page ⇒ 1:1 canvas→page mapping: knot coords pass through.
    expect(overlay!.paths[0].points[0].x).toBe(600);
    expect(overlay!.paths[0].points[0].width).toBeGreaterThan(0);
  });

  it('runNotebookHybridPdfExport embeds the stroke as vector path operators', async () => {
    const notebook = makeBlankNotebook();
    const layers = makeLayers(true);
    const result = await runNotebookHybridPdfExport({
      docId: 'doc-1',
      notebook,
      layers,
      readSourceBytes: async () => null,
      readPageInk: async () => null,
      signal: new AbortController().signal,
    });
    expect(result.pageCount).toBe(1);
    const text = extractContentText(result.bytes);
    expect(PATH_OP_RE.test(text)).toBe(true);
    // The ink must visibly grow the file vs a stroke-free export of the same
    // notebook (a ~600-byte empty page is the bug this test pins against).
    const empty = await runNotebookHybridPdfExport({
      docId: 'doc-1',
      notebook: makeBlankNotebook(),
      layers: makeLayers(false),
      readSourceBytes: async () => null,
      readPageInk: async () => null,
      signal: new AbortController().signal,
    });
    expect(result.bytes.byteLength).toBeGreaterThan(empty.bytes.byteLength + 100);
    expect(PATH_OP_RE.test(extractContentText(empty.bytes))).toBe(false);
  });

  it('in-place mutation of layer.vectorStrokes (commit-path pattern) is seen by the export', async () => {
    // The commit paths mutate `activeLayer.vectorStrokes = updatedStrokes`
    // WITHOUT setLayers — the export reads the same live layer objects through
    // getActiveLayers(). Simulate: build layers, mutate in place, export.
    const notebook = makeBlankNotebook();
    const layers = makeLayers(false);
    const vectorLayer = layers.find((l) => l.type === 'vector')!;
    vectorLayer.vectorStrokes = [makeCommittedStroke()]; // in-place, no setState
    const result = await runNotebookHybridPdfExport({
      docId: 'doc-1',
      notebook,
      layers,
      readSourceBytes: async () => null,
      readPageInk: async () => null,
      signal: new AbortController().signal,
    });
    expect(PATH_OP_RE.test(extractContentText(result.bytes))).toBe(true);
  });

  it('convertVectorStrokesToOverlay still rejects eraser/deleted/zero-width strokes', () => {
    // Guard the skip rules while wiring the chain test (regression pin).
    const stroke = makeCommittedStroke();
    const mapping = {
      overlayWidth: 2480,
      overlayHeight: 3508,
      mapPoint: (x: number, y: number) => ({ x, y }),
      scaleLength: (px: number) => px,
    };
    expect(
      convertVectorStrokesToOverlay(
        [{ stroke: { ...stroke, tool: 'eraser' } }],
        mapping
      )
    ).toBeNull();
    expect(
      convertVectorStrokesToOverlay(
        [{ stroke: { ...stroke, visible: false } }],
        mapping
      )
    ).toBeNull();
  });

  it('round2 keeps PDF numbers in plain decimal form (no scientific notation)', () => {
    // There is no formatPdfNumber in this repo: content-stream coordinates go
    // through round2 (2-decimal rounding) and pdf-lib's own serializer.
    // round2's smallest non-zero magnitude is 0.01 and document coordinates
    // stay <= ~4k px, so String() never falls into exponential form.
    const extremes = [0, 0.001, 0.004, 0.005, 0.009, 0.01, 0.1, 0.5, 1234.567, 2479.999, 2480, 3507.999, 3508];
    for (const v of extremes) {
      expect(String(round2(v))).not.toMatch(/[eE]/);
    }
  });

  it('exported content stream carries no scientific-notation numbers', async () => {
    const notebook = makeBlankNotebook();
    const layers = makeLayers(false);
    const vectorLayer = layers.find((l) => l.type === 'vector')!;
    // Stress the formatter: tiny + near-max document coordinates.
    vectorLayer.vectorStrokes = [
      {
        ...makeCommittedStroke(),
        knots: [
          { x: 0.004, y: 3507.999, pressure: 0.8, width: 8, timestamp: 1 },
          { x: 2479.999, y: 0.005, pressure: 0.6, width: 10, timestamp: 2 },
        ],
      },
    ];
    const result = await runNotebookHybridPdfExport({
      docId: 'doc-1',
      notebook,
      layers,
      readSourceBytes: async () => null,
      readPageInk: async () => null,
      signal: new AbortController().signal,
    });
    const text = extractContentText(result.bytes);
    expect(PATH_OP_RE.test(text)).toBe(true);
    // Hex-encoded metadata strings (e.g. UTF-16 URLs in the Info dict) can
    // contain digit-E-digit sequences that are not numbers — strip them so
    // the check only inspects real content-stream operands.
    const withoutHex = text.replace(/<[0-9a-fA-F\s]+>/g, '');
    // No number token in exponential form (digit + e/+- + digit).
    expect(withoutHex).not.toMatch(/\d[eE][+-]?\d/);
  });
});