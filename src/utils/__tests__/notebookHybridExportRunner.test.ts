/**
 * INK-NB-VEC — notebookHybridExportRunner wiring tests. Mocks the (B-owned)
 * hybridPdfExport service and asserts the runner passes the locked contract:
 * BOTH deps (computePageStrokeOverlay + capturePageInkRaster) and the options
 * { inkOcg, abortSignal, onProgress }. Also covers clean-cancel propagation
 * (HybridPdfExportAbortError) and raster-limitation surfacing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem, NotebookDocumentMeta, VectorStroke } from '../../types/editor';

const mocks = vi.hoisted(() => ({
  exportNotebookHybridPdf: vi.fn(),
  createOpfsPdfSourceProvider: vi.fn((readBytes: unknown) => ({
    hasSource: () => true,
    getSourceBytes: readBytes,
  })),
}));

vi.mock('../../services/hybridPdfExport', () => ({
  exportNotebookHybridPdf: mocks.exportNotebookHybridPdf,
  createOpfsPdfSourceProvider: mocks.createOpfsPdfSourceProvider,
}));

// eslint-disable-next-line import/first
import { runNotebookHybridPdfExport } from '../notebookHybridExportRunner';

// ---------------------------------------------------------------------------
// Fixtures (mirror notebookInkCapture.test.ts)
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

function makeInput(overrides: Partial<Parameters<typeof runNotebookHybridPdfExport>[0]> = {}) {
  return {
    docId: 'doc-1',
    notebook: makeNotebook(),
    layers: [makeLayer()],
    readSourceBytes: async () => null,
    readPageInk: async () => null,
    signal: new AbortController().signal,
    ...overrides,
  };
}

const okResult = { bytes: new Uint8Array([1, 2, 3]), pageCount: 1, fallbackPageIndices: [] };

describe('runNotebookHybridPdfExport', () => {
  beforeEach(() => {
    mocks.exportNotebookHybridPdf.mockReset();
    mocks.createOpfsPdfSourceProvider.mockClear();
  });

  it('passes inkOcg, abortSignal, and onProgress through to the service', async () => {
    mocks.exportNotebookHybridPdf.mockResolvedValue(okResult);
    const controller = new AbortController();
    const onProgress = vi.fn();
    await runNotebookHybridPdfExport(makeInput({ signal: controller.signal, onProgress }));

    expect(mocks.exportNotebookHybridPdf).toHaveBeenCalledTimes(1);
    const [, , deps, options] = mocks.exportNotebookHybridPdf.mock.calls[0] as unknown as [
      NotebookDocumentMeta,
      unknown,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(options.inkOcg).toBe(true);
    expect(options.abortSignal).toBe(controller.signal);
    expect(options.onProgress).toBe(onProgress);
    // BOTH deps wired (the UI-half deliverable).
    expect(typeof deps.computePageStrokeOverlay).toBe('function');
    expect(typeof deps.capturePageInkRaster).toBe('function');
    expect(deps.sourceProvider).toBeDefined();
  });

  it('wires computePageStrokeOverlay so vector ink produces an overlay', async () => {
    let capturedOverlay: { paths: unknown[] } | null = null;
    mocks.exportNotebookHybridPdf.mockImplementation(
      async (_n: unknown, _l: unknown, deps: { computePageStrokeOverlay: (i: number) => Promise<unknown> }) => {
        capturedOverlay = (await deps.computePageStrokeOverlay(0)) as { paths: unknown[] } | null;
        return okResult;
      }
    );
    await runNotebookHybridPdfExport(
      makeInput({ layers: [makeLayer({ type: 'vector', vectorStrokes: [makeStroke()] })] })
    );
    expect(capturedOverlay).not.toBeNull();
    expect(capturedOverlay!.paths).toHaveLength(1);
  });

  it('wires capturePageInkRaster so raster-ink pages surface limitations (no web backend)', async () => {
    mocks.exportNotebookHybridPdf.mockImplementation(
      async (_n: unknown, _l: unknown, deps: { capturePageInkRaster: (i: number) => Promise<unknown> }) => {
        await deps.capturePageInkRaster(0);
        return okResult;
      }
    );
    const result = await runNotebookHybridPdfExport(makeInput({ layers: [makeLayer({ type: 'raster' })] }));
    expect(result.rasterLimitations).toHaveLength(1);
    expect(result.rasterLimitations[0].pageIndex).toBe(0);
  });

  it('forwards onProgress so the caller can drive UI state', async () => {
    const onProgress = vi.fn();
    mocks.exportNotebookHybridPdf.mockImplementation(
      async (_n: unknown, _l: unknown, _d: unknown, options: { onProgress?: (done: number, total: number) => void }) => {
        options.onProgress?.(1, 2);
        options.onProgress?.(2, 2);
        return { ...okResult, pageCount: 2 };
      }
    );
    await runNotebookHybridPdfExport(makeInput({ onProgress }));
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenNthCalledWith(1, 1, 2);
    expect(onProgress).toHaveBeenNthCalledWith(2, 2, 2);
  });

  it('propagates a clean cancel (HybridPdfExportAbortError) when the signal fires', async () => {
    mocks.exportNotebookHybridPdf.mockImplementation(
      async (_n: unknown, _l: unknown, _d: unknown, options: { abortSignal?: AbortSignal }) => {
        if (options.abortSignal?.aborted) {
          const err = new Error('Hybrid PDF export aborted after 0 of 1 page(s)');
          err.name = 'HybridPdfExportAbortError';
          throw err;
        }
        return okResult;
      }
    );
    const controller = new AbortController();
    controller.abort(); // user hit Cancel
    await expect(runNotebookHybridPdfExport(makeInput({ signal: controller.signal }))).rejects.toThrow(
      /aborted/
    );
  });

  it('propagates non-abort export failures', async () => {
    mocks.exportNotebookHybridPdf.mockRejectedValue(new Error('boom'));
    await expect(runNotebookHybridPdfExport(makeInput())).rejects.toThrow('boom');
  });
});