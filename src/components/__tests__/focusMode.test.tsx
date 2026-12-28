import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMAND_CATALOG } from '../../types/workspace';
import { DEFAULT_APPEARANCE_CONFIG } from '../../types/appearance';
import { LayerItem } from '../../types/editor';
import {
  toolStoreActions,
  uiStoreActions,
  useToolStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../../stores';
import { loadWorkspaceState } from '../../utils/workspacePresets';
import { useTouchPaletteController } from '../../hooks/useTouchPaletteController';
import { isWorkspaceInteractionActive } from '../../utils/workspacePointerGuard';
import { DockWorkspace } from '../DockWorkspace';
import { GlobalShortcutListener } from '../GlobalShortcutListener';
import { AppearanceStudioDrawer } from '../AppearanceStudioDrawer';
import { Header } from '../Header';
import { WorkspaceCommandHandlers } from '../CommandBar';
import {
  FocusBrushSlidersHud,
  FocusModeOverlay,
  clampFocusHudPosition,
  getFocusHudSurfaceStyle,
} from '../focus';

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

function createNoop2DContext() {
  const grad = { addColorStop: () => {} };
  return {
    resetTransform: () => {},
    setTransform: () => {},
    scale: () => {},
    clearRect: () => {},
    save: () => {},
    restore: () => {},
    createConicGradient: () => grad,
    createLinearGradient: () => grad,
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
  width = 160;
  height = 160;
  clientWidth = 180;
  clientHeight = 24;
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

  get children() {
    return this.childNodes.filter((c) => c instanceof MiniEl);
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
    return kind === '2d' ? createNoop2DContext() : null;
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
    ...((event as Record<string, unknown>) || {}),
  });
}

function clickEl(el: MiniEl | null | undefined) {
  if (!el) throw new Error('Element not found when clicking');
  el.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
}

function fireKey(target: EventTarget, key: string, code = key) {
  const ev = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key,
    code,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
  });
  target.dispatchEvent(ev);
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

const SAMPLE_LAYERS: LayerItem[] = [
  {
    id: 'layer-1',
    name: 'Lineart',
    type: 'raster',
    parentId: null,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
  },
];

describe('Pass 6: Focus Mode & Customizable Floating Micro-HUDs', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
    workspaceStoreActions.resetWorkspace();
    workspaceStoreActions.resetFocusHud();
    workspaceStoreActions.resetQuickBrushPanel();
    workspaceStoreActions.setPalettesHidden(false);
    uiStoreActions.replaceAppearance({ ...DEFAULT_APPEARANCE_CONFIG }, { persist: false });
    uiStoreActions.setIsDrawing(false);
    uiStoreActions.setAppearanceStudioOpen(false);
    toolStoreActions.selectTool('brush');
    toolStoreActions.updateBrushSettings({ size: 12, opacity: 1, flow: 1, brushDensity: 1 });
    toolStoreActions.setPrimaryColor('#112233', false);
    toolStoreActions.setSecondaryColor('#f5f5f5', false);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    workspaceStoreActions.setPalettesHidden(false);
    uiStoreActions.setIsDrawing(false);
    uiStoreActions.setAppearanceStudioOpen(false);
    dom.cleanup();
  });

  it('toggling Tab enters and cleanly exits Focus Mode, restoring exact prior dock state', async () => {
    // Customize dock state first: collapse a column and detach a floating panel
    const leftColsBefore = useWorkspaceStore.getState().layout.leftDocks;
    const brushColId = leftColsBefore[1].id;
    workspaceStoreActions.toggleColumnCollapsed(brushColId, true);
    workspaceStoreActions.detachPanel('navigator', { x: 420, y: 120 });

    const snapshotBeforeTab = JSON.stringify(useWorkspaceStore.getState().layout);
    const handlers = makeHandlers();
    const isDrawingRef = { current: false };
    const isSelRef = { current: false };
    const isPipetteRef = { current: false };

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <>
          <GlobalShortcutListener
            hasOpenDocument={true}
            dimensions={{ width: 1200, height: 1200, dpi: 300 }}
            layers={SAMPLE_LAYERS}
            activeLayer={SAMPLE_LAYERS[0]}
            activeLayerId="layer-1"
            selection={null}
            transformSession={null}
            textSession={null}
            activeAnimationTimeline={null}
            isSpaceDown={false}
            isHostModalOpen={false}
            isDrawingRef={isDrawingRef}
            isSelectionPenDrawingRef={isSelRef}
            isPipetteSamplingRef={isPipetteRef}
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
            setTransformSession={() => {}}
            handleSelectAll={() => {}}
            handleDeselect={() => {}}
            handleInvertSelection={() => {}}
            handleApplyReverseGradient={() => {}}
            handleOpenTonalModal={() => {}}
            handleUpdateAnimationTimeline={() => {}}
            handleAddAnimationCel={() => {}}
            zoomIn={() => {}}
            zoomOut={() => {}}
            resetZoomAndCenter={() => {}}
            resetRotation={() => {}}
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
          <DockWorkspace
            themePreset="modern"
            colorMode="color"
            commandHandlers={handlers}
            layerSidebarProps={{
              historyList: [],
              historyIndex: -1,
              onJumpToHistory: () => {},
              canUndo: true,
              canRedo: false,
              onUndo: () => {},
              onRedo: () => {},
              layers: SAMPLE_LAYERS,
              activeLayerId: 'layer-1',
              onSelectLayer: () => {},
              onAddLayer: () => {},
              onDuplicateLayer: () => {},
              onDeleteLayer: () => {},
              onToggleVisibility: () => {},
              onSetOpacity: () => {},
              onSetBlendMode: () => {},
              onToggleLock: () => {},
              onToggleCollapse: () => {},
              onRenameLayer: () => {},
              onMoveLayerToFolder: () => {},
            }}
          >
            <div data-testid="canvas-stage-placeholder" />
          </DockWorkspace>
        </>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Normal mode: docks visible, FocusModeOverlay unmounted (zero overhead)
    expect(useWorkspaceStore.getState().palettesHidden).toBe(false);
    expect(dom.container.findByAttr('data-testid', 'left-dock-zone')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'right-dock-zone')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-mode-overlay')).toBeNull();

    // Press Tab -> enters Focus Mode
    await act(async () => {
      fireKey(dom.winTarget, 'Tab', 'Tab');
      await Promise.resolve();
    });

    expect(useWorkspaceStore.getState().palettesHidden).toBe(true);
    expect(dom.container.findByAttr('data-testid', 'left-dock-zone')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'right-dock-zone')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-mode-overlay')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-exit-pill')).not.toBeNull();

    // Press Tab again -> cleanly exits Focus Mode and restores exact prior dock state
    await act(async () => {
      fireKey(dom.winTarget, 'Tab', 'Tab');
      await Promise.resolve();
    });

    expect(useWorkspaceStore.getState().palettesHidden).toBe(false);
    expect(dom.container.findByAttr('data-testid', 'focus-mode-overlay')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'left-dock-zone')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'right-dock-zone')).not.toBeNull();
    expect(JSON.stringify(useWorkspaceStore.getState().layout)).toBe(snapshotBeforeTab);

    // Re-enter Focus Mode and exit via the unobtrusive Exit Focus pill click
    await act(async () => {
      fireKey(dom.winTarget, 'Tab', 'Tab');
      await Promise.resolve();
    });
    expect(useWorkspaceStore.getState().palettesHidden).toBe(true);

    const exitPill = dom.container.findByAttr('data-testid', 'focus-exit-pill');
    await act(async () => {
      clickEl(exitPill);
      await Promise.resolve();
    });
    expect(useWorkspaceStore.getState().palettesHidden).toBe(false);
    expect(JSON.stringify(useWorkspaceStore.getState().layout)).toBe(snapshotBeforeTab);
  });

  const mountWorkspace = async (child: React.ReactNode = null) => {
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <DockWorkspace
          themePreset="modern"
          colorMode="color"
          commandHandlers={makeHandlers()}
          layerSidebarProps={
            {
              historyList: [],
              historyIndex: -1,
              layers: SAMPLE_LAYERS,
              activeLayerId: 'layer-1',
            } as unknown as React.ComponentProps<typeof DockWorkspace>['layerSidebarProps']
          }
        >
          <div data-testid="canvas-stage-placeholder" />
          {child}
        </DockWorkspace>
      );
      await Promise.resolve();
    });
  };

  describe('panel drags with several pointers', () => {
    type Phase = 'capture' | 'bubble';
    let listeners: Array<{ type: string; fn: (e: Event) => void; phase: Phase }>;
    const onUndo = vi.fn();
    const TouchPalettes = () => {
      useTouchPaletteController({ onUndo });
      return null;
    };

    beforeEach(async () => {
      listeners = [];
      onUndo.mockClear();
      const phaseOf = (options: unknown): Phase =>
        options === true || (options as { capture?: boolean } | undefined)?.capture ? 'capture' : 'bubble';
      dom.mockWin.addEventListener = (type: string, fn: (e: Event) => void, options?: unknown) =>
        void listeners.push({ type, fn, phase: phaseOf(options) });
      dom.mockWin.removeEventListener = (type: string, fn: unknown, options?: unknown) => {
        listeners = listeners.filter(
          (l) => l.type !== type || l.fn !== fn || l.phase !== phaseOf(options)
        );
      };
      uiStoreActions.updateTouchGestures(
        { enableTouchGestures: true, paletteTwoFingerTap: 'undo' },
        { persist: false }
      );
      await mountWorkspace(<TouchPalettes />);
    });
    afterEach(() => {
      uiStoreActions.updateTouchGestures({ paletteTwoFingerTap: 'disable' }, { persist: false });
    });

    /** Sends an event the way a browser does: window capture, the element, window bubble. */
    const send = (
      type: string,
      target: MiniEl,
      pointerId: number,
      x: number,
      pointerType = 'touch',
      init: { ctrlKey?: boolean } = {}
    ) => {
      const ev = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        button: 0,
        pointerId,
        pointerType,
        isPrimary: pointerId === 1 || pointerType === 'pen',
        clientX: x,
        clientY: 300,
        ...init,
      });
      Object.defineProperty(ev, 'target', { value: target, configurable: true });
      const run = (phase: Phase) =>
        listeners.filter((l) => l.type === type && l.phase === phase).forEach((l) => l.fn(ev));
      act(() => {
        run('capture');
        if (!ev.cancelBubble) target.dispatchEvent(ev);
        if (!ev.cancelBubble) run('bubble');
      });
    };
    const tab = () => dom.container.findByAttr('data-testid', 'dock-tab-layers')!;
    const ghost = () => dom.mockDoc.body.findByAttr('data-testid', 'panel-drag-ghost');

    it.each(['armed', 'running'])('ends a drag at a two-finger tap, however that ends (%s)', (state) => {
      const layout = JSON.stringify(useWorkspaceStore.getState().layout);
      for (const [ends, first] of [['pointerup', 1], ['pointerup', 2], ['pointercancel', 1]] as const) {
        send('pointerdown', tab(), 1, 1300);
        if (state === 'running') send('pointermove', tab(), 1, 1290);
        expect(Boolean(ghost())).toBe(state === 'running');
        // Only a moving panel keeps input from the canvas
        expect(isWorkspaceInteractionActive()).toBe(state === 'running');

        send('pointerdown', tab(), 2, 1320);
        send('pointermove', tab(), 1, 1290);
        send(ends, tab(), first, 1300);
        send(ends, tab(), 3 - first, 1300);
        expect(isWorkspaceInteractionActive()).toBe(false);
        expect(ghost()).toBeNull();
      }
      expect(onUndo).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(useWorkspaceStore.getState().layout)).toBe(layout);
    });

    it('drags the empty header with mouse and pen, not with a palm or ctrl', () => {
      const header = tab().parentNode!;
      for (const [pointerType, ctrlKey, drags] of [
        ['touch', false, false],
        ['mouse', true, false],
        ['mouse', false, true],
        ['pen', false, true],
      ] as const) {
        send('pointerdown', header, 1, 1300, pointerType, { ctrlKey });
        send('pointermove', header, 1, 1200, pointerType);
        expect(Boolean(ghost())).toBe(drags);
        send('pointercancel', header, 1, 1200, pointerType);
      }
    });

    it('drags a tab with a finger while another one rests elsewhere', () => {
      send('pointerdown', dom.container, 1, 700);
      send('pointerdown', tab(), 2, 1300);
      send('pointermove', tab(), 2, 1200);
      expect(ghost()).not.toBeNull();
      send('pointercancel', tab(), 2, 1200);
    });

    it('runs one drag at a time', () => {
      const layout = JSON.stringify(useWorkspaceStore.getState().layout);
      send('pointerdown', tab(), 7, 1300, 'pen');
      send('pointermove', tab(), 7, 700, 'pen');
      send('pointerdown', tab(), 1, 1300);
      send('pointermove', tab(), 1, 1200);
      expect(ghost()!.style.left).toBe('712px');
      send('pointerup', tab(), 1, 1200);
      expect(JSON.stringify(useWorkspaceStore.getState().layout)).toBe(layout);
      expect(isWorkspaceInteractionActive()).toBe(true);
      send('pointercancel', tab(), 7, 700, 'pen');
      expect(isWorkspaceInteractionActive()).toBe(false);
    });

    it('ends a drag whose release got lost', () => {
      const start = () => {
        send('pointerdown', tab(), 1, 1300, 'mouse');
        send('pointermove', tab(), 1, 1200, 'mouse');
        expect(ghost()).not.toBeNull();
      };
      start();
      send('blur', dom.container, 0, 0);
      expect(ghost()).toBeNull();

      start();
      send('pointerdown', dom.container, 1, 700, 'mouse');
      expect(ghost()).toBeNull();
      expect(isWorkspaceInteractionActive()).toBe(false);
    });

    it('does not move a panel after a long press opened its menu', () => {
      send('pointerdown', tab(), 1, 1300);
      send('contextmenu', tab(), 1, 1300);
      send('pointermove', tab(), 1, 1200);
      expect(ghost()).toBeNull();
      send('pointerup', tab(), 1, 1200);
    });

    it('goes on with the pen while the palm touches the screen', () => {
      send('pointerdown', tab(), 7, 1300, 'pen');
      send('pointermove', tab(), 7, 700, 'pen');
      send('pointerdown', dom.container, 1, 900);
      send('pointermove', dom.container, 1, 950);
      send('pointerup', dom.container, 1, 950);
      expect(ghost()!.style.left).toBe('712px');
      send('pointercancel', tab(), 7, 700, 'pen');
      expect(isWorkspaceInteractionActive()).toBe(false);
    });

    it('lets open menus see a press on the empty header', () => {
      const onWindowDown = vi.fn();
      window.addEventListener('pointerdown', onWindowDown);
      send('pointerdown', tab().parentNode!, 1, 1300, 'mouse');
      expect(onWindowDown).toHaveBeenCalledTimes(1);
      send('pointermove', tab().parentNode!, 1, 1200, 'mouse');
      expect(ghost()).not.toBeNull();
      send('pointercancel', tab().parentNode!, 1, 1200, 'mouse');
    });
  });

  it('keeps a collapsed dock popover open while the canvas is pressed (issue #25)', async () => {
    const col = useWorkspaceStore.getState().layout.leftDocks[0];
    workspaceStoreActions.toggleColumnCollapsed(col.id, true);
    await mountWorkspace();
    act(() => {
      workspaceStoreActions.togglePopover(col.id, col.groups[0].panelIds[0]);
    });
    const open = useWorkspaceStore.getState().openPopover;
    expect(open).not.toBeNull();

    const canvas = dom.container.findByAttr('data-testid', 'canvas-stage-placeholder');
    expect(canvas).not.toBeNull();
    act(() => {
      canvas!.dispatchEvent(new Event('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(useWorkspaceStore.getState().openPopover).toEqual(open);

    act(() => {
      fireKey(dom.winTarget, 'Escape', 'Escape');
    });
    expect(useWorkspaceStore.getState().openPopover).toBeNull();
  });

  it('exposes a 1-click Focus Mode toggle button in Header', () => {
    workspaceStoreActions.toggleHeaderButton('focus-mode');
    const onToggleFocusMode = vi.fn(() => {
      workspaceStoreActions.togglePalettesHidden();
    });
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <Header
          canUndo={true}
          canRedo={false}
          onUndo={() => {}}
          onRedo={() => {}}
          zoom={1}
          onZoomIn={() => {}}
          onZoomOut={() => {}}
          onResetZoom={() => {}}
          rotation={0}
          onResetRotation={() => {}}
          hasOpenDocument={true}
          appView="workspace"
          isFocusMode={false}
          onToggleFocusMode={onToggleFocusMode}
        />
      );
    });

    const headerFocusBtn = dom.container.findByAttr('data-testid', 'header-focus-mode-btn');
    expect(headerFocusBtn).not.toBeNull();
    act(() => {
      clickEl(headerFocusBtn);
    });
    expect(onToggleFocusMode).toHaveBeenCalledTimes(1);
    expect(useWorkspaceStore.getState().palettesHidden).toBe(true);
  });

  it('pure-canvas hides all HUD widgets except the unobtrusive Exit chip; atelier-hud renders Brush Sliders, Quick Action Dock, and Color Card', () => {
    const handlers = makeHandlers();
    workspaceStoreActions.setPalettesHidden(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<FocusModeOverlay colorMode="color" commandHandlers={handlers} />);
    });

    // Default preset is atelier-hud
    const overlay = dom.container.findByAttr('data-testid', 'focus-mode-overlay');
    expect(overlay?.getAttribute('data-preset')).toBe('atelier-hud');
    expect(dom.container.findByAttr('data-testid', 'focus-exit-pill')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-brush-sliders-hud')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-quick-action-dock')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-color-card')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-tool-rail')).toBeNull();
    expect(useWorkspaceStore.getState().quickBrushPanel.keepVisibleWhenPalettesHidden).toBe(true);

    // Default Quick Action Dock includes Eyedropper, Selection, Flip H, Value Check, New Layer, Reset Zoom, Fullscreen
    for (const cmdId of [
      'eyedropper',
      'selection',
      'flip-h',
      'value-check',
      'new-layer',
      'reset-zoom',
      'fullscreen',
    ]) {
      expect(dom.container.findByAttr('data-testid', `focus-quick-action-${cmdId}`)).not.toBeNull();
    }

    // Open gear popover on the spot and switch to pure-canvas
    const gearBtn = dom.container.findByAttr('data-testid', 'focus-hud-gear-btn');
    act(() => {
      clickEl(gearBtn);
    });
    const body = dom.mockDoc.body;
    const popover = body.findByAttr('data-testid', 'focus-hud-settings-popover');
    expect(popover).not.toBeNull();

    const pureBtn = body.findByAttr('data-testid', 'focus-popover-preset-pure-canvas');
    act(() => {
      clickEl(pureBtn);
    });

    // Pure Canvas hides ALL floating HUD widgets except the Exit chip + gear cluster
    expect(useWorkspaceStore.getState().focusHud.preset).toBe('pure-canvas');
    expect(useWorkspaceStore.getState().quickBrushPanel.keepVisibleWhenPalettesHidden).toBe(false);
    expect(dom.container.findByAttr('data-testid', 'focus-exit-pill')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-brush-sliders-hud')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-quick-action-dock')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-color-card')).toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-tool-rail')).toBeNull();

    // Switching back to atelier-hud restores Brush Sliders, Quick Action Dock, and Color Card
    const atelierBtn = body.findByAttr('data-testid', 'focus-popover-preset-atelier-hud');
    act(() => {
      clickEl(atelierBtn);
    });
    expect(useWorkspaceStore.getState().focusHud.preset).toBe('atelier-hud');
    expect(useWorkspaceStore.getState().quickBrushPanel.keepVisibleWhenPalettesHidden).toBe(true);
    expect(dom.container.findByAttr('data-testid', 'focus-brush-sliders-hud')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-quick-action-dock')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-color-card')).not.toBeNull();
  });

  it('mirrors default Focus HUD anchors cleanly when Left-Handed Mode toggles', () => {
    const handlers = makeHandlers();
    workspaceStoreActions.setPalettesHidden(true);
    workspaceStoreActions.updateFocusHud({ showToolRail: true });

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<FocusModeOverlay colorMode="color" commandHandlers={handlers} />);
    });

    // Right-handed default anchors
    expect(
      dom.container.findByAttr('data-testid', 'focus-exit-cluster')?.getAttribute('data-anchor-side')
    ).toBe('right');
    expect(
      dom.container.findByAttr('data-testid', 'focus-color-card')?.getAttribute('data-anchor-side')
    ).toBe('right');
    expect(
      dom.container
        .findByAttr('data-testid', 'focus-brush-sliders-hud')
        ?.getAttribute('data-anchor-side')
    ).toBe('left');
    expect(
      dom.container.findByAttr('data-testid', 'focus-tool-rail')?.getAttribute('data-anchor-side')
    ).toBe('left');
    expect(
      dom.container
        .findByAttr('data-testid', 'focus-quick-action-dock')
        ?.getAttribute('data-anchor-side')
    ).toBe('bottom-center');

    // Toggle Left-Handed Mode ON -> mirrors every edge anchor cleanly
    act(() => {
      workspaceStoreActions.setLeftHandedMode(true);
    });

    expect(
      dom.container.findByAttr('data-testid', 'focus-exit-cluster')?.getAttribute('data-anchor-side')
    ).toBe('left');
    expect(
      dom.container.findByAttr('data-testid', 'focus-color-card')?.getAttribute('data-anchor-side')
    ).toBe('left');
    expect(
      dom.container
        .findByAttr('data-testid', 'focus-brush-sliders-hud')
        ?.getAttribute('data-anchor-side')
    ).toBe('right');
    expect(
      dom.container.findByAttr('data-testid', 'focus-tool-rail')?.getAttribute('data-anchor-side')
    ).toBe('right');
  });

  it('scrubbing Brush Size, Opacity, and Flow in FocusBrushSlidersHud updates useToolStore directly without errors', () => {
    const handlers = makeHandlers();

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <FocusBrushSlidersHud
          commandHandlers={handlers}
          leftHandedMode={false}
          floatingOpacity={0.94}
          isAutoFaded={false}
        />
      );
    });

    const sizeSlider = dom.container.findByAttr('data-testid', 'focus-brush-size-slider')!;
    const opacitySlider = dom.container.findByAttr('data-testid', 'focus-brush-opacity-slider')!;
    const flowSlider = dom.container.findByAttr('data-testid', 'focus-brush-flow-slider')!;
    expect(sizeSlider).not.toBeNull();
    expect(opacitySlider).not.toBeNull();
    expect(flowSlider).not.toBeNull();
    expect(sizeSlider.getAttribute('data-variant')).toBe('size');
    expect(opacitySlider.getAttribute('data-variant')).toBe('opacity');

    // Scrub Brush Size via pointer drag across the bar (width=180, left=20 -> clientX=150 ~ 72% log scale)
    const initialSize = useToolStore.getState().brushSettings.size;
    act(() => {
      invokeReactProp(sizeSlider, 'onPointerDown', {
        button: 0,
        pointerId: 1,
        clientX: 110,
        shiftKey: false,
        altKey: false,
      });
      invokeReactProp(sizeSlider, 'onPointerMove', {
        button: 0,
        pointerId: 1,
        clientX: 155,
        shiftKey: false,
      });
      invokeReactProp(sizeSlider, 'onPointerUp', { button: 0, pointerId: 1 });
    });
    expect(useToolStore.getState().brushSettings.size).not.toBe(initialSize);
    expect(useToolStore.getState().brushSettings.size).toBeGreaterThan(20);

    // Scrub Brush Opacity via pointer drag down to ~50% (left=20, width=180 -> clientX=110 => 0.5)
    act(() => {
      invokeReactProp(opacitySlider, 'onPointerDown', {
        button: 0,
        pointerId: 2,
        clientX: 110,
        shiftKey: false,
        altKey: false,
      });
      invokeReactProp(opacitySlider, 'onPointerUp', { button: 0, pointerId: 2 });
    });
    expect(useToolStore.getState().brushSettings.opacity).toBeCloseTo(0.5, 1);

    // Scrub Flow/Ink via pointer drag to ~25% (clientX=65 => 45/180 = 0.25)
    act(() => {
      invokeReactProp(flowSlider, 'onPointerDown', {
        button: 0,
        pointerId: 3,
        clientX: 65,
        shiftKey: false,
        altKey: false,
      });
      invokeReactProp(flowSlider, 'onPointerUp', { button: 0, pointerId: 3 });
    });
    expect(useToolStore.getState().brushSettings.flow).toBeCloseTo(0.25, 1);

    // Micro footer buttons: Undo, Redo, Eraser, Brush
    act(() => {
      clickEl(dom.container.findByAttr('data-testid', 'focus-hud-undo-btn'));
      clickEl(dom.container.findByAttr('data-testid', 'focus-hud-redo-btn'));
      clickEl(dom.container.findByAttr('data-testid', 'focus-hud-eraser-btn'));
    });
    expect(handlers.onUndo).toHaveBeenCalledTimes(1);
    expect(handlers.onRedo).toHaveBeenCalledTimes(1);
    expect(useToolStore.getState().tool).toBe('eraser');

    act(() => {
      clickEl(dom.container.findByAttr('data-testid', 'focus-hud-brush-btn'));
    });
    expect(useToolStore.getState().tool).toBe('brush');
  });

  it('applies backdrop blur strictly when floatingOpacity < 0.98 and auto-fades HUDs to 0.22 while drawing without pointer blocking', () => {
    // Surface style helper contract
    const translucentStyle = getFocusHudSurfaceStyle(0.92, false);
    expect(translucentStyle.backdropFilter).toBe('blur(8px)');
    expect(translucentStyle.opacity).toBe(1);
    expect(translucentStyle.pointerEvents).toBe('auto');

    const opaqueStyle = getFocusHudSurfaceStyle(0.99, false);
    expect(opaqueStyle.backdropFilter).toBe('none');

    // When native DX12 DirectComposition cutout is active, backdropFilter is disabled to avoid DComp artifacts
    dom.mockDoc.documentElement.setAttribute('data-native-canvas', 'true');
    const nativeCutoutStyle = getFocusHudSurfaceStyle(0.92, false);
    expect(nativeCutoutStyle.backdropFilter).toBe('none');
    dom.mockDoc.documentElement.removeAttribute('data-native-canvas');

    const fadedStyle = getFocusHudSurfaceStyle(0.92, true);
    expect(fadedStyle.opacity).toBe(0.22);
    expect(fadedStyle.pointerEvents).toBe('none');

    // Live overlay integration with isDrawing + autoFadeWhileDrawing
    const handlers = makeHandlers();
    workspaceStoreActions.setPalettesHidden(true);
    workspaceStoreActions.updateFocusHud({ autoFadeWhileDrawing: true });
    uiStoreActions.updateAppearance({ floatingOpacity: 0.92 }, { persist: false });

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<FocusModeOverlay colorMode="color" commandHandlers={handlers} />);
    });

    const brushCard = dom.container.findByAttr('data-testid', 'focus-brush-sliders-hud')!;
    expect(brushCard.getAttribute('data-hud-blur')).toBe('true');
    expect(brushCard.getAttribute('data-auto-faded')).toBe('false');
    expect(String(brushCard.style.opacity)).toBe('1');

    // Begin stylus stroke -> dims to 0.22 and disables pointer events
    act(() => {
      uiStoreActions.setIsDrawing(true);
    });
    expect(brushCard.getAttribute('data-auto-faded')).toBe('true');
    expect(String(brushCard.style.opacity)).toBe('0.22');
    expect(String(brushCard.style.pointerEvents)).toBe('none');

    // Pointer up -> snaps back cleanly
    act(() => {
      uiStoreActions.setIsDrawing(false);
    });
    expect(brushCard.getAttribute('data-auto-faded')).toBe('false');
    expect(String(brushCard.style.opacity)).toBe('1');
    expect(String(brushCard.style.pointerEvents)).toBe('auto');

    // Setting floatingOpacity >= 0.98 disables blur
    act(() => {
      uiStoreActions.updateAppearance({ floatingOpacity: 1.0 }, { persist: false });
    });
    expect(brushCard.getAttribute('data-hud-blur')).toBe('false');
    expect(String(brushCard.style.backdropFilter)).toBe('none');
  });

  it('supports customizable Quick Action Dock from COMMAND_CATALOG, clamped HUD positions persistence, and Appearance Studio Focus Mode builder', () => {
    // 1. Verify new Focus actions exist in COMMAND_CATALOG
    expect(COMMAND_CATALOG.some((c) => c.id === 'eyedropper')).toBe(true);
    expect(COMMAND_CATALOG.some((c) => c.id === 'selection')).toBe(true);
    expect(COMMAND_CATALOG.some((c) => c.id === 'fullscreen')).toBe(true);

    // 2. Clamp dragged HUD positions safely inside viewport & persist round-trip
    const clamped = clampFocusHudPosition(-50, 1200, 204, 150, { width: 1280, height: 800 });
    expect(clamped.x).toBe(12);
    expect(clamped.y).toBe(800 - 150 - 12);

    workspaceStoreActions.setFocusHudPosition('brushSliders', clamped, true);
    workspaceStoreActions.toggleFocusQuickAction('swap-colors');
    const reloaded = loadWorkspaceState();
    expect(reloaded.focusHud?.hudPositions.brushSliders).toEqual(clamped);
    expect(reloaded.focusHud?.quickActionIds).toContain('swap-colors');

    workspaceStoreActions.resetFocusHudPositions();
    expect(useWorkspaceStore.getState().focusHud.hudPositions).toEqual({});

    // 3. Appearance Studio Drawer -> Workspace & Bars tab exposes the Focus Mode HUD Builder
    uiStoreActions.setAppearanceStudioOpen(true);
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer />);
    });

    const workspaceTab = dom.container.findByAttr('data-testid', 'appearance-tab-workspace');
    act(() => {
      clickEl(workspaceTab);
    });

    expect(dom.container.findByAttr('data-testid', 'focus-mode-builder-section')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-builder-preset-atelier-hud')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-builder-preset-pure-canvas')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-builder-toggle-auto-fade')).not.toBeNull();

    // Clicking Preview Focus Mode toggles Focus Mode live
    const previewBtn = dom.container.findByAttr('data-testid', 'focus-builder-preview-btn');
    act(() => {
      clickEl(previewBtn);
    });
    expect(useWorkspaceStore.getState().palettesHidden).toBe(true);

    // Toggling Tool Rail inside the builder updates focusHud cleanly
    const toolRailToggle = dom.container.findByAttr('data-testid', 'focus-builder-toggle-tool-rail');
    act(() => {
      clickEl(toolRailToggle);
    });
    expect(useWorkspaceStore.getState().focusHud.showToolRail).toBe(true);
    expect(useWorkspaceStore.getState().focusHud.preset).toBe('custom');
  });

  it('allows inline Quick Action Dock customization (+) and Color Card collapse/swap/close inside Focus Mode', () => {
    const handlers = makeHandlers();
    workspaceStoreActions.setPalettesHidden(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<FocusModeOverlay colorMode="color" commandHandlers={handlers} />);
    });

    // Click Eyedropper & Flip H on Quick Action Dock
    act(() => {
      clickEl(dom.container.findByAttr('data-testid', 'focus-quick-action-eyedropper'));
      clickEl(dom.container.findByAttr('data-testid', 'focus-quick-action-flip-h'));
    });
    expect(useToolStore.getState().tool).toBe('pipette');
    expect(handlers.onFlipHorizontal).toHaveBeenCalledTimes(1);

    // Open inline (+) customize popover and add 'save' command
    act(() => {
      clickEl(dom.container.findByAttr('data-testid', 'focus-quick-action-customize-btn'));
    });
    const body = dom.mockDoc.body;
    expect(body.findByAttr('data-testid', 'focus-quick-action-customize-popover')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'focus-quick-action-save')).toBeNull();

    act(() => {
      clickEl(body.findByAttr('data-testid', 'focus-quick-action-opt-save'));
    });
    expect(dom.container.findByAttr('data-testid', 'focus-quick-action-save')).not.toBeNull();

    // Color Card: swap primary/secondary, collapse, and close
    const hexBefore = dom.container.findByAttr('data-testid', 'focus-color-hex-readout')?.textContent;
    expect(hexBefore).toBe('#112233');

    act(() => {
      clickEl(dom.container.findByAttr('data-testid', 'focus-color-swap-btn'));
    });
    expect(useToolStore.getState().primaryColor.toLowerCase()).toBe('#f5f5f5');
    expect(dom.container.findByAttr('data-testid', 'focus-color-hex-readout')?.textContent).toBe(
      '#F5F5F5'
    );

    act(() => {
      clickEl(dom.container.findByAttr('data-testid', 'focus-color-collapse-btn'));
    });
    expect(
      dom.container.findByAttr('data-testid', 'focus-color-card')?.getAttribute('data-collapsed')
    ).toBe('true');

    act(() => {
      clickEl(dom.container.findByAttr('data-testid', 'focus-color-close-btn'));
    });
    expect(useWorkspaceStore.getState().focusHud.showFloatingColorWheel).toBe(false);
    expect(dom.container.findByAttr('data-testid', 'focus-color-card')).toBeNull();
  });
});
