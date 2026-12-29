import { act, useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockNativeBridge = vi.hoisted(() => ({
  isNativeCanvasActive: vi.fn(() => false),
  setNativePolicy: vi.fn(async () => {}),
  initNativeEngineBridge: vi.fn(async () => false),
  setNativeViewport: vi.fn(async () => {}),
  setNativeCamera: vi.fn(async () => {}),
  setNativeDocument: vi.fn(async () => {}),
  setNativeAppearance: vi.fn(async () => {}),
  setNativeCursor: vi.fn(async () => {}),
  setNativeCursorShape: vi.fn(async () => {}),
  setNativeCursorProOptions: vi.fn(async () => {}),
  setNativeMaskMode: vi.fn(async () => {}),
  setNativeOccludedRects: vi.fn(async () => {}),
  setNativePressureCurve: vi.fn(async () => {}),
  setNativeRulers: vi.fn(async () => {}),
  setNativeStabilizerMode: vi.fn(async () => {}),
  setNativeSymmetryRuler: vi.fn(async () => {}),
  syncNativeFullBrushConfig: vi.fn(async () => {}),
  clearNativeCanvas: vi.fn(async () => {}),
  clearUploadedBrushTextureCache: vi.fn(() => {}),
  subscribeNativeCamera: vi.fn(() => () => {}),
  subscribeNativeCanvasActive: vi.fn(() => () => {}),
  subscribeNativeDeviceRecovered: vi.fn(() => () => {}),
  subscribeNativePointerStat: vi.fn(() => () => {}),
  subscribeNativeStrokeCommitted: vi.fn(() => () => {}),
  subscribeNativeViewportInvalidated: vi.fn(() => () => {}),
  pushNativePenSamples: vi.fn(async () => false),
  pushNativeTouchSamples: vi.fn(async () => {}),
  flushNativeActiveStroke: vi.fn(async () => {}),
  dispatchEyedropperLoupe: vi.fn(() => {}),
}));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeEngineBridge')>();
  return {
    ...actual,
    isNativeCanvasActive: () => mockNativeBridge.isNativeCanvasActive(),
    setNativePolicy: (...args: any[]) => (mockNativeBridge.setNativePolicy as any)(...args),
    initNativeEngineBridge: (...args: any[]) =>
      (mockNativeBridge.initNativeEngineBridge as any)(...args),
    setNativeViewport: (...args: any[]) => (mockNativeBridge.setNativeViewport as any)(...args),
    setNativeCamera: (...args: any[]) => (mockNativeBridge.setNativeCamera as any)(...args),
    setNativeDocument: (...args: any[]) => (mockNativeBridge.setNativeDocument as any)(...args),
    setNativeAppearance: (...args: any[]) => (mockNativeBridge.setNativeAppearance as any)(...args),
    setNativeCursor: (...args: any[]) => (mockNativeBridge.setNativeCursor as any)(...args),
    setNativeCursorShape: (...args: any[]) =>
      (mockNativeBridge.setNativeCursorShape as any)(...args),
    setNativeCursorProOptions: (...args: any[]) =>
      (mockNativeBridge.setNativeCursorProOptions as any)(...args),
    setNativeMaskMode: (...args: any[]) => (mockNativeBridge.setNativeMaskMode as any)(...args),
    setNativeOccludedRects: (...args: any[]) =>
      (mockNativeBridge.setNativeOccludedRects as any)(...args),
    setNativePressureCurve: (...args: any[]) =>
      (mockNativeBridge.setNativePressureCurve as any)(...args),
    setNativeRulers: (...args: any[]) => (mockNativeBridge.setNativeRulers as any)(...args),
    setNativeStabilizerMode: (...args: any[]) =>
      (mockNativeBridge.setNativeStabilizerMode as any)(...args),
    setNativeSymmetryRuler: (...args: any[]) =>
      (mockNativeBridge.setNativeSymmetryRuler as any)(...args),
    syncNativeFullBrushConfig: (...args: any[]) =>
      (mockNativeBridge.syncNativeFullBrushConfig as any)(...args),
    clearNativeCanvas: (...args: any[]) => (mockNativeBridge.clearNativeCanvas as any)(...args),
    clearUploadedBrushTextureCache: () => mockNativeBridge.clearUploadedBrushTextureCache(),
    subscribeNativeCamera: (...args: any[]) =>
      (mockNativeBridge.subscribeNativeCamera as any)(...args),
    subscribeNativeCanvasActive: (...args: any[]) =>
      (mockNativeBridge.subscribeNativeCanvasActive as any)(...args),
    subscribeNativeDeviceRecovered: (...args: any[]) =>
      (mockNativeBridge.subscribeNativeDeviceRecovered as any)(...args),
    subscribeNativePointerStat: (...args: any[]) =>
      (mockNativeBridge.subscribeNativePointerStat as any)(...args),
    subscribeNativeStrokeCommitted: (...args: any[]) =>
      (mockNativeBridge.subscribeNativeStrokeCommitted as any)(...args),
    subscribeNativeViewportInvalidated: (...args: any[]) =>
      (mockNativeBridge.subscribeNativeViewportInvalidated as any)(...args),
    pushNativePenSamples: (...args: any[]) =>
      (mockNativeBridge.pushNativePenSamples as any)(...args),
    pushNativeTouchSamples: (...args: any[]) =>
      (mockNativeBridge.pushNativeTouchSamples as any)(...args),
    flushNativeActiveStroke: (...args: any[]) =>
      (mockNativeBridge.flushNativeActiveStroke as any)(...args),
    dispatchEyedropperLoupe: (...args: any[]) =>
      (mockNativeBridge.dispatchEyedropperLoupe as any)(...args),
  };
});

import { GlobalShortcutListener } from '../../components/GlobalShortcutListener';
import { CanvasArea } from '../../components/CanvasArea';
import {
  PIPETTE_CURSOR_CSS,
  SELECT_RECT_CURSOR_CSS,
  SELECTION_COMBINE_CURSORS,
} from '../../components/canvasArea/types';
import { useNativeEngineViewport } from '../../hooks/useNativeEngineViewport';
import { toolStoreActions, uiStoreActions, useToolStore, useUiStore } from '../../stores';
import { resolveSelectionCombineMode } from '../toolParams';
import { DEFAULT_APP_SETTINGS, DEFAULT_MODIFIER_KEY_SETTINGS } from '../../types/settings';
import type { BrushSettings, CanvasDimensions, LayerItem, ToolType } from '../../types/editor';

class TestDomElement extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: any;
  parentNode: any = null;
  childNodes: any[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  clientWidth = 1200;
  clientHeight = 800;
  width = 1200;
  height = 800;
  capturedPointerIds = new Set<number>();

  constructor(tag: string, doc?: any) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = this.nodeName;
    this.ownerDocument = doc ?? null;
  }

  get className(): string {
    return this.attrs.get('class') || '';
  }

  set className(v: string) {
    this.attrs.set('class', String(v));
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  appendChild(c: any) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }

  removeChild(c: any) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }

  insertBefore(c: any, ref: any) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i >= 0) this.childNodes.splice(i, 0, c);
    else this.childNodes.push(c);
    return c;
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

  setPointerCapture(pointerId: number) {
    this.capturedPointerIds.add(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.capturedPointerIds.has(pointerId);
  }

  releasePointerCapture(pointerId: number) {
    this.capturedPointerIds.delete(pointerId);
  }

  querySelectorAll() {
    return [];
  }

  querySelector() {
    return null;
  }

  closest() {
    return null;
  }

  getBoundingClientRect(): DOMRect {
    return {
      left: 0,
      top: 0,
      width: this.clientWidth,
      height: this.clientHeight,
      right: this.clientWidth,
      bottom: this.clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  }

  getContext() {
    return null;
  }

  contains(other: any): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

function findNode(root: any, predicate: (n: any) => boolean): any | null {
  if (!root) return null;
  if (predicate(root)) return root;
  if (Array.isArray(root.childNodes)) {
    for (const child of root.childNodes) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
  }
  return null;
}

function installTestDom() {
  const prev = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    Element: (globalThis as any).Element,
    Node: (globalThis as any).Node,
    ResizeObserver: (globalThis as any).ResizeObserver,
    MutationObserver: (globalThis as any).MutationObserver,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    getComputedStyle: (globalThis as any).getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  const doc: any = new TestDomElement('#document');
  doc.nodeType = 9;
  doc.activeElement = null;
  doc.hidden = false;
  doc.createElement = (tag: string) => new TestDomElement(tag, doc);
  doc.createElementNS = (_ns: string, tag: string) => new TestDomElement(tag, doc);
  doc.createTextNode = (txt: string) => ({
    nodeType: 3,
    nodeName: '#text',
    nodeValue: txt,
    ownerDocument: doc,
    parentNode: null,
  });
  doc.createComment = (txt: string) => ({
    nodeType: 8,
    nodeName: '#comment',
    nodeValue: txt,
    ownerDocument: doc,
    parentNode: null,
  });
  doc.documentElement = new TestDomElement('HTML', doc);
  doc.body = new TestDomElement('BODY', doc);
  doc.documentElement.appendChild(doc.body);

  const win: any = new EventTarget();
  win.document = doc;
  win.devicePixelRatio = 1;
  doc.defaultView = win;
  class HTMLIFrameElementShim extends TestDomElement {}
  win.HTMLElement = TestDomElement;
  win.HTMLIFrameElement = HTMLIFrameElementShim;
  win.Element = TestDomElement;
  win.Node = TestDomElement;
  win.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  win.cancelAnimationFrame = (id: any) => clearTimeout(id);
  win.getComputedStyle = () => ({ getPropertyValue: () => '' });
  win.navigator = {};
  win.getSelection = () => ({ toString: () => '' });

  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).HTMLElement = TestDomElement;
  (globalThis as any).HTMLIFrameElement = HTMLIFrameElementShim;
  (globalThis as any).Element = TestDomElement;
  (globalThis as any).Node = TestDomElement;
  (globalThis as any).requestAnimationFrame = win.requestAnimationFrame;
  (globalThis as any).cancelAnimationFrame = win.cancelAnimationFrame;
  (globalThis as any).getComputedStyle = win.getComputedStyle;
  (globalThis as any).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  (globalThis as any).MutationObserver = class {
    observe() {}
    disconnect() {}
  };

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  return {
    doc,
    win,
    container,
    cleanup: () => {
      Object.assign(globalThis, prev);
    },
  };
}

const DEFAULT_BRUSH: BrushSettings = {
  size: 12,
  opacity: 1,
  flow: 1,
  hardness: 1,
  spacing: 0.1,
  color: '#000000',
  usePressure: true,
  minSizeFactor: 0.2,
  smoothing: false,
  stabilization: 0,
};

const BASE_LAYER: LayerItem = {
  id: 'layer-1',
  name: 'Layer 1',
  type: 'raster',
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  locked: false,
  parentId: null,
};

const DIMS: CanvasDimensions = { width: 800, height: 600, dpi: 300 };

function makeKeyEvent(
  type: 'keydown' | 'keyup',
  props: {
    key: string;
    code?: string;
    altKey?: boolean;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    repeat?: boolean;
  }
) {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as any;
  ev.key = props.key;
  ev.code = props.code ?? '';
  ev.altKey = Boolean(props.altKey);
  ev.shiftKey = Boolean(props.shiftKey);
  ev.ctrlKey = Boolean(props.ctrlKey);
  ev.metaKey = Boolean(props.metaKey);
  ev.repeat = Boolean(props.repeat);
  return ev;
}

function invokeReactPointerDown(
  el: any,
  props: {
    button?: number;
    pointerType?: string;
    altKey?: boolean;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    clientX?: number;
    clientY?: number;
  }
) {
  const reactPropsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const handler = reactPropsKey ? el[reactPropsKey]?.onPointerDown : null;
  expect(typeof handler).toBe('function');
  const nativeEv = {
    type: 'pointerdown',
    pointerId: 1,
    pointerType: props.pointerType ?? 'mouse',
    button: props.button ?? 0,
    buttons: (props.button ?? 0) === 0 ? 1 : props.button === 2 ? 2 : 4,
    altKey: Boolean(props.altKey),
    shiftKey: Boolean(props.shiftKey),
    ctrlKey: Boolean(props.ctrlKey),
    metaKey: Boolean(props.metaKey),
    clientX: props.clientX ?? 300,
    clientY: props.clientY ?? 250,
    isPrimary: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  const syntheticEv = {
    ...nativeEv,
    target: el,
    currentTarget: el,
    nativeEvent: nativeEv,
  };
  handler(syntheticEv);
  return syntheticEv;
}

describe('Selection Tool Modifier Priority over Global Modifier Keys', () => {
  let dom: ReturnType<typeof installTestDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installTestDom();
    vi.clearAllMocks();
    mockNativeBridge.isNativeCanvasActive.mockReturnValue(false);
    toolStoreActions.selectTool('select-rect');
    uiStoreActions.setAppView('workspace');
    uiStoreActions.setResizeCanvasModalOpen(false);
    uiStoreActions.updateAppSettings({
      ...DEFAULT_APP_SETTINGS,
      modifierKeys: { ...DEFAULT_MODIFIER_KEY_SETTINGS },
    });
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

  it('prevents GlobalShortcutListener from switching Marquee/Lasso/Wand to Pipette or Eraser on bare Alt or remapped Shift', () => {
    uiStoreActions.updateAppSettings({
      ...useUiStore.getState().appSettings,
      modifierKeys: {
        ...DEFAULT_MODIFIER_KEY_SETTINGS,
        alt: 'eyedropper',
        shift: 'temp-eraser',
        ctrl: 'eyedropper',
      },
    });

    function ListenerHost() {
      const isDrawingRef = useRef(false);
      const isSelectionPenDrawingRef = useRef(false);
      const isPipetteSamplingRef = useRef(false);
      return (
        <GlobalShortcutListener
          hasOpenDocument
          dimensions={DIMS}
          layers={[BASE_LAYER]}
          activeLayer={BASE_LAYER}
          activeLayerId={BASE_LAYER.id}
          selection={null}
          transformSession={null}
          textSession={null}
          activeAnimationTimeline={null}
          isSpaceDown={false}
          isHostModalOpen={false}
          isDrawingRef={isDrawingRef}
          isSelectionPenDrawingRef={isSelectionPenDrawingRef}
          isPipetteSamplingRef={isPipetteSamplingRef}
          handleUndo={() => {}}
          redo={() => {}}
          handleAddLayer={() => {}}
          handleTriggerOpenFile={() => {}}
          handleSave={() => {}}
          handleSaveAs={() => {}}
          duplicateLayer={() => {}}
          handleCutSelection={() => {}}
          handleCopySelection={() => {}}
          handleCopySelectedLayer={() => {}}
          handlePasteSelectedLayer={() => {}}
          handleMoveSelectionToNewLayer={() => {}}
          handleCopySelectionToNewLayer={() => {}}
          handleGroupSelectedLayers={() => {}}
          handleStartTransform={() => {}}
          handleSelectAll={() => {}}
          handleDeselect={() => {}}
          handleInvertSelection={() => {}}
          handleApplyReverseGradient={() => {}}
          handleOpenTonalModal={() => {}}
          handleUpdateAnimationTimeline={() => {}}
          handleAddAnimationCel={() => {}}
          toggleFlipHorizontal={() => {}}
          toggleFlipVertical={() => {}}
          handleClearSelection={() => {}}
          handleDeleteSelectedLayer={() => {}}
          handleCancelTransform={() => {}}
          handleCancelText={() => {}}
          handleApplyTransform={() => {}}
          handleProcessFile={() => {}}
          showToast={() => {}}
        />
      );
    }

    root = createRoot(dom.container);
    act(() => {
      root!.render(<ListenerHost />);
    });

    for (const selTool of ['select-rect', 'select-lasso', 'select-wand'] as const) {
      act(() => {
        toolStoreActions.selectTool(selTool);
      });

      // Bare Alt must NOT switch to pipette, and must preventDefault to block Windows menu focus
      const altDown = makeKeyEvent('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
      act(() => {
        dom.win.dispatchEvent(altDown);
      });
      expect(useToolStore.getState().tool).toBe(selTool);
      expect(altDown.defaultPrevented).toBe(true);

      const altUp = makeKeyEvent('keyup', { key: 'Alt', code: 'AltLeft', altKey: false });
      act(() => {
        dom.win.dispatchEvent(altUp);
      });
      expect(useToolStore.getState().tool).toBe(selTool);
      expect(altUp.defaultPrevented).toBe(true);

      // Bare Shift (remapped to temp-eraser) must NOT switch to eraser
      const shiftDown = makeKeyEvent('keydown', {
        key: 'Shift',
        code: 'ShiftLeft',
        shiftKey: true,
      });
      act(() => {
        dom.win.dispatchEvent(shiftDown);
      });
      expect(useToolStore.getState().tool).toBe(selTool);

      // Non-reserved Ctrl (remapped to eyedropper) still switches temporarily to pipette and reverts
      const ctrlDown = makeKeyEvent('keydown', {
        key: 'Control',
        code: 'ControlLeft',
        ctrlKey: true,
      });
      act(() => {
        dom.win.dispatchEvent(ctrlDown);
      });
      expect(useToolStore.getState().tool).toBe('pipette');

      const ctrlUp = makeKeyEvent('keyup', {
        key: 'Control',
        code: 'ControlLeft',
        ctrlKey: false,
      });
      act(() => {
        dom.win.dispatchEvent(ctrlUp);
      });
      expect(useToolStore.getState().tool).toBe(selTool);
    }

    // Switching back to Brush restores bare Alt -> temporary pipette
    act(() => {
      toolStoreActions.selectTool('brush');
    });
    act(() => {
      dom.win.dispatchEvent(
        makeKeyEvent('keydown', { key: 'Alt', code: 'AltLeft', altKey: true })
      );
    });
    expect(useToolStore.getState().tool).toBe('pipette');
    act(() => {
      dom.win.dispatchEvent(
        makeKeyEvent('keyup', { key: 'Alt', code: 'AltLeft', altKey: false })
      );
    });
    expect(useToolStore.getState().tool).toBe('brush');
  });

  it('keeps Marquee cursor and passes Alt, Shift, and Shift+Alt clicks to the Marquee tool instead of Sample Color / Pan / Brush Resize', () => {
    uiStoreActions.updateAppSettings({
      ...useUiStore.getState().appSettings,
      modifierKeys: {
        ...DEFAULT_MODIFIER_KEY_SETTINGS,
        alt: 'eyedropper',
        shift: 'pan',
        shiftAlt: 'brush-size',
        rightClick: 'eyedropper',
        space: 'pan',
      },
    });

    const onPointerDown = vi.fn();
    const onSampleColor = vi.fn();
    const onStartPan = vi.fn();
    const onStartRotate = vi.fn();

    function CanvasHost(props: {
      tool: ToolType;
      isAltDown: boolean;
      isShiftDown: boolean;
      isCtrlDown: boolean;
      isSpaceDown: boolean;
      heldModifierAction?: any;
    }) {
      const viewportRef = useRef<HTMLDivElement | null>(null);
      const interactionRef = useRef<HTMLDivElement | null>(null);
      return (
        <CanvasArea
          viewportRef={viewportRef}
          interactionRef={interactionRef}
          dimensions={DIMS}
          brushSettings={DEFAULT_BRUSH}
          onUpdateBrushSettings={() => {}}
          zoom={1}
          pan={{ x: 0, y: 0 }}
          rotation={0}
          isSpaceDown={props.isSpaceDown}
          isShiftDown={props.isShiftDown}
          isCtrlDown={props.isCtrlDown}
          isAltDown={props.isAltDown}
          heldModifierAction={props.heldModifierAction ?? 'none'}
          isRotateModifier={false}
          isPanning={false}
          isRotating={false}
          onStartPan={onStartPan}
          onStartRotate={onStartRotate}
          onSampleColor={onSampleColor}
          isHovering={true}
          cursorPos={{ x: 100, y: 100 }}
          onPointerDown={onPointerDown}
          onPointerMove={() => {}}
          onPointerUp={() => {}}
          onPointerEnter={() => {}}
          onPointerLeave={() => {}}
          layers={[BASE_LAYER]}
          activeLayerId={BASE_LAYER.id}
          getEffectiveOpacity={() => 1}
          isLayerEffectivelyVisible={() => true}
          tool={props.tool}
          hasOpenDocument={true}
        />
      );
    }

    root = createRoot(dom.container);

    // 1. Marquee + Alt held: cursor shows Subtract (-) badge (NOT pipette!), and Alt+Click reaches onPointerDown
    act(() => {
      root!.render(
        <CanvasHost
          tool="select-rect"
          isAltDown={true}
          isShiftDown={false}
          isCtrlDown={false}
          isSpaceDown={false}
          heldModifierAction="eyedropper"
        />
      );
    });

    const surface = findNode(
      dom.container,
      (n) => n.getAttribute?.('data-testid') === 'canvas-interaction-surface'
    );
    expect(surface).toBeTruthy();
    expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-rect'].subtract);
    expect(surface.style.cursor).not.toBe(PIPETTE_CURSOR_CSS);

    act(() => {
      invokeReactPointerDown(surface, { button: 0, altKey: true });
    });
    expect(onSampleColor).not.toHaveBeenCalled();
    expect(onPointerDown).toHaveBeenCalledTimes(1);
    expect(onPointerDown.mock.calls[0][0].altKey).toBe(true);

    // 2. Marquee + Shift held (even when Shift is mapped to Pan): cursor shows Add (+) badge, Shift+Click reaches onPointerDown
    onPointerDown.mockClear();
    onStartPan.mockClear();
    act(() => {
      root!.render(
        <CanvasHost
          tool="select-rect"
          isAltDown={false}
          isShiftDown={true}
          isCtrlDown={false}
          isSpaceDown={false}
          heldModifierAction="pan"
        />
      );
    });
    expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-rect'].add);
    act(() => {
      invokeReactPointerDown(surface, { button: 0, shiftKey: true });
    });
    expect(onStartPan).not.toHaveBeenCalled();
    expect(onPointerDown).toHaveBeenCalledTimes(1);
    expect(onPointerDown.mock.calls[0][0].shiftKey).toBe(true);

    // 3. Marquee + Shift+Alt held (default Brush Size): cursor shows Intersect (overlapping squares) badge, Shift+Alt+Click reaches onPointerDown
    onPointerDown.mockClear();
    act(() => {
      root!.render(
        <CanvasHost
          tool="select-rect"
          isAltDown={true}
          isShiftDown={true}
          isCtrlDown={false}
          isSpaceDown={false}
          heldModifierAction="brush-size"
        />
      );
    });
    expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-rect'].intersect);
    act(() => {
      invokeReactPointerDown(surface, { button: 0, shiftKey: true, altKey: true });
    });
    expect(onPointerDown).toHaveBeenCalledTimes(1);
    expect(onPointerDown.mock.calls[0][0].shiftKey).toBe(true);
    expect(onPointerDown.mock.calls[0][0].altKey).toBe(true);

    // 3b. Lasso & Magic Wand also display their matching Add / Subtract / Intersect cursor badges
    for (const selTool of ['select-lasso', 'select-wand'] as const) {
      act(() => {
        root!.render(
          <CanvasHost
            tool={selTool}
            isAltDown={false}
            isShiftDown={true}
            isCtrlDown={false}
            isSpaceDown={false}
          />
        );
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS[selTool].add);

      act(() => {
        root!.render(
          <CanvasHost
            tool={selTool}
            isAltDown={true}
            isShiftDown={false}
            isCtrlDown={false}
            isSpaceDown={false}
          />
        );
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS[selTool].subtract);

      act(() => {
        root!.render(
          <CanvasHost
            tool={selTool}
            isAltDown={true}
            isShiftDown={true}
            isCtrlDown={false}
            isSpaceDown={false}
          />
        );
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS[selTool].intersect);
    }

    // 4. Non-reserved modifiers still work while Marquee is active: Right Click samples color & Space+Click pans
    onPointerDown.mockClear();
    act(() => {
      root!.render(
        <CanvasHost
          tool="select-rect"
          isAltDown={false}
          isShiftDown={false}
          isCtrlDown={false}
          isSpaceDown={true}
          heldModifierAction="pan"
        />
      );
    });
    expect(surface.style.cursor).toBe('grab');
    act(() => {
      invokeReactPointerDown(surface, { button: 0 });
    });
    expect(onStartPan).toHaveBeenCalledTimes(1);
    expect(onPointerDown).not.toHaveBeenCalled();

    act(() => {
      root!.render(
        <CanvasHost
          tool="select-rect"
          isAltDown={false}
          isShiftDown={false}
          isCtrlDown={false}
          isSpaceDown={false}
        />
      );
    });
    expect(surface.style.cursor).toBe(SELECT_RECT_CURSOR_CSS);
    act(() => {
      invokeReactPointerDown(surface, { button: 2 });
    });
    expect(onSampleColor).toHaveBeenCalledTimes(1);

    // 5. Brush + Alt held still shows Pipette cursor and samples color
    onSampleColor.mockClear();
    onPointerDown.mockClear();
    act(() => {
      root!.render(
        <CanvasHost
          tool="brush"
          isAltDown={true}
          isShiftDown={false}
          isCtrlDown={false}
          isSpaceDown={false}
          heldModifierAction="eyedropper"
        />
      );
    });
    expect(surface.style.cursor).toBe(PIPETTE_CURSOR_CSS);
    act(() => {
      invokeReactPointerDown(surface, { button: 0, altKey: true });
    });
    expect(onSampleColor).toHaveBeenCalledTimes(1);
    expect(onPointerDown).not.toHaveBeenCalled();
  });

  it('masks shift, alt, and shiftAlt in setNativePolicy for selection combine tools and restores them for brush', async () => {
    mockNativeBridge.isNativeCanvasActive.mockReturnValue(true);
    mockNativeBridge.initNativeEngineBridge.mockResolvedValue(true);
    uiStoreActions.updateAppSettings({
      ...useUiStore.getState().appSettings,
      modifierKeys: {
        ...DEFAULT_MODIFIER_KEY_SETTINGS,
        alt: 'pan',
        shift: 'rotate',
        shiftAlt: 'zoom-drag',
        space: 'pan',
        ctrlAlt: 'brush-size',
        rightClick: 'eyedropper',
      },
    });

    function NativeViewportHost({ tool }: { tool: ToolType }) {
      const viewportRef = useRef<HTMLDivElement | null>(null);
      useNativeEngineViewport({
        viewportRef,
        dimensions: DIMS,
        showCheckerboard: true,
        hasOpenDocument: true,
        tool,
        brushSettings: DEFAULT_BRUSH,
        primaryColor: '#000000',
        activeLayer: BASE_LAYER,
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
      return <div ref={viewportRef} />;
    }

    root = createRoot(dom.container);
    await act(async () => {
      root!.render(<NativeViewportHost tool="select-rect" />);
      await Promise.resolve();
    });

    expect(mockNativeBridge.setNativePolicy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modifierKeys: expect.objectContaining({
          alt: 'none',
          shift: 'none',
          shiftAlt: 'none',
          space: 'pan',
          ctrlAlt: 'brush-size',
          rightClick: 'eyedropper',
        }),
      })
    );

    mockNativeBridge.setNativePolicy.mockClear();
    await act(async () => {
      root!.render(<NativeViewportHost tool="brush" />);
      await Promise.resolve();
    });

    expect(mockNativeBridge.setNativePolicy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modifierKeys: expect.objectContaining({
          alt: 'pan',
          shift: 'rotate',
          shiftAlt: 'zoom-drag',
          space: 'pan',
          ctrlAlt: 'brush-size',
          rightClick: 'eyedropper',
        }),
      })
    );
  });

  it('resolves UI Selection Mode as base mode with Shift/Alt/Shift+Alt temporary overrides and updates CanvasArea cursor live', async () => {
    // 1. Pure resolver matrix: no modifier uses baseMode; Shift/Alt/Shift+Alt always override
    for (const base of ['replace', 'add', 'subtract', 'intersect'] as const) {
      expect(resolveSelectionCombineMode(base)).toBe(base);
      expect(resolveSelectionCombineMode(base, { shiftKey: false, altKey: false })).toBe(base);
      expect(resolveSelectionCombineMode(base, { shiftKey: true, altKey: false })).toBe('add');
      expect(resolveSelectionCombineMode(base, { shiftKey: false, altKey: true })).toBe('subtract');
      expect(resolveSelectionCombineMode(base, { shiftKey: true, altKey: true })).toBe('intersect');
    }

    // 2. CanvasArea cursor reflects UI Selection Mode without modifiers and overrides while held
    function CursorHost({
      tool,
      isShiftDown,
      isAltDown,
    }: {
      tool: ToolType;
      isShiftDown: boolean;
      isAltDown: boolean;
    }) {
      const viewportRef = useRef<HTMLDivElement | null>(null);
      const interactionRef = useRef<HTMLDivElement | null>(null);
      return (
        <CanvasArea
          viewportRef={viewportRef}
          interactionRef={interactionRef}
          dimensions={DIMS}
          brushSettings={DEFAULT_BRUSH}
          onUpdateBrushSettings={() => {}}
          zoom={1}
          pan={{ x: 0, y: 0 }}
          rotation={0}
          isSpaceDown={false}
          isShiftDown={isShiftDown}
          isCtrlDown={false}
          isAltDown={isAltDown}
          heldModifierAction="none"
          isRotateModifier={false}
          isPanning={false}
          isRotating={false}
          onStartPan={() => {}}
          onStartRotate={() => {}}
          onSampleColor={() => {}}
          isHovering={true}
          cursorPos={{ x: 100, y: 100 }}
          onPointerDown={() => {}}
          onPointerMove={() => {}}
          onPointerUp={() => {}}
          onPointerEnter={() => {}}
          onPointerLeave={() => {}}
          layers={[BASE_LAYER]}
          activeLayerId={BASE_LAYER.id}
          getEffectiveOpacity={() => 1}
          isLayerEffectivelyVisible={() => true}
          tool={tool}
          hasOpenDocument={true}
        />
      );
    }

    try {
      root = createRoot(dom.container);
      await act(async () => {
        toolStoreActions.setSelectionMode('add');
        root!.render(<CursorHost tool="select-rect" isShiftDown={false} isAltDown={false} />);
        await Promise.resolve();
      });
      const surface = findNode(
        dom.container,
        (n) => n.tagName === 'MAIN' && n.className.includes('bg-ui-canvas-matte')
      );
      expect(surface).not.toBeNull();
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-rect'].add);

      // Alt temporarily overrides Add -> Subtract
      await act(async () => {
        root!.render(<CursorHost tool="select-rect" isShiftDown={false} isAltDown={true} />);
        await Promise.resolve();
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-rect'].subtract);

      // Releasing Alt returns to Add
      await act(async () => {
        root!.render(<CursorHost tool="select-rect" isShiftDown={false} isAltDown={false} />);
        await Promise.resolve();
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-rect'].add);

      // Switching UI Selection Mode to Intersect updates cursor immediately for Lasso & Wand too
      await act(async () => {
        toolStoreActions.setSelectionMode('intersect');
        root!.render(<CursorHost tool="select-lasso" isShiftDown={false} isAltDown={false} />);
        await Promise.resolve();
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-lasso'].intersect);

      await act(async () => {
        root!.render(<CursorHost tool="select-wand" isShiftDown={false} isAltDown={false} />);
        await Promise.resolve();
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-wand'].intersect);

      // Shift temporarily overrides Intersect -> Add
      await act(async () => {
        root!.render(<CursorHost tool="select-wand" isShiftDown={true} isAltDown={false} />);
        await Promise.resolve();
      });
      expect(surface.style.cursor).toBe(SELECTION_COMBINE_CURSORS['select-wand'].add);
    } finally {
      await act(async () => {
        toolStoreActions.setSelectionMode('replace');
        await Promise.resolve();
      });
    }
  });
});
