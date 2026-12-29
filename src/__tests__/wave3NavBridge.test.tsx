import { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentTab } from '../types/editor';
import {
  documentStoreActions,
  toolStoreActions,
  uiStoreActions,
  useDocumentStore,
  useToolStore,
  useUiStore,
  useUpdaterStore,
  workspaceStoreActions,
} from '../stores';
import { useWorkspaceStore } from '../stores/useWorkspaceStore';

const mockTauri = vi.hoisted(() => ({
  invoke: vi.fn(async (_cmd: string, _args?: any) => null as any),
  listen: vi.fn(async (_event: string, _cb: any) => () => {}),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: any[]) => (mockTauri.invoke as any)(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: any[]) => (mockTauri.listen as any)(...args),
}));

const mockBridge = vi.hoisted(() => ({
  nativeActive: true,
  setNativeViewport: vi.fn(async () => {}),
  setNativeOccludedRects: vi.fn(async () => {}),
  setNativePolicy: vi.fn(async () => {}),
  setNativeCamera: vi.fn(async () => {}),
  setNativeDocument: vi.fn(async () => {}),
  setNativeAppearance: vi.fn(async () => {}),
  setNativeCursor: vi.fn(async () => {}),
  setNativeCursorShape: vi.fn(async () => {}),
  setNativeMaskMode: vi.fn(async () => {}),
  setNativeRulers: vi.fn(async () => {}),
  setNativeSymmetryRuler: vi.fn(async () => {}),
  setNativeStabilizerMode: vi.fn(async () => {}),
  setNativeCursorProOptions: vi.fn(async () => {}),
  setNativePressureCurve: vi.fn(async () => {}),
  syncNativeFullBrushConfig: vi.fn(async () => {}),
  clearUploadedBrushTextureCache: vi.fn(),
  nativePickColor: vi.fn(async () => ({ hex: '#336699', r: 51, g: 102, b: 153, a: 255 })),
  deviceRecoveredListeners: new Set<() => void>(),
}));

vi.mock('../utils/nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/nativeEngineBridge')>();
  return {
    ...actual,
    isNativeCanvasActive: () => mockBridge.nativeActive,
    initNativeEngineBridge: async () => mockBridge.nativeActive,
    canNativeEngineHandleBrush: () => true,
    setNativeViewport: (...args: any[]) => (mockBridge.setNativeViewport as any)(...args),
    setNativeOccludedRects: (...args: any[]) => (mockBridge.setNativeOccludedRects as any)(...args),
    setNativePolicy: (...args: any[]) => (mockBridge.setNativePolicy as any)(...args),
    setNativeCamera: (...args: any[]) => (mockBridge.setNativeCamera as any)(...args),
    setNativeDocument: (...args: any[]) => (mockBridge.setNativeDocument as any)(...args),
    setNativeAppearance: (...args: any[]) => (mockBridge.setNativeAppearance as any)(...args),
    setNativeCursor: (...args: any[]) => (mockBridge.setNativeCursor as any)(...args),
    setNativeCursorShape: (...args: any[]) => (mockBridge.setNativeCursorShape as any)(...args),
    setNativeMaskMode: (...args: any[]) => (mockBridge.setNativeMaskMode as any)(...args),
    setNativeRulers: (...args: any[]) => (mockBridge.setNativeRulers as any)(...args),
    setNativeSymmetryRuler: (...args: any[]) => (mockBridge.setNativeSymmetryRuler as any)(...args),
    setNativeStabilizerMode: (...args: any[]) => (mockBridge.setNativeStabilizerMode as any)(...args),
    setNativeCursorProOptions: (...args: any[]) =>
      (mockBridge.setNativeCursorProOptions as any)(...args),
    setNativePressureCurve: (...args: any[]) => (mockBridge.setNativePressureCurve as any)(...args),
    syncNativeFullBrushConfig: (...args: any[]) =>
      (mockBridge.syncNativeFullBrushConfig as any)(...args),
    clearUploadedBrushTextureCache: () => {
      mockBridge.clearUploadedBrushTextureCache();
      actual.clearUploadedBrushTextureCache();
    },
    nativePickColor: (...args: any[]) => (mockBridge.nativePickColor as any)(...args),
    subscribeNativeCanvasActive: () => () => {},
    subscribeNativeCamera: () => () => {},
    subscribeNativeDiagnostics: () => () => {},
    subscribeNativePointerStat: () => () => {},
    subscribeNativeStrokeCommitted: () => () => {},
    subscribeNativeViewportInvalidated: () => () => {},
    subscribeNativeDeviceRecovered: (cb: () => void) => {
      mockBridge.deviceRecoveredListeners.add(cb);
      return () => mockBridge.deviceRecoveredListeners.delete(cb);
    },
  };
});

import {
  CURSOR_PRO_OPTIONS_CHANGE_EVENT,
  CURSOR_PRO_OPTIONS_STORAGE_KEY,
  EYEDROPPER_OPTIONS_CHANGE_EVENT,
  STABILIZER_MODE_CHANGE_EVENT,
  STABILIZER_MODE_STORAGE_KEY,
  SYMMETRY_RULER_CHANGE_EVENT,
  SYMMETRY_RULER_STORAGE_KEY,
  extractNativeModifierKeyBindings,
  toDocSpaceSymmetryRuler,
  type NativeEngineDiagnostics,
} from '../utils/nativeEngineBridge';
import { useNativeEngineViewport } from '../hooks/useNativeEngineViewport';
import {
  EYEDROPPER_OPTIONS_STORAGE_KEY,
  getEyedropperOptions,
  setEyedropperOptions,
  useShapeAndFillTools,
  type UseShapeAndFillToolsResult,
} from '../hooks/drawing/useShapeAndFillTools';
import {
  setPalmRejectionMode,
  useCanvasPointerHandlers,
} from '../components/canvasArea/useCanvasPointerHandlers';

interface MiniNode {
  nodeType: number;
  nodeName: string;
  parentNode: MiniElement | null;
  ownerDocument: MiniDocument;
}

class MiniTextNode implements MiniNode {
  public nodeType = 3;
  public nodeName = '#text';
  public parentNode: MiniElement | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDocument
  ) {}
}

class MiniElement extends EventTarget implements MiniNode {
  public nodeType = 1;
  public nodeName: string;
  public tagName: string;
  public namespaceURI = 'http://www.w3.org/1999/xhtml';
  public parentNode: MiniElement | null = null;
  public childNodes: MiniNode[] = [];
  public style: Record<string, string> = {};
  public className = '';
  public rect = { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 };
  private attrs = new Map<string, string>();

  constructor(
    tag: string,
    public ownerDocument: MiniDocument
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  setPointerCapture(_id: number) {}
  releasePointerCapture(_id: number) {}
  hasPointerCapture(_id: number) {
    return false;
  }
  contains(node: Node | null): boolean {
    let cur = node as MiniNode | null;
    while (cur) {
      if (cur === (this as unknown as MiniNode)) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  getBoundingClientRect() {
    return { ...this.rect, x: this.rect.left, y: this.rect.top };
  }
}

class MiniDocument extends EventTarget {
  public nodeType = 9;
  public nodeName = '#document';
  public body: MiniElement;
  public documentElement: MiniElement;
  public activeElement: MiniElement | null = null;
  public hidden = false;

  constructor(public defaultView: any) {
    super();
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string) {
    return new MiniTextNode(text, this);
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeDoc(id: string, width = 1000, height = 800): DocumentTab {
  return {
    id,
    name: 'Wave3Doc',
    isDirty: false,
    dimensions: { width, height, dpi: 300 },
    colorMode: 'color',
    layers: [
      {
        id: 'layer-1',
        name: 'Layer 1',
        type: 'raster',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        alphaLocked: false,
        clipped: false,
        parentId: null,
      },
    ],
    activeLayerId: 'layer-1',
  };
}

describe('Wave 3: Frontend Bridge, Pro Engine Controls & Eyedropper Sync', () => {
  let prevGlobals: Record<string, unknown>;
  let miniWin: any;
  let miniDoc: MiniDocument;
  let hostEl: MiniElement;
  let root: Root | null = null;
  let storageData: Record<string, string>;
  let initialModifierKeys: ReturnType<typeof useUiStore.getState>['appSettings']['modifierKeys'];

  beforeEach(() => {
    vi.clearAllMocks();
    mockBridge.nativeActive = true;
    mockBridge.deviceRecoveredListeners.clear();
    storageData = {};

    const g = globalThis as Record<string, unknown>;
    prevGlobals = {
      window: g.window,
      document: g.document,
      HTMLElement: g.HTMLElement,
      HTMLIFrameElement: g.HTMLIFrameElement,
      Element: g.Element,
      Node: g.Node,
      getComputedStyle: g.getComputedStyle,
      MutationObserver: g.MutationObserver,
      ResizeObserver: g.ResizeObserver,
      requestAnimationFrame: g.requestAnimationFrame,
      cancelAnimationFrame: g.cancelAnimationFrame,
      localStorage: g.localStorage,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    };

    const fakeGetComputedStyle = () => ({
      display: 'block',
      visibility: 'visible',
      pointerEvents: 'auto',
      opacity: '1',
      getPropertyValue: () => '#18181b',
    });

    const FakeIFrame = class HTMLIFrameElement {};
    miniWin = Object.assign(new EventTarget(), {
      devicePixelRatio: 1,
      innerWidth: 1280,
      innerHeight: 800,
      HTMLElement: MiniElement,
      HTMLIFrameElement: FakeIFrame,
      Element: MiniElement,
      Node: MiniElement,
      matchMedia: () => ({
        matches: true,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      getComputedStyle: fakeGetComputedStyle,
    });
    miniDoc = new MiniDocument(miniWin);
    miniWin.document = miniDoc;
    hostEl = miniDoc.createElement('div');
    miniDoc.body.appendChild(hostEl);

    g.window = miniWin;
    g.document = miniDoc;
    g.HTMLElement = MiniElement;
    g.HTMLIFrameElement = FakeIFrame;
    g.Element = MiniElement;
    g.Node = MiniElement;
    g.getComputedStyle = fakeGetComputedStyle;
    g.MutationObserver = NoopObserver;
    g.ResizeObserver = NoopObserver;
    g.localStorage = {
      getItem: (k: string) => (k in storageData ? storageData[k] : null),
      setItem: (k: string, v: string) => {
        storageData[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storageData[k];
      },
      clear: () => {
        storageData = {};
      },
    };
    g.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    };
    g.cancelAnimationFrame = () => {};
    g.IS_REACT_ACT_ENVIRONMENT = true;

    initialModifierKeys = { ...useUiStore.getState().appSettings.modifierKeys };
    uiStoreActions.setAppView('workspace');
    uiStoreActions.setBrushStudioModalOpen(false);
    useUpdaterStore.setState({ isModalOpen: false });
    const doc = makeDoc('doc-wave3', 2000, 1000);
    documentStoreActions.setDocuments([doc]);
    documentStoreActions.setActiveDocumentId(doc.id);
    setEyedropperOptions({ sampleAllLayers: true, sampleRadius: 0 });
    setPalmRejectionMode('smart');
  });

  afterEach(async () => {
    vi.useRealTimers();
    uiStoreActions.updateAppSettings({
      ...useUiStore.getState().appSettings,
      modifierKeys: initialModifierKeys,
    });
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    const g = globalThis as Record<string, unknown>;
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
  });

  // -------------------------------------------------------------------------
  // 1. Wave 3 Tauri IPC wrappers & contracts in nativeEngineBridge.ts
  // -------------------------------------------------------------------------
  it('invokes Wave 2B Tauri IPCs cleanly for symmetry ruler, stabilizer mode, cursor pro options, stroke barrier, policy modifierKeys, and sampleRadius=5', async () => {
    (miniWin as any).__TAURI_INTERNALS__ = {};
    mockTauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_engine_is_active') return true;
      if (cmd === 'native_pick_color') return { hex: '#abcdef', r: 171, g: 205, b: 239, a: 255 };
      return null;
    });

    const actualBridge = await vi.importActual<typeof import('../utils/nativeEngineBridge')>(
      '../utils/nativeEngineBridge'
    );
    await actualBridge.initNativeEngineBridge();
    mockTauri.invoke.mockClear();

    // 1) Symmetry Ruler IPC + clamping
    const docSpaceSym = toDocSpaceSymmetryRuler(
      {
        enabled: true,
        visible: true,
        mode: 'kaleidoscope',
        centerX: 0.25,
        centerY: 0.75,
        angleDeg: 30,
        radialCount: 24, // clamped to 16
      },
      2000,
      1000
    );
    expect(docSpaceSym.centerX).toBe(500);
    expect(docSpaceSym.centerY).toBe(750);
    expect(docSpaceSym.radialCount).toBe(16);

    await actualBridge.setNativeSymmetryRuler(docSpaceSym);
    expect(mockTauri.invoke).toHaveBeenCalledWith('native_set_symmetry_ruler', {
      config: {
        enabled: true,
        visible: true,
        mode: 'kaleidoscope',
        centerX: 500,
        centerY: 750,
        angleDeg: 30,
        radialCount: 16,
      },
    });

    await actualBridge.setNativeSymmetryRuler(null);
    expect(mockTauri.invoke).toHaveBeenLastCalledWith('native_set_symmetry_ruler', {
      config: null,
    });

    // 2) Stabilizer Mode IPC
    await actualBridge.setNativeStabilizerMode('pull-string', 36);
    expect(mockTauri.invoke).toHaveBeenLastCalledWith('native_set_stabilizer_mode', {
      mode: 'pull-string',
      pullStringRadiusPx: 36,
    });

    // 3) GPU Cursor Pro Options IPC
    await actualBridge.setNativeCursorProOptions({
      showCenterDot: true,
      showCrosshair: true,
      showDirectionTick: false,
      centerDotMinRadiusCss: 18,
    });
    expect(mockTauri.invoke).toHaveBeenLastCalledWith('native_set_cursor_pro_options', {
      options: {
        showCenterDot: true,
        showCrosshair: true,
        showDirectionTick: false,
        centerDotMinRadiusCss: 18,
      },
    });

    // 4) Engine-thread stroke barrier (`native_flush_active_stroke`)
    await actualBridge.ensureNativeStrokeFlushedBeforeHistory();
    expect(mockTauri.invoke).toHaveBeenLastCalledWith('native_flush_active_stroke', {
      commit: true,
    });

    await actualBridge.ensureNativeStrokeFlushedBeforeHistory(false);
    expect(mockTauri.invoke).toHaveBeenLastCalledWith('native_flush_active_stroke', {
      commit: false,
    });

    // 5) Policy forwards exact 13 modifierKeys fields (stripping UI-only `mouseWheel`)
    const extracted = extractNativeModifierKeyBindings({
      ...initialModifierKeys,
      alt: 'pan',
      altSpace: 'rotate',
      stylusButton1: 'temp-eraser',
      mouseWheel: 'scroll',
    });
    expect(extracted).toBeDefined();
    expect('mouseWheel' in (extracted as any)).toBe(false);
    expect(extracted?.alt).toBe('pan');
    expect(extracted?.altSpace).toBe('rotate');
    expect(extracted?.stylusButton1).toBe('temp-eraser');

    await actualBridge.setNativePolicy({
      activeTool: 'brush',
      nativeStrokeEnabled: true,
      wheelMode: 'scroll',
      textInputFocused: false,
      workspaceInteracting: false,
      modalOpen: false,
      modifierKeys: extracted,
    });
    expect(mockTauri.invoke).toHaveBeenLastCalledWith('native_engine_set_policy', {
      policy: expect.objectContaining({
        wheelMode: 'scroll',
        modifierKeys: expect.objectContaining({
          alt: 'pan',
          stylusButton1: 'temp-eraser',
        }),
      }),
    });

    // 6) nativePickColor forwards sampleRadius = 5 (11x11)
    await actualBridge.nativePickColor({
      x: 120,
      y: 240,
      sampleAllLayers: false,
      layerId: 'layer-1',
      sampleRadius: 5,
      docId: 'doc-wave3',
    });
    expect(mockTauri.invoke).toHaveBeenLastCalledWith('native_pick_color', {
      docId: 'doc-wave3',
      x: 120,
      y: 240,
      sampleAllLayers: false,
      layerId: 'layer-1',
      sampleRadius: 5,
    });

    // 7) Wave 2B diagnostics fields compile cleanly on NativeEngineDiagnostics
    const diag: NativeEngineDiagnostics = {
      ready: true,
      adapterName: 'RTX',
      backend: 'DX12',
      presentMode: 'Mailbox',
      fps: 120,
      frameTimeMs: 4.2,
      inputToPresentMs: 5.1,
      swapchainWidth: 1920,
      swapchainHeight: 1080,
      docWidth: 2000,
      docHeight: 1000,
      activeStrokeDabs: 0,
      totalFramesRendered: 100,
      deviceLostRecoveries: 0,
      maxFrameLatency: 1,
      compositionMode: 'DirectComposition',
      colorAtlasGrows: 2,
      colorAtlasEvictions: 1,
      validationErrorCount: 0,
      totalAllocatedVramBytes: 64 * 1024 * 1024,
      syncReadbackMs: 0.4,
      droppedEvents: 0,
    };
    expect(diag.colorAtlasGrows).toBe(2);
    expect(diag.droppedEvents).toBe(0);

    delete (miniWin as any).__TAURI_INTERNALS__;
  });

  // -------------------------------------------------------------------------
  // 2. useNativeEngineViewport: persisted load, live DOM events, doc resize, DeviceRecovered, modifierKeys
  // -------------------------------------------------------------------------
  it('syncs Symmetry Ruler (normalized -> doc px), Stabilizer Mode, Cursor Pro Options, and modifierKeys on mount, events, doc resize, and DeviceRecovered', () => {
    storageData[SYMMETRY_RULER_STORAGE_KEY] = JSON.stringify({
      enabled: true,
      visible: true,
      mode: 'radial',
      centerX: 0.5,
      centerY: 0.25,
      angleDeg: 15,
      radialCount: 8,
    });
    storageData[STABILIZER_MODE_STORAGE_KEY] = JSON.stringify({
      mode: 'pull-string',
      pullStringRadiusPx: 32,
    });
    storageData[CURSOR_PRO_OPTIONS_STORAGE_KEY] = JSON.stringify({
      showCenterDot: true,
      showCrosshair: true,
      showDirectionTick: true,
      centerDotMinRadiusCss: 16,
    });

    const viewportEl = miniDoc.createElement('div');
    const layer = useDocumentStore.getState().documents[0].layers[0];
    const brushSettings = useToolStore.getState().brushSettings;

    function ViewportHarness({ width, height }: { width: number; height: number }) {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      useNativeEngineViewport({
        viewportRef: vpRef,
        dimensions: { width, height, dpi: 300 },
        showCheckerboard: true,
        hasOpenDocument: true,
        tool: 'brush',
        brushSettings,
        primaryColor: '#112233',
        activeLayer: layer,
        isMaskMode: false,
        isSquare: false,
        thicknessRatio: 1,
        thicknessVertical: false,
        tipAngleDeg: 0,
        isResizingBrush: false,
        isSpaceDown: false,
        isPanning: false,
        isRotating: false,
        isZoomDragging: false,
        isRotateModifier: false,
        pan: { x: 0, y: 0 },
        zoom: 1,
        rotation: 0,
        flipX: false,
        flipY: false,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<ViewportHarness width={2000} height={1000} />);
    });

    // Initial mount loads persisted storage and projects [0.5, 0.25] -> [1000, 250] doc px
    expect(mockBridge.setNativeSymmetryRuler).toHaveBeenLastCalledWith({
      enabled: true,
      visible: true,
      mode: 'radial',
      centerX: 1000,
      centerY: 250,
      angleDeg: 15,
      radialCount: 8,
    });
    expect(mockBridge.setNativeStabilizerMode).toHaveBeenLastCalledWith('pull-string', 32);
    expect(mockBridge.setNativeCursorProOptions).toHaveBeenLastCalledWith({
      showCenterDot: true,
      showCrosshair: true,
      showDirectionTick: true,
      centerDotMinRadiusCss: 16,
    });
    expect(mockBridge.setNativePolicy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modifierKeys: expect.objectContaining({
          space: initialModifierKeys.space,
          alt: initialModifierKeys.alt,
          stylusButton1: initialModifierKeys.stylusButton1,
        }),
      })
    );

    // Live DOM event updates push immediately to Rust
    act(() => {
      miniWin.dispatchEvent(
        new CustomEvent(SYMMETRY_RULER_CHANGE_EVENT, {
          detail: {
            enabled: true,
            visible: false,
            mode: 'quadrant',
            centerX: 0.4,
            centerY: 0.6,
            angleDeg: -20,
            radialCount: 6,
          },
        })
      );
      miniWin.dispatchEvent(
        new CustomEvent(STABILIZER_MODE_CHANGE_EVENT, {
          detail: { mode: 'weighted-ema', pullStringRadiusPx: 18 },
        })
      );
      miniWin.dispatchEvent(
        new CustomEvent(CURSOR_PRO_OPTIONS_CHANGE_EVENT, {
          detail: {
            showCenterDot: false,
            showCrosshair: true,
            showDirectionTick: null,
            centerDotMinRadiusCss: 12,
          },
        })
      );
    });

    expect(mockBridge.setNativeSymmetryRuler).toHaveBeenLastCalledWith({
      enabled: true,
      visible: false,
      mode: 'quadrant',
      centerX: 800,
      centerY: 600,
      angleDeg: -20,
      radialCount: 6,
    });
    expect(mockBridge.setNativeStabilizerMode).toHaveBeenLastCalledWith('weighted-ema', 18);
    expect(mockBridge.setNativeCursorProOptions).toHaveBeenLastCalledWith({
      showCenterDot: false,
      showCrosshair: true,
      showDirectionTick: null,
      centerDotMinRadiusCss: 12,
    });

    // Document resize re-projects normalized symmetry center [0.4, 0.6] -> [1600, 1200]
    mockBridge.setNativeSymmetryRuler.mockClear();
    act(() => {
      root!.render(<ViewportHarness width={4000} height={2000} />);
    });
    expect(mockBridge.setNativeSymmetryRuler).toHaveBeenCalledTimes(1);
    expect(mockBridge.setNativeSymmetryRuler).toHaveBeenLastCalledWith({
      enabled: true,
      visible: false,
      mode: 'quadrant',
      centerX: 1600,
      centerY: 1200,
      angleDeg: -20,
      radialCount: 6,
    });

    // Remapping modifierKeys in uiStore immediately pushes updated bindings in setNativePolicy
    mockBridge.setNativePolicy.mockClear();
    act(() => {
      uiStoreActions.updateAppSettings({
        ...useUiStore.getState().appSettings,
        modifierKeys: {
          ...initialModifierKeys,
          alt: 'rotate',
          stylusButton1: 'temp-eraser',
        },
      });
    });
    expect(mockBridge.setNativePolicy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modifierKeys: expect.objectContaining({
          alt: 'rotate',
          stylusButton1: 'temp-eraser',
        }),
      })
    );

    // DeviceRecovered re-syncs Symmetry Ruler, Stabilizer Mode, and GPU Cursor Pro Options
    mockBridge.setNativeSymmetryRuler.mockClear();
    mockBridge.setNativeStabilizerMode.mockClear();
    mockBridge.setNativeCursorProOptions.mockClear();
    act(() => {
      for (const cb of mockBridge.deviceRecoveredListeners) {
        cb();
      }
    });
    expect(mockBridge.setNativeSymmetryRuler).toHaveBeenCalledTimes(1);
    expect(mockBridge.setNativeStabilizerMode).toHaveBeenCalledTimes(1);
    expect(mockBridge.setNativeCursorProOptions).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // 3. Eyedropper 'ink:eyedropper-options-change' sync across Pipette, Alt-Eyedropper & Touch Long-Press
  // -------------------------------------------------------------------------
  it('syncs ink:eyedropper-options-change (sampleAllLayers + sampleRadius 0|1|2|5) across Pipette, Alt-Eyedropper, and Touch Long-Press Eyedropper', async () => {
    vi.useFakeTimers();
    const activeDoc = useDocumentStore.getState().documents[0];
    const viewportEl = miniDoc.createElement('div');
    let shapeApi: UseShapeAndFillToolsResult | null = null;
    let pointerApi: ReturnType<typeof useCanvasPointerHandlers> | null = null;

    function EyedropperSyncHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      shapeApi = useShapeAndFillTools({
        dimensions: activeDoc.dimensions,
        colorMode: 'color',
        layers: activeDoc.layers,
        activeLayer: activeDoc.layers[0],
        activeLayerId: 'layer-1',
        selection: null,
        isLayerEffectivelyVisible: () => true,
        getEffectiveOpacity: () => 1,
        getCanvasCoords: (e: any) => ({ x: e.clientX, y: e.clientY }),
        setActiveLayerId: () => {},
        upsertTextLayer: () => activeDoc.layers[0],
        createFrameFolder: () => ({
          folder: activeDoc.layers[0],
          childLayer: null,
          layerTreeDelta: {
            beforeLayers: [],
            afterLayers: [],
            beforeActiveLayerId: '',
            afterActiveLayerId: '',
          },
        }),
        divideFrameFolder: () => ({ divided: false }),
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
      });

      pointerApi = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: activeDoc.dimensions,
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 0, y: 0 },
        zoom: 1,
        rotation: 0,
        flipX: false,
        flipY: false,
        isSpaceDown: false,
        quickPalettePos: null,
        setQuickPalettePos: () => {},
        setIsResizingBrush: () => {},
        resizeOriginRef,
        resizeStartSettingsRef: resizeStartRef,
        onStartPan: () => {},
        onStartRotate: () => {},
        onSampleColor: shapeApi.handleSampleColor,
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: false,
        nativeStrokeOwned: false,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<EyedropperSyncHarness />);
    });

    // Simulate ToolOptionsBar updating Eyedropper options via frozen DOM event contract
    act(() => {
      miniWin.dispatchEvent(
        new CustomEvent(EYEDROPPER_OPTIONS_CHANGE_EVENT, {
          detail: { sampleAllLayers: false, sampleRadius: 5 },
        })
      );
    });

    expect(getEyedropperOptions()).toEqual({ sampleAllLayers: false, sampleRadius: 5 });
    expect(JSON.parse(storageData[EYEDROPPER_OPTIONS_STORAGE_KEY])).toEqual({
      sampleAllLayers: false,
      sampleRadius: 5,
    });

    // 1) Dedicated Pipette tool picks with sampleAllLayers=false, layerId='layer-1', sampleRadius=5
    toolStoreActions.selectTool('pipette');
    mockBridge.nativePickColor.mockClear();
    act(() => {
      shapeApi!.handleShapeFillPointerDown(
        {
          pointerId: 1,
          clientX: 150,
          clientY: 250,
          target: viewportEl,
          preventDefault: () => {},
        } as any,
        { x: 150, y: 250 }
      );
    });
    expect(mockBridge.nativePickColor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sampleAllLayers: false,
        layerId: 'layer-1',
        sampleRadius: 5,
      })
    );

    // 2) Alt-Eyedropper (modifier eyedropper) updates immediately when event changes to All Layers + 3x3 (radius 1)
    act(() => {
      miniWin.dispatchEvent(
        new CustomEvent(EYEDROPPER_OPTIONS_CHANGE_EVENT, {
          detail: { sampleAllLayers: true, sampleRadius: 1 },
        })
      );
    });
    toolStoreActions.selectTool('brush');
    mockBridge.nativePickColor.mockClear();
    act(() => {
      pointerApi!.handleCanvasPointerDown({
        pointerType: 'mouse',
        pointerId: 2,
        button: 0,
        clientX: 300,
        clientY: 320,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: true,
        currentTarget: viewportEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });
    expect(mockBridge.nativePickColor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sampleAllLayers: true,
        layerId: null,
        sampleRadius: 1,
      })
    );
    // End Alt-Eyedropper session cleanly
    act(() => {
      const upEv = new Event('pointerup') as any;
      upEv.pointerId = 2;
      upEv.clientX = 300;
      upEv.clientY = 320;
      miniWin.dispatchEvent(upEv);
    });

    // 3) Touch Long-Press Eyedropper picks up Current Layer + 5x5 (radius 2)
    act(() => {
      miniWin.dispatchEvent(
        new CustomEvent(EYEDROPPER_OPTIONS_CHANGE_EVENT, {
          detail: { sampleAllLayers: false, sampleRadius: 2 },
        })
      );
    });
    mockBridge.nativePickColor.mockClear();
    act(() => {
      pointerApi!.handleCanvasPointerDown({
        pointerType: 'touch',
        pointerId: 3,
        button: 0,
        clientX: 400,
        clientY: 420,
        width: 12,
        height: 12,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: viewportEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });
    act(() => {
      vi.advanceTimersByTime(460);
    });
    expect(mockBridge.nativePickColor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sampleAllLayers: false,
        layerId: 'layer-1',
        sampleRadius: 2,
      })
    );
  });

  it('does not tear down observers or spam setNativeViewport when workspaceInteracting or openPopover toggles, while interfaceScale changes still trigger settle resync', () => {
    vi.useFakeTimers();

    const g = globalThis as Record<string, unknown>;
    let roConstructCount = 0;
    let roDisconnectCount = 0;
    class TrackingResizeObserver {
      constructor(_cb: ResizeObserverCallback) {
        roConstructCount += 1;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        roDisconnectCount += 1;
      }
    }

    const attrCallbacks: Array<() => void> = [];
    class TrackingMutationObserver {
      private cb: MutationCallback;
      constructor(cb: MutationCallback) {
        this.cb = cb;
      }
      observe(target: unknown, opts?: MutationObserverInit) {
        if (
          target === miniDoc.documentElement &&
          opts?.attributeFilter?.includes('data-workspace-interacting')
        ) {
          attrCallbacks.push(() => this.cb([], this as unknown as MutationObserver));
        }
      }
      disconnect() {}
    }

    const origSetAttr = miniDoc.documentElement.setAttribute.bind(miniDoc.documentElement);
    const origRemoveAttr = miniDoc.documentElement.removeAttribute.bind(miniDoc.documentElement);
    miniDoc.documentElement.setAttribute = (k: string, v: string) => {
      origSetAttr(k, v);
      if (k === 'data-workspace-interacting') {
        for (const cb of attrCallbacks) cb();
      }
    };
    miniDoc.documentElement.removeAttribute = (k: string) => {
      origRemoveAttr(k);
      if (k === 'data-workspace-interacting') {
        for (const cb of attrCallbacks) cb();
      }
    };

    g.ResizeObserver = TrackingResizeObserver;
    g.MutationObserver = TrackingMutationObserver;

    const initialScale = useUiStore.getState().appSettings.interfaceScale ?? 1;
    const viewportEl = miniDoc.createElement('div');
    const layer = useDocumentStore.getState().documents[0].layers[0];
    const brushSettings = useToolStore.getState().brushSettings;

    function ViewportStabilityHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      useNativeEngineViewport({
        viewportRef: vpRef,
        dimensions: { width: 2000, height: 1000, dpi: 300 },
        showCheckerboard: true,
        hasOpenDocument: true,
        tool: 'brush',
        brushSettings,
        primaryColor: '#ffffff',
        activeLayer: layer,
        isMaskMode: false,
        isSquare: false,
        thicknessRatio: 1,
        thicknessVertical: false,
        tipAngleDeg: 0,
        isResizingBrush: false,
        isSpaceDown: false,
        isPanning: false,
        isRotating: false,
        isZoomDragging: false,
        isRotateModifier: false,
        pan: { x: 0, y: 0 },
        zoom: 1,
        rotation: 0,
        flipX: false,
        flipY: false,
      });
      return null;
    }

    try {
      root = createRoot(hostEl as any);
      act(() => {
        root!.render(<ViewportStabilityHarness />);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });

      // Exactly one initial viewport push; no spurious 80ms mount storm
      expect(mockBridge.setNativeViewport).toHaveBeenCalledTimes(1);
      expect(roConstructCount).toBe(1);
      expect(roDisconnectCount).toBe(0);

      // Simulate dragging a ColorSlider (sets & clears data-workspace-interacting)
      act(() => {
        miniDoc.documentElement.setAttribute('data-workspace-interacting', 'true');
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(mockBridge.setNativePolicy).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceInteracting: true })
      );

      act(() => {
        miniDoc.documentElement.removeAttribute('data-workspace-interacting');
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(mockBridge.setNativePolicy).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceInteracting: false })
      );

      // Zero extra setNativeViewport IPC calls and zero observer teardowns during UI drag
      expect(mockBridge.setNativeViewport).toHaveBeenCalledTimes(1);
      expect(roConstructCount).toBe(1);
      expect(roDisconnectCount).toBe(0);

      // Toggling popovers rescans occluders without tearing down observers or spamming viewport IPC
      act(() => {
        workspaceStoreActions.togglePopover('right-col', 'color');
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      // An open popover is no modal: the canvas beside it keeps taking strokes (issue #25)
      expect(useWorkspaceStore.getState().openPopover).not.toBeNull();
      expect(mockBridge.setNativePolicy).toHaveBeenLastCalledWith(
        expect.objectContaining({ modalOpen: false, nativeStrokeEnabled: true })
      );
      act(() => {
        workspaceStoreActions.closePopover();
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(mockBridge.setNativeViewport).toHaveBeenCalledTimes(1);
      expect(roConstructCount).toBe(1);
      expect(roDisconnectCount).toBe(0);

      // Genuine interfaceScale change STILL triggers the settle resync without rebuilding observers
      act(() => {
        uiStoreActions.updateAppSettings({
          ...useUiStore.getState().appSettings,
          interfaceScale: initialScale === 1.2 ? 1.0 : 1.2,
        });
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(mockBridge.setNativeViewport.mock.calls.length).toBeGreaterThan(1);
      expect(roConstructCount).toBe(1);
      expect(roDisconnectCount).toBe(0);
    } finally {
      workspaceStoreActions.closePopover();
      uiStoreActions.updateAppSettings({
        ...useUiStore.getState().appSettings,
        interfaceScale: initialScale,
      });
    }
  });
});
