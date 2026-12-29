import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS, DEFAULT_MODIFIER_KEY_SETTINGS } from '../../types/settings';
import { DEFAULT_COMMANDS } from '../shortcutManager';
import {
  KEYBOARD_LAYOUT_OPTIONS,
  ResolvedKeyboardLayoutId,
  buildKeyboardBindingsIndex,
  buildShortcutForKey,
  getKeyLayerSlots,
  getKeyboardLayout,
  parseShortcutsImportJson,
  serializeShortcutsExportJson,
} from '../keyboardLayoutData';
import { SettingsModal } from '../../components/SettingsModal';

// ---------------------------------------------------------------------------
// Minimal DOM shim matching subToolGroupsAndShortcuts.test.tsx (React 19)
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
    const out: MiniEl[] = [];
    for (const c of this.childNodes) {
      if (c instanceof MiniEl && c.tagName === 'OPTION') out.push(c);
    }
    return out;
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
  const prevIframe = g.HTMLIFrameElement;
  const prevEl = g.Element;
  const prevNode = g.Node;
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

  g.document = fakeDoc;
  g.window = fakeWin;
  g.HTMLElement = MiniEl;
  g.HTMLIFrameElement = MiniIFrame;
  g.Element = MiniEl;
  g.Node = MiniNode;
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
    cleanup: () => {
      g.document = prevDoc;
      g.window = prevWin;
      g.HTMLElement = prevHtml;
      g.HTMLIFrameElement = prevIframe;
      g.Element = prevEl;
      g.Node = prevNode;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Pure Layout Geometry & Shortcut Indexing Tests
// ---------------------------------------------------------------------------

describe('keyboardLayoutData geometry & shortcut indexing', () => {
  const concreteLayoutIds = KEYBOARD_LAYOUT_OPTIONS.map((o) => o.id).filter(
    (id): id is ResolvedKeyboardLayoutId => id !== 'auto'
  );

  it('maintains exact 60-col main + 12-col nav row spans and unique keyTokens for every layout', () => {
    for (const layoutId of concreteLayoutIds) {
      const layout = getKeyboardLayout(layoutId, 'windows');
      const seenIds = new Set<string>();
      const seenTokens = new Set<string>();

      expect(layout.rows).toHaveLength(6);
      for (const row of layout.rows) {
        const mainSum = row.main.reduce((acc, s) => acc + s.colSpan, 0);
        const navSum = row.nav.reduce((acc, s) => acc + s.colSpan, 0);
        expect(mainSum, `${layoutId} ${row.id} main colSpan`).toBe(60);
        expect(navSum, `${layoutId} ${row.id} nav colSpan`).toBe(12);

        for (const spec of [...row.main, ...row.nav]) {
          expect(seenIds.has(spec.id), `duplicate id ${spec.id} in ${layoutId}`).toBe(false);
          seenIds.add(spec.id);
          if (spec.kind === 'key' && spec.keyToken) {
            expect(
              seenTokens.has(spec.keyToken),
              `duplicate keyToken ${spec.keyToken} in ${layoutId}`
            ).toBe(false);
            seenTokens.add(spec.keyToken);
          }
        }
      }

      // Extended numeric keypad keys are present with unique IDs and distinct Num* tokens
      expect(layout.numpad.length).toBeGreaterThan(0);
      for (const spec of layout.numpad) {
        expect(seenIds.has(spec.id), `duplicate numpad id ${spec.id} in ${layoutId}`).toBe(false);
        seenIds.add(spec.id);
        if (spec.kind === 'key' && spec.keyToken) {
          expect(
            seenTokens.has(spec.keyToken),
            `duplicate numpad keyToken ${spec.keyToken} in ${layoutId}`
          ).toBe(false);
          seenTokens.add(spec.keyToken);
        }
      }
      expect(seenTokens.has('Num/')).toBe(true);
      expect(seenTokens.has('Num8')).toBe(true);
      expect(seenTokens.has('Num+')).toBe(true);
      expect(seenTokens.has('NumEnter')).toBe(true);
    }
  });

  it('indexes primary, Ctrl+ secondary, altDefaultShortcut, and modifier holds cleanly across layers', () => {
    const layout = getKeyboardLayout('qwerty-us', 'windows');
    const index = buildKeyboardBindingsIndex(
      DEFAULT_COMMANDS,
      {},
      DEFAULT_MODIFIER_KEY_SETTINGS,
      layout
    );

    // T has Plain (Text Tool), Ctrl+T (Free Transform), Ctrl+Shift+T (Puppet Warp)
    const tEntries = index.byKey.get('T') ?? [];
    expect(tEntries.map((e) => `${e.shortcut}:${e.command.id}`)).toEqual([
      'T:tool.text',
      'Ctrl+T:edit.transform',
      'Ctrl+Shift+T:edit.puppetWarp',
    ]);

    const tPlain = getKeyLayerSlots(tEntries, 'plain');
    expect(tPlain.primary?.command.id).toBe('tool.text');
    expect(tPlain.ctrlSecondary?.command.id).toBe('edit.transform');
    expect(tPlain.otherLayerCount).toBe(1);

    const tShift = getKeyLayerSlots(tEntries, 'shift');
    expect(tShift.primary).toBeNull();
    expect(tShift.ctrlSecondary?.command.id).toBe('edit.puppetWarp');
    expect(tShift.otherLayerCount).toBe(2);

    // Z has Ctrl+Z (Undo) on plain layer AND altDefaultShortcut Ctrl+Shift+Z (Redo) on shift layer
    const zShift = getKeyLayerSlots(index.byKey.get('Z'), 'shift');
    expect(zShift.ctrlSecondary?.command.id).toBe('edit.redo');
    expect(zShift.ctrlSecondary?.isAltDefault).toBe(true);

    // Backspace shows altDefaultShortcut for Clear / Delete Layer alongside Delete
    const bkspPlain = getKeyLayerSlots(index.byKey.get('Backspace'), 'plain');
    expect(bkspPlain.primary?.command.id).toBe('edit.delete');
    expect(bkspPlain.primary?.isAltDefault).toBe(true);

    // Space exposes live modifier holds (Pan, Scrubby Zoom, Rotate)
    const spaceHolds = index.modifierHoldsByKey.get('Space') ?? [];
    expect(spaceHolds.map((h) => h.slot)).toEqual(['space', 'ctrlSpace', 'shiftSpace']);

    // When Alt+Space is mapped (e.g. CSP/SAI/FireAlpaca Rotate), it appears on both Space and Alt
    const altSpaceIndex = buildKeyboardBindingsIndex(
      DEFAULT_COMMANDS,
      {},
      { ...DEFAULT_MODIFIER_KEY_SETTINGS, altSpace: 'rotate' },
      layout
    );
    expect((altSpaceIndex.modifierHoldsByKey.get('Space') ?? []).map((h) => h.slot)).toContain(
      'altSpace'
    );
    expect((altSpaceIndex.modifierHoldsByKey.get('Alt') ?? []).map((h) => h.slot)).toContain(
      'altSpace'
    );

    // US QWERTY includes every default shortcut key (0 off-keyboard)
    expect(index.offKeyboard).toHaveLength(0);
  });

  it('collects off-keyboard bindings into Not on this keyboard for layouts lacking bracket keys', () => {
    const azerty = getKeyboardLayout('azerty-fr', 'windows');
    const index = buildKeyboardBindingsIndex(
      DEFAULT_COMMANDS,
      {},
      DEFAULT_MODIFIER_KEY_SETTINGS,
      azerty
    );
    const offTokens = new Set(index.offKeyboard.map((e) => e.keyToken));
    expect(offTokens.has('[')).toBe(true);
    expect(offTokens.has(']')).toBe(true);
    expect(
      index.offKeyboard.some((e) => e.command.id === 'layer.selectBelow' && e.shortcut === 'Alt+[')
    ).toBe(true);
    expect(
      index.offKeyboard.some((e) => e.command.id === 'layer.selectAbove' && e.shortcut === 'Alt+]')
    ).toBe(true);
  });

  it('round-trips shortcuts JSON export/import and rejects invalid payloads', () => {
    const json = serializeShortcutsExportJson({
      'view.flipHorizontal': 'q',
      'edit.undo': 'Ctrl + Shift + U',
      'tool.frame': '',
    });
    const parsed = parseShortcutsImportJson(json);
    expect(parsed).toEqual({
      'view.flipHorizontal': 'Q',
      'edit.undo': 'Ctrl+Shift+U',
      'tool.frame': '',
    });

    expect(parseShortcutsImportJson('not valid json')).toBeNull();
    expect(parseShortcutsImportJson('[]')).toBeNull();
    expect(parseShortcutsImportJson('{"format":"ink-studio-shortcuts"}')).toBeNull();
    expect(buildShortcutForKey('Q', { ctrl: true, shift: true })).toBe('Ctrl+Shift+Q');
  });
});

// ---------------------------------------------------------------------------
// 2. SettingsModal Visual Keyboard UI Integration Tests
// ---------------------------------------------------------------------------

describe('SettingsModal visual Keyboard Shortcuts view', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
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
  });

  it('switches between List and Keyboard views, expands modal, switches modifier layers, and renders hover tooltips', async () => {
    const onUpdateSettings = vi.fn();
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <SettingsModal
          isOpen={true}
          onClose={() => {}}
          initialTab="shortcuts"
          settings={{ ...DEFAULT_APP_SETTINGS, shortcuts: {} }}
          onUpdateSettings={onUpdateSettings}
          onShowToast={() => {}}
        />
      );
      await Promise.resolve();
    });

    // Starts in familiar List view (preserving existing workflow & tests)
    const dialog = dom.container.findByAttr('data-testid', 'settings-modal-dialog');
    expect(dialog?.getAttribute('data-shortcuts-view')).toBe('list');
    expect(dom.container.findByAttr('data-testid', 'shortcut-keyboard-view')).toBeNull();

    // Switch to Keyboard view
    const keyboardTabBtn = dom.container.findByAttr(
      'data-testid',
      'settings-shortcuts-view-keyboard'
    );
    expect(keyboardTabBtn).not.toBeNull();
    act(() => {
      invokeReactProp(keyboardTabBtn, 'onClick');
    });

    expect(dialog?.getAttribute('data-shortcuts-view')).toBe('keyboard');
    expect(dom.container.findByAttr('data-testid', 'shortcut-keyboard-view')).not.toBeNull();

    // Key T shows Plain 'Text Tool' AND Ctrl+T 'Free Transform'
    const keyT = dom.container.findByAttr('data-testid', 'kbd-key-T');
    expect(keyT).not.toBeNull();
    expect(keyT?.textContent).toContain('Text Tool');
    expect(keyT?.textContent).toContain('Free Transform');

    // Hovering Key T's wrapper reveals tooltip with all 3 bindings (T, Ctrl+T, Ctrl+Shift+T)
    act(() => {
      invokeReactProp(keyT!.parentNode, 'onMouseEnter');
    });
    const tooltipT = dom.container.findByAttr('data-testid', 'kbd-tooltip-T');
    expect(tooltipT).not.toBeNull();
    expect(tooltipT?.textContent).toContain('Text Tool');
    expect(tooltipT?.textContent).toContain('Free Transform');
    expect(tooltipT?.textContent).toContain('Puppet Warp');

    // Switching to Shift layer (via physical Shift keycap click!) shows Puppet Warp on T and Flip View Horizontally on H
    const shiftModKey = dom.container.findByAttr('data-testid', 'kbd-mod-ShiftLeft');
    expect(shiftModKey).not.toBeNull();
    act(() => {
      invokeReactProp(shiftModKey, 'onClick');
    });
    const keyTShift = dom.container.findByAttr('data-testid', 'kbd-key-T');
    expect(keyTShift?.textContent).toContain('Puppet Warp');
    const keyHShift = dom.container.findByAttr('data-testid', 'kbd-key-H');
    expect(keyHShift?.textContent).toContain('Flip View Horizontally');

    // Switching layout to AZERTY shows "Not on this keyboard" with Alt+[ and Alt+]
    const layoutSelect = dom.container.findByAttr('data-testid', 'kbd-layout-select');
    expect(layoutSelect).not.toBeNull();
    act(() => {
      invokeReactProp(layoutSelect, 'onChange', { target: { value: 'azerty-fr' } });
    });
    const offKeyboard = dom.container.findByAttr('data-testid', 'kbd-not-on-keyboard');
    expect(offKeyboard).not.toBeNull();
    expect(offKeyboard?.textContent).toContain('Select Lower Layer');
    expect(offKeyboard?.textContent).toContain('Select Upper Layer');
  });

  it('highlights search matches, assigns commands via Key Inspector, handles conflicts, and supports Undo', async () => {
    const onUpdateSettings = vi.fn();
    const toasts: string[] = [];

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <SettingsModal
          isOpen={true}
          onClose={() => {}}
          initialTab="shortcuts"
          settings={{ ...DEFAULT_APP_SETTINGS, shortcuts: {} }}
          onUpdateSettings={onUpdateSettings}
          onShowToast={(msg) => toasts.push(msg)}
        />
      );
      await Promise.resolve();
    });

    // Switch to Keyboard view
    act(() => {
      invokeReactProp(
        dom.container.findByAttr('data-testid', 'settings-shortcuts-view-keyboard'),
        'onClick'
      );
    });

    // Search "Puppet" -> highlights Key T
    const searchInput = dom.container.findByAttr('data-testid', 'settings-shortcuts-search-input');
    act(() => {
      invokeReactProp(searchInput, 'onChange', { target: { value: 'Puppet' } });
    });
    expect(
      dom.container.findByAttr('data-testid', 'kbd-key-T')?.getAttribute('data-search-match')
    ).toBe('true');
    expect(
      dom.container.findByAttr('data-testid', 'kbd-key-B')?.getAttribute('data-search-match')
    ).toBe('false');

    // Clear search
    act(() => {
      invokeReactProp(
        dom.container.findByAttr('data-testid', 'settings-shortcuts-search-clear'),
        'onClick'
      );
    });

    // Click empty key Q -> opens Key Inspector with Assign panel open
    const keyQ = dom.container.findByAttr('data-testid', 'kbd-key-Q');
    act(() => {
      invokeReactProp(keyQ, 'onClick');
    });
    const inspector = dom.container.findByAttr('data-testid', 'kbd-key-inspector');
    expect(inspector).not.toBeNull();

    // Assign 'Flip View Horizontally' directly to Q
    const assignFlipBtn = dom.container.findByAttr(
      'data-testid',
      'kbd-assign-cmd-view.flipHorizontal'
    );
    expect(assignFlipBtn).not.toBeNull();
    act(() => {
      invokeReactProp(assignFlipBtn, 'onClick');
    });

    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings.mock.calls[0][0].shortcuts['view.flipHorizontal']).toBe('Q');
    // Key Q immediately displays 'Flip View Horizontally'
    expect(dom.container.findByAttr('data-testid', 'kbd-key-Q')?.textContent).toContain(
      'Flip View Horizontally'
    );

    // Click Undo -> restores previous shortcuts (empty overrides)
    const undoBtn = dom.container.findByAttr('data-testid', 'settings-shortcuts-undo-btn');
    expect(undoBtn?.disabled).toBe(false);
    act(() => {
      invokeReactProp(undoBtn, 'onClick');
    });
    expect(onUpdateSettings).toHaveBeenCalledTimes(2);
    expect(onUpdateSettings.mock.calls[1][0].shortcuts).toEqual({});

    // Now test conflict resolution when assigning an already-taken key (T -> Brush Tool)
    act(() => {
      invokeReactProp(dom.container.findByAttr('data-testid', 'kbd-key-T'), 'onClick');
    });
    act(() => {
      invokeReactProp(
        dom.container.findByAttr('data-testid', 'kbd-inspector-toggle-assign'),
        'onClick'
      );
    });
    act(() => {
      invokeReactProp(dom.container.findByAttr('data-testid', 'kbd-assign-cmd-tool.brush'), 'onClick');
    });
    // Conflict banner appears because T is bound to Text Tool
    const conflictBanner = dom.container.findByAttr(
      'data-testid',
      'settings-shortcut-conflict-banner'
    );
    expect(conflictBanner).not.toBeNull();
    expect(conflictBanner?.textContent).toContain('Text Tool');

    // Confirm Replace
    act(() => {
      invokeReactProp(
        dom.container.findByAttr('data-testid', 'settings-shortcut-conflict-replace'),
        'onClick'
      );
    });
    const lastShortcuts =
      onUpdateSettings.mock.calls[onUpdateSettings.mock.calls.length - 1][0].shortcuts;
    expect(lastShortcuts['tool.brush']).toBe('T');
    expect(lastShortcuts['tool.text']).toBe('');
  });

  it('applies a preset with its modifier keys and restores both with one Undo', async () => {
    let settings = { ...DEFAULT_APP_SETTINGS, shortcuts: {} as Record<string, string> };
    const render = () =>
      root!.render(
        <SettingsModal
          isOpen={true}
          onClose={() => {}}
          initialTab="shortcuts"
          settings={settings}
          onUpdateSettings={(next) => {
            settings = next;
          }}
          onShowToast={() => {}}
        />
      );
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      render();
      await Promise.resolve();
    });
    const byId = (id: string) => dom.container.findByAttr('data-testid', id);

    act(() => {
      invokeReactProp(byId('settings-shortcuts-preset-select'), 'onChange', {
        target: { value: 'builtin:krita' },
      });
    });
    expect(settings.shortcuts['tool.pipette']).toBe('P');
    expect(settings.modifierKeys.ctrl).toBe('eyedropper');

    act(() => {
      invokeReactProp(byId('settings-shortcuts-undo-btn'), 'onClick');
    });
    expect(settings.shortcuts).toEqual({});
    expect(settings.modifierKeys).toEqual(DEFAULT_APP_SETTINGS.modifierKeys);
  });

  it('displays the extended numeric keypad by default and assigns Numpad / distinctly from main Slash', async () => {
    const onUpdateSettings = vi.fn();
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <SettingsModal
          isOpen={true}
          onClose={() => {}}
          initialTab="shortcuts"
          settings={{ ...DEFAULT_APP_SETTINGS, shortcuts: {} }}
          onUpdateSettings={onUpdateSettings}
          onShowToast={() => {}}
        />
      );
      await Promise.resolve();
    });

    // Switch to Keyboard view -> extended numeric keypad is visible by default
    act(() => {
      invokeReactProp(
        dom.container.findByAttr('data-testid', 'settings-shortcuts-view-keyboard'),
        'onClick'
      );
    });

    expect(dom.container.findByAttr('data-testid', 'kbd-numpad-section')).not.toBeNull();
    const numDivideKey = dom.container.findByAttr('data-testid', 'kbd-key-Num/');
    const mainSlashKey = dom.container.findByAttr('data-testid', 'kbd-key-/');
    expect(numDivideKey).not.toBeNull();
    expect(mainSlashKey).not.toBeNull();

    // Click Numpad / -> inspect & assign Flip View Horizontally to Num/
    act(() => {
      invokeReactProp(numDivideKey, 'onClick');
    });
    const assignFlipBtn = dom.container.findByAttr(
      'data-testid',
      'kbd-assign-cmd-view.flipHorizontal'
    );
    expect(assignFlipBtn).not.toBeNull();
    act(() => {
      invokeReactProp(assignFlipBtn, 'onClick');
    });

    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings.mock.calls[0][0].shortcuts['view.flipHorizontal']).toBe('Num/');
    // Bound on Numpad /, NOT on main / next to Shift
    expect(dom.container.findByAttr('data-testid', 'kbd-key-Num/')?.textContent).toContain(
      'Flip View Horizontally'
    );
    expect(dom.container.findByAttr('data-testid', 'kbd-key-/')?.textContent).not.toContain(
      'Flip View Horizontally'
    );

    // Recording physical NumpadDivide assigns 'Num/' to the command (NOT '/')
    act(() => {
      invokeReactProp(
        dom.container.findByAttr('data-testid', 'kbd-inspector-rebind-view.flipHorizontal'),
        'onClick'
      );
    });
    act(() => {
      dom.dispatchKeyDown({ key: '/', code: 'NumpadDivide' });
    });
    expect(
      onUpdateSettings.mock.calls[onUpdateSettings.mock.calls.length - 1][0].shortcuts[
        'view.flipHorizontal'
      ]
    ).toBe('Num/');

    // Toggling Numpad hides and restores the numeric keypad cleanly
    const toggleBtn = dom.container.findByAttr('data-testid', 'kbd-numpad-toggle');
    expect(toggleBtn).not.toBeNull();
    act(() => {
      invokeReactProp(toggleBtn, 'onClick');
    });
    expect(dom.container.findByAttr('data-testid', 'kbd-numpad-section')).toBeNull();
    act(() => {
      invokeReactProp(toggleBtn, 'onClick');
    });
    expect(dom.container.findByAttr('data-testid', 'kbd-numpad-section')).not.toBeNull();
  });
});
