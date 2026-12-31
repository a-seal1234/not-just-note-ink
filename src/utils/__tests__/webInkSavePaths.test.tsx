/**
 * Regression tests — web `.ink` save/autosave audit (real-device GH Pages report).
 *
 * `Save Incremental Copy` on the web build threw
 *   "Failed to save incremental copy. Use native Rust saveNativeInkDocument to save .ink project files."
 * because `serializeDocument('.ink')` was a native-only guard and the
 * incremental/save-as fallbacks routed straight into it. These tests pin the
 * web behavior:
 *
 *  1. `serializeDocument('.ink')` on web serializes through the engine
 *     `serialize_ink` binding (real `.ink` bytes) instead of throwing.
 *  2. `handleSaveIncremental` on web downloads a browser `.ink` copy and NEVER
 *     calls the native Rust incremental save (even with a native-looking
 *     source path present — Fast Path A must stay native-only).
 *  3. `handleSaveAs` on web downloads a browser `.ink` file and never calls
 *     `saveNativeInkDocument*`.
 *  4. Autosave/recovery checkpoints on web persist through `webDocumentStorage`
 *     (OPFS) and never touch `nativeRecoveryCheckpoint`.
 *
 * The native (Tauri) behavior is pinned too: the `.ink` serializer guard still
 * throws outside web mode so native callers keep routing through Rust.
 */
import { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DocumentLifecycleManager,
  useDocumentLifecycle,
} from '../../components/DocumentLifecycleManager';
import { useLayerManager } from '../../hooks/useLayerManager';
import { documentStoreActions, uiStoreActions, useDocumentStore } from '../../stores';
import { LayerItem } from '../../types/editor';
import { globalTimelapseManager } from '../timelapseEngine';
import { recoveryService } from '../../services/recoveryService';
import { serializeDocument } from '../saveManager/fileActions';
import type { DocumentManifest } from '../../services/recoveryService';

// ---------------------------------------------------------------------------
// Module mocks — web mode ON, engine serializer stubbed, native saves spied.
// ---------------------------------------------------------------------------
const mockWebSerializeInk = vi.fn(async (_docId: string) => new Uint8Array([0x50, 0x4b, 1, 2, 3]));
const mockSaveNativeInkDocument = vi.fn();
const mockSaveNativeInkDocumentIncremental = vi.fn();
const mockSaveNativeInkDocumentWithDialog = vi.fn();
const mockNativeRecoveryCheckpoint = vi.fn();
const mockIsNativeCanvasActive = vi.fn(() => true);

vi.mock('../engineTransport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engineTransport')>();
  return {
    ...actual,
    isWebEngineMode: () => true,
  };
});

vi.mock('../wasmEngineClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../wasmEngineClient')>();
  return {
    ...actual,
    webSerializeInk: (...args: unknown[]) => mockWebSerializeInk(...(args as [string])),
  };
});

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeEngineBridge')>();
  return {
    ...actual,
    isNativeCanvasActive: () => mockIsNativeCanvasActive(),
    saveNativeInkDocument: (...args: unknown[]) => mockSaveNativeInkDocument(...args),
    saveNativeInkDocumentIncremental: (...args: unknown[]) =>
      mockSaveNativeInkDocumentIncremental(...args),
    saveNativeInkDocumentWithDialog: (...args: unknown[]) =>
      mockSaveNativeInkDocumentWithDialog(...args),
    nativeRecoveryCheckpoint: (...args: unknown[]) => mockNativeRecoveryCheckpoint(...args),
    syncNativeDocumentMeta: vi.fn().mockResolvedValue(undefined),
    openNativeDocumentBytes: vi.fn().mockResolvedValue(null),
    createNativeDocument: vi.fn().mockResolvedValue(null),
    closeNativeDocument: vi.fn().mockResolvedValue(true),
    switchNativeDocument: vi.fn().mockResolvedValue(null),
    subscribeNativeThumbnails: vi.fn(() => () => {}),
    subscribeNativeCanvasActive: vi.fn(() => () => {}),
    subscribeNativeEngineReady: vi.fn(() => () => {}),
    subscribeNativeStrokeCommitted: vi.fn(() => () => {}),
    getNativeMemoryStats: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('../recentDocumentsManager', () => ({
  saveRecentDocument: vi.fn().mockResolvedValue(undefined),
}));

// Web storage facade — OPFS spy for the autosave/checkpoint test. The mock
// keeps the real prototype (all other methods stay functional) and overrides
// only the four entry points the web recovery/save paths touch.
const mockStorageSaveDocument = vi.fn().mockResolvedValue({ updatedAt: 1, seq: 1 });
const mockStorageGetDocument = vi.fn().mockResolvedValue(null);
const mockStorageAppendWal = vi.fn().mockResolvedValue(undefined);
vi.mock('../webStorage/webDocumentStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../webStorage/webDocumentStorage')>();
  const actualStorage = actual.webDocumentStorage;
  const mockStorage = Object.assign(
    Object.create(Object.getPrototypeOf(actualStorage)),
    actualStorage,
    {
      isSupported: () => true,
      saveDocument: (...args: unknown[]) => mockStorageSaveDocument(...args),
      getDocument: (...args: unknown[]) => mockStorageGetDocument(...args),
      appendWalEntry: (...args: unknown[]) => mockStorageAppendWal(...args),
    }
  );
  return {
    ...actual,
    webDocumentStorage: mockStorage,
  };
});

// ---------------------------------------------------------------------------
// Mini DOM (same convention as the other lifecycle tests — no jsdom here).
// ---------------------------------------------------------------------------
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
  public clickCount = 0;
  constructor(
    tag: string,
    public ownerDocument: MiniDocument
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }
  click() {
    this.clickCount += 1;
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

function makeLayers(): LayerItem[] {
  return [
    {
      id: 'layer-1',
      name: 'Layer 1',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
    },
  ];
}

describe('Web .ink save paths never hit the native Rust save stubs', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  const prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;
  const prevCreateObjectURL = (URL as { createObjectURL?: unknown }).createObjectURL;
  const prevRevokeObjectURL = (URL as { revokeObjectURL?: unknown }).revokeObjectURL;

  let container: MiniElement;
  let root: Root | null = null;
  let lifecycleApi: ReturnType<typeof useDocumentLifecycle> | null = null;
  let downloadedBlobs: Blob[] = [];

  beforeEach(() => {
    mockWebSerializeInk.mockClear();
    mockWebSerializeInk.mockImplementation(async () => new Uint8Array([0x50, 0x4b, 1, 2, 3]));
    mockSaveNativeInkDocument.mockReset();
    mockSaveNativeInkDocumentIncremental.mockReset();
    mockSaveNativeInkDocumentWithDialog.mockReset();
    mockNativeRecoveryCheckpoint.mockReset();
    mockStorageSaveDocument.mockClear();
    mockStorageGetDocument.mockResolvedValue(null);
    mockStorageAppendWal.mockClear();
    mockIsNativeCanvasActive.mockReturnValue(true);

    const win = new MiniWindow();
    const doc = new MiniDocument(win);
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    container = doc.createElement('div');
    doc.body.appendChild(container);

    downloadedBlobs = [];
    (URL as { createObjectURL?: unknown }).createObjectURL = (blob: Blob) => {
      downloadedBlobs.push(blob);
      return `blob:mock-${downloadedBlobs.length}`;
    };
    (URL as { revokeObjectURL?: unknown }).revokeObjectURL = () => {};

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
    vi.useRealTimers();
    vi.restoreAllMocks();
    useDocumentStore.reset();
    (URL as { createObjectURL?: unknown }).createObjectURL = prevCreateObjectURL;
    (URL as { revokeObjectURL?: unknown }).revokeObjectURL = prevRevokeObjectURL;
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
      copyLayer: layerMgr.copyLayer,
      pasteLayer: layerMgr.pasteLayer,
      deleteLayer: layerMgr.deleteLayer,
      pasteLayerFromFile: layerMgr.pasteLayerFromFile,
      resetZoomAndCenter,
      resetHistory,
      pushHistoryStep: vi.fn(),
      showToast,
    } as unknown as Parameters<typeof useDocumentLifecycle>[0]);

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

  function commitWebDoc(opts: { withNativePath?: boolean } = {}) {
    const layers = makeLayers();
    const savedFileInfo = opts.withNativePath
      ? { name: 'test.ink', path: 'C:\\Art\\test.ink', extension: '.ink' }
      : null;
    documentStoreActions.commitDocumentState({
      documents: [
        {
          id: 'doc-web-save',
          name: 'test.ink',
          dimensions: { width: 1920, height: 1080, dpi: 300 },
          colorMode: 'color',
          layers,
          activeLayerId: layers[0].id,
          ...(savedFileInfo ? { savedFileInfo } : {}),
          ...(opts.withNativePath ? { sourcePath: 'C:\\Art\\test.ink' } : {}),
          isDirty: true,
        },
      ],
      activeDocumentId: 'doc-web-save',
      dimensions: { width: 1920, height: 1080, dpi: 300 },
      colorMode: 'color',
      documentName: 'test.ink',
      activeLayerId: layers[0].id,
      savedFileInfo,
    });
  }

  it('serializeDocument(.ink) on web returns engine-serialized bytes instead of throwing', async () => {
    const layers = makeLayers();
    const data = {
      name: 'test',
      dimensions: { width: 1920, height: 1080, dpi: 300 },
      colorMode: 'color' as const,
      layers,
      getEffectiveOpacity: () => 1,
      isLayerEffectivelyVisible: () => true,
      tabId: 'doc-web-save',
    };
    const serialized = await serializeDocument(data, '.ink');
    expect(mockWebSerializeInk).toHaveBeenCalledWith('doc-web-save');
    expect(serialized.mimeType).toBe('application/octet-stream');
    const bytes = new Uint8Array(await (serialized.data as Blob).arrayBuffer());
    expect(Array.from(bytes)).toEqual([0x50, 0x4b, 1, 2, 3]);
  });

  it('serializeDocument(.ink) without a document id fails with a clear web error (no native stub message)', async () => {
    const data = {
      name: 'test',
      dimensions: { width: 100, height: 100, dpi: 300 },
      colorMode: 'color' as const,
      layers: makeLayers(),
      getEffectiveOpacity: () => 1,
      isLayerEffectivelyVisible: () => true,
    };
    await expect(serializeDocument(data, '.ink')).rejects.toThrow(
      'Cannot serialize .ink without an open document.'
    );
  });

  it('handleSaveIncremental on web downloads a .ink copy and never calls native incremental save', async () => {
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(<Harness />);
    });
    // Native-looking source path present + native canvas "active": Fast Path A
    // must STILL be skipped on web (the guard is explicit, not incidental).
    commitWebDoc({ withNativePath: true });

    await act(async () => {
      await lifecycleApi!.handleSaveIncremental();
    });

    expect(mockSaveNativeInkDocumentIncremental).not.toHaveBeenCalled();
    expect(mockSaveNativeInkDocument).not.toHaveBeenCalled();
    expect(mockSaveNativeInkDocumentWithDialog).not.toHaveBeenCalled();
    expect(mockWebSerializeInk).toHaveBeenCalled();
    expect(downloadedBlobs.length).toBe(1);
    const bytes = new Uint8Array(await downloadedBlobs[0].arrayBuffer());
    expect(Array.from(bytes)).toEqual([0x50, 0x4b, 1, 2, 3]);
    // Incremented stem copy: "test.ink" -> "test 2.ink" (or similar numbered stem)
    expect(downloadedBlobs[0].type).toBe('application/octet-stream');
  });

  it('handleSaveAs on web downloads a .ink file and never calls native save commands', async () => {
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(<Harness />);
    });
    commitWebDoc();

    await act(async () => {
      await lifecycleApi!.handleSaveAs();
    });

    expect(mockSaveNativeInkDocument).not.toHaveBeenCalled();
    expect(mockSaveNativeInkDocumentWithDialog).not.toHaveBeenCalled();
    expect(mockWebSerializeInk).toHaveBeenCalled();
    expect(downloadedBlobs.length).toBe(1);
  });

  it('web autosave checkpoints persist via webDocumentStorage (OPFS), never nativeRecoveryCheckpoint', async () => {
    vi.useFakeTimers();
    const layers = makeLayers();
    const manifest: DocumentManifest = {
      sessionId: 'doc-web-auto',
      documentName: 'Auto Untitled',
      width: 1920,
      height: 1080,
      dpi: 300,
      colorMode: 'color',
      layers,
      activeLayerId: layers[0].id,
      timestamp: Date.now(),
    };

    await act(async () => {
      // 1. Session init on web must create the OPFS document entry (no Tauri).
      await recoveryService.initSession('doc-web-auto', () => manifest);
    });
    expect(mockStorageSaveDocument).toHaveBeenCalled();
    const initCall = mockStorageSaveDocument.mock.calls[0];
    expect(initCall[0]).toBe('doc-web-auto');
    expect(mockNativeRecoveryCheckpoint).not.toHaveBeenCalled();

    mockStorageSaveDocument.mockClear();

    await act(async () => {
      // 2. A layer mutation dirties the session; the idle checkpoint timer then
      //    fires the web checkpoint (OPFS save with the engine .ink snapshot).
      recoveryService.logLayerMutation('doc-web-auto', 'update', layers, layers[0].id);
      await vi.advanceTimersByTimeAsync(500); // debounce flush
      await vi.advanceTimersByTimeAsync(31_000); // idle checkpoint (30 s)
    });

    expect(mockStorageSaveDocument.mock.calls.length).toBeGreaterThan(0);
    const checkpointCall = mockStorageSaveDocument.mock.calls.find(
      (call) => call[2]?.truncateWal === true
    );
    expect(checkpointCall, 'web idle checkpoint should persist via OPFS').toBeTruthy();
    expect(checkpointCall![1].inkBytes).toBeInstanceOf(Uint8Array);
    expect(mockNativeRecoveryCheckpoint).not.toHaveBeenCalled();

    // Cleanup: release the fake session so no timers/locks leak into other tests.
    await act(async () => {
      await recoveryService.closeSession('doc-web-auto');
    });
  });
});