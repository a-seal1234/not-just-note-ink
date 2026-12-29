import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CspBrush } from '../../types/editor';
import { DEFAULT_APP_SETTINGS } from '../../types/settings';
import {
  DEFAULT_COMMANDS,
  SPRING_LOADED_HOLD_MS,
  ShortcutManager,
  SpringLoadedSubToolController,
  buildSubToolShortcutCommands,
  findShortcutConflicts,
  formatShortcutFromEvent,
  formatShortcutLabel,
  getSubToolCommandId,
  getSubToolGroupCommandId,
  matchesKeyboardEvent,
  normalizeShortcut,
  parseShortcut,
} from '../shortcutManager';
import {
  getOrderedSubToolIdsForTab,
  loadSubToolGroupsState,
  sanitizeSubToolGroupsState,
} from '../subToolGroups';
import {
  activateSubToolGroup,
  activateSubToolPreset,
  stepMainTool,
  stepSubTool,
  stepSubToolGroup,
} from '../subToolNavigation';
import {
  dispatchNativeOsHotkeyForTest,
  extractNativeOsHotkeyBindings,
} from '../nativeOsHotkeys';
import {
  getCachedCustomBrushes,
  getDeletedBuiltinBrushIds,
  resetBrushStorageCache,
  restoreAllBuiltinBrushes,
  saveCustomBrush,
} from '../brushStorage';
import * as inkbBrushFormat from '../inkbBrushFormat';
import {
  subToolGroupStoreActions,
  toolStoreActions,
  uiStoreActions,
  useSubToolGroupStore,
  useToolStore,
  useUiStore,
} from '../../stores';
import { SubToolList } from '../../components/SubToolList';
import { GlobalShortcutListener } from '../../components/GlobalShortcutListener';
import { SettingsModal } from '../../components/SettingsModal';
import { SubToolShortcutModal } from '../../components/SubToolShortcutModal';

// ---------------------------------------------------------------------------
// Minimal DOM shim (matches quickBrushPanel.test.tsx pattern for React 19)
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
  querySelectorAll(selector: string): MiniEl[] {
    const eqMatch = /^\[([^=\]]+)="([^"]+)"\]$/.exec(selector.trim());
    if (eqMatch) {
      return this.collectByAttr(eqMatch[1], eqMatch[2]);
    }
    const bareMatch = /^\[([^=\]]+)\]$/.exec(selector.trim());
    if (bareMatch) {
      return this.collectByAttr(bareMatch[1]);
    }
    return [];
  }
  querySelector(selector: string): MiniEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): MiniEl | null {
    const tags = selector
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    let cur: MiniEl | null = this;
    while (cur) {
      if (tags.includes(cur.tagName)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
}

function getReactProps(el: MiniEl | null): Record<string, unknown> | null {
  if (!el) return null;
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : null;
}

function invokeReactProp(el: MiniEl | null, propName: string, eventObj: Record<string, unknown> = {}) {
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
    createTextNode: (t: string) => {
      const tn = new MiniText(t);
      (tn as unknown as { ownerDocument: unknown }).ownerDocument = fakeDoc;
      return tn;
    },
    createComment: (t: string) => new MiniText(t),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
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
    container,
    body,
    window: fakeWin,
    dispatchKeyDown: (ev: Partial<KeyboardEvent>) => {
      const full = {
        type: 'keydown',
        key: '',
        code: '',
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        repeat: false,
        target: body,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...ev,
      };
      fakeWin.dispatchEvent(full);
      return full;
    },
    dispatchKeyUp: (ev: Partial<KeyboardEvent>) => {
      const full = {
        type: 'keyup',
        key: '',
        code: '',
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        repeat: false,
        target: body,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...ev,
      };
      fakeWin.dispatchEvent(full);
      return full;
    },
    cleanup: () => {
      g.document = prevDoc;
      g.window = prevWin;
      g.HTMLElement = prevHtml;
      g.Element = prevEl;
      g.Node = prevNode;
      g.HTMLIFrameElement = prevIframe;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    },
  };
}

function createSampleCustomBrush(id: string, name: string): CspBrush {
  return {
    id,
    name,
    size: 14,
    minSizeFactor: 0.1,
    flow: 1,
    opacity: 1,
    spacing: 0.05,
    hardness: 1,
    thickness: 1,
    antiAlias: 2,
    stabilization: 8,
    angle: 0,
    smoothing: true,
    usePressure: true,
    importedAt: 1700000000000,
  };
}

function installLocalStorage() {
  const storage: Record<string, string> = {};
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return Object.keys(storage).length;
    },
    key: (i: number) => Object.keys(storage)[i] ?? null,
    getItem: (k: string) => storage[k] ?? null,
    setItem: (k: string, v: string) => {
      storage[k] = String(v);
    },
    removeItem: (k: string) => {
      delete storage[k];
    },
    clear: () => {
      for (const k of Object.keys(storage)) delete storage[k];
    },
  };
  return storage;
}

describe('OS / Windows Key General Hotkey Support', () => {
  it('parses, normalizes, formats, and captures OS/Win/Meta key combinations independently from Ctrl', () => {
    expect(normalizeShortcut('Win + Q')).toBe('OS+Q');
    expect(normalizeShortcut('windows + shift + 1')).toBe('OS+Shift+1');
    expect(normalizeShortcut('Meta + Alt + Z')).toBe('OS+Alt+Z');
    expect(normalizeShortcut('super + [')).toBe('OS+[');
    expect(normalizeShortcut('Ctrl + Win + S')).toBe('Ctrl+OS+S');
    expect(normalizeShortcut('OS')).toBe('');
    expect(normalizeShortcut('Win')).toBe('');

    const parsed = parseShortcut('Ctrl+Win+Shift+2');
    expect(parsed).toMatchObject({
      ctrl: true,
      meta: true,
      shift: true,
      alt: false,
      key: '2',
      code: 'Digit2',
    });

    // Platform-specific display labels
    expect(formatShortcutLabel('OS+Q', 'windows')).toBe('Win + Q');
    expect(formatShortcutLabel('OS+Q', 'mac')).toBe('Cmd + Q');
    expect(formatShortcutLabel('OS+Q', 'linux')).toBe('OS + Q');
    expect(formatShortcutLabel('Ctrl+OS+Shift+E', 'windows')).toBe('Ctrl + Win + Shift + E');

    // Live KeyboardEvent recording distinguishes metaKey from ctrlKey and ignores bare Meta/OS
    expect(formatShortcutFromEvent({ key: 'Meta', code: 'MetaLeft', metaKey: true })).toBeNull();
    expect(formatShortcutFromEvent({ key: 'OS', code: 'OSLeft', metaKey: true })).toBeNull();
    expect(formatShortcutFromEvent({ key: 'q', code: 'KeyQ', metaKey: true })).toBe('OS+Q');
    expect(
      formatShortcutFromEvent({ key: 'q', code: 'KeyQ', ctrlKey: true, metaKey: true })
    ).toBe('Ctrl+OS+Q');
  });

  it('strictly separates Ctrl vs OS/Win matching on Windows/Linux while supporting macOS Cmd fallback', () => {
    expect(matchesKeyboardEvent({ key: 'z', code: 'KeyZ', metaKey: true }, 'OS+Z')).toBe(true);
    expect(matchesKeyboardEvent({ key: 'z', code: 'KeyZ', metaKey: true }, 'Ctrl+Z')).toBe(false);
    expect(matchesKeyboardEvent({ key: 'z', code: 'KeyZ', ctrlKey: true }, 'OS+Z')).toBe(false);
    expect(
      matchesKeyboardEvent({ key: 'z', code: 'KeyZ', ctrlKey: true, metaKey: true }, 'Ctrl+OS+Z')
    ).toBe(true);
    expect(
      matchesKeyboardEvent({ key: 'z', code: 'KeyZ', ctrlKey: true, metaKey: true }, 'OS+Z')
    ).toBe(false);

    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    mgr.setOverrides({ 'edit.redo': 'OS+Z' });

    // On Windows: Ctrl+Z -> Undo, Win+Z -> Redo
    expect(
      mgr.matchEvent({ key: 'z', code: 'KeyZ', ctrlKey: true, metaKey: false }, undefined, 'windows')?.id
    ).toBe('edit.undo');
    expect(
      mgr.matchEvent({ key: 'z', code: 'KeyZ', ctrlKey: false, metaKey: true }, undefined, 'windows')?.id
    ).toBe('edit.redo');

    // On macOS: explicit OS+Z wins over fallback, while unbound OS+S still falls back to Ctrl+S Save
    expect(
      mgr.matchEvent({ key: 'z', code: 'KeyZ', ctrlKey: false, metaKey: true }, undefined, 'mac')?.id
    ).toBe('edit.redo');
    expect(
      mgr.matchEvent({ key: 's', code: 'KeyS', ctrlKey: false, metaKey: true }, undefined, 'mac')?.id
    ).toBe('file.save');
  });

  it('extracts native OS-key bindings (including numpad alt codes) across all categories', () => {
    const bindings = extractNativeOsHotkeyBindings(DEFAULT_COMMANDS, {
      'edit.undo': 'Win+Z',
      'view.zoomActualSize': 'OS+1',
      'tool.brush': 'Ctrl+Win+B',
      'tool.eraser': 'E', // non-OS, must not be extracted
    });

    expect(bindings).toContainEqual({ code: 'KeyZ', ctrl: false, shift: false, alt: false });
    expect(bindings).toContainEqual({ code: 'Digit1', ctrl: false, shift: false, alt: false });
    expect(bindings).toContainEqual({ code: 'Numpad1', ctrl: false, shift: false, alt: false });
    expect(bindings).toContainEqual({ code: 'KeyB', ctrl: true, shift: false, alt: false });
    expect(bindings.some((b) => b.code === 'KeyE')).toBe(false);
  });
});

describe('Custom SubTool Groups (CSP-style) & Instrument Navigation', () => {
  beforeEach(() => {
    installLocalStorage();
    resetBrushStorageCache();
    subToolGroupStoreActions.resetAllGroups();
    toolStoreActions.selectTool('brush');
    activateSubToolPreset('g-pen', []);
  });

  it('creates, renames, reorders, moves brushes between, and deletes custom groups with persistence', () => {
    const inking = subToolGroupStoreActions.createGroup({
      name: 'Lineart',
      color: '#818cf8',
      initialBrushIds: ['g-pen', 'real-g-pen'],
    });
    const painting = subToolGroupStoreActions.createGroup({
      name: 'Painting',
      color: '#34d399',
      initialBrushIds: ['alla-prima-portrait-flat'],
    });

    expect(useSubToolGroupStore.getState().groups.map((g) => g.name)).toEqual([
      'Lineart',
      'Painting',
    ]);

    // Moving a brush from Lineart -> Painting removes it from Lineart (CSP single-group ownership)
    subToolGroupStoreActions.moveBrushToGroup('real-g-pen', painting.id);
    const afterMove = useSubToolGroupStore.getState().groups;
    expect(afterMove.find((g) => g.id === inking.id)?.brushIds).toEqual(['g-pen']);
    expect(afterMove.find((g) => g.id === painting.id)?.brushIds).toEqual([
      'alla-prima-portrait-flat',
      'real-g-pen',
    ]);

    // Reorder brushes within Painting
    subToolGroupStoreActions.reorderBrushInGroup(painting.id, 'real-g-pen', 'alla-prima-portrait-flat');
    expect(
      useSubToolGroupStore.getState().groups.find((g) => g.id === painting.id)?.brushIds
    ).toEqual(['real-g-pen', 'alla-prima-portrait-flat']);

    // Rename & reorder groups
    subToolGroupStoreActions.renameGroup(inking.id, 'Manga Inks');
    subToolGroupStoreActions.reorderGroup(painting.id, inking.id);
    expect(useSubToolGroupStore.getState().groups.map((g) => g.name)).toEqual([
      'Painting',
      'Manga Inks',
    ]);

    // Persisted reload preserves custom groups, order, and activeTab
    const reloaded = loadSubToolGroupsState();
    expect(reloaded.groups.map((g) => g.name)).toEqual(['Painting', 'Manga Inks']);
    expect(reloaded.groups[0].brushIds).toEqual(['real-g-pen', 'alla-prima-portrait-flat']);

    // Sanitizer rejects invalid entries and deduplicates claimed brushes across groups
    const sanitized = sanitizeSubToolGroupsState({
      groups: [
        { id: 'all', name: 'Reserved', brushIds: ['g-pen'] },
        { id: 'g1', name: 'First', brushIds: ['g-pen', 'g-pen'] },
        { id: 'g2', name: 'Second', brushIds: ['g-pen', 'dot-pen'] },
      ],
      activeTab: 'nonexistent',
    });
    expect(sanitized.groups).toHaveLength(2);
    expect(sanitized.groups[0].brushIds).toEqual(['g-pen']);
    expect(sanitized.groups[1].brushIds).toEqual(['dot-pen']);
    expect(sanitized.activeTab).toBe('all');

    // Legacy 'texture-fx' tab/overrides and removed built-in IDs normalize safely to 'brush' / surviving presets
    const sanitizedLegacyFx = sanitizeSubToolGroupsState({
      groups: [
        {
          id: 'g-fx',
          name: 'Legacy FX',
          brushIds: ['organic-sponge-stipple', 'linen-dry-scumble'],
        },
      ],
      activeTab: 'texture-fx',
      brushGroupOverrides: {
        'inkb-legacy-fx': 'texture-fx',
      },
      builtinGroupOrders: {
        'texture-fx': ['inkb-legacy-fx'],
      },
    });
    expect(sanitizedLegacyFx.activeTab).toBe('brush');
    expect(sanitizedLegacyFx.brushGroupOverrides).toEqual({ 'inkb-legacy-fx': 'brush' });
    expect(sanitizedLegacyFx.builtinGroupOrders).toEqual({});
    expect(sanitizedLegacyFx.groups[0].brushIds).toEqual([
      'toned-chalk-scumble',
      'alla-prima-portrait-flat',
    ]);

    // Deleting custom group returns its brushes safely back to default built-in sections
    subToolGroupStoreActions.deleteGroup(painting.id);
    const penIds = getOrderedSubToolIdsForTab(
      'pen',
      useSubToolGroupStore.getState().groups,
      [],
      useSubToolGroupStore.getState().brushGroupOverrides,
      useSubToolGroupStore.getState().builtinGroupOrders
    );
    expect(penIds).toContain('real-g-pen');
    expect(penIds).not.toContain('g-pen'); // still owned by Manga Inks
  });

  it('moves brushes freely between built-in groups, reorders within them, and persists across reload', () => {
    const importedBrush = createSampleCustomBrush('inkb-imported-1', 'Imported Pen');

    // Move built-in 'real-g-pen' and 'g-pen' from Pen -> Sketch
    expect(subToolGroupStoreActions.moveBrushToGroup('real-g-pen', 'sketch')).toBe(true);
    expect(subToolGroupStoreActions.moveBrushToGroup('g-pen', 'sketch')).toBe(true);
    // Move imported brush from Imported -> Pen
    expect(subToolGroupStoreActions.moveBrushToGroup(importedBrush.id, 'pen')).toBe(true);

    const st = useSubToolGroupStore.getState();
    const penIds = getOrderedSubToolIdsForTab(
      'pen',
      st.groups,
      [importedBrush],
      st.brushGroupOverrides,
      st.builtinGroupOrders
    );
    const sketchIds = getOrderedSubToolIdsForTab(
      'sketch',
      st.groups,
      [importedBrush],
      st.brushGroupOverrides,
      st.builtinGroupOrders
    );
    expect(penIds).not.toContain('g-pen');
    expect(penIds).toContain(importedBrush.id);
    expect(sketchIds).toContain('g-pen');
    expect(sketchIds).toContain('real-g-pen');

    // Reorder 'g-pen' right before 'real-g-pen' inside Sketch
    subToolGroupStoreActions.reorderBrushInGroup(
      'sketch',
      'g-pen',
      'real-g-pen',
      'before',
      sketchIds
    );
    const reloaded = loadSubToolGroupsState();
    const sketchAfter = getOrderedSubToolIdsForTab(
      'sketch',
      reloaded.groups,
      [importedBrush],
      reloaded.brushGroupOverrides,
      reloaded.builtinGroupOrders
    );
    expect(sketchAfter[0]).toBe('g-pen');
    expect(sketchAfter[1]).toBe('real-g-pen');

    // Resetting 'g-pen' returns it to its factory Pen group
    subToolGroupStoreActions.removeBrushFromAllGroups('g-pen');
    const stReset = useSubToolGroupStore.getState();
    expect(
      getOrderedSubToolIdsForTab(
        'pen',
        stReset.groups,
        [importedBrush],
        stReset.brushGroupOverrides,
        stReset.builtinGroupOrders
      )
    ).toContain('g-pen');
  });

  it('cycles previous & next sub tools inside active custom group, main instruments, and sub tool groups', () => {
    const customInk = createSampleCustomBrush('inkb-hero-ink', 'Hero Ink');
    const customGroup = subToolGroupStoreActions.createGroup({
      name: 'My Ink Kit',
      initialBrushIds: ['g-pen', customInk.id, 'calligraphy'],
      selectTab: true,
    });

    activateSubToolPreset('g-pen', [customInk]);
    expect(useToolStore.getState().activePresetId).toBe('g-pen');

    // Next subtool -> customInk -> calligraphy -> wraps to g-pen
    expect(stepSubTool(1, [customInk])?.presetId).toBe(customInk.id);
    expect(useToolStore.getState().activePresetId).toBe(customInk.id);

    expect(stepSubTool(1, [customInk])?.presetId).toBe('calligraphy');
    expect(stepSubTool(1, [customInk])?.presetId).toBe('g-pen');

    // Previous subtool wraps backward to calligraphy
    expect(stepSubTool(-1, [customInk])?.presetId).toBe('calligraphy');

    // Main instrument cycling (Next & Previous Tool)
    toolStoreActions.selectTool('brush');
    expect(stepMainTool(1, false).tool).toBe('decoration');
    expect(stepMainTool(1, false).tool).toBe('eraser');
    expect(stepMainTool(1, false).tool).toBe('pipette');
    expect(stepMainTool(-1, false).tool).toBe('eraser');
    expect(stepMainTool(-1, false).tool).toBe('decoration');
    expect(stepMainTool(-1, false).tool).toBe('brush');
    // Wrap backward from brush without open doc skips '3d' and lands on 'frame'
    expect(stepMainTool(-1, false).tool).toBe('frame');
    // With open doc, '3d' is included
    expect(stepMainTool(1, true).tool).toBe('3d');

    // SubTool Group cycling & direct activation restores custom group's last active brush
    subToolGroupStoreActions.setActiveTab(customGroup.id);
    activateSubToolPreset(customInk.id, [customInk]);
    const nextGrp = stepSubToolGroup(1, [customInk]);
    expect(nextGrp?.groupId).toBe('pen');
    const backGrp = stepSubToolGroup(-1, [customInk]);
    expect(backGrp?.groupId).toBe(customGroup.id);
    expect(useToolStore.getState().activePresetId).toBe(customInk.id);

    const directOpen = activateSubToolGroup(customGroup.id, [customInk]);
    expect(directOpen?.groupName).toBe('My Ink Kit');
    expect(directOpen?.activatedBrushName).toBe('Hero Ink');
  });

  it('builds dynamic subtool & group commands, detects conflicts, and supports spring-loaded subtool holds', () => {
    const customBrush = createSampleCustomBrush('inkb-manga-pen', 'Manga Fineliner');
    const group = subToolGroupStoreActions.createGroup({
      name: 'Inking',
      initialBrushIds: [customBrush.id],
    });

    const dynamic = buildSubToolShortcutCommands([customBrush], [group]);
    const brushCmdId = getSubToolCommandId(customBrush.id);
    const groupCmdId = getSubToolGroupCommandId(group.id);

    expect(dynamic.find((c) => c.id === brushCmdId)?.label).toBe('Manga Fineliner');
    expect(dynamic.find((c) => c.id === groupCmdId)?.label).toBe('Group: Inking');

    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    mgr.setDynamicCommands(dynamic);
    mgr.setOverrides({
      [brushCmdId]: 'OS+1',
      [groupCmdId]: 'OS+Shift+1',
    });

    expect(
      mgr.matchEvent({ key: '1', code: 'Digit1', metaKey: true }, undefined, 'windows')?.id
    ).toBe(brushCmdId);
    expect(
      mgr.matchEvent(
        { key: '1', code: 'Digit1', metaKey: true, shiftKey: true },
        undefined,
        'windows'
      )?.id
    ).toBe(groupCmdId);

    // Conflict detection works across static + dynamic commands
    const conflictsWithBrush = findShortcutConflicts(
      'tool.eraser',
      'OS+1',
      { [brushCmdId]: 'OS+1' },
      mgr.getCommands()
    );
    expect(conflictsWithBrush.map((c) => c.id)).toEqual([brushCmdId]);

    // Spring-loaded subtool hold: tap keeps subtool, hold > 250ms reverts to previous tool+preset
    let clock = 1000;
    const subSpring = new SpringLoadedSubToolController(SPRING_LOADED_HOLD_MS, () => clock);
    expect(subSpring.handleSubToolKeyDown('Digit1', customBrush.id, 'brush', 'g-pen')).toBe(true);
    clock += 100;
    expect(subSpring.handleKeyUp('Digit1', 'brush', customBrush.id)).toBeNull(); // tap stays

    expect(subSpring.handleSubToolKeyDown('Digit1', customBrush.id, 'eraser', 'g-pen')).toBe(true);
    clock += 300;
    expect(subSpring.handleKeyUp('Digit1', 'brush', customBrush.id)).toEqual({
      tool: 'eraser',
      presetId: 'g-pen',
    });
  });
});

describe('UI & GlobalShortcutListener Integration for Custom Groups, SubTool Shortcuts & OS Key', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;
  const customBrush = createSampleCustomBrush('inkb-custom-ink', 'Custom Studio Ink');

  beforeEach(async () => {
    // These tests check the Windows labels ("Win + 1"). Node's navigator.platform follows the
    // host OS, so pin it to Windows instead of reading the CI runner's OS.
    vi.spyOn(globalThis.navigator, 'platform', 'get').mockReturnValue('Win32');
    installLocalStorage();
    dom = installMiniDom();
    resetBrushStorageCache();
    subToolGroupStoreActions.resetAllGroups();
    uiStoreActions.updateAppSettings({ ...DEFAULT_APP_SETTINGS, shortcuts: {} });
    await saveCustomBrush(customBrush);
    toolStoreActions.selectTool('brush');
    activateSubToolPreset('g-pen', [customBrush]);
  });

  afterEach(async () => {
    await act(async () => {
      await Promise.resolve();
    });
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    dom.cleanup();
    vi.restoreAllMocks();
  });

  it('creates custom groups, assigns brushes, and binds OS-key subtool shortcuts inline in SubToolList', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });

    // 1. Click "+ Create SubTool Group" button and create "My Inks"
    const createBtn = dom.container.findByAttr('data-testid', 'subtool-create-group-btn');
    act(() => {
      invokeReactProp(createBtn, 'onClick');
    });
    const nameInput = dom.container.findByAttr('data-testid', 'subtool-create-group-input');
    expect(nameInput).not.toBeNull();
    act(() => {
      invokeReactProp(nameInput, 'onChange', { target: { value: 'My Inks' } });
    });
    const confirmBtn = dom.container.findByAttr('data-testid', 'subtool-create-group-confirm');
    act(() => {
      invokeReactProp(confirmBtn, 'onClick');
    });

    const groups = useSubToolGroupStore.getState().groups;
    expect(groups).toHaveLength(1);
    expect(groups[0].name).toBe('My Inks');
    const groupId = groups[0].id;

    // 2. Open inline brush picker for "My Inks" and assign customBrush
    const addBrushesBtn = dom.container.findByAttr(
      'data-testid',
      `subtool-group-add-brushes-btn-${groupId}`
    );
    act(() => {
      invokeReactProp(addBrushesBtn, 'onClick');
    });
    const pickCustomBtn = dom.container.findByAttr(
      'data-testid',
      `subtool-group-pick-${groupId}-${customBrush.id}`
    );
    act(() => {
      invokeReactProp(pickCustomBtn, 'onClick');
    });
    expect(useSubToolGroupStore.getState().groups[0].brushIds).toEqual([customBrush.id]);

    // 3. Open context menu on customBrush row -> Set Shortcut... -> bind Win+1 (OS+1)
    const menuBtn = dom.container.findByAttr('data-testid', `subtool-menu-btn-${customBrush.id}`);
    act(() => {
      invokeReactProp(menuBtn, 'onClick');
    });
    const setShortcutBtn = dom.body.findByAttr('data-testid', 'subtool-ctx-set-shortcut');
    expect(setShortcutBtn).not.toBeNull();
    act(() => {
      invokeReactProp(setShortcutBtn, 'onClick');
    });

    // Toggle "+ Win Key" inside SubToolShortcutModal and press Digit1
    const osToggle = dom.body.findByAttr('data-testid', 'subtool-shortcut-os-toggle');
    expect(osToggle).not.toBeNull();
    act(() => {
      invokeReactProp(osToggle, 'onClick');
    });
    act(() => {
      dom.dispatchKeyDown({ key: '1', code: 'Digit1' });
    });

    expect(useUiStore.getState().appSettings.shortcuts[getSubToolCommandId(customBrush.id)]).toBe(
      'OS+1'
    );
    // Shortcut badge now renders on the subtool row
    const badge = dom.container.findByAttr(
      'data-testid',
      `subtool-shortcut-badge-${customBrush.id}`
    );
    expect(badge?.textContent).toBe('Win + 1');
  });

  it.each(['stroke', 'compact', 'grid', 'tips'] as const)(
    'offers delete only in the brush menu, not on the brush itself (%s view)',
    async (brushListStyle) => {
      uiStoreActions.updateAppSettings({
        ...DEFAULT_APP_SETTINGS,
        shortcuts: {},
        appearance: { ...DEFAULT_APP_SETTINGS.appearance, brushListStyle },
      });
      act(() => {
        root = createRoot(dom.container as unknown as Element);
        root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
      });

      const row = dom.container.findByAttr('data-testid', `subtool-row-${customBrush.id}`)!;
      expect(row.getAttribute('data-brush-view')).toBe(brushListStyle);
      const buttons = row
        .collectByAttr('type', 'button')
        .map((b) => b.getAttribute('data-testid'));
      expect(buttons).toEqual([
        `subtool-quick-pin-${customBrush.id}`,
        `subtool-menu-btn-${customBrush.id}`,
      ]);

      // The menu still deletes, after a confirmation
      act(() => {
        invokeReactProp(row, 'onContextMenu', { clientX: 10, clientY: 10 });
      });
      const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(false);
      await act(async () => {
        invokeReactProp(dom.body.findByAttr('data-testid', 'subtool-ctx-delete-brush'), 'onClick');
      });
      expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Delete Brush' }));
    }
  );

  describe('deleting many brushes at once', () => {
    const packBrush = createSampleCustomBrush('inkb-pack-1', 'Pack Brush');
    const brushes = [customBrush, packBrush];
    const setCustomBrushes = vi.fn();
    const click = async (testId: string) => {
      await act(async () => {
        invokeReactProp(dom.body.findByAttr('data-testid', testId), 'onClick', {
          clientX: 10,
          clientY: 10,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const cachedIds = () => getCachedCustomBrushes().map((b) => b.id);
    let groupId = '';

    beforeEach(async () => {
      setCustomBrushes.mockClear();
      await saveCustomBrush(packBrush);
      groupId = subToolGroupStoreActions.createGroup({
        name: 'Pack',
        initialBrushIds: [packBrush.id, 'g-pen'],
      }).id;
      uiStoreActions.updateAppSettings({
        ...DEFAULT_APP_SETTINGS,
        shortcuts: { [getSubToolCommandId(packBrush.id)]: 'Alt+7' },
      });
    });

    const render = () =>
      act(() => {
        root = createRoot(dom.container as unknown as Element);
        root.render(<SubToolList customBrushes={brushes} setCustomBrushes={setCustomBrushes} />);
      });

    it('deletes a group together with its brushes after one confirmation', async () => {
      activateSubToolPreset(packBrush.id, brushes);
      render();
      const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(true);
      await click(`subtool-group-menu-btn-${groupId}`);
      await click('subtool-grp-ctx-delete-with-brushes');

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(useSubToolGroupStore.getState().groups).toEqual([]);
      expect(cachedIds()).toEqual([customBrush.id]);
      expect(setCustomBrushes).toHaveBeenLastCalledWith([customBrush]);
      expect(useUiStore.getState().appSettings.shortcuts).toEqual({});
      expect(useToolStore.getState().activePresetId).not.toBe(packBrush.id);
    });

    it('deletes the picked brushes together and can stop asking', async () => {
      subToolGroupStoreActions.setActiveTab('all');
      render();
      const pick = (id: string, keys: Record<string, boolean>) =>
        act(() => {
          invokeReactProp(dom.body.findByAttr('data-testid', `subtool-row-${id}`), 'onClick', keys);
        });
      const isPicked = (id: string) =>
        dom.body.findByAttr('data-testid', `subtool-picked-${id}`) !== null;

      pick(packBrush.id, { ctrlKey: true });
      pick('g-pen', { shiftKey: true });
      pick(customBrush.id, {});
      expect([packBrush.id, 'g-pen', customBrush.id].map(isPicked)).toEqual([true, true, true]);
      pick(customBrush.id, {});
      expect(isPicked(customBrush.id)).toBe(false);

      await click('subtool-picked-delete');
      expect(useUiStore.getState().appDialog).toMatchObject({ isOpen: true, offerSkip: true });
      expect(cachedIds()).toHaveLength(2);
      await act(async () => {
        uiStoreActions.setAppDialogSkipChoice('always');
        uiStoreActions.resolveAppDialog(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(cachedIds()).toEqual([customBrush.id]);
      expect(getDeletedBuiltinBrushIds()).toEqual(['g-pen']);
      expect(dom.body.findByAttr('data-testid', 'subtool-picked-bar') === null).toBe(true);
      expect(useUiStore.getState().appSettings.confirmBrushDeletion).toBe(false);

      pick('real-g-pen', { ctrlKey: true });
      await click('subtool-picked-delete');
      expect(useUiStore.getState().appDialog.isOpen).toBe(false);
      expect(getDeletedBuiltinBrushIds()).toEqual(['g-pen', 'real-g-pen']);
      restoreAllBuiltinBrushes();
    });

    it('keeps the brushes when only the group is deleted, and says where they go', async () => {
      render();
      const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(true);
      await click(`subtool-group-menu-btn-${groupId}`);
      await click('subtool-grp-ctx-delete');

      expect(confirm.mock.calls[0][0].detail).toContain('Imported');
      expect(useSubToolGroupStore.getState().groups).toEqual([]);
      expect(cachedIds()).toEqual([customBrush.id, packBrush.id]);
    });

    it('empties Imported at once, leaves other groups alone and does not stay on its tab', async () => {
      subToolGroupStoreActions.moveBrushToGroup('real-g-pen', 'custom');
      subToolGroupStoreActions.setActiveTab('custom');
      render();
      const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(false);
      await click('subtool-imported-menu-btn');
      await click('subtool-imported-ctx-delete-all');
      expect(cachedIds()).toEqual([customBrush.id, packBrush.id]);

      confirm.mockResolvedValue(true);
      await click('subtool-imported-menu-btn');
      await click('subtool-imported-ctx-delete-all');
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(cachedIds()).toEqual([packBrush.id]);
      const state = useSubToolGroupStore.getState();
      expect(state.groups[0].brushIds).toEqual([packBrush.id, 'g-pen']);
      expect(state.brushGroupOverrides).toEqual({});
      expect(state.activeTab).toBe('all');
    });
  });

  it('opens the brush menu beside the pointer and inside the window', () => {
    const setSize = MiniEl.prototype.getBoundingClientRect;
    vi.spyOn(MiniEl.prototype, 'getBoundingClientRect').mockImplementation(function (this: MiniEl) {
      const rect = setSize.call(this);
      return this.attributes['data-testid'] === 'subtool-brush-context-menu'
        ? { ...rect, height: 450 }
        : rect;
    });
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });
    const openAt = (clientX: number, clientY: number) => {
      const row = dom.container.findByAttr('data-testid', `subtool-row-${customBrush.id}`);
      act(() => {
        invokeReactProp(row, 'onContextMenu', { clientX, clientY });
      });
      const { left, top } = dom.body.findByAttr('data-testid', 'subtool-brush-context-menu')!.style;
      return { left: parseFloat(left), top: parseFloat(top) };
    };
    // Window 1280 x 800, menu 208 x 450
    expect(openAt(100, 60)).toEqual({ left: 104, top: 60 });
    expect(openAt(100, 790)).toEqual({ left: 104, top: 342 });
    expect(openAt(1270, 60)).toEqual({ left: 1058, top: 60 });
  });

  it('supports Tauri-compatible pointer drag-and-drop across groups and drag-to-create custom groups', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });

    const createGroupBtn = dom.container.findByAttr('data-testid', 'subtool-create-group-btn')!;
    const sketchTab = dom.container.findByAttr('data-testid', 'subtool-group-tab-sketch')!;
    const gPenRow = dom.container.findByAttr('data-testid', 'subtool-row-g-pen')!;
    const realGPenRow = dom.container.findByAttr('data-testid', 'subtool-row-real-g-pen')!;

    expect(createGroupBtn).not.toBeNull();

    // Give non-overlapping deterministic bounding boxes to drop targets
    const makeRect = (left: number, top: number, width: number, height: number) => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    // Reset default rects on all elements so only our positioned targets match test coordinates
    const allDropEls = [
      ...dom.container.querySelectorAll('[data-subtool-drop="create-group"]'),
      ...dom.container.querySelectorAll('[data-subtool-drop-tab]'),
      ...dom.container.querySelectorAll('[data-subtool-drop-row]'),
      ...dom.container.querySelectorAll('[data-subtool-drop-section]'),
    ];
    for (const el of allDropEls) {
      el.getBoundingClientRect = () => makeRect(0, 0, 0, 0);
    }
    const tabBar = dom.container.findByAttr('data-testid', 'subtool-group-tab-bar')!;
    tabBar.getBoundingClientRect = () => makeRect(0, 0, 200, 44);
    sketchTab.getBoundingClientRect = () => makeRect(60, 4, 48, 20);
    createGroupBtn.getBoundingClientRect = () => makeRect(120, 24, 60, 20);

    // 1. Pointer-drag 'g-pen' onto the 'Sketch' tab -> moves 'g-pen' into 'sketch'!
    act(() => {
      invokeReactProp(gPenRow, 'onPointerDown', { button: 0, ctrlKey: true, clientX: 40, clientY: 120 });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 80, clientY: 14 } as unknown as {
        type: string;
      });
    });
    // Floating drag ghost appears with "Move to Sketch" hint
    const ghost = dom.body.findByAttr('data-testid', 'subtool-drag-ghost');
    expect(ghost?.textContent).toContain('G-Pen');
    expect(ghost?.textContent).toContain('Move to Sketch');

    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 80, clientY: 14 } as unknown as {
        type: string;
      });
    });
    expect(useSubToolGroupStore.getState().brushGroupOverrides['g-pen']).toBe('sketch');

    // 2. Pointer-drag 'real-g-pen' onto "+ Group" button -> creates a new Custom SubTool Group!
    act(() => {
      invokeReactProp(realGPenRow, 'onPointerDown', { button: 0, altKey: true, clientX: 40, clientY: 150 });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 140, clientY: 32 } as unknown as {
        type: string;
      });
    });
    expect(dom.body.findByAttr('data-testid', 'subtool-drag-ghost')?.textContent).toContain(
      '+ Create New Group'
    );
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 140, clientY: 32 } as unknown as {
        type: string;
      });
    });

    const createdGroups = useSubToolGroupStore.getState().groups;
    expect(createdGroups).toHaveLength(1);
    expect(createdGroups[0].brushIds).toEqual(['real-g-pen']);
    expect(useSubToolGroupStore.getState().activeTab).toBe(createdGroups[0].id);
  });

  it('scrolls the list by a plain drag and moves a brush that was held', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });
    const list = dom.container.findByAttr('data-testid', 'subtool-scroll-list')!;
    const row = dom.container.findByAttr('data-testid', 'subtool-row-g-pen')!;
    const view = list as unknown as { scrollTop: number };
    const send = (type: string, clientY: number) =>
      act(() => {
        dom.window.dispatchEvent({ type, clientX: 40, clientY, pointerId: 1 } as never);
      });
    vi.useFakeTimers();
    try {
      for (const [pointerType, held, scrolled, moves] of [
        ['mouse', 0, 50, false],
        ['mouse', 400, 50, false],
        ['pen', 0, 50, false],
        ['pen', 400, 0, true],
        ['touch', 0, 0, false],
        ['touch', 400, 0, true],
      ] as const) {
        view.scrollTop = 0;
        const press = {
          button: 0,
          clientX: 40,
          clientY: 200,
          pointerId: 1,
          pointerType,
          target: row,
          nativeEvent: { offsetX: 0 },
        };
        act(() => {
          invokeReactProp(row, 'onPointerDown', press);
          invokeReactProp(list, 'onPointerDown', press);
        });
        vi.advanceTimersByTime(held);
        send('pointermove', 150);
        expect(view.scrollTop).toBe(scrolled);
        expect(dom.body.findByAttr('data-testid', 'subtool-drag-ghost') !== null).toBe(moves);
        send('pointercancel', 150);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the tabs on one scrolling row that follows wheel, active tab and drags', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });
    const byId = (id: string) => dom.container.findByAttr('data-testid', id)!;
    const place = (el: unknown, left: number, top: number, width: number, height: number) => {
      const rect = { left, top, width, height, right: left + width, bottom: top + height };
      (el as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect;
    };
    for (const el of dom.container.querySelectorAll('[data-testid]')) place(el, 0, 0, 0, 0);
    const strip = byId('subtool-tab-strip') as unknown as {
      className: string;
      scrollLeft: number;
    };
    expect(strip.className).not.toContain('flex-wrap');
    strip.scrollLeft = 0;
    act(() => {
      invokeReactProp(strip as never, 'onWheel', { currentTarget: strip, deltaX: 0, deltaY: 30 });
    });
    expect(strip.scrollLeft).toBe(30);

    const shown = vi.fn();
    Object.assign(byId('subtool-group-tab-eraser'), { scrollIntoView: shown });
    act(() => {
      subToolGroupStoreActions.setActiveTab('eraser');
    });
    expect(shown).toHaveBeenCalledTimes(1);
    act(() => {
      subToolGroupStoreActions.setActiveTab('all');
    });

    // Not a drop target where it is scrolled out of the bar
    place(byId('subtool-group-tab-bar'), 100, 30, 200, 24);
    place(byId('subtool-group-tab-pen'), 40, 30, 40, 20);
    act(() => {
      invokeReactProp(byId('subtool-row-hard-round'), 'onPointerDown', {
        button: 0,
        ctrlKey: true,
        clientX: 150,
        clientY: 200,
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 60, clientY: 40 } as never);
    });
    const ghost = dom.body.findByAttr('data-testid', 'subtool-drag-ghost');
    expect(ghost?.textContent).toContain('Hard Round');
    expect(ghost?.textContent).not.toContain('Move to');
  });

  it('goes on scrolling the tabs while a brush or group rests at the end of the row', () => {
    const groups = ['One', 'Two'].map((name) => subToolGroupStoreActions.createGroup({ name }));
    subToolGroupStoreActions.setActiveTab('all');
    const render = () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    };
    act(render);
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    let now = 1000;
    Object.assign(dom.window, {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        frames.set(++frameId, cb);
        return frameId;
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
    });
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const runFrame = () =>
      act(() => {
        const [[id, cb]] = frames;
        frames.delete(id);
        cb((now += 16));
      });
    const rest = (ms: number) => {
      for (let i = 0; i < ms / 16 && frames.size > 0; i++) runFrame();
    };

    // The row covers x 100-300 and can scroll by 60: One and Two pass under x 290
    let scrolled = 0;
    const byId = (id: string) => dom.container.findByAttr('data-testid', id)!;
    const place = (el: unknown, left: () => number, top: number, width: number, height: number) => {
      (el as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
        left: left(),
        top,
        width,
        height,
        right: left() + width,
        bottom: top + height,
      });
    };
    const onScroll = new Set<() => void>();
    const layOut = () => {
      scrolled = 0;
      for (const el of dom.container.querySelectorAll('[data-testid]')) place(el, () => 0, 0, 0, 0);
      place(byId('subtool-group-tab-bar'), () => 100, 30, 200, 24);
      place(byId('subtool-tab-strip'), () => 100, 30, 200, 20);
      place(byId(`subtool-group-tab-${groups[0].id}`), () => 280 - scrolled, 30, 40, 20);
      place(byId(`subtool-group-tab-${groups[1].id}`), () => 325 - scrolled, 30, 40, 20);
      Object.defineProperty(byId('subtool-tab-strip'), 'scrollLeft', {
        configurable: true,
        get: () => scrolled,
        set: (v: number) => {
          const next = Math.max(0, Math.min(60, v));
          if (next === scrolled) return;
          scrolled = next;
          onScroll.forEach((fn) => fn());
        },
      });
      Object.assign(byId('subtool-tab-strip'), {
        addEventListener: (type: string, fn: () => void) => type === 'scroll' && onScroll.add(fn),
        removeEventListener: (_type: string, fn: () => void) => onScroll.delete(fn),
      });
    };
    const send = (type: string, clientX = 290, clientY = 40) =>
      act(() => {
        dom.window.dispatchEvent({ type, clientX, clientY } as never);
      });
    const press = (id: string) =>
      act(() => {
        invokeReactProp(byId(id), 'onPointerDown', {
          button: 0,
          ctrlKey: true,
          clientX: 150,
          clientY: 200,
        });
      });
    const ghost = () => dom.body.findByAttr('data-testid', 'subtool-drag-ghost')?.textContent;

    layOut();
    press('subtool-row-hard-round');
    send('pointermove');
    expect(ghost()).toContain('Move to One');
    // A pointer that moves on aims at a tab, one that trembles rests
    rest(300);
    send('pointermove', 284);
    rest(200);
    send('pointermove', 286);
    rest(100);
    expect(scrolled).toBe(0);
    let steps = 0;
    while (frames.size > 0 && steps < 100) {
      runFrame();
      steps += 1;
    }
    expect(scrolled).toBe(60);
    expect(ghost()).toContain('Move to Two');
    // The drop goes to the tab that came under the resting pointer
    send('pointerup');
    const [, two] = useSubToolGroupStore.getState().groups;
    expect(two.brushIds).toEqual(['hard-round']);

    // The left end scrolls back
    press('subtool-row-g-pen');
    send('pointermove', 110);
    rest(400);
    expect(scrolled).toBeLessThan(60);
    send('pointercancel');

    // Every way to end a drag ends the scrolling
    const endings = [
      () => send('pointerup', 500, 500),
      () => send('pointercancel'),
      () =>
        act(() => {
          dom.dispatchKeyDown({ key: 'Escape' });
        }),
      () =>
        act(() => {
          root?.unmount();
          root = null;
        }),
    ];
    for (const source of ['subtool-row-real-g-pen', `subtool-group-tab-${groups[0].id}`]) {
      for (const end of endings) {
        if (!root) act(render);
        layOut();
        press(source);
        send('pointermove');
        runFrame();
        expect(frames.size).toBe(1);
        end();
        expect(frames.size).toBe(0);
        expect(onScroll.size).toBe(0);
      }
    }

    // The wheel moves the row under a resting pointer. Without a scroll event the drop still counts
    if (!root) act(render);
    layOut();
    press('subtool-row-soft-round-brush');
    send('pointermove', 270, 40);
    expect(ghost()).not.toContain('Two');
    act(() => {
      Object.assign(byId('subtool-tab-strip'), { scrollLeft: 60 });
    });
    expect(ghost()).toContain('Move to Two');
    scrolled = 25;
    send('pointerup', 270, 40);
    expect(useSubToolGroupStore.getState().groups[0].brushIds).toContain('soft-round-brush');
  });

  it('scrolls the row by a swipe on a group tab and drags the group after holding it', () => {
    const ids = ['One', 'Two'].map((name) => subToolGroupStoreActions.createGroup({ name }).id);
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });
    const byId = (id: string) => dom.container.findByAttr('data-testid', id)!;
    const strip = byId('subtool-tab-strip');
    const tab = byId(`subtool-group-tab-${ids[0]}`);
    const send = (type: string, clientX = 0) =>
      act(() => {
        dom.window.dispatchEvent({ type, clientX, clientY: 0 } as never);
      });
    const isKeptFromBrowser = () => {
      const preventDefault = vi.fn();
      strip.listeners.touchmove?.forEach((fn) => fn({ cancelable: true, preventDefault }));
      return preventDefault.mock.calls.length > 0;
    };
    const isMenuHeldBack = () => {
      const stopPropagation = vi.fn();
      const onMenu = getReactProps(strip)?.onContextMenuCapture as ((e: unknown) => void) | undefined;
      onMenu?.({ preventDefault: () => {}, stopPropagation });
      return stopPropagation.mock.calls.length > 0;
    };
    expect(tab.className).not.toContain('touch-none');

    vi.useFakeTimers();
    try {
      for (const [pointerType, held, drags] of [
        ['touch', 200, false],
        ['touch', 400, true],
        ['mouse', 0, true],
        ['pen', 0, true],
      ] as const) {
        act(() => {
          invokeReactProp(tab, 'onPointerDown', { button: 0, clientX: 0, clientY: 0, pointerType });
        });
        vi.advanceTimersByTime(held);
        expect(isKeptFromBrowser()).toBe(drags);
        // Holding still can open the menu, moving on closes it
        act(() => {
          invokeReactProp(tab, 'onContextMenu', {
            clientX: 0,
            clientY: 0,
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        });
        send('pointermove', 20);
        expect(dom.body.textContent?.includes('Group: One')).toBe(!drags);
        expect(isMenuHeldBack()).toBe(drags);
        send('pointerup', 20);
        vi.advanceTimersByTime(1000);
        expect(isKeptFromBrowser()).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves sideways wheel movement to the browser', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });
    const strip = { scrollLeft: 0 };
    invokeReactProp(dom.container.findByAttr('data-testid', 'subtool-tab-strip'), 'onWheel', {
      currentTarget: strip,
      deltaX: 40,
      deltaY: 5,
    });
    expect(strip.scrollLeft).toBe(0);
  });

  /** Renders the list and counts how often a tab is brought into view. */
  function watchTabs() {
    let resizeStrip = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: () => void) {}
        observe(el: { getAttribute?: (name: string) => string | null }) {
          if (el.getAttribute?.('data-testid') === 'subtool-tab-strip') resizeStrip = this.callback;
        }
        unobserve() {}
        disconnect() {}
      }
    );
    const render = (brushes: CspBrush[]) =>
      act(() => {
        root ??= createRoot(dom.container as unknown as Element);
        root.render(<SubToolList customBrushes={brushes} setCustomBrushes={() => {}} />);
      });
    render([]);
    const shown: string[] = [];
    for (const id of ['eraser', 'sketch']) {
      Object.assign(dom.container.findByAttr('data-testid', `subtool-group-tab-${id}`)!, {
        scrollIntoView: () => shown.push(id),
      });
    }
    return { render, shown, resizeStrip: () => resizeStrip() };
  }

  it('keeps the active tab in view when the Imported tab appears', () => {
    const { render, shown } = watchTabs();
    act(() => subToolGroupStoreActions.setActiveTab('eraser'));
    render([{ ...customBrush, category: undefined }]);
    vi.unstubAllGlobals();
    expect(dom.container.findByAttr('data-testid', 'subtool-group-tab-custom')).not.toBeNull();
    expect(shown).toEqual(['eraser', 'eraser']);
  });

  it('keeps the active tab in view when the panel changes its width', () => {
    const { shown, resizeStrip } = watchTabs();
    act(() => subToolGroupStoreActions.setActiveTab('eraser'));
    act(resizeStrip);
    vi.unstubAllGlobals();
    expect(shown).toEqual(['eraser', 'eraser']);
  });

  it('leaves the tabs where they are after a click on one of them', () => {
    vi.useFakeTimers();
    try {
      const { shown } = watchTabs();
      const strip = () => dom.container.findByAttr('data-testid', 'subtool-tab-strip')!;
      const sketch = dom.container.findByAttr('data-testid', 'subtool-group-tab-sketch')!;
      strip().querySelector = () => sketch;
      act(() => {
        (getReactProps(strip())?.onClickCapture as ((e: unknown) => void) | undefined)?.({
          detail: 1,
          target: { closest: () => sketch },
        });
        invokeReactProp(sketch, 'onClick');
      });
      vi.advanceTimersByTime(5000);
      expect(shown).toEqual([]);
      // A shortcut or a menu brings it into view
      act(() => subToolGroupStoreActions.setActiveTab('all'));
      expect(shown).toEqual(['sketch']);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('leaves the row where it is when a dragged group is dropped', () => {
    const { shown } = watchTabs();
    const ids = ['One', 'Two'].map(
      (name) => subToolGroupStoreActions.createGroup({ name, selectTab: false }).id
    );
    act(() => subToolGroupStoreActions.setActiveTab('eraser'));
    vi.unstubAllGlobals();
    shown.length = 0;
    const byId = (id: string) => dom.container.findByAttr('data-testid', id)!;
    const place = (el: unknown, left: number, width: number) =>
      Object.assign(el as object, {
        getBoundingClientRect: () => ({ left, top: 0, width, height: 20, right: left + width, bottom: 20 }),
      });
    place(byId('subtool-group-tab-bar'), 0, 200);
    place(byId(`subtool-group-tab-${ids[1]}`), 100, 40);
    act(() => {
      invokeReactProp(byId(`subtool-group-tab-${ids[0]}`), 'onPointerDown', {
        button: 0,
        clientX: 60,
        clientY: 10,
      });
    });
    for (const type of ['pointermove', 'pointerup']) {
      act(() => {
        dom.window.dispatchEvent({ type, clientX: 120, clientY: 10 } as never);
      });
    }
    expect(useSubToolGroupStore.getState().groups.map((g) => g.id)).toEqual([ids[1], ids[0]]);
    expect(shown).toEqual([]);
    // The menu brings it into view
    act(() => subToolGroupStoreActions.moveGroup(ids[0], -1));
    expect(shown).toEqual(['eraser']);
  });

  it('keeps the active tab in view when the custom groups change', () => {
    const { shown } = watchTabs();
    act(() => subToolGroupStoreActions.setActiveTab('eraser'));
    vi.unstubAllGlobals();
    let expected = 1;
    const changes = (change: () => void) => {
      act(change);
      expect(shown).toHaveLength(++expected);
    };
    let ids: string[] = [];
    changes(() => {
      ids = ['One', 'Two'].map((name) => subToolGroupStoreActions.createGroup({ name, selectTab: false }).id);
    });
    changes(() => subToolGroupStoreActions.renameGroup(ids[0], 'A longer name'));
    changes(() => subToolGroupStoreActions.reorderGroup(ids[0], ids[1]));
    changes(() => subToolGroupStoreActions.deleteGroup(ids[0]));
    // Not while the pointer is down on the row
    Object.assign(dom.container.findByAttr('data-testid', 'subtool-tab-strip')!, { matches: () => true });
    act(() => subToolGroupStoreActions.deleteGroup(ids[1]));
    expect(shown).toHaveLength(expected);
  });

  it('gives the end of a row that is too long to the last tab', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[]} setCustomBrushes={() => {}} />);
    });
    const byId = (id: string) => dom.container.findByAttr('data-testid', id)!;
    const place = (el: unknown, left: number, width: number) => {
      const rect = { left, width, right: left + width, top: 30, height: 20, bottom: 50 };
      (el as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect;
    };
    for (const el of dom.container.querySelectorAll('[data-testid]')) place(el, -500, 0);
    place(byId('subtool-group-tab-bar'), 100, 200);
    place(byId('subtool-group-tab-all'), 108, 20);
    place(byId('subtool-group-tab-eraser'), 240, 44);
    const targetAt = (clientX: number) => {
      act(() => {
        invokeReactProp(byId('subtool-row-hard-round'), 'onPointerDown', {
          button: 0,
          ctrlKey: true,
          clientX: 150,
          clientY: 200,
        });
      });
      act(() => {
        dom.window.dispatchEvent({ type: 'pointermove', clientX, clientY: 40 } as never);
      });
      const text = dom.body.findByAttr('data-testid', 'subtool-drag-ghost')?.textContent;
      act(() => {
        dom.window.dispatchEvent({ type: 'pointercancel' } as never);
      });
      return text;
    };
    // The end of the last tab is at x 284, the end of the bar at 300
    expect(targetAt(292)).toContain('Create New Group');
    Object.assign(byId('subtool-tab-strip'), { scrollWidth: 260, clientWidth: 200 });
    expect(targetAt(292)).toContain('Move to Eraser');
    expect(targetAt(112)).toContain('Create New Group');
  });

  it('has one New Group button, which gets its label and room while a brush is dragged', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });
    const groupButtons = () => [
      ...dom.container.querySelectorAll('[data-subtool-drop="create-group"]'),
    ];
    const titled = (title: string) => dom.container.findByAttr('title', title);
    expect(groupButtons()).toHaveLength(1);
    expect(titled('Create Custom Sub Tool Group') === null).toBe(true);
    expect(groupButtons()[0].textContent).toBe('');

    act(() => {
      invokeReactProp(dom.container.findByAttr('data-testid', 'subtool-row-g-pen'), 'onPointerDown', {
        button: 0,
        ctrlKey: true,
        clientX: 40,
        clientY: 120,
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 40, clientY: 900 } as never);
    });
    expect(groupButtons()[0].textContent).toBe('New Group');
    expect(titled('Duplicate Active Brush') === null).toBe(true);
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 40, clientY: 900 } as never);
    });
    expect(groupButtons()[0].textContent).toBe('');
    expect(titled('Duplicate Active Brush') === null).toBe(false);
  });

  it('shows denser brush rows and keeps the larger ones for touch', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<SubToolList customBrushes={[customBrush]} setCustomBrushes={() => {}} />);
    });
    const rowClass = () =>
      dom.container.findByAttr('data-testid', 'subtool-row-g-pen')!.className as string;
    for (const [style, height, touchHeight] of [
      ['stroke', 40, 46],
      ['compact', 24, 30],
    ] as const) {
      act(() => {
        uiStoreActions.updateAppearance({ brushListStyle: style });
      });
      expect(rowClass()).toContain(`min-h-[${height}px] pointer-coarse:min-h-[${touchHeight}px]`);
    }
  });

  it('exposes Import Brush and Export Brush actions in the custom group submenu and imports directly into that group', async () => {
    const importedBrush: CspBrush = {
      id: 'inkb-imported-sub-1',
      name: 'Imported Spray',
      size: 18,
      minSizeFactor: 0.1,
      opacity: 1,
      flow: 1,
      spacing: 0.08,
      hardness: 0.7,
      thickness: 1,
      angle: 0,
      usePressure: true,
      smoothing: true,
      stabilization: 4,
      importedAt: 2000,
    };

    const importSpy = vi
      .spyOn(inkbBrushFormat, 'importBrushFile')
      .mockResolvedValue(importedBrush);
    const exportSpy = vi
      .spyOn(inkbBrushFormat, 'exportBrushToInkbFile')
      .mockResolvedValue({ exported: true, fileName: 'Ink Nib.inkb' });

    const cspGroup = subToolGroupStoreActions.createGroup({
      name: 'CSP',
      initialBrushIds: [customBrush.id],
      selectTab: false,
    });
    // Stay on 'all' tab to verify group-menu import still targets the CSP group explicitly
    subToolGroupStoreActions.setActiveTab('all');
    activateSubToolPreset(customBrush.id, [customBrush]);

    const setCustomBrushes = vi.fn();
    try {
      act(() => {
        root = createRoot(dom.container as unknown as Element);
        root.render(
          <SubToolList customBrushes={[customBrush]} setCustomBrushes={setCustomBrushes} />
        );
      });

      const groupMenuBtn = dom.container.findByAttr(
        'data-testid',
        `subtool-group-menu-btn-${cspGroup.id}`
      );
      expect(groupMenuBtn).not.toBeNull();

      act(() => {
        invokeReactProp(groupMenuBtn, 'onClick', { clientX: 120, clientY: 160 });
      });

      const importBtn = dom.body.findByAttr('data-testid', 'subtool-grp-ctx-import-brush');
      const exportBtn = dom.body.findByAttr('data-testid', 'subtool-grp-ctx-export-brush');
      expect(importBtn).not.toBeNull();
      expect(exportBtn).not.toBeNull();
      expect(importBtn!.textContent).toContain('Import Brush...');
      expect(exportBtn!.textContent).toContain('Export Brush (.inkb)');

      // Trigger Import Brush from CSP group menu
      const fileInput = dom.container.findByAttr('data-testid', 'subtool-import-file-input')!;
      const clickSpy = vi.fn();
      (fileInput as unknown as { click: () => void }).click = clickSpy;

      act(() => {
        invokeReactProp(importBtn, 'onClick');
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
      // Group menu closes on action click
      expect(dom.body.findByAttr('data-testid', 'subtool-group-context-menu')).toBeNull();

      const fakeFile = new File(['{}'], 'Imported Spray.inkb', {
        type: 'application/octet-stream',
      });
      await act(async () => {
        invokeReactProp(fileInput, 'onChange', {
          target: { files: [fakeFile], value: 'Imported Spray.inkb' },
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(importSpy).toHaveBeenCalledWith(fakeFile);
      expect(setCustomBrushes).toHaveBeenCalled();
      const updatedCsp = useSubToolGroupStore
        .getState()
        .groups.find((g) => g.id === cspGroup.id);
      expect(updatedCsp?.brushIds).toContain(importedBrush.id);

      // Re-open group menu and trigger Export Brush (.inkb)
      act(() => {
        invokeReactProp(groupMenuBtn, 'onClick', { clientX: 120, clientY: 160 });
      });
      const exportBtn2 = dom.body.findByAttr('data-testid', 'subtool-grp-ctx-export-brush');
      expect(exportBtn2).not.toBeNull();

      await act(async () => {
        invokeReactProp(exportBtn2, 'onClick');
        await Promise.resolve();
      });

      expect(exportSpy).toHaveBeenCalledTimes(1);
      expect(exportSpy.mock.calls[0][0].name).toBe(customBrush.name);
      expect(dom.body.findByAttr('data-testid', 'subtool-group-context-menu')).toBeNull();
    } finally {
      importSpy.mockRestore();
      exportSpy.mockRestore();
    }
  });

  it('dispatches prev/next instrument, direct custom subtool, group, and native OS-key hotkeys in GlobalShortcutListener', () => {
    const group = subToolGroupStoreActions.createGroup({
      name: 'Fast Brushes',
      initialBrushIds: ['g-pen', customBrush.id],
      selectTab: true,
    });

    const brushCmdId = getSubToolCommandId(customBrush.id);
    const groupCmdId = getSubToolGroupCommandId(group.id);
    const toasts: string[] = [];
    const onUndo = vi.fn();

    uiStoreActions.updateAppSettings({
      ...DEFAULT_APP_SETTINGS,
      shortcuts: {
        [brushCmdId]: 'OS+1',
        [groupCmdId]: 'OS+2',
        'edit.undo': 'OS+Q',
      },
    });

    const isFalseRef = { current: false };
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <GlobalShortcutListener
          hasOpenDocument={true}
          dimensions={{ width: 800, height: 600, dpi: 300 }}
          layers={[]}
          activeLayer={undefined}
          activeLayerId=""
          selection={null}
          transformSession={null}
          textSession={null}
          activeAnimationTimeline={null}
          isSpaceDown={false}
          isHostModalOpen={false}
          isDrawingRef={isFalseRef}
          isSelectionPenDrawingRef={isFalseRef}
          isPipetteSamplingRef={isFalseRef}
          handleUndo={onUndo}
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
          showToast={(m) => toasts.push(m)}
        />
      );
    });

    // 1. Default '.' switches to Next Sub Tool inside active custom group
    expect(useToolStore.getState().activePresetId).toBe('g-pen');
    act(() => {
      dom.dispatchKeyDown({ key: '.', code: 'Period' });
    });
    expect(useToolStore.getState().activePresetId).toBe(customBrush.id);

    // 2. Default ',' switches back to Previous Sub Tool
    act(() => {
      dom.dispatchKeyDown({ key: ',', code: 'Comma' });
    });
    expect(useToolStore.getState().activePresetId).toBe('g-pen');

    // 3. Default 'Shift+.' switches to Next Main Tool (brush -> decoration)
    act(() => {
      dom.dispatchKeyDown({ key: '>', code: 'Period', shiftKey: true });
    });
    expect(useToolStore.getState().tool).toBe('decoration');

    // 4. Direct custom subtool hotkey via Win+1 (metaKey: true) jumps directly to brush + customBrush!
    act(() => {
      dom.dispatchKeyDown({ key: '1', code: 'Digit1', metaKey: true });
    });
    expect(useToolStore.getState().tool).toBe('brush');
    expect(useToolStore.getState().activePresetId).toBe(customBrush.id);

    // 5. General command (edit.undo) bound to OS+Q triggers via native Windows OS-hotkey event!
    act(() => {
      dispatchNativeOsHotkeyForTest({
        phase: 'keydown',
        code: 'KeyQ',
        key: 'q',
        ctrlKey: false,
        metaKey: true,
        shiftKey: false,
        altKey: false,
        repeat: false,
        isRecording: false,
      });
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    // 6. Native event with isRecording: true is ignored by GlobalShortcutListener
    act(() => {
      dispatchNativeOsHotkeyForTest({
        phase: 'keydown',
        code: 'KeyQ',
        key: 'q',
        ctrlKey: false,
        metaKey: true,
        shiftKey: false,
        altKey: false,
        repeat: false,
        isRecording: true,
      });
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    // 7. Direct custom group shortcut (OS+2) switches tab back to group even from 'pen' tab
    subToolGroupStoreActions.setActiveTab('pen');
    act(() => {
      dom.dispatchKeyDown({ key: '2', code: 'Digit2', metaKey: true });
    });
    expect(useSubToolGroupStore.getState().activeTab).toBe(group.id);
  });

  it('lists Sub Tools & Custom Groups in SettingsModal Shortcuts tab and records OS-key hotkeys', async () => {
    const group = subToolGroupStoreActions.createGroup({
      name: 'Manga Pens',
      initialBrushIds: [customBrush.id],
    });
    const onUpdateSettings = vi.fn();

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <SettingsModal
          isOpen={true}
          onClose={() => {}}
          settings={{ ...DEFAULT_APP_SETTINGS, shortcuts: {} }}
          onUpdateSettings={onUpdateSettings}
          onShowToast={() => {}}
        />
      );
      await Promise.resolve();
    });

    // Click Shortcuts tab in left nav
    const findButtonByText = (node: MiniEl, label: string): MiniEl | null => {
      if (node.tagName === 'BUTTON' && node.textContent.trim() === label) return node;
      for (const c of node.childNodes) {
        if (c instanceof MiniEl) {
          const hit = findButtonByText(c, label);
          if (hit) return hit;
        }
      }
      return null;
    };
    const shortcutsTabBtn = findButtonByText(dom.container, 'Shortcuts');
    expect(shortcutsTabBtn).not.toBeNull();
    act(() => {
      invokeReactProp(shortcutsTabBtn, 'onClick');
    });

    // "All" does not list every brush: sub tools without a shortcut are collapsed
    expect(
      dom.container.findByAttr(
        'data-testid',
        `settings-shortcut-record-${getSubToolCommandId(customBrush.id)}`
      )
    ).toBeNull();
    expect(
      dom.container.findByAttr('data-testid', 'settings-shortcuts-show-subtools')
    ).not.toBeNull();

    // Filter to 'Sub Tools' category
    const subToolsCatBtn = dom.container.findByAttr(
      'data-testid',
      'settings-shortcut-cat-Sub Tools'
    );
    expect(subToolsCatBtn).not.toBeNull();
    act(() => {
      invokeReactProp(subToolsCatBtn, 'onClick');
    });

    // Both the custom group and custom brush appear with click-to-record buttons
    const groupRecordBtn = dom.container.findByAttr(
      'data-testid',
      `settings-shortcut-record-${getSubToolGroupCommandId(group.id)}`
    );
    const brushRecordBtn = dom.container.findByAttr(
      'data-testid',
      `settings-shortcut-record-${getSubToolCommandId(customBrush.id)}`
    );
    expect(groupRecordBtn).not.toBeNull();
    expect(brushRecordBtn).not.toBeNull();

    // Record Win+Shift+3 (via metaKey: true) on customBrush
    act(() => {
      invokeReactProp(brushRecordBtn, 'onClick');
    });
    expect(
      dom.container.findByAttr('data-testid', 'settings-shortcut-recording-bar')
    ).not.toBeNull();

    act(() => {
      dom.dispatchKeyDown({ key: '3', code: 'Digit3', metaKey: true, shiftKey: true });
    });

    expect(onUpdateSettings).toHaveBeenCalled();
    const lastSettings = onUpdateSettings.mock.calls[onUpdateSettings.mock.calls.length - 1][0];
    expect(lastSettings.shortcuts[getSubToolCommandId(customBrush.id)]).toBe('OS+Shift+3');
  });

  it('assigns Flip View Horizontally to Q from a real prototype-getter KeyboardEvent in SettingsModal and triggers it in GlobalShortcutListener', async () => {
    // Emulate a real browser KeyboardEvent whose key/code/modifier properties are non-enumerable
    // prototype getters (so `{ ...ev }` silently drops them).
    class ProtoKeyboardEvent {
      readonly type = 'keydown';
      readonly target: unknown;
      readonly preventDefault = vi.fn();
      readonly stopPropagation = vi.fn();
      #init: Partial<KeyboardEvent>;

      constructor(init: Partial<KeyboardEvent>, target: unknown) {
        this.#init = init;
        this.target = target;
      }
      get key() {
        return this.#init.key ?? '';
      }
      get code() {
        return this.#init.code ?? '';
      }
      get ctrlKey() {
        return Boolean(this.#init.ctrlKey);
      }
      get metaKey() {
        return Boolean(this.#init.metaKey);
      }
      get shiftKey() {
        return Boolean(this.#init.shiftKey);
      }
      get altKey() {
        return Boolean(this.#init.altKey);
      }
      get repeat() {
        return Boolean(this.#init.repeat);
      }
    }

    const onUpdateSettings = vi.fn();
    const onShowToast = vi.fn();

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <SettingsModal
          isOpen={true}
          onClose={() => {}}
          initialTab="shortcuts"
          settings={{ ...DEFAULT_APP_SETTINGS, shortcuts: {} }}
          onUpdateSettings={onUpdateSettings}
          onShowToast={onShowToast}
        />
      );
      await Promise.resolve();
    });

    const flipRecordBtn = dom.container.findByAttr(
      'data-testid',
      'settings-shortcut-record-view.flipHorizontal'
    );
    expect(flipRecordBtn).not.toBeNull();

    // Start recording Flip View Horizontally
    act(() => {
      invokeReactProp(flipRecordBtn, 'onClick', { currentTarget: flipRecordBtn });
    });
    expect(
      dom.container.findByAttr('data-testid', 'settings-shortcut-recording-bar')
    ).not.toBeNull();

    // Dispatch a real prototype-getter KeyboardEvent for Q
    const protoQ = new ProtoKeyboardEvent({ key: 'q', code: 'KeyQ' }, dom.body);
    expect(({ ...protoQ } as unknown as { key?: string }).key).toBeUndefined();

    act(() => {
      dom.window.dispatchEvent(protoQ);
    });

    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    const updatedSettings = onUpdateSettings.mock.calls[0][0];
    expect(updatedSettings.shortcuts['view.flipHorizontal']).toBe('Q');
    expect(
      dom.container.findByAttr('data-testid', 'settings-shortcut-recording-bar')
    ).toBeNull();

    // Unmount SettingsModal, persist shortcut override into UI store, and verify pressing Q flips view
    act(() => {
      root?.unmount();
      root = null;
    });

    uiStoreActions.updateAppSettings(updatedSettings);
    const toggleFlipHorizontal = vi.fn();
    const isDrawingRef = { current: false };
    const isSelRef = { current: false };
    const isPipetteRef = { current: false };

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <GlobalShortcutListener
          hasOpenDocument={true}
          dimensions={{ width: 800, height: 600, dpi: 72 }}
          layers={[]}
          activeLayer={undefined}
          activeLayerId=""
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
          handleSelectAll={() => {}}
          handleDeselect={() => {}}
          handleInvertSelection={() => {}}
          handleApplyReverseGradient={() => {}}
          handleOpenTonalModal={() => {}}
          handleUpdateAnimationTimeline={() => {}}
          handleAddAnimationCel={() => {}}
          toggleFlipHorizontal={toggleFlipHorizontal}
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
      await Promise.resolve();
    });

    act(() => {
      dom.window.dispatchEvent(new ProtoKeyboardEvent({ key: 'q', code: 'KeyQ' }, dom.body));
    });
    expect(toggleFlipHorizontal).toHaveBeenCalledTimes(1);

    // Default Shift+H no longer fires now that it was reassigned to Q
    act(() => {
      dom.window.dispatchEvent(
        new ProtoKeyboardEvent({ key: 'H', code: 'KeyH', shiftKey: true }, dom.body)
      );
    });
    expect(toggleFlipHorizontal).toHaveBeenCalledTimes(1);
  });

  it('records shortcuts in SubToolShortcutModal from a real prototype-getter KeyboardEvent', async () => {
    class ProtoKeyboardEvent {
      readonly type = 'keydown';
      readonly target: unknown;
      readonly preventDefault = vi.fn();
      readonly stopPropagation = vi.fn();
      #init: Partial<KeyboardEvent>;

      constructor(init: Partial<KeyboardEvent>, target: unknown) {
        this.#init = init;
        this.target = target;
      }
      get key() {
        return this.#init.key ?? '';
      }
      get code() {
        return this.#init.code ?? '';
      }
      get ctrlKey() {
        return Boolean(this.#init.ctrlKey);
      }
      get metaKey() {
        return Boolean(this.#init.metaKey);
      }
      get shiftKey() {
        return Boolean(this.#init.shiftKey);
      }
      get altKey() {
        return Boolean(this.#init.altKey);
      }
      get repeat() {
        return Boolean(this.#init.repeat);
      }
    }

    const onAssign = vi.fn();
    const onClose = vi.fn();
    const cmdId = getSubToolCommandId(customBrush.id);

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <SubToolShortcutModal
          commandId={cmdId}
          targetLabel={customBrush.name}
          targetKind="subtool"
          currentShortcut=""
          shortcuts={{}}
          allCommands={[]}
          onAssign={onAssign}
          onClear={() => {}}
          onClose={onClose}
        />
      );
      await Promise.resolve();
    });

    act(() => {
      dom.window.dispatchEvent(new ProtoKeyboardEvent({ key: 'q', code: 'KeyQ' }, dom.body));
    });

    expect(onAssign).toHaveBeenCalledWith(cmdId, 'Q');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
