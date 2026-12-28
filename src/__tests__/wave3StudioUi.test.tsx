import { Profiler, act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrushSettings, LayerItem } from '../types/editor';
import { DEFAULT_APPEARANCE_CONFIG } from '../types/appearance';
import {
  resetNativeDiagnosticsStore,
  toolStoreActions,
  uiStoreActions,
  useToolStore,
  workspaceStoreActions,
} from '../stores';
import * as nativeBridge from '../utils/nativeEngineBridge';
import { CAMERA_CHANGE_EVENT } from '../hooks/useCanvasNavigation';
import {
  Header,
  SYMMETRY_RULER_CHANGE_EVENT,
  SYMMETRY_RULER_STORAGE_KEY,
} from '../components/Header';
import { FocusQuickActionDock } from '../components/focus/FocusQuickActionDock';
import { WorkspaceCommandHandlers } from '../components/CommandBar';
import { useAppMenuSections, type UseAppMenuSectionsParams } from '../hooks/useAppMenuSections';
import {
  CanvasViewportHud,
  DEBUG_PERF_HUD_STORAGE_KEY,
  computeSymmetryGuideAxes,
} from '../components/canvasArea/CanvasViewportHud';
import {
  CURSOR_PRO_OPTIONS_CHANGE_EVENT,
  CURSOR_PRO_OPTIONS_STORAGE_KEY,
  STABILIZER_MODE_CHANGE_EVENT,
  STABILIZER_MODE_STORAGE_KEY,
  StatusBar,
} from '../components/StatusBar';
import {
  EYEDROPPER_OPTIONS_CHANGE_EVENT,
  EYEDROPPER_OPTIONS_STORAGE_KEY,
  ToolOptionsBar,
} from '../components/ToolOptionsBar';
import { ToolPropertyInspector } from '../components/ToolPropertyInspector';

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
  clientWidth = 200;
  clientHeight = 28;
  attrs = new Map<string, string>();
  capturedPointers = new Set<number>();
  private _value = '';

  constructor(
    tag: string,
    public ownerDocument: MiniDoc
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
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

  getBoundingClientRect() {
    return {
      left: 40,
      top: 50,
      width: this.clientWidth,
      height: this.clientHeight,
      right: 40 + this.clientWidth,
      bottom: 50 + this.clientHeight,
      x: 40,
      y: 50,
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
  createElement: (tag: string) => MiniEl;
  createElementNS: (_ns: string, tag: string) => MiniEl;
  createTextNode: (text: string) => MiniText;
  createComment: (text: string) => MiniComment;
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
  querySelectorAll: () => MiniEl[];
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
    createElement: (tag: string) => new MiniEl(tag, mockDoc),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag, mockDoc),
    createTextNode: (text: string) => new MiniText(text, mockDoc),
    createComment: (text: string) => new MiniComment(text, mockDoc),
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    querySelectorAll: () => [],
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
    ...((event as Record<string, unknown>) || {}),
  });
}

function makeHandlers(): WorkspaceCommandHandlers {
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
  };
}

function makeBrushSettings(overrides: Partial<BrushSettings> = {}): BrushSettings {
  return {
    ...useToolStore.getState().brushSettings,
    size: 16,
    opacity: 1,
    flow: 1,
    hardness: 0.85,
    stabilization: 10,
    ...overrides,
  };
}

const SAMPLE_LAYERS: LayerItem[] = [
  {
    id: 'layer-1',
    name: 'Ink',
    type: 'raster',
    parentId: null,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
  },
];

describe('Wave 3 Studio UI Pro Controls', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
    resetNativeDiagnosticsStore();
    workspaceStoreActions.resetWorkspace();
    workspaceStoreActions.resetFocusHud();
    uiStoreActions.replaceAppearance({ ...DEFAULT_APPEARANCE_CONFIG }, { persist: false });
    toolStoreActions.selectTool('brush');
    toolStoreActions.updateBrushSettings({ size: 12, opacity: 1, flow: 1, stabilization: 10 });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    resetNativeDiagnosticsStore();
    dom.cleanup();
  });

  it('Symmetry Ruler lives in the Ruler menu (not Header), syncs with FocusQuickActionDock, and SymmetryRulerOverlay supports moving center by dragging handle and via X/Y sliders', () => {
    const symmetryEvents: unknown[] = [];
    let occludersDirtyCount = 0;
    dom.winTarget.addEventListener(SYMMETRY_RULER_CHANGE_EVENT, (ev) => {
      symmetryEvents.push((ev as CustomEvent).detail);
    });
    dom.winTarget.addEventListener('ink:occluders-dirty', () => {
      occludersDirtyCount += 1;
    });

    // Seed an off-center position so Recenter and center adjustments can be tested cleanly
    dom.storage[SYMMETRY_RULER_STORAGE_KEY] = JSON.stringify({
      enabled: false,
      visible: true,
      mode: 'vertical',
      centerX: 0.25,
      centerY: 0.75,
      angleDeg: 15,
      radialCount: 6,
      locked: false,
    });

    const mockViewport = {
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 1000,
        bottom: 800,
        width: 1000,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => {},
      }),
    } as unknown as HTMLDivElement;

    const brushSettings = makeBrushSettings();
    const TestHarness = () => {
      const menuSections = useAppMenuSections({
        hasOpenDocument: true,
        dimensions: { width: 1000, height: 800, dpi: 300 },
        layers: SAMPLE_LAYERS,
        activeLayer: SAMPLE_LAYERS[0],
        activeLayerId: SAMPLE_LAYERS[0].id,
        selectedLayerIds: [],
        selection: null,
        canUndo: true,
        canRedo: false,
        flipX: false,
        flipY: false,
        perspectiveRuler: null,
        straightRuler: null,
        softProofSettings: {
          enabled: false,
          standard: 'us-web-coated-swop',
          gamutWarning: false,
          gamutWarningColor: '#808080',
        },
        activeAnimationTimeline: null,
        clearCanvas: vi.fn(),
        handleUndo: vi.fn(),
        redo: vi.fn(),
        handleTriggerOpenFile: vi.fn(),
        handleTriggerImport3DFile: vi.fn(),
        handleSave: vi.fn(),
        handleSaveAs: vi.fn(),
        handleExportImage: vi.fn(),
        handleCutSelection: vi.fn(),
        handleCopySelection: vi.fn(),
        handleMoveSelectionToNewLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleDeleteOutsideSelection: vi.fn(),
        handleCopySelectedLayer: vi.fn(),
        handlePasteSelectedLayer: vi.fn(),
        handleTriggerPasteFromFile: vi.fn(),
        handleDeleteSelectedLayer: vi.fn(),
        handleClearActiveLayer: vi.fn(),
        handleStartTransform: vi.fn(),
        handleDeselect: vi.fn(),
        handleFillSelectionColor: vi.fn(),
        handleOpenTonalModal: vi.fn(),
        handleApplyReverseGradient: vi.fn(),
        handleSelectAll: vi.fn(),
        handleInvertSelection: vi.fn(),
        handleExpandSelection: vi.fn(),
        handleContractSelection: vi.fn(),
        handleFeatherSelection: vi.fn(),
        handleAddLayer: vi.fn(),
        handleOpenAdjustmentModal: vi.fn(),
        addLayerMask: vi.fn(),
        removeLayerMask: vi.fn(),
        toggleLayerMask: vi.fn(),
        toggleMaskLinked: vi.fn(),
        duplicateLayer: vi.fn(),
        handleMergeDown: vi.fn(),
        handleOpenLayerStylesModal: vi.fn(),
        toggleLayerColor: vi.fn(),
        handleConvertLayer: vi.fn(),
        deleteLayer: vi.fn(),
        handleOpenFilter: vi.fn(),
        zoomIn: vi.fn(),
        zoomOut: vi.fn(),
        resetZoomAndCenter: vi.fn(),
        resetZoomTo100: vi.fn(),
        resetRotation: vi.fn(),
        toggleFlipHorizontal: vi.fn(),
        toggleFlipVertical: vi.fn(),
        resetViewFlip: vi.fn(),
        handleUpdateAnimationTimeline: vi.fn(),
        handleAddAnimationCel: vi.fn(),
        showToast: vi.fn(),
      } as UseAppMenuSectionsParams);

      return (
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
            menuSections={menuSections}
          />
          <CanvasViewportHud
            canvasProps={{
              viewportRef: { current: mockViewport },
              dimensions: { width: 1000, height: 800, dpi: 300 },
              brushSettings,
              onUpdateBrushSettings: vi.fn(),
              layers: SAMPLE_LAYERS,
              tool: 'brush',
            } as never}
            cursorRingRef={{ current: null }}
            pointerStatRef={{ current: null }}
            livePan={{ x: 500, y: 400 }}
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
          <FocusQuickActionDock
            commandHandlers={makeHandlers()}
            floatingOpacity={0.95}
            isAutoFaded={false}
          />
        </>
      );
    };

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<TestHarness />);
    });

    // Header right toolbar must NOT render the old standalone Symmetry button
    expect(dom.container.findByAttr('data-testid', 'header-symmetry-btn')).toBeNull();

    // Open the top-level "Ruler" menu category
    const rulerMenuBtn = dom.container.findByAttr('data-menu-id', 'ruler')!;
    expect(rulerMenuBtn).not.toBeNull();
    act(() => {
      rulerMenuBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });

    // Open "Symmetry Ruler" submenu inside the Ruler menu and pick Radial mode
    const symmetrySubmenuBtn = dom.mockDoc.body.findByAttr('data-menu-item-id', 'ruler-symmetry-submenu')!;
    expect(symmetrySubmenuBtn).not.toBeNull();
    act(() => {
      symmetrySubmenuBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });

    const dirtyBeforeEnable = occludersDirtyCount;
    const radialMenuItem = dom.mockDoc.body.findByAttr('data-menu-item-id', 'ruler-symmetry-mode-radial')!;
    expect(radialMenuItem).not.toBeNull();
    act(() => {
      radialMenuItem.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(occludersDirtyCount).toBeGreaterThan(dirtyBeforeEnable);
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY])).toMatchObject({
      enabled: true,
      mode: 'radial',
      radialCount: 6,
      centerX: 0.25,
      centerY: 0.75,
    });
    expect(symmetryEvents[symmetryEvents.length - 1]).toMatchObject({
      enabled: true,
      mode: 'radial',
      radialCount: 6,
    });

    // FocusQuickActionDock symmetry toggle mirrors active state immediately
    const focusSymBtn = dom.container.findByAttr('data-testid', 'focus-quick-action-symmetry')!;
    expect(focusSymBtn.getAttribute('aria-pressed')).toBe('true');

    // Interactive on-canvas Center Move Handle and Floating Control Pill are rendered with native occluders
    const moveHandle = dom.container.findByAttr('data-testid', 'symmetry-ruler-move-handle')!;
    expect(moveHandle).not.toBeNull();
    expect(moveHandle.getAttribute('data-native-occluder')).toBe('true');

    const controlsPill = dom.container.findByAttr('data-testid', 'symmetry-ruler-controls')!;
    expect(controlsPill).not.toBeNull();
    expect(controlsPill.getAttribute('data-native-occluder')).toBe('true');

    // Drag the on-canvas Center Move Handle from (250, 600) by (+150, -200) -> (400, 400) = (0.4, 0.5)
    act(() => {
      invokeReactProp(moveHandle, 'onPointerDown', {
        button: 0,
        pointerId: 1,
        clientX: 250,
        clientY: 600,
        currentTarget: moveHandle,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.winTarget.dispatchEvent(
        Object.assign(new Event('pointermove'), {
          pointerId: 1,
          clientX: 400,
          clientY: 400,
          shiftKey: false,
        })
      );
    });
    act(() => {
      dom.winTarget.dispatchEvent(
        Object.assign(new Event('pointerup'), {
          pointerId: 1,
          clientX: 400,
          clientY: 400,
        })
      );
    });

    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY])).toMatchObject({
      centerX: 0.4,
      centerY: 0.5,
    });

    // Double-clicking the on-canvas Center Move Handle resets center back to (50%, 50%)
    act(() => {
      invokeReactProp(moveHandle, 'onDoubleClick', { stopPropagation: vi.fn() });
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY])).toMatchObject({
      centerX: 0.5,
      centerY: 0.5,
    });

    // Drag back to (0.4, 0.5) so we can verify X/Y sliders from an off-center value
    act(() => {
      invokeReactProp(moveHandle, 'onPointerDown', {
        button: 0,
        pointerId: 2,
        clientX: 500,
        clientY: 400,
        currentTarget: moveHandle,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.winTarget.dispatchEvent(
        Object.assign(new Event('pointermove'), {
          pointerId: 2,
          clientX: 402,
          clientY: 403,
          shiftKey: true, // snaps to nearest 5% -> (0.4, 0.5)
        })
      );
      dom.winTarget.dispatchEvent(
        Object.assign(new Event('pointerup'), {
          pointerId: 2,
          clientX: 402,
          clientY: 403,
        })
      );
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY])).toMatchObject({
      centerX: 0.4,
      centerY: 0.5,
    });

    // Open floating Symmetry Options popover and adjust Radial Count, Center X/Y, and Angle sliders
    const optionsBtn = controlsPill.findByAttr('data-testid', 'symmetry-options-btn')!;
    act(() => {
      optionsBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    const popover = controlsPill.findByAttr('data-testid', 'symmetry-ruler-popover')!;
    expect(popover).not.toBeNull();
    expect(popover.getAttribute('data-native-occluder')).toBe('true');

    const radialSlider = popover.findByAttr('data-testid', 'symmetry-radial-count-slider')!;
    expect(radialSlider.getAttribute('aria-valuemin')).toBe('2');
    expect(radialSlider.getAttribute('aria-valuemax')).toBe('16');
    act(() => {
      invokeReactProp(radialSlider, 'onKeyDown', { key: 'ArrowRight' });
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY]).radialCount).toBe(7);

    const centerXSlider = popover.findByAttr('data-testid', 'symmetry-center-x-slider')!;
    act(() => {
      invokeReactProp(centerXSlider, 'onKeyDown', { key: 'ArrowRight' });
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY]).centerX).toBeCloseTo(0.405, 4);

    const centerYSlider = popover.findByAttr('data-testid', 'symmetry-center-y-slider')!;
    act(() => {
      invokeReactProp(centerYSlider, 'onKeyDown', { key: 'ArrowLeft' });
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY]).centerY).toBeCloseTo(0.495, 4);

    const angleSlider = popover.findByAttr('data-testid', 'symmetry-angle-slider')!;
    expect(angleSlider.getAttribute('aria-valuemin')).toBe('-180');
    expect(angleSlider.getAttribute('aria-valuemax')).toBe('180');
    act(() => {
      invokeReactProp(angleSlider, 'onKeyDown', { key: 'ArrowRight' });
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY]).angleDeg).toBe(16);

    // Recenter (0.5, 0.5) preserves angleDeg while resetting centerX/centerY
    const recenterBtn = popover.findByAttr('data-testid', 'symmetry-recenter-btn')!;
    act(() => {
      recenterBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY])).toMatchObject({
      centerX: 0.5,
      centerY: 0.5,
      angleDeg: 16,
    });

    // Lock handles hides interactive move/rotate handles while keeping guides & controls mounted
    const lockBtn = controlsPill.findByAttr('data-testid', 'symmetry-ruler-lock-btn')!;
    act(() => {
      lockBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY]).locked).toBe(true);
    expect(dom.container.findByAttr('data-testid', 'symmetry-ruler-move-handle')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'symmetry-ruler-rotate-handle')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'symmetry-ruler-guides')).not.toBeNull();

    // Toggle guide visibility off
    const visToggle = popover.findByAttr('data-testid', 'symmetry-visible-toggle')!;
    act(() => {
      visToggle.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY]).visible).toBe(false);

    // Clicking FocusQuickActionDock symmetry button turns symmetry off and hides the overlay
    act(() => {
      focusSymBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(JSON.parse(dom.storage[SYMMETRY_RULER_STORAGE_KEY]).enabled).toBe(false);
    expect(focusSymBtn.getAttribute('aria-pressed')).toBe('false');
    expect(dom.container.findByAttr('data-testid', 'symmetry-ruler-controls')).toBeNull();
  });

  it('CanvasViewportHud renders exact pointer-events-none SVG symmetry axis guides and tracks live CAMERA_CHANGE_EVENT with zero React re-renders', () => {
    // 1. Pure axis math parity with crates/ink-engine/src/stroke/rulers.rs
    const dims = { width: 1000, height: 800 };
    expect(
      computeSymmetryGuideAxes(
        { enabled: true, visible: true, mode: 'vertical', centerX: 0.5, centerY: 0.5, angleDeg: 0, radialCount: 6 },
        dims
      ).segments.length
    ).toBe(1);
    expect(
      computeSymmetryGuideAxes(
        { enabled: true, visible: true, mode: 'horizontal', centerX: 0.5, centerY: 0.5, angleDeg: 0, radialCount: 6 },
        dims
      ).segments.length
    ).toBe(1);
    expect(
      computeSymmetryGuideAxes(
        { enabled: true, visible: true, mode: 'quadrant', centerX: 0.5, centerY: 0.5, angleDeg: 0, radialCount: 6 },
        dims
      ).segments.length
    ).toBe(2);
    const radial8 = computeSymmetryGuideAxes(
      { enabled: true, visible: true, mode: 'radial', centerX: 0.5, centerY: 0.5, angleDeg: 0, radialCount: 8 },
      dims
    );
    expect(radial8.segments.length).toBe(8);
    expect(radial8.segments.every((s) => s.isRay && s.x1 === 500 && s.y1 === 400)).toBe(true);
    const kaleido6 = computeSymmetryGuideAxes(
      { enabled: true, visible: true, mode: 'kaleidoscope', centerX: 0.5, centerY: 0.5, angleDeg: 0, radialCount: 6 },
      dims
    );
    expect(kaleido6.segments.length).toBe(6);
    expect(kaleido6.segments.every((s) => !s.isRay)).toBe(true);

    // 2. Live DOM SVG transform tracking on CAMERA_CHANGE_EVENT with zero React re-renders
    let hudRenders = 0;
    const brushSettings = makeBrushSettings();

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <Profiler
          id="CanvasViewportHudSymmetry"
          onRender={() => {
            hudRenders += 1;
          }}
        >
          <CanvasViewportHud
            canvasProps={{
              viewportRef: { current: null },
              dimensions: { width: 1000, height: 800, dpi: 300 },
              brushSettings,
              onUpdateBrushSettings: vi.fn(),
              layers: SAMPLE_LAYERS,
              tool: 'brush',
            } as never}
            cursorRingRef={{ current: null }}
            pointerStatRef={{ current: null }}
            livePan={{ x: 500, y: 400 }}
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
        </Profiler>
      );
    });

    // Hidden by default when symmetry is disabled
    expect(dom.container.findByAttr('data-testid', 'symmetry-ruler-guides')).toBeNull();

    // Activate Quadrant symmetry via event
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent(SYMMETRY_RULER_CHANGE_EVENT, {
          detail: {
            enabled: true,
            visible: true,
            mode: 'quadrant',
            centerX: 0.5,
            centerY: 0.5,
            angleDeg: 0,
            radialCount: 6,
          },
        })
      );
    });

    const svgGuides = dom.container.findByAttr('data-testid', 'symmetry-ruler-guides')!;
    expect(svgGuides).not.toBeNull();
    expect(svgGuides.className).toContain('pointer-events-none');
    expect(svgGuides.getAttribute('data-symmetry-mode')).toBe('quadrant');
    expect(svgGuides.findByAttr('data-testid', 'symmetry-guide-axis-0')).not.toBeNull();
    expect(svgGuides.findByAttr('data-testid', 'symmetry-guide-axis-1')).not.toBeNull();

    const matrixGroup = svgGuides.findByAttr('data-testid', 'symmetry-ruler-matrix-group')!;
    const centerHub = svgGuides.findByAttr('data-testid', 'symmetry-ruler-center')!;
    const initialMatrix = matrixGroup.getAttribute('transform');
    const rendersBeforeCamera = hudRenders;

    // Fire live CAMERA_CHANGE_EVENT (pan + zoom + rotate + flip) -> updates SVG DOM with ZERO re-renders!
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent(CAMERA_CHANGE_EVENT, {
          detail: { pan: { x: 640, y: 480 }, zoom: 2, rotation: 30, flipX: true, flipY: false },
        })
      );
    });

    expect(hudRenders).toBe(rendersBeforeCamera);
    const liveMatrixAfterPan = matrixGroup.getAttribute('transform');
    expect(liveMatrixAfterPan).not.toBe(initialMatrix);
    expect(centerHub.getAttribute('transform')).toBe('translate(640 480)');

    // Config-only re-render (e.g. changing mode to radial) before React commits camera props
    // MUST preserve live CAMERA_CHANGE_EVENT transform and NEVER snap back to stale livePan/liveZoom props!
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent(SYMMETRY_RULER_CHANGE_EVENT, {
          detail: {
            enabled: true,
            visible: true,
            mode: 'radial',
            centerX: 0.5,
            centerY: 0.5,
            angleDeg: 0,
            radialCount: 6,
          },
        })
      );
    });

    const svgAfterModeChange = dom.container.findByAttr('data-testid', 'symmetry-ruler-guides')!;
    expect(svgAfterModeChange.getAttribute('data-symmetry-mode')).toBe('radial');
    expect(
      svgAfterModeChange.findByAttr('data-testid', 'symmetry-ruler-matrix-group')!.getAttribute('transform')
    ).toBe(liveMatrixAfterPan);
    expect(
      svgAfterModeChange.findByAttr('data-testid', 'symmetry-ruler-center')!.getAttribute('transform')
    ).toBe('translate(640 480)');

    // When a CanvasNavigationHandle is provided, navigation.getCameraState() is authoritative over stale props
    const navLiveCam = {
      pan: { x: 720, y: 510 },
      zoom: 1.5,
      rotation: 0,
      flipX: false,
      flipY: false,
    };
    const mockNavigation = {
      panRef: { current: navLiveCam.pan },
      zoomRef: { current: navLiveCam.zoom },
      rotationRef: { current: navLiveCam.rotation },
      flipXRef: { current: navLiveCam.flipX },
      flipYRef: { current: navLiveCam.flipY },
      getCameraState: () => ({ ...navLiveCam }),
      subscribeCamera: () => () => {},
    };
    act(() => {
      root!.render(
        <Profiler id="CanvasViewportHudSymmetry" onRender={() => {}}>
          <CanvasViewportHud
            canvasProps={{
              viewportRef: { current: null },
              dimensions: { width: 1000, height: 800, dpi: 300 },
              navigation: mockNavigation,
              brushSettings,
              onUpdateBrushSettings: vi.fn(),
              layers: SAMPLE_LAYERS,
              tool: 'brush',
            } as never}
            cursorRingRef={{ current: null }}
            pointerStatRef={{ current: null }}
            livePan={{ x: 500, y: 400 }}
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
        </Profiler>
      );
    });
    expect(
      dom.container.findByAttr('data-testid', 'symmetry-ruler-center')!.getAttribute('transform')
    ).toBe('translate(720 510)');

    // Even if navLiveCam advances before a config-only SYMMETRY_RULER_CHANGE_EVENT re-render,
    // SymmetryRulerGuides reads navigation.getCameraState() instead of stale livePan/liveZoom props.
    navLiveCam.pan = { x: 810, y: 555 };
    act(() => {
      dom.winTarget.dispatchEvent(
        new CustomEvent(SYMMETRY_RULER_CHANGE_EVENT, {
          detail: {
            enabled: true,
            visible: true,
            mode: 'kaleidoscope',
            centerX: 0.5,
            centerY: 0.5,
            angleDeg: 0,
            radialCount: 6,
          },
        })
      );
    });
    expect(
      dom.container.findByAttr('data-testid', 'symmetry-ruler-center')!.getAttribute('transform')
    ).toBe('translate(810 555)');
  });

  it('StatusBar exposes Pull-String stabilizer mode + radius slider and GPU Cursor Pro options popover with occluder guards', () => {
    const stabEvents: unknown[] = [];
    const cursorEvents: unknown[] = [];
    let occludersDirty = 0;

    dom.winTarget.addEventListener(STABILIZER_MODE_CHANGE_EVENT, (ev) => {
      stabEvents.push((ev as CustomEvent).detail);
    });
    dom.winTarget.addEventListener(CURSOR_PRO_OPTIONS_CHANGE_EVENT, (ev) => {
      cursorEvents.push((ev as CustomEvent).detail);
    });
    dom.winTarget.addEventListener('ink:occluders-dirty', () => {
      occludersDirty += 1;
    });

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <StatusBar
          tool="brush"
          brushSettings={makeBrushSettings({ stabilization: 15 })}
          zoom={1}
          rotation={0}
          onResetRotation={vi.fn()}
          hasOpenDocument={true}
        />
      );
    });

    // No Pull badge initially (default weighted-ema)
    expect(dom.container.findByAttr('data-testid', 'status-stab-pull-badge')).toBeNull();

    // Open Stab popover -> data-native-occluder="true", emits ink:occluders-dirty
    const stabTrigger = dom.container.findByAttr('data-testid', 'status-stab-trigger')!;
    const dirtyBeforeStab = occludersDirty;
    act(() => {
      stabTrigger.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(occludersDirty).toBeGreaterThan(dirtyBeforeStab);
    const stabPopover = dom.mockDoc.body.findByAttr('data-testid', 'status-stab-popover')!;
    expect(stabPopover.getAttribute('data-native-occluder')).toBe('true');

    // Switch to Pull-String mode -> shows Pull badge & String Radius slider (8-60px)
    const pullBtn = stabPopover.findByAttr('data-testid', 'status-stab-mode-pull-string')!;
    act(() => {
      pullBtn.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(dom.container.findByAttr('data-testid', 'status-stab-pull-badge')).not.toBeNull();
    expect(JSON.parse(dom.storage[STABILIZER_MODE_STORAGE_KEY])).toEqual({
      mode: 'pull-string',
      pullStringRadiusPx: 24,
    });
    expect(stabEvents[stabEvents.length - 1]).toEqual({
      mode: 'pull-string',
      pullStringRadiusPx: 24,
    });

    const radiusSlider = stabPopover.findByAttr('data-testid', 'status-pull-string-radius-slider')!;
    expect(radiusSlider.getAttribute('aria-valuemin')).toBe('8');
    expect(radiusSlider.getAttribute('aria-valuemax')).toBe('60');
    act(() => {
      invokeReactProp(radiusSlider, 'onKeyDown', { key: 'ArrowRight' });
    });
    expect(JSON.parse(dom.storage[STABILIZER_MODE_STORAGE_KEY])).toEqual({
      mode: 'pull-string',
      pullStringRadiusPx: 25,
    });

    // Open Cursor Pro Options popover -> compact icon-only trigger (prevents 1440px StatusBar overflow),
    // closes Stab popover, has data-native-occluder="true"
    const cursorTrigger = dom.container.findByAttr('data-testid', 'status-cursor-trigger')!;
    expect(cursorTrigger.getAttribute('aria-label')).toBe('GPU Cursor Options');
    expect(cursorTrigger.textContent.trim()).toBe('');
    act(() => {
      cursorTrigger.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(dom.mockDoc.body.findByAttr('data-testid', 'status-stab-popover')).toBeNull();
    const cursorPopover = dom.mockDoc.body.findByAttr('data-testid', 'status-cursor-popover')!;
    expect(cursorPopover.getAttribute('data-native-occluder')).toBe('true');

    // Toggle Crosshair ON, Direction Tick ON, Center Dot OFF
    act(() => {
      cursorPopover
        .findByAttr('data-testid', 'status-cursor-crosshair-toggle')!
        .dispatchEvent(new Event('click', { bubbles: true }));
      cursorPopover
        .findByAttr('data-testid', 'status-cursor-tick-on')!
        .dispatchEvent(new Event('click', { bubbles: true }));
      cursorPopover
        .findByAttr('data-testid', 'status-cursor-center-dot-toggle')!
        .dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(JSON.parse(dom.storage[CURSOR_PRO_OPTIONS_STORAGE_KEY])).toEqual({
      showCenterDot: false,
      showCrosshair: true,
      showDirectionTick: true,
      centerDotMinRadiusCss: 14,
    });
    expect(cursorEvents[cursorEvents.length - 1]).toEqual({
      showCenterDot: false,
      showCrosshair: true,
      showDirectionTick: true,
      centerDotMinRadiusCss: 14,
    });
  });

  it('ToolOptionsBar exposes Eyedropper Source (All/Current Layer) and Area (1x1/3x3/5x5/11x11) persisted & synced via ink:eyedropper-options-change', () => {
    toolStoreActions.selectTool('pipette');
    const eyedropperEvents: unknown[] = [];
    dom.winTarget.addEventListener(EYEDROPPER_OPTIONS_CHANGE_EVENT, (ev) => {
      eyedropperEvents.push((ev as CustomEvent).detail);
    });

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<ToolOptionsBar forceVisible />);
    });

    const allLayersBtn = dom.container.findByAttr(
      'data-testid',
      'tool-options-eyedropper-all-layers'
    )!;
    const currentLayerBtn = dom.container.findByAttr(
      'data-testid',
      'tool-options-eyedropper-current-layer'
    )!;
    const radius5Btn = dom.container.findByAttr('data-testid', 'tool-options-eyedropper-radius-5')!;

    expect(allLayersBtn.getAttribute('aria-pressed')).toBe('true');
    expect(currentLayerBtn.getAttribute('aria-pressed')).toBe('false');

    act(() => {
      currentLayerBtn.dispatchEvent(new Event('click', { bubbles: true }));
      radius5Btn.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(JSON.parse(dom.storage[EYEDROPPER_OPTIONS_STORAGE_KEY])).toEqual({
      sampleAllLayers: false,
      sampleRadius: 5,
    });
    expect(eyedropperEvents[eyedropperEvents.length - 1]).toEqual({
      sampleAllLayers: false,
      sampleRadius: 5,
    });
    expect(currentLayerBtn.getAttribute('aria-pressed')).toBe('true');
    expect(radius5Btn.getAttribute('aria-pressed')).toBe('true');
  });

  it('Tool Property exposes Eyedropper Source and Area without the options bar, and stays in sync with it', () => {
    toolStoreActions.selectTool('pipette');
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <>
          <ToolPropertyInspector width={220} customBrushes={[]} setCustomBrushes={vi.fn()} />
          <ToolOptionsBar forceVisible />
        </>
      );
    });
    const get = (id: string) => dom.container.findByAttr('data-testid', id)!;

    act(() => {
      get('tool-property-eyedropper-current-layer').dispatchEvent(
        new Event('click', { bubbles: true })
      );
      get('tool-property-eyedropper-radius-2').dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(JSON.parse(dom.storage[EYEDROPPER_OPTIONS_STORAGE_KEY])).toEqual({
      sampleAllLayers: false,
      sampleRadius: 2,
    });
    expect(get('tool-options-eyedropper-current-layer').getAttribute('aria-pressed')).toBe('true');
    expect(get('tool-options-eyedropper-radius-2').getAttribute('aria-pressed')).toBe('true');

    act(() => {
      get('tool-options-eyedropper-radius-5').dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(get('tool-property-eyedropper-radius-5').getAttribute('aria-checked')).toBe('true');
  });

  it('Opt-in NativeGpuPerfHud surfaces Wave 2B diagnostics counters while remaining hidden by default, pointer-events-none, zero occluder, and zero buttons', () => {
    let diagListener: ((d: nativeBridge.NativeEngineDiagnostics) => void) | null = null;
    const subSpy = vi
      .spyOn(nativeBridge, 'subscribeNativeDiagnostics')
      .mockImplementation((cb) => {
        diagListener = cb;
        return () => {
          diagListener = null;
        };
      });
    const getSpy = vi.spyOn(nativeBridge, 'getNativeDiagnostics').mockResolvedValue(null);

    try {
      act(() => {
        root = createRoot(dom.container as unknown as Element);
        root.render(
          <CanvasViewportHud
            canvasProps={{
              viewportRef: { current: null },
              dimensions: { width: 1000, height: 1000, dpi: 300 },
              brushSettings: makeBrushSettings(),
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
            nativeCanvasActive={true}
          />
        );
      });

      // Hidden by default
      expect(dom.container.findByAttr('data-testid', 'native-gpu-perf-hud')).toBeNull();

      // Opt into debug perf HUD
      dom.storage[DEBUG_PERF_HUD_STORAGE_KEY] = '1';
      act(() => {
        dom.winTarget.dispatchEvent(new Event('storage'));
      });

      const hud = dom.container.findByAttr('data-testid', 'native-gpu-perf-hud')!;
      expect(hud).not.toBeNull();
      expect(hud.className).toContain('pointer-events-none');
      expect(hud.getAttribute('data-native-occluder')).toBeNull();
      expect(hud.findAll((el) => el.tagName === 'BUTTON').length).toBe(0);

      // Push Wave 2B diagnostics payload
      act(() => {
        diagListener?.({
          ready: true,
          adapterName: 'RTX 4090',
          backend: 'DX12',
          presentMode: 'Fifo',
          fps: 120,
          frameTimeMs: 4.1,
          inputToPresentMs: 2.35,
          swapchainWidth: 1920,
          swapchainHeight: 1080,
          docWidth: 1000,
          docHeight: 1000,
          activeStrokeDabs: 20,
          totalFramesRendered: 500,
          deviceLostRecoveries: 0,
          maxFrameLatency: 1,
          compositionMode: 'DirectComposition',
          isIdle: false,
          colorAtlasGrows: 2,
          colorAtlasEvictions: 14,
          validationErrorCount: 0,
          totalAllocatedVramBytes: 256 * 1024 * 1024,
          syncReadbackMs: 1.4,
          droppedEvents: 3,
        } as nativeBridge.NativeEngineDiagnostics);
      });

      const wave2b = hud.findByAttr('data-testid', 'native-gpu-perf-wave2b')!;
      expect(wave2b).not.toBeNull();
      expect(wave2b.textContent).toContain('vramMB 256');
      expect(wave2b.textContent).toContain('atlasGrow 2');
      expect(wave2b.textContent).toContain('evict 14');
      expect(wave2b.textContent).toContain('readbackMs 1.4');
      expect(wave2b.textContent).toContain('valErr 0');
      expect(wave2b.textContent).toContain('dropEvt 3');
    } finally {
      subSpy.mockRestore();
      getSpy.mockRestore();
    }
  });
});
