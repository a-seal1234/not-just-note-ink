import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdjustmentLayerData } from '../../types/editor';
import { AdjustmentModal } from '../AdjustmentModal';

/** The few parts of a DOM node that React needs to mount the dialog. */
class Node extends EventTarget {
  nodeType = 1;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: Node | null = null;
  childNodes: Node[] = [];
  style = { setProperty: () => {} };
  nodeValue = '';
  ownerDocument!: Node;
  constructor(public nodeName: string) {
    super();
  }
  get tagName() {
    return this.nodeName;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get text(): string {
    return this.nodeValue + this.childNodes.map((c) => c.text).join('');
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(this.create('#text', value));
  }
  create(name: string, value = '') {
    const node = new Node(name);
    node.nodeType = name === '#text' ? 3 : 1;
    node.nodeValue = value;
    node.ownerDocument = this.ownerDocument;
    return node;
  }
  insertBefore(child: Node, before: Node | null) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
    return child;
  }
  appendChild(child: Node) {
    return this.insertBefore(child, null);
  }
  removeChild(child: Node) {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  setAttribute() {}
  removeAttribute() {}
  all(name: string): Node[] {
    return this.childNodes.flatMap((c) => [...(c.nodeName === name ? [c] : []), ...c.all(name)]);
  }
  /** The props React keeps on the node, to call its handlers directly. */
  get props(): Record<string, (event?: unknown) => void> {
    const key = Object.keys(this).find((k) => k.startsWith('__reactProps$'))!;
    return (this as unknown as Record<string, never>)[key];
  }
}

describe('AdjustmentModal', () => {
  let root: Root;
  let container: Node;
  const onApply = vi.fn();

  const open = (data: unknown) =>
    act(async () => {
      const initialData = data as AdjustmentLayerData;
      root.render(
        <AdjustmentModal
          isOpen
          onClose={() => {}}
          onApply={onApply}
          initialType={initialData.type}
          initialData={initialData}
          editingLayerId="a"
        />
      );
    });
  const click = (label: string) =>
    act(async () => container.all('BUTTON').find((b) => b.text === label)!.props.onClick());
  const slide = (index: number, value: number) =>
    act(async () => container.all('INPUT').filter((i) => (i.props.type as unknown) === 'range')[index]
      .props.onChange({ target: { value: String(value) } }));

  beforeEach(() => {
    const doc = new Node('#document');
    doc.nodeType = 9;
    doc.ownerDocument = doc;
    const documentApi = Object.assign(doc, {
      createElement: (name: string) => doc.create(name.toUpperCase()),
      createElementNS: (_: string, name: string) => doc.create(name),
      createTextNode: (value: string) => doc.create('#text', value),
      activeElement: null,
      defaultView: null as unknown,
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', documentApi);
    const win = Object.assign(new EventTarget(), { document: documentApi, HTMLIFrameElement: class {} });
    documentApi.defaultView = win;
    vi.stubGlobal('window', win);
    container = doc.create('DIV');
    onApply.mockClear();
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('keeps the settings of a kind while another one is tried', async () => {
    await open({ type: 'brightness-contrast', brightness: 50, contrast: 20 });
    await click('Posterization');
    await slide(0, 9);
    await click('Brightness/Contrast');
    await slide(1, 30);
    await click('Update');
    expect(onApply).toHaveBeenLastCalledWith('brightness-contrast', {
      type: 'brightness-contrast',
      brightness: 50,
      contrast: 30,
    });
    await click('Posterization');
    await click('Update');
    expect(onApply).toHaveBeenLastCalledWith('posterization', { type: 'posterization', levels: 9 });
    await click('Reset');
    await click('Update');
    expect(onApply).toHaveBeenLastCalledWith('posterization', { type: 'posterization', levels: 4 });
  });

  it('opens damaged settings with values inside the limits', async () => {
    await open({ type: 'hue-saturation', hue: { a: 1 }, saturation: 9999, luminosity: null });
    await click('Update');
    expect(onApply).toHaveBeenLastCalledWith('hue-saturation', {
      type: 'hue-saturation',
      hue: 0,
      saturation: 100,
      luminosity: 0,
    });
  });

  it.each([{}, { type: 'toString' }])('opens settings without a known kind: %o', async (data) => {
    await open(data);
    expect(container.text).toContain('Edit Adjustment Layer');
  });
});
