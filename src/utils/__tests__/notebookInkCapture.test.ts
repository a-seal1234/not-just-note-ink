/**
 * INK-NB-VEC — notebookInkCapture unit tests (node env; repo convention: no
 * jsdom). Covers:
 *  - canvas/document → PDF mapping incl. CropBox + /Rotate 0/90/180/270
 *    (fixture geometries + the pdfCoordinates fit pattern);
 *  - vectorStrokes → overlay shape (per-point widths from pressure, multiply
 *    for highlighter, RAW samples unsmoothed);
 *  - raster capture: early-null for vector-only pages, sequential ordering,
 *    buffer-release behavior (mocked backend; no retained refs / 1-at-a-time).
 */
import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
  buildNotebookCanvasToPdfMapping,
  convertVectorStrokesToOverlay,
  createNotebookInkCapture,
  pageHasRasterInk,
  WEB_CAPTURE_LIMITATIONS,
} from '../notebookInkCapture';
import type { NotebookInkRasterBackend } from '../notebookInkCapture';
import type { LayerItem, NotebookDocumentMeta, VectorStroke } from '../../types/editor';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeStroke(overrides: Partial<VectorStroke> = {}): VectorStroke {
  return {
    vecNum: 1,
    layerId: 'layer-1',
    visible: true,
    locked: false,
    tool: 'pen',
    curveType: 'catmull-rom',
    closed: false,
    capStyle: 'round',
    joinStyle: 'round',
    transform: [1, 0, 0, 1, 0, 0],
    rev: 0,
    knots: [
      { x: 10, y: 10, pressure: 1, width: 4, timestamp: 0 },
      { x: 20, y: 20, pressure: 1, width: 4, timestamp: 1 },
    ],
    color: '#ff0000',
    baseWidth: 4,
    opacity: 1,
    bounds: { minX: 10, minY: 10, maxX: 20, maxY: 20 },
    ...overrides,
  };
}

function makeLayer(overrides: Partial<LayerItem> = {}): LayerItem {
  return {
    id: 'layer-1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
    ...overrides,
  };
}

function makeNotebook(overrides: Partial<NotebookDocumentMeta> = {}): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'Test Notebook',
    pages: [{ id: 'p1', dimensions: { width: 600, height: 400 }, ink: 'layers/p1.json' }],
    sources: [],
    activePageIndex: 0,
    ...overrides,
  };
}

/** Build a minimal `.ink` v2 ZIP whose manifest.json carries the given layers. */
function makeInkZip(layers: unknown[]): Uint8Array {
  return zipSync({ 'manifest.json': strToU8(JSON.stringify({ layers })) });
}

// ---------------------------------------------------------------------------
// canvas/document → PDF mapping (CropBox + /Rotate)
// ---------------------------------------------------------------------------

describe('buildNotebookCanvasToPdfMapping', () => {
  it('maps blank pages 1:1 (canvas px used as points)', () => {
    const mapping = buildNotebookCanvasToPdfMapping({
      docWidth: 600,
      docHeight: 400,
      pageWidthPt: null,
      pageHeightPt: null,
      rotation: 0,
      cropRect: null,
    });
    expect(mapping.overlayWidth).toBe(600);
    expect(mapping.overlayHeight).toBe(400);
    expect(mapping.mapPoint(123, 45)).toEqual({ x: 123, y: 45 });
    expect(mapping.scaleLength(10)).toBe(10);
  });

  it('maps rotation 0 with a CropBox (crop-aware offset + uniform scale)', () => {
    // Source 600x400pt; canvas fits the crop [100,50,200,150] at 2x → 0.5 pt/px.
    const mapping = buildNotebookCanvasToPdfMapping({
      docWidth: 400,
      docHeight: 300,
      pageWidthPt: 600,
      pageHeightPt: 400,
      rotation: 0,
      cropRect: [100, 50, 200, 150],
    });
    expect(mapping.overlayWidth).toBe(600); // unrotated MediaBox width
    expect(mapping.overlayHeight).toBe(400);
    expect(mapping.mapPoint(0, 0)).toEqual({ x: 100, y: 50 }); // crop top-left
    expect(mapping.mapPoint(400, 300)).toEqual({ x: 300, y: 200 }); // crop bottom-right
    expect(mapping.scaleLength(10)).toBe(5);
  });

  it('inverse-rotates /Rotate 90 (CW) displayed → unrotated space', () => {
    // Source 600x400pt landscape, /Rotate 90 → displayed 400x600. Canvas 400x600
    // fits 1:1. Corner expectations derived from the rotation geometry (a CW
    // rotation moves the unrotated BL corner to the displayed TL, etc.).
    const mapping = buildNotebookCanvasToPdfMapping({
      docWidth: 400,
      docHeight: 600,
      pageWidthPt: 600,
      pageHeightPt: 400,
      rotation: 90,
      cropRect: null,
    });
    expect(mapping.overlayWidth).toBe(600); // unrotated MediaBox width
    expect(mapping.overlayHeight).toBe(400);
    expect(mapping.mapPoint(0, 0)).toEqual({ x: 0, y: 400 }); // disp TL → unrot BL
    expect(mapping.mapPoint(400, 0)).toEqual({ x: 0, y: 0 }); // disp TR → unrot TL
    expect(mapping.mapPoint(0, 600)).toEqual({ x: 600, y: 400 }); // disp BL → unrot BR
    expect(mapping.mapPoint(400, 600)).toEqual({ x: 600, y: 0 }); // disp BR → unrot TR
  });

  it('inverse-rotates /Rotate 180', () => {
    const mapping = buildNotebookCanvasToPdfMapping({
      docWidth: 600,
      docHeight: 400,
      pageWidthPt: 600,
      pageHeightPt: 400,
      rotation: 180,
      cropRect: null,
    });
    expect(mapping.mapPoint(0, 0)).toEqual({ x: 600, y: 400 }); // TL → BR
    expect(mapping.mapPoint(600, 400)).toEqual({ x: 0, y: 0 }); // BR → TL
  });

  it('inverse-rotates /Rotate 270 (CCW)', () => {
    // Source 600x400, /Rotate 270 → displayed 400x600.
    const mapping = buildNotebookCanvasToPdfMapping({
      docWidth: 400,
      docHeight: 600,
      pageWidthPt: 600,
      pageHeightPt: 400,
      rotation: 270,
      cropRect: null,
    });
    expect(mapping.mapPoint(0, 0)).toEqual({ x: 600, y: 0 }); // disp TL → unrot TR
    expect(mapping.mapPoint(0, 600)).toEqual({ x: 0, y: 0 }); // disp BL → unrot TL
  });

  it('scales lengths uniformly with the fit (pt per px)', () => {
    // Embedded 100x100pt page fitted into a 50x50 canvas → 2 pt/px.
    const mapping = buildNotebookCanvasToPdfMapping({
      docWidth: 50,
      docHeight: 50,
      pageWidthPt: 100,
      pageHeightPt: 100,
      rotation: 0,
      cropRect: null,
    });
    expect(mapping.scaleLength(4)).toBe(8);
    expect(mapping.scaleLength(0)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// vectorStrokes → overlay shape
// ---------------------------------------------------------------------------

describe('convertVectorStrokesToOverlay', () => {
  const identity = buildNotebookCanvasToPdfMapping({
    docWidth: 100,
    docHeight: 100,
    pageWidthPt: null,
    pageHeightPt: null,
    rotation: 0,
    cropRect: null,
  });

  it('passes RAW dense samples through (no smoothing / resampling)', () => {
    const knots = Array.from({ length: 7 }, (_, i) => ({
      x: i * 10,
      y: i * 5,
      pressure: 1,
      width: 3,
      timestamp: i,
    }));
    const overlay = convertVectorStrokesToOverlay(
      [{ stroke: makeStroke({ knots }), layerBlendMode: 'normal' }],
      identity
    );
    expect(overlay).not.toBeNull();
    expect(overlay!.paths).toHaveLength(1);
    expect(overlay!.paths[0].points).toHaveLength(7); // 1:1 with input knots
  });

  it('derives per-point width from knot width, scaled to PDF points', () => {
    const mapping = buildNotebookCanvasToPdfMapping({
      docWidth: 50,
      docHeight: 50,
      pageWidthPt: 100,
      pageHeightPt: 100,
      rotation: 0,
      cropRect: null,
    });
    const stroke = makeStroke({
      baseWidth: 5,
      knots: [
        { x: 10, y: 10, pressure: 1, width: 4, timestamp: 0 }, // width=4 → 8pt
        { x: 20, y: 20, pressure: 0.5, width: 0, timestamp: 1 }, // fallback 5*0.5=2.5 → 5pt
      ],
    });
    const overlay = convertVectorStrokesToOverlay([{ stroke, layerBlendMode: 'normal' }], mapping);
    const pts = overlay!.paths[0].points;
    expect(pts[0].width).toBeCloseTo(8, 5);
    expect(pts[1].width).toBeCloseTo(5, 5);
  });

  it('marks blend multiply for a highlighter-style (multiply) layer', () => {
    const overlay = convertVectorStrokesToOverlay(
      [{ stroke: makeStroke(), layerBlendMode: 'multiply' }],
      identity
    );
    expect(overlay!.paths[0].blend).toBe('multiply');
  });

  it('omits blend for normal layers and clamps opacity', () => {
    const overlay = convertVectorStrokesToOverlay(
      [{ stroke: makeStroke({ opacity: 1.7 }), layerBlendMode: 'normal' }],
      identity
    );
    expect(overlay!.paths[0].blend).toBeUndefined();
    expect(overlay!.paths[0].opacity).toBe(1);
  });

  it('skips deleted, eraser, empty-knot, and zero-width strokes', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        { stroke: makeStroke({ vecNum: 1, visible: false }), layerBlendMode: 'normal' },
        { stroke: makeStroke({ vecNum: 2, tool: 'eraser' }), layerBlendMode: 'normal' },
        { stroke: makeStroke({ vecNum: 3, knots: [] }), layerBlendMode: 'normal' },
        {
          stroke: makeStroke({
            vecNum: 4,
            baseWidth: 0,
            knots: [{ x: 0, y: 0, pressure: 1, width: 0, timestamp: 0 }],
          }),
          layerBlendMode: 'normal',
        },
      ],
      identity
    );
    expect(overlay).toBeNull();
  });

  it('keeps valid strokes alongside skipped ones', () => {
    const overlay = convertVectorStrokesToOverlay(
      [
        { stroke: makeStroke({ vecNum: 1, tool: 'eraser' }), layerBlendMode: 'normal' },
        { stroke: makeStroke({ vecNum: 2, color: '#00aa00' }), layerBlendMode: 'normal' },
      ],
      identity
    );
    expect(overlay).not.toBeNull();
    expect(overlay!.paths).toHaveLength(1);
    expect(overlay!.paths[0].color).toBe('#00aa00');
  });
});

// ---------------------------------------------------------------------------
// pageHasRasterInk (presence check)
// ---------------------------------------------------------------------------

describe('pageHasRasterInk', () => {
  it('detects a direct visible raster layer', () => {
    expect(pageHasRasterInk([{ id: 'a', type: 'raster', visible: true }])).toBe(true);
  });
  it('ignores hidden raster layers', () => {
    expect(pageHasRasterInk([{ id: 'a', type: 'raster', visible: false }])).toBe(false);
  });
  it('ignores vector-only pages', () => {
    expect(pageHasRasterInk([{ id: 'a', type: 'vector', visible: true }])).toBe(false);
  });
  it('detects raster inside a visible folder (ancestor visibility)', () => {
    expect(
      pageHasRasterInk([
        { id: 'folder', type: 'folder', visible: true },
        { id: 'r', type: 'raster', visible: true, parentId: 'folder' },
      ])
    ).toBe(true);
  });
  it('ignores raster inside a hidden folder', () => {
    expect(
      pageHasRasterInk([
        { id: 'folder', type: 'folder', visible: false },
        { id: 'r', type: 'raster', visible: true, parentId: 'folder' },
      ])
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// capturePageInkRaster (sequential + buffer release + graceful degradation)
// ---------------------------------------------------------------------------

describe('createNotebookInkCapture — capturePageInkRaster', () => {
  function setup(opts: { layers?: LayerItem[]; backend?: NotebookInkRasterBackend | null } = {}) {
    const layers = opts.layers ?? [makeLayer()];
    const capture = createNotebookInkCapture({
      docId: 'doc-1',
      notebook: makeNotebook(),
      getActiveLayers: () => layers,
      layersByPage: [layers],
      captureRasterBackend: opts.backend ?? null,
    });
    return capture;
  }

  it('returns null immediately for vector-only pages (zero backend calls)', async () => {
    let backendCalls = 0;
    const backend: NotebookInkRasterBackend = {
      capturePageInkRgba: async () => {
        backendCalls += 1;
        return null;
      },
    };
    const capture = setup({
      layers: [makeLayer({ type: 'vector', vectorStrokes: [makeStroke()] })],
      backend,
    });
    const png = await capture.capturePageInkRaster(0);
    expect(png).toBeNull();
    expect(backendCalls).toBe(0); // vector-only → no capture work at all
  });

  it('captures raster pages via the backend and returns PNG bytes', async () => {
    const backend: NotebookInkRasterBackend = {
      capturePageInkRgba: async () => ({
        rgba: new Uint8Array(4 * 2 * 2),
        width: 2,
        height: 2,
      }),
    };
    const capture = setup({ layers: [makeLayer({ type: 'raster' })], backend });
    const png = await capture.capturePageInkRaster(0);
    expect(png).not.toBeNull();
    expect(png!.byteLength).toBeGreaterThan(0);
    // PNG magic bytes \x89PNG
    expect(Array.from(png!.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('runs one page at a time even under overlapping requests', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const backend: NotebookInkRasterBackend = {
      capturePageInkRgba: async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 5));
        concurrent -= 1;
        return { rgba: new Uint8Array(4), width: 1, height: 1 };
      },
    };
    const capture = setup({ layers: [makeLayer({ type: 'raster' })], backend });
    const results = await Promise.all([
      capture.capturePageInkRaster(0),
      capture.capturePageInkRaster(0),
      capture.capturePageInkRaster(0),
    ]);
    expect(maxConcurrent).toBe(1); // serialized — never 2 at once
    expect(results.every((r) => r !== null)).toBe(true);
    expect(capture.__inFlightCaptures()).toBe(0); // all buffers released
  });

  it('releases intermediate buffers between pages (no retained refs)', async () => {
    const backend: NotebookInkRasterBackend = {
      capturePageInkRgba: async () => ({ rgba: new Uint8Array(4), width: 1, height: 1 }),
    };
    const capture = setup({ layers: [makeLayer({ type: 'raster' })], backend });
    await capture.capturePageInkRaster(0);
    expect(capture.__inFlightCaptures()).toBe(0); // released after page 1
    await capture.capturePageInkRaster(0);
    expect(capture.__inFlightCaptures()).toBe(0); // released after page 2
  });

  it('does not cache pixel data across calls (backend invoked per page)', async () => {
    let calls = 0;
    const backend: NotebookInkRasterBackend = {
      capturePageInkRgba: async () => {
        calls += 1;
        return { rgba: new Uint8Array(4), width: 1, height: 1 };
      },
    };
    const capture = setup({ layers: [makeLayer({ type: 'raster' })], backend });
    await capture.capturePageInkRaster(0);
    await capture.capturePageInkRaster(0);
    expect(calls).toBe(2); // no caching of pixel data
  });

  it('records a limitation and returns null when no backend is wired (web default)', async () => {
    const capture = setup({ layers: [makeLayer({ type: 'raster' })], backend: null });
    const png = await capture.capturePageInkRaster(0);
    expect(png).toBeNull();
    const lims = capture.getCaptureLimitations();
    expect(lims).toHaveLength(1);
    expect(lims[0].pageIndex).toBe(0);
    expect(WEB_CAPTURE_LIMITATIONS.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// computePageStrokeOverlay (live layers + persisted .ink manifest)
// ---------------------------------------------------------------------------

describe('createNotebookInkCapture — computePageStrokeOverlay', () => {
  it('reads vector strokes from live layers for the active page', async () => {
    const capture = createNotebookInkCapture({
      docId: 'doc-1',
      notebook: makeNotebook(),
      getActiveLayers: () => [makeLayer({ type: 'vector', vectorStrokes: [makeStroke({ color: '#123456' })] })],
      layersByPage: [[makeLayer()]],
    });
    const overlay = await capture.computePageStrokeOverlay(0);
    expect(overlay).not.toBeNull();
    expect(overlay!.paths).toHaveLength(1);
    expect(overlay!.paths[0].color).toBe('#123456');
  });

  it('reads persisted vector strokes from the .ink manifest for non-active pages', async () => {
    const notebook = makeNotebook({
      pages: [
        { id: 'p1', dimensions: { width: 100, height: 100 }, ink: 'layers/p1.json' },
        { id: 'p2', dimensions: { width: 100, height: 100 }, ink: 'layers/p2.json' },
      ],
      activePageIndex: 0,
    });
    const inkBytes = makeInkZip([
      {
        id: 'layer-1',
        type: 'vector',
        visible: true,
        blendMode: 'multiply',
        vectorStrokes: [
          {
            id: 's1',
            layerId: 'layer-1',
            tool: 'pen',
            knots: [{ x: 10, y: 10, pressure: 1, width: 4, timestamp: 0 }],
            color: '#00ff00',
            baseWidth: 4,
            opacity: 1,
            bounds: { minX: 10, minY: 10, maxX: 10, maxY: 10 },
          },
        ],
      },
    ]);
    const capture = createNotebookInkCapture({
      docId: 'doc-1',
      notebook,
      getActiveLayers: () => [makeLayer()],
      layersByPage: [[makeLayer()], [makeLayer()]],
      readPageInk: async (_docId, pageId) => (pageId === 'p2' ? inkBytes : null),
    });
    const overlay = await capture.computePageStrokeOverlay(1); // non-active page
    expect(overlay).not.toBeNull();
    expect(overlay!.paths).toHaveLength(1);
    expect(overlay!.paths[0].blend).toBe('multiply');
    expect(overlay!.paths[0].color).toBe('#00ff00');
  });

  it('returns null for a page with no strokes', async () => {
    const capture = createNotebookInkCapture({
      docId: 'doc-1',
      notebook: makeNotebook(),
      getActiveLayers: () => [makeLayer({ type: 'raster' })],
      layersByPage: [[makeLayer()]],
    });
    const overlay = await capture.computePageStrokeOverlay(0);
    expect(overlay).toBeNull();
  });
});