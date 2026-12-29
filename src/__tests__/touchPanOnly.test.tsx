import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentTab } from '../types/editor';
import { resolveEffectiveTouchPanOnly, DEFAULT_APP_SETTINGS } from '../types/settings';
import { DEFAULT_TOUCH_GESTURE_SETTINGS } from '../types/touch';
import { useDocumentStore, useToolStore, useUiStore } from '../stores';

const mockBridge = vi.hoisted(() => ({
  nativeActive: true,
  EYEDROPPER_OPTIONS_CHANGE_EVENT: 'ink:eyedropper-options-changed',
  pushNativePenSamples: vi.fn(async () => true),
  pushNativeTouchSamples: vi.fn(async () => true),
  setNativePolicy: vi.fn(async () => {}),
  syncNativeFullBrushConfig: vi.fn(async () => {}),
  flushNativeActiveStroke: vi.fn(),
  dispatchEyedropperLoupe: vi.fn(),
  canNativeEngineHandleBrush: vi.fn(() => true),
  classifyNativeTool: vi.fn(() => 0),
  isNativeStrokeTool: vi.fn((tool: string) => tool === 'brush' || tool === 'eraser'),
}));

vi.mock('../utils/nativeEngineBridge', () => mockBridge);

const mockEngineTransport = vi.hoisted(() => ({
  isWebEngineMode: vi.fn(() => false),
}));

vi.mock('../utils/engineTransport', () => mockEngineTransport);

import { useCanvasPointerHandlers } from '../components/canvasArea/useCanvasPointerHandlers';
import {
  MultiTouchGestureRecognizer,
  useCanvasNavigation,
} from '../hooks/useCanvasNavigation';

// Minimal DOM shim for react-dom/client in Vitest node environment
class FakeEventTarget {
  private listeners = new Map<string, Set<Function>>();
  addEventListener(type: string, cb: Function) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }
  removeEventListener(type: string, cb: Function) {
    this.listeners.get(type)?.delete(cb);
  }
  dispatchEvent(ev: any) {
    const set = this.listeners.get(ev.type);
    if (set) {
      for (const cb of Array.from(set)) cb(ev);
    }
    return true;
  }
}

class FakeElement extends FakeEventTarget {
  tagName: string;
  nodeType = 1;
  childNodes: any[] = [];
  parentNode: any = null;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  ownerDocument: FakeDocument;
  private captured = new Set<number>();

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }
  appendChild(child: any) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child: any) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  insertBefore(child: any, ref: any) {
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    child.parentNode = this;
    if (i >= 0) this.childNodes.splice(i, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
  }
  getAttribute(k: string) {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attributes.delete(k);
  }
  setPointerCapture(id: number) {
    this.captured.add(id);
  }
  hasPointerCapture(id: number) {
    return this.captured.has(id);
  }
  releasePointerCapture(id: number) {
    this.captured.delete(id);
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 1024, height: 768, right: 1024, bottom: 768, x: 0, y: 0 };
  }
  closest() {
    return null;
  }
  contains(node: any) {
    return node === this || this.childNodes.includes(node);
  }
}

class FakeDocument extends FakeEventTarget {
  nodeType = 9;
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: any = null;
  defaultView: any;
  constructor(win: any) {
    super();
    this.defaultView = win;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string) {
    return { nodeType: 3, nodeValue: text, parentNode: null, ownerDocument: this };
  }
  createComment(text: string) {
    return { nodeType: 8, nodeValue: text, parentNode: null, ownerDocument: this };
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

function makePointerEvent(overrides: Partial<any> = {}) {
  return {
    pointerId: 1,
    pointerType: 'touch',
    button: 0,
    buttons: 1,
    clientX: 200,
    clientY: 200,
    width: 10,
    height: 10,
    pressure: 0.5,
    isPrimary: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    currentTarget: null,
    nativeEvent: {
      getCoalescedEvents: () => [],
      getPredictedEvents: () => [],
    },
    ...overrides,
  } as any;
}

describe('resolveEffectiveTouchPanOnly', () => {
  it('defaults to true in notebook mode and false in canvas mode when unset', () => {
    expect(resolveEffectiveTouchPanOnly(undefined, true)).toBe(true);
    expect(resolveEffectiveTouchPanOnly(undefined, false)).toBe(false);
  });

  it('honors explicit user boolean preference in both modes', () => {
    expect(resolveEffectiveTouchPanOnly(true, false)).toBe(true);
    expect(resolveEffectiveTouchPanOnly(false, true)).toBe(false);
  });
});

describe('useCanvasPointerHandlers — 1-finger touch pan & pen priority', () => {
  let origDoc: any;
  let origWin: any;
  let origActEnv: any;
  let origDocState: any;
  let origUiState: any;
  let fakeWin: any;
  let fakeDoc: FakeDocument;
  let root: Root | null = null;
  let container: FakeElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mockBridge.nativeActive = true;
    mockEngineTransport.isWebEngineMode.mockReturnValue(false);

    origDoc = (globalThis as any).document;
    origWin = (globalThis as any).window;
    origActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;

    fakeWin = Object.assign(new FakeEventTarget(), {
      navigator: { userAgent: 'Mozilla/5.0' },
      devicePixelRatio: 1,
      innerWidth: 1280,
      innerHeight: 800,
      Node: FakeElement,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLIFrameElement: class HTMLIFrameElement {},
      ShadowRoot: class ShadowRoot {},
      Document: FakeDocument,
    });
    fakeDoc = new FakeDocument(fakeWin);
    fakeWin.document = fakeDoc;
    (globalThis as any).window = fakeWin;
    (globalThis as any).document = fakeDoc;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = fakeDoc.createElement('div');
    fakeDoc.body.appendChild(container);

    origDocState = useDocumentStore.getState();
    origUiState = useUiStore.getState();
    useUiStore.setState({
      isResizeCanvasModalOpen: false,
      isSettingsModalOpen: false,
      isDrawing: false,
      appSettings: {
        ...DEFAULT_APP_SETTINGS,
        stylusOnlyDrawing: false,
        touchPanOnly: true,
        touchGestures: {
          ...DEFAULT_TOUCH_GESTURE_SETTINGS,
          enableTouchGestures: true,
          useToolsWithFinger: true,
          singleSwipe: 'same-tool',
          palmRejection: 'smart',
        },
      },
    });
    useDocumentStore.setState({
      activeDocumentId: 'doc-1',
      documents: [
        {
          id: 'doc-1',
          name: 'Notebook 1',
          dimensions: { width: 893, height: 1263, dpi: 108 },
          notebook: {
            schema_version: 1,
            activePageIndex: 0,
            pages: [{ id: 'p1', template: 'blank', dimensions: { width: 893, height: 1263, dpi: 108 } }],
            sources: [],
          },
        } as unknown as DocumentTab,
      ],
    });
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    useDocumentStore.setState(origDocState);
    useUiStore.setState(origUiState);
    (globalThis as any).document = origDoc;
    (globalThis as any).window = origWin;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = origActEnv;
  });

  function mountHarness(overrides: {
    nativeCanvasActive?: boolean;
    nativeStrokeOwned?: boolean;
    tool?: 'brush' | 'liquify';
  } = {}) {
    const onPointerDown = vi.fn();
    const onPointerMove = vi.fn();
    const onPointerUp = vi.fn();
    const onStartPan = vi.fn();
    const onStartRotate = vi.fn();
    const cancelActiveNavDrag = vi.fn();
    const viewportEl = fakeDoc.createElement('div');
    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;

    function Harness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartSettingsRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 893, height: 1263, dpi: 108 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: overrides.tool ?? 'brush',
        pan: { x: 0, y: 0 },
        zoom: 1,
        rotation: 0,
        flipX: false,
        flipY: false,
        isSpaceDown: false,
        setIsResizingBrush: vi.fn(),
        resizeOriginRef,
        resizeStartSettingsRef,
        onSampleColor: vi.fn(),
        onStartPan,
        onStartRotate,
        onPointerDown,
        onPointerMove,
        onPointerUp,
        quickPalettePos: null,
        setQuickPalettePos: vi.fn(),
        nativeCanvasActive: overrides.nativeCanvasActive ?? true,
        nativeStrokeOwned: overrides.nativeStrokeOwned ?? true,
        navigation: {
          cancelActiveNavDrag,
        } as any,
      });
      return null;
    }

    root = createRoot(container as any);
    act(() => {
      root!.render(React.createElement(Harness));
    });

    return {
      getHandlers: () => handlers!,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onStartPan,
      onStartRotate,
      cancelActiveNavDrag,
    };
  }

  it('(a) with touchPanOnly ON: 1-finger touch pans viewport and never triggers stroke start or draw samples', () => {
    const h = mountHarness({ nativeCanvasActive: true, nativeStrokeOwned: true });
    const touchDown = makePointerEvent({ pointerType: 'touch', pointerId: 10, clientX: 150, clientY: 200 });
    h.getHandlers().handleCanvasPointerDown(touchDown);

    expect(h.onStartPan).toHaveBeenCalledTimes(1);
    expect(h.onStartPan).toHaveBeenCalledWith(touchDown);
    expect(h.onPointerDown).not.toHaveBeenCalled();
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
    expect(mockBridge.pushNativePenSamples).not.toHaveBeenCalled();

    const touchMove = makePointerEvent({ pointerType: 'touch', pointerId: 10, clientX: 180, clientY: 240 });
    h.getHandlers().handleCanvasPointerMove(touchMove);
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();

    const touchUp = makePointerEvent({ pointerType: 'touch', pointerId: 10, clientX: 180, clientY: 240, buttons: 0 });
    h.getHandlers().handleCanvasPointerUp(touchUp);
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
  });

  it('(b) with touchPanOnly ON: pen still draws normally and mouse still draws normally', async () => {
    const h = mountHarness({ nativeCanvasActive: true, nativeStrokeOwned: true });

    // Pen draws via native pen bridge
    const penDown = makePointerEvent({ pointerType: 'pen', pointerId: 20, clientX: 100, clientY: 100, pressure: 0.6 });
    h.getHandlers().handleCanvasPointerDown(penDown);
    expect(h.onStartPan).not.toHaveBeenCalled();
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);

    const penUp = makePointerEvent({ pointerType: 'pen', pointerId: 20, clientX: 120, clientY: 120, buttons: 0, pressure: 0 });
    h.getHandlers().handleCanvasPointerUp(penUp);
    await Promise.resolve();
    await Promise.resolve();

    // Mouse on web engine mode also routes to pen bridge
    mockBridge.pushNativePenSamples.mockClear();
    mockEngineTransport.isWebEngineMode.mockReturnValue(true);
    const mouseDown = makePointerEvent({ pointerType: 'mouse', pointerId: 1, clientX: 300, clientY: 300, pressure: 0.5 });
    h.getHandlers().handleCanvasPointerDown(mouseDown);
    expect(h.onStartPan).not.toHaveBeenCalled();
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    const mouseUp = makePointerEvent({ pointerType: 'mouse', pointerId: 1, clientX: 320, clientY: 320, buttons: 0, pressure: 0 });
    h.getHandlers().handleCanvasPointerUp(mouseUp);

    // Non-native DOM tool also allows mouse drawing normally
    mockEngineTransport.isWebEngineMode.mockReturnValue(false);
    act(() => root!.unmount());
    const domH = mountHarness({ nativeCanvasActive: false, nativeStrokeOwned: false, tool: 'liquify' });
    const domMouseDown = makePointerEvent({ pointerType: 'mouse', pointerId: 2, clientX: 50, clientY: 50 });
    domH.getHandlers().handleCanvasPointerDown(domMouseDown);
    expect(domH.onStartPan).not.toHaveBeenCalled();
    expect(domH.onPointerDown).toHaveBeenCalledTimes(1);
  });

  it('(c) transitioning 1-finger touch pan -> 2-finger pinch -> 1-finger release does not jump or start a stroke', () => {
    const h = mountHarness({ nativeCanvasActive: true, nativeStrokeOwned: true });
    const recognizer = new MultiTouchGestureRecognizer();

    // Finger 1 down -> starts 1-finger pan
    const f1Down = makePointerEvent({ pointerType: 'touch', pointerId: 11, clientX: 100, clientY: 100, isPrimary: true });
    recognizer.onPointerDown({ pointerId: 11, clientX: 100, clientY: 100, timestampMs: 10, width: 10, height: 10, isPrimary: true });
    h.getHandlers().handleCanvasPointerDown(f1Down);
    expect(h.onStartPan).toHaveBeenCalledTimes(1);

    // Finger 2 down -> cancels 1-finger pan and engages multi-touch gesture with zero stroke
    const f2Res = recognizer.onPointerDown({ pointerId: 12, clientX: 200, clientY: 100, timestampMs: 30, width: 10, height: 10, isPrimary: false });
    expect(f2Res.gestureActive).toBe(true);
    const f2Down = makePointerEvent({ pointerType: 'touch', pointerId: 12, clientX: 200, clientY: 100, isPrimary: false });
    h.getHandlers().handleCanvasPointerDown(f2Down);
    expect(h.cancelActiveNavDrag).toHaveBeenCalled();
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
    expect(h.onPointerDown).not.toHaveBeenCalled();

    // Move both fingers to engage pinch-zoom
    const pinchOut = recognizer.onPointerMove({ pointerId: 12, clientX: 240, clientY: 100, timestampMs: 50, width: 10, height: 10 });
    expect(pinchOut.transformActive).toBe(true);
    expect(pinchOut.scaleFactor).toBeGreaterThan(1);

    // Release finger 2 -> gesture stays latched active until last finger lifts
    // (prevents stray stroke/tap on 2->1 release), with zero camera jump.
    const f2UpRes = recognizer.onPointerUp(12, 80);
    expect(f2UpRes.gestureActive).toBe(true);
    expect(f2UpRes.endedTransform).toBe(false);
    h.getHandlers().handleCanvasPointerUp(makePointerEvent({ pointerType: 'touch', pointerId: 12, clientX: 220, clientY: 100, buttons: 0 }));

    // Remaining finger 1 moves slightly before lifting -> no jump and no stroke samples forwarded
    const f1MoveRes = recognizer.onPointerMove({ pointerId: 11, clientX: 105, clientY: 102, timestampMs: 90, width: 10, height: 10 });
    expect(f1MoveRes.transformActive).toBe(false);
    expect(f1MoveRes.deltaPanX).toBe(0);
    expect(f1MoveRes.deltaPanY).toBe(0);
    h.getHandlers().handleCanvasPointerMove(makePointerEvent({ pointerType: 'touch', pointerId: 11, clientX: 105, clientY: 102 }));
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
    expect(h.onPointerDown).not.toHaveBeenCalled();

    // Release finger 1 cleanly -> cluster ends and commits the transform
    const f1UpRes = recognizer.onPointerUp(11, 100);
    expect(f1UpRes.endedTransform).toBe(true);
    expect(f1UpRes.gestureActive).toBe(false);
    h.getHandlers().handleCanvasPointerUp(makePointerEvent({ pointerType: 'touch', pointerId: 11, clientX: 105, clientY: 102, buttons: 0 }));
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
  });

  it('(d) pen arrival during 1-finger touch pan cancels pan cleanly so pen draws immediately', () => {
    const h = mountHarness({ nativeCanvasActive: true, nativeStrokeOwned: true });

    // Start 1-finger touch pan
    const touchDown = makePointerEvent({ pointerType: 'touch', pointerId: 30, clientX: 200, clientY: 200 });
    h.getHandlers().handleCanvasPointerDown(touchDown);
    expect(h.onStartPan).toHaveBeenCalledTimes(1);
    expect(h.cancelActiveNavDrag).not.toHaveBeenCalled();

    // Pen lands while touch pan is active -> cancels pan and starts drawing immediately
    const penDown = makePointerEvent({ pointerType: 'pen', pointerId: 31, clientX: 250, clientY: 250, pressure: 0.7 });
    h.getHandlers().handleCanvasPointerDown(penDown);
    expect(h.cancelActiveNavDrag).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
  });

  it('(e) with touchPanOnly OFF: 1-finger touch draws as before', () => {
    useUiStore.setState({
      appSettings: {
        ...useUiStore.getState().appSettings,
        touchPanOnly: false,
        stylusOnlyDrawing: false,
        touchGestures: {
          ...DEFAULT_TOUCH_GESTURE_SETTINGS,
          enableTouchGestures: true,
          useToolsWithFinger: true,
          singleSwipe: 'same-tool',
          palmRejection: 'smart',
        },
      },
    });
    const h = mountHarness({ nativeCanvasActive: false, nativeStrokeOwned: false, tool: 'liquify' });
    const touchDown = makePointerEvent({ pointerType: 'touch', pointerId: 40, clientX: 120, clientY: 120 });
    h.getHandlers().handleCanvasPointerDown(touchDown);

    expect(h.onStartPan).not.toHaveBeenCalled();
    expect(h.onPointerDown).toHaveBeenCalledTimes(1);
  });

  it('(f) 1-finger touch drag on a PDF-linked document updates camera pan delta with setPointerCapture and no stroke', () => {
    // PdfLinked document with touchPanOnly unset and notebook: null
    useUiStore.setState({
      appSettings: {
        ...useUiStore.getState().appSettings,
        touchPanOnly: undefined,
      },
    });
    const pdfDoc: DocumentTab = {
      id: 'doc-pdf-only',
      name: 'Direct Import',
      isDirty: false,
      dimensions: { width: 893, height: 1263, dpi: 108 },
      colorMode: 'color',
      layers: [
        {
          id: 'layer-pdf-1',
          name: 'PDF Page 1',
          type: 'pdf-linked',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
          thumbnailUrl: '',
          pdfMeta: {
            sourceId: 'src-1',
            pageIndex: 0,
            cropRect: null,
            renderBg: 'opaque',
            transform: null,
          },
        } as any,
      ],
      activeLayerId: 'layer-pdf-1',
      perspectiveRuler: null,
      straightRuler: null,
      notebook: null,
    };
    useDocumentStore.setState({
      documents: [pdfDoc],
      activeDocumentId: pdfDoc.id,
      dimensions: pdfDoc.dimensions,
    });

    const capturedIds: number[] = [];
    const releasedIds: number[] = [];
    let latestNav!: ReturnType<typeof useCanvasNavigation>;
    let latestHandlers!: ReturnType<typeof useCanvasPointerHandlers>;
    const onPointerDown = vi.fn();

    function NavAndPointerHarness() {
      const vpRef = useRef<HTMLDivElement | null>(
        Object.assign(fakeDoc.createElement('div'), {
          clientWidth: 1000,
          clientHeight: 800,
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800 }),
          setPointerCapture: (id: number) => capturedIds.push(id),
          hasPointerCapture: (id: number) => capturedIds.includes(id),
          releasePointerCapture: (id: number) => releasedIds.push(id),
        }) as unknown as HTMLDivElement
      );
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartSettingsRef = useRef({ size: 10, hardness: 1 });
      const nav = useCanvasNavigation({
        dimensions: pdfDoc.dimensions,
        activeDocumentId: pdfDoc.id,
        appView: 'workspace',
      });
      latestNav = nav;
      latestHandlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: pdfDoc.dimensions,
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: nav.pan,
        zoom: nav.zoom,
        rotation: nav.rotation,
        flipX: nav.flipX,
        flipY: nav.flipY,
        isSpaceDown: false,
        setIsResizingBrush: vi.fn(),
        resizeOriginRef,
        resizeStartSettingsRef,
        onSampleColor: vi.fn(),
        onStartPan: nav.startPan,
        onStartRotate: nav.startRotate,
        onStartZoomDrag: nav.startZoomDrag,
        onPointerDown,
        onPointerMove: vi.fn(),
        onPointerUp: vi.fn(),
        quickPalettePos: null,
        setQuickPalettePos: vi.fn(),
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
        navigation: nav.navigation,
      });
      return null;
    }

    act(() => {
      root = createRoot(container as unknown as Element);
      root.render(<NavAndPointerHarness />);
    });

    const startPan = { ...latestNav.pan };
    const surfaceTarget = {
      setPointerCapture: (id: number) => capturedIds.push(id),
      hasPointerCapture: (id: number) => capturedIds.includes(id),
      releasePointerCapture: (id: number) => releasedIds.push(id),
    };

    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    try {
      act(() => {
        latestHandlers.handleCanvasPointerDown(
          makePointerEvent({
            pointerType: 'touch',
            pointerId: 77,
            clientX: 200,
            clientY: 200,
            isPrimary: true,
            currentTarget: surfaceTarget,
          })
        );
      });
      expect(capturedIds).toContain(77);
      expect(onPointerDown).not.toHaveBeenCalled();
      expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();

      act(() => {
        (globalThis.window as any).dispatchEvent({
          type: 'pointermove',
          pointerType: 'touch',
          pointerId: 77,
          clientX: 260,
          clientY: 245,
          buttons: 1,
          cancelable: true,
          preventDefault: () => {},
        });
        (globalThis.window as any).dispatchEvent({
          type: 'pointerup',
          pointerType: 'touch',
          pointerId: 77,
          clientX: 260,
          clientY: 245,
          buttons: 0,
        });
      });

      expect(latestNav.pan.x - startPan.x).toBeCloseTo(60, 0);
      expect(latestNav.pan.y - startPan.y).toBeCloseTo(45, 0);
      expect(releasedIds).toContain(77);
      expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
      expect(mockBridge.pushNativePenSamples).not.toHaveBeenCalled();
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });

  it('(g) touch pointerdown bubbling to viewportRef directly also pans under touchPanOnly', () => {
    const h = mountHarness({ nativeCanvasActive: true, nativeStrokeOwned: true });
    const touchDown = makePointerEvent({
      pointerType: 'touch',
      pointerId: 88,
      clientX: 140,
      clientY: 160,
      isPrimary: true,
    });
    h.getHandlers().handleViewportPointerDown(touchDown);

    expect(h.onStartPan).toHaveBeenCalledTimes(1);
    expect(h.onStartPan).toHaveBeenCalledWith(touchDown);
    expect(h.onPointerDown).not.toHaveBeenCalled();
    expect(mockBridge.pushNativeTouchSamples).not.toHaveBeenCalled();
  });
});
