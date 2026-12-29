/**
 * Cold-start document open regression (Web):
 * Opening an OPFS Saved Document `.ink` or a local `.ink` file from Home
 * (before CanvasArea / useWasmCanvasMount has ever mounted) used to call
 * `open_ink_bytes` before `initWasmEngine(canvas)` ran, throwing
 * `"wasm engine init not started"`.
 *
 * This test verifies that `handleProcessFile` / `handleOpenSavedDocument`:
 *  1. Commits a placeholder document and switches `appView` to `'workspace'`
 *     so `CanvasArea` mounts and starts `startWebEngine(canvas)`.
 *  2. Awaits `waitForWebEngineReady` and `initNativeEngineBridge` BEFORE
 *     calling `openNativeDocumentBytes`.
 *  3. Commits exactly one hydrated document tab (no duplicate placeholder).
 *  4. Rolls back the placeholder tab and returns to `'home'` if opening fails.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { uiStoreActions, useDocumentStore, useUiStore } from '../../stores';
import type { LayerItem } from '../../types/editor';

const mockState = vi.hoisted(() => ({
  webEngineMode: true,
  engineReady: false,
  nativeActive: false,
  callOrder: [] as string[],
  openNativeDocumentBytes: vi.fn(),
  initNativeEngineBridge: vi.fn(),
  waitForWebEngineReady: vi.fn(),
  loadDocumentFromOpfs: vi.fn(),
}));

vi.mock('../../utils/engineTransport', () => ({
  isWebEngineMode: () => mockState.webEngineMode,
  isEngineBackendActive: () => mockState.engineReady,
  waitForWebEngineReady: (timeoutMs?: number) => mockState.waitForWebEngineReady(timeoutMs),
}));

vi.mock('../../utils/webStorage/webDocumentStorage', () => ({
  webDocumentStorage: {
    loadDocument: (...args: unknown[]) => mockState.loadDocumentFromOpfs(...args),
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

describe('cold-start .ink document open from Home', () => {
  beforeEach(() => {
    mockState.webEngineMode = true;
    mockState.engineReady = false;
    mockState.nativeActive = false;
    mockState.callOrder = [];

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
      mockState.callOrder.push(`wait:${useUiStore.getState().appView}:${useDocumentStore.getState().documents.length}`);
      // Simulate CanvasArea mounting & useWasmCanvasMount finishing initWasmEngine.
      mockState.engineReady = true;
      return true;
    });

    mockState.initNativeEngineBridge.mockReset();
    mockState.initNativeEngineBridge.mockImplementation(async () => {
      mockState.callOrder.push('initBridge');
      mockState.nativeActive = mockState.engineReady;
      return mockState.engineReady;
    });

    mockState.openNativeDocumentBytes.mockReset();
    mockState.openNativeDocumentBytes.mockImplementation(async (docId: string, fileName: string) => {
      mockState.callOrder.push('openBytes');
      if (!mockState.engineReady) {
        throw new Error('wasm engine init not started');
      }
      return {
        doc: {
          name: fileName.replace(/\.ink$/i, ''),
          dimensions: { width: 1200, height: 900, dpi: 150 },
          colorMode: 'color',
          layers: [makeLayer(`layer-1-${docId}`, 'Layer 1')],
        },
        sourceFormat: 'ink',
        fileSizeBytes: 128,
      };
    });

    mockState.loadDocumentFromOpfs.mockReset();
    mockState.loadDocumentFromOpfs.mockResolvedValue({
      inkBytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    });
  });

  it('switches to workspace and waits for WASM init before opening an OPFS Saved Document', async () => {
    const api = renderLifecycle();

    await api.handleOpenSavedDocument('opfs-doc-1', 'Saved Sketch');

    expect(mockState.callOrder).toEqual([
      'wait:workspace:1',
      'initBridge',
      'openBytes',
    ]);
    const state = useDocumentStore.getState();
    expect(state.documents).toHaveLength(1);
    expect(state.documents[0].id).toBe('opfs-doc-1');
    expect(state.documents[0].dimensions).toEqual({ width: 1200, height: 900, dpi: 150 });
    expect(state.activeDocumentId).toBe('opfs-doc-1');
    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useUiStore.getState().isLoadingFile).toBe(false);
  });

  it('handles cold-start local .ink file open from Home without throwing wasm engine init not started', async () => {
    const api = renderLifecycle();
    const inkFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'Local.ink', {
      type: 'application/octet-stream',
    });

    await api.handleProcessFile(inkFile);

    expect(mockState.callOrder).toEqual([
      'wait:workspace:1',
      'initBridge',
      'openBytes',
    ]);
    const state = useDocumentStore.getState();
    expect(state.documents).toHaveLength(1);
    expect(state.documents[0].name).toBe('Local');
    expect(useUiStore.getState().appView).toBe('workspace');
  });

  it('rolls back placeholder tab and returns to home if cold-start open fails', async () => {
    mockState.openNativeDocumentBytes.mockRejectedValueOnce(new Error('corrupt archive'));
    const alertSpy = vi.spyOn(uiStoreActions, 'alertDialog').mockResolvedValue(undefined);
    const api = renderLifecycle();
    const inkFile = new File([new Uint8Array([1, 2, 3])], 'Broken.ink', {
      type: 'application/octet-stream',
    });

    await api.handleProcessFile(inkFile);

    expect(useDocumentStore.getState().documents).toHaveLength(0);
    expect(useDocumentStore.getState().activeDocumentId).toBeNull();
    expect(useUiStore.getState().appView).toBe('home');
    expect(useUiStore.getState().isLoadingFile).toBe(false);
    alertSpy.mockRestore();
  });
});
