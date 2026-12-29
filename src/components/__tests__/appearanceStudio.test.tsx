import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppearanceStudioDrawer } from '../AppearanceStudioDrawer';
import { SettingsModal } from '../SettingsModal';
import { Header } from '../Header';
import { selectIsAnyModalOpen, uiStoreActions, useUiStore } from '../../stores';
import {
  PICKER_LOOK_PRESET_IDS,
  DEFAULT_APPEARANCE_CONFIG,
  INK_THEME_FORMAT_ID,
  INK_THEME_SCHEMA_VERSION,
  createAppearanceFromPreset,
} from '../../types/appearance';
import {
  CURATED_APPEARANCE_MIXES,
  INK_THEME_CODE_PREFIX,
  decodeThemeShareCode,
  encodeThemeShareCode,
  resolveAppearanceTokens,
  serializeThemePreset,
} from '../../utils/themeEngine';
import { resetInterfaceScaleState } from '../../utils/interfaceScale';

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
  files: FileList | Array<{ name: string; text: () => Promise<string> }> | null = null;
  oninput: ((ev: Event) => void) | null = null;
  onchange: ((ev: Event) => void) | null = null;
  clientWidth = 200;
  clientHeight = 26;
  attrs = new Map<string, string>();
  private _value = '';
  private legacyListeners = new Map<string, Set<(ev: unknown) => void>>();
  capturedPointers = new Set<number>();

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
      left: 1110,
      top: 44,
      width: this.clientWidth,
      height: this.clientHeight,
      right: 1110 + this.clientWidth,
      bottom: 44 + this.clientHeight,
      x: 1110,
      y: 44,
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
    this.dispatchEvent(new Event('focus', { bubbles: false }));
    this.dispatchEvent(new Event('focusin', { bubbles: true }));
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.dispatchEvent(new Event('blur', { bubbles: false }));
    this.dispatchEvent(new Event('focusout', { bubbles: true }));
  }

  select() {}

  click() {
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  }

  attachEvent(eventName: string, listener: (ev: unknown) => void) {
    let set = this.legacyListeners.get(eventName);
    if (!set) {
      set = new Set();
      this.legacyListeners.set(eventName, set);
    }
    set.add(listener);
  }

  detachEvent(eventName: string, listener: (ev: unknown) => void) {
    this.legacyListeners.get(eventName)?.delete(listener);
  }

  fireLegacyPropertyChange(propertyName: string) {
    const set = this.legacyListeners.get('onpropertychange');
    if (!set) return;
    const ev = {
      type: 'propertychange',
      propertyName,
      target: this,
      srcElement: this,
    };
    set.forEach((fn) => fn(ev));
  }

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
    localStorage: g.localStorage,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;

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

function clickEl(el: MiniEl) {
  el.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
}

function firePointer(
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: { clientX?: number; clientY?: number; pointerId?: number; button?: number } = {}
) {
  const ev = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    button: init.button ?? 0,
    pointerId: init.pointerId ?? 1,
    clientX: init.clientX ?? 100,
    clientY: init.clientY ?? 20,
  });
  target.dispatchEvent(ev);
}

function fireKey(target: EventTarget, key: string) {
  const ev = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key,
  });
  target.dispatchEvent(ev);
}

function setInputText(inputEl: MiniEl, nextValue: string) {
  inputEl.focus();
  const nativeSetter = Object.getOwnPropertyDescriptor(MiniEl.prototype, 'value')?.set;
  nativeSetter?.call(inputEl, nextValue);
  inputEl.fireLegacyPropertyChange('value');
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Live Appearance Studio Drawer (Pass 4)', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;
  const origClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    resetInterfaceScaleState();
    dom = installMiniDom();
    useUiStore.reset();
    uiStoreActions.replaceAppearance({ ...DEFAULT_APPEARANCE_CONFIG });
    uiStoreActions.setAppearanceStudioOpen(false);
    uiStoreActions.setSettingsModalOpen(false);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (origClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', origClipboardDescriptor);
    }
    dom.cleanup();
  });

  it('switches curated Look Presets live, mutating :root CSS variables and attributes with no blocking overlay', () => {
    const showToast = vi.fn();
    uiStoreActions.setAppearanceStudioOpen(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer showToast={showToast} />);
    });

    const drawer = dom.container.findByAttr('data-testid', 'appearance-studio-drawer')!;
    expect(drawer).not.toBeNull();
    // Non-blocking floating/docked region (no aria-modal overlay, shortcuts remain active)
    expect(drawer.getAttribute('role')).toBe('region');
    expect(drawer.getAttribute('aria-modal')).toBeNull();
    expect(selectIsAnyModalOpen(useUiStore.getState())).toBe(false);

    // All 6 picker Look Presets are rendered (Ink Noir replaces Sumi Sepia's card)
    for (const presetId of PICKER_LOOK_PRESET_IDS) {
      expect(dom.container.findByAttr('data-testid', `look-preset-${presetId}`)).not.toBeNull();
    }

    const docEl = dom.mockDoc.documentElement;
    expect(docEl.getAttribute('data-look-preset')).toBe('ink-noir');
    expect(docEl.style.getPropertyValue('--ui-bg-panel')).toBe('#151610');
    expect(dom.container.findByAttr('data-testid', 'look-preset-sumi-sepia')).toBeNull();

    // Click Warm Paper Light -> immediate live mutation on :root
    const warmBtn = dom.container.findByAttr('data-testid', 'look-preset-warm-paper-light')!;
    act(() => clickEl(warmBtn));

    const expectedWarm = resolveAppearanceTokens(createAppearanceFromPreset('warm-paper-light'));
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('warm-paper-light');
    expect(docEl.getAttribute('data-color-scheme')).toBe('light');
    expect(docEl.getAttribute('data-look-preset')).toBe('warm-paper-light');
    expect(docEl.style.getPropertyValue('--ui-bg-panel')).toBe(
      expectedWarm.tokens['--ui-bg-panel']
    );
    expect(docEl.style.getPropertyValue('--ui-text-primary')).toBe(
      expectedWarm.tokens['--ui-text-primary']
    );

    // Click Studio Neutral 18% -> strictly neutral dark mid-grey
    const neutral18Btn = dom.container.findByAttr('data-testid', 'look-preset-studio-neutral-18')!;
    act(() => clickEl(neutral18Btn));
    expect(docEl.getAttribute('data-look-preset')).toBe('studio-neutral-18');
    expect(docEl.getAttribute('data-color-scheme')).toBe('dark');

    // Escape closes the drawer cleanly
    act(() => fireKey(dom.winTarget, 'Escape'));
    expect(useUiStore.getState().isAppearanceStudioOpen).toBe(false);
    expect(dom.container.findByAttr('data-testid', 'appearance-studio-drawer')).toBeNull();
  });

  it('cycles curated harmonious mixes via Mix button, supports Undo last tweak and Reset to Default', () => {
    const showToast = vi.fn();
    uiStoreActions.setAppearanceStudioOpen(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer showToast={showToast} />);
    });

    const undoBtn = () => dom.container.findByAttr('data-testid', 'appearance-undo-btn')!;
    const mixBtn = () => dom.container.findByAttr('data-testid', 'appearance-mix-btn')!;
    const resetBtn = () => dom.container.findByAttr('data-testid', 'appearance-reset-btn')!;

    expect(undoBtn().disabled).toBe(true);

    // Every curated mix meets WCAG AA contrast
    for (const mix of CURATED_APPEARANCE_MIXES) {
      const resolved = resolveAppearanceTokens({
        ...DEFAULT_APPEARANCE_CONFIG,
        lookPreset: 'custom',
        baseLookPreset: mix.baseLookPreset,
        surfaceBrightness: mix.surfaceBrightness,
        surfaceContrast: mix.surfaceContrast,
        surfaceWarmth: mix.surfaceWarmth,
        accent: mix.accent,
        chromeStyle: mix.chromeStyle,
        cornerRadius: mix.cornerRadius,
        canvasMatteMode: mix.canvasMatteMode,
        borderCrispness: mix.borderCrispness,
      });
      expect(resolved.contrast.primaryOnPanel).toBeGreaterThanOrEqual(4.5);
    }

    // Mix 1 -> Kyoto Sumi
    act(() => clickEl(mixBtn()));
    const afterMix1 = useUiStore.getState().appSettings.appearance;
    expect(afterMix1.lookPreset).toBe('custom');
    expect(afterMix1.accent).toBe(CURATED_APPEARANCE_MIXES[0].accent);
    expect(showToast).toHaveBeenCalledWith(`Look Mix: ${CURATED_APPEARANCE_MIXES[0].name}`);
    expect(undoBtn().disabled).toBe(false);

    // Mix 2 -> next distinct curated look
    act(() => clickEl(mixBtn()));
    const afterMix2 = useUiStore.getState().appSettings.appearance;
    expect(afterMix2.accent).toBe(CURATED_APPEARANCE_MIXES[1].accent);
    expect(afterMix2).not.toEqual(afterMix1);

    // Undo restores Mix 1
    act(() => clickEl(undoBtn()));
    expect(useUiStore.getState().appSettings.appearance).toEqual(afterMix1);

    // Reset restores factory Ink Noir defaults and pushes prior state to undo stack
    act(() => clickEl(resetBtn()));
    expect(useUiStore.getState().appSettings.appearance).toEqual(DEFAULT_APPEARANCE_CONFIG);
    expect(dom.mockDoc.documentElement.getAttribute('data-look-preset')).toBe('ink-noir');
    expect(showToast).toHaveBeenCalledWith('Appearance reset to Ink Noir');

    // Can even undo a Reset!
    act(() => clickEl(undoBtn()));
    expect(useUiStore.getState().appSettings.appearance).toEqual(afterMix1);
  });

  it('temporarily previews original theme on Compare Original pointerdown and restores draft on pointerup', () => {
    uiStoreActions.setAppearanceStudioOpen(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer />);
    });

    const docEl = dom.mockDoc.documentElement;
    // Initial theme when opened is Ink Noir (dark, #151610)
    expect(docEl.getAttribute('data-color-scheme')).toBe('dark');
    expect(docEl.style.getPropertyValue('--ui-bg-panel')).toBe('#151610');

    // Switch live draft to Daylight Crisp (light)
    const daylightBtn = dom.container.findByAttr('data-testid', 'look-preset-daylight-crisp')!;
    act(() => clickEl(daylightBtn));

    const daylightTokens = resolveAppearanceTokens(
      createAppearanceFromPreset('daylight-crisp')
    ).tokens;
    expect(docEl.getAttribute('data-color-scheme')).toBe('light');
    expect(docEl.style.getPropertyValue('--ui-bg-panel')).toBe(daylightTokens['--ui-bg-panel']);

    const compareBtn = dom.container.findByAttr('data-testid', 'appearance-compare-btn')!;

    // Hold pointerdown -> temporarily previews original dark Ink Noir on :root
    act(() => firePointer(compareBtn, 'pointerdown'));
    expect(docEl.getAttribute('data-color-scheme')).toBe('dark');
    expect(docEl.style.getPropertyValue('--ui-bg-panel')).toBe('#151610');
    expect(
      dom.container.findByAttr('data-testid', 'appearance-studio-drawer')?.getAttribute('data-comparing')
    ).toBe('true');
    // Underlying draft in store remains Daylight Crisp
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('daylight-crisp');

    // Release pointerup -> restores live Daylight Crisp draft on :root
    act(() => firePointer(compareBtn, 'pointerup'));
    expect(docEl.getAttribute('data-color-scheme')).toBe('light');
    expect(docEl.style.getPropertyValue('--ui-bg-panel')).toBe(daylightTokens['--ui-bg-panel']);
    expect(
      dom.container.findByAttr('data-testid', 'appearance-studio-drawer')?.getAttribute('data-comparing')
    ).toBe('false');
  });

  it('updates all 4 Tier-2 live axes (Surface, Chrome, Density/Scale, Controls) and keeps Interface Scale commit non-thrashing', async () => {
    uiStoreActions.setAppearanceStudioOpen(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer />);
    });

    const docEl = dom.mockDoc.documentElement;

    // 1. Surface tab: Accent pigment, Warmth neutral snap, Canvas Matte Mid 18%
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-accent-vermilion')!));
    expect(useUiStore.getState().appSettings.appearance.accent).toBe('vermilion');

    const warmthSlider = dom.container.findByAttr('data-testid', 'appearance-warmth-slider')!;
    act(() => fireKey(warmthSlider, 'ArrowRight'));
    expect(useUiStore.getState().appSettings.appearance.surfaceWarmth).toBe(
      DEFAULT_APPEARANCE_CONFIG.surfaceWarmth + 1
    );
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-warmth-neutral-btn')!));
    expect(useUiStore.getState().appSettings.appearance.surfaceWarmth).toBe(0);

    const matteGroup = dom.container.findByAttr('data-testid', 'appearance-matte-mode')!;
    const mid18Btn = matteGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Mid 18%')[0]!;
    act(() => clickEl(mid18Btn));
    expect(docEl.style.getPropertyValue('--ui-canvas-matte')).toBe('#757575');

    // 2. Chrome tab: Panel Style -> Islands, Corner Radius -> Sharp
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-tab-chrome')!));
    const chromeGroup = dom.container.findByAttr('data-testid', 'appearance-chrome-style')!;
    const islandsBtn = chromeGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Islands')[0]!;
    act(() => clickEl(islandsBtn));
    expect(docEl.getAttribute('data-chrome-style')).toBe('islands');
    expect(docEl.style.getPropertyValue('--ui-panel-gap')).toBe('6px');

    const radiusGroup = dom.container.findByAttr('data-testid', 'appearance-corner-radius')!;
    const sharpBtn = radiusGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Sharp')[0]!;
    act(() => clickEl(sharpBtn));
    expect(docEl.getAttribute('data-radius')).toBe('sharp');
    expect(docEl.style.getPropertyValue('--ui-radius-sm')).toBe('2px');

    // 3. Density tab: Density -> Compact, Interface Scale drag commits only on pointerup + quick chip
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-tab-density')!));
    const densityGroup = dom.container.findByAttr('data-testid', 'appearance-density')!;
    const compactBtn = densityGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Compact')[0]!;
    act(() => clickEl(compactBtn));
    expect(docEl.getAttribute('data-density')).toBe('compact');
    expect(docEl.style.getPropertyValue('--ui-control-height')).toBe('22px');

    // Dragging Interface Scale slider updates draft without thrashing store until pointerup
    const scaleSlider = dom.container.findByAttr('data-testid', 'appearance-interface-scale-slider')!;
    act(() => {
      firePointer(scaleSlider, 'pointerdown', { clientX: 1110 + 100 });
      firePointer(scaleSlider, 'pointermove', { clientX: 1110 + 150 });
    });
    expect(useUiStore.getState().appSettings.interfaceScale).toBe(100);
    act(() => {
      firePointer(scaleSlider, 'pointerup', { clientX: 1110 + 150 });
    });
    expect(useUiStore.getState().appSettings.interfaceScale).toBeGreaterThan(100);

    // Quick preset chip 125% commits immediately
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-scale-chip-125')!));
    expect(useUiStore.getState().appSettings.interfaceScale).toBe(125);
    expect(docEl.getAttribute('data-ui-scale')).toBe('125');

    // Typography & Icon Weight
    const fontGroup = dom.container.findByAttr('data-testid', 'appearance-font-profile')!;
    const techBtn = fontGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Technical')[0]!;
    act(() => clickEl(techBtn));
    expect(docEl.style.getPropertyValue('--ui-font-sans')).toContain('IBM Plex Sans');

    const iconGroup = dom.container.findByAttr('data-testid', 'appearance-icon-weight')!;
    const boldIconBtn = iconGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Bold 1.85')[0]!;
    act(() => clickEl(boldIconBtn));
    expect(docEl.style.getPropertyValue('--ui-icon-stroke')).toBe('1.85');

    // 4. Controls tab: Slider Style -> Classic Track, Brush List View -> Grid, Layer Thumbs -> Large
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-tab-controls')!));
    const sliderStyleGroup = dom.container.findByAttr('data-testid', 'appearance-slider-style')!;
    const trackBtn = sliderStyleGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Classic Track')[0]!;
    act(() => clickEl(trackBtn));
    expect(docEl.getAttribute('data-slider-style')).toBe('track');

    const brushGroup = dom.container.findByAttr('data-testid', 'appearance-brush-list-style')!;
    const gridBtn = brushGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Grid')[0]!;
    act(() => clickEl(gridBtn));
    expect(useUiStore.getState().appSettings.appearance.brushListStyle).toBe('grid');

    const tipsBtn = brushGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Tips')[0]!;
    act(() => clickEl(tipsBtn));
    expect(useUiStore.getState().appSettings.appearance.brushListStyle).toBe('tips');

    const thumbGroup = dom.container.findByAttr('data-testid', 'appearance-layer-thumb-size')!;
    const largeBtn = thumbGroup.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Large')[0]!;
    act(() => clickEl(largeBtn));
    expect(useUiStore.getState().appSettings.appearance.layerThumbSize).toBe('large');
  });

  it('supports Tier-3 token overrides with live WCAG warning, theme code copy/paste validation, and .inktheme file import', async () => {
    const showToast = vi.fn();
    let copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedText = text;
        }),
      },
    });

    uiStoreActions.setAppearanceStudioOpen(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer showToast={showToast} />);
    });

    // Expand collapsed Tier-3 Advanced & Share accordion
    const accordion = dom.container.findByAttr('data-testid', 'appearance-advanced-accordion')!;
    expect(accordion.getAttribute('data-open')).toBe('false');
    const accordionBtn = accordion.findAll((el) => el.tagName === 'BUTTON')[0]!;
    act(() => clickEl(accordionBtn));
    expect(accordion.getAttribute('data-open')).toBe('true');

    // WCAG badge shows healthy AAA contrast by default
    expect(dom.container.findByAttr('data-testid', 'appearance-wcag-badge')?.textContent).toContain('AAA');

    // Colors live in the Surface tab, grouped; open Text & Icons
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-color-group-toggle-text')!));

    // The Icons row drives the muted icon token that toolbar and panel icons use
    act(() => setInputText(dom.container.findByAttr('data-testid', 'token-input---ui-icon-muted')!, '#f0f0f0'));
    expect(dom.mockDoc.documentElement.style.getPropertyValue('--ui-icon-muted')).toBe('#f0f0f0');
    act(() => clickEl(dom.container.findByAttr('data-testid', 'token-reset---ui-icon-muted')!));
    expect(dom.mockDoc.documentElement.style.getPropertyValue('--ui-icon-muted')).not.toBe('#f0f0f0');
    expect(dom.container.findByAttr('data-testid', 'token-input---ui-icon-default')).not.toBeNull();

    // Override Primary Text to low-contrast dark grey -> triggers Low contrast warning
    const primaryTextInput = dom.container.findByAttr('data-testid', 'token-input---ui-text-primary')!;
    act(() => setInputText(primaryTextInput, '#262626'));
    expect(dom.mockDoc.documentElement.style.getPropertyValue('--ui-text-primary')).toBe('#262626');
    expect(dom.container.findByAttr('data-testid', 'appearance-wcag-badge')?.textContent).toContain(
      'Low contrast warning'
    );

    // Individual reset restores AAA contrast
    act(() => clickEl(dom.container.findByAttr('data-testid', 'token-reset---ui-text-primary')!));
    expect(dom.container.findByAttr('data-testid', 'appearance-wcag-badge')?.textContent).toContain('AAA');

    // Copy Theme Code produces a valid compact INKTHEME1:... string
    await act(async () => {
      clickEl(dom.container.findByAttr('data-testid', 'appearance-copy-code-btn')!);
    });
    expect(copiedText.startsWith(INK_THEME_CODE_PREFIX)).toBe(true);
    expect(decodeThemeShareCode(`\`${copiedText}\``).ok).toBe(true);

    // Open Paste Code panel and reject malformed / malicious input
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-paste-code-btn')!));
    const pasteInput = dom.container.findByAttr('data-testid', 'appearance-paste-code-input')!;
    const applyCodeBtn = dom.container.findByAttr('data-testid', 'appearance-apply-code-btn')!;

    act(() => setInputText(pasteInput, 'INKTHEME1:!!!not-base64!!!'));
    act(() => clickEl(applyCodeBtn));
    expect(dom.container.findByAttr('data-testid', 'appearance-paste-code-error')).not.toBeNull();
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('ink-noir');

    // Reject CSS injection JSON pasted directly
    const maliciousJson = JSON.stringify({
      format: INK_THEME_FORMAT_ID,
      version: INK_THEME_SCHEMA_VERSION,
      name: 'Evil',
      appearance: {
        tokenOverrides: { '--ui-bg-panel': 'url(javascript:alert(1))' },
      },
    });
    act(() => setInputText(pasteInput, maliciousJson));
    act(() => clickEl(applyCodeBtn));
    expect(dom.container.findByAttr('data-testid', 'appearance-paste-code-error')?.textContent).toContain(
      'Invalid or unsafe color'
    );

    // Apply valid Discord-pasted code for Sumi Sepia + Matcha
    const sharedCode = encodeThemeShareCode(
      createAppearanceFromPreset('sumi-sepia', { accent: 'matcha', chromeStyle: 'islands' }),
      { name: 'Discord Matcha Sumi' }
    );
    act(() => setInputText(pasteInput, `\`\`\`\n${sharedCode}\n\`\`\``));
    act(() => clickEl(applyCodeBtn));
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('sumi-sepia');
    expect(useUiStore.getState().appSettings.appearance.accent).toBe('matcha');
    expect(dom.mockDoc.documentElement.getAttribute('data-chrome-style')).toBe('islands');
    expect(showToast).toHaveBeenCalledWith('Applied theme "Discord Matcha Sumi"');

    // File import validates and applies .inktheme JSON
    const fileInput = dom.container.findByAttr('data-testid', 'appearance-import-file-input')!;
    const validFileText = serializeThemePreset(
      createAppearanceFromPreset('obsidian-oled', { accent: 'ochre' }),
      { name: 'Imported Obsidian Ochre' }
    );
    fileInput.files = [{ name: 'obsidian.inktheme', text: async () => validFileText }];
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('obsidian-oled');
    expect(useUiStore.getState().appSettings.appearance.accent).toBe('ochre');
    expect(showToast).toHaveBeenCalledWith('Imported theme "Imported Obsidian Ochre"');

    // Corrupt .inktheme file import is rejected cleanly without mutating active theme
    fileInput.files = [{ name: 'corrupt.inktheme', text: async () => '{ invalid json' }];
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('obsidian-oled');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('Import failed:'));
  });

  it('shows the current look, reverts edits in one click, and saves/applies/removes My Looks', () => {
    const showToast = vi.fn();
    uiStoreActions.setAppearanceStudioOpen(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer showToast={showToast} />);
    });

    const currentLook = () => dom.container.findByAttr('data-testid', 'appearance-current-look')!;
    const revertBtn = () => dom.container.findByAttr('data-testid', 'appearance-revert-look-btn');
    expect(currentLook().textContent).toContain('Ink Noir');
    expect(revertBtn()).toBeNull();

    // Edit a dial -> marked Edited, Revert appears
    const warmthSlider = dom.container.findByAttr('data-testid', 'appearance-warmth-slider')!;
    act(() => fireKey(warmthSlider, 'ArrowRight'));
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('custom');
    expect(currentLook().textContent).toContain('Edited');

    // Save the edited look under a custom name
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-save-look-btn')!));
    const nameInput = dom.container.findByAttr('data-testid', 'appearance-save-look-input')!;
    act(() => setInputText(nameInput, 'Night Shift'));
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-save-look-confirm')!));
    expect(showToast).toHaveBeenCalledWith('Saved look "Night Shift"');
    const saved = JSON.parse(localStorage.getItem('ink_studio_saved_looks') ?? '[]');
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('Night Shift');
    const editedAppearance = useUiStore.getState().appSettings.appearance;

    // Revert returns to the untouched Ink Noir preset
    act(() => clickEl(revertBtn()!));
    expect(useUiStore.getState().appSettings.appearance.lookPreset).toBe('ink-noir');
    expect(useUiStore.getState().appSettings.appearance.surfaceWarmth).toBe(
      DEFAULT_APPEARANCE_CONFIG.surfaceWarmth
    );
    expect(revertBtn()).toBeNull();

    // One click re-applies the saved look
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-saved-look-apply')!));
    expect(useUiStore.getState().appSettings.appearance).toEqual(editedAppearance);

    // Remove it
    act(() => clickEl(dom.container.findByAttr('data-testid', 'appearance-saved-look-delete')!));
    expect(dom.container.findByAttr('data-testid', 'appearance-saved-look')).toBeNull();
    expect(JSON.parse(localStorage.getItem('ink_studio_saved_looks') ?? '[]')).toHaveLength(0);
  });

  it('supports dragging the header to float and re-docking back to the right edge', () => {
    uiStoreActions.setAppearanceStudioOpen(true);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<AppearanceStudioDrawer />);
    });

    const drawer = () => dom.container.findByAttr('data-testid', 'appearance-studio-drawer')!;
    const handle = dom.container.findByAttr('data-testid', 'appearance-studio-drag-handle')!;
    expect(drawer().getAttribute('data-docked')).toBe('true');

    // Drag left by 300px to float over canvas
    act(() => {
      firePointer(handle, 'pointerdown', { clientX: 1200, clientY: 56 });
      firePointer(dom.winTarget, 'pointermove', { clientX: 900, clientY: 110 });
      firePointer(dom.winTarget, 'pointerup', { clientX: 900, clientY: 110 });
    });

    expect(drawer().getAttribute('data-docked')).toBe('false');
    const dockBtn = dom.container.findByAttr('data-testid', 'appearance-dock-btn')!;
    expect(dockBtn).not.toBeNull();

    // Click re-dock button to snap back to right edge
    act(() => clickEl(dockBtn));
    expect(drawer().getAttribute('data-docked')).toBe('true');
  });

  it('opens Live Appearance Studio from SettingsModal (closing Settings cleanly) and preserves all Settings scale hooks + Header toggle', () => {
    const showToast = vi.fn();
    uiStoreActions.setSettingsModalOpen(true);

    const Harness: React.FC = () => {
      const isSettingsOpen = useUiStore((s) => s.isSettingsModalOpen);
      const isStudioOpen = useUiStore((s) => s.isAppearanceStudioOpen);
      const appSettings = useUiStore((s) => s.appSettings);
      return (
        <div>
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
            isAppearanceStudioOpen={isStudioOpen}
            onToggleAppearanceStudio={() => uiStoreActions.toggleAppearanceStudio()}
            onOpenSettings={() => uiStoreActions.setSettingsModalOpen(true)}
          />
          <SettingsModal
            isOpen={isSettingsOpen}
            onClose={() => uiStoreActions.setSettingsModalOpen(false)}
            onOpenAppearanceStudio={() => uiStoreActions.setAppearanceStudioOpen(true)}
            settings={appSettings}
            onUpdateSettings={(next) => uiStoreActions.updateAppSettings(next)}
            onShowToast={showToast}
          />
          <AppearanceStudioDrawer showToast={showToast} />
        </div>
      );
    };

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
    });

    // SettingsModal is open and preserves all existing interface scale data-testid hooks
    expect(dom.container.findByAttr('data-testid', 'settings-interface-size-section')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'settings-interface-scale-slider')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'settings-interface-scale-input')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'settings-interface-scale-dec')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'settings-interface-scale-inc')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'settings-interface-scale-reset')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'settings-interface-scale-preset-125')).not.toBeNull();

    // Clicking "Open Live Appearance Studio" closes SettingsModal and opens AppearanceStudioDrawer
    const openLiveBtn = dom.container.findByAttr(
      'data-testid',
      'settings-open-appearance-studio-btn'
    )!;
    expect(openLiveBtn).not.toBeNull();
    act(() => clickEl(openLiveBtn));

    expect(useUiStore.getState().isSettingsModalOpen).toBe(false);
    expect(useUiStore.getState().isAppearanceStudioOpen).toBe(true);
    expect(dom.container.findByAttr('data-testid', 'appearance-studio-drawer')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'settings-interface-size-section')).toBeNull();

    // Header Appearance button reflects active state and toggles the drawer closed
    const headerBtn = dom.container.findByAttr('data-testid', 'header-appearance-btn')!;
    expect(headerBtn.getAttribute('aria-pressed')).toBe('true');
    act(() => clickEl(headerBtn));
    expect(useUiStore.getState().isAppearanceStudioOpen).toBe(false);
    expect(dom.container.findByAttr('data-testid', 'appearance-studio-drawer')).toBeNull();
  });
});
