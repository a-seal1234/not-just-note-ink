import { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DocumentLifecycleManager,
  useDocumentLifecycle,
} from '../../components/DocumentLifecycleManager';
import { useLayerManager } from '../../hooks/useLayerManager';
import { documentStoreActions, uiStoreActions, useDocumentStore } from '../../stores';
import { AnimationTimeline, LayerItem } from '../../types/editor';
import { globalTimelapseManager } from '../timelapseEngine';
import { createDisabledAnimationTimelineMarker } from '../animationEngine';

const callOrder: string[] = [];
const mockSyncNativeDocumentMeta = vi.fn().mockImplementation(async () => {
  callOrder.push('syncNativeDocumentMeta');
});
const mockSaveNativeInkDocument = vi.fn().mockImplementation(async (_docId: string, path: string) => {
  callOrder.push('saveNativeInkDocument');
  return {
    path,
    bytesWritten: 2048,
    previewDataUrl: null,
    tileCount: 4,
    maskCount: 0,
  };
});
const mockSaveNativeInkDocumentWithDialog = vi.fn().mockImplementation(async () => {
  callOrder.push('saveNativeInkDocumentWithDialog');
  return {
    path: 'C:\\Art\\test.ink',
    bytesWritten: 2048,
    previewDataUrl: null,
    tileCount: 4,
    maskCount: 0,
  };
});
const mockOpenNativeDocumentFromPath = vi.fn();
const mockOpenNativeDocumentBytes = vi.fn();
const mockIsNativeCanvasActive = vi.fn(() => true);
const mockSetNativeActiveLayer = vi.fn().mockResolvedValue(undefined);

vi.mock('../recentDocumentsManager', () => ({
  saveRecentDocument: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeEngineBridge')>();
  return {
    ...actual,
    isNativeCanvasActive: () => mockIsNativeCanvasActive(),
    syncNativeDocumentMeta: (...args: unknown[]) => mockSyncNativeDocumentMeta(...args),
    saveNativeInkDocument: (...args: unknown[]) =>
      mockSaveNativeInkDocument(...(args as [string, string])),
    saveNativeInkDocumentWithDialog: (...args: unknown[]) =>
      mockSaveNativeInkDocumentWithDialog(...args),
    openNativeDocumentFromPath: (...args: unknown[]) => mockOpenNativeDocumentFromPath(...args),
    openNativeDocumentBytes: (...args: unknown[]) => mockOpenNativeDocumentBytes(...args),
    createNativeDocument: vi.fn().mockResolvedValue(null),
    syncNativeLayers: vi.fn().mockResolvedValue(null),
    setNativeActiveLayer: (...args: unknown[]) => mockSetNativeActiveLayer(...args),
    addNativeLayer: vi.fn().mockResolvedValue(null),
    closeNativeDocument: vi.fn().mockResolvedValue(true),
    switchNativeDocument: vi.fn().mockResolvedValue(null),
    subscribeNativeThumbnails: vi.fn(() => () => {}),
    subscribeNativeCanvasActive: vi.fn(() => () => {}),
    subscribeNativeEngineReady: vi.fn(() => () => {}),
    subscribeNativeStrokeCommitted: vi.fn(() => () => {}),
    getNativeMemoryStats: vi.fn().mockResolvedValue(null),
  };
});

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
  public history = { pushState: () => {}, replaceState: () => {} };
  public location = { href: 'http://localhost/' };
  public devicePixelRatio = 1;
}

class MiniDocument extends EventTarget {
  public nodeType = 9;
  public nodeName = '#document';
  public activeElement: MiniElement | null = null;
  public body: MiniElement;
  public documentElement: MiniElement;
  public defaultView: MiniWindow;
  constructor(win: MiniWindow) {
    super();
    this.defaultView = win;
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string) {
    return new MiniNode(3, text, this);
  }
  createComment(text: string) {
    return new MiniNode(8, text, this);
  }
}

function makeCelLayers(count: number): LayerItem[] {
  const out: LayerItem[] = [];
  for (let n = count; n >= 1; n--) {
    out.push({
      id: `layer-cel-${n}-1700000000000-${n}`,
      name: `Cel Frame ${n}`,
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      collapsed: false,
      parentId: null,
    });
  }
  out.push({
    id: 'layer-bg',
    name: 'Background',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: true,
    collapsed: false,
    parentId: null,
  });
  return out;
}

describe('Animation timeline .ink save, load & orphaned cel recovery', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  const prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;

  let container: MiniElement;
  let root: Root | null = null;
  let lifecycleApi: ReturnType<typeof useDocumentLifecycle> | null = null;
  let layerMgrApi: ReturnType<typeof useLayerManager> | null = null;

  beforeEach(() => {
    callOrder.length = 0;
    mockSyncNativeDocumentMeta.mockClear();
    mockSaveNativeInkDocument.mockClear();
    mockSaveNativeInkDocumentWithDialog.mockClear();
    mockOpenNativeDocumentFromPath.mockReset();
    mockOpenNativeDocumentBytes.mockReset();
    mockSetNativeActiveLayer.mockClear();
    mockIsNativeCanvasActive.mockReturnValue(true);

    const win = new MiniWindow();
    const doc = new MiniDocument(win);
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    container = doc.createElement('div');
    doc.body.appendChild(container);

    useDocumentStore.reset();
    uiStoreActions.clearToast();
    vi.spyOn(globalTimelapseManager, 'attachOrRestoreSession').mockResolvedValue({
      enabled: false,
      frameCount: 0,
    });
    vi.spyOn(globalTimelapseManager, 'linkDocumentSave').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.restoreAllMocks();
    useDocumentStore.reset();
    g.window = prevWin;
    g.document = prevDoc;
    g.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  });

  function Harness() {
    const dimensions = useDocumentStore((s) => s.dimensions);
    const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
    const pushHistoryStepRef = useRef(null);
    const showToast = useRef(vi.fn()).current;
    const resetZoomAndCenter = useRef(vi.fn()).current;
    const resetHistory = useRef(vi.fn()).current;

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

    return (
      <DocumentLifecycleManager
        layers={layerMgr.layers}
        layersSessionId={layerMgr.layersSessionId}
        activeLayerId={layerMgr.activeLayerId}
        resetToNewCanvas={layerMgr.resetToNewCanvas}
        onSelectDocument={docLifecycle.handleSelectDocument}
        onOpenFilePaths={docLifecycle.handleOpenFilePaths}
      />
    );
  }

  it('syncs animationTimeline (with isPlaying=false) to Rust BEFORE Ctrl+S native .ink save', async () => {
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(<Harness />);
    });

    const layers = makeCelLayers(5);
    const timeline: AnimationTimeline = {
      fps: 12,
      totalFrames: 24,
      currentFrame: 2,
      cels: {
        0: layers[4].id,
        1: layers[3].id,
        2: layers[2].id,
        3: layers[1].id,
        4: layers[0].id,
      },
      onionSkin: {
        enabled: true,
        prevFrames: 2,
        nextFrames: 2,
        prevTint: '#00bcd4',
        nextTint: '#ec4899',
        opacity: 0.35,
      },
      isPlaying: true,
      loop: true,
    };

    await act(async () => {
      documentStoreActions.commitDocumentState({
        documents: [
          {
            id: 'doc-anim-save',
            name: 'test.ink',
            dimensions: { width: 1920, height: 1080, dpi: 300 },
            colorMode: 'color',
            layers,
            activeLayerId: layers[2].id,
            animation: timeline,
            savedFileInfo: {
              name: 'test.ink',
              path: 'C:\\Art\\test.ink',
              extension: '.ink',
            },
            sourcePath: 'C:\\Art\\test.ink',
            isDirty: true,
          },
        ],
        activeDocumentId: 'doc-anim-save',
        dimensions: { width: 1920, height: 1080, dpi: 300 },
        colorMode: 'color',
        documentName: 'test.ink',
        activeLayerId: layers[2].id,
        savedFileInfo: {
          name: 'test.ink',
          path: 'C:\\Art\\test.ink',
          extension: '.ink',
        },
        animationTimeline: timeline,
      });
    });

    await act(async () => {
      await lifecycleApi!.handleSave();
    });

    expect(mockSyncNativeDocumentMeta).toHaveBeenCalledTimes(1);
    expect(mockSaveNativeInkDocument).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['syncNativeDocumentMeta', 'saveNativeInkDocument']);
    expect(mockSyncNativeDocumentMeta).toHaveBeenCalledWith(
      'doc-anim-save',
      expect.objectContaining({
        animationTimeline: expect.objectContaining({
          fps: 12,
          totalFrames: 24,
          currentFrame: 2,
          cels: timeline.cels,
          isPlaying: false,
        }),
      })
    );
  });

  it('auto-recovers orphaned cel layers when opening a .ink file saved without animationTimeline', async () => {
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(<Harness />);
    });

    const celLayers = makeCelLayers(20);
    mockOpenNativeDocumentBytes.mockResolvedValue({
      doc: {
        id: 'opened-broken',
        name: 'test.ink',
        dimensions: { width: 1920, height: 1080, dpi: 300 },
        colorMode: 'color',
        layers: celLayers.map((l) => ({
          id: l.id,
          name: l.name,
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: l.locked,
          collapsed: false,
          parentId: null,
        })),
        activeLayerId: celLayers[0].id,
        animationTimeline: null,
        workTimeMs: 1200,
      },
      previewDataUrl: null,
      fileSizeBytes: 4096,
    });

    const fakeInkFile = {
      name: 'test.ink',
      arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
    } as unknown as File;

    await act(async () => {
      await lifecycleApi!.handleProcessFile(fakeInkFile);
    });

    const state = useDocumentStore.getState();
    expect(state.animationTimeline).not.toBeNull();
    expect(Object.keys(state.animationTimeline!.cels)).toHaveLength(20);
    expect(state.animationTimeline!.cels[0]).toBe('layer-cel-1-1700000000000-1');
    expect(state.animationTimeline!.cels[19]).toBe('layer-cel-20-1700000000000-20');
    // Active layer is the frame 1 cel, not the hidden top cel (Cel Frame 20)
    expect(layerMgrApi!.activeLayerId).toBe('layer-cel-1-1700000000000-1');
  });

  it('keeps the timeline off when opening a .ink saved with the timeline turned off', async () => {
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(<Harness />);
    });

    const celLayers = makeCelLayers(20);
    mockOpenNativeDocumentBytes.mockResolvedValue({
      doc: {
        id: 'opened-timeline-off',
        name: 'off.ink',
        dimensions: { width: 1920, height: 1080, dpi: 300 },
        colorMode: 'color',
        layers: celLayers.map((l) => ({
          id: l.id,
          name: l.name,
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: l.locked,
          collapsed: false,
          parentId: null,
        })),
        activeLayerId: celLayers[0].id,
        animationTimeline: createDisabledAnimationTimelineMarker(),
        workTimeMs: 100,
      },
      previewDataUrl: null,
      fileSizeBytes: 4096,
    });

    const fakeInkFile = {
      name: 'off.ink',
      arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
    } as unknown as File;

    await act(async () => {
      await lifecycleApi!.handleProcessFile(fakeInkFile);
    });

    const state = useDocumentStore.getState();
    expect(state.animationTimeline).toBeNull();
    expect(state.documents.find((d) => d.name.startsWith('off'))?.animation).toBeNull();
    // No timeline was rebuilt and pushed back to the native document
    const pushedTimelines = mockSyncNativeDocumentMeta.mock.calls
      .map((call) => (call[1] as { animationTimeline?: unknown } | undefined)?.animationTimeline)
      .filter((tl) => tl && !(tl as { disabled?: boolean }).disabled);
    expect(pushedTimelines).toHaveLength(0);
  });

  it('restores saved animationTimeline on .ink open and activates the current frame cel', async () => {
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(<Harness />);
    });

    const celLayers = makeCelLayers(4);
    const savedAnim: AnimationTimeline = {
      fps: 24,
      totalFrames: 30,
      currentFrame: 2,
      cels: {
        0: celLayers[3].id,
        1: celLayers[2].id,
        2: celLayers[1].id,
        3: celLayers[0].id,
      },
      onionSkin: {
        enabled: true,
        prevFrames: 2,
        nextFrames: 1,
        prevTint: '#00bcd4',
        nextTint: '#ec4899',
        opacity: 0.4,
      },
      isPlaying: true,
      loop: false,
    };

    mockOpenNativeDocumentBytes.mockResolvedValue({
      doc: {
        id: 'opened-valid-anim',
        name: 'valid_anim.ink',
        dimensions: { width: 1920, height: 1080, dpi: 300 },
        colorMode: 'color',
        layers: celLayers.map((l) => ({
          id: l.id,
          name: l.name,
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: l.locked,
          collapsed: false,
          parentId: null,
        })),
        activeLayerId: celLayers[0].id,
        animationTimeline: savedAnim,
        workTimeMs: 500,
      },
      previewDataUrl: null,
      fileSizeBytes: 2048,
    });

    const fakeInkFile = {
      name: 'valid_anim.ink',
      arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
    } as unknown as File;

    await act(async () => {
      await lifecycleApi!.handleProcessFile(fakeInkFile);
    });

    const state = useDocumentStore.getState();
    expect(state.animationTimeline?.fps).toBe(24);
    expect(state.animationTimeline?.totalFrames).toBe(30);
    expect(state.animationTimeline?.currentFrame).toBe(2);
    expect(state.animationTimeline?.isPlaying).toBe(false);
    expect(state.animationTimeline?.cels).toEqual(savedAnim.cels);
    // Current frame is 2 (celLayers[1]), so celLayers[1] should be active instead of celLayers[0]
    expect(layerMgrApi!.activeLayerId).toBe(celLayers[1].id);
  });

  it('keeps documents[active].animation in sync when documentStoreActions.setAnimationTimeline is called', () => {
    documentStoreActions.commitDocumentState({
      documents: [
        {
          id: 'doc-sync-1',
          name: 'sync.ink',
          dimensions: { width: 800, height: 600, dpi: 300 },
          colorMode: 'color',
          layers: [],
          activeLayerId: '',
          animation: null,
        },
      ],
      activeDocumentId: 'doc-sync-1',
      animationTimeline: null,
    });

    const nextTl: AnimationTimeline = {
      fps: 24,
      totalFrames: 48,
      currentFrame: 1,
      cels: { 0: 'cel-a', 1: 'cel-b' },
      onionSkin: {
        enabled: true,
        prevFrames: 2,
        nextFrames: 2,
        prevTint: '#00bcd4',
        nextTint: '#ec4899',
        opacity: 0.35,
      },
      isPlaying: false,
      loop: true,
    };

    documentStoreActions.setAnimationTimeline(nextTl);
    const st = useDocumentStore.getState();
    expect(st.animationTimeline).toEqual(nextTl);
    expect(st.documents[0].animation).toEqual(nextTl);
  });
});
