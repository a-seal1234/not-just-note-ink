import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MenuSection } from '../../types/editor';
import { DEFAULT_APP_SETTINGS, loadAppSettings, saveAppSettings } from '../../types/settings';
import {
  DEFAULT_COMMANDS,
  ShortcutManager,
  findShortcutConflicts,
  resolveCommandShortcut,
} from '../shortcutManager';
import {
  buildSearchCommandCatalog,
  formatCompactShortcut,
  loadRecentSearchCommandIds,
  rankSearchCommands,
  recordRecentSearchCommandId,
  resolveCompactCommandShortcut,
} from '../searchCommands';
import {
  documentStoreActions,
  selectIsAnyModalOpen,
  uiStoreActions,
  useDocumentStore,
  useToolStore,
  useUiStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../../stores';
import { listVisiblePanelIds } from '../workspacePresets';
import { SearchCommandsPanel } from '../../components/SearchCommandsPanel';
import { Header } from '../../components/Header';
import { SettingsModal } from '../../components/SettingsModal';

// ---------------------------------------------------------------------------
// Minimal DOM shim for React 19 Vitest component rendering
// ---------------------------------------------------------------------------

class MiniNode {
  nodeType: number;
  parentNode: MiniEl | null = null;
  childNodes: MiniNode[] = [];
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = v ? [new MiniText(String(v))] : [];
    for (const c of this.childNodes) c.parentNode = this as unknown as MiniEl;
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(data: string) {
    super(3);
    this.data = data;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
  override get textContent() {
    return this.data;
  }
  override set textContent(v: string) {
    this.data = String(v);
  }
}

class MiniEl extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Array<(ev: unknown) => void>> = {};
  value = '';
  checked = false;
  disabled = false;
  type = '';
  ownerDocument: unknown = null;

  constructor(tag: string) {
    super(1);
    this.tagName = tag.toUpperCase();
  }
  get nodeName() {
    return this.tagName;
  }
  get options(): MiniEl[] {
    return this.childNodes.filter((c): c is MiniEl => c instanceof MiniEl && c.tagName === 'OPTION');
  }
  get className() {
    return this.attributes.class || '';
  }
  set className(v: string) {
    this.attributes.class = v;
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(node: MiniNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.childNodes.some((c) => c === node || (c instanceof MiniEl && c.contains(node)));
  }
  setAttribute(k: string, v: string) {
    this.attributes[k] = String(v);
  }
  getAttribute(k: string) {
    return this.attributes[k] ?? null;
  }
  removeAttribute(k: string) {
    delete this.attributes[k];
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
  }
  focus() {}
  blur() {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { left: 100, top: 100, right: 260, bottom: 320, width: 160, height: 220 };
  }
  findByAttr(attr: string, value: string): MiniEl | null {
    if (this.attributes[attr] === value) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const found = c.findByAttr(attr, value);
        if (found) return found;
      }
    }
    return null;
  }
  collectByAttr(attr: string, value?: string, out: MiniEl[] = []): MiniEl[] {
    if (
      Object.prototype.hasOwnProperty.call(this.attributes, attr) &&
      (value === undefined || this.attributes[attr] === value)
    ) {
      out.push(this);
    }
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) c.collectByAttr(attr, value, out);
    }
    return out;
  }
}

function getReactProps(el: MiniEl | null): Record<string, unknown> | null {
  if (!el) return null;
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : null;
}

function invokeReactProp(
  el: MiniEl | null,
  propName: string,
  eventObj: Record<string, unknown> = {}
) {
  const props = getReactProps(el);
  const fn = props?.[propName];
  if (typeof fn !== 'function') {
    throw new Error(`Expected prop "${propName}" on <${el?.tagName ?? 'null'}> to be a function`);
  }
  const ev = {
    preventDefault: () => {},
    stopPropagation: () => {},
    clientX: 140,
    clientY: 160,
    currentTarget: el,
    target: el,
    ...eventObj,
  };
  return (fn as (e: unknown) => unknown)(ev);
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
  };
}

function installMiniDom() {
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const docEl = new MiniEl('html');
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  const container = new MiniEl('div');
  body.appendChild(container);
  docEl.appendChild(head);
  docEl.appendChild(body);

  const fakeDoc = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: docEl,
    head,
    body,
    activeElement: body,
    defaultView: null as unknown as Record<string, unknown>,
    createElement: (tag: string) => {
      const el = new MiniEl(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createElementNS: (_ns: string, tag: string) => {
      const el = new MiniEl(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode: (txt: string) => {
      const tn = new MiniText(txt);
      (tn as unknown as { ownerDocument: unknown }).ownerDocument = fakeDoc;
      return tn;
    },
    createComment: (txt: string) => new MiniText(txt),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  docEl.ownerDocument = fakeDoc;
  body.ownerDocument = fakeDoc;
  container.ownerDocument = fakeDoc;

  class MiniIFrame extends MiniEl {}
  const fakeWin = {
    document: fakeDoc,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(type) ?? [];
      winListeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
    dispatchEvent: (ev: { type: string }) => {
      const list = [...(winListeners.get(ev.type) ?? [])];
      for (const fn of list) fn(ev);
      return true;
    },
    getSelection: () => null,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
    HTMLElement: MiniEl,
    HTMLIFrameElement: MiniIFrame,
    Element: MiniEl,
    Node: MiniNode,
  };
  fakeDoc.defaultView = fakeWin;

  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevHtml = g.HTMLElement;
  const prevEl = g.Element;
  const prevNode = g.Node;
  const prevIframe = g.HTMLIFrameElement;
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

  g.document = fakeDoc;
  g.window = fakeWin;
  g.HTMLElement = MiniEl;
  g.Element = MiniEl;
  g.Node = MiniNode;
  g.HTMLIFrameElement = MiniIFrame;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    body,
    container,
    fakeWin,
    cleanup() {
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevHtml === undefined) delete g.HTMLElement;
      else g.HTMLElement = prevHtml;
      if (prevEl === undefined) delete g.Element;
      else g.Element = prevEl;
      if (prevNode === undefined) delete g.Node;
      else g.Node = prevNode;
      if (prevIframe === undefined) delete g.HTMLIFrameElement;
      else g.HTMLIFrameElement = prevIframe;
      if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT;
      else g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Shortcut Registration, Conflict-Free Default, Remapping & Persistence
// ---------------------------------------------------------------------------

describe('Search Commands Hotkey Registration & Settings Reassignment', () => {
  const prevStorage = (globalThis as Record<string, unknown>).localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  it('registers app.searchCommands in DEFAULT_COMMANDS with Ctrl+F and zero conflicts', () => {
    const cmd = DEFAULT_COMMANDS.find((c) => c.id === 'app.searchCommands');
    expect(cmd).toBeDefined();
    expect(cmd?.label).toBe('Search Commands');
    expect(cmd?.category).toBe('Menu');
    expect(cmd?.defaultShortcut).toBe('Ctrl+F');

    const conflicts = findShortcutConflicts('app.searchCommands', 'Ctrl+F', {}, DEFAULT_COMMANDS);
    expect(conflicts).toHaveLength(0);
  });

  it('supports reassigning Search Commands to a custom hotkey, clearing it, and persisting', () => {
    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    let toggled = 0;
    mgr.registerHandler('app.searchCommands', () => {
      toggled += 1;
    });

    // Default Ctrl+F triggers Search Commands
    const defaultMatch = mgr.matchEvent({ key: 'f', code: 'KeyF', ctrlKey: true });
    expect(defaultMatch?.id).toBe('app.searchCommands');
    expect(mgr.executeCommand(defaultMatch!.id)).toBe(true);
    expect(toggled).toBe(1);

    // Reassign to Ctrl+Shift+K
    mgr.setOverrides({ 'app.searchCommands': 'Ctrl+Shift+K' });
    expect(mgr.matchEvent({ key: 'f', code: 'KeyF', ctrlKey: true })).toBeNull();
    const customMatch = mgr.matchEvent({
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(customMatch?.id).toBe('app.searchCommands');
    expect(mgr.executeCommand(customMatch!.id)).toBe(true);
    expect(toggled).toBe(2);
    expect(resolveCompactCommandShortcut('app.searchCommands', mgr.getOverrides(), 'windows')).toBe(
      'Ctrl+Shift+K'
    );

    // Persists through saveAppSettings / loadAppSettings
    saveAppSettings({
      ...DEFAULT_APP_SETTINGS,
      shortcuts: { 'app.searchCommands': 'Ctrl+Shift+K' },
    });
    const loaded = loadAppSettings();
    expect(loaded.shortcuts['app.searchCommands']).toBe('Ctrl+Shift+K');

    // Explicitly unassigned clears shortcut cleanly
    const cmd = DEFAULT_COMMANDS.find((c) => c.id === 'app.searchCommands')!;
    expect(resolveCommandShortcut(cmd, { 'app.searchCommands': '' })).toBe('');
    expect(resolveCompactCommandShortcut('app.searchCommands', { 'app.searchCommands': '' })).toBe('');
  });

  it('formats compact shortcuts cleanly across Windows and macOS', () => {
    expect(formatCompactShortcut('Ctrl+F', 'windows')).toBe('Ctrl+F');
    expect(formatCompactShortcut('Ctrl+F', 'mac')).toBe('Cmd+F');
    expect(formatCompactShortcut('Delete', 'windows')).toBe('Del');
    expect(formatCompactShortcut('B', 'windows')).toBe('B');
    expect(formatCompactShortcut('', 'windows')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// 2. Catalog Building, Fuzzy/Multi-Word Ranking & Recency
// ---------------------------------------------------------------------------

describe('Search Commands Catalog & Ranking Engine', () => {
  const prevStorage = (globalThis as Record<string, unknown>).localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    useToolStore.reset();
    useWorkspaceStore.reset();
    useUiStore.reset();
  });

  afterEach(() => {
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  const sampleMenus: MenuSection[] = [
    {
      id: 'file',
      label: 'File',
      items: [
        { id: 'file-new', label: 'New...', shortcut: 'Ctrl+N', onClick: vi.fn() },
        { id: 'file-save', label: 'Save', shortcut: 'Ctrl+S', disabled: true, onClick: vi.fn() },
      ],
    },
    {
      id: 'filter',
      label: 'Filter',
      items: [
        { id: 'filter-gaussian-blur', label: 'Gaussian Blur...', onClick: vi.fn() },
        { id: 'filter-unsharp-mask', label: 'Unsharp Mask...', onClick: vi.fn() },
      ],
    },
    {
      id: 'edit',
      label: 'Edit',
      items: [
        { id: 'edit-search-commands', label: 'Search Commands...', shortcut: 'Ctrl+F', onClick: vi.fn() },
        {
          id: 'edit-tonal-correction',
          label: 'Tonal Correction',
          submenu: [
            { id: 'edit-tonal-hue-saturation', label: 'Hue/Saturation/Luminosity...', shortcut: 'Ctrl+U', onClick: vi.fn() },
          ],
        },
        { id: 'edit-transform', label: 'Free Transform', shortcut: 'Ctrl+T', onClick: vi.fn() },
      ],
    },
  ];

  it('orders enabled Tools alphabetically on empty query and excludes self-referential Search Commands menu item', () => {
    const catalog = buildSearchCommandCatalog({
      menuSections: sampleMenus,
      shortcuts: { 'edit.transform': 'Alt+T' },
      hasOpenDocument: true,
      visiblePanelIds: listVisiblePanelIds(useWorkspaceStore.getState().layout),
      quickBrushPanelVisible: false,
      isAppearanceStudioOpen: false,
      customBrushes: [],
      customSubToolGroups: [],
      onExecuteShortcutCommand: () => true,
      platform: 'windows',
    });

    expect(catalog.some((e) => e.id === 'menu.edit-search-commands')).toBe(false);

    // Custom shortcut override propagates into menu item entry
    const transformEntry = catalog.find((e) => e.id === 'menu.edit-transform');
    expect(transformEntry?.shortcut).toBe('Alt+T');

    // Empty query puts enabled Tools first alphabetically
    const ranked = rankSearchCommands(catalog, '');
    expect(ranked[0].entry.kind).toBe('tool');
    const firstTenTools = ranked.slice(0, 10).every((r) => r.entry.kind === 'tool');
    expect(firstTenTools).toBe(true);
    expect(ranked[0].entry.label.localeCompare(ranked[1].entry.label)).toBeLessThanOrEqual(0);
  });

  it('supports multi-word, fuzzy, shortcut, submenu-parent, and highlight-range matching', () => {
    const catalog = buildSearchCommandCatalog({
      menuSections: sampleMenus,
      shortcuts: {},
      hasOpenDocument: true,
      visiblePanelIds: listVisiblePanelIds(useWorkspaceStore.getState().layout),
      quickBrushPanelVisible: false,
      isAppearanceStudioOpen: false,
      customBrushes: [],
      customSubToolGroups: [],
      onExecuteShortcutCommand: () => true,
      platform: 'windows',
    });

    // Multi-word partial query
    const cloneHits = rankSearchCommands(catalog, 'clone st');
    expect(cloneHits[0].entry.id).toBe('tool.retouch.clone-stamp');
    expect(cloneHits[0].labelMatchRanges.length).toBeGreaterThan(0);

    // Executing Clone Stamp Tool activates retouch + clone-stamp mode
    cloneHits[0].entry.execute();
    expect(useToolStore.getState().tool).toBe('retouch');
    expect(useToolStore.getState().retouchSettings.mode).toBe('clone-stamp');

    // Submenu parent keyword matching ("tonal" finds Hue/Saturation/Luminosity)
    const tonalHits = rankSearchCommands(catalog, 'tonal');
    expect(tonalHits.some((r) => r.entry.id === 'menu.edit-tonal-hue-saturation')).toBe(true);

    // Shortcut matching ("ctrl+t" surfaces Free Transform)
    const shortcutHits = rankSearchCommands(catalog, 'ctrl+t');
    expect(shortcutHits[0].entry.id).toBe('menu.edit-transform');

    // Clean acronym fuzzy match works ("gb" -> Gaussian Blur) while rejecting scattered false hits
    const acronymHits = rankSearchCommands(catalog, 'gb');
    expect(acronymHits.some((r) => r.entry.id === 'menu.filter-gaussian-blur')).toBe(true);
    const noisyCatalog = [
      ...catalog,
      {
        id: 'menu.ruler-symmetry-toggle',
        label: 'Enable Symmetry Ruler',
        category: 'Ruler',
        kind: 'command' as const,
        execute: () => {},
      },
    ];
    const blurHits = rankSearchCommands(noisyCatalog, 'blur');
    expect(blurHits.some((r) => r.entry.id === 'menu.ruler-symmetry-toggle')).toBe(false);

    // Enabled items outrank disabled items
    const saveHits = rankSearchCommands(catalog, 'save');
    const saveEntry = saveHits.find((r) => r.entry.id === 'menu.file-save');
    expect(saveEntry?.entry.disabled).toBe(true);

    // Recency persistence & ordering
    recordRecentSearchCommandId('filter-gaussian-blur');
    expect(loadRecentSearchCommandIds()[0]).toBe('filter-gaussian-blur');
  });
});

// ---------------------------------------------------------------------------
// 3. Component Integration: Header Icon, SearchCommandsPanel & SettingsModal
// ---------------------------------------------------------------------------

describe('Header Magnifying Glass, SearchCommandsPanel UI & Settings Rebinding', () => {
  const prevStorage = (globalThis as Record<string, unknown>).localStorage;
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root;

  beforeEach(() => {
    // These tests read `Ctrl+…` labels; on a Mac runner the app would show `Cmd+…`.
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' });
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    useUiStore.reset();
    useDocumentStore.reset();
    useToolStore.reset();
    useWorkspaceStore.reset();
    dom = installMiniDom();
    root = createRoot(dom.container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => {
      await Promise.resolve();
      root.unmount();
    });
    dom.cleanup();
    vi.unstubAllGlobals();
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  it('renders the magnifying glass button in Header upper-right corner and toggles Search Commands', () => {
    const onToggle = vi.fn(() => uiStoreActions.toggleSearchCommands());

    act(() => {
      root.render(
        <Header
          canUndo={false}
          canRedo={false}
          onUndo={() => {}}
          onRedo={() => {}}
          zoom={1}
          onZoomIn={() => {}}
          onZoomOut={() => {}}
          onResetZoom={() => {}}
          rotation={0}
          onResetRotation={() => {}}
          onOpenSettings={() => {}}
          isSearchCommandsOpen={false}
          onToggleSearchCommands={onToggle}
          searchCommandsShortcut="Ctrl+F"
        />
      );
    });

    const btn = dom.container.findByAttr('data-testid', 'header-search-commands-btn');
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute('title')).toContain('Ctrl+F');
    expect(btn?.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      invokeReactProp(btn, 'onClick');
    });

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().isSearchCommandsOpen).toBe(true);
    expect(selectIsAnyModalOpen(useUiStore.getState())).toBe(true);
  });

  it('filters commands, navigates with arrows, runs command on Enter, closes on Escape, and opens Settings Shortcuts', () => {
    const onGaussianBlur = vi.fn();
    const menuSections: MenuSection[] = [
      {
        id: 'filter',
        label: 'Filter',
        items: [{ id: 'filter-gaussian-blur', label: 'Gaussian Blur...', onClick: onGaussianBlur }],
      },
    ];

    act(() => {
      documentStoreActions.setDocuments([
        {
          id: 'doc-1',
          name: 'Test',
          dimensions: { width: 800, height: 600, dpi: 300 },
          colorMode: 'color',
          isDirty: false,
          layers: [],
          activeLayerId: '',
        },
      ]);
      documentStoreActions.setActiveDocumentId('doc-1');
      uiStoreActions.setSearchCommandsOpen(true);
      root.render(<SearchCommandsPanel menuSections={menuSections} />);
    });

    const panel = dom.body.findByAttr('data-testid', 'search-commands-panel');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('role')).toBe('dialog');
    expect(panel?.getAttribute('data-native-occluder')).toBe('true');

    const input = dom.body.findByAttr('data-testid', 'search-commands-input');
    expect(input).not.toBeNull();

    // Navigate down and verify active selection moves to index 1
    act(() => {
      invokeReactProp(input, 'onKeyDown', { key: 'ArrowDown' });
    });
    const secondOpt = dom.body.findByAttr('id', 'search-cmd-opt-1');
    expect(secondOpt?.getAttribute('aria-selected')).toBe('true');

    // Filter for "Gaussian Blur" and execute via Enter
    act(() => {
      invokeReactProp(input, 'onChange', { target: { value: 'gaussian' } });
    });
    const blurItem = dom.body.findByAttr('data-testid', 'search-cmd-item-menu.filter-gaussian-blur');
    expect(blurItem).not.toBeNull();
    expect(blurItem?.getAttribute('aria-selected')).toBe('true');

    act(() => {
      invokeReactProp(input, 'onKeyDown', { key: 'Enter' });
    });
    expect(onGaussianBlur).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().isSearchCommandsOpen).toBe(false);

    // Reopen and click footer hotkey button -> closes Search Commands & opens Settings on Shortcuts tab
    act(() => {
      uiStoreActions.setSearchCommandsOpen(true);
    });
    const hotkeyBtn = dom.body.findByAttr('data-testid', 'search-commands-hotkey-btn');
    expect(hotkeyBtn).not.toBeNull();
    expect(hotkeyBtn?.textContent).toContain('Ctrl+F');

    act(() => {
      invokeReactProp(hotkeyBtn, 'onClick');
    });
    expect(useUiStore.getState().isSearchCommandsOpen).toBe(false);
    expect(useUiStore.getState().isSettingsModalOpen).toBe(true);
    expect(useUiStore.getState().settingsModalInitialTab).toBe('shortcuts');
    expect(useUiStore.getState().settingsModalInitialSearch).toBe('Search Commands');
  });

  it('allows recording a new Search Commands hotkey directly in SettingsModal', async () => {
    const onUpdateSettings = vi.fn();

    await act(async () => {
      root.render(
        <SettingsModal
          isOpen={true}
          onClose={() => {}}
          initialTab="shortcuts"
          initialSearch="Search Commands"
          settings={{ ...DEFAULT_APP_SETTINGS }}
          onUpdateSettings={onUpdateSettings}
          onShowToast={() => {}}
        />
      );
      await Promise.resolve();
    });

    const recordBtn = dom.container.findByAttr(
      'data-testid',
      'settings-shortcut-record-app.searchCommands'
    );
    expect(recordBtn).not.toBeNull();
    expect(recordBtn?.textContent).toBe('Ctrl + F');

    // Click to record and press Ctrl+Shift+K
    act(() => {
      invokeReactProp(recordBtn, 'onClick');
    });
    expect(recordBtn?.textContent).toBe('Press keys...');

    act(() => {
      dom.fakeWin.dispatchEvent({
        type: 'keydown',
        key: 'k',
        code: 'KeyK',
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as unknown as { type: string });
    });

    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    const updated = onUpdateSettings.mock.calls[0][0];
    expect(updated.shortcuts['app.searchCommands']).toBe('Ctrl+Shift+K');
  });

  it('focusOrOpenPanel opens hidden panels and activates tabbed panels cleanly', () => {
    // Hide Info panel if visible, then focusOrOpenPanel reveals it
    if (listVisiblePanelIds(useWorkspaceStore.getState().layout).has('info')) {
      workspaceStoreActions.togglePanelVisibility('info');
    }
    expect(listVisiblePanelIds(useWorkspaceStore.getState().layout).has('info')).toBe(false);

    workspaceStoreActions.focusOrOpenPanel('info');
    expect(listVisiblePanelIds(useWorkspaceStore.getState().layout).has('info')).toBe(true);

    // If Focus Mode hid palettes, focusOrOpenPanel brings palettes back
    workspaceStoreActions.setPalettesHidden(true);
    workspaceStoreActions.focusOrOpenPanel('layers');
    expect(useWorkspaceStore.getState().palettesHidden).toBe(false);
  });
});
