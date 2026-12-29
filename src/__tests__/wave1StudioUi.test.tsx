import { act, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrushSettings, CspBrush, LayerItem } from '../types/editor';
import { DEFAULT_APPEARANCE_CONFIG } from '../types/appearance';
import * as brushStorage from '../utils/brushStorage';
import {
  toolStoreActions,
  uiStoreActions,
  useToolStore,
  workspaceStoreActions,
} from '../stores';
import {
  isWorkspaceInteractionActive,
  releaseAllWorkspaceInteractionLocks,
} from '../utils/workspacePointerGuard';
import { CAMERA_CHANGE_EVENT } from '../hooks/useCanvasNavigation';
import { hsvToRgb } from '../utils/colorUtils';
import { FocusModeOverlay } from '../components/focus/FocusModeOverlay';
import { WorkspaceCommandHandlers } from '../components/CommandBar';
import {
  CanvasViewportHud,
  DEBUG_PERF_HUD_STORAGE_KEY,
} from '../components/canvasArea/CanvasViewportHud';
import {
  COLOR_WHEEL_MODE_STORAGE_KEY,
  ColorWheel,
  computeTriangleBarycentricRgb,
  getTriangleVertices,
  normalizeHueDegrees,
} from '../components/ColorWheel';
import { ColorSlider } from '../components/ColorSlider';
import { ToolStrip } from '../components/ToolStrip';
import { ScrubSlider } from '../components/ui/ScrubSlider';
import { PrecisionNumberInput } from '../components/ui/PrecisionNumberInput';
import { RightSidebar } from '../components/RightSidebar';
import { FloatingBrushPill, MAX_BRUSH_SIZE } from '../components/FloatingBrushPill';
import { ToolOptionsBar } from '../components/ToolOptionsBar';
import { StatusBar } from '../components/StatusBar';
import { Header } from '../components/Header';
import { QuickBrushPanel } from '../components/QuickBrushPanel';

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;

  setProperty(k: string, v: string) {
    this.map.set(k, String(v));
    this[k] = String(v);
  }

  getPropertyValue(k: string): string {
    return this.map.get(k) ?? (typeof this[k] === 'string' ? (this[k] as string) : '');
  }

  removeProperty(k: string) {
    this.map.delete(k);
    delete this[k];
  }
}

function createTracked2DContext(stats: { conicCalls: number; putImageDataCalls: number }) {
  const grad = { addColorStop: () => {} };
  return {
    resetTransform: () => {},
    setTransform: () => {},
    scale: () => {},
    clearRect: () => {},
    save: () => {},
    restore: () => {},
    createConicGradient: () => {
      stats.conicCalls += 1;
      return grad;
    },
    createLinearGradient: () => grad,
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
    putImageData: () => {
      stats.putImageDataCalls += 1;
    },
    beginPath: () => {},
    arc: () => {},
    closePath: () => {},
    fill: () => {},
    stroke: () => {},
    translate: () => {},
    rotate: () => {},
    fillRect: () => {},
    strokeRect: () => {},
    drawImage: () => {},
    fillText: () => {},
    moveTo: () => {},
    lineTo: () => {},
    clip: () => {},
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
  };
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style = new MiniStyle();
  className = '';
  disabled = false;
  type = '';
  checked = false;
  selected = false;
  defaultSelected = false;
  autoFocus = false;
  clientWidth = 200;
  clientHeight = 120;
  scrollTop = 0;
  scrollHeight = 120;
  offsetWidth = 200;
  offsetHeight = 120;
  attrs = new Map<string, string>();
  capturedPointers = new Set<number>();
  widthSets = 0;
  heightSets = 0;
  ctxStats = { conicCalls: 0, putImageDataCalls: 0 };
  private _width = 160;
  private _height = 160;
  private _value = '';
  private _ctx2d: ReturnType<typeof createTracked2DContext> | null = null;

  constructor(
    tag: string,
    public ownerDocument: MiniDoc
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get width(): number {
    return this._width;
  }

  set width(v: number) {
    this.widthSets += 1;
    this._width = Number(v);
  }

  get height(): number {
    return this._height;
  }

  set height(v: number) {
    this.heightSets += 1;
    this._height = Number(v);
  }

  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attrs.entries()) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        out[camel] = v;
      }
    }
    return out;
  }

  get options(): MiniEl[] {
    return this.findAll((c) => c !== this && c.tagName === 'OPTION');
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    this._value = String(v);
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get textContent(): string {
    return this.childNodes
      .map((c) =>
        c instanceof MiniText ? c.nodeValue : c instanceof MiniEl ? c.textContent : ''
      )
      .join('');
  }

  set textContent(val: string) {
    this.childNodes = val ? [new MiniText(val, this.ownerDocument)] : [];
  }

  getContext(kind: string) {
    if (kind !== '2d') return null;
    if (!this._ctx2d) {
      this._ctx2d = createTracked2DContext(this.ctxStats);
    }
    return this._ctx2d;
  }

  getBoundingClientRect() {
    return {
      left: 20,
      top: 40,
      width: this.clientWidth,
      height: this.clientHeight,
      right: 20 + this.clientWidth,
      bottom: 40 + this.clientHeight,
      x: 20,
      y: 40,
      toJSON: () => ({}),
    };
  }

  setPointerCapture(pointerId: number) {
    this.capturedPointers.add(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.capturedPointers.has(pointerId);
  }

  releasePointerCapture(pointerId: number) {
    this.capturedPointers.delete(pointerId);
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  select() {}

  matchesSimpleSelector(sel: string): boolean {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('[')) {
      const m = trimmed.match(/^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/);
      if (!m) return false;
      const attrVal = this.getAttribute(m[1]);
      if (m[2] === undefined) return attrVal !== null;
      return attrVal === m[2];
    }
    return this.tagName === trimmed.toUpperCase();
  }

  closest(selectorList: string): MiniEl | null {
    const selectors = selectorList.split(',').map((s) => s.trim());
    let cur: MiniEl | null = this;
    while (cur) {
      if (selectors.some((sel) => cur!.matchesSimpleSelector(sel))) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    node: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, node);
    else this.childNodes.push(node);
    return node;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'type') this.type = String(v);
    if (k === 'value') this._value = String(v);
    if (k === 'disabled') this.disabled = true;
    if (k === 'autofocus') this.autoFocus = true;
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const c of this.childNodes) {
      if (c === target) return true;
      if (c instanceof MiniEl && c.contains(target)) return true;
    }
    return false;
  }

  override dispatchEvent(event: Event): boolean {
    if (!event.target) {
      Object.defineProperty(event, 'target', { value: this, configurable: true });
    }
    let cur: MiniEl | null = this;
    while (cur) {
      Object.defineProperty(event, 'currentTarget', { value: cur, configurable: true });
      EventTarget.prototype.dispatchEvent.call(cur, event);
      if (!event.bubbles || event.cancelBubble) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }

  findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (node: MiniEl | MiniText | MiniComment) => {
      if (node instanceof MiniEl) {
        if (pred(node)) out.push(node);
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(this);
    return out;
  }

  findByAttr(attr: string, value: string): MiniEl | null {
    return this.findAll((el) => el.getAttribute(attr) === value)[0] ?? null;
  }
}

interface MiniDoc {
  nodeType: number;
  nodeName: string;
  documentElement: MiniEl;
  body: MiniEl;
  activeElement: MiniEl;
  defaultView: Record<string, unknown>;
  oninput: ((ev: Event) => void) | null;
  onchange: ((ev: Event) => void) | null;
  createElement: (tag: string) => MiniEl;
  createElementNS: (_ns: string, tag: string) => MiniEl;
  createTextNode: (text: string) => MiniText;
  createComment: (text: string) => MiniComment;
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
  querySelectorAll: () => MiniEl[];
  elementFromPoint: (x: number, y: number) => MiniEl | null;
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function installMiniDom() {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved: Record<string, unknown> = {
    window: g.window,
    document: g.document,
    HTMLElement: g.HTMLElement,
    HTMLInputElement: g.HTMLInputElement,
    Node: g.Node,
    Element: g.Element,
    ResizeObserver: g.ResizeObserver,
    localStorage: g.localStorage,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.ResizeObserver = MockResizeObserver;
  g.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  g.cancelAnimationFrame = () => {};

  const storage: Record<string, string> = {};
  g.localStorage = {
    getItem: (k: string) => storage[k] ?? null,
    setItem: (k: string, v: string) => {
      storage[k] = String(v);
    },
    removeItem: (k: string) => {
      delete storage[k];
    },
    clear: () => {
      Object.keys(storage).forEach((k) => delete storage[k]);
    },
  };

  const winTarget = new EventTarget();
  const docTarget = new EventTarget();

  const mockDoc: MiniDoc = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as MiniEl,
    body: null as unknown as MiniEl,
    activeElement: null as unknown as MiniEl,
    defaultView: null as unknown as Record<string, unknown>,
    oninput: null,
    onchange: null,
    createElement: (tag: string) => new MiniEl(tag, mockDoc),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag, mockDoc),
    createTextNode: (text: string) => new MiniText(text, mockDoc),
    createComment: (text: string) => new MiniComment(text, mockDoc),
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    querySelectorAll: () => [],
    elementFromPoint: () => null,
  };

  mockDoc.documentElement = new MiniEl('html', mockDoc);
  mockDoc.body = new MiniEl('body', mockDoc);
  mockDoc.documentElement.appendChild(mockDoc.body);
  mockDoc.activeElement = mockDoc.body;

  class MockIFrame extends MiniEl {}
  const mockWin: Record<string, unknown> = {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    document: mockDoc,
    Node: MiniEl,
    Element: MiniEl,
    HTMLElement: MiniEl,
    HTMLInputElement: MiniEl,
    SVGElement: MiniEl,
    HTMLIFrameElement: MockIFrame,
    Event,
    CustomEvent,
    setInterval,
    clearInterval,
    getSelection: () => ({
      toString: () => '',
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
    }),
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
  };
  mockDoc.defaultView = mockWin;

  g.window = mockWin;
  g.document = mockDoc;
  g.HTMLElement = MiniEl;
  g.HTMLInputElement = MiniEl;
  g.Node = MiniEl;
  g.Element = MiniEl;

  const container = new MiniEl('div', mockDoc);
  mockDoc.body.appendChild(container);

  return {
    container,
    mockDoc,
    mockWin,
    winTarget,
    storage,
    cleanup: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

function getReactProps(el: MiniEl): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function invokeReactProp(el: MiniEl | null | undefined, propName: string, event: unknown = {}) {
  if (!el) throw new Error(`Element not found when invoking ${propName}`);
  const fn = getReactProps(el)[propName];
  if (typeof fn !== 'function') {
    throw new Error(`React prop ${propName} is not a function on <${el.tagName}>`);
  }
  return (fn as (ev: unknown) => unknown)({
    preventDefault: () => {},
    stopPropagation: () => {},
    currentTarget: el,
    target: el,
    button: 0,
    pointerId: 1,
    clientX: 40,
    clientY: 60,
    shiftKey: false,
    altKey: false,
    ...((event as Record<string, unknown>) || {}),
  });
}

function makeHandlers(overrides: Partial<WorkspaceCommandHandlers> = {}): WorkspaceCommandHandlers {
  return {
    canUndo: true,
    canRedo: true,
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onSave: vi.fn(),
    onNewLayer: vi.fn(),
    onFlipHorizontal: vi.fn(),
    onFlipVertical: vi.fn(),
    flipX: false,
    flipY: false,
    onToggleValueCheck: vi.fn(),
    valueCheckEnabled: false,
    onResetZoom: vi.fn(),
    onResetZoomTo100: vi.fn(),
    onResetRotation: vi.fn(),
    onSwapColors: vi.fn(),
    onToggleTransparentColor: vi.fn(),
    hasOpenDocument: true,
    ...overrides,
  };
}

function makeBrushSettings(overrides: Partial<BrushSettings> = {}): BrushSettings {
  return {
    ...useToolStore.getState().brushSettings,
    size: 16,
    opacity: 1,
    flow: 1,
    hardness: 0.85,
    stabilization: 5,
    ...overrides,
  };
}

const SAMPLE_LAYERS: LayerItem[] = [
  {
    id: 'layer-3',
    name: 'Highlights',
    type: 'raster',
    parentId: null,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
  },
  {
    id: 'layer-2',
    name: 'Shadows',
    type: 'raster',
    parentId: null,
    visible: true,
    opacity: 0.8,
    blendMode: 'multiply',
    locked: false,
  },
  {
    id: 'layer-1',
    name: 'Base',
    type: 'raster',
    parentId: null,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
  },
];

describe('Wave 1 Studio UI, Focus Mode HUD, ColorWheel & Ergonomics', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
    releaseAllWorkspaceInteractionLocks();
    workspaceStoreActions.resetWorkspace();
    workspaceStoreActions.resetFocusHud();
    workspaceStoreActions.resetQuickBrushPanel();
    workspaceStoreActions.setQuickBrushPanelVisible(true);
    workspaceStoreActions.setPalettesHidden(false);
    uiStoreActions.replaceAppearance({ ...DEFAULT_APPEARANCE_CONFIG }, { persist: false });
    uiStoreActions.setIsDrawing(false);
    toolStoreActions.selectTool('brush');
    toolStoreActions.updateBrushSettings({ size: 12, opacity: 1, flow: 1, stabilization: 5 });
    toolStoreActions.setPrimaryColor('#224488', false);
    toolStoreActions.setSecondaryColor('#f0f0f0', false);
    if (useToolStore.getState().isTransparentColor) {
      toolStoreActions.toggleTransparentColor();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    releaseAllWorkspaceInteractionLocks();
    workspaceStoreActions.setPalettesHidden(false);
    dom.cleanup();
  });

  it('marks ALL 5 Focus Mode HUD widgets with data-native-occluder="true", locks drag & emits ink:occluders-dirty, and renders Flip/Value indicators when header is hidden', () => {
    workspaceStoreActions.setPalettesHidden(true);
    workspaceStoreActions.updateFocusHud({
      showToolRail: true,
      showBrushSlidersHud: true,
      showQuickActionDock: true,
      showFloatingColorWheel: true,
      hideHeaderInFocus: true,
    });

    const handlers = makeHandlers({ flipX: true, valueCheckEnabled: true });
    let dirtyCount = 0;
    dom.winTarget.addEventListener('ink:occluders-dirty', () => {
      dirtyCount += 1;
    });

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<FocusModeOverlay colorMode="color" commandHandlers={handlers} />);
    });

    const widgetTestIds = [
      'focus-exit-cluster',
      'focus-tool-rail',
      'focus-brush-sliders-hud',
      'focus-quick-action-dock',
      'focus-color-card',
    ];
    for (const tid of widgetTestIds) {
      const el = dom.container.findByAttr('data-testid', tid);
      expect(el, `Expected Focus HUD widget ${tid} to mount`).not.toBeNull();
      expect(el?.getAttribute('data-native-occluder')).toBe('true');
    }

    // Unified 1000px cap on FocusBrushSlidersHud
    const focusSizeSlider = dom.container.findByAttr('data-testid', 'focus-brush-size-slider');
    expect(focusSizeSlider?.getAttribute('aria-valuemax')).toBe('1000');

    // Flip H and Value B/W warning indicators when hideHeaderInFocus=true
    const indicators = dom.container.findByAttr('data-testid', 'focus-view-state-indicators');
    expect(indicators).not.toBeNull();
    expect(indicators?.getAttribute('data-native-occluder')).toBe('true');
    const flipBadge = dom.container.findByAttr('data-testid', 'focus-flip-indicator');
    const valueBadge = dom.container.findByAttr('data-testid', 'focus-value-check-indicator');
    expect(flipBadge?.textContent).toContain('Flip H');
    expect(valueBadge?.textContent).toContain('Value B/W');

    // Dragging a Focus HUD acquires workspace interaction lock, emits ink:occluders-dirty, and releases lock on pointerup
    const dragHandle = dom.container.findByAttr('data-testid', 'focus-color-card-drag-handle');
    const dirtyBeforeDrag = dirtyCount;
    act(() => {
      invokeReactProp(dragHandle, 'onPointerDown', { clientX: 50, clientY: 60, pointerId: 7 });
    });
    expect(isWorkspaceInteractionActive()).toBe(true);

    act(() => {
      dom.winTarget.dispatchEvent(
        Object.assign(new Event('pointermove'), { clientX: 120, clientY: 140, pointerId: 7 })
      );
    });
    expect(dirtyCount).toBeGreaterThan(dirtyBeforeDrag);

    act(() => {
      dom.winTarget.dispatchEvent(
        Object.assign(new Event('pointerup'), { clientX: 120, clientY: 140, pointerId: 7 })
      );
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
  });

  it('CanvasViewportHud fixes Ctrl+Alt+Drag resize preview (single transform, upright sibling tooltip, 0-lag) and hides dev NativeGpuPerfHud + Clear button by default', () => {
    const brushSettings = makeBrushSettings({ size: 64, hardness: 0.5 });
    const clearSpy = vi.fn();
    const baseProps = {
      canvasProps: {
        viewportRef: { current: null },
        dimensions: { width: 1000, height: 1000, dpi: 300 },
        brushSettings,
        onUpdateBrushSettings: vi.fn(),
        layers: SAMPLE_LAYERS,
        tool: 'brush' as const,
      } as never,
      cursorRingRef: { current: null },
      pointerStatRef: { current: null },
      livePan: { x: 0, y: 0 },
      liveZoom: 1,
      liveRotation: 45,
      liveFlipX: false,
      liveFlipY: false,
      cursorWidth: 64,
      cursorHeight: 64,
      totalAngleDeg: 45,
      isCustomTip: false,
      isSquare: false,
      tipOutline: null,
      isResizingBrush: true,
      liveResizePreview: { size: 64, hardness: 0.5 },
      resizePreviewX: 300,
      resizePreviewY: 220,
      quickPalettePos: null,
      setQuickPalettePos: vi.fn(),
      nativeCanvasActive: true,
      onClearNativeCanvas: clearSpy,
    };

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<CanvasViewportHud {...baseProps} />);
    });

    // 1. Resize preview ring has single style.transform and NO Tailwind -translate-x-1/2 / -translate-y-1/2
    const ring = dom.container.findByAttr('data-testid', 'brush-resize-preview-ring');
    expect(ring).not.toBeNull();
    expect(ring!.className).toContain('pointer-events-none');
    expect(ring!.className).not.toContain('-translate-x-1/2');
    expect(ring!.className).not.toContain('-translate-y-1/2');
    expect(ring!.style.transform).toBe('translate(-50%, -50%) rotate(45deg)');

    // 2. Preview disc has NO width/height CSS transition lag
    const disc = dom.container.findByAttr('data-testid', 'brush-resize-preview-disc');
    expect(disc).not.toBeNull();
    expect(disc!.className).toContain('border-white');
    expect(disc!.className).not.toContain('transition-[width,height]');
    expect(disc!.className).not.toContain('duration-75');

    // 3. Tooltip is OUTSIDE the rotated ring wrapper and has NO rotate() transform
    const tooltip = dom.container.findByAttr('data-testid', 'brush-resize-preview-tooltip');
    expect(tooltip).not.toBeNull();
    expect(ring!.contains(tooltip)).toBe(false);
    expect(String(tooltip!.style.transform ?? '')).not.toContain('rotate(');
    expect(tooltip!.textContent).toContain('64');
    expect(tooltip!.textContent).toContain('50');

    // 4. NativeGpuPerfHud hidden by default & zero "Clear" button anywhere
    expect(dom.container.findByAttr('data-testid', 'native-gpu-perf-hud')).toBeNull();
    const clearButtons = dom.container.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim().toLowerCase() === 'clear'
    );
    expect(clearButtons.length).toBe(0);

    // 5. Enabling debug flag shows read-only pointer-events-none NativeGpuPerfHud (no occluder IPC churn, NO Clear button)
    dom.storage[DEBUG_PERF_HUD_STORAGE_KEY] = '1';
    act(() => {
      dom.winTarget.dispatchEvent(new Event('storage'));
    });
    const perfHud = dom.container.findByAttr('data-testid', 'native-gpu-perf-hud');
    expect(perfHud).not.toBeNull();
    expect(perfHud!.className).toContain('pointer-events-none');
    expect(perfHud!.getAttribute('data-native-occluder')).toBeNull();
    expect(perfHud!.findAll((el) => el.tagName === 'BUTTON').length).toBe(0);
  });

  it('CanvasViewportHud renders clamped Eyedropper Color Loupe and auto-fading Studio Action Toast on custom DOM events', () => {
    vi.useFakeTimers();
    const brushSettings = makeBrushSettings();

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <CanvasViewportHud
          canvasProps={{
            viewportRef: { current: null },
            dimensions: { width: 1000, height: 1000, dpi: 300 },
            brushSettings,
            onUpdateBrushSettings: vi.fn(),
            layers: SAMPLE_LAYERS,
            tool: 'brush',
          } as never}
          cursorRingRef={{ current: null }}
          pointerStatRef={{ current: null }}
          livePan={{ x: 0, y: 0 }}
          liveZoom={1}
          liveRotation={0}
          liveFlipX={false}
          liveFlipY={false}
          cursorWidth={16}
          cursorHeight={16}
          totalAngleDeg={0}
          isCustomTip={false}
          isSquare={false}
          tipOutline={null}
          isResizingBrush={false}
          resizePreviewX={0}
          resizePreviewY={0}
          quickPalettePos={null}
          setQuickPalettePos={vi.fn()}
        />
      );
    });

    // Eyedropper loupe appears on ink:eyedropper-loupe, clamped inside viewport
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent('ink:eyedropper-loupe', {
          detail: {
            active: true,
            x: 5, // near left edge -> should clamp to >= 54px
            y: 10, // near top edge -> should clamp to >= 54px
            sampledColor: '#ff5500',
            currentColor: '#224488',
          },
        })
      );
    });

    const loupe = dom.container.findByAttr('data-testid', 'eyedropper-color-loupe');
    expect(loupe).not.toBeNull();
    expect(loupe!.className).toContain('pointer-events-none');
    expect(loupe!.className).toContain('w-[96px]');
    expect(loupe!.className).toContain('h-[96px]');
    expect(loupe!.className).not.toContain('flex-col');
    expect(loupe!.style.transform).toBe('translate(-50%, -50%)');
    expect(loupe!.getAttribute('data-sampled-color')).toBe('#FF5500');
    expect(loupe!.getAttribute('data-current-color')).toBe('#224488');
    expect(parseFloat(String(loupe!.style.left))).toBeGreaterThanOrEqual(54);
    expect(parseFloat(String(loupe!.style.top))).toBeGreaterThanOrEqual(54);
    const hexPill = dom.container.findByAttr('data-testid', 'eyedropper-loupe-hex')!;
    expect(hexPill.textContent).toBe('#FF5500');
    expect(hexPill.className).toContain('absolute');
    expect(hexPill.className).toContain('top-[calc(100%+4px)]');
    expect(hexPill.className).not.toContain('-translate-x-1/2');
    expect(hexPill.style.transform).toBe('translateX(-50%)');

    // Dismissing eyedropper loupe removes it
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent('ink:eyedropper-loupe', { detail: { active: false } })
      );
    });
    expect(dom.container.findByAttr('data-testid', 'eyedropper-color-loupe')).toBeNull();

    // Studio Action Toast appears on ink:action-toast and auto-fades cleanly after ~1.15s
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent('ink:action-toast', {
          detail: { message: 'Undo: Brush Stroke', kind: 'history' },
        })
      );
    });
    const toast = dom.container.findByAttr('data-testid', 'canvas-action-toast');
    expect(toast).not.toBeNull();
    expect(toast!.className).toContain('pointer-events-none');
    expect(toast!.getAttribute('data-toast-kind')).toBe('history');
    expect(toast!.textContent).toContain('Undo: Brush Stroke');
    expect(toast!.getAttribute('data-fading')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(950);
    });
    expect(
      dom.container.findByAttr('data-testid', 'canvas-action-toast')?.getAttribute('data-fading')
    ).toBe('true');

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(dom.container.findByAttr('data-testid', 'canvas-action-toast')).toBeNull();
  });

  it('ColorWheel renders exact barycentric triangle colors (0% gray-edge chroma bleed), never reallocates canvas on HSV updates, clamps hue < 360, snaps 15° with Shift, and persists wheelMode', () => {
    // 1. Exact triangle barycentric math along White–Black edge for pure red hue
    const pureRed = hsvToRgb(0, 1, 1);
    const { pTip, pWhite, pBlack } = getTriangleVertices(90, 90, 60, 0);
    for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      const mx = pBlack.x + t * (pWhite.x - pBlack.x);
      const my = pBlack.y + t * (pWhite.y - pBlack.y);
      const sample = computeTriangleBarycentricRgb(mx, my, pTip, pWhite, pBlack, pureRed);
      expect(sample.r).toBe(sample.g);
      expect(sample.g).toBe(sample.b);
      expect(Math.abs(sample.r - Math.round(t * 255))).toBeLessThanOrEqual(1);
    }
    const tipSample = computeTriangleBarycentricRgb(pTip.x, pTip.y, pTip, pWhite, pBlack, pureRed);
    expect(tipSample.r).toBe(255);
    expect(tipSample.g).toBe(0);
    expect(tipSample.b).toBe(0);

    // 2. Hue normalization strictly [0, 360) and Shift 15° snap
    expect(normalizeHueDegrees(359.8, false)).toBe(0);
    expect(normalizeHueDegrees(360, false)).toBe(0);
    expect(normalizeHueDegrees(-0.2, false)).toBe(0);
    expect(normalizeHueDegrees(14, true)).toBe(15);
    expect(normalizeHueDegrees(355, true)).toBe(0);
    expect(normalizeHueDegrees(23, true)).toBe(30);

    // 3. Zero canvas reallocation & zero conic ring repaint across HSV updates
    const onPrimary = vi.fn();
    const renderWheel = (primaryColor: string) => {
      act(() => {
        if (!root) root = createRoot(dom.container as unknown as Element);
        root.render(
          <ColorWheel
            primaryColor={primaryColor}
            secondaryColor="#ffffff"
            onPrimaryColorChange={onPrimary}
            onSecondaryColorChange={vi.fn()}
            onSwapColors={vi.fn()}
            containerWidth={180}
            containerHeight={180}
          />
        );
      });
    };

    renderWheel('#ff0000');
    const ringCanvas = dom.container.findByAttr('data-testid', 'color-wheel-ring-canvas')!;
    const svCanvas = dom.container.findByAttr('data-testid', 'color-wheel-sv-canvas')!;
    expect(ringCanvas).not.toBeNull();
    expect(svCanvas).not.toBeNull();

    const widthSetsAfterMount = svCanvas.widthSets;
    const heightSetsAfterMount = svCanvas.heightSets;
    const conicCallsAfterMount = ringCanvas.ctxStats.conicCalls;
    expect(conicCallsAfterMount).toBe(1);

    // Multiple HSV updates must NOT reallocate canvas buffers or repaint hue ring
    renderWheel('#00ff00');
    renderWheel('#0000ff');
    renderWheel('#cc6633');
    expect(svCanvas.widthSets).toBe(widthSetsAfterMount);
    expect(svCanvas.heightSets).toBe(heightSetsAfterMount);
    expect(ringCanvas.ctxStats.conicCalls).toBe(conicCallsAfterMount);

    // 4. Mode toggle persists to localStorage
    const toggleBtn = dom.container.findByAttr('data-testid', 'color-wheel-mode-toggle')!;
    act(() => {
      toggleBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(dom.storage[COLOR_WHEEL_MODE_STORAGE_KEY]).toBe('triangle');
    expect(
      dom.container.findByAttr('data-testid', 'color-wheel-container')?.getAttribute('data-wheel-mode')
    ).toBe('triangle');

    // 5. Pointer drag acquires workspace interaction lock & releases unconditionally on lostpointercapture
    act(() => {
      invokeReactProp(svCanvas, 'onPointerDown', { clientX: 100, clientY: 120, pointerId: 9 });
    });
    expect(isWorkspaceInteractionActive()).toBe(true);
    act(() => {
      invokeReactProp(svCanvas, 'onLostPointerCapture', { pointerId: 9 });
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
  });

  it('ToolStrip has one Selection button that brings back the last selection tool', () => {
    act(() => {
      toolStoreActions.selectTool('select-lasso');
      toolStoreActions.selectTool('brush');
      root = createRoot(dom.container as unknown as Element);
      root.render(<ToolStrip />);
    });
    for (const tool of ['rect', 'lasso', 'wand', 'pen']) {
      expect(dom.container.findByAttr('data-testid', `toolstrip-select-${tool}-btn`)).toBeNull();
    }
    const button = dom.container.findByAttr('data-testid', 'toolstrip-selection-btn')!;
    act(() => {
      button.dispatchEvent(new Event('click', { bubbles: true }) as never);
    });
    expect(useToolStore.getState().tool).toBe('select-lasso');
    act(() => toolStoreActions.selectTool('brush'));
  });

  it('ToolStrip displays accurate shortcut labels matching shortcutManager.ts', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<ToolStrip />);
    });

    expect(dom.container.findByAttr('data-testid', 'toolstrip-frame-btn')?.getAttribute('title')).toBe(
      'Frame Border (F)'
    );
    expect(dom.container.findByAttr('data-testid', 'toolstrip-object-btn')?.getAttribute('title')).toBe(
      'Object'
    );
  });

  it('ColorSlider toggles transparent color (C) instead of switching to eraser, fast-tap commits without reverting, and handles lostpointercapture lock cleanup', () => {
    const onSelectTool = vi.fn();
    const onPrimaryChange = vi.fn();
    toolStoreActions.selectTool('brush');
    expect(useToolStore.getState().isTransparentColor).toBe(false);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <ColorSlider
          primaryColor="#006699"
          secondaryColor="#ffffff"
          onPrimaryColorChange={onPrimaryChange}
          onSecondaryColorChange={vi.fn()}
          currentTool="brush"
          onSelectTool={onSelectTool}
        />
      );
    });

    const transparentBtn = dom.container.findByAttr('data-testid', 'color-slider-transparent-swatch');
    expect(transparentBtn).not.toBeNull();
    act(() => {
      transparentBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(useToolStore.getState().isTransparentColor).toBe(true);
    expect(onSelectTool).not.toHaveBeenCalled();

    // Fast tap (pointerdown + immediate pointerup in same tick before React commits state)
    // must commit the NEW tapped channel value rather than reverting to stale pre-tap #006699
    const rTrack = dom.container.findByAttr('data-testid', 'color-slider-track-r')!;
    expect(rTrack).not.toBeNull();
    onPrimaryChange.mockClear();
    act(() => {
      // MiniEl getBoundingClientRect().left = 20, width = 200 -> clientX 220 is ratio 1.0 (R=255 -> #ff6699)
      invokeReactProp(rTrack, 'onPointerDown', { clientX: 220, clientY: 50, pointerId: 2 });
      invokeReactProp(rTrack, 'onPointerUp', { clientX: 220, clientY: 50, pointerId: 2 });
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
    expect(onPrimaryChange).toHaveBeenLastCalledWith('#FF6699', true);

    // Dragging track acquires lock and releases cleanly on onLostPointerCapture
    act(() => {
      invokeReactProp(rTrack, 'onPointerDown', { clientX: 80, clientY: 50, pointerId: 3 });
    });
    expect(isWorkspaceInteractionActive()).toBe(true);
    act(() => {
      invokeReactProp(rTrack, 'onLostPointerCapture', { pointerId: 3 });
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
  });

  it('ColorSlider syncs hex input live to 000000 when dragging HSV V slider to 0 and keeps it synced after pointerup', () => {
    const onPrimarySpy = vi.fn();

    function ColorSliderHarness() {
      const [primary, setPrimary] = useState('#ffffff');
      return (
        <ColorSlider
          primaryColor={primary}
          secondaryColor="#ffffff"
          onPrimaryColorChange={(hex, commit) => {
            onPrimarySpy(hex, commit);
            setPrimary(hex);
          }}
          onSecondaryColorChange={vi.fn()}
          currentTool="brush"
          onSelectTool={vi.fn()}
        />
      );
    }

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<ColorSliderHarness />);
    });

    // Switch ColorSlider to HSV mode
    const hsvBtn = dom.container.findByAttr('title', 'HSV Color Model');
    expect(hsvBtn).not.toBeNull();
    act(() => {
      hsvBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    });

    const hexInput = dom.container.findByAttr('data-testid', 'color-slider-hex-input')!;
    const vTrack = dom.container.findByAttr('data-testid', 'color-slider-track-v')!;
    expect(hexInput).not.toBeNull();
    expect(vTrack).not.toBeNull();
    expect(hexInput.value).toBe('FFFFFF');

    // Drag V track down to 0 (MiniEl getBoundingClientRect().left = 20 -> clientX = 20 is ratio 0 -> V=0 -> #000000)
    act(() => {
      invokeReactProp(vTrack, 'onPointerDown', { clientX: 20, clientY: 50, pointerId: 11 });
    });
    expect(onPrimarySpy).toHaveBeenLastCalledWith('#000000', false);
    expect(hexInput.value).toBe('000000');

    // Release pointer: hex input must remain 000000 (not stuck on FFFFFF)
    act(() => {
      invokeReactProp(vTrack, 'onPointerUp', { clientX: 20, clientY: 50, pointerId: 11 });
    });
    expect(onPrimarySpy).toHaveBeenLastCalledWith('#000000', true);
    expect(hexInput.value).toBe('000000');
    expect(isWorkspaceInteractionActive()).toBe(false);
  });

  it('ScrubSlider blurs on pointerup to avoid Arrow-key hijacking while releasing locks on lostpointercapture, and PrecisionNumberInput releases lock on lostpointercapture', () => {
    const onSliderChange = vi.fn();
    const onNumChange = vi.fn();

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <>
          <ScrubSlider
            data-testid="test-scrub-slider"
            label="Size"
            value={20}
            min={1}
            max={100}
            onChange={onSliderChange}
          />
          <PrecisionNumberInput
            data-testid="test-precision-input"
            label="X"
            value={10}
            min={0}
            max={100}
            onChange={onNumChange}
          />
        </>
      );
    });

    const slider = dom.container.findByAttr('data-testid', 'test-scrub-slider')!;
    expect(slider.getAttribute('tabindex')).toBe('0');

    // Pointer drag focuses during drag, acquires lock, then blurs & releases on pointerup
    act(() => {
      invokeReactProp(slider, 'onPointerDown', { clientX: 100, clientY: 50, pointerId: 4 });
    });
    expect(isWorkspaceInteractionActive()).toBe(true);
    expect(dom.mockDoc.activeElement).toBe(slider);

    act(() => {
      invokeReactProp(slider, 'onPointerUp', { clientX: 120, clientY: 50, pointerId: 4 });
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
    expect(dom.mockDoc.activeElement).toBe(dom.mockDoc.body);

    // Lost pointer capture also unconditionally releases lock & blurs
    act(() => {
      invokeReactProp(slider, 'onPointerDown', { clientX: 100, clientY: 50, pointerId: 5 });
    });
    expect(isWorkspaceInteractionActive()).toBe(true);
    act(() => {
      invokeReactProp(slider, 'onLostPointerCapture', { pointerId: 5 });
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
    expect(dom.mockDoc.activeElement).toBe(dom.mockDoc.body);

    // PrecisionNumberInput label scrub acquires lock and releases on lostpointercapture
    const numWrap = dom.container.findByAttr('data-testid', 'test-precision-input')!;
    const scrubHandle = numWrap.findByAttr('data-precision-scrub-handle', 'true')!;
    act(() => {
      invokeReactProp(scrubHandle, 'onPointerDown', { clientX: 50, clientY: 50, pointerId: 6 });
    });
    expect(isWorkspaceInteractionActive()).toBe(true);
    act(() => {
      invokeReactProp(scrubHandle, 'onLostPointerCapture', { pointerId: 6 });
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
  });

  it('RightSidebar upgrades Blend Mode to custom popover (live hover preview + wheel cycling + occluder) and supports eye-rail drag swipe across multiple layers', () => {
    const onSetBlendMode = vi.fn();
    const onToggleVisibility = vi.fn();

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <RightSidebar
          width={240}
          historyList={[]}
          historyIndex={-1}
          onJumpToHistory={vi.fn()}
          canUndo={false}
          canRedo={false}
          onUndo={vi.fn()}
          onRedo={vi.fn()}
          layers={SAMPLE_LAYERS}
          activeLayerId="layer-3"
          onSelectLayer={vi.fn()}
          onAddLayer={vi.fn()}
          onDuplicateLayer={vi.fn()}
          onDeleteLayer={vi.fn()}
          onToggleVisibility={onToggleVisibility}
          onSetOpacity={vi.fn()}
          onSetBlendMode={onSetBlendMode}
          onToggleLock={vi.fn()}
          onToggleCollapse={vi.fn()}
          onRenameLayer={vi.fn()}
          onMoveLayerToFolder={vi.fn()}
          onSetLayerColorLabel={vi.fn()}
          hideColorPanel
          dockedMode="layers"
        />
      );
    });

    // No native <select> for Blend Mode
    const stickyHeader = dom.container.findByAttr('data-testid', 'layers-sticky-header')!;
    expect(stickyHeader.findAll((el) => el.tagName === 'SELECT').length).toBe(0);

    // Active-layer color label popover carries data-native-occluder="true"
    const colorLabelBtn = dom.container.findByAttr('data-testid', 'active-layer-color-label-btn');
    if (colorLabelBtn) {
      act(() => {
        colorLabelBtn.dispatchEvent(new Event('click', { bubbles: true }));
      });
      const colorLabelPopover = dom.container.findByAttr(
        'data-testid',
        'active-layer-color-label-popover'
      );
      expect(colorLabelPopover).not.toBeNull();
      expect(colorLabelPopover!.getAttribute('data-native-occluder')).toBe('true');
      act(() => {
        colorLabelBtn.dispatchEvent(new Event('click', { bubbles: true }));
      });
    }

    // Custom trigger supports mouse-wheel cycling
    const trigger = dom.container.findByAttr('data-testid', 'layer-blend-mode-trigger')!;
    act(() => {
      invokeReactProp(trigger, 'onWheel', { deltaY: 100 });
    });
    expect(onSetBlendMode).toHaveBeenCalledWith('layer-3', 'darken');

    // Opening popover renders with data-native-occluder="true", single onPointerEnter hover preview (no duplicate onMouseEnter), and mouseleave reverts
    onSetBlendMode.mockClear();
    act(() => {
      trigger.dispatchEvent(new Event('click', { bubbles: true }));
    });
    const popover = dom.mockDoc.body.findByAttr('data-testid', 'layer-blend-mode-popover');
    expect(popover).not.toBeNull();
    expect(popover!.getAttribute('data-native-occluder')).toBe('true');

    const multiplyOpt = popover!.findByAttr('data-testid', 'layer-blend-option-multiply')!;
    expect(getReactProps(multiplyOpt).onMouseEnter).toBeUndefined();
    act(() => {
      invokeReactProp(multiplyOpt, 'onPointerEnter', {});
      // Redundant pointerEnter on same option must not fire again
      invokeReactProp(multiplyOpt, 'onPointerEnter', {});
    });
    expect(onSetBlendMode).toHaveBeenCalledTimes(1);
    expect(onSetBlendMode).toHaveBeenLastCalledWith('layer-3', 'multiply', { preview: true });

    // Leaving popover reverts to original blend mode ('normal') as preview (no Undo entry)
    act(() => {
      invokeReactProp(popover, 'onMouseLeave', {});
    });
    expect(onSetBlendMode).toHaveBeenLastCalledWith('layer-3', 'normal', { preview: true });

    // Keyboard ArrowDown previews while open, and Escape cleanly reverts to originalMode ('normal')
    onSetBlendMode.mockClear();
    act(() => {
      invokeReactProp(trigger, 'onKeyDown', { key: 'ArrowDown' });
    });
    expect(onSetBlendMode).toHaveBeenLastCalledWith('layer-3', 'darken', { preview: true });
    act(() => {
      invokeReactProp(trigger, 'onKeyDown', { key: 'Escape' });
    });
    expect(onSetBlendMode).toHaveBeenLastCalledWith('layer-3', 'normal', { preview: true });
    expect(dom.mockDoc.body.findByAttr('data-testid', 'layer-blend-mode-popover')).toBeNull();

    // Re-open, ArrowDown preview ({ preview: true }), then Enter commits (no preview flag) and closes popover
    onSetBlendMode.mockClear();
    act(() => {
      trigger.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      invokeReactProp(trigger, 'onKeyDown', { key: 'ArrowDown' });
    });
    expect(onSetBlendMode).toHaveBeenLastCalledWith('layer-3', 'darken', { preview: true });
    act(() => {
      invokeReactProp(trigger, 'onKeyDown', { key: 'Enter' });
    });
    expect(onSetBlendMode).toHaveBeenCalledTimes(2);
    expect(onSetBlendMode).toHaveBeenLastCalledWith('layer-3', 'darken');
    expect(dom.mockDoc.body.findByAttr('data-testid', 'layer-blend-mode-popover')).toBeNull();

    // Eye-rail click-and-drag swipe toggles visibility across multiple layers in one pass & has touch-none
    const eye3 = dom.container.findByAttr('data-testid', 'layer-eye-layer-3')!;
    const eye2 = dom.container.findByAttr('data-testid', 'layer-eye-layer-2')!;
    const eye1 = dom.container.findByAttr('data-testid', 'layer-eye-layer-1')!;
    expect(eye3.className).toContain('touch-none');

    act(() => {
      invokeReactProp(eye3, 'onPointerDown', { button: 0, pointerId: 11 });
    });
    expect(isWorkspaceInteractionActive()).toBe(true);
    act(() => {
      invokeReactProp(eye2, 'onPointerEnter', { pointerId: 11 });
      invokeReactProp(eye1, 'onPointerEnter', { pointerId: 11 });
    });
    expect(onToggleVisibility).toHaveBeenCalledTimes(3);
    expect(onToggleVisibility).toHaveBeenNthCalledWith(1, 'layer-3');
    expect(onToggleVisibility).toHaveBeenNthCalledWith(2, 'layer-2');
    expect(onToggleVisibility).toHaveBeenNthCalledWith(3, 'layer-1');

    act(() => {
      dom.winTarget.dispatchEvent(new Event('pointerup'));
    });
    expect(isWorkspaceInteractionActive()).toBe(false);
  });

  it('StatusBar & Header update live via CAMERA_CHANGE_EVENT, StatusBar has zero pressure transition lag & clickable Stab presets, and brush size caps unify at 1000px with search autoFocus', async () => {
    const brushSettings = makeBrushSettings({ size: 24, stabilization: 5 });

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <>
          <Header
            canUndo={true}
            canRedo={false}
            onUndo={vi.fn()}
            onRedo={vi.fn()}
            zoom={1}
            onZoomIn={vi.fn()}
            onZoomOut={vi.fn()}
            onResetZoom={vi.fn()}
            rotation={0}
            onResetRotation={vi.fn()}
            hasOpenDocument={true}
          />
          <StatusBar
            tool="brush"
            brushSettings={brushSettings}
            zoom={1}
            rotation={0}
            onResetRotation={vi.fn()}
            onResetZoomTo100={vi.fn()}
            hasOpenDocument={true}
          />
          <FloatingBrushPill
            tool="brush"
            brushSettings={brushSettings}
            onUpdateBrushSettings={vi.fn()}
          />
          <ToolOptionsBar forceVisible />
          <QuickBrushPanel customBrushes={[]} />
        </>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Live CAMERA_CHANGE_EVENT updates Header & StatusBar immediately without prop re-render
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent(CAMERA_CHANGE_EVENT, {
          detail: { pan: { x: 0, y: 0 }, zoom: 2.5, rotation: 30, flipX: false, flipY: false },
        })
      );
    });
    expect(dom.container.findByAttr('data-testid', 'status-zoom-readout')?.textContent).toBe('250%');
    expect(dom.container.findByAttr('data-testid', 'status-rotation-readout')?.textContent).toBe(
      '30°'
    );
    expect(dom.container.findByAttr('data-testid', 'header-zoom-readout')?.textContent).toBe('250%');
    expect(dom.container.findByAttr('data-testid', 'header-rotation-readout')?.textContent).toBe(
      '30°'
    );

    // StatusBar pressure bar omits transition-all duration-75
    const pressureFill = dom.container.findByAttr('data-testid', 'status-pressure-bar-fill')!;
    expect(pressureFill.className).toContain('bg-ui-accent');
    expect(pressureFill.className).not.toContain('transition-all');
    expect(pressureFill.className).not.toContain('duration-75');

    // StatusBar Stab trigger opens quick presets popover with data-native-occluder="true"
    const stabTrigger = dom.container.findByAttr('data-testid', 'status-stab-trigger')!;
    act(() => {
      stabTrigger.dispatchEvent(new Event('click', { bubbles: true }));
    });
    const stabPopover = dom.mockDoc.body.findByAttr('data-testid', 'status-stab-popover')!;
    expect(stabPopover).not.toBeNull();
    expect(stabPopover.getAttribute('data-native-occluder')).toBe('true');

    const inkPreset = stabPopover.findByAttr('data-testid', 'status-stab-preset-ink')!;
    act(() => {
      inkPreset.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(useToolStore.getState().brushSettings.stabilization).toBe(15);

    // Unified 1000px cap on FloatingBrushPill & ToolOptionsBar
    expect(MAX_BRUSH_SIZE).toBe(1000);
    const pillSizeSlider = dom.container
      .findByAttr('data-testid', 'floating-brush-pill')!
      .findAll((el) => el.getAttribute('role') === 'slider')[0];
    expect(pillSizeSlider.getAttribute('aria-valuemax')).toBe('1000');

    const optionsSizeSlider = dom.container.findByAttr('data-testid', 'tool-options-size-slider')!;
    expect(optionsSizeSlider.getAttribute('aria-valuemax')).toBe('1000');

    // ToolOptionsBar brush picker search input auto-focuses on open
    const brushPickerTrigger = dom.container.findByAttr('data-testid', 'tool-options-brush-picker')!;
    act(() => {
      brushPickerTrigger.dispatchEvent(new Event('click', { bubbles: true }));
    });
    const searchInput = dom.mockDoc.body.findByAttr('data-testid', 'tool-options-brush-search')!;
    expect(searchInput).not.toBeNull();
    expect(dom.mockDoc.activeElement).toBe(searchInput);

    // QuickBrushPanel has data-native-occluder="true", acquires lock on drag & dispatches ink:occluders-dirty
    const quickPanel = dom.container.findByAttr('data-testid', 'quick-brush-panel');
    expect(quickPanel?.getAttribute('data-native-occluder')).toBe('true');

    let quickDirty = 0;
    dom.winTarget.addEventListener('ink:occluders-dirty', () => {
      quickDirty += 1;
    });
    const dragGrip = quickPanel?.findByAttr('data-testid', 'quick-brush-drag-handle');
    if (dragGrip) {
      act(() => {
        invokeReactProp(dragGrip, 'onPointerDown', { clientX: 60, clientY: 60, pointerId: 19 });
      });
      expect(isWorkspaceInteractionActive()).toBe(true);
      act(() => {
        dom.winTarget.dispatchEvent(
          Object.assign(new Event('pointermove'), { clientX: 160, clientY: 140, pointerId: 19 })
        );
      });
      expect(quickDirty).toBeGreaterThan(0);
      act(() => {
        dom.winTarget.dispatchEvent(
          Object.assign(new Event('pointerup'), { clientX: 160, clientY: 140, pointerId: 19 })
        );
      });
      expect(isWorkspaceInteractionActive()).toBe(false);
    }
  });

  it('ToolOptionsBar routes custom brush edits (Size, BlendMode, Smooth) through saveCustomBrushDebounced', async () => {
    const customBrush: CspBrush = {
      id: 'custom-ink-test',
      name: 'My Custom Ink',
      category: 'pen',
      desc: 'Test custom ink brush',
      size: 14,
      opacity: 1,
      hardness: 1,
      flow: 1,
      spacing: 0.1,
      stabilization: 5,
      smoothing: false,
      usePressure: true,
    } as CspBrush;

    const getCachedSpy = vi
      .spyOn(brushStorage, 'getCachedCustomBrushes')
      .mockReturnValue([customBrush]);
    const loadSpy = vi
      .spyOn(brushStorage, 'loadCustomBrushes')
      .mockResolvedValue([customBrush]);
    const saveDebouncedSpy = vi
      .spyOn(brushStorage, 'saveCustomBrushDebounced')
      .mockImplementation(() => {});

    try {
      toolStoreActions.selectTool('brush');
      toolStoreActions.updateBrushSettings({
        preset: customBrush.id,
        brushName: customBrush.name,
        size: 14,
        smoothing: false,
        brushCombineMode: 'normal',
      });

      await act(async () => {
        root = createRoot(dom.container as unknown as Element);
        root.render(<ToolOptionsBar forceVisible />);
        await Promise.resolve();
        await Promise.resolve();
      });

      // Toggle Smooth -> must persist custom brush via saveCustomBrushDebounced
      const smoothBtn = dom.container.findByAttr('data-testid', 'tool-options-smoothing-toggle')!;
      expect(smoothBtn).not.toBeNull();
      act(() => {
        smoothBtn.dispatchEvent(new Event('click', { bubbles: true }));
      });
      expect(saveDebouncedSpy).toHaveBeenCalledTimes(1);
      expect(saveDebouncedSpy.mock.calls[0][0]).toMatchObject({
        id: customBrush.id,
        smoothing: true,
      });

      // Change Size via slider -> must persist custom brush via saveCustomBrushDebounced
      const sizeSlider = dom.container.findByAttr('data-testid', 'tool-options-size-slider')!;
      act(() => {
        invokeReactProp(sizeSlider, 'onKeyDown', { key: 'ArrowRight' });
      });
      expect(saveDebouncedSpy).toHaveBeenCalledTimes(2);
      expect(saveDebouncedSpy.mock.calls[1][0].id).toBe(customBrush.id);
      expect(saveDebouncedSpy.mock.calls[1][0].size).toBeGreaterThan(14);
    } finally {
      getCachedSpy.mockRestore();
      loadSpy.mockRestore();
      saveDebouncedSpy.mockRestore();
    }
  });
});
