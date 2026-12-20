import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewCanvasModal } from '../NewCanvasModal';
import { WELCOME_NOTEBOOK_QUICK_PRESETS, WELCOME_QUICK_PRESETS } from '../WelcomeScreen';
import type { NewCanvasOptions } from '../../types/editor';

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
    return this.map.get(k) ?? '';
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
  files: File[] | null = null;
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
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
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
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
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
  focus() {}
  blur() {}
  closest(selector: string): MiniEl | null {
    let cur: MiniEl | null = this;
    while (cur) {
      if (cur.tagName.toLowerCase() === selector.toLowerCase()) return cur;
      cur = cur.parentNode;
    }
    return null;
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
  click() {
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  }
  getByTestId(id: string): MiniEl | null {
    if (this.attrs.get('data-testid') === id) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.getByTestId(id);
        if (hit) return hit;
      }
    }
    return null;
  }
  findButtonByText(label: string): MiniEl | null {
    if (this.tagName === 'BUTTON' && this.textContent.trim() === label) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.findButtonByText(label);
        if (hit) return hit;
      }
    }
    return null;
  }
  findButtonContaining(snippet: string): MiniEl | null {
    if (this.tagName === 'BUTTON' && this.textContent.includes(snippet)) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.findButtonContaining(snippet);
        if (hit) return hit;
      }
    }
    return null;
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  defaultView: unknown = null;
  documentElement: MiniEl;
  body: MiniEl;
  head: MiniEl;
  constructor() {
    super();
    this.documentElement = new MiniEl('html', this);
    this.head = new MiniEl('head', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.head);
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
}

function getReactProps(el: MiniEl): Record<string, unknown> | null {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : null;
}

describe('NewCanvasModal (PR 1: DPI sync, PDF copy & field lock)', () => {
  let miniDoc: MiniDoc;
  let host: MiniEl;
  let root: Root | null = null;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHTMLEl = (globalThis as unknown as Record<string, unknown>).HTMLElement;
  const prevEl = (globalThis as unknown as Record<string, unknown>).Element;
  const prevNode = (globalThis as unknown as Record<string, unknown>).Node;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const prevReactAct = (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    miniDoc = new MiniDoc();
    class MockIFrame extends MiniEl {}
    const fakeWin = Object.assign(new EventTarget(), {
      document: miniDoc,
      HTMLElement: MiniEl,
      HTMLIFrameElement: MockIFrame,
      HTMLButtonElement: MiniEl,
      Element: MiniEl,
      Node: MiniEl,
      requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
    });
    miniDoc.defaultView = fakeWin;
    (globalThis as unknown as { document: unknown }).document = miniDoc;
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniEl;
    (globalThis as unknown as Record<string, unknown>).Element = MiniEl;
    (globalThis as unknown as Record<string, unknown>).Node = MiniEl;
    globalThis.requestAnimationFrame = fakeWin.requestAnimationFrame;
    globalThis.cancelAnimationFrame = fakeWin.cancelAnimationFrame;
    host = miniDoc.createElement('div');
    miniDoc.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    (globalThis as unknown as { document: unknown }).document = prevDoc;
    (globalThis as unknown as { window: unknown }).window = prevWin;
    (globalThis as unknown as Record<string, unknown>).HTMLElement = prevHTMLEl;
    (globalThis as unknown as Record<string, unknown>).Element = prevEl;
    (globalThis as unknown as Record<string, unknown>).Node = prevNode;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      prevReactAct;
  });

  it('does not falsely match the 72 DPI FHD preset when initialDpi is 300', async () => {
    const onCreate = vi.fn<(options: NewCanvasOptions) => void>();
    const onClose = vi.fn();

    await act(async () => {
      root = createRoot(host as unknown as Element);
      root.render(
        <NewCanvasModal
          isOpen
          onClose={onClose}
          onCreate={onCreate}
          initialWidth={1920}
          initialHeight={1080}
          initialDpi={300}
        />
      );
    });

    await act(async () => {
      host.getByTestId('create-button')?.click();
    });

    expect(onCreate).toHaveBeenCalledTimes(1);
    const opts = onCreate.mock.calls[0][0];
    expect(opts.width).toBe(1920);
    expect(opts.height).toBe(1080);
    expect(opts.dpi).toBe(300);
    expect(opts.aspectRatioPreset).toBe('custom');
    // Invariant 1: Canvas mode omits notebook fields.
    expect(opts.mode).toBeUndefined();
    expect('pageTemplate' in opts).toBe(false);
    expect('pdfSource' in opts).toBe(false);
  });

  it('syncs DPI cleanly when clicking a preset and deselects it when DPI diverges', async () => {
    const onCreate = vi.fn<(options: NewCanvasOptions) => void>();
    const onClose = vi.fn();

    await act(async () => {
      root = createRoot(host as unknown as Element);
      root.render(
        <NewCanvasModal
          isOpen
          onClose={onClose}
          onCreate={onCreate}
          initialWidth={1920}
          initialHeight={1080}
          initialDpi={300}
        />
      );
    });

    const fhdBtn = host.findButtonContaining('Full HD (1080p)');
    expect(fhdBtn).not.toBeNull();
    await act(async () => {
      fhdBtn!.click();
    });

    await act(async () => {
      host.getByTestId('create-button')?.click();
    });
    expect(onCreate.mock.calls[0][0]).toMatchObject({
      width: 1920,
      height: 1080,
      dpi: 72,
      aspectRatioPreset: 'fhd',
    });

    // Changing DPI away from 72 must deselect the 72 DPI preset.
    onCreate.mockClear();
    const dpi300Btn = host.findButtonByText('300');
    expect(dpi300Btn).not.toBeNull();
    await act(async () => {
      dpi300Btn!.click();
    });
    await act(async () => {
      host.getByTestId('create-button')?.click();
    });
    expect(onCreate.mock.calls[0][0]).toMatchObject({
      dpi: 300,
      aspectRatioPreset: 'custom',
    });
  });

  it('hides canvas fields and shows accurate PDF copy when a PDF is selected', async () => {
    const onCreate = vi.fn<(options: NewCanvasOptions) => void>();
    const onClose = vi.fn();

    await act(async () => {
      root = createRoot(host as unknown as Element);
      root.render(<NewCanvasModal isOpen onClose={onClose} onCreate={onCreate} />);
    });

    await act(async () => {
      host.getByTestId('mode-notebook')?.click();
    });

    const nbOptions = host.getByTestId('notebook-options');
    expect(nbOptions?.textContent).not.toContain('editable as vector layers');
    expect(nbOptions?.textContent).toContain('locked background layers');
    expect(host.getByTestId('notebook-page-templates')).not.toBeNull();
    expect(host.getByTestId('canvas-dimensions-section')).not.toBeNull();

    const pdfFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'lecture.pdf', {
      type: 'application/pdf',
    });
    const input = host.getByTestId('pdf-source-input');
    expect(input).not.toBeNull();
    const props = getReactProps(input!);
    expect(props?.onChange).toBeTypeOf('function');

    await act(async () => {
      (props!.onChange as (e: unknown) => void)({
        target: { files: [pdfFile], value: 'C:\\fakepath\\lecture.pdf' },
      });
    });

    expect(host.getByTestId('pdf-source-selected')).not.toBeNull();
    expect(host.getByTestId('pdf-source-summary')).not.toBeNull();
    expect(host.getByTestId('notebook-page-templates')).toBeNull();
    expect(host.getByTestId('canvas-dimensions-section')).toBeNull();
    expect(host.getByTestId('canvas-dpi-section')).toBeNull();
    expect(host.getByTestId('canvas-color-mode-section')).toBeNull();
    expect(host.getByTestId('canvas-background-section')).toBeNull();
    expect(host.getByTestId('canvas-texture-section')).toBeNull();

    // Removing the PDF restores configuration sections.
    await act(async () => {
      host.getByTestId('pdf-source-remove')?.click();
    });
    expect(host.getByTestId('notebook-page-templates')).not.toBeNull();
    expect(host.getByTestId('canvas-dimensions-section')).not.toBeNull();
  });

  it('uses dedicated Notebook presets (A4 300 DPI default, mm unit) and hides Canvas-only controls', async () => {
    const onCreate = vi.fn<(options: NewCanvasOptions) => void>();
    const onClose = vi.fn();

    await act(async () => {
      root = createRoot(host as unknown as Element);
      root.render(<NewCanvasModal isOpen onClose={onClose} onCreate={onCreate} />);
    });

    // Canvas mode initially shows Canvas tabs and Color Mode / Texture.
    expect(host.getByTestId('canvas-preset-tabs')).not.toBeNull();
    expect(host.getByTestId('canvas-color-mode-section')).not.toBeNull();
    expect(host.getByTestId('canvas-texture-section')).not.toBeNull();
    expect(host.getByTestId('canvas-background-section')?.findButtonByText('None')).not.toBeNull();

    await act(async () => {
      host.getByTestId('mode-notebook')?.click();
    });

    // Notebook mode swaps to paper presets & hides Canvas-only controls.
    expect(host.getByTestId('canvas-preset-tabs')).toBeNull();
    expect(host.getByTestId('notebook-preset-list')).not.toBeNull();
    expect(host.getByTestId('canvas-color-mode-section')).toBeNull();
    expect(host.getByTestId('canvas-texture-section')).toBeNull();
    expect(host.getByTestId('canvas-background-section')?.findButtonByText('None')).toBeNull();
    expect(host.getByTestId('canvas-dimensions-section')?.textContent).toContain('Width (mm)');

    await act(async () => {
      host.getByTestId('create-button')?.click();
    });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate.mock.calls[0][0]).toMatchObject({
      mode: 'notebook',
      width: 2480,
      height: 3508,
      dpi: 300,
      aspectRatioPreset: 'nb-a4-portrait-300',
      backgroundColor: '#ffffff',
      pageTemplate: 'blank',
    });

    // Selecting B5 Portrait emits B5 300 DPI dimensions.
    onCreate.mockClear();
    await act(async () => {
      host.getByTestId('notebook-preset-nb-b5-portrait-300')?.click();
    });
    await act(async () => {
      host.getByTestId('create-button')?.click();
    });
    expect(onCreate.mock.calls[0][0]).toMatchObject({
      mode: 'notebook',
      width: 2079,
      height: 2953,
      dpi: 300,
      aspectRatioPreset: 'nb-b5-portrait-300',
    });

    // Switching back to Canvas restores Canvas controls and legacy payload.
    onCreate.mockClear();
    await act(async () => {
      host.getByTestId('mode-canvas')?.click();
    });
    expect(host.getByTestId('canvas-preset-tabs')).not.toBeNull();
    expect(host.getByTestId('canvas-color-mode-section')).not.toBeNull();
    expect(host.getByTestId('canvas-texture-section')).not.toBeNull();
    expect(host.getByTestId('canvas-dimensions-section')?.textContent).toContain('Width (px)');

    await act(async () => {
      host.getByTestId('create-button')?.click();
    });
    expect(onCreate.mock.calls[0][0].mode).toBeUndefined();
    expect(onCreate.mock.calls[0][0].width).toBe(1920);
    expect(onCreate.mock.calls[0][0].height).toBe(1080);

    // WelcomeScreen notebook quick presets are distinct paper formats @ 300 DPI.
    expect(WELCOME_NOTEBOOK_QUICK_PRESETS.map((p) => p.id)).toEqual([
      'nb-a4-portrait-300',
      'nb-b5-portrait-300',
      'nb-letter-portrait-300',
      'nb-a5-portrait-300',
    ]);
    expect(WELCOME_NOTEBOOK_QUICK_PRESETS.every((p) => p.dpi === 300)).toBe(true);
    expect(WELCOME_QUICK_PRESETS.map((p) => p.id)).toContain('illustration-4k');
  });
});
