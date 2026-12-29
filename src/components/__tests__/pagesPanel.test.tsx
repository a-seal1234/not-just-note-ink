import type { ReactElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectStoreActions, useProjectStore } from '../../stores/useProjectStore';
import type { ComicProject } from '../../types/project';
import { DeleteDocumentModal } from '../DeleteDocumentModal';
import { PagesPanel } from '../PagesPanel';

/** The few parts of a DOM node that React needs to mount a component. */
class Node extends EventTarget {
  nodeType = 1;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: Node | null = null;
  childNodes: Node[] = [];
  style = { setProperty: () => {} };
  nodeValue = '';
  /** Read from selects. */
  options: Node[] = [];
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

let root: Root;
let container: Node;

const render = (element: ReactElement) => act(async () => root.render(element));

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
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useProjectStore.reset();
  vi.unstubAllGlobals();
});

it('keeps the Delete key in the page list from clearing the active layer', async () => {
  projectStoreActions.setProject({
    path: '/art/M/M.inkproj',
    title: 'M',
    layout: { facing: false, binding: 'left', startSide: 'right' },
    page: { width: 100, height: 200, guides: null },
    pages: [{ id: 'a', path: '/art/M/pages/a.ink', missing: false }],
  } as unknown as ComicProject);
  await render(<PagesPanel onOpenFile={() => {}} />);
  const cell = container.all('DIV').find((d) => d.props.role === ('option' as unknown))!;
  const isStopped = (key: string, modifiers = {}) => {
    const stopPropagation = vi.fn();
    cell.props.onKeyDown({ key, ...modifiers, stopPropagation });
    return stopPropagation.mock.calls.length > 0;
  };
  expect(isStopped('Delete')).toBe(true);
  expect(isStopped('Backspace')).toBe(true);
  expect(isStopped('b')).toBe(false);
  // Fill
  expect(isStopped('Backspace', { altKey: true })).toBe(false);
});

it('offers to delete a drawing from disk but not a project', async () => {
  const open = async (path: string) => {
    const document = { id: path, title: 'M', path, size: 1, lastModified: 0 } as never;
    const noop = () => {};
    await render(
      <DeleteDocumentModal isOpen document={document} onClose={noop} onHideFromApp={noop} onPermanentlyDelete={noop} />
    );
    return container.text.includes('Permanently Delete from Disk');
  };
  expect(await open('/art/M/a.ink')).toBe(true);
  expect(await open('/art/M/M.inkproj')).toBe(false);
});
