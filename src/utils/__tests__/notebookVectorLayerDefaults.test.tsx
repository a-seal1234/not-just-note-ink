/**
 * Vector Layer default for notebook pages — regression tests.
 *
 * Deliverable (c): notebook pages (blank initial page, PDF-seeded pages,
 * Add Page) default the working layer to VECTOR; single-page Canvas
 * (doc.notebook == null) stays RASTER. Backward compat: existing saved
 * raster notebooks must open/render cleanly — restored pages keep the layer
 * types they were saved with (only creation-time defaults change).
 *
 * Also verifies the persistence contract on the default vector layer:
 * committed strokes land in `layer.vectorStrokes` (the JS-side source of
 * truth), the web runtime incrementally bakes ONLY the new stroke's dirty
 * rect into the engine grid (no whole-layer clear per stroke), the desktop
 * (Tauri) runtime rasterizes natively, and the vector eraser
 * (`applyVectorEraser` via commitVectorStrokeOrErase) works on them.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useLayerDocumentOps } from '../../hooks/layerManager/useLayerDocumentOps';
import type { LayerManagerContext } from '../../hooks/layerManager/types';
import { switchNotebookPage } from '../notebookPageSwitch';
import type { NotebookPageSwitchParams } from '../notebookPageSwitch';
import type {
  BrushSettings,
  LayerItem,
  NotebookDocumentMeta,
  Point,
  VectorStroke,
} from '../../types/editor';
import { commitVectorStrokeOrErase } from '../../hooks/drawing/useVectorDrawing';
import { applyVectorEraser } from '../vectorEngine';
import { documentStore } from '../../utils/documentStore';
import { nativeRasterizeVectorLayer } from '../../utils/nativeEngineBridge';
import type {
  NativeDocumentMetaSnapshot,
  NativeOpenDocumentResult,
} from '../../utils/nativeEngineBridge';

// Keep the real module (fromNativeLayerNodeMeta is used by the restore path)
// but stub the async engine calls that would otherwise wait on the web
// engine / Tauri runtime in a node test environment.
vi.mock('../../utils/nativeEngineBridge', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../utils/nativeEngineBridge');
  return {
    ...actual,
    createNativeDocument: vi.fn(async () => null),
    nativeRasterizeVectorLayer: vi.fn(async () => null),
  };
});

// Web incremental-bake spy: on non-Tauri runtimes a committed stroke bakes
// ONLY its dirty rect into the engine grid instead of calling the
// desktop-only native rasterizer (no whole-layer clear per stroke).
interface BakeRegionArgs {
  layerId: string;
  strokes: VectorStroke[];
  region: { x: number; y: number; width: number; height: number };
}
const mockBakeVectorStrokeRegion = vi.hoisted(() =>
  vi.fn(async (_args: BakeRegionArgs) => {})
);
vi.mock('../vectorLayerRenderer', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../vectorLayerRenderer');
  return {
    ...actual,
    bakeVectorStrokeRegionToGrid: (args: BakeRegionArgs) => mockBakeVectorStrokeRegion(args),
  };
});

vi.mock('../../services/multiplayerService', () => ({
  multiplayerService: {
    isConnected: vi.fn(() => false),
    sendLayerUpdate: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Part 1 — resetToNewCanvas working-layer default (create-time seed)
// ---------------------------------------------------------------------------

function renderLayerOps() {
  const setLayers = vi.fn();
  const setActiveLayerId = vi.fn();
  const ctx: LayerManagerContext = {
    dimensions: { width: 2480, height: 3508, dpi: 300 },
    dimensionsRef: { current: { width: 2480, height: 3508, dpi: 300 } },
    activeSessionIdRef: { current: null },
    layersSessionIdRef: { current: null },
    setLayersSessionId: vi.fn(),
    defaultToneFrequencyRef: { current: 60 },
    thumbDebounceTimersRef: { current: new Map() },
    layers: [],
    setLayers,
    layersRef: { current: [] },
    activeLayerId: '',
    setActiveLayerId,
    activeLayerIdRef: { current: '' },
    selectedLayerIds: [],
    setSelectedLayerIds: vi.fn(),
    selectedLayerIdsRef: { current: [] },
    suppressHistoryDepthRef: { current: 0 },
    recordLayerHistory: vi.fn(),
  };
  let api: ReturnType<typeof useLayerDocumentOps> | undefined;
  function Probe() {
    api = useLayerDocumentOps(ctx, {} as never);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return { api: api!, setLayers, setActiveLayerId };
}

describe('resetToNewCanvas — working-layer default', () => {
  it('single-page canvas (default arg): working layer stays raster', () => {
    const { api, setActiveLayerId } = renderLayerOps();
    const result = api.resetToNewCanvas(
      { width: 1200, height: 800, dpi: 300 },
      '#ffffff',
      'color',
      60,
      'doc-canvas-vec'
    );
    expect(result.layers).toHaveLength(2);
    expect(result.layers[0]).toMatchObject({
      id: 'layer-1-doc-canvas-vec',
      name: 'Layer 1',
      type: 'raster',
    });
    expect(result.layers[1]).toMatchObject({
      id: 'layer-bg-doc-canvas-vec',
      type: 'raster',
      locked: true,
    });
    expect(result.activeLayerId).toBe('layer-1-doc-canvas-vec');
    expect(setActiveLayerId).toHaveBeenCalledWith('layer-1-doc-canvas-vec');
  });

  it('notebook page (workingLayerType=vector): working layer is Vector, Background stays raster', () => {
    const { api } = renderLayerOps();
    const result = api.resetToNewCanvas(
      { width: 2480, height: 3508, dpi: 300 },
      '#ffffff',
      'color',
      60,
      'doc-notebook-vec',
      null,
      'vector'
    );
    expect(result.layers[0]).toMatchObject({
      id: 'layer-1-doc-notebook-vec',
      name: 'Vector Layer',
      type: 'vector',
    });
    // Background stays raster/locked in both modes.
    expect(result.layers[1]).toMatchObject({
      id: 'layer-bg-doc-notebook-vec',
      type: 'raster',
      locked: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Parts 2 & 4 — switchNotebookPage blank/restore paths (seam-injected,
// mirroring notebookPageSwitch.test.ts)
// ---------------------------------------------------------------------------

type Seams = Pick<
  NotebookPageSwitchParams,
  | 'serializeInk'
  | 'writePageInk'
  | 'readPageInk'
  | 'openInkBytes'
  | 'closeDocument'
  | 'createDocument'
  | 'addLayer'
>;

function makeSeams(overrides: Partial<Seams> = {}): Seams {
  return {
    serializeInk: vi.fn(async () => new Uint8Array([1, 2, 3, 4])),
    writePageInk: vi.fn(async () => undefined),
    readPageInk: vi.fn(async () => null),
    openInkBytes: vi.fn(async () => null),
    closeDocument: vi.fn(async () => true),
    createDocument: vi.fn(async () => null),
    addLayer: vi.fn(async () => null),
    ...overrides,
  };
}

function makeNotebook(overrides: Partial<NotebookDocumentMeta> = {}): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'Test Notebook',
    pages: [
      { id: 'page-a', dimensions: { width: 893, height: 1263 }, ink: 'layers/page-a.json' },
      { id: 'page-b', dimensions: { width: 1263, height: 893 }, ink: 'layers/page-b.json' },
    ],
    sources: [{ id: 'src-1', kind: 'pdf', path: 'sources/pdf/src-1.pdf', pageCount: 2 }],
    activePageIndex: 0,
    ...overrides,
  };
}

function makeSnapshot(
  layers: Array<Record<string, unknown>>,
  dimensions: { width: number; height: number }
): NativeOpenDocumentResult {
  return {
    doc: {
      id: 'doc-1',
      name: 'Test Notebook',
      dimensions: { ...dimensions, dpi: 108 },
      colorMode: 'color',
      defaultToneFrequency: 60,
      layers: layers as never,
      activeLayerId: 'layer-1-doc-1',
      history: { entries: [], index: 0, canUndo: false, canRedo: false },
      workTimeMs: 0,
    },
    previewDataUrl: null,
    sourceFormat: 'ink',
  };
}

describe('switchNotebookPage — blank-page Vector default & backward compat', () => {
  it('Add Page / first visit: a blank notebook page seeds a Vector working layer', async () => {
    // readPageInk → null → blank recreation path; createDocument must return
    // a truthy snapshot (null = "engine document creation failed").
    const seams = makeSeams({
      createDocument: vi.fn(async () => ({}) as unknown as NativeDocumentMetaSnapshot),
    });
    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: null, // no PDF source → pure blank page
      pdfSourceId: null,
      ...seams,
    });
    expect(result.switched).toBe(true);
    const top = result.layers.find((l) => l.id === 'layer-1-doc-1');
    expect(top?.type).toBe('vector');
    expect(top?.name).toBe('Vector Layer');
    const bg = result.layers.find((l) => l.id === 'layer-bg-doc-1');
    expect(bg?.type).toBe('raster');
    expect(bg?.locked).toBe(true);
  });

  it('existing saved raster pages restore with their stored layer types (backward compat)', async () => {
    const seams = makeSeams({
      readPageInk: vi.fn(async () => new Uint8Array([9, 8, 7])),
      openInkBytes: vi.fn(async () =>
        makeSnapshot(
          [
            {
              id: 'layer-1-doc-1',
              name: 'Layer 1',
              type: 'raster',
              visible: true,
              opacity: 1,
              blendMode: 'normal',
              locked: false,
              parentId: null,
            },
          ],
          { width: 1263, height: 893 }
        )
      ),
    });
    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: null,
      pdfSourceId: null,
      ...seams,
    });
    expect(result.switched).toBe(true);
    expect(result.restoredFromInk).toBe(true);
    const top = result.layers.find((l) => l.id === 'layer-1-doc-1');
    // NOT force-vectorized: saved raster notebooks open/render cleanly.
    expect(top?.type).toBe('raster');
  });
});

// ---------------------------------------------------------------------------
// Part 3 — stroke persistence + vector eraser on the default vector layer
// ---------------------------------------------------------------------------

function makeBrush(overrides: Partial<BrushSettings> = {}): BrushSettings {
  return {
    size: 10,
    minSizeFactor: 0.2,
    color: '#000000',
    opacity: 1,
    flow: 1,
    spacing: 0.05,
    usePressure: true,
    smoothing: false,
    stabilization: 0,
    hardness: 0.8,
    ...overrides,
  };
}

function makePoint(x: number, y: number): Point {
  return { x, y, pressure: 0.5, width: 4 };
}

function makeVectorLayer(): LayerItem {
  return {
    id: 'layer-1-doc-vec',
    name: 'Vector Layer',
    type: 'vector',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
    thumbnailUrl: '',
    vectorStrokes: [],
  } as LayerItem;
}

const HORIZONTAL_STROKE_POINTS = [
  makePoint(50, 100),
  makePoint(100, 102),
  makePoint(150, 99),
  makePoint(200, 100),
];

function commitHorizontalStroke(layer: LayerItem): void {
  commitVectorStrokeOrErase({
    activeLayer: layer,
    currentLayerId: layer.id,
    allPoints: HORIZONTAL_STROKE_POINTS,
    bs: makeBrush(),
    isEraser: false,
    isPencil: false,
    isMonochrome: false,
    strokeColor: '#123456',
    dims: { width: 2480, height: 3508 },
    mergedDirty: null,
    strokeId: 'vec-test-1',
    pushHistoryStep: vi.fn(),
  });
}

describe('vector stroke persistence on the default vector layer', () => {
  beforeEach(() => {
    vi.mocked(nativeRasterizeVectorLayer).mockClear();
    mockBakeVectorStrokeRegion.mockClear();
    delete (globalThis as unknown as Record<string, unknown>).window;
    documentStore.setActiveDocument('doc-vec');
  });

  it('a committed stroke lands in layer.vectorStrokes and incrementally bakes on web', () => {
    const layer = makeVectorLayer();
    const pushHistoryStep = vi.fn();
    const stroke = commitVectorStrokeOrErase({
      activeLayer: layer,
      currentLayerId: layer.id,
      allPoints: HORIZONTAL_STROKE_POINTS,
      bs: makeBrush(),
      isEraser: false,
      isPencil: false,
      isMonochrome: false,
      strokeColor: '#123456',
      dims: { width: 2480, height: 3508 },
      mergedDirty: null,
      strokeId: 'vec-test-1',
      pushHistoryStep,
    });

    expect(stroke).toBeDefined();
    expect(layer.vectorStrokes).toHaveLength(1);
    expect(layer.vectorStrokes![0].knots.length).toBeGreaterThanOrEqual(2);
    expect(layer.vectorStrokes![0].color).toBe('#123456');
    expect(layer.vectorStrokes![0].layerId).toBe(layer.id);
    expect(pushHistoryStep).toHaveBeenCalled();
    // Web runtime (no Tauri globals): the desktop-only native rasterizer is
    // NOT called; instead ONLY the new stroke's dirty rect is incrementally
    // baked into the engine grid — strokes outside the rect are untouched.
    expect(vi.mocked(nativeRasterizeVectorLayer)).not.toHaveBeenCalled();
    expect(mockBakeVectorStrokeRegion).toHaveBeenCalledTimes(1);
    const bakeArgs = mockBakeVectorStrokeRegion.mock.calls[0][0];
    expect(bakeArgs.layerId).toBe(layer.id);
    expect(bakeArgs.strokes).toHaveLength(1);
    // Region covers the stroke bounds (x 50..200, y ~100) plus a pad.
    expect(bakeArgs.region.x).toBeLessThanOrEqual(50);
    expect(bakeArgs.region.x + bakeArgs.region.width).toBeGreaterThanOrEqual(200);
    expect(bakeArgs.region.y).toBeLessThanOrEqual(100);
    expect(bakeArgs.region.y + bakeArgs.region.height).toBeGreaterThanOrEqual(100);
  });

  it('desktop (Tauri) runtime rasterizes natively instead of web-baking', () => {
    (globalThis as unknown as Record<string, unknown>).window = { __TAURI_INTERNALS__: {} };
    try {
      const layer = makeVectorLayer();
      commitVectorStrokeOrErase({
        activeLayer: layer,
        currentLayerId: layer.id,
        allPoints: HORIZONTAL_STROKE_POINTS,
        bs: makeBrush(),
        isEraser: false,
        isPencil: false,
        isMonochrome: false,
        strokeColor: '#123456',
        dims: { width: 2480, height: 3508 },
        mergedDirty: null,
        strokeId: 'vec-test-1',
        pushHistoryStep: vi.fn(),
      });
      // Engine rasterization received the stroke (desktop-only in production;
      // stubbed here — the JS vectorStrokes array is the source of truth).
      expect(vi.mocked(nativeRasterizeVectorLayer)).toHaveBeenCalledTimes(1);
      const rasterized = vi.mocked(nativeRasterizeVectorLayer).mock.calls[0][1];
      expect(rasterized).toHaveLength(1);
      expect(mockBakeVectorStrokeRegion).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as unknown as Record<string, unknown>).window;
    }
  });

  it('the vector eraser removes strokes committed on the default vector layer', () => {
    const layer = makeVectorLayer();
    commitHorizontalStroke(layer);
    expect(layer.vectorStrokes).toHaveLength(1);

    // Erase along the entire stroke path (radius 20 covers the stroke).
    const erasePoints: Point[] = [];
    for (let x = 40; x <= 210; x += 10) erasePoints.push(makePoint(x, 100));
    const pushHistoryStep = vi.fn();
    commitVectorStrokeOrErase({
      activeLayer: layer,
      currentLayerId: layer.id,
      allPoints: erasePoints,
      bs: makeBrush({ size: 40 }),
      isEraser: true,
      isPencil: false,
      isMonochrome: false,
      strokeColor: '#000000',
      dims: { width: 2480, height: 3508 },
      mergedDirty: null,
      strokeId: null,
      pushHistoryStep,
    });

    expect(layer.vectorStrokes).toHaveLength(0);
    expect(pushHistoryStep).toHaveBeenCalled();
    expect(pushHistoryStep.mock.calls[0][0]).toBe('eraser');
  });

  it('applyVectorEraser: a crossing eraser modifies the stroke; a distant one leaves it intact', () => {
    const layer = makeVectorLayer();
    commitHorizontalStroke(layer);
    const stroke = layer.vectorStrokes![0];

    // Eraser knot right on the stroke (the eraser "path" is tested at
    // discrete knots): splits the stroke at the intersection.
    const crossing = applyVectorEraser(
      [
        { x: 125, y: 100 },
        { x: 126, y: 101 },
      ],
      10,
      [stroke],
      'intersection'
    );
    const modified =
      crossing.deletedIds.length > 0 ||
      crossing.updatedStrokes.length !== 1 ||
      (crossing.updatedStrokes[0]?.knots.length ?? 0) !== stroke.knots.length;
    expect(modified).toBe(true);

    // Distant eraser: nothing touched.
    const far = applyVectorEraser([{ x: 900, y: 900 }], 10, [stroke], 'intersection');
    expect(far.updatedStrokes).toHaveLength(1);
    expect(far.deletedIds).toHaveLength(0);
  });
});