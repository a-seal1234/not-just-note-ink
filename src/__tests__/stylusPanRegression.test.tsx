import { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toolStoreActions, uiStoreActions, useToolStore, useUiStore } from '../stores';

const mockBridge = vi.hoisted(() => ({
  pushNativePenSamples: vi.fn(async (_samples: any[]) => true),
}));

vi.mock('../utils/nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/nativeEngineBridge')>();
  return {
    ...actual,
    pushNativePenSamples: (samples: any[]) => mockBridge.pushNativePenSamples(samples),
  };
});

import { useCanvasPointerHandlers } from '../components/canvasArea/useCanvasPointerHandlers';
import { useCanvasNavigation } from '../hooks/useCanvasNavigation';
import { notePenActivity, resetPenActivity } from '../utils/penActivity';

class MiniElement {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  ownerDocument: any = null;
  style: Record<string, string> = {};
  children: MiniElement[] = [];
  parentNode: MiniElement | null = null;
  listeners = new Map<string, Set<EventListener>>();
  capturedPointers = new Set<number>();
  rect = { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 };

  constructor(tag: string, ownerDoc?: any) {
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = ownerDoc ?? null;
  }

  get clientWidth() {
    return this.rect.width;
  }

  get clientHeight() {
    return this.rect.height;
  }

  getBoundingClientRect() {
    return { ...this.rect, x: this.rect.left, y: this.rect.top, toJSON: () => this.rect };
  }

  appendChild<T extends MiniElement>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild<T extends MiniElement>(child: T): T {
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }

  addEventListener(type: string, cb: EventListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }

  removeEventListener(type: string, cb: EventListener) {
    this.listeners.get(type)?.delete(cb);
  }

  dispatchEvent(ev: Event) {
    const cbs = this.listeners.get(ev.type);
    if (cbs) {
      for (const cb of [...cbs]) cb(ev);
    }
    return !ev.defaultPrevented;
  }

  setPointerCapture(pointerId: number) {
    this.capturedPointers.add(pointerId);
  }

  hasPointerCapture(pointerId: number) {
    return this.capturedPointers.has(pointerId);
  }

  releasePointerCapture(pointerId: number) {
    this.capturedPointers.delete(pointerId);
  }

  querySelectorAll() {
    return [];
  }

  querySelector() {
    return null;
  }
}

function installMiniDom() {
  const winListeners = new Map<string, Set<EventListener>>();
  const body = new MiniElement('body');
  const docEl = new MiniElement('html');
  docEl.appendChild(body);

  const miniDoc: any = {
    nodeType: 9,
    body,
    documentElement: docEl,
    activeElement: body,
    createElement: (tag: string) => new MiniElement(tag, miniDoc),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag, miniDoc),
    createTextNode: (text: string) => ({
      nodeType: 3,
      nodeValue: text,
      parentNode: null,
      ownerDocument: miniDoc,
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  body.ownerDocument = miniDoc;
  docEl.ownerDocument = miniDoc;

  const miniWin: any = {
    document: miniDoc,
    devicePixelRatio: 1.5,
    innerWidth: 1200,
    innerHeight: 900,
    navigator: { userAgent: 'Windows', platform: 'Win32' },
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      pointerEvents: 'auto',
      opacity: '1',
    }),
    addEventListener: (type: string, cb: EventListener) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: EventListener) => {
      winListeners.get(type)?.delete(cb);
    },
    dispatchEvent: (ev: Event) => {
      const cbs = winListeners.get(ev.type);
      if (cbs) {
        for (const cb of [...cbs]) cb(ev);
      }
      return !ev.defaultPrevented;
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };

  miniDoc.defaultView = miniWin;

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevHTMLElement = (globalThis as any).HTMLElement;
  const prevHTMLIFrameElement = (globalThis as any).HTMLIFrameElement;
  const prevElement = (globalThis as any).Element;
  const prevNode = (globalThis as any).Node;
  const prevResizeObserver = (globalThis as any).ResizeObserver;
  const prevRaf = (globalThis as any).requestAnimationFrame;
  const prevCaf = (globalThis as any).cancelAnimationFrame;

  class MiniIFrameElement extends MiniElement {}
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  miniWin.HTMLElement = MiniElement;
  miniWin.HTMLIFrameElement = MiniIFrameElement;
  miniWin.Element = MiniElement;
  miniWin.Node = MiniElement;
  miniWin.ResizeObserver = FakeResizeObserver;

  (globalThis as any).window = miniWin;
  (globalThis as any).document = miniDoc;
  (globalThis as any).HTMLElement = MiniElement;
  (globalThis as any).HTMLIFrameElement = MiniIFrameElement;
  (globalThis as any).Element = MiniElement;
  (globalThis as any).Node = MiniElement;
  (globalThis as any).ResizeObserver = FakeResizeObserver;
  (globalThis as any).requestAnimationFrame = miniWin.requestAnimationFrame;
  (globalThis as any).cancelAnimationFrame = miniWin.cancelAnimationFrame;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    miniDoc,
    miniWin,
    cleanup: () => {
      (globalThis as any).window = prevWindow;
      (globalThis as any).document = prevDocument;
      (globalThis as any).HTMLElement = prevHTMLElement;
      (globalThis as any).HTMLIFrameElement = prevHTMLIFrameElement;
      (globalThis as any).Element = prevElement;
      (globalThis as any).Node = prevNode;
      (globalThis as any).ResizeObserver = prevResizeObserver;
      (globalThis as any).requestAnimationFrame = prevRaf;
      (globalThis as any).cancelAnimationFrame = prevCaf;
    },
  };
}

describe('Stylus drawing vs accidental Hand/Pan regressions', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;
  let hostEl: MiniElement;

  beforeEach(() => {
    dom = installMiniDom();
    hostEl = dom.miniDoc.createElement('div');
    dom.miniDoc.body.appendChild(hostEl);
    mockBridge.pushNativePenSamples.mockReset();
    mockBridge.pushNativePenSamples.mockResolvedValue(true);
    toolStoreActions.selectTool('brush');
    uiStoreActions.setIsDrawing(false);
    useUiStore.setState((s) => ({
      ...s,
      isResizeCanvasModalOpen: false,
      isSettingsModalOpen: false,
    }));
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    dom.cleanup();
  });

  it('captures stylus pointer, prevents default, never triggers onStartPan, and bridges WebView2 pen strokes into native DX12', async () => {
    const onStartPan = vi.fn();
    const onPointerDown = vi.fn();
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function Harness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onStartPan,
        onStartRotate: () => {},
        onPointerDown,
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<Harness />);
    });

    const preventDown = vi.fn();
    const preventMove = vi.fn();
    await act(async () => {
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 11,
        button: 0,
        buttons: 1,
        clientX: 200,
        clientY: 100,
        pressure: 0.65,
        tiltX: 12,
        tiltY: -8,
        twist: 30,
        timeStamp: 1000,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: preventDown,
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });

    expect(onStartPan).not.toHaveBeenCalled();
    expect(onPointerDown).not.toHaveBeenCalled();
    expect(preventDown).toHaveBeenCalled();
    expect(surfaceEl.hasPointerCapture(11)).toBe(true);
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativePenSamples.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        physX: 300, // 200 * 1.5 dpr
        physY: 150, // 100 * 1.5 dpr
        pressure: 0.65,
        tiltX: 12,
        tiltY: -8,
        twist: 30,
        phase: 1,
        isEraser: false,
      }),
    ]);

    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 11,
        button: -1,
        buttons: 1,
        clientX: 240,
        clientY: 120,
        pressure: 0.8,
        tiltX: 10,
        tiltY: -5,
        twist: 30,
        timeStamp: 1008,
        currentTarget: surfaceEl,
        preventDefault: preventMove,
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });

    expect(preventMove).toHaveBeenCalled();
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
    expect(mockBridge.pushNativePenSamples.mock.calls[1][0][0]).toMatchObject({
      physX: 360,
      physY: 180,
      pressure: 0.8,
      phase: 2,
      isEraser: false,
    });

    await act(async () => {
      handlers!.handleCanvasPointerUp({
        pointerType: 'pen',
        pointerId: 11,
        button: 0,
        buttons: 0,
        clientX: 240,
        clientY: 120,
        pressure: 0,
        timeStamp: 1016,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });

    expect(surfaceEl.hasPointerCapture(11)).toBe(false);
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
    expect(mockBridge.pushNativePenSamples.mock.calls[2][0][0]).toMatchObject({
      phase: 3,
      isEraser: false,
    });

    // Pen Eraser (button === 5) must NEVER trigger Hand/Pan and must forward isEraser: true
    await act(async () => {
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 12,
        button: 5,
        buttons: 32,
        clientX: 300,
        clientY: 200,
        pressure: 0.5,
        timeStamp: 1100,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });

    expect(onStartPan).not.toHaveBeenCalled();
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(4);
    expect(mockBridge.pushNativePenSamples.mock.calls[3][0][0]).toMatchObject({
      phase: 1,
      isEraser: true,
    });

    // Finish eraser stroke then verify hovering pen moves (buttons: 0) coalesce via rAF and update
    // GPU brush tip cursor (`phase: 0`), and leaving the canvas sends `phase: 4`
    await act(async () => {
      handlers!.handleCanvasPointerUp({
        pointerType: 'pen',
        pointerId: 12,
        button: 5,
        buttons: 0,
        clientX: 300,
        clientY: 200,
        pressure: 0,
        timeStamp: 1120,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });

    mockBridge.pushNativePenSamples.mockClear();
    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 12,
        button: -1,
        buttons: 0,
        clientX: 100,
        clientY: 120,
        pressure: 0,
        tiltX: 5,
        tiltY: 10,
        twist: 45,
        timeStamp: 1140,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 12,
        button: -1,
        buttons: 0,
        clientX: 220,
        clientY: 180,
        pressure: 0,
        tiltX: 15,
        tiltY: -20,
        twist: 90,
        timeStamp: 1144,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativePenSamples.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        physX: 330, // 220 * 1.5 dpr
        physY: 270, // 180 * 1.5 dpr
        pressure: 0,
        tiltX: 15,
        tiltY: -20,
        twist: 90,
        phase: 0,
      }),
    ]);

    await act(async () => {
      handlers!.handleCanvasPointerLeave({
        pointerType: 'pen',
        pointerId: 12,
        clientX: 220,
        clientY: 180,
        pressure: 0,
        timeStamp: 1160,
        currentTarget: surfaceEl,
      } as any);
      await Promise.resolve();
    });

    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
    expect(mockBridge.pushNativePenSamples.mock.calls[1][0][0]).toMatchObject({
      phase: 4,
      pressure: 0,
    });
  });

  it('switches non-native tool pen eraser (button === 5) to temporary eraser instead of panning', () => {
    const onStartPan = vi.fn();
    const onPointerDown = vi.fn();
    const onPointerUp = vi.fn();
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);
    toolStoreActions.selectTool('brush');

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function NonNativeHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onStartPan,
        onStartRotate: () => {},
        onPointerDown,
        onPointerMove: () => {},
        onPointerUp,
        nativeCanvasActive: false,
        nativeStrokeOwned: false,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<NonNativeHarness />);
    });

    act(() => {
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 33,
        button: 5,
        buttons: 32,
        clientX: 150,
        clientY: 150,
        pressure: 0.5,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });

    expect(onStartPan).not.toHaveBeenCalled();
    expect(onPointerDown).toHaveBeenCalledTimes(1);
    expect(useToolStore.getState().tool).toBe('eraser');

    act(() => {
      handlers!.handleCanvasPointerUp({
        pointerType: 'pen',
        pointerId: 33,
        button: 5,
        buttons: 0,
        clientX: 150,
        clientY: 150,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });

    expect(onPointerUp).toHaveBeenCalledTimes(1);
    expect(useToolStore.getState().tool).toBe('brush');
  });

  it('ignores synthetic OS Pen Panning small-delta wheel events during active pen contact while preserving trackpad pan', () => {
    const viewportEl = dom.miniDoc.createElement('div');
    let navApi: ReturnType<typeof useCanvasNavigation> | null = null;

    function NavHarness() {
      navApi = useCanvasNavigation({
        dimensions: { width: 800, height: 600, dpi: 300 },
        activeDocumentId: 'doc-pen-wheel',
      });
      navApi.viewportRef.current = viewportEl as any;
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<NavHarness />);
    });

    const initialPan = { ...navApi!.panRef.current };

    // 1. Stylus touches down -> synthetic small-delta pixel wheel events MUST NOT pan the canvas!
    const penDown = new Event('pointerdown') as any;
    penDown.pointerType = 'pen';
    penDown.pointerId = 99;
    act(() => {
      dom.miniWin.dispatchEvent(penDown);
    });

    const syntheticPenWheel = new Event('wheel', { cancelable: true }) as any;
    syntheticPenWheel.deltaX = 8;
    syntheticPenWheel.deltaY = 12;
    syntheticPenWheel.deltaMode = 0;
    syntheticPenWheel.clientX = 400;
    syntheticPenWheel.clientY = 300;
    syntheticPenWheel.ctrlKey = false;
    syntheticPenWheel.metaKey = false;
    syntheticPenWheel.shiftKey = false;

    act(() => {
      viewportEl.dispatchEvent(syntheticPenWheel);
    });
    expect(syntheticPenWheel.defaultPrevented).toBe(true);
    expect(navApi!.panRef.current).toEqual(initialPan);

    // 2. Lift stylus and let 80ms grace pass (simulate via blur + clear) -> genuine trackpad pan works normally!
    const penUp = new Event('pointerup') as any;
    penUp.pointerType = 'pen';
    penUp.pointerId = 99;
    const origNow = performance.now.bind(performance);
    let fakeNow = origNow() + 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    try {
      act(() => {
        dom.miniWin.dispatchEvent(penUp);
      });
      fakeNow += 200; // > 80ms after pen lift

      const trackpadWheel = new Event('wheel', { cancelable: true }) as any;
      trackpadWheel.deltaX = 15;
      trackpadWheel.deltaY = 20;
      trackpadWheel.deltaMode = 0;
      trackpadWheel.clientX = 400;
      trackpadWheel.clientY = 300;
      trackpadWheel.ctrlKey = false;
      trackpadWheel.metaKey = false;
      trackpadWheel.shiftKey = false;

      act(() => {
        viewportEl.dispatchEvent(trackpadWheel);
      });
      expect(navApi!.panRef.current).toEqual({
        x: initialPan.x - 15,
        y: initialPan.y - 20,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('ignores a palm with several contacts while the native pen draws, and keeps two-finger tap undo otherwise', () => {
    const viewportEl = dom.miniDoc.createElement('div');
    const onUndo = vi.fn();
    function NavHarness() {
      const nav = useCanvasNavigation({
        dimensions: { width: 800, height: 600, dpi: 300 },
        activeDocumentId: 'doc-palm',
        onUndo,
      });
      nav.viewportRef.current = viewportEl as any;
      return null;
    }

    let fakeNow = performance.now() + 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const touch = (type: string, pointerId: number) => {
      const ev = Object.assign(new Event(type, { cancelable: true }), {
        pointerType: 'touch',
        pointerId,
        clientX: 100 + pointerId * 40,
        clientY: 200,
        width: 12,
        height: 12,
        isPrimary: pointerId === 1,
      });
      act(() => {
        (type === 'pointerdown' ? viewportEl : dom.miniWin).dispatchEvent(ev);
      });
    };
    const down = () => [1, 2].forEach((id) => touch('pointerdown', id));
    const up = () => [1, 2].forEach((id) => touch('pointerup', id));

    resetPenActivity();
    try {
      root = createRoot(hostEl as any);
      act(() => {
        root!.render(<NavHarness />);
      });

      down();
      up();
      expect(onUndo).toHaveBeenCalledTimes(1);

      // The palm lands while the pen draws.
      notePenActivity('down', 'native');
      down();
      up();
      notePenActivity('up', 'native');
      expect(onUndo).toHaveBeenCalledTimes(1);

      // The palm lands just before the pen.
      fakeNow += 1000;
      down();
      notePenActivity('down', 'native');
      up();
      notePenActivity('up', 'native');
      expect(onUndo).toHaveBeenCalledTimes(1);

      // The pen is gone: the tap works again.
      fakeNow += 1000;
      down();
      up();
      expect(onUndo).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
      resetPenActivity();
    }
  });

  it('forwards spaceKey and coalesces queued WebView2 pen moves into single-in-flight IPC during Space+Pan', async () => {
    const onStartPan = vi.fn();
    const onPointerDown = vi.fn();
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);

    const pendingResolvers: Array<(accepted: boolean) => void> = [];
    mockBridge.pushNativePenSamples.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          pendingResolvers.push(resolve);
        })
    );

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function SpacePanHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
        zoom: 1,
        rotation: 0,
        flipX: false,
        flipY: false,
        isSpaceDown: true,
        quickPalettePos: null,
        setQuickPalettePos: () => {},
        setIsResizingBrush: () => {},
        resizeOriginRef,
        resizeStartSettingsRef: resizeStartRef,
        onStartPan,
        onStartRotate: () => {},
        onPointerDown,
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<SpacePanHarness />);
    });

    // 1. Space + Pen Down starts native pen bridge with spaceKey: true and skips duplicate JS pan
    act(() => {
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 55,
        button: 0,
        buttons: 1,
        clientX: 100,
        clientY: 100,
        pressure: 0.4,
        timeStamp: 2000,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });

    expect(onStartPan).not.toHaveBeenCalled();
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativePenSamples.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        physX: 150,
        physY: 150,
        phase: 1,
        spaceKey: true,
      }),
    ]);

    // 2. While the first IPC is still in flight, 3 rapid 240Hz pen moves arrive -> MUST NOT flood
    //    concurrent IPCs, and MUST collapse queued pan moves to the single latest cursor position!
    act(() => {
      for (const [cx, cy, ts] of [
        [120, 110, 2004],
        [150, 125, 2008],
        [200, 160, 2012],
      ]) {
        handlers!.handleCanvasPointerMove({
          pointerType: 'pen',
          pointerId: 55,
          button: -1,
          buttons: 1,
          clientX: cx,
          clientY: cy,
          pressure: 0.4,
          timeStamp: ts,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          currentTarget: surfaceEl,
          preventDefault: () => {},
          stopPropagation: () => {},
        } as any);
      }
    });

    // Still only 1 IPC in flight (no flooding!)
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);

    // Resolve the first IPC -> single coalesced latest move flushes immediately
    await act(async () => {
      pendingResolvers.shift()!(true);
      await Promise.resolve();
    });

    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
    expect(mockBridge.pushNativePenSamples.mock.calls[1][0]).toEqual([
      expect.objectContaining({
        physX: 300, // 200 * 1.5 dpr (latest collapsed position)
        physY: 240, // 160 * 1.5 dpr
        phase: 2,
        spaceKey: true,
      }),
    ]);

    // 3. Pen up flushes cleanly once second IPC resolves
    await act(async () => {
      handlers!.handleCanvasPointerUp({
        pointerType: 'pen',
        pointerId: 55,
        button: 0,
        buttons: 0,
        clientX: 200,
        clientY: 160,
        pressure: 0,
        timeStamp: 2020,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      pendingResolvers.shift()!(true);
      await Promise.resolve();
    });

    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
    expect(mockBridge.pushNativePenSamples.mock.calls[2][0]).toEqual([
      expect.objectContaining({ phase: 3 }),
    ]);
  });

  it('clears hover backoff on pointerdown and preserves queued real-pressure pen moves even if an in-flight hover rejects', async () => {
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);

    const pendingResolvers: Array<(accepted: boolean) => void> = [];
    mockBridge.pushNativePenSamples.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          pendingResolvers.push(resolve);
        })
    );

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function Harness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<Harness />);
    });

    // 1. Trigger a hover sample (phase 0) whose IPC stays in flight while the user touches pen down
    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 77,
        button: -1,
        buttons: 0,
        clientX: 100,
        clientY: 100,
        pressure: 0,
        timeStamp: 3000,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativePenSamples.mock.calls[0][0][0]).toMatchObject({ phase: 0 });

    // 2. User starts a light-pressure stroke while that hover IPC is still in flight
    act(() => {
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 77,
        button: 0,
        buttons: 1,
        clientX: 110,
        clientY: 110,
        pressure: 0.18,
        timeStamp: 3004,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 77,
        button: -1,
        buttons: 1,
        clientX: 130,
        clientY: 120,
        pressure: 0.34,
        timeStamp: 3008,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });

    // 3. Even if the stale hover batch resolves as rejected (false), the queued stroke probe
    //    (phase 1 + phase 2 with real pressure 0.18 / 0.34) MUST still be dispatched!
    await act(async () => {
      pendingResolvers.shift()!(false);
      await Promise.resolve();
    });

    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
    expect(mockBridge.pushNativePenSamples.mock.calls[1][0]).toEqual([
      expect.objectContaining({ phase: 1, pressure: 0.18 }),
      expect.objectContaining({ phase: 2, pressure: 0.34 }),
    ]);

    // 4. Subsequent moves while phase 1 was in flight also flush cleanly once accepted
    act(() => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 77,
        button: -1,
        buttons: 1,
        clientX: 150,
        clientY: 130,
        pressure: 0.52,
        timeStamp: 3012,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });
    await act(async () => {
      pendingResolvers.shift()!(true);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
    expect(mockBridge.pushNativePenSamples.mock.calls[2][0]).toEqual([
      expect.objectContaining({ phase: 2, pressure: 0.52 }),
    ]);
  });

  it('probes mid-stroke within 180ms to rescue stalled hardware strokes and always flushes phase 3 for accepted strokes', async () => {
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);

    let fakeNow = 5000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    // 1. Hardware WinTab initially owns phase=1 (returns false), then stalls mid-stroke so the
    //    probe at +200ms is accepted (returns true) along with subsequent drag & phase=3 lift.
    mockBridge.pushNativePenSamples
      .mockResolvedValueOnce(false) // initial phase=1 while WinTab owned start
      .mockResolvedValueOnce(true) // rescue probe at +200ms
      .mockResolvedValueOnce(true) // follow-up move
      .mockResolvedValueOnce(true); // pen-up phase=3

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function RescueHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    try {
      root = createRoot(hostEl as any);
      act(() => {
        root!.render(<RescueHarness />);
      });

      // Pen down -> initially rejected by hardware tablet (180ms active-stroke backoff)
      await act(async () => {
        handlers!.handleCanvasPointerDown({
          pointerType: 'pen',
          pointerId: 88,
          button: 0,
          buttons: 1,
          clientX: 100,
          clientY: 100,
          pressure: 0.4,
          timeStamp: fakeNow,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          currentTarget: surfaceEl,
          preventDefault: () => {},
          stopPropagation: () => {},
        } as any);
        await Promise.resolve();
      });
      expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);

      // At +50ms (within 180ms backoff), drag move is suppressed to avoid IPC spam while WinTab runs
      fakeNow += 50;
      await act(async () => {
        handlers!.handleCanvasPointerMove({
          pointerType: 'pen',
          pointerId: 88,
          button: -1,
          buttons: 1,
          clientX: 120,
          clientY: 110,
          pressure: 0.5,
          timeStamp: fakeNow,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          currentTarget: surfaceEl,
          preventDefault: () => {},
          stopPropagation: () => {},
        } as any);
        await Promise.resolve();
      });
      expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);

      // At +200ms (> 180ms backoff, far less than old 1500ms freeze!), rescue probe fires & succeeds!
      fakeNow += 150;
      await act(async () => {
        handlers!.handleCanvasPointerMove({
          pointerType: 'pen',
          pointerId: 88,
          button: -1,
          buttons: 1,
          clientX: 180,
          clientY: 140,
          pressure: 0.65,
          timeStamp: fakeNow,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          currentTarget: surfaceEl,
          preventDefault: () => {},
          stopPropagation: () => {},
        } as any);
        await Promise.resolve();
      });
      expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
      expect(mockBridge.pushNativePenSamples.mock.calls[1][0]).toEqual([
        expect.objectContaining({ phase: 2, pressure: 0.65 }),
      ]);

      // Transient buttons: 0 with live pressure > 0.01 must NOT prematurely abort the rescued stroke
      fakeNow += 8;
      await act(async () => {
        handlers!.handleCanvasPointerMove({
          pointerType: 'pen',
          pointerId: 88,
          button: -1,
          buttons: 0,
          clientX: 200,
          clientY: 150,
          pressure: 0.42,
          timeStamp: fakeNow,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          currentTarget: surfaceEl,
          preventDefault: () => {},
          stopPropagation: () => {},
        } as any);
        await Promise.resolve();
      });
      expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
      expect(mockBridge.pushNativePenSamples.mock.calls[2][0]).toEqual([
        expect.objectContaining({ phase: 2, pressure: 0.42 }),
      ]);

      // Lift delivers phase=3 cleanly
      fakeNow += 8;
      await act(async () => {
        handlers!.handleCanvasPointerUp({
          pointerType: 'pen',
          pointerId: 88,
          button: 0,
          buttons: 0,
          clientX: 200,
          clientY: 150,
          pressure: 0,
          timeStamp: fakeNow,
          currentTarget: surfaceEl,
          preventDefault: () => {},
          stopPropagation: () => {},
        } as any);
        await Promise.resolve();
      });
      expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(4);
      expect(mockBridge.pushNativePenSamples.mock.calls[3][0]).toEqual([
        expect.objectContaining({ phase: 3 }),
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('never drops a queued next-stroke phase=1 behind a rejected prior phase=3 batch', async () => {
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);

    const pendingResolvers: Array<(accepted: boolean) => void> = [];
    mockBridge.pushNativePenSamples.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          pendingResolvers.push(resolve);
        })
    );

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function RapidStrokeHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<RapidStrokeHarness />);
    });

    // Stroke 1 starts and gets accepted
    act(() => {
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 91,
        button: 0,
        buttons: 1,
        clientX: 50,
        clientY: 50,
        pressure: 0.4,
        timeStamp: 6000,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });
    await act(async () => {
      pendingResolvers.shift()!(true);
      await Promise.resolve();
    });

    // Stroke 1 lifts (phase=3 in flight), and Stroke 2 starts immediately before phase=3 settles
    act(() => {
      handlers!.handleCanvasPointerUp({
        pointerType: 'pen',
        pointerId: 91,
        button: 0,
        buttons: 0,
        clientX: 60,
        clientY: 60,
        pressure: 0,
        timeStamp: 6010,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 92,
        button: 0,
        buttons: 1,
        clientX: 120,
        clientY: 130,
        pressure: 0.7,
        timeStamp: 6014,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2); // phase=1 then phase=3 in flight

    // Even if Stroke 1's phase=3 rejects (false), Stroke 2's queued phase=1 MUST still dispatch!
    await act(async () => {
      pendingResolvers.shift()!(false);
      await Promise.resolve();
    });

    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
    expect(mockBridge.pushNativePenSamples.mock.calls[2][0]).toEqual([
      expect.objectContaining({ phase: 1, pressure: 0.7 }),
    ]);
  });

  it('resets hardware tablet probe backoff immediately on window focus return', async () => {
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);

    mockBridge.pushNativePenSamples.mockResolvedValueOnce(false).mockResolvedValue(true);

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function FocusRecoveryHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<FocusRecoveryHarness />);
    });

    // 1. Initial hover gets rejected (hardware tablet claimed active -> arms 1500ms hover backoff)
    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 101,
        button: -1,
        buttons: 0,
        clientX: 120,
        clientY: 140,
        pressure: 0,
        timeStamp: 7000,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);

    // 2. While backoff is active, a hover without focus transition is suppressed
    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 101,
        button: -1,
        buttons: 0,
        clientX: 140,
        clientY: 160,
        pressure: 0,
        timeStamp: 7020,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);

    // 3. Window focus returns (app switch / taskbar restore): backoff resets immediately so the
    //    very next pen hover probes Rust without waiting 1500ms or clicking the mouse!
    await act(async () => {
      dom.miniWin.dispatchEvent(new Event('focus'));
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 101,
        button: -1,
        buttons: 0,
        clientX: 200,
        clientY: 220,
        pressure: 0,
        timeStamp: 7040,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
    expect(mockBridge.pushNativePenSamples.mock.calls[1][0][0]).toMatchObject({
      phase: 0,
      physX: 300,
      physY: 330,
    });
  });

  it('keeps active native pen stroke alive across premature lostpointercapture while pen stays in contact and ends cleanly on window pointerup', async () => {
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div') as any;
    surfaceEl.setPointerCapture = vi.fn();
    surfaceEl.hasPointerCapture = vi.fn(() => false);
    surfaceEl.releasePointerCapture = vi.fn();
    viewportEl.appendChild(surfaceEl);

    mockBridge.pushNativePenSamples.mockResolvedValue(true);

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function CaptureLossHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<CaptureLossHarness />);
    });

    // 1. Start native pen stroke
    await act(async () => {
      handlers!.handleCanvasPointerDown({
        pointerType: 'pen',
        pointerId: 205,
        button: 0,
        buttons: 1,
        clientX: 100,
        clientY: 120,
        pressure: 0.55,
        timeStamp: 8000,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativePenSamples.mock.calls[0][0][0]).toMatchObject({ phase: 1 });

    // 2. Premature lostpointercapture during window focus settle while pen tip is STILL pressed
    await act(async () => {
      handlers!.handleCanvasLostPointerCapture({
        pointerType: 'pen',
        pointerId: 205,
        button: -1,
        buttons: 1,
        clientX: 100,
        clientY: 120,
        pressure: 0.55,
        timeStamp: 8005,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });
    // Must NOT have terminated the stroke with phase=3!
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);

    // 3. Subsequent pen moves continue streaming phase=2 normally
    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 205,
        button: -1,
        buttons: 1,
        clientX: 180,
        clientY: 200,
        pressure: 0.7,
        timeStamp: 8012,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
    expect(mockBridge.pushNativePenSamples.mock.calls[1][0][0]).toMatchObject({
      phase: 2,
      physX: 270,
      physY: 300,
      pressure: 0.7,
    });

    // 4. Pen lifts outside the canvas surface -> capture-phase window fallback listener sends phase=3!
    const winUp = new Event('pointerup') as any;
    winUp.pointerType = 'pen';
    winUp.pointerId = 205;
    winUp.button = 0;
    winUp.buttons = 0;
    winUp.clientX = 200;
    winUp.clientY = 210;
    winUp.pressure = 0;
    await act(async () => {
      dom.miniWin.dispatchEvent(winUp);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
    expect(mockBridge.pushNativePenSamples.mock.calls[2][0][0]).toMatchObject({
      phase: 3,
      physX: 300,
      physY: 315,
    });
  });

  it('adopts in-contact pen pointermove when WebView2 swallows pointerdown on activation without hijacking off-canvas UI drags', async () => {
    const viewportEl = dom.miniDoc.createElement('div');
    const surfaceEl = dom.miniDoc.createElement('div');
    viewportEl.appendChild(surfaceEl);

    mockBridge.pushNativePenSamples.mockResolvedValue(true);

    let handlers: ReturnType<typeof useCanvasPointerHandlers> | null = null;
    function AdoptionHarness() {
      const vpRef = useRef<HTMLDivElement | null>(viewportEl as any);
      const resizeOriginRef = useRef({ clientX: 0, clientY: 0 });
      const resizeStartRef = useRef({ size: 20, hardness: 1 });
      handlers = useCanvasPointerHandlers({
        viewportRef: vpRef,
        dimensions: { width: 1024, height: 1024, dpi: 300 },
        brushSettings: useToolStore.getState().brushSettings,
        tool: 'brush',
        pan: { x: 500, y: 400 },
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
        onPointerDown: () => {},
        onPointerMove: () => {},
        onPointerUp: () => {},
        nativeCanvasActive: true,
        nativeStrokeOwned: true,
      });
      return null;
    }

    root = createRoot(hostEl as any);
    act(() => {
      root!.render(<AdoptionHarness />);
    });

    // 1. Swallowed pointerdown on window activation: first event on canvas is in-contact pointermove
    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 301,
        button: -1,
        buttons: 1,
        clientX: 160,
        clientY: 180,
        pressure: 0.65,
        timeStamp: 9000,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(1);
    expect(mockBridge.pushNativePenSamples.mock.calls[0][0][0]).toMatchObject({
      phase: 1,
      physX: 240,
      physY: 270,
      pressure: 0.65,
    });

    // Subsequent move continues as phase=2 and pointerup ends with phase=3
    await act(async () => {
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 301,
        button: -1,
        buttons: 1,
        clientX: 220,
        clientY: 240,
        pressure: 0.75,
        timeStamp: 9008,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(2);
    expect(mockBridge.pushNativePenSamples.mock.calls[1][0][0]).toMatchObject({ phase: 2 });

    await act(async () => {
      handlers!.handleCanvasPointerUp({
        pointerType: 'pen',
        pointerId: 301,
        button: 0,
        buttons: 0,
        clientX: 220,
        clientY: 240,
        pressure: 0,
        timeStamp: 9016,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
    expect(mockBridge.pushNativePenSamples.mock.calls[2][0][0]).toMatchObject({ phase: 3 });

    // 2. Off-canvas UI drag (pointerdown started on a sidebar slider outside the canvas surface):
    //    crossing onto the canvas MUST NOT hijack the UI drag as a canvas stroke!
    const sidebarSlider = dom.miniDoc.createElement('div');
    const sidebarDown = new Event('pointerdown') as any;
    sidebarDown.pointerType = 'pen';
    sidebarDown.pointerId = 302;
    Object.defineProperty(sidebarDown, 'target', { value: sidebarSlider });
    await act(async () => {
      dom.miniWin.dispatchEvent(sidebarDown);
      handlers!.handleCanvasPointerMove({
        pointerType: 'pen',
        pointerId: 302,
        button: -1,
        buttons: 1,
        clientX: 300,
        clientY: 300,
        pressure: 0.8,
        timeStamp: 9050,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        currentTarget: surfaceEl,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as any);
      await Promise.resolve();
    });
    expect(mockBridge.pushNativePenSamples).toHaveBeenCalledTimes(3);
  });
});
