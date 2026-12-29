import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TEXT_SETTINGS,
  loadInitialTextSettings,
  normalizeTextLayerForEditing,
  TEXT_SETTINGS_STORAGE_KEY,
} from '../textSettings';
import { interactiveToolBridge, toolStoreActions, useToolStore } from '../../stores/useToolStore';
import { FontFamilySelect } from '../../components/FontFamilySelect';
import { FontsModal } from '../../components/FontsModal';
import { TextEditorOverlay } from '../../components/TextEditorOverlay';
import { ToolOptionsBar } from '../../components/ToolOptionsBar';
import { ToolPropertyInspector } from '../../components/ToolPropertyInspector';
import { selectIsAnyModalOpen, uiStoreActions, useUiStore } from '../../stores/useUiStore';
import { useTextLayerFonts } from '../../hooks/usePrivateFonts';
import { addPrivateFontPaths } from '../privateFonts';
import { LayerItem, TextLayerData, TextSettings } from '../../types/editor';

const rust = vi.hoisted(() => ({
  calls: [] as string[],
  read: async (): Promise<ArrayBuffer> => new ArrayBuffer(4),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args?: { path?: string }) => {
    rust.calls.push(cmd);
    const face = { index: 0, weight: '400', italic: false };
    const font = (id: string, family: string, installed = false) => ({
      id,
      size: 2048,
      faces: [{ ...face, family, names: [family], installed, stretch: installed ? '75%' : '100%' }],
    });
    if (cmd === 'private_fonts_list') return [font('a', 'Letters'), font('c', 'Old', true)];
    if (cmd === 'list_system_fonts') return ['Listed'];
    if (cmd === 'private_fonts_read') return rust.read();
    if (cmd === 'private_fonts_add_path') return { font: font(args!.path!, args!.path!), error: null };
    if (cmd === 'private_fonts_add') {
      const isFirst = rust.calls.filter((c) => c === cmd).length === 1;
      return isFirst ? { font: font('b', 'Second'), error: null } : { font: null, error: 'installed' };
    }
    return null;
  },
}));

interface MiniNode {
  nodeType: number;
  nodeName: string;
  parentNode: MiniElement | null;
  ownerDocument: MiniDocument;
}

class MiniTextNode implements MiniNode {
  public nodeType = 3;
  public nodeName = '#text';
  public nodeValue: string;
  public parentNode: MiniElement | null = null;
  public ownerDocument: MiniDocument;

  constructor(text: string, ownerDocument: MiniDocument) {
    this.nodeValue = text;
    this.ownerDocument = ownerDocument;
  }
}

class MiniCommentNode implements MiniNode {
  public nodeType = 8;
  public nodeName = '#comment';
  public nodeValue: string;
  public parentNode: MiniElement | null = null;
  public ownerDocument: MiniDocument;

  constructor(text: string, ownerDocument: MiniDocument) {
    this.nodeValue = text;
    this.ownerDocument = ownerDocument;
  }
}

class MiniElement extends EventTarget implements MiniNode {
  public nodeType = 1;
  public nodeName: string;
  public tagName: string;
  public namespaceURI = 'http://www.w3.org/1999/xhtml';
  public ownerDocument: MiniDocument;
  public parentNode: MiniElement | null = null;
  public childNodes: MiniNode[] = [];
  public style: Record<string, string> = {};
  public disabled = false;
  public className = '';
  public isContentEditable = false;
  public value = '';
  public type = '';
  public checked = false;
  public selected = false;
  public defaultSelected = false;
  public multiple = false;
  public width = 0;
  public height = 0;
  private attrs = new Map<string, string>();

  get options(): MiniElement[] {
    return this.childNodes.filter(
      (n): n is MiniElement => n instanceof MiniElement && n.tagName === 'OPTION'
    );
  }

  constructor(tag: string, ownerDocument: MiniDocument) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
    if (this.tagName === 'TEXTAREA') this.type = 'textarea';
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n instanceof MiniTextNode ? n.nodeValue : n instanceof MiniElement ? n.textContent : ''))
      .join('');
  }

  set textContent(val: string) {
    this.childNodes = val ? [new MiniTextNode(val, this.ownerDocument)] : [];
  }

  getContext(): null {
    return null;
  }

  setSelectionRange(): void {}

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === 'class') this.className = String(value);
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new Event('focusin', { bubbles: true }));
  }

  attachEvent(): void {}

  detachEvent(): void {}

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }

  override dispatchEvent(event: Event): boolean {
    const path: EventTarget[] = [];
    let cur: MiniElement | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    path.push(this.ownerDocument);
    if (this.ownerDocument.defaultView) {
      path.push(this.ownerDocument.defaultView);
    }

    Object.defineProperty(event, 'target', { value: this, configurable: true });
    for (const node of path) {
      Object.defineProperty(event, 'currentTarget', { value: node, configurable: true });
      EventTarget.prototype.dispatchEvent.call(node, event);
      if (event.cancelBubble) break;
    }
    return !event.defaultPrevented;
  }
}

class MiniDocument extends EventTarget {
  public nodeType = 9;
  public nodeName = '#document';
  public oninput = null;
  public defaultView: EventTarget | null = null;
  public documentElement: MiniElement;
  public body: MiniElement;
  public activeElement: MiniElement | null = null;

  constructor() {
    super();
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createTextNode(text: string): MiniTextNode {
    return new MiniTextNode(text, this);
  }

  createComment(text: string): MiniCommentNode {
    return new MiniCommentNode(text, this);
  }
}

function findElements(root: MiniElement, pred: (el: MiniElement) => boolean): MiniElement[] {
  const result: MiniElement[] = [];
  const walk = (el: MiniElement) => {
    if (pred(el)) result.push(el);
    for (const child of el.childNodes) {
      if (child instanceof MiniElement) walk(child);
    }
  };
  walk(root);
  return result;
}

function findByTestId(root: MiniElement, testId: string): MiniElement | undefined {
  return findElements(root, (el) => el.getAttribute('data-testid') === testId)[0];
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('Text Tool Defaults, Persistence & WYSIWYG Editor', () => {
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  const prevNode = (globalThis as Record<string, unknown>).Node;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  let doc: MiniDocument;
  let container: MiniElement;
  let root: Root;

  beforeEach(() => {
    const storage = createMemoryStorage();
    (globalThis as Record<string, unknown>).localStorage = storage;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const MockHTMLIFrameElement = class HTMLIFrameElement {};
    doc = new MiniDocument();
    const win = Object.assign(new EventTarget(), {
      document: doc,
      localStorage: storage,
      devicePixelRatio: 1,
      getSelection: () => ({
        anchorNode: null,
        anchorOffset: 0,
        focusNode: null,
        focusOffset: 0,
      }),
      HTMLElement: MiniElement,
      HTMLIFrameElement: MockHTMLIFrameElement,
      Element: MiniElement,
      Node: MiniElement,
    });
    doc.defaultView = win;
    container = doc.createElement('div');
    doc.body.appendChild(container);

    (globalThis as Record<string, unknown>).window = win;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).HTMLElement = MiniElement;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = MockHTMLIFrameElement;
    (globalThis as Record<string, unknown>).Element = MiniElement;
    (globalThis as Record<string, unknown>).Node = MiniElement;

    toolStoreActions.resetTextSettings();
    root = createRoot(container as unknown as Element);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = prevHTMLIFrameElement;
    (globalThis as Record<string, unknown>).Element = prevElement;
    (globalThis as Record<string, unknown>).Node = prevNode;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  });

  it('defaults to plain white text without outlines and natural left alignment', () => {
    expect(DEFAULT_TEXT_SETTINGS.color).toBe('#ffffff');
    expect(DEFAULT_TEXT_SETTINGS.outline).toBe(false);
    expect(DEFAULT_TEXT_SETTINGS.align).toBe('left');
    expect(DEFAULT_TEXT_SETTINGS.letterSpacing).toBe(0);
    expect(DEFAULT_TEXT_SETTINGS.opacity).toBe(1);
  });

  it('persists latest text settings to localStorage and restores them cleanly (excluding draft text)', () => {
    toolStoreActions.updateTextSettings({
      text: 'Transient draft',
      fontFamily: "Georgia, 'Times New Roman', serif",
      fontSize: 54,
      lineSpacing: 1.4,
      letterSpacing: 2.5,
      bold: true,
      italic: true,
      underline: true,
      align: 'center',
      color: '#38bdf8',
      outline: true,
      outlineColor: '#111111',
      outlineWidth: 5,
      opacity: 0.85,
    });

    const raw = localStorage.getItem(TEXT_SETTINGS_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed.text).toBeUndefined();
    expect(parsed.maxWidth).toBeUndefined();

    const reloaded = loadInitialTextSettings();
    expect(reloaded.text).toBe('');
    expect(reloaded.fontFamily).toBe("Georgia, 'Times New Roman', serif");
    expect(reloaded.fontSize).toBe(54);
    expect(reloaded.lineSpacing).toBe(1.4);
    expect(reloaded.letterSpacing).toBe(2.5);
    expect(reloaded.bold).toBe(true);
    expect(reloaded.italic).toBe(true);
    expect(reloaded.underline).toBe(true);
    expect(reloaded.align).toBe('center');
    expect(reloaded.color).toBe('#38bdf8');
    expect(reloaded.outline).toBe(true);
    expect(reloaded.outlineWidth).toBe(5);
    expect(reloaded.opacity).toBe(0.85);

    toolStoreActions.resetTextSettings();
    expect(useToolStore.getState().textSettings.color).toBe('#ffffff');
    expect(useToolStore.getState().textSettings.outline).toBe(false);
    expect(loadInitialTextSettings().color).toBe('#ffffff');
    expect(loadInitialTextSettings().outline).toBe(false);
  });

  it('keeps the look of vertical layers saved before tate-chu-yoko existed', () => {
    const legacy: TextLayerData = {
      ...DEFAULT_TEXT_SETTINGS,
      text: '第12話',
      writingMode: 'vertical-rl',
      x: 0,
      y: 0,
    };
    delete legacy.tateChuYoko;

    // Combining "12" would change the saved look, so editing starts with the option off
    expect(normalizeTextLayerForEditing(legacy, 2).tateChuYoko).toBe(0);
    // Nothing to combine: follow the current tool setting instead of silently turning it off
    expect(normalizeTextLayerForEditing({ ...legacy, text: '縦書き' }, 2).tateChuYoko).toBe(2);
    expect(
      normalizeTextLayerForEditing({ ...legacy, writingMode: 'horizontal-tb' }, 2).tateChuYoko
    ).toBe(2);
    // A layer with its own value always wins
    expect(normalizeTextLayerForEditing({ ...legacy, tateChuYoko: 4 }, 2).tateChuYoko).toBe(4);
    expect(normalizeTextLayerForEditing({ ...legacy, tateChuYoko: 0 }, 2).tateChuYoko).toBe(0);
  });

  it('turns tate-chu-yoko on for new text and persists the chosen limit', () => {
    expect(DEFAULT_TEXT_SETTINGS.tateChuYoko).toBe(2);
    toolStoreActions.updateTextSettings({ tateChuYoko: 4 });
    expect(loadInitialTextSettings().tateChuYoko).toBe(4);
    toolStoreActions.updateTextSettings({ tateChuYoko: 7 as never });
    expect(useToolStore.getState().textSettings.tateChuYoko).toBe(4);
    toolStoreActions.resetTextSettings();
    expect(loadInitialTextSettings().tateChuYoko).toBe(2);
  });

  it('supports WYSIWYG on-canvas keyboard shortcuts (Ctrl+B, Ctrl+U, Alt+Arrow nudge, Ctrl+Enter) and delete button', () => {
    let currentSettings: TextSettings = { ...DEFAULT_TEXT_SETTINGS, text: 'Hello' };
    const onUpdateSettings = vi.fn((updater: (prev: TextSettings) => TextSettings) => {
      currentSettings = updater(currentSettings);
    });
    const onMove = vi.fn();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onDelete = vi.fn();

    act(() => {
      root.render(
        <TextEditorOverlay
          x={200}
          y={150}
          settings={currentSettings}
          editingLayerId="text-layer-1"
          primaryColor="#ff0000"
          zoom={1}
          onUpdateSettings={onUpdateSettings}
          onMove={onMove}
          onConfirm={onConfirm}
          onCancel={onCancel}
          onDelete={onDelete}
        />
      );
    });

    const textarea = findByTestId(container, 'text-editor-textarea');
    expect(textarea).toBeDefined();

    const dispatchKeyDown = (
      el: MiniElement,
      init: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }
    ) => {
      const evt = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
        key: init.key,
        ctrlKey: Boolean(init.ctrlKey),
        metaKey: Boolean(init.metaKey),
        altKey: Boolean(init.altKey),
        shiftKey: Boolean(init.shiftKey),
      });
      el.dispatchEvent(evt);
    };

    // Ctrl+B toggles bold
    act(() => {
      dispatchKeyDown(textarea!, { key: 'b', ctrlKey: true });
    });
    expect(currentSettings.bold).toBe(true);

    // Ctrl+U toggles underline
    act(() => {
      dispatchKeyDown(textarea!, { key: 'u', ctrlKey: true });
    });
    expect(currentSettings.underline).toBe(true);

    // Alt+Shift+ArrowRight nudges +10px horizontally
    act(() => {
      dispatchKeyDown(textarea!, { key: 'ArrowRight', altKey: true, shiftKey: true });
    });
    expect(onMove).toHaveBeenCalledWith(210, 150);

    // Ctrl+Enter confirms
    act(() => {
      dispatchKeyDown(textarea!, { key: 'Enter', ctrlKey: true });
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Delete button works for existing text layer
    const deleteBtn = findByTestId(container, 'text-delete-btn');
    expect(deleteBtn).toBeDefined();
    act(() => {
      deleteBtn!.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
    });
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('marks a font as missing once the installed fonts are known', async () => {
    Object.assign((globalThis as Record<string, unknown>).window as object, { __TAURI_INTERNALS__: {} });
    // Every font is as wide as its substitute
    vi.spyOn(MiniElement.prototype, 'getContext').mockReturnValue({
      measureText: () => ({ width: 5 }),
    } as never);
    const label = () => findElements(container, (el) => el.tagName === 'OPTION')[0].textContent;
    for (const [name, expected] of [['Listed', 'Listed'], ['Gone', 'Gone (missing)']]) {
      act(() =>
        root.render(<FontFamilySelect key={name} value={`${name}, serif`} onChange={vi.fn()} className="" />)
      );
      expect(label()).toBe(name);
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
      expect(label()).toBe(expected);
    }
    vi.restoreAllMocks();
    rust.calls = [];
  });

  it('shows the added fonts in the text editor and adds and removes them in the dialog', async () => {
    vi.stubGlobal('FontFace', class {
      load = async () => this;
    });
    Object.assign((globalThis as Record<string, unknown>).window as object, { __TAURI_INTERNALS__: {} });
    const loaded = new Set();
    Object.assign(doc, { fonts: loaded });
    const click = (el: MiniElement) => {
      el.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
    };
    const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

    const onUpdateSettings = vi.fn();
    act(() => {
      root.render(
        <TextEditorOverlay
          x={0}
          y={0}
          settings={{ ...DEFAULT_TEXT_SETTINGS, text: 'Hi', fontFamily: "'Letters', sans-serif" }}
          primaryColor="#000000"
          zoom={1}
          onUpdateSettings={onUpdateSettings}
          onMove={vi.fn()}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />
      );
    });
    await settle();
    // The font of the text is loaded without opening the list
    expect(rust.calls).toEqual(['private_fonts_list', 'private_fonts_read']);
    expect(loaded.size).toBe(1);
    const labels = () => findElements(container, (el) => el.tagName === 'OPTION').map((o) => o.textContent);
    expect(labels()).toContain('Letters');
    expect(labels()).not.toContain('Old');
    act(() => click(findByTestId(container, 'open-fonts-btn')!));
    expect(useUiStore.getState().isFontsModalOpen).toBe(true);
    expect(selectIsAnyModalOpen(useUiStore.getState())).toBe(true);

    // The other two pickers of the text tool
    toolStoreActions.setToolRaw('text');
    for (const picker of [
      <ToolOptionsBar key="bar" forceVisible />,
      <ToolPropertyInspector key="panel" width={220} customBrushes={[]} setCustomBrushes={vi.fn()} />,
    ]) {
      act(() => root.render(picker));
      const select = findElements(container, (el) => el.getAttribute('aria-label') === 'Font Family');
      expect(select).toHaveLength(1);
      expect(findByTestId(container, 'open-fonts-btn')).toBeDefined();
    }

    const onClose = vi.fn();
    act(() => root.render(<FontsModal onClose={onClose} />));
    const rows = () => findElements(container, (el) => el.getAttribute('data-testid') === 'private-font');
    const old = 'OldNot used: this family is installed on this computer now400 / 75% · 2 KB';
    expect(rows().map((r) => r.textContent)).toEqual(['Letters400 · 2 KB', old]);

    const input = findByTestId(container, 'font-files-input')!;
    const file = (name: string) => ({ name, arrayBuffer: async () => new ArrayBuffer(4) });
    Object.assign(input, { files: [file('second.ttf'), file('arial.ttf')], value: 'second.ttf' });
    act(() => void input.dispatchEvent(new Event('change', { bubbles: true })));
    await settle();
    expect(rows()).toHaveLength(3);
    expect(findElements(container, (el) => el.getAttribute('role') === 'alert')[0].textContent).toContain(
      'arial.ttf: This font family is installed'
    );

    const removeButton = findElements(rows()[0], (el) => el.tagName === 'BUTTON')[0];
    act(() => click(removeButton));
    await act(async () => uiStoreActions.resolveAppDialog(false));
    expect(rows()).toHaveLength(3);
    act(() => click(removeButton));
    await act(async () => uiStoreActions.resolveAppDialog(true));
    await settle();
    expect(rows().map((r) => r.textContent)).toEqual([old, 'Second400 · 2 KB']);
    expect(rust.calls).toContain('private_fonts_remove');
    expect(loaded.size).toBe(0);

    // Text layers of an open document load their fonts as well
    const Page = () => {
      useTextLayerFonts([{ id: 't', textData: { fontFamily: 'Arial, Second' } } as LayerItem]);
      return null;
    };
    act(() => root.render(<Page />));
    await settle();
    expect(loaded.size).toBe(1);

    act(() => root.render(<FontsModal onClose={onClose} />));
    const escape = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    act(() => void doc.defaultView!.dispatchEvent(escape));
    expect(onClose).toHaveBeenCalledTimes(1);
    uiStoreActions.setFontsModalOpen(false);
    vi.unstubAllGlobals();
  });

  it('applies an added font only when it is loaded', async () => {
    vi.stubGlobal('FontFace', class {
      load = async () => this;
    });
    Object.assign((globalThis as Record<string, unknown>).window as object, { __TAURI_INTERNALS__: {} });
    Object.assign(doc, { fonts: new Set() });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const showToast = vi.spyOn(uiStoreActions, 'showToast').mockImplementation(() => {});
    await addPrivateFontPaths(['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Broken']);
    const reads: Array<{ ok: () => void; fail: () => void }> = [];
    rust.read = () =>
      new Promise((resolve, reject) => {
        reads.push({ ok: () => resolve(new ArrayBuffer(4)), fail: () => reject(new Error('gone')) });
      });
    const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    const onChange = vi.fn();
    const picker = () =>
      root.render(<FontFamilySelect value="Arial, sans-serif" onChange={onChange} className="" />);
    const select = () => findElements(container, (el) => el.tagName === 'SELECT')[0];
    const isBusy = () => select().getAttribute('aria-busy') === 'true';
    const choose = async (name: string) => {
      Object.assign(select(), { value: `'${name}', sans-serif` });
      act(() => void select().dispatchEvent(new Event('change', { bubbles: true })));
      await settle();
    };
    act(picker);
    await settle();

    await choose('One');
    expect([isBusy(), onChange.mock.calls]).toEqual([true, []]);
    // A newer choice drops the one before
    await choose('Two');
    reads[0].ok();
    await settle();
    expect([isBusy(), onChange.mock.calls]).toEqual([true, []]);
    reads[1].ok();
    await settle();
    expect([isBusy(), onChange.mock.calls]).toEqual([false, [["'Two', sans-serif"]]]);
    // Loaded by now: at once
    Object.assign(select(), { value: "'One', sans-serif" });
    act(() => void select().dispatchEvent(new Event('change', { bubbles: true })));
    expect(onChange).toHaveBeenLastCalledWith("'One', sans-serif");
    onChange.mockClear();
    expect(showToast).not.toHaveBeenCalled();

    // A stored text was opened
    await choose('Three');
    interactiveToolBridge.openText = { isNew: false };
    reads[2].ok();
    await settle();
    expect([isBusy(), onChange.mock.calls]).toEqual([false, []]);
    expect(showToast.mock.calls).toEqual([['The font was still loading and was not applied']]);
    showToast.mockClear();

    await choose('Broken');
    reads[3].fail();
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    expect(showToast.mock.calls).toEqual([['The app cannot draw with this font']]);
    showToast.mockClear();

    // The text was stored
    await choose('Four');
    interactiveToolBridge.openText = undefined;
    act(() => root.render(null));
    reads[4].ok();
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    expect(showToast.mock.calls).toEqual([['The font was still loading and was not applied']]);
    showToast.mockClear();

    // The user chose another font in another picker
    act(picker);
    await settle();
    await choose('Five');
    act(() => root.render(<FontFamilySelect key="other" value="Arial" onChange={onChange} className="" />));
    await settle();
    await choose('One');
    reads[5].ok();
    await settle();
    expect(onChange.mock.calls).toEqual([["'One', sans-serif"]]);
    expect(showToast).not.toHaveBeenCalled();
    onChange.mockClear();

    // Another style of the same text was changed
    await choose('Six');
    act(() => toolStoreActions.updateTextSettings({ bold: true }));
    reads[6].ok();
    await settle();
    expect(onChange.mock.calls).toEqual([["'Six', sans-serif"]]);
    expect(showToast).not.toHaveBeenCalled();
    onChange.mockClear();

    // A font chosen without an open text is for the new text started since, but not for the one after it
    await choose('Seven');
    interactiveToolBridge.openText = { isNew: true };
    reads[7].ok();
    await settle();
    expect(onChange.mock.calls).toEqual([["'Seven', sans-serif"]]);
    expect(showToast).not.toHaveBeenCalled();
    onChange.mockClear();
    await choose('Eight');
    interactiveToolBridge.openText = { isNew: true };
    reads[8].ok();
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    interactiveToolBridge.openText = undefined;
    showToast.mockClear();

    // The new text was stored before the font was there: only the next text gets it
    await choose('Nine');
    interactiveToolBridge.textsStored += 1;
    reads[9].ok();
    await settle();
    expect(onChange.mock.calls).toEqual([["'Nine', sans-serif"]]);
    expect(showToast.mock.calls).toEqual([['The font was still loading and was not applied']]);
    onChange.mockClear();
    showToast.mockClear();

    // Plain White takes the choice back, also when the font is the standard one until then
    await choose('Ten');
    act(() => toolStoreActions.resetTextSettings());
    reads[10].ok();
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    const onUpdateSettings = vi.fn();
    act(() =>
      root.render(
        <TextEditorOverlay
          x={0}
          y={0}
          settings={{ ...DEFAULT_TEXT_SETTINGS, text: 'Hi' }}
          primaryColor="#000000"
          zoom={1}
          onUpdateSettings={onUpdateSettings}
          onMove={vi.fn()}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />
      )
    );
    await settle();
    await choose('Eleven');
    const click = (el: MiniElement) =>
      act(() => void el.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })));
    click(findByTestId(container, 'text-more-style-btn')!);
    click(findElements(container, (el) => el.tagName === 'BUTTON' && el.textContent === 'Plain White')[0]);
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    reads[11].ok();
    await settle();
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(showToast).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
});
