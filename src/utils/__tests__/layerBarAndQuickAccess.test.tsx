import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMMAND_CATALOG,
  QuickAccessItem,
} from '../../types/workspace';
import {
  WORKSPACE_STORAGE_KEY,
  createDefaultPersistedWorkspace,
  listVisiblePanelIds,
  loadWorkspaceState,
  saveWorkspaceState,
} from '../workspacePresets';
import {
  useToolStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../../stores';
import { RightSidebar } from '../../components/RightSidebar';
import { QuickAccessPanel } from '../../components/QuickAccessPanel';
import {
  WorkspaceCommandHandlers,
  executeWorkspaceCommand,
  isCommandActive,
} from '../../components/CommandBar';
import {
  DEFAULT_SYMMETRY_RULER,
  readSymmetryRulerState,
  writeSymmetryRulerState,
} from '../symmetryRuler';
import { LayerItem, MenuSection } from '../../types/editor';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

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
  clientWidth = 220;
  clientHeight = 26;
  attrs = new Map<string, string>();
  private _value = '';

  constructor(
    tag: string,
    public ownerDocument: MiniDoc
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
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
      left: 80,
      top: 40,
      width: this.clientWidth,
      height: this.clientHeight,
      right: 80 + this.clientWidth,
      bottom: 40 + this.clientHeight,
      x: 80,
      y: 40,
      toJSON: () => ({}),
    };
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {}
  select() {}
  click() {
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  }

  override dispatchEvent(event: Event): boolean {
    let targetSet = false;
    try {
      if (!event.target) {
        Object.defineProperty(event, 'target', { value: this, configurable: true });
        targetSet = true;
      }
    } catch {
      // Ignore if target is non-configurable
    }
    const res = super.dispatchEvent(event);
    if (event.bubbles && !event.cancelBubble) {
      let cur: MiniEl | null = this.parentNode;
      while (cur && !event.cancelBubble) {
        EventTarget.prototype.dispatchEvent.call(cur, event);
        cur = cur.parentNode;
      }
      if (!event.cancelBubble && this.ownerDocument) {
        EventTarget.prototype.dispatchEvent.call(this.ownerDocument, event);
      }
    }
    void targetSet;
    return res;
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const c of this.childNodes) {
      if (c === other) return true;
      if (c instanceof MiniEl && c.contains(other)) return true;
    }
    return false;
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

  findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (node: MiniEl) => {
      if (pred(node)) out.push(node);
      for (const c of node.childNodes) {
        if (c instanceof MiniEl) walk(c);
      }
    };
    walk(this);
    return out;
  }

  findByTestId(testId: string): MiniEl | null {
    return this.findAll((el) => el.getAttribute('data-testid') === testId)[0] ?? null;
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  documentElement: MiniEl;
  body: MiniEl;
  activeElement: MiniEl | null = null;
  defaultView: unknown = null;
  constructor() {
    super();
    this.documentElement = new MiniEl('html', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    return new MiniEl(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniEl(tag, this);
  }
  createTextNode(val: string) {
    return new MiniText(val, this);
  }
  createComment(val: string) {
    return new MiniComment(val, this);
  }
}

function installMiniDom() {
  class MockIFrame extends MiniEl {}
  const doc = new MiniDoc();
  doc.activeElement = doc.body;
  const win = new EventTarget() as EventTarget & Record<string, unknown>;
  win.document = doc;
  win.window = win;
  win.innerWidth = 1280;
  win.innerHeight = 800;
  win.Node = MiniEl;
  win.Element = MiniEl;
  win.HTMLElement = MiniEl;
  win.HTMLInputElement = MiniEl;
  win.SVGElement = MiniEl;
  win.HTMLIFrameElement = MockIFrame;
  win.Event = Event;
  win.CustomEvent = CustomEvent;
  win.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  win.cancelAnimationFrame = () => {};
  win.matchMedia = () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  doc.defaultView = win;

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevStorage = globalThis.localStorage;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const prevHTMLInputElement = (globalThis as Record<string, unknown>).HTMLInputElement;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  const prevNode = (globalThis as Record<string, unknown>).Node;

  const storage = createMemoryStorage();
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  (globalThis as Record<string, unknown>).HTMLElement = MiniEl;
  (globalThis as Record<string, unknown>).HTMLInputElement = MiniEl;
  (globalThis as Record<string, unknown>).Element = MiniEl;
  (globalThis as Record<string, unknown>).Node = MiniEl;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    doc,
    win,
    container,
    storage,
    restore() {
      Object.defineProperty(globalThis, 'window', {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: prevDocument,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
      (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
      (globalThis as Record<string, unknown>).HTMLInputElement = prevHTMLInputElement;
      (globalThis as Record<string, unknown>).Element = prevElement;
      (globalThis as Record<string, unknown>).Node = prevNode;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    },
  };
}

function createSampleLayers(): LayerItem[] {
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
    {
      id: 'layer-bg',
      name: 'Background',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
    },
  ];
}

function createMockHandlers(): WorkspaceCommandHandlers {
  return {
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    canUndo: true,
    canRedo: false,
    hasOpenDocument: true,
  };
}

describe('Layer Action Bar Move to Top/Bottom & Expanded Quick Access', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
    writeSymmetryRulerState({ ...DEFAULT_SYMMETRY_RULER });
    workspaceStoreActions.setLayerActionBarPosition('bottom');
    workspaceStoreActions.resetQuickAccessItems();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    dom.restore();
  });

  it('moves the Layer action bar between bottom and top and persists the preference', () => {
    const layers = createSampleLayers();
    root = createRoot(dom.container as unknown as Element);

    act(() => {
      root!.render(
        <RightSidebar
          layers={layers}
          activeLayerId="layer-1"
          historyList={[]}
          historyIndex={-1}
          onJumpToHistory={vi.fn()}
          canUndo={false}
          canRedo={false}
          onUndo={vi.fn()}
          onRedo={vi.fn()}
          onSelectLayer={vi.fn()}
          onAddLayer={vi.fn()}
          onDuplicateLayer={vi.fn()}
          onDeleteLayer={vi.fn()}
          onToggleVisibility={vi.fn()}
          onSetOpacity={vi.fn()}
          onSetBlendMode={vi.fn()}
          onToggleLock={vi.fn()}
          onToggleCollapse={vi.fn()}
          onRenameLayer={vi.fn()}
          onMoveLayerToFolder={vi.fn()}
          hideColorPanel
          dockedMode="layers"
          hasOpenDocument
        />
      );
    });

    const getOrder = () => {
      const all = dom.container.findAll(
        (el) =>
          el.getAttribute('data-testid') === 'layers-action-bar' ||
          el.getAttribute('data-testid') === 'layers-sticky-header'
      );
      return all.map((el) => el.getAttribute('data-testid'));
    };

    // Initially at bottom (after sticky header)
    expect(getOrder()).toEqual(['layers-sticky-header', 'layers-action-bar']);
    expect(dom.container.findByTestId('layers-action-bar')?.getAttribute('data-position')).toBe(
      'bottom'
    );

    // Click Move to Top button
    const toggleBtn = dom.container.findByTestId('layers-action-bar-position-toggle');
    expect(toggleBtn).not.toBeNull();
    act(() => {
      toggleBtn!.click();
    });

    expect(useWorkspaceStore.getState().layerActionBarPosition).toBe('top');
    expect(getOrder()).toEqual(['layers-action-bar', 'layers-sticky-header']);
    expect(dom.container.findByTestId('layers-action-bar')?.getAttribute('data-position')).toBe(
      'top'
    );

    // Verify persistence across reload
    const reloaded = loadWorkspaceState();
    expect(reloaded.layerActionBarPosition).toBe('top');

    // Right-click on the action bar opens context menu with Move to Bottom
    const actionBar = dom.container.findByTestId('layers-action-bar')!;
    act(() => {
      actionBar.dispatchEvent(new Event('contextmenu', { bubbles: true, cancelable: true }));
    });
    const ctxMenu = dom.doc.body.findByTestId('layers-action-bar-context-menu');
    expect(ctxMenu).not.toBeNull();
    expect(ctxMenu!.textContent).toContain('Move to Bottom');

    const moveBottomBtn = ctxMenu!.findAll((el) => el.tagName === 'BUTTON')[0];
    act(() => {
      moveBottomBtn.click();
    });

    expect(useWorkspaceStore.getState().layerActionBarPosition).toBe('bottom');
    expect(getOrder()).toEqual(['layers-sticky-header', 'layers-action-bar']);
  });

  it('persists panel and menu items in Quick Access storage', () => {
    const base = createDefaultPersistedWorkspace();
    const customItems: QuickAccessItem[] = [
      { id: 'qa-panel-color', kind: 'panel', label: 'Color Wheel', panelId: 'color' },
      {
        id: 'qa-menu-sym',
        kind: 'menu',
        label: 'Symmetry Ruler',
        menuItemId: 'ruler-symmetry-toggle',
        menuCategory: 'view',
      },
      { id: 'qa-cmd-sym', kind: 'command', label: 'Symmetry Ruler', commandId: 'symmetry' },
    ];
    saveWorkspaceState({
      ...base,
      layerActionBarPosition: 'top',
      quickAccessItems: customItems,
    });

    expect(dom.storage.getItem(WORKSPACE_STORAGE_KEY)).not.toBeNull();
    const loaded = loadWorkspaceState();
    expect(loaded.layerActionBarPosition).toBe('top');
    expect(loaded.quickAccessItems).toHaveLength(3);
    expect(loaded.quickAccessItems[0]).toMatchObject({ kind: 'panel', panelId: 'color' });
    expect(loaded.quickAccessItems[1]).toMatchObject({
      kind: 'menu',
      menuItemId: 'ruler-symmetry-toggle',
      menuCategory: 'view',
    });
    expect(loaded.quickAccessItems[2]).toMatchObject({ kind: 'command', commandId: 'symmetry' });
  });

  it('supports Symmetry Ruler command in CommandBar / COMMAND_CATALOG', () => {
    expect(COMMAND_CATALOG.some((c) => c.id === 'symmetry')).toBe(true);
    const handlers = createMockHandlers();

    expect(isCommandActive('symmetry', handlers, false)).toBe(false);
    executeWorkspaceCommand('symmetry', handlers);
    expect(readSymmetryRulerState().enabled).toBe(true);
    expect(isCommandActive('symmetry', handlers, false)).toBe(true);

    executeWorkspaceCommand('symmetry', handlers);
    expect(readSymmetryRulerState().enabled).toBe(false);
    expect(isCommandActive('symmetry', handlers, false)).toBe(false);
  });

  it('allows adding Color Wheel panel and Symmetry menu commands in QuickAccessPanel and activating them', () => {
    const handlers = createMockHandlers();
    const onSymmetryToggle = vi.fn();
    const onRadialSymmetry = vi.fn();
    const onGaussianBlur = vi.fn();

    const menuSections: MenuSection[] = [
      {
        id: 'view',
        label: 'View',
        items: [
          {
            id: 'ruler-symmetry-submenu',
            label: 'Symmetry Ruler',
            submenu: [
              {
                id: 'ruler-symmetry-toggle',
                label: 'Enable Symmetry Ruler',
                checked: false,
                onClick: onSymmetryToggle,
              },
              {
                id: 'ruler-symmetry-mode-radial',
                label: 'Radial',
                checked: false,
                onClick: onRadialSymmetry,
              },
            ],
          },
        ],
      },
      {
        id: 'filter',
        label: 'Filter',
        items: [
          {
            id: 'filter-gaussian-blur',
            label: 'Gaussian Blur...',
            onClick: onGaussianBlur,
          },
        ],
      },
    ];

    // Start with empty Quick Access so assertions are crystal clear
    useWorkspaceStore.setState({ quickAccessItems: [] });

    root = createRoot(dom.container as unknown as Element);
    act(() => {
      root!.render(<QuickAccessPanel handlers={handlers} menuSections={menuSections} />);
    });

    // Open Edit drawer
    const editBtn = dom.container.findByTestId('quick-access-edit-toggle')!;
    act(() => {
      editBtn.click();
    });

    // 1. Add Symmetry Ruler from Menus tab (default tab)
    const drawer = dom.container.findByTestId('quick-access-edit-drawer')!;
    const symMenuBtn = drawer
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('Enable Symmetry Ruler'));
    expect(symMenuBtn).toBeDefined();
    act(() => {
      symMenuBtn!.click();
    });

    // 2. Switch to Panels tab and add Color Wheel
    const panelsTab = dom.container.findByTestId('quick-access-tab-panel')!;
    act(() => {
      panelsTab.click();
    });
    const colorWheelBtn = dom.container
      .findByTestId('quick-access-edit-drawer')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('Color Wheel'));
    expect(colorWheelBtn).toBeDefined();
    act(() => {
      colorWheelBtn!.click();
    });

    // 3. Switch to Tools tab and confirm Gradient & 3D are available
    const toolsTab = dom.container.findByTestId('quick-access-tab-tool')!;
    act(() => {
      toolsTab.click();
    });
    const toolsText = dom.container.findByTestId('quick-access-edit-drawer')!.textContent;
    expect(toolsText).toContain('Gradient');
    expect(toolsText).toContain('Retouch / Blend');
    expect(toolsText).toContain('3D');

    // Close Edit mode
    act(() => {
      dom.container.findByTestId('quick-access-edit-toggle')!.click();
    });

    const pinned = useWorkspaceStore.getState().quickAccessItems;
    expect(pinned).toHaveLength(2);
    expect(pinned[0]).toMatchObject({
      kind: 'menu',
      label: 'Symmetry Ruler',
      menuItemId: 'ruler-symmetry-toggle',
    });
    expect(pinned[1]).toMatchObject({
      kind: 'panel',
      label: 'Color Wheel',
      panelId: 'color',
    });

    // Activate pinned Symmetry Ruler menu item -> invokes menu onClick
    const pinnedSymBtn = dom.container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.getAttribute('title') === 'Symmetry Ruler');
    expect(pinnedSymBtn).toBeDefined();
    act(() => {
      pinnedSymBtn!.click();
    });
    expect(onSymmetryToggle).toHaveBeenCalledTimes(1);

    // Activate pinned Color Wheel panel item -> toggles Color Wheel panel visibility
    const wasColorVisible = listVisiblePanelIds(useWorkspaceStore.getState().layout).has('color');
    const pinnedColorBtn = dom.container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.getAttribute('title') === 'Color Wheel');
    expect(pinnedColorBtn).toBeDefined();
    act(() => {
      pinnedColorBtn!.click();
    });
    const isColorVisibleAfter = listVisiblePanelIds(useWorkspaceStore.getState().layout).has(
      'color'
    );
    expect(isColorVisibleAfter).toBe(!wasColorVisible);

    // Confirm tool selection works for newly added tools (e.g. gradient)
    act(() => {
      workspaceStoreActions.addQuickAccessItem({
        id: 'qa-tool-gradient',
        kind: 'tool',
        label: 'Gradient',
        toolId: 'gradient',
      });
    });
    const gradientBtn = dom.container
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.getAttribute('title') === 'Gradient');
    expect(gradientBtn).toBeDefined();
    act(() => {
      gradientBtn!.click();
    });
    expect(useToolStore.getState().tool).toBe('gradient');
  });
});
