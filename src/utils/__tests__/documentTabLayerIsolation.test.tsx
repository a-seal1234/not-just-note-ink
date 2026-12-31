import React, { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DocumentLifecycleManager,
  useDocumentLifecycle,
} from '../../components/DocumentLifecycleManager';
import { useLayerManager } from '../../hooks/useLayerManager';
import {
  documentStoreActions,
  uiStoreActions,
  useDocumentStore,
  useUiStore,
} from '../../stores';
import { isPixelOnlyVectorLayer, LayerItem, LoadedDocument } from '../../types/editor';
import { createRectFrame } from '../frameEngine';
import { createDefaultStraightRuler } from '../straightRulerMath';
import { globalTimelapseManager } from '../timelapseEngine';

const mockOpenFile = vi.fn();
const mockSaveRecentDocument = vi.fn().mockResolvedValue(undefined);
const mockCloseNativeDocument = vi.fn().mockResolvedValue(true);
const mockSwitchNativeDocument = vi.fn().mockResolvedValue(null);
const mockOpenNativeDocumentFromPath = vi.fn();
const mockOpenNativeDocumentBytes = vi.fn();
const mockIsNativeCanvasActive = vi.fn(() => false);

vi.mock('../imageLoader', () => ({
  openFile: (...args: unknown[]) => mockOpenFile(...args),
}));

vi.mock('../recentDocumentsManager', () => ({
  saveRecentDocument: (...args: unknown[]) => mockSaveRecentDocument(...args),
}));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeEngineBridge')>();
  return {
    ...actual,
    isNativeCanvasActive: () => mockIsNativeCanvasActive(),
    closeNativeDocument: (...args: unknown[]) => mockCloseNativeDocument(...args),
    switchNativeDocument: (...args: unknown[]) => mockSwitchNativeDocument(...args),
    openNativeDocumentFromPath: (...args: unknown[]) => mockOpenNativeDocumentFromPath(...args),
    openNativeDocumentBytes: (...args: unknown[]) => mockOpenNativeDocumentBytes(...args),
    createNativeDocument: vi.fn().mockResolvedValue(null),
    syncNativeLayers: vi.fn().mockResolvedValue(null),
    setNativeActiveLayer: vi.fn().mockResolvedValue(undefined),
    addNativeLayer: vi.fn().mockResolvedValue(null),
    subscribeNativeThumbnails: vi.fn(() => () => {}),
    subscribeNativeCanvasActive: vi.fn(() => () => {}),
    subscribeNativeEngineReady: vi.fn(() => () => {}),
    subscribeNativeStrokeCommitted: vi.fn(() => () => {}),
    getNativeMemoryStats: vi.fn().mockResolvedValue(null),
  };
});

// Minimal DOM shim matching the repo's node-environment React test setup
class MiniNode {
  public parentNode: MiniElement | null = null;
  constructor(
    public nodeType: number,
    public nodeName: string,
    public ownerDocument: MiniDocument
  ) {}
}

class MiniElement extends EventTarget {
  public nodeType = 1;
  public nodeName: string;
  public tagName: string;
  public namespaceURI = 'http://www.w3.org/1999/xhtml';
  public parentNode: MiniElement | null = null;
  public childNodes: Array<MiniElement | MiniNode> = [];
  public style: Record<string, string> = {};
  constructor(
    tag: string,
    public ownerDocument: MiniDocument
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }
  appendChild<T extends MiniElement | MiniNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild<T extends MiniElement | MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniWindow extends EventTarget {
  public HTMLIFrameElement = class HTMLIFrameElement {};
  public HTMLElement = MiniElement;
  public Element = MiniElement;
  public Node = MiniNode;
  public history = {
    pushState: () => {},
    replaceState: () => {},
  };
  public location = { href: 'http://localhost/' };
  public devicePixelRatio = 1;
}

class MiniDocument extends EventTarget {
  public nodeType = 9;
  public defaultView: unknown;
  public documentElement: MiniElement;
  public body: MiniElement;
  public visibilityState = 'visible';
  constructor(win: MiniWindow) {
    super();
    this.defaultView = win;
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }
  hasFocus() {
    return true;
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(): MiniNode {
    return new MiniNode(3, '#text', this);
  }
  createComment(): MiniNode {
    return new MiniNode(8, '#comment', this);
  }
}

function makePsdDocument(name = 'Cube_textures_2K.psd'): LoadedDocument {
  const layers: LayerItem[] = [
    {
      id: 'psd-layer-2',
      name: 'Layer 2',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
      thumbnailUrl: 'data:image/png;base64,layer2',
    },
    {
      id: 'psd-layer-0',
      name: 'Layer 0',
      type: 'raster',
      visible: true,
      opacity: 0.22,
      blendMode: 'multiply',
      locked: false,
      parentId: null,
      thumbnailUrl: 'data:image/png;base64,layer0',
    },
    {
      id: 'psd-layer-1',
      name: 'Layer 1',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
      thumbnailUrl: 'data:image/png;base64,layer1',
    },
  ];
  return {
    name,
    dimensions: { width: 2048, height: 2048, dpi: 300 },
    colorMode: 'color',
    layers,
  };
}

describe('Document tab layer isolation across CLIP/PSD open, switch, and close', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;
  let lifecycleApi: ReturnType<typeof useDocumentLifecycle> | null = null;
  let layerMgrApi: ReturnType<typeof useLayerManager> | null = null;
  let prevDoc: unknown;
  let prevWin: unknown;
  let prevAct: unknown;

  function mountAppHarness() {
    function Harness() {
      const dimensions = useDocumentStore((s) => s.dimensions);
      const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
      const pushHistoryStepRef = useRef(null);
      const resetZoomAndCenter = useRef(vi.fn()).current;
      const resetHistory = useRef(vi.fn()).current;
      const showToast = useRef(vi.fn()).current;

      const layerMgr = useLayerManager({
        dimensions,
        activeSessionId: activeDocumentId,
        pushHistoryStepRef,
      });

      const docLifecycle = useDocumentLifecycle({
        layers: layerMgr.layers,
        layersSessionId: layerMgr.layersSessionId,
        activeLayer: layerMgr.activeLayer,
        activeLayerId: layerMgr.activeLayerId,
        getEffectiveOpacity: layerMgr.getEffectiveOpacity,
        isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
        setActiveLayerId: layerMgr.setActiveLayerId,
        setLayers: layerMgr.setLayers,
        resetToNewCanvas: layerMgr.resetToNewCanvas,
        setDefaultToneFrequency: layerMgr.setDefaultToneFrequency,
        clearDocument: layerMgr.clearDocument,
        loadDocument: layerMgr.loadDocument,
        switchDocumentSession: layerMgr.switchDocumentSession,
        resizeCanvas: layerMgr.resizeCanvas,
        moveLayerContents: layerMgr.moveLayerContents,
        runAfterHistory: (task) => task(),
        copyLayer: layerMgr.copyLayer,
        pasteLayer: layerMgr.pasteLayer,
        deleteLayer: layerMgr.deleteLayer,
        pasteLayerFromFile: layerMgr.pasteLayerFromFile,
        resetZoomAndCenter,
        resetHistory,
        pushHistoryStep: vi.fn(),
        showToast,
      });

      layerMgrApi = layerMgr;
      lifecycleApi = docLifecycle;

      return React.createElement(DocumentLifecycleManager, {
        layers: layerMgr.layers,
        layersSessionId: layerMgr.layersSessionId,
        activeLayerId: layerMgr.activeLayerId,
        resetToNewCanvas: layerMgr.resetToNewCanvas,
        onSelectDocument: docLifecycle.handleSelectDocument,
        onOpenFilePaths: docLifecycle.handleOpenFilePaths,
      });
    }

    act(() => {
      root!.render(React.createElement(Harness));
    });
  }

  /** Startup no longer auto-creates a canvas: create the default 1920×1080 "Untitled" doc explicitly. */
  function createDefaultCanvas() {
    act(() => {
      lifecycleApi!.handleCreateNewCanvas({
        name: 'Untitled',
        width: 1920,
        height: 1080,
        dpi: 300,
        aspectRatioPreset: 'custom',
        aspectRatioX: 16,
        aspectRatioY: 9,
        lockAspectRatio: false,
        colorMode: 'color',
        backgroundColor: '#ffffff',
      });
    });
  }

  beforeEach(() => {
    prevDoc = (globalThis as Record<string, unknown>).document;
    prevWin = (globalThis as Record<string, unknown>).window;
    prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const miniWin = new MiniWindow();
    const miniDoc = new MiniDocument(miniWin);
    (globalThis as Record<string, unknown>).document = miniDoc;
    (globalThis as Record<string, unknown>).window = miniWin;
    (globalThis as Record<string, unknown>).HTMLElement = MiniElement;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = class HTMLIFrameElement {};
    (globalThis as Record<string, unknown>).Element = MiniElement;
    (globalThis as Record<string, unknown>).Node = MiniNode;
    delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;

    container = miniDoc.createElement('div');
    miniDoc.body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);

    useDocumentStore.reset();
    uiStoreActions.setAppView('workspace');
    mockOpenFile.mockReset();
    mockSaveRecentDocument.mockClear();
    mockCloseNativeDocument.mockClear();
    mockSwitchNativeDocument.mockClear();
    mockOpenNativeDocumentFromPath.mockReset();
    mockOpenNativeDocumentBytes.mockReset();
    mockIsNativeCanvasActive.mockReturnValue(false);
    lifecycleApi = null;
    layerMgrApi = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = null;
    container = null;
    (globalThis as Record<string, unknown>).document = prevDoc;
    (globalThis as Record<string, unknown>).window = prevWin;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
  });

  it('keeps solo mode when undo changes no visibility and ends it otherwise', () => {
    mountAppHarness();
    createDefaultCanvas();
    act(() => {
      layerMgrApi!.addLayer('raster');
    });
    const soloId = layerMgrApi!.layers[0].id;
    act(() => layerMgrApi!.toggleSoloLayer(soloId));
    expect(layerMgrApi!.soloLayerId).toBe(soloId);

    const undoTo = (change: (l: LayerItem) => LayerItem) => {
      const beforeLayers = layerMgrApi!.layers;
      const afterLayers = beforeLayers.map(change);
      act(() => {
        layerMgrApi!.applyLayerTreeDelta({ beforeLayers, afterLayers }, 'redo');
      });
    };
    undoTo((l) => (l.id === soloId ? { ...l, name: 'old text' } : l));
    expect(layerMgrApi!.layers[0].name).toBe('old text');
    expect(layerMgrApi!.soloLayerId).toBe(soloId);
    undoTo((l) => ({ ...l, visible: true }));
    expect(layerMgrApi!.soloLayerId).toBeNull();
  });

  it('starts on Home with no documents, opens a PSD as the only tab and clears layers completely on close', async () => {
    // Simulate realistic async delay in attachOrRestoreSession (triggers React flush mid-open)
    vi.spyOn(globalTimelapseManager, 'attachOrRestoreSession').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { enabled: false, frameCount: 0 };
    });

    mountAppHarness();

    // Startup does NOT auto-create an Untitled document
    expect(useDocumentStore.getState().documents).toHaveLength(0);

    // Open a PSD file
    mockOpenFile.mockResolvedValueOnce(makePsdDocument('Cube_textures_2K.psd'));
    const psdFile = new File([new Uint8Array([1, 2, 3, 4])], 'Cube_textures_2K.psd');

    await act(async () => {
      await lifecycleApi!.handleProcessFile(psdFile);
    });

    // The PSD opens as the only tab and is NOT marked dirty
    const afterOpenDocs = useDocumentStore.getState().documents;
    expect(afterOpenDocs).toHaveLength(1);
    expect(afterOpenDocs[0].name).toBe('Cube_textures_2K.psd');
    expect(Boolean(afterOpenDocs[0].isDirty)).toBe(false);
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual(['Layer 2', 'Layer 0', 'Layer 1']);

    // Closing the PSD must clear the Layers list completely and return to home
    const psdDocId = afterOpenDocs[0].id;
    act(() => {
      lifecycleApi!.handleCloseDocument(psdDocId);
    });

    expect(useDocumentStore.getState().documents).toHaveLength(0);
    expect(useDocumentStore.getState().activeDocumentId).toBeNull();
    expect(layerMgrApi!.layers).toEqual([]);
    expect(layerMgrApi!.activeLayerId).toBe('');
    expect(useUiStore.getState().appView).toBe('home');
  });

  it('preserves default document layers when opening a CLIP/PSD alongside it, when selecting it, and after closing the CLIP/PSD', async () => {
    vi.spyOn(globalTimelapseManager, 'attachOrRestoreSession').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { enabled: false, frameCount: 0 };
    });

    mountAppHarness();
    createDefaultCanvas();

    const defaultDocId = useDocumentStore.getState().activeDocumentId!;
    // Simulate user editing the default file so it stays open as a tab alongside opened files
    act(() => {
      layerMgrApi!.addLayer('raster', null, 'My Sketch Layer');
    });
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual([
      'My Sketch Layer',
      'Layer 1',
      'Background',
    ]);
    expect(useDocumentStore.getState().documents[0].isDirty).toBe(true);

    // Open a CLIP file while the edited default file is active
    mockOpenFile.mockResolvedValueOnce(makePsdDocument('Scene.clip'));
    const clipFile = new File([new Uint8Array([9, 8, 7])], 'Scene.clip');

    await act(async () => {
      await lifecycleApi!.handleProcessFile(clipFile);
    });

    const docsAfterOpen = useDocumentStore.getState().documents;
    expect(docsAfterOpen).toHaveLength(2);
    const defaultTab = docsAfterOpen.find((d) => d.id === defaultDocId)!;
    const clipTab = docsAfterOpen.find((d) => d.id !== defaultDocId)!;

    // Default tab MUST keep its own layers & dimensions — never overwritten by Scene.clip
    expect(defaultTab.layers.map((l) => l.name)).toEqual([
      'My Sketch Layer',
      'Layer 1',
      'Background',
    ]);
    expect(defaultTab.dimensions.width).toBe(1920);
    expect(defaultTab.dimensions.height).toBe(1080);

    // Active CLIP tab shows ONLY its own layers and is NOT falsely marked dirty
    expect(useDocumentStore.getState().activeDocumentId).toBe(clipTab.id);
    expect(Boolean(clipTab.isDirty)).toBe(false);
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual(['Layer 2', 'Layer 0', 'Layer 1']);

    // Selecting the default tab WITHOUT closing Scene.clip must display the default tab's layers
    act(() => {
      lifecycleApi!.handleSelectDocument(defaultDocId);
    });
    expect(useDocumentStore.getState().activeDocumentId).toBe(defaultDocId);
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual([
      'My Sketch Layer',
      'Layer 1',
      'Background',
    ]);

    // Switching back to Scene.clip displays Scene.clip's layers again
    act(() => {
      lifecycleApi!.handleSelectDocument(clipTab.id);
    });
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual(['Layer 2', 'Layer 0', 'Layer 1']);

    // Closing Scene.clip switches back to the default tab with ONLY the default tab's layers
    act(() => {
      lifecycleApi!.handleCloseDocument(clipTab.id);
    });
    expect(useDocumentStore.getState().documents).toHaveLength(1);
    expect(useDocumentStore.getState().activeDocumentId).toBe(defaultDocId);
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual([
      'My Sketch Layer',
      'Layer 1',
      'Background',
    ]);
  });

  it('does not overwrite an untouched manual canvas layers/rulers or mark it dirty when opening a PSD or creating a new canvas', async () => {
    vi.spyOn(globalTimelapseManager, 'attachOrRestoreSession').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { enabled: false, frameCount: 0 };
    });

    mountAppHarness();

    // Manually create a fresh canvas with a straight ruler
    act(() => {
      lifecycleApi!.handleCreateNewCanvas({
        name: 'ManualCanvas',
        width: 1200,
        height: 800,
        dpi: 300,
        aspectRatioPreset: 'custom',
        aspectRatioX: 3,
        aspectRatioY: 2,
        lockAspectRatio: false,
        colorMode: 'color',
        backgroundColor: '#ffffff',
      });
    });

    const manualDocId = useDocumentStore.getState().activeDocumentId!;
    const manualRuler = {
      ...createDefaultStraightRuler(100, 100),
      enabled: true,
      angle: 0.5,
    };
    act(() => {
      documentStoreActions.setStraightRuler(manualRuler, { recordHistory: false });
    });
    expect(Boolean(useDocumentStore.getState().documents[0].isDirty)).toBe(false);

    // Create a second canvas — must NOT wipe ManualCanvas's straight ruler or layers
    act(() => {
      lifecycleApi!.handleCreateNewCanvas({
        name: 'SecondCanvas',
        width: 1600,
        height: 900,
        dpi: 300,
        aspectRatioPreset: 'custom',
        aspectRatioX: 16,
        aspectRatioY: 9,
        lockAspectRatio: false,
        colorMode: 'color',
        backgroundColor: '#ffffff',
      });
    });

    const manualAfterNew = useDocumentStore
      .getState()
      .documents.find((d) => d.id === manualDocId)!;
    expect(manualAfterNew.straightRuler).toEqual(manualRuler);
    expect(manualAfterNew.layers.map((l) => l.name)).toEqual(['Layer 1', 'Background']);
    expect(Boolean(manualAfterNew.isDirty)).toBe(false);

    // Switch back to ManualCanvas and open a PSD — ManualCanvas must stay clean and keep its own layers & ruler
    act(() => {
      lifecycleApi!.handleSelectDocument(manualDocId);
    });
    mockOpenFile.mockResolvedValueOnce(makePsdDocument('Textures.psd'));
    await act(async () => {
      await lifecycleApi!.handleProcessFile(
        new File([new Uint8Array([1, 2])], 'Textures.psd')
      );
    });

    const manualAfterPsd = useDocumentStore
      .getState()
      .documents.find((d) => d.id === manualDocId)!;
    expect(Boolean(manualAfterPsd.isDirty)).toBe(false);
    expect(manualAfterPsd.straightRuler).toEqual(manualRuler);
    expect(manualAfterPsd.layers.map((l) => l.name)).toEqual(['Layer 1', 'Background']);
    expect(manualAfterPsd.dimensions).toEqual({ width: 1200, height: 800, dpi: 300 });
  });

  it('rolls back native Rust document if opening fails during async timelapse restoration', async () => {
    mockIsNativeCanvasActive.mockReturnValue(true);
    vi.spyOn(globalTimelapseManager, 'attachOrRestoreSession').mockRejectedValueOnce(
      new Error('Simulated timelapse storage failure')
    );

    mountAppHarness();
    createDefaultCanvas();
    const initialDocId = useDocumentStore.getState().activeDocumentId!;
    const initialLayerNames = layerMgrApi!.layers.map((l) => l.name);

    mockOpenNativeDocumentBytes.mockResolvedValueOnce({
      doc: {
        id: 'doc-failed-psd',
        name: 'Broken.psd',
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        colorMode: 'color',
        defaultToneFrequency: 60,
        layers: [
          {
            id: 'broken-l1',
            name: 'Broken Layer',
            type: 'raster',
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            locked: false,
            parentId: null,
          },
        ],
        activeLayerId: 'broken-l1',
        history: { entries: [], index: 0, canUndo: false, canRedo: false },
        workTimeMs: 0,
      },
      previewDataUrl: null,
      sourceFormat: 'psd',
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      await lifecycleApi!.handleProcessFile(
        new File([new Uint8Array([5, 6, 7])], 'Broken.psd')
      );
    });
    errSpy.mockRestore();

    // Active tab must still be the original initial doc with untouched layers and clean state
    expect(useDocumentStore.getState().activeDocumentId).toBe(initialDocId);
    expect(useDocumentStore.getState().documents).toHaveLength(1);
    expect(Boolean(useDocumentStore.getState().documents[0].isDirty)).toBe(false);
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual(initialLayerNames);
    // Native engine must be rolled back to the previous active doc and the uncommitted doc closed
    expect(mockSwitchNativeDocument).toHaveBeenCalledWith(initialDocId);
    expect(mockCloseNativeDocument).toHaveBeenCalledTimes(1);
  });

  it('creates vector layers with a stroke list, so they do not count as pixel-only', () => {
    mountAppHarness();
    createDefaultCanvas();
    act(() => {
      layerMgrApi!.addLayer('vector');
      layerMgrApi!.addLayer('raster');
    });
    const [raster, vector] = layerMgrApi!.layers;
    expect([vector.type, vector.vectorStrokes, isPixelOnlyVectorLayer(vector)]).toEqual(['vector', [], false]);
    expect([raster.type, 'vectorStrokes' in raster]).toEqual(['raster', false]);
    expect(isPixelOnlyVectorLayer({ type: 'vector' })).toBe(true);
  });

  it('isolates layers on the Windows Desktop native zero-copy PSD/CLIP path and orders native switch before close', async () => {
    mockIsNativeCanvasActive.mockReturnValue(true);
    vi.spyOn(globalTimelapseManager, 'attachOrRestoreSession').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { enabled: false, frameCount: 0 };
    });

    const nativeCallOrder: string[] = [];
    mockSwitchNativeDocument.mockImplementation(async (docId: string) => {
      nativeCallOrder.push(`switch:${docId}`);
      return null;
    });
    mockCloseNativeDocument.mockImplementation(async (docId: string) => {
      nativeCallOrder.push(`close:${docId}`);
      return true;
    });

    mountAppHarness();
    createDefaultCanvas();
    const defaultDocId = useDocumentStore.getState().activeDocumentId!;
    // Edit default doc so both tabs remain open
    act(() => {
      layerMgrApi!.addLayer('raster', null, 'Default Ink');
    });

    mockOpenNativeDocumentFromPath.mockImplementationOnce(async (docId: string) => ({
      doc: {
        id: docId,
        name: 'Cube_textures_2K.psd',
        dimensions: { width: 2048, height: 2048, dpi: 300 },
        colorMode: 'color',
        defaultToneFrequency: 60,
        layers: makePsdDocument('Cube_textures_2K.psd').layers,
        activeLayerId: 'psd-layer-2',
        history: { entries: [], index: 0, canUndo: false, canRedo: false },
        workTimeMs: 0,
      },
      previewDataUrl: null,
      sourceFormat: 'psd',
    }));

    const psdFile = new File([new Uint8Array([1, 2, 3])], 'Cube_textures_2K.psd');
    await act(async () => {
      await lifecycleApi!.handleProcessFile(psdFile, {
        sourcePath: 'C:\\Users\\Artist\\Cube_textures_2K.psd',
      });
    });

    const docs = useDocumentStore.getState().documents;
    expect(docs).toHaveLength(2);
    const psdDocId = useDocumentStore.getState().activeDocumentId!;
    expect(psdDocId).not.toBe(defaultDocId);
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual(['Layer 2', 'Layer 0', 'Layer 1']);

    // Selecting default tab shows default tab layers, NOT PSD layers
    act(() => {
      lifecycleApi!.handleSelectDocument(defaultDocId);
    });
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual(['Default Ink', 'Layer 1', 'Background']);

    // Switch back to PSD and close it — native switch to defaultDocId precedes close of psdDocId
    act(() => {
      lifecycleApi!.handleSelectDocument(psdDocId);
    });
    nativeCallOrder.length = 0;
    act(() => {
      lifecycleApi!.handleCloseDocument(psdDocId);
    });

    expect(useDocumentStore.getState().activeDocumentId).toBe(defaultDocId);
    expect(layerMgrApi!.layers.map((l) => l.name)).toEqual(['Default Ink', 'Layer 1', 'Background']);
    expect(nativeCallOrder).toEqual([`switch:${defaultDocId}`, `close:${psdDocId}`]);
  });

  it('prompts to save instead of closing immediately when clicking close on a dirty document tab', () => {
    mountAppHarness();
    createDefaultCanvas();

    const docId = useDocumentStore.getState().activeDocumentId!;
    act(() => {
      documentStoreActions.markDocumentDirty(docId, true);
    });
    expect(useDocumentStore.getState().documents[0].isDirty).toBe(true);

    // Clicking tab close ('x') on a dirty tab must open the save prompt and keep the tab open
    act(() => {
      lifecycleApi!.handleCloseDocument(docId);
    });
    expect(useDocumentStore.getState().documents).toHaveLength(1);
    expect(useUiStore.getState().appClosePrompt).toEqual({
      isOpen: true,
      mode: 'document',
      step: 'per-canvas',
      pendingDocIds: [docId],
      currentIndex: 0,
      isBusy: false,
    });

    // Confirming close via handleForceCloseDocument closes the tab cleanly
    act(() => {
      uiStoreActions.resetAppClosePrompt();
      lifecycleApi!.handleForceCloseDocument(docId);
    });
    expect(useDocumentStore.getState().documents).toHaveLength(0);
    expect(useDocumentStore.getState().activeDocumentId).toBeNull();
  });

  it('copies nested layers into the new frame folder when a frame is divided', () => {
    mountAppHarness();
    createDefaultCanvas();

    const base = { visible: true, opacity: 1, blendMode: 'normal' as const, locked: false };
    let folderId = '';
    act(() => {
      const created = layerMgrApi!.createFrameFolder(
        [createRectFrame('', 100, 100, 800, 800, { dpi: 300 })],
        undefined,
        false
      );
      folderId = created.folder.id;
    });
    const withNested: LayerItem[] = layerMgrApi!.layers.flatMap((l) =>
      l.id === folderId
        ? [
            l,
            { ...base, id: 'group', name: 'Group', type: 'folder' as const, parentId: folderId },
            { ...base, id: 'ink', name: 'Ink', type: 'raster' as const, parentId: 'group' },
          ]
        : [l]
    );
    act(() => {
      layerMgrApi!.loadDocument({
        name: 'Nested',
        dimensions: { width: 1920, height: 1080, dpi: 300 },
        colorMode: 'color',
        layers: withNested,
      });
    });

    let result: ReturnType<ReturnType<typeof useLayerManager>['divideFrameFolder']> | null = null;
    act(() => {
      result = layerMgrApi!.divideFrameFolder(
        folderId,
        { x: 50, y: 500 },
        { x: 950, y: 500 },
        300,
        'split-folders'
      );
    });
    expect(result!.divided).toBe(true);

    const after = layerMgrApi!.layers;
    const frameFolders = after.filter((l) => l.type === 'frame-folder');
    expect(frameFolders).toHaveLength(2);
    expect(new Set(after.map((l) => l.id)).size).toBe(after.length);
    for (const folder of frameFolders) {
      expect(folder.comicFrames).toHaveLength(1);
      const groups = after.filter((l) => l.parentId === folder.id);
      expect(groups.map((l) => l.name)).toEqual(['Group']);
      expect(after.filter((l) => l.parentId === groups[0].id).map((l) => l.name)).toEqual(['Ink']);
    }

    act(() => {
      layerMgrApi!.applyLayerTreeDelta(result!.layerTreeDelta!, 'undo');
    });
    expect(layerMgrApi!.layers.map((l) => l.id)).toEqual(withNested.map((l) => l.id));
    act(() => {
      layerMgrApi!.applyLayerTreeDelta(result!.layerTreeDelta!, 'redo');
    });
    expect(layerMgrApi!.layers.map((l) => l.id)).toEqual(after.map((l) => l.id));
  });
});
