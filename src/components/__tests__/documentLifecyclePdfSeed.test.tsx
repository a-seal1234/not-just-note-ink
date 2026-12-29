/**
 * TASK-214 regression — "Start from PDF" creation must keep the layer-manager
 * UI state identical to the committed document:
 * - the seeded PdfLinked layer lands in the UI layer state (setLayers),
 * - hasPdfLinkedLayers(uiLayers) === true (the overlay / text-select chrome
 *   gate reads the live UI layers),
 * - a document-tab round-trip does not lose the layer.
 *
 * Smoke-test finding this guards: resetToNewCanvas seeded the UI with only
 * the two raster layers while handleCreateNewCanvas put the PdfLinked seed
 * into the store document alone — the overlay never mounted, the text-select
 * toggle never appeared, hybrid export produced blank pages, and the
 * tab-switch snapshot overwrote the store doc with the stale 2-layer UI state.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useDocumentLifecycle } from '../DocumentLifecycleManager';
import { hasPdfLinkedLayers, type LayerItem, type NewCanvasOptions } from '../../types/editor';
import { useDocumentStore, useUiStore } from '../../stores';

vi.mock('../../services/pdfIngest', () => ({
  ingestPdfFile: vi.fn(async () => ({
    id: 'src-seed-test',
    kind: 'pdf' as const,
    path: 'sources/pdf/src-seed-test.pdf',
    sha256: 'a'.repeat(64),
    pageCount: 2,
    title: 'seed.pdf',
    embed_mode: 'full' as const,
  })),
}));

// The generic engine opener must NEVER see a .pdf (desktop/tablet report:
// opening a PDF on the welcome screen routed it through openFile →
// open_ink_bytes, which rejected with "wasm engine init not started" because
// no canvas — and therefore no engine — exists on the home screen yet).
const mockOpenFile = vi.fn();
vi.mock('../../utils/imageLoader', () => ({
  openFile: (...args: unknown[]) => mockOpenFile(...args),
}));

function makeRaster(id: string, name: string, locked = false): LayerItem {
  return {
    id,
    name,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked,
    parentId: null,
    thumbnailUrl: '',
    toneFrequency: 60,
    expressionColor: 'color',
    monoThreshold: 128,
    monoExpressBlack: true,
    monoExpressWhite: true,
  } as LayerItem;
}

const CANVAS_DOC_ID = 'doc-canvas-existing';
const rasterPair = (): LayerItem[] => [
  makeRaster('layer-1-test', 'Layer 1'),
  { ...makeRaster('layer-bg-test', 'Background', true), backgroundColor: '#ffffff' } as LayerItem,
];

interface Rendered {
  api: ReturnType<typeof useDocumentLifecycle>;
  setLayers: ReturnType<typeof vi.fn>;
  switchDocumentSession: ReturnType<typeof vi.fn>;
}

function renderLifecycle(initialLayers: LayerItem[], layersSessionId: string | null): Rendered {
  const setLayers = vi.fn();
  const switchDocumentSession = vi.fn();
  const props = {
    layers: initialLayers,
    layersSessionId,
    activeLayer: initialLayers[0],
    activeLayerId: initialLayers[0]?.id ?? '',
    getEffectiveOpacity: () => 1,
    isLayerEffectivelyVisible: () => true,
    setActiveLayerId: vi.fn(),
    resetToNewCanvas: vi.fn(() => ({ layers: rasterPair(), activeLayerId: 'layer-1-test' })),
    setLayers,
    setDefaultToneFrequency: vi.fn(),
    clearDocument: vi.fn(),
    loadDocument: vi.fn(),
    switchDocumentSession,
    resizeCanvas: vi.fn(),
    copyLayer: vi.fn(() => null),
    pasteLayer: vi.fn(async () => ({ success: false })),
    deleteLayer: vi.fn(),
    pasteLayerFromFile: vi.fn(async () => 'layer-x'),
    resetZoomAndCenter: vi.fn(),
    resetHistory: vi.fn(),
    pushHistoryStep: vi.fn(),
    showToast: vi.fn(),
  };
  let api: ReturnType<typeof useDocumentLifecycle> | undefined;
  function Probe() {
    api = useDocumentLifecycle(props as unknown as Parameters<typeof useDocumentLifecycle>[0]);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return { api: api!, setLayers, switchDocumentSession };
}

function notebookOptions(): NewCanvasOptions {
  return {
    name: 'PDF Notebook',
    width: 1654,
    height: 2339,
    dpi: 200,
    aspectRatioPreset: 'custom',
    aspectRatioX: 1654,
    aspectRatioY: 2339,
    lockAspectRatio: false,
    backgroundColor: '#ffffff',
    colorMode: 'color',
    mode: 'notebook',
    pageTemplate: 'blank',
    pdfSource: {
      name: 'seed.pdf',
      sizeBytes: 2048,
      file: new File([new Uint8Array(2048)], 'seed.pdf'),
    },
  };
}

function committedDocs() {
  return useDocumentStore.getState().documents;
}

beforeEach(() => {
  useDocumentStore.reset();
  useDocumentStore.setState({
    documents: [
      {
        id: CANVAS_DOC_ID,
        name: 'Canvas',
        dimensions: { width: 1654, height: 2339, dpi: 200 },
        colorMode: 'color',
        layers: rasterPair(),
        activeLayerId: 'layer-1-test',
        perspectiveRuler: null,
        straightRuler: null,
        animation: null,
        defaultFrequency: 60,
        canvasTexture: null,
        workTimeMs: 0,
        notebook: null,
      },
    ],
    activeDocumentId: CANVAS_DOC_ID,
  });
});

describe('TASK-214 regression — Start-from-PDF seed layer stays in UI state', () => {
  it('populates the UI layer state with the PdfLinked seed on create', async () => {
    const { api, setLayers } = renderLifecycle(rasterPair(), CANVAS_DOC_ID);

    await api.handleCreateNewCanvas(notebookOptions());

    // The UI layer state (what the overlay/text-select chrome reads) must
    // contain the seeded PdfLinked layer — not just the two raster layers.
    expect(setLayers).toHaveBeenCalledTimes(1);
    const uiLayers = setLayers.mock.calls[0][0] as LayerItem[];
    expect(uiLayers).toHaveLength(3);
    expect(uiLayers.some((l) => l.type === 'pdf-linked')).toBe(true);
    expect(hasPdfLinkedLayers(uiLayers)).toBe(true);
    // The seed sits above the background, below the working layer.
    expect(uiLayers.map((l) => l.id)).toEqual(['layer-1-test', uiLayers[1].id, 'layer-bg-test']);
    expect(uiLayers[1].pdfLinked?.sourceId).toBe('src-seed-test');

    // The committed store document carries the identical layer set.
    const docs = committedDocs();
    const notebookDoc = docs[docs.length - 1];
    expect(notebookDoc.notebook).not.toBeNull();
    expect(notebookDoc.layers).toHaveLength(3);
    expect(hasPdfLinkedLayers(notebookDoc.layers)).toBe(true);
  });

  it('survives a document-tab round-trip without losing the layer', async () => {
    const { api, setLayers } = renderLifecycle(rasterPair(), CANVAS_DOC_ID);

    await api.handleCreateNewCanvas(notebookOptions());
    const docs = committedDocs();
    const notebookDocId = docs[docs.length - 1].id;

    // Re-render the hook with the UI state the app actually shows after
    // creation (the setLayers sync from the create call; without the fix the
    // UI would still show resetToNewCanvas's two raster layers) and the
    // notebook doc as the active session — the state a tab switch snapshots.
    const uiLayersAfterCreate =
      setLayers.mock.calls.length > 0
        ? (setLayers.mock.calls[0][0] as LayerItem[])
        : rasterPair();
    const { api: api2, switchDocumentSession } = renderLifecycle(uiLayersAfterCreate, notebookDocId);

    // Switch to the canvas doc, then back to the notebook doc.
    api2.handleSelectDocument(CANVAS_DOC_ID);
    api2.handleSelectDocument(notebookDocId);

    // The layer set handed to the notebook session still contains the seed.
    const lastCall = switchDocumentSession.mock.calls[switchDocumentSession.mock.calls.length - 1];
    expect(lastCall[0]).toBe(notebookDocId);
    const sessionLayers = lastCall[1] as LayerItem[];
    expect(sessionLayers).toHaveLength(3);
    expect(hasPdfLinkedLayers(sessionLayers)).toBe(true);

    // And the store document kept it too (the switch-away snapshot must not
    // overwrite it with a stale layer set).
    const notebookDoc = committedDocs().find((d) => d.id === notebookDocId)!;
    expect(hasPdfLinkedLayers(notebookDoc.layers)).toBe(true);
  });

  it('leaves the blank-canvas path untouched (no extra UI sync)', async () => {
    const { api, setLayers } = renderLifecycle(rasterPair(), CANVAS_DOC_ID);

    await api.handleCreateNewCanvas({ ...notebookOptions(), mode: undefined, pdfSource: null });

    // Blank creation: resetToNewCanvas already seeded the UI with the raster
    // pair; handleCreateNewCanvas must not push a second (divergent) state.
    expect(setLayers).not.toHaveBeenCalled();
    const docs = committedDocs();
    const newDoc = docs[docs.length - 1];
    expect(newDoc.layers).toHaveLength(2);
    expect(newDoc.notebook).toBeNull();
  });
});

describe('TASK-214 regression — opening a .pdf routes to the notebook flow', () => {
  beforeEach(() => {
    mockOpenFile.mockReset();
    mockOpenFile.mockRejectedValue(new Error('openFile must not run for .pdf'));
  });

  it('handleProcessFile(.pdf) creates a notebook and never touches the engine opener', async () => {
    const { api, setLayers } = renderLifecycle(rasterPair(), CANVAS_DOC_ID);
    const pdf = new File(
      [new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])],
      'บันทึก.pdf',
      { type: 'application/pdf' }
    );

    await api.handleProcessFile(pdf);

    // The generic opener (openFile → open_ink_bytes) must never see a .pdf:
    // on the welcome screen the wasm engine has not been spawned yet, so it
    // would reject with "wasm engine init not started" (desktop report).
    expect(mockOpenFile).not.toHaveBeenCalled();

    // The proven Start-from-PDF notebook flow ran instead: PdfLinked seed in
    // the UI layer state, a committed .noteink notebook named after the file,
    // and the user landed in the workspace.
    expect(setLayers).toHaveBeenCalledTimes(1);
    const uiLayers = setLayers.mock.calls[0][0] as LayerItem[];
    expect(hasPdfLinkedLayers(uiLayers)).toBe(true);
    const docs = committedDocs();
    const notebookDoc = docs[docs.length - 1];
    expect(notebookDoc.name).toBe('บันทึก');
    expect(notebookDoc.notebook).not.toBeNull();
    expect(notebookDoc.layers).toHaveLength(3);
    expect(hasPdfLinkedLayers(notebookDoc.layers)).toBe(true);
    expect(useUiStore.getState().appView).toBe('workspace');
  });

  it('a non-PDF file still goes through the generic opener', async () => {
    mockOpenFile.mockRejectedValue(new Error('openFile stub'));
    const { api } = renderLifecycle(rasterPair(), CANVAS_DOC_ID);
    // Re-point the mock at a benign resolution so the generic path can run.
    mockOpenFile.mockResolvedValue({
      name: 'sketch.png',
      dimensions: { width: 1920, height: 1080, dpi: 300 },
      colorMode: 'color',
      layers: rasterPair(),
    });
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'sketch.png', {
      type: 'image/png',
    });

    await api.handleProcessFile(png);

    expect(mockOpenFile).toHaveBeenCalledTimes(1);
  });
});
