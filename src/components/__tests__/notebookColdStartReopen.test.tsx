/**
 * TASK-214 — cold-start Notebook reopen regression (Web).
 *
 * Reported defects:
 *   1. Reopening a saved multi-page notebook from Recent Projects lost every
 *      page — `doc.notebook` was never restored, so NotebookPageNav vanished
 *      and PdfLinked sources were orphaned.
 *   2. `.noteink` detection relied on the OPFS display name carrying the
 *      `.noteink` suffix; suffix-less bundles were not detected.
 *
 * These tests drive the real `useDocumentLifecycle` hook (same harness as
 * coldStartDocumentOpen.test.tsx) and assert:
 *   - OPFS reopen (doc-meta carrier) restores pages.length > 1, the active
 *     page index and PdfLinked sources onto the committed tab;
 *   - NotebookPageNav renders 1..N from the restored model;
 *   - a suffix-less `.noteink` ZIP is detected by CONTENT (real fflate
 *     detection, synthetic archive) and its engine-openable active-page
 *     snapshot becomes the open target.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { zipSync, strToU8 } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDocumentStore, useUiStore } from '../../stores';
import type { LayerItem, NotebookDocumentMeta } from '../../types/editor';
import { buildNotebookDocMeta } from '../../utils/webStorage/notebookMeta';
import { NotebookPageNav } from '../NotebookPageNav';

const mockState = vi.hoisted(() => ({
  webEngineMode: true,
  engineReady: false,
  nativeActive: false,
  openNativeDocumentBytes: vi.fn(),
  initNativeEngineBridge: vi.fn(),
  waitForWebEngineReady: vi.fn(),
  loadDocumentFromOpfs: vi.fn(),
  readDocumentMetaFromOpfs: vi.fn(),
  writePdfToOpfs: vi.fn(),
}));

vi.mock('../../utils/engineTransport', () => ({
  isWebEngineMode: () => mockState.webEngineMode,
  isEngineBackendActive: () => mockState.engineReady,
  waitForWebEngineReady: (timeoutMs?: number) => mockState.waitForWebEngineReady(timeoutMs),
}));

vi.mock('../../utils/webStorage/webDocumentStorage', () => ({
  webDocumentStorage: {
    loadDocument: (...args: unknown[]) => mockState.loadDocumentFromOpfs(...args),
    readDocumentMeta: (...args: unknown[]) => mockState.readDocumentMetaFromOpfs(...args),
    writePdf: (...args: unknown[]) => mockState.writePdfToOpfs(...args),
    saveDocument: vi.fn(async () => undefined),
    renameDocument: vi.fn(async () => undefined),
  },
  WebStorageLockConflictError: class WebStorageLockConflictError extends Error {},
}));

vi.mock('../../utils/recentDocsStorage', () => ({
  saveRecentDocument: vi.fn(async () => undefined),
  getRecentDocuments: vi.fn(async () => []),
}));

vi.mock('../../utils/timelapseEngine', () => ({
  globalTimelapseManager: {
    attachOrRestoreSession: vi.fn(async () => ({ enabled: false, frameCount: 0 })),
    detachSession: vi.fn(async () => undefined),
    setDocumentName: vi.fn(),
  },
}));

vi.mock('../../utils/nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/nativeEngineBridge')>();
  return {
    ...actual,
    isNativeCanvasActive: () => mockState.nativeActive,
    initNativeEngineBridge: () => mockState.initNativeEngineBridge(),
    openNativeDocumentBytes: (...args: unknown[]) => mockState.openNativeDocumentBytes(...args),
    closeNativeDocument: vi.fn(async () => undefined),
    switchNativeDocument: vi.fn(async () => undefined),
    syncNativeDocumentMeta: vi.fn(async () => undefined),
    subscribeNativeCanvasActive: () => () => {},
    subscribeNativeEngineReady: () => () => {},
  };
});

import { useDocumentLifecycle } from '../DocumentLifecycleManager';

function makeLayer(id: string, name: string): LayerItem {
  return {
    id,
    name,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
    thumbnailUrl: '',
    toneFrequency: 60,
    expressionColor: 'color',
    monoThreshold: 128,
    monoExpressBlack: true,
    monoExpressWhite: true,
  } as LayerItem;
}

function renderLifecycle() {
  const props = {
    layers: [] as LayerItem[],
    layersSessionId: null,
    activeLayer: undefined,
    activeLayerId: '',
    getEffectiveOpacity: () => 1,
    isLayerEffectivelyVisible: () => true,
    setActiveLayerId: vi.fn(),
    resetToNewCanvas: vi.fn(() => ({ layers: [], activeLayerId: '' })),
    setLayers: vi.fn(),
    setDefaultToneFrequency: vi.fn(),
    clearDocument: vi.fn(),
    loadDocument: vi.fn(),
    switchDocumentSession: vi.fn(),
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
  return api!;
}

function makeNotebook(): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'My Notebook',
    pages: [
      { id: 'page-a', dimensions: { width: 893, height: 1263, dpi: 108 }, ink: 'layers/page-a.json' },
      { id: 'page-b', dimensions: { width: 893, height: 1263, dpi: 108 }, ink: 'layers/page-b.json' },
      { id: 'page-c', dimensions: { width: 1920, height: 1080 }, ink: 'layers/page-c.json' },
    ],
    sources: [
      { id: 'src-pdf-1', kind: 'pdf', path: 'sources/pdf/src-pdf-1.pdf', pageCount: 3 },
    ],
    activePageIndex: 1,
  };
}

beforeEach(() => {
  mockState.webEngineMode = true;
  mockState.engineReady = false;
  mockState.nativeActive = false;

  useDocumentStore.setState({
    documents: [],
    activeDocumentId: null,
    dimensions: { width: 800, height: 600, dpi: 72 },
    documentName: 'Untitled',
    activeLayerId: '',
    savedFileInfo: null,
  });
  useUiStore.setState({
    appView: 'home',
    isLoadingFile: false,
    loadingStatus: '',
  });

  mockState.waitForWebEngineReady.mockReset();
  mockState.waitForWebEngineReady.mockImplementation(async () => {
    mockState.engineReady = true;
    return true;
  });

  mockState.initNativeEngineBridge.mockReset();
  mockState.initNativeEngineBridge.mockImplementation(async () => {
    mockState.nativeActive = mockState.engineReady;
    return mockState.engineReady;
  });

  mockState.openNativeDocumentBytes.mockReset();
  mockState.openNativeDocumentBytes.mockImplementation(async (docId: string, fileName: string) => ({
    doc: {
      name: fileName.replace(/\.ink$/i, ''),
      dimensions: { width: 893, height: 1263, dpi: 108 },
      colorMode: 'color',
      layers: [makeLayer(`layer-1-${docId}`, 'Layer 1')],
    },
    sourceFormat: 'ink',
    fileSizeBytes: 128,
  }));

  mockState.loadDocumentFromOpfs.mockReset();
  mockState.loadDocumentFromOpfs.mockResolvedValue({
    inkBytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
  });
  mockState.readDocumentMetaFromOpfs.mockReset();
  mockState.readDocumentMetaFromOpfs.mockResolvedValue(null);
  mockState.writePdfToOpfs.mockReset();
  mockState.writePdfToOpfs.mockResolvedValue(undefined);
});

describe('TASK-214 — cold-start notebook reopen from Recent Projects', () => {
  it('restores the notebook model from the OPFS doc-meta carrier (suffix-less display name)', async () => {
    const notebook = makeNotebook();
    mockState.readDocumentMetaFromOpfs.mockResolvedValue({
      title: 'My Notebook',
      meta: buildNotebookDocMeta({
        name: notebook.name,
        dimensions: { width: 893, height: 1263, dpi: 108 },
        notebook,
      }),
    });

    const api = renderLifecycle();
    // The OPFS display name is the docId — it does NOT carry `.noteink`.
    await api.handleOpenSavedDocument('doc-nb-xyz', 'My Notebook');

    const state = useDocumentStore.getState();
    expect(state.documents).toHaveLength(1);
    const doc = state.documents[0];
    expect(doc.id).toBe('doc-nb-xyz');
    expect(doc.notebook).not.toBeNull();
    expect(doc.notebook!.pages.length).toBeGreaterThan(1); // pages.length > 1
    expect(doc.notebook!.pages.map((p) => p.id)).toEqual(['page-a', 'page-b', 'page-c']);
    expect(doc.notebook!.activePageIndex).toBe(1);
    // PdfLinked source survival (overlay/LOD without re-importing the PDF).
    expect(doc.notebook!.sources).toHaveLength(1);
    expect(doc.notebook!.sources[0].kind).toBe('pdf');
    expect(doc.notebook!.sources[0].path).toBe('sources/pdf/src-pdf-1.pdf');
    expect(useUiStore.getState().appView).toBe('workspace');
  });

  it('NotebookPageNav renders 1..N from the restored notebook model', () => {
    const notebook = makeNotebook();
    const html = renderToStaticMarkup(
      <NotebookPageNav notebook={notebook} visible={notebook.pages.length > 1} />
    );
    expect(html).toContain('data-testid="notebook-page-nav"');
    expect(html).toContain('data-page-count="3"');
    expect(html).toContain('data-active-page="1"');
    // One thumbnail button per page, labelled 1..N.
    expect(html).toContain('data-testid="notebook-page-thumb-0"');
    expect(html).toContain('data-testid="notebook-page-thumb-1"');
    expect(html).toContain('data-testid="notebook-page-thumb-2"');
    expect(html).toContain('>1</span>');
    expect(html).toContain('>2</span>');
    expect(html).toContain('>3</span>');
  });

  it('detects a suffix-less .noteink ZIP by content and opens its active-page snapshot', async () => {
    // Synthetic `.noteink` archive: manifest + an engine-openable active-page
    // snapshot under the OPFS `pages/<pageId>.ink` convention + a PDF source.
    const notebook = makeNotebook();
    const manifest = {
      format: 'noteink-v1',
      schema_version: 1,
      app: 'ink-studio-test',
      version: '1',
      name: notebook.name,
      pages: notebook.pages.map((p) => ({
        id: p.id,
        dimensions: { width: p.dimensions.width, height: p.dimensions.height, dpi: p.dimensions.dpi ?? 108 },
        ink: p.ink,
      })),
      sources: notebook.sources.map((s) => ({
        id: s.id,
        kind: s.kind,
        path: s.path,
        pageCount: s.pageCount,
      })),
      tile_size: 256,
      tone_textures: [],
      work_time_ms: 0,
      saved_at: 0,
    };
    const activeInk = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03, 0x04]);
    const zipBytes = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      // The manifest carries no active-page field (Rust convention: page 1 is
      // the active canvas at open) — the engine-openable snapshot is page-a.
      'pages/page-a.ink': activeInk,
      'sources/pdf/src-pdf-1.pdf': strToU8('%PDF-1.4 test'),
    });
    // Display name WITHOUT the `.noteink` suffix — detection must be by content.
    const file = new File([zipBytes], 'Mystery Bundle', { type: 'application/octet-stream' });

    const api = renderLifecycle();
    await api.handleProcessFile(file);

    const state = useDocumentStore.getState();
    expect(state.documents).toHaveLength(1);
    const doc = state.documents[0];
    expect(doc.notebook).not.toBeNull();
    expect(doc.notebook!.pages.length).toBe(3);
    expect(doc.notebook!.sources[0].kind).toBe('pdf');
    // The engine-openable active-page snapshot became the open target.
    const openedFileName = mockState.openNativeDocumentBytes.mock.calls[0][1] as string;
    expect(openedFileName.endsWith('.ink')).toBe(true);
    // The bundled PDF source was re-ingested into OPFS under the new docId.
    expect(mockState.writePdfToOpfs).toHaveBeenCalled();
    const [writtenDocId, writtenBytes, writtenSourceId] = mockState.writePdfToOpfs.mock.calls[0];
    expect(typeof writtenDocId).toBe('string');
    expect(writtenSourceId).toBe('src-pdf-1');
    expect(new TextDecoder().decode(writtenBytes as Uint8Array)).toBe('%PDF-1.4 test');
  });

  it('degrades to a plain open when doc-meta is missing (no notebook chrome, no crash)', async () => {
    mockState.readDocumentMetaFromOpfs.mockResolvedValue(null);
    const api = renderLifecycle();
    await api.handleOpenSavedDocument('doc-plain', 'Plain Doc');

    const state = useDocumentStore.getState();
    expect(state.documents).toHaveLength(1);
    expect(state.documents[0].notebook ?? null).toBeNull();
    expect(useUiStore.getState().appView).toBe('workspace');
  });
});