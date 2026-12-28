import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DEFAULT_LAYER_TINT_SWATCHES,
  LAYER_TINT_SWATCHES_STORAGE_KEY,
  addLayerTintSwatch,
  isSameTintSwatchPair,
  loadLayerTintSwatches,
  normalizeHexColor,
  removeLayerTintSwatch,
  saveLayerTintSwatches,
} from '../layerTintSwatches';
import { RightSidebar } from '../../components/RightSidebar';
import { LayerItem } from '../../types/editor';

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(public nodeValue: string, public ownerDocument: MiniDoc) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(public nodeValue: string, public ownerDocument: MiniDoc) {}
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style: Record<string, string> = {};
  className = '';
  disabled = false;
  value = '';
  attrs = new Map<string, string>();
  scrollTop = 0;
  scrollHeight = 200;
  clientHeight = 200;

  constructor(tag: string, public ownerDocument: MiniDoc) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniEl | MiniText | MiniComment | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  get previousSibling(): MiniEl | MiniText | MiniComment | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }
  get children() {
    return this.childNodes.filter((n): n is MiniEl => n.nodeType === 1);
  }
  get textContent(): string {
    return this.childNodes
      .map((n) => (n.nodeType === 3 ? (n as MiniText).nodeValue : n.nodeType === 1 ? (n as MiniEl).textContent : ''))
      .join('');
  }
  set textContent(v: string) {
    this.childNodes = v ? [new MiniText(String(v), this.ownerDocument)] : [];
  }
  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    child: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
    if (name === 'class') this.className = String(val);
    if (name === 'disabled') this.disabled = true;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 240, height: 32, right: 240, bottom: 32, x: 0, y: 0 };
  }
  getContext() {
    return null;
  }
  focus() {}
  blur() {}
  closest(): MiniEl | null {
    return null;
  }
  dispatchEvent(ev: Event): boolean {
    if (!ev.target) {
      Object.defineProperty(ev, 'target', { value: this, configurable: true });
    }
    const res = super.dispatchEvent(ev);
    if (ev.bubbles && this.parentNode) {
      this.parentNode.dispatchEvent(ev);
    }
    return res;
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  body: MiniEl;
  documentElement: MiniEl;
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
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(text: string) {
    return new MiniComment(text, this);
  }
  get activeElement() {
    return this.body;
  }
}

function findAll(root: MiniEl, predicate: (el: MiniEl) => boolean): MiniEl[] {
  const out: MiniEl[] = [];
  const walk = (node: MiniEl) => {
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes) {
      if (child.nodeType === 1) walk(child as MiniEl);
    }
  };
  walk(root);
  return out;
}

function findByTestId(root: MiniEl, testId: string): MiniEl | null {
  return findAll(root, (el) => el.getAttribute('data-testid') === testId)[0] ?? null;
}

function clickEl(el: MiniEl) {
  const ev = new Event('click', { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
}

describe('layerTintSwatches utility', () => {
  const storage = new MemoryStorage();
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;

  beforeEach(() => {
    storage.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: prevLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  it('provides Blue/White and Red/White animation defaults when storage is empty', () => {
    const swatches = loadLayerTintSwatches();
    expect(swatches).toHaveLength(2);
    expect(swatches[0]).toMatchObject({ mainColor: '#1c73c2', subColor: '#ffffff' });
    expect(swatches[1]).toMatchObject({ mainColor: '#d9383a', subColor: '#ffffff' });
  });

  it('normalizes hex colors and avoids adding duplicate Main/Sub pairs', () => {
    expect(normalizeHexColor('#ABC', '#000000')).toBe('#aabbcc');
    expect(normalizeHexColor('invalid', '#1c73c2')).toBe('#1c73c2');
    expect(
      isSameTintSwatchPair({ mainColor: '#1C73C2', subColor: '#FFF' }, '#1c73c2', '#ffffff')
    ).toBe(true);

    const dup = addLayerTintSwatch(DEFAULT_LAYER_TINT_SWATCHES, '#1C73C2', '#FFF');
    expect(dup).toHaveLength(2);

    const added = addLayerTintSwatch(DEFAULT_LAYER_TINT_SWATCHES, '#2E9E5B', '#FEF9C3');
    expect(added).toHaveLength(3);
    expect(added[2]).toMatchObject({ mainColor: '#2e9e5b', subColor: '#fef9c3' });
  });

  it('removes swatches and persists empty lists without resurrecting defaults', () => {
    const afterFirst = removeLayerTintSwatch(DEFAULT_LAYER_TINT_SWATCHES, 'default-blue-white');
    expect(afterFirst).toHaveLength(1);
    const afterAll = removeLayerTintSwatch(afterFirst, 'default-red-white');
    expect(afterAll).toHaveLength(0);
    saveLayerTintSwatches(afterAll);
    expect(loadLayerTintSwatches()).toEqual([]);

    // Corrupt storage falls back safely to defaults
    storage.setItem(LAYER_TINT_SWATCHES_STORAGE_KEY, '{not-json');
    expect(loadLayerTintSwatches()).toHaveLength(2);
  });
});

describe('RightSidebar Layer Tint custom swatches UI', () => {
  const storage = new MemoryStorage();
  const prevGlobals: Record<string, unknown> = {};
  let doc: MiniDoc;
  let container: MiniEl;
  let root: Root | null = null;

  beforeEach(() => {
    storage.clear();
    doc = new MiniDoc();
    container = doc.createElement('div');
    doc.body.appendChild(container);
    prevGlobals.document = globalThis.document;
    prevGlobals.window = globalThis.window;
    prevGlobals.localStorage = (globalThis as Record<string, unknown>).localStorage;
    prevGlobals.HTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement;
    prevGlobals.HTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
    prevGlobals.Element = (globalThis as Record<string, unknown>).Element;
    prevGlobals.Node = (globalThis as Record<string, unknown>).Node;
    prevGlobals.IS_REACT_ACT_ENVIRONMENT = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

    const FakeIFrame = class HTMLIFrameElement {};
    const mockWin = Object.assign(new EventTarget(), {
      document: doc,
      localStorage: storage,
      innerWidth: 1280,
      innerHeight: 800,
      HTMLElement: MiniEl,
      Element: MiniEl,
      Node: MiniEl,
      HTMLIFrameElement: FakeIFrame,
      addEventListener: EventTarget.prototype.addEventListener,
      removeEventListener: EventTarget.prototype.removeEventListener,
      dispatchEvent: EventTarget.prototype.dispatchEvent,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    doc.defaultView = mockWin;

    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'HTMLIFrameElement', {
      value: FakeIFrame,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'HTMLElement', {
      value: MiniEl,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'Element', {
      value: MiniEl,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'Node', {
      value: MiniEl,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: mockWin,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    Object.defineProperty(globalThis, 'document', { value: prevGlobals.document, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: prevGlobals.window, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: prevGlobals.localStorage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'HTMLIFrameElement', { value: prevGlobals.HTMLIFrameElement, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'HTMLElement', { value: prevGlobals.HTMLElement, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'Element', { value: prevGlobals.Element, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'Node', { value: prevGlobals.Node, configurable: true, writable: true });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
  });

  function renderSidebar(layerOverrides: Partial<LayerItem> = {}) {
    const onSetLayerColor = vi.fn();
    const onSetLayerSubColor = vi.fn();
    const layer: LayerItem = {
      id: 'layer-1',
      parentId: null,
      name: 'Rough Sketch',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      alphaLocked: false,
      layerColorEnabled: true,
      layerColor: '#1c73c2',
      layerSubColor: '#ffffff',
      ...layerOverrides,
    };

    const props = {
      hasOpenDocument: true,
      layers: [layer],
      activeLayerId: layer.id,
      onSelectLayer: vi.fn(),
      onAddLayer: vi.fn(),
      onDeleteLayer: vi.fn(),
      onDuplicateLayer: vi.fn(),
      onToggleVisibility: vi.fn(),
      onToggleLock: vi.fn(),
      onToggleAlphaLock: vi.fn(),
      onToggleClipping: vi.fn(),
      onToggleReference: vi.fn(),
      onToggleLayerColor: vi.fn(),
      onSetLayerColor,
      onSetLayerSubColor,
      onApplyLayerColor: vi.fn(),
      onSetOpacity: vi.fn(),
      onSetBlendMode: vi.fn(),
      onRenameLayer: vi.fn(),
      onReorderLayers: vi.fn(),
      historyList: [],
      historyIndex: -1,
      onJumpToHistory: vi.fn(),
      onUndo: vi.fn(),
      onRedo: vi.fn(),
      primaryColor: '#000000',
      secondaryColor: '#ffffff',
      onPrimaryColorChange: vi.fn(),
      onSecondaryColorChange: vi.fn(),
      onSwapColors: vi.fn(),
      isTransparentInk: false,
      onToggleTransparentInk: vi.fn(),
      colorHistory: [],
      onSelectColorFromHistory: vi.fn(),
      activeTool: 'brush' as const,
      isMaskMode: false,
      onSetMaskMode: vi.fn(),
      embeddedSection: 'layers' as const,
    };

    root = createRoot(container as unknown as HTMLElement);
    act(() => {
      root!.render(React.createElement(RightSidebar, props as never));
    });

    // Open the "Tone & Tint" disclosure if it is collapsed
    const tintControls = findByTestId(container, 'layer-tint-controls');
    if (!tintControls) {
      const disclosureBtn = findAll(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Tone & Tint')
      )[0];
      expect(disclosureBtn).toBeTruthy();
      act(() => {
        clickEl(disclosureBtn);
      });
    }

    return { onSetLayerColor, onSetLayerSubColor, props };
  }

  it('applies Blue/White or Red/White swatches, adds custom swatches, and removes swatches', () => {
    const { onSetLayerColor, onSetLayerSubColor } = renderSidebar({
      layerColor: '#2e9e5b',
      layerSubColor: '#fef9c3',
    });

    // Default Blue/White and Red/White swatches are present
    const blueApply = findByTestId(container, 'layer-tint-swatch-apply-default-blue-white');
    const redApply = findByTestId(container, 'layer-tint-swatch-apply-default-red-white');
    expect(blueApply).toBeTruthy();
    expect(redApply).toBeTruthy();

    // Clicking Red/White sets both Main and Sub colors
    act(() => {
      clickEl(redApply!);
    });
    expect(onSetLayerColor).toHaveBeenCalledWith('layer-1', '#d9383a');
    expect(onSetLayerSubColor).toHaveBeenCalledWith('layer-1', '#ffffff');

    // Adding the current custom color pair (#2e9e5b / #fef9c3) adds a third swatch and persists it
    const addBtn = findByTestId(container, 'layer-tint-add-swatch');
    expect(addBtn).toBeTruthy();
    expect(addBtn!.disabled).toBe(false);
    act(() => {
      clickEl(addBtn!);
    });
    const savedAfterAdd = loadLayerTintSwatches();
    expect(savedAfterAdd).toHaveLength(3);
    expect(savedAfterAdd[2]).toMatchObject({ mainColor: '#2e9e5b', subColor: '#fef9c3' });

    // Removing the default blue swatch removes it from UI and storage
    const removeBlueBtn = findByTestId(container, 'layer-tint-swatch-remove-default-blue-white');
    expect(removeBlueBtn).toBeTruthy();
    act(() => {
      clickEl(removeBlueBtn!);
    });
    expect(findByTestId(container, 'layer-tint-swatch-default-blue-white')).toBeNull();
    expect(loadLayerTintSwatches()).toHaveLength(2);
  });
});
