import React, { act, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AnimationTimeline } from '../AnimationTimeline';
import {
  interactiveToolBridge,
  uiStoreActions,
  useAnimationCameraStore,
  useLayerMotionStore,
  useUiStore,
} from '../../stores';
import { AnimationTimeline as TimelineData, LayerItem } from '../../types/editor';
import type { SymbolAction } from '../../utils/layerSymbols';
import {
  AnimationCelInsertMode,
  createDefaultAnimationTimeline,
  getCelSpans,
  setCelSpanDuration,
  setFrameCel,
} from '../../utils/animationEngine';

class MiniNode {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDoc;

  constructor(nodeType: number, ownerDocument: MiniDoc) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(text: string, ownerDocument: MiniDoc) {
    super(3, ownerDocument);
    this.data = String(text);
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
}

class MiniEl extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  disabled = false;
  checked = false;
  selected = false;
  rectWidth = 960;
  listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(tagName: string, ownerDocument: MiniDoc) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get nodeName(): string {
    return this.tagName;
  }
  get className(): string {
    return this.attributes.get('class') || '';
  }
  set className(v: string) {
    this.attributes.set('class', v);
  }
  get id(): string {
    return this.attributes.get('id') || '';
  }
  set id(v: string) {
    this.attributes.set('id', v);
  }
  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof MiniText ? c.data : c instanceof MiniEl ? c.textContent : ''))
      .join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '') this.appendChild(new MiniText(v, this.ownerDocument));
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = String(value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: this.rectWidth,
      bottom: 62,
      width: this.rectWidth,
      height: 62,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }
  findByTestId(id: string): MiniEl | null {
    if (this.getAttribute('data-testid') === id) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.findByTestId(id);
        if (hit) return hit;
      }
    }
    return null;
  }
  findAllByTestIdPrefix(prefix: string): MiniEl[] {
    const out: MiniEl[] = [];
    const tid = this.getAttribute('data-testid');
    if (tid && tid.startsWith(prefix)) out.push(this);
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) out.push(...c.findAllByTestIdPrefix(prefix));
    }
    return out;
  }
}

class MiniInputEl extends MiniEl {}
class MiniTextAreaEl extends MiniEl {}
class MiniSelectEl extends MiniEl {
  get options(): MiniEl[] {
    return this.childNodes.filter(
      (c): c is MiniEl => c instanceof MiniEl && c.tagName === 'OPTION'
    );
  }
}
class MiniIFrameEl extends MiniEl {}

class MiniDoc extends MiniNode {
  defaultView: MiniWin;
  body: MiniEl;
  documentElement: MiniEl;
  activeElement: MiniEl | null = null;
  hidden = false;

  constructor(win: MiniWin) {
    super(9, null as unknown as MiniDoc);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new MiniEl('html', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }

  createElement(tag: string): MiniEl {
    const lower = tag.toLowerCase();
    if (lower === 'input') return new MiniInputEl(tag, this);
    if (lower === 'textarea') return new MiniTextAreaEl(tag, this);
    if (lower === 'select') return new MiniSelectEl(tag, this);
    return new MiniEl(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniEl {
    return new MiniEl(tag, this);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
  querySelector(_sel: string): MiniEl | null {
    return null;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class MiniWin {
  listeners = new Map<string, Set<(e: unknown) => void>>();
  document!: MiniDoc;
  HTMLIFrameElement = MiniIFrameEl;
  HTMLElement = MiniEl;
  Element = MiniEl;
  Node = MiniNode;

  addEventListener(type: string, fn: (e: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string } & Record<string, unknown>): void {
    for (const fn of Array.from(this.listeners.get(ev.type) ?? [])) {
      fn(ev);
    }
  }
  setInterval = globalThis.setInterval.bind(globalThis);
  clearInterval = globalThis.clearInterval.bind(globalThis);
}

function getReactProps(el: MiniEl | null): Record<string, unknown> {
  if (!el) return {};
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function invokeReactProp(el: MiniEl | null, propName: string, ...args: unknown[]): unknown {
  const props = getReactProps(el);
  const fn = props[propName];
  if (typeof fn !== 'function') {
    throw new Error(`Expected React prop ${propName} on ${el?.tagName}`);
  }
  return (fn as (...a: unknown[]) => unknown)(...args);
}

function installMiniDom() {
  const g = globalThis as unknown as Record<string, unknown>;
  const prev = {
    document: g.document,
    window: g.window,
    HTMLElement: g.HTMLElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLTextAreaElement: g.HTMLTextAreaElement,
    HTMLSelectElement: g.HTMLSelectElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Element: g.Element,
    Node: g.Node,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  const win = new MiniWin();
  const doc = new MiniDoc(win);
  win.document = doc;
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  g.document = doc;
  g.window = win;
  g.HTMLElement = MiniEl;
  g.HTMLInputElement = MiniInputEl;
  g.HTMLTextAreaElement = MiniTextAreaEl;
  g.HTMLSelectElement = MiniSelectEl;
  g.HTMLIFrameElement = MiniIFrameEl;
  g.Element = MiniEl;
  g.Node = MiniNode;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    container,
    window: win,
    document: doc,
    cleanup: () => {
      Object.assign(g, prev);
    },
  };
}

function makeLayer(id: string, name: string): LayerItem {
  return {
    id,
    name,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    collapsed: false,
    parentId: null,
  };
}

describe('AnimationTimeline UI — Cel Rearrangement & Individual Frame Counts', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    dom.cleanup();
  });

  const layers: LayerItem[] = [
    makeLayer('pose-1', 'Pose 1'),
    makeLayer('pose-2', 'Pose 2'),
    makeLayer('pose-3', 'Pose 3'),
    makeLayer('auto-named', 'Cel Frame 8'),
  ];

  function createHarness(
    initial: TimelineData,
    onCommit?: (tl: TimelineData) => void,
    handlers?: {
      onAddCel?: (frameIndex: number) => void;
      onCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
      onRenameCel?: (layerId: string, name: string) => void;
      onSymbolAction?: (action: SymbolAction) => string | null;
      onSelectLayer?: (layerId: string) => void;
      onCollectCels?: () => void;
      activeLayerId?: string;
      layers?: LayerItem[];
    }
  ) {
    let latest = initial;
    const Harness: React.FC = () => {
      const [tl, setTl] = useState<TimelineData>(initial);
      const [activeLayerId, setActiveLayerId] = useState(handlers?.activeLayerId ?? '');
      latest = tl;
      return (
        <AnimationTimeline
          timeline={tl}
          onChangeTimeline={(next) => {
            latest = next;
            onCommit?.(next);
            setTl(next);
          }}
          layers={handlers?.layers ?? layers}
          activeLayerId={activeLayerId}
          dimensions={{ width: 800, height: 600 }}
          onAddCel={handlers?.onAddCel ?? (() => {})}
          onCelAction={handlers?.onCelAction}
          onSymbolAction={handlers?.onSymbolAction}
          onCollectCels={handlers?.onCollectCels}
          onSelectCelLayer={(id) => {
            handlers?.onSelectLayer?.(id);
            setActiveLayerId(id);
          }}
          onDeleteCel={() => {}}
          onRenameCel={handlers?.onRenameCel}
        />
      );
    };
    return { Harness, getLatest: () => latest };
  }

  it('displays per-cel frame counts and lets users adjust exposure with +/- buttons and numeric input', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setCelSpanDuration(setFrameCel(initial, 0, 'pose-1'), 0, 3); // F1-F3 (3f)
    initial = setCelSpanDuration(setFrameCel(initial, 3, 'pose-2'), 3, 2); // F4-F5 (2f)
    initial = setFrameCel(initial, 5, 'pose-3'); // F6 (1f)

    const { Harness, getLatest } = createHarness(initial);

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // Individual cel blocks render their own frame counts
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('3f');
    expect(dom.container.findByTestId('animation-cel-frame-count-3')?.textContent).toBe('2f');
    // A single frame has room for one label: the name if the user gave one, else the count
    expect(dom.container.findByTestId('animation-cel-name-5')?.textContent).toBe('Pose 3');

    // Increase Pose 1 frame count via '+' button (3f -> 4f, rippling Pose 2 & Pose 3 right)
    const incBtn = dom.container.findByTestId('animation-cel-duration-inc');
    expect(incBtn).not.toBeNull();
    act(() => {
      invokeReactProp(incBtn, 'onClick');
    });

    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 6, duration: 1, layerId: 'pose-3', celIndex: 3 },
    ]);
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('4f');
    expect(dom.container.findByTestId('animation-cel-frame-count-4')?.textContent).toBe('2f');

    // Decrease Pose 1 frame count via '-' button (4f -> 3f, keeping Pose 2 at frame 4)
    const decBtn = dom.container.findByTestId('animation-cel-duration-dec');
    act(() => {
      invokeReactProp(decBtn, 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 3, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 6, duration: 1, layerId: 'pose-3', celIndex: 3 },
    ]);

    // Typing an explicit frame count in the numeric input updates Pose 1 directly to 6f
    const durInput = dom.container.findByTestId('animation-cel-duration-input');
    act(() => {
      invokeReactProp(durInput, 'onChange', { target: { value: '6' } });
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 6, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 8, duration: 1, layerId: 'pose-3', celIndex: 3 },
    ]);
  });

  it('rearranges drawings via drag-and-drop, right-edge duration drag, Reorder buttons, Shift+Arrows, and cancels drag on Escape', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setCelSpanDuration(setFrameCel(initial, 0, 'pose-1'), 0, 2); // F1-F2 (2f)
    initial = setCelSpanDuration(setFrameCel(initial, 2, 'pose-2'), 2, 2); // F3-F4 (2f)
    initial = setFrameCel(initial, 4, 'pose-3'); // F5 (1f)

    const onCommit = vi.fn();
    const { Harness, getLatest } = createHarness(initial, onCommit);

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // Track rectWidth = 960px over 24 frames -> 40px per frame.
    // 1. Drag Pose 3 (frame 4, x = 180) left onto Pose 1 (frame 0, x = 20)
    onCommit.mockClear();
    const pose3Span = dom.container.findByTestId('animation-cel-span-4');
    expect(pose3Span).not.toBeNull();

    act(() => {
      invokeReactProp(pose3Span, 'onPointerDown', {
        button: 0,
        clientX: 180,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 20 });
    });
    // Live preview updates DOM before pointerup without committing to undo history yet
    expect(onCommit).not.toHaveBeenCalled();
    expect(dom.container.findByTestId('animation-cel-span-0')?.getAttribute('data-cel-layer-id')).toBe('pose-3');

    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 20 });
    });
    // Committed ONCE on pointerup
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 1, layerId: 'pose-3', celIndex: 1 },
      { startFrame: 1, duration: 2, layerId: 'pose-1', celIndex: 2 },
      { startFrame: 3, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);

    // 2. Escape mid-drag cancels cleanly without mutating timeline
    onCommit.mockClear();
    const pose2Span = dom.container.findByTestId('animation-cel-span-3');
    act(() => {
      invokeReactProp(pose2Span, 'onPointerDown', {
        button: 0,
        clientX: 140,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 400 });
    });
    act(() => {
      dom.window.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 400 });
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(getCelSpans(getLatest())[2].startFrame).toBe(3);

    // 3. Drag right edge of Pose 3 (frame 0, 1f) right to x = 160 (4 frames -> duration 4f)
    onCommit.mockClear();
    const resizeHandle = dom.container.findByTestId('animation-cel-resize-handle-0');
    expect(resizeHandle).not.toBeNull();
    act(() => {
      invokeReactProp(resizeHandle, 'onPointerDown', {
        button: 0,
        clientX: 40,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 160 });
    });
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('4f');
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 160 });
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-3', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-1', celIndex: 2 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);

    // 4. Reorder Later button swaps Pose 3 (at frame 0, 4f) past Pose 1 (at frame 4, 2f)
    const moveRightBtn = dom.container.findByTestId('animation-cel-move-right');
    act(() => {
      invokeReactProp(moveRightBtn, 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 2, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 2, duration: 4, layerId: 'pose-3', celIndex: 2 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);

    // 5. Shift+ArrowLeft keyboard shortcut moves Pose 3 back before Pose 1
    act(() => {
      dom.window.dispatchEvent({
        type: 'keydown',
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        shiftKey: true,
        target: dom.document.body,
        preventDefault: vi.fn(),
      });
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-3', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-1', celIndex: 2 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);
  });

  it('triggers Add Cel at playhead and exposes the 6 Split / Duplicate cel actions with accurate disabled states via header menu and right-click', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setCelSpanDuration(setFrameCel(initial, 0, 'pose-1'), 0, 4); // F1-F4 (4f)
    initial = setFrameCel(initial, 4, 'pose-2'); // F5 (1f)

    const onAddCel = vi.fn();
    const onCelAction = vi.fn();
    const { Harness } = createHarness(initial, undefined, { onAddCel, onCelAction });

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // 1. Clicking + Add Cel calls onAddCel with current playhead frame
    const addCelBtn = dom.container.findByTestId('animation-add-cel-btn');
    expect(addCelBtn).not.toBeNull();
    act(() => {
      invokeReactProp(addCelBtn, 'onClick');
    });
    expect(onAddCel).toHaveBeenCalledWith(0);

    // 2. Open header Split/Duplicate menu while playhead is at startFrame (0) of 4f cel (Photo 1 state)
    const actionsBtn = dom.container.findByTestId('animation-cel-actions-btn');
    act(() => {
      invokeReactProp(actionsBtn, 'onClick');
    });
    expect(dom.container.findByTestId('animation-cel-actions-menu')).not.toBeNull();
    expect(dom.container.findByTestId('animation-cel-action-add-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-add-split-halfway')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-add-split-current')?.disabled).toBe(true);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-halfway')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-current')?.disabled).toBe(true);

    // Trigger Duplicate split halfway
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-cel-action-duplicate-split-halfway'), 'onClick');
    });
    expect(onCelAction).toHaveBeenCalledWith('duplicate-split-halfway', 0);
    expect(dom.container.findByTestId('animation-cel-actions-menu')).toBeNull();

    // 3. Move playhead strictly inside Pose 1 (frame 2) and reopen menu -> all 6 options enabled!
    const ruler = dom.container.findByTestId('animation-frame-ruler');
    act(() => {
      invokeReactProp(ruler, 'onPointerDown', {
        button: 0,
        clientX: 100, // 960 / 24 = 40px per frame -> frame 2
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 100 });
    });
    act(() => {
      invokeReactProp(actionsBtn, 'onClick');
    });
    expect(dom.container.findByTestId('animation-cel-action-add-split-current')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-current')?.disabled).toBe(false);
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-cel-action-add-split-current'), 'onClick');
    });
    expect(onCelAction).toHaveBeenCalledWith('add-split-current', 2);

    // 4. Right-click 1-frame Pose 2 -> split actions disabled, add/duplicate after enabled
    const pose2Span = dom.container.findByTestId('animation-cel-span-4');
    act(() => {
      invokeReactProp(pose2Span, 'onContextMenu', {
        clientX: 180,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    expect(dom.container.findByTestId('animation-cel-action-add-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-add-split-halfway')?.disabled).toBe(true);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-halfway')?.disabled).toBe(true);
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-cel-action-duplicate-after'), 'onClick');
    });
    expect(onCelAction).toHaveBeenCalledWith('duplicate-after', 4);
  });

  it('drag-selects multiple cels via marquee (Shift+Drag or Select mode) and simultaneously adds, removes, sets, or edge-drags frames', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setFrameCel(initial, 0, 'pose-1'); // F1 (1f)
    initial = setFrameCel(initial, 1, 'pose-2'); // F2 (1f)
    initial = setFrameCel(initial, 2, 'pose-3'); // F3 (1f)

    const onCommit = vi.fn();
    const { Harness, getLatest } = createHarness(initial, onCommit);

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // 1. Shift+Drag marquee from frame 0 (x=20) to frame 2 (x=100) selects all 3 cels
    const pose1Span = dom.container.findByTestId('animation-cel-span-0');
    act(() => {
      invokeReactProp(pose1Span, 'onPointerDown', {
        button: 0,
        shiftKey: true,
        clientX: 20,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 100 });
    });
    expect(dom.container.findByTestId('animation-cel-marquee')).not.toBeNull();
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 100 });
    });

    expect(dom.container.findByTestId('animation-cel-marquee')).toBeNull();
    expect(dom.container.findByTestId('animation-multi-cel-badge')?.textContent).toBe('3 cels selected');
    expect(dom.container.findByTestId('animation-cel-span-0')?.getAttribute('data-cel-selected')).toBe('true');
    expect(dom.container.findByTestId('animation-cel-span-1')?.getAttribute('data-cel-selected')).toBe('true');
    expect(dom.container.findByTestId('animation-cel-span-2')?.getAttribute('data-cel-selected')).toBe('true');

    // 2. Click batch '+' twice -> 1s -> 2s -> 3s simultaneously while keeping all 3 cels selected!
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-inc'), 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 2, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 2, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 4, duration: 2, layerId: 'pose-3', celIndex: 3 },
    ]);
    expect(dom.container.findByTestId('animation-multi-cel-badge')?.textContent).toBe('3 cels selected');

    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-inc'), 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 3, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 3, duration: 3, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 6, duration: 3, layerId: 'pose-3', celIndex: 3 },
    ]);

    // 3. Click batch '-' -> 3s -> 2s tightly with no blank gaps
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-dec'), 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 2, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 2, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 4, duration: 2, layerId: 'pose-3', celIndex: 3 },
    ]);

    // 4. Drag right edge of ANY selected cel (pose-1, frames 0..1 -> drag to x=160 = 4f, delta +2f) adjusts ALL 3 selected cels simultaneously!
    onCommit.mockClear();
    const batchResizeHandle = dom.container.findByTestId('animation-cel-resize-handle-0');
    act(() => {
      invokeReactProp(batchResizeHandle, 'onPointerDown', {
        button: 0,
        clientX: 80,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 160 });
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('4f');
    expect(dom.container.findByTestId('animation-cel-frame-count-4')?.textContent).toBe('4f');
    expect(dom.container.findByTestId('animation-cel-frame-count-8')?.textContent).toBe('4f');
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 160 });
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 4, duration: 4, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 8, duration: 4, layerId: 'pose-3', celIndex: 3 },
    ]);

    // 5. Clear selection button returns to normal single-cel bar
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-clear-selection-btn'), 'onClick');
    });
    expect(dom.container.findByTestId('animation-multi-cel-badge')).toBeNull();
    expect(dom.container.findByTestId('animation-cel-duration-control')).not.toBeNull();

    // 6. Drag-Select Mode toggle lets pen/mouse users marquee-select directly across cels without holding Shift
    const selectToggle = dom.container.findByTestId('animation-drag-select-toggle');
    act(() => {
      invokeReactProp(selectToggle, 'onClick');
    });
    expect(selectToggle?.getAttribute('aria-pressed')).toBe('true');

    const pose1After = dom.container.findByTestId('animation-cel-span-0');
    act(() => {
      invokeReactProp(pose1After, 'onPointerDown', {
        button: 0,
        clientX: 20,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 220 }); // spans frame 0..5 -> Pose 1 & Pose 2
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 220 });
    });
    expect(dom.container.findByTestId('animation-multi-cel-badge')?.textContent).toBe('2 cels selected');

    // Type '1' in batch numeric input -> sets both Pose 1 & Pose 2 to 1f simultaneously
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-input'), 'onChange', {
        target: { value: '1' },
      });
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 1, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 1, duration: 1, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 2, duration: 4, layerId: 'pose-3', celIndex: 3 },
    ]);
  });

  async function mount(element: React.ReactElement) {
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(element);
      await Promise.resolve();
    });
  }

  it('renames a cel on double-click: Enter saves once, Escape and an unchanged name do nothing', async () => {
    const onRenameCel = vi.fn();
    let initial = { ...createDefaultAnimationTimeline(), totalFrames: 24 };
    initial = setFrameCel(setFrameCel(initial, 3, 'pose-2'), 7, 'auto-named');
    const { Harness } = createHarness(initial, undefined, { onRenameCel });
    await mount(<Harness />);
    expect(dom.container.findByTestId('animation-cel-name-3')?.textContent).toBe('Pose 2');
    expect(dom.container.findByTestId('animation-cel-frame-count-7')?.textContent).toBe('1f');

    const openWith = (value: string) => {
      act(() => {
        invokeReactProp(dom.container.findByTestId('animation-cel-span-3'), 'onDoubleClick', {
          clientX: 100,
        });
      });
      const input = dom.container.findByTestId('animation-cel-rename-input')!;
      input.value = value;
      return input;
    };
    const press = (input: MiniEl, key: string) =>
      act(() => {
        invokeReactProp(input, 'onKeyDown', { key, stopPropagation: vi.fn() });
      });

    press(openWith('Jump'), 'Escape');
    expect(dom.container.findByTestId('animation-cel-rename-input')).toBeNull();
    press(openWith('Pose 2'), 'Enter');
    press(openWith('   '), 'Enter');
    expect(onRenameCel).not.toHaveBeenCalled();

    const input = openWith('  Jump  ');
    act(() => {
      const blur = getReactProps(input).onBlur as () => void;
      invokeReactProp(input, 'onKeyDown', { key: 'Enter', stopPropagation: vi.fn() });
      blur();
    });
    expect(onRenameCel.mock.calls).toEqual([['pose-2', 'Jump']]);
  });

  it('draws only the visible part of a long timeline', async () => {
    let initial: TimelineData = { ...createDefaultAnimationTimeline(), totalFrames: 3600 };
    initial = setFrameCel(setFrameCel(initial, 2, 'pose-1'), 3000, 'pose-2');
    const { Harness } = createHarness(initial);
    await mount(<Harness />);

    expect(dom.container.findByTestId('animation-cel-span-2')).not.toBeNull();
    expect(dom.container.findByTestId('animation-cel-span-3000')).toBeNull();
    expect(dom.container.findByTestId('animation-frame-ruler')!.childNodes.length).toBeLessThan(200);
  });

  it('applies a typed frame total only when it is complete', async () => {
    const initial = { ...createDefaultAnimationTimeline(), totalFrames: 24, currentFrame: 20 };
    const { Harness, getLatest } = createHarness(initial);
    await mount(<Harness />);

    const input = () => dom.container.findByTestId('animation-total-frames-input');
    const type = (value: string) =>
      act(() => {
        invokeReactProp(input(), 'onChange', { target: { value } });
      });
    type('1');
    type('12');
    type('120');
    expect(getLatest()).toMatchObject({ totalFrames: 24, currentFrame: 20 });
    act(() => {
      invokeReactProp(input(), 'onBlur');
    });
    expect(getLatest()).toMatchObject({ totalFrames: 120, currentFrame: 20 });
    type('121');
    expect(getLatest().totalFrames).toBe(121);
  });

  it('moves a sound by whole frames, cancels on Escape and deletes the selected one', async () => {
    const clip = { sourceId: 'audio:missing', trimStart: 0, duration: 1, volume: 1 };
    const initial: TimelineData = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 32,
      audioClips: [
        { ...clip, id: 'voice', name: 'Voice', startFrame: 4 },
        { ...clip, id: 'steps', name: 'Steps', startFrame: 0 },
      ],
    };
    let commits = 0;
    const { Harness, getLatest } = createHarness(initial, () => commits++);
    await mount(<Harness />);
    // The track is 960 px wide: 30 px per frame
    const press = (testId: string, clientX: number) =>
      act(() => {
        invokeReactProp(dom.container.findByTestId(testId), 'onPointerDown', {
          button: 0,
          clientX,
          preventDefault: () => {},
          stopPropagation: () => {},
        });
      });
    const send = (type: string, init: Record<string, unknown> = {}) =>
      act(() => {
        dom.window.dispatchEvent({
          type,
          target: null,
          preventDefault: () => {},
          stopPropagation: () => {},
          ...init,
        });
      });
    const starts = () => getLatest().audioClips!.map((c) => c.startFrame);

    press('animation-audio-clip-voice', 130);
    send('pointermove', { clientX: 130 + 3 * 30 });
    expect(starts()).toEqual([4, 0]);
    send('pointerup');
    expect(starts()).toEqual([7, 0]);

    // The volume is saved once, when the slider is released
    const volume = () => dom.container.findByTestId('animation-audio-volume');
    const commitsBefore = commits;
    for (const value of ['0.8', '0.6']) {
      act(() => invokeReactProp(volume(), 'onChange', { target: { value } }));
    }
    expect(commits).toBe(commitsBefore);
    act(() => invokeReactProp(volume(), 'onPointerUp'));
    expect([commits, getLatest().audioClips![0].volume]).toEqual([commitsBefore + 1, 0.6]);

    press('animation-audio-clip-voice', 220);
    send('pointermove', { clientX: 400 });
    send('keydown', { key: 'Escape' });
    expect(starts()).toEqual([7, 0]);

    press('animation-audio-clip-voice', 220);
    send('pointerup');
    send('keydown', { key: 'Delete' });
    expect(getLatest().audioClips!.map((c) => c.id)).toEqual(['steps']);
    send('keydown', { key: 'Delete' });
    expect(getLatest().audioClips).toHaveLength(1);
  });

  it('adds camera keys on the playhead, moves and deletes them, and keeps them while it is off', async () => {
    let commits = 0;
    const { Harness, getLatest } = createHarness(
      { ...createDefaultAnimationTimeline(), totalFrames: 32 },
      () => commits++
    );
    await mount(<Harness />);
    const find = (testId: string) => dom.container.findByTestId(testId);
    // The track is 960 px wide: 30 px per frame
    const press = (testId: string, clientX: number) =>
      act(() => {
        invokeReactProp(find(testId), 'onPointerDown', {
          button: 0,
          clientX,
          preventDefault: () => {},
          stopPropagation: () => {},
        });
      });
    const send = (type: string, init: Record<string, unknown> = {}) =>
      act(() => {
        dom.window.dispatchEvent({
          type,
          target: null,
          preventDefault: () => {},
          stopPropagation: () => {},
          ...init,
        });
      });
    const click = (testId: string) => act(() => invokeReactProp(find(testId), 'onClick'));
    const type = (testId: string, value: string) => {
      act(() => invokeReactProp(find(testId), 'onChange', { target: { value } }));
      act(() => invokeReactProp(find(testId), 'onBlur'));
    };
    const frames = () => getLatest().camera!.keys.map((k) => k.frame);

    expect(find('animation-camera-row')).toBeNull();
    click('animation-camera-toggle');
    expect(getLatest().camera).toMatchObject({ enabled: true, width: 800, height: 600 });
    expect(useAnimationCameraStore.getState().isSelected).toBe(true);

    // A change on a frame without a key adds one there
    press('animation-camera-row', 10 * 30 + 5);
    expect(getLatest().currentFrame).toBe(10);
    type('animation-camera-zoom', '200');
    expect(getLatest().camera!.keys[1]).toMatchObject({ frame: 10, x: 400, y: 300, zoom: 2 });
    const before = commits;
    type('animation-camera-zoom', '200');
    type('animation-camera-zoom', 'abc');
    expect(commits).toBe(before);

    press('animation-camera-key-10', 315);
    send('pointermove', { clientX: 315 + 90 });
    expect(frames()).toEqual([0, 10]);
    send('pointerup');
    expect(frames()).toEqual([0, 13]);
    expect(commits).toBe(before + 1);

    press('animation-camera-key-13', 405);
    send('pointermove', { clientX: 600 });
    send('keydown', { key: 'Escape' });
    expect(frames()).toEqual([0, 13]);

    // A click goes to the key, Delete removes it, the last one stays
    press('animation-camera-key-13', 405);
    send('pointerup');
    expect(getLatest().currentFrame).toBe(13);
    // The keys belong to a text that opens
    interactiveToolBridge.cancelTextOpening = () => {};
    send('keydown', { key: 'Delete' });
    interactiveToolBridge.cancelTextOpening = undefined;
    expect(frames()).toEqual([0, 13]);
    send('keydown', { key: 'Delete' });
    expect(frames()).toEqual([0]);
    press('animation-camera-key-0', 15);
    send('pointerup');
    send('keydown', { key: 'Delete' });
    expect(frames()).toEqual([0]);

    act(() => useAnimationCameraStore.setState({ isLookingThrough: true }));
    click('animation-camera-toggle');
    expect(getLatest().camera).toMatchObject({ enabled: false, keys: [{ frame: 0 }] });
    expect(find('animation-camera-row')).toBeNull();
    expect(useAnimationCameraStore.getState()).toMatchObject({
      isSelected: false,
      isLookingThrough: false,
    });
  });

  it('animates the active layer, moves its keys and leaves it selected on the canvas', async () => {
    const { Harness, getLatest } = createHarness(
      { ...createDefaultAnimationTimeline(), totalFrames: 32, currentFrame: 4 },
      undefined,
      { activeLayerId: 'pose-2' }
    );
    await mount(<Harness />);
    const find = (testId: string) => dom.container.findByTestId(testId);
    const event = { button: 0, preventDefault: () => {}, stopPropagation: () => {} };
    const press = (testId: string, clientX: number) =>
      act(() => invokeReactProp(find(testId), 'onPointerDown', { ...event, clientX }));
    const send = (type: string, init: Record<string, unknown> = {}) =>
      act(() => dom.window.dispatchEvent({ ...event, type, target: null, ...init }));
    const click = (testId: string) =>
      act(async () => {
        invokeReactProp(find(testId), 'onClick');
        await Promise.resolve();
      });
    const type = (testId: string, value: string) => {
      act(() => invokeReactProp(find(testId), 'onChange', { target: { value } }));
      act(() => invokeReactProp(find(testId), 'onBlur'));
    };
    const motions = () => getLatest().motions!;
    const selected = () => useLayerMotionStore.getState().selectedLayerId;

    await click('animation-motion-add');
    await vi.waitFor(() => expect(selected()).toBe('pose-2'));
    // Without the engine the size of the drawing is unknown: the middle of the canvas
    expect(motions()).toEqual([
      {
        layerId: 'pose-2',
        pivotX: 400,
        pivotY: 300,
        keys: [{ frame: 4, x: 0, y: 0, scale: 1, rotation: 0, easing: 'ease' }],
      },
    ]);

    press('animation-motion-pose-2-row', 10 * 30 + 5);
    expect(getLatest().currentFrame).toBe(10);
    type('animation-motion-x', '120');
    type('animation-motion-scale', '50');
    expect(motions()[0].keys[1]).toMatchObject({ frame: 10, x: 120, scale: 0.5 });
    press('animation-motion-pose-2-key-10', 315);
    send('pointermove', { clientX: 315 + 60 });
    send('pointerup');
    expect(motions()[0].keys.map((k) => k.frame)).toEqual([4, 12]);

    // The same button only selects a motion that is already there
    send('keydown', { key: 'Escape' });
    expect(selected()).toBeNull();
    await click('animation-motion-add');
    expect(selected()).toBe('pose-2');
    expect(motions()).toHaveLength(1);

    // Delete takes the key on the playhead and never the last one
    press('animation-motion-pose-2-key-12', 375);
    send('pointerup');
    send('keydown', { key: 'Delete' });
    expect(motions()[0].keys.map((k) => k.frame)).toEqual([4]);
    press('animation-motion-pose-2-key-4', 135);
    send('pointerup');
    send('keydown', { key: 'Delete' });
    expect(motions()[0].keys).toHaveLength(1);

    // One track is selected at a time
    await click('animation-camera-toggle');
    expect(selected()).toBeNull();
    await click('animation-motion-header-pose-2');
    expect(useAnimationCameraStore.getState().isSelected).toBe(false);
    await click('animation-motion-delete');
    expect(motions()).toEqual([]);
    expect(selected()).toBeNull();
  });

  it('chooses the drawing of a symbol for a frame and goes on drawing on it', async () => {
    const inMouth = (id: string) => ({ ...makeLayer(id, id), parentId: 'mouth' });
    const symbolLayers: LayerItem[] = [
      { ...makeLayer('mouth', 'Mouth'), type: 'folder' },
      inMouth('open'),
      inMouth('closed'),
      makeLayer('cel', 'Cel'),
    ];
    const actions: SymbolAction[] = [];
    const chosen: string[] = [];
    const { Harness, getLatest } = createHarness(
      {
        ...createDefaultAnimationTimeline(),
        totalFrames: 32,
        cels: { 5: 'cel' },
        symbols: [{ layerId: 'mouth', keys: [{ frame: 0, drawing: 'closed', easing: 'hold' }] }],
      },
      undefined,
      {
        layers: symbolLayers,
        activeLayerId: 'closed',
        onSelectLayer: (id) => chosen.push(id),
        onSymbolAction: (action) => {
          actions.push(action);
          return 'symbolId' in action ? action.symbolId : null;
        },
      }
    );
    await mount(<Harness />);
    const find = (testId: string) => dom.container.findByTestId(testId);
    const event = { button: 0, preventDefault: () => {}, stopPropagation: () => {} };
    const goTo = (frame: number) =>
      act(() =>
        invokeReactProp(find('animation-symbol-mouth-row'), 'onPointerDown', {
          ...event,
          clientX: frame * 30 + 5,
        })
      );
    const click = (testId: string) => act(() => invokeReactProp(find(testId), 'onClick'));
    const send = (type: string, init: Record<string, unknown> = {}) =>
      act(() => dom.window.dispatchEvent({ ...event, type, target: null, ...init }));
    const keys = () => getLatest().symbols![0].keys.map((k) => [k.frame, k.drawing]);

    // The button selects the symbol of the active layer instead of making another one
    click('animation-symbol-create');
    expect(actions).toEqual([]);
    goTo(5);
    // Drawing goes on in the symbol, not on the cel of the frame
    expect(chosen).toEqual([]);
    click('animation-symbol-drawing-open');
    expect(keys()).toEqual([
      [0, 'closed'],
      [5, 'open'],
    ]);
    expect(chosen).toEqual(['open']);
    // The drawing that is already shown needs no other key
    goTo(6);
    click('animation-symbol-drawing-open');
    expect(keys()).toHaveLength(2);
    goTo(8);
    click('animation-symbol-nothing');
    expect(keys()[2]).toEqual([8, null]);
    goTo(2);
    expect(chosen).toEqual(['open', 'mouth', 'closed']);

    click('animation-symbol-add');
    click('animation-symbol-duplicate');
    expect(actions).toEqual([
      { type: 'add', symbolId: 'mouth' },
      { type: 'duplicate', symbolId: 'mouth', drawingId: 'closed' },
    ]);

    // Delete belongs to the canvas once one has clicked there
    goTo(8);
    send('pointerdown', { target: null });
    send('keydown', { key: 'Delete' });
    expect(keys()).toHaveLength(3);
    goTo(8);
    send('pointerdown', { target: find('animation-symbol-mouth-row') });
    send('keydown', { key: 'Delete' });
    expect(keys()).toHaveLength(2);
    click('animation-symbol-delete');
    expect(getLatest().symbols).toEqual([]);
  });

  it('stays on another layer while drawing and goes to the cel of a new frame', async () => {
    const chosen: string[] = [];
    const initial = { ...createDefaultAnimationTimeline(), cels: { 0: 'pose-1', 1: 'pose-2' } };
    const handlers = { onSelectLayer: (id: string) => chosen.push(id), layers };
    const { Harness } = createHarness(initial, undefined, handlers);
    await mount(<Harness />);
    expect(chosen).toEqual(['pose-1']);
    // A new thumbnail after a stroke
    handlers.layers = layers.map((l) => ({ ...l, thumbnailUrl: 'data:' }));
    act(() => root!.render(<Harness />));
    expect(chosen).toEqual(['pose-1']);
    const event = { button: 0, preventDefault: () => {}, stopPropagation: () => {} };
    act(() =>
      invokeReactProp(dom.container.findByTestId('animation-frame-ruler'), 'onPointerDown', {
        ...event,
        clientX: 960 / initial.totalFrames + 5,
      })
    );
    expect(chosen).toEqual(['pose-1', 'pose-2']);
  });

  it('switches automatic cels off from the Add Cel menu', async () => {
    const before = useUiStore.getState().appSettings;
    const { Harness } = createHarness(createDefaultAnimationTimeline());
    await mount(<Harness />);
    try {
      act(() => {
        invokeReactProp(dom.container.findByTestId('animation-cel-actions-btn'), 'onClick');
      });
      act(() => {
        invokeReactProp(dom.container.findByTestId('animation-auto-create-cels'), 'onChange', {
          target: { checked: false },
        });
      });
      expect(useUiStore.getState().appSettings.autoCreateAnimationCels).toBe(false);
    } finally {
      act(() => uiStoreActions.updateAppSettings(before));
    }
  });

  it('collects the cels when the user wants them in a folder', async () => {
    const before = useUiStore.getState().appSettings;
    const onCollectCels = vi.fn();
    const { Harness } = createHarness(createDefaultAnimationTimeline(), undefined, {
      onCollectCels,
    });
    await mount(<Harness />);
    const toggle = (checked: boolean) =>
      act(() => {
        invokeReactProp(dom.container.findByTestId('animation-group-cels'), 'onChange', {
          target: { checked },
        });
      });
    try {
      act(() => {
        invokeReactProp(dom.container.findByTestId('animation-cel-actions-btn'), 'onClick');
      });
      toggle(true);
      expect(useUiStore.getState().appSettings.groupAnimationCels).toBe(true);
      expect(onCollectCels).toHaveBeenCalledTimes(1);
      toggle(false);
      expect(useUiStore.getState().appSettings.groupAnimationCels).toBe(false);
      expect(onCollectCels).toHaveBeenCalledTimes(1);
    } finally {
      act(() => uiStoreActions.updateAppSettings(before));
    }
  });
});
