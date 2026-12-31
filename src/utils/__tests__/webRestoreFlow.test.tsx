/**
 * Regression tests — web startup session-restore flow + ink-wasm preload
 * (real-device GH Pages report).
 *
 * The native app's startup "Restore Unsaved Session" prompt is reused on web
 * (no new dialog). Two gaps were pinned/fixed here:
 *
 *  1. Clicking Restore on the welcome screen (canvas not mounted → engine not
 *     initialized) used to fail with "ink-wasm engine not initialized" because
 *     `openNativeDocumentBytes` → `webOpenInkBytes` rejected on `wasmReady()`.
 *     The web restore branch now enters the workspace first, waits for the
 *     engine, and only then hydrates the `.ink` snapshot — with the loading
 *     guard held so the engine-ready auto-hydration cannot clobber the
 *     restored layers.
 *  2. `ink-wasm` is eagerly preloaded at startup (main.tsx, web-only gate) so
 *     the module fetch is off the first-canvas critical path.
 */
import { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DocumentLifecycleManager,
  useDocumentLifecycle,
} from '../../components/DocumentLifecycleManager';
import { useLayerManager } from '../../hooks/useLayerManager';
import {
  uiStoreActions,
  useDocumentStore,
  useUiStore,
} from '../../stores';
import { LayerItem } from '../../types/editor';
import { recoveryService } from '../../services/recoveryService';
import { webDocumentStorage } from '../webStorage/webDocumentStorage';
import { preloadInkWasm } from '../wasmEngineClient';
import type { CrashedSessionInfo } from '../../services/recoveryService';

// ---------------------------------------------------------------------------
// Module mocks — web mode ON; engine readiness is configurable per test.
// ---------------------------------------------------------------------------
const engineState = {
  backendActive: false,
  waitForReady: async (_timeoutMs?: number) => true,
};
const mockOpenNativeDocumentBytes = vi.fn().mockResolvedValue(null);

vi.mock('../engineTransport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engineTransport')>();
  return {
    ...actual,
    isWebEngineMode: () => true,
    isEngineBackendActive: () => engineState.backendActive,
    waitForWebEngineReady: (...args: unknown[]) =>
      engineState.waitForReady(...(args as [number | undefined])),
  };
});

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeEngineBridge')>();
  return {
    ...actual,
    openNativeDocumentBytes: (...args: unknown[]) => mockOpenNativeDocumentBytes(...args),
    isNativeCanvasActive: () => false,
    syncNativeDocumentMeta: vi.fn().mockResolvedValue(undefined),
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

const RESTORE_SESSION: CrashedSessionInfo = {
  session_id: 'doc-restore-1',
  timestamp: 1_700_000_000_000,
  pid: 0,
  manifest_json: null,
  has_thumbnail: false,
  thumbnail_data_url: null,
};

function restoredManifestLayers(): LayerItem[] {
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

describe('Web startup session restore (existing native flow) + ink-wasm preload', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  const prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;

  let container: MiniElement;
  let root: Root | null = null;
  let lifecycleApi: ReturnType<typeof useDocumentLifecycle> | null = null;

  beforeEach(() => {
    engineState.backendActive = false;
    engineState.waitForReady = async () => true;
    mockOpenNativeDocumentBytes.mockReset();
    mockOpenNativeDocumentBytes.mockResolvedValue(null);

    const win = new MiniWindow();
    const doc = new MiniDocument(win);
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    container = doc.createElement('div');
    doc.body.appendChild(container);

    useDocumentStore.reset();
    uiStoreActions.clearToast();

    // OPFS replay: manifest + one uncheckpointed WAL-free snapshot.
    const layers = restoredManifestLayers();
    vi.spyOn(recoveryService, 'loadSessionData').mockResolvedValue({
      session_id: RESTORE_SESSION.session_id,
      manifest_json: JSON.stringify({
        documentName: 'Restored Art',
        width: 1920,
        height: 1080,
        dpi: 300,
        colorMode: 'color',
        layers,
        activeLayerId: layers[0].id,
        workTimeMs: 0,
      }),
      base_snapshot: null,
      wal_entries: [],
    });
    vi.spyOn(webDocumentStorage, 'loadDocument').mockResolvedValue({
      docId: RESTORE_SESSION.session_id,
      manifest: { documentName: 'Restored Art' },
      manifestFile: 'manifest-000001.json',
      strokes: null,
      tiles: {},
      inkBytes: new Uint8Array([0x50, 0x4b, 1, 2, 3]),
      snapshotFile: 'snapshot-000001.ink',
      hasPdf: false,
      pdfSize: 0,
      // TASK-214 — multi-source PDF map (empty for this legacy fixture).
      pdfSources: {},
      walFrameCount: 0,
      walCorruptedTail: false,
    });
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

  async function mountHarness() {
    await act(async () => {
      root = createRoot(container as unknown as Element);
      root.render(<Harness />);
    });
  }

  it('restores an OPFS session when the engine is NOT up yet (welcome-screen Restore click)', async () => {
    await mountHarness();
    // The startup prompt is open on the welcome screen; no canvas/engine yet.
    uiStoreActions.setRecoveryModal(true, [RESTORE_SESSION]);
    engineState.backendActive = false;

    await act(async () => {
      await lifecycleApi!.handleRestoreCrashedSession(RESTORE_SESSION);
    });

    // Engine hydration waited for the web engine, then opened the snapshot.
    expect(mockOpenNativeDocumentBytes).toHaveBeenCalledWith(
      RESTORE_SESSION.session_id,
      `${RESTORE_SESSION.session_id}.ink`,
      expect.any(Uint8Array)
    );
    // Transitioned into the canvas, committed the restored document, and the
    // loading guard was released (no stuck overlay, no clobber).
    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useUiStore.getState().isLoadingFile).toBe(false);
    expect(
      useDocumentStore.getState().documents.some((d) => d.id === RESTORE_SESSION.session_id)
    ).toBe(true);
    expect(useDocumentStore.getState().documentName).toBe('Restored Art');
    // The reused native prompt closed itself.
    expect(useUiStore.getState().isRecoveryModalOpen).toBe(false);
  });

  it('restores directly when the engine is already up (no wait needed)', async () => {
    await mountHarness();
    engineState.backendActive = true;

    await act(async () => {
      await lifecycleApi!.handleRestoreCrashedSession(RESTORE_SESSION);
    });

    expect(mockOpenNativeDocumentBytes).toHaveBeenCalledWith(
      RESTORE_SESSION.session_id,
      `${RESTORE_SESSION.session_id}.ink`,
      expect.any(Uint8Array)
    );
    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useUiStore.getState().isLoadingFile).toBe(false);
  });

  it('surfaces a clean error (no stuck loading overlay) when the engine never becomes ready', async () => {
    await mountHarness();
    engineState.backendActive = false;
    engineState.waitForReady = async () => false;

    await act(async () => {
      await lifecycleApi!.handleRestoreCrashedSession(RESTORE_SESSION);
    });

    expect(mockOpenNativeDocumentBytes).not.toHaveBeenCalled();
    expect(useUiStore.getState().isLoadingFile).toBe(false);
    // The failure is surfaced through the existing alert dialog, not a crash.
    expect(useUiStore.getState().appDialog.isOpen).toBe(true);
  });

  it('eagerly preloads ink-wasm at startup (web-only gate in main.tsx) and is best-effort', async () => {
    // Functional contract: preload never throws — the canvas mount retries.
    // (In this Node test env the pkg cannot instantiate; the call must still
    // resolve. In CI the pkg is not even built — same contract.)
    await expect(preloadInkWasm()).resolves.toBeUndefined();

    // Wiring contract: main.tsx eagerly preloads behind the non-Tauri gate.
    // @ts-expect-error node built-in available in vitest runtime without @types/node
    const fs = await import('node:fs');
    // @ts-expect-error node built-in available in vitest runtime without @types/node
    const path = await import('node:path');
    const repoRoot = path.resolve(
      (globalThis as unknown as { process?: { cwd?: () => string } }).process?.cwd?.() ?? '.'
    );
    const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main.tsx'), 'utf8');
    expect(mainSrc).toContain('preloadInkWasm');
    // The preload must sit behind the same non-Tauri web gate as storage init.
    const gateIndex = mainSrc.indexOf('__TAURI_INTERNALS__');
    const preloadIndex = mainSrc.indexOf('preloadInkWasm');
    expect(gateIndex).toBeGreaterThan(-1);
    expect(preloadIndex).toBeGreaterThan(gateIndex);
  });
});