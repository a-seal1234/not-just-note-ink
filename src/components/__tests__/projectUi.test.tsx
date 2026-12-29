import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from 'vitest';
import { useAppMenuSections, UseAppMenuSectionsParams } from '../../hooks/useAppMenuSections';
import { projectManager } from '../../services/projectManager';
import { documentStoreActions, useDocumentStore, useUiStore } from '../../stores';
import { selectIsAnyModalOpen, uiStoreActions } from '../../stores/useUiStore';
import { useProjectStore } from '../../stores/useProjectStore';
import type { DocumentTab } from '../../types/editor';
import type { ComicProject } from '../../types/project';
import { DEFAULT_PAGE_NUMBERS } from '../../utils/pageNumbers';
import { ExportPagesModal } from '../ExportPagesModal';
import { ModalHost, ModalHostProps } from '../ModalHost';
import { PageNumbersModal } from '../PageNumbersModal';
import { NewProjectModal } from '../NewProjectModal';
import { PagesPanel } from '../PagesPanel';
import { PrintGuidesOverlay } from '../PrintGuidesOverlay';

// Minimal DOM shim matching the repo's node-environment React test setup
class El extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: El | null = null;
  childNodes: Array<El | Text> = [];
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  value = '';
  checked = false;
  selected = false;

  constructor(
    tag: string,
    public ownerDocument: Doc
  ) {
    super();
    this.nodeName = this.tagName = tag.toUpperCase();
  }
  get options() {
    return this.all((e) => e.nodeName === 'OPTION');
  }
  get children() {
    return this.childNodes.filter((c) => c instanceof El);
  }
  get dataset() {
    return { pageIndex: this.getAttribute('data-page-index') };
  }
  appendChild<T extends El | Text>(child: T): T {
    return this.insertBefore(child, null);
  }
  insertBefore<T extends El | Text>(child: T, ref: El | Text | null): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, child);
    return child;
  }
  removeChild<T extends El | Text>(child: T): T {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  focus() {}
  /** Canvas stand-in: digits are 70 px high and 50 px wide at a font size of 100 px. */
  getContext() {
    const measureText = (text: string) => ({
      actualBoundingBoxAscent: 70,
      actualBoundingBoxDescent: 0,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: text.length * 50,
    });
    return { measureText, strokeText: () => {}, fillText: (text: string) => (this.drawn = text) };
  }
  drawn = '';
  toDataURL() {
    return `data:${this.drawn}`;
  }
  select() {}
  closest() {
    return this;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 100, height: 100 };
  }
  get textContent(): string {
    return this.childNodes.map((c) => (c instanceof El ? c.textContent : c.nodeValue)).join('');
  }
  set textContent(text: string) {
    this.childNodes = text ? [new Text(text, this.ownerDocument)] : [];
  }
  all(match: (el: El) => boolean): El[] {
    return this.childNodes.flatMap((c) =>
      c instanceof El ? [...(match(c) ? [c] : []), ...c.all(match)] : []
    );
  }
  override dispatchEvent(event: Event): boolean {
    Object.defineProperty(event, 'target', { value: this, configurable: true });
    const path: EventTarget[] = [];
    for (let el: El | null = this; el; el = el.parentNode) path.push(el);
    for (const node of [...path, this.ownerDocument.defaultView]) {
      Object.defineProperty(event, 'currentTarget', { value: node, configurable: true });
      EventTarget.prototype.dispatchEvent.call(node, event);
      if (event.cancelBubble) break;
    }
    return !event.defaultPrevented;
  }
}

class Text {
  nodeType = 3;
  nodeName = '#text';
  parentNode: El | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: Doc
  ) {}
}

class Doc extends EventTarget {
  nodeType = 9;
  activeElement = null;
  body = new El('body', this);
  documentElement = this.body;
  elementFromPoint = (_x: number, _y: number): El | null => null;
  constructor(public defaultView: EventTarget) {
    super();
  }
  createElement(tag: string) {
    return new El(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new El(tag, this);
  }
  createTextNode(text: string) {
    return new Text(text, this);
  }
}

const GLOBALS = ['window', 'document', 'HTMLElement', 'HTMLButtonElement', 'HTMLIFrameElement'];
const globals = globalThis as unknown as Record<string, unknown>;
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const guides = { trimWidthMm: 127, trimHeightMm: 254, bleedMm: 2.54, innerWidthMm: 100, innerHeightMm: 200 };
const project = (count: number, patch: Partial<ComicProject> = {}): ComicProject => ({
  path: '/art/M/M.inkproj',
  title: 'M',
  layout: { facing: true, binding: 'right', startSide: 'right' },
  page: {
    width: 600,
    height: 1200,
    dpi: 100,
    colorMode: 'color',
    backgroundColor: '#ffffff',
    toneFrequency: 60,
    frameFolder: false,
    guides,
  },
  pageNumbers: null,
  pages: Array.from({ length: count }, (_, i) => ({
    id: `p${i + 1}`,
    path: `/art/M/pages/p${i + 1}.ink`,
    missing: false,
  })),
  ...patch,
});
const tab = (pageId: string, isDirty = false) =>
  ({ id: `tab-${pageId}`, name: pageId, isDirty, sourcePath: `/art/M/pages/${pageId}.ink`, layers: [] }) as unknown as DocumentTab;

let saved: Record<string, unknown>;
let win: EventTarget;
let doc: Doc;
let container: El;
let root: Root;

beforeEach(() => {
  saved = Object.fromEntries(GLOBALS.map((name) => [name, globals[name]]));
  win = new EventTarget();
  doc = new Doc(win);
  class Button extends El {}
  Object.assign(win, { document: doc, HTMLIFrameElement: Button, navigator: {} });
  Object.assign(globals, {
    window: win,
    document: doc,
    HTMLElement: El,
    HTMLButtonElement: Button,
    HTMLIFrameElement: Button,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  container = doc.body.appendChild(doc.createElement('div'));
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  Object.assign(globals, saved);
  vi.restoreAllMocks();
  invoke.mockReset();
  useProjectStore.reset();
  useDocumentStore.reset();
  useUiStore.reset();
});

const render = (node: React.ReactNode) => act(async () => root.render(node));
const fire = (target: EventTarget, type: string, props: object = {}) =>
  act(async () => {
    target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), props));
  });
/** Finds a control by its label, title or text. */
const control = (name: string): El => {
  const found = container.all(
    (el) =>
      ['BUTTON', 'SELECT', 'DIV'].includes(el.nodeName) &&
      (el.getAttribute('title') === name ||
        el.getAttribute('aria-label') === name ||
        (el.nodeName === 'BUTTON' && el.textContent === name))
  );
  expect(found.length, name).toBeGreaterThan(0);
  return found[0];
};
const isDisabled = (name: string) => control(name).attributes.has('disabled');
const click = (name: string, props?: object) => fire(control(name), 'click', props);
const input = (label: string): El => {
  const id = container.all((el) => el.nodeName === 'LABEL' && el.textContent === label)[0].getAttribute('for');
  return container.all((el) => el.getAttribute('id') === id)[0];
};
const type = (el: El, value: string) => {
  el.value = value;
  // React loads without a window here and does not listen to text input, so its handler is called.
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
  const props = (el as unknown as Record<string, { onChange: (e: object) => void }>)[key];
  return act(async () => props.onChange({ target: el }));
};

const toggle = (el: El) => {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
  const props = (el as unknown as Record<string, { onChange: (e: object) => void }>)[key];
  return act(async () => props.onChange({ target: el }));
};
const checkbox = () => container.all((el) => el.nodeName === 'LABEL' && el.childNodes.length === 2)[0].childNodes[0] as El;
/** Pictures of page numbers as [text, x, y]. */
const numberImages = () =>
  container
    .all((el) => el.nodeName === 'IMAGE')
    .map((el) => [el.getAttribute('href'), ...['x', 'y'].map((k) => Math.round(Number(el.getAttribute(k))))]);

describe('ExportPagesModal', () => {
  const onClose = vi.fn();
  let exportPages: MockInstance<typeof projectManager.exportPages>;

  const open = async (state: Parameters<typeof useProjectStore.setState>[0]) => {
    useProjectStore.setState(state);
    onClose.mockClear();
    exportPages = vi.spyOn(projectManager, 'exportPages').mockResolvedValue(true);
    await render(<ExportPagesModal onClose={onClose} />);
  };

  it('exports all pages as PNG files unless told otherwise', async () => {
    await open({ project: project(3), selectedPageIds: ['p2'] });
    await click('Export...');
    expect(exportPages).toHaveBeenCalledWith(['p1', 'p2', 'p3'], {
      container: 'images',
      image: 'png',
      quality: 0.9,
      crop: 'paper',
    }, true);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('starts with a selection of several pages, in reading order', async () => {
    await open({ project: project(3), selectedPageIds: ['p3', 'p1'] });
    await click('PDF');
    await click('JPEG');
    await click('Trim and Bleed');
    await click('Export...');
    expect(exportPages).toHaveBeenCalledWith(['p1', 'p3'], {
      container: 'pdf',
      image: 'jpeg',
      quality: 0.9,
      crop: 'bleed',
    }, true);
  });

  it('exports a typed page range and refuses a wrong one', async () => {
    await open({ project: project(5) });
    expect(isDisabled('Selected (0)')).toBe(true);
    await click('Range');
    const range = input('Page Range');
    expect(range.value).toBe('1-5');
    await type(range, '4-9');
    expect(isDisabled('Export...')).toBe(true);
    expect(container.textContent).toContain('Enter pages from 1 to 5');
    await fire(win, 'keydown', { key: 'Enter' });
    expect(exportPages).not.toHaveBeenCalled();

    await type(range, '2, 4-5');
    await fire(win, 'keydown', { key: 'Enter' });
    expect(exportPages.mock.calls[0][0]).toEqual(['p2', 'p4', 'p5']);
  });

  it('leaves the keyboard to the message after a failed export', async () => {
    await open({ project: project(2) });
    await act(async () => void uiStoreActions.alertDialog({ title: 'Failed', message: 'disk full' }));
    await fire(win, 'keydown', { key: 'Enter' });
    await fire(win, 'keydown', { key: 'Escape' });
    expect(exportPages).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => uiStoreActions.resolveAppDialog(true));
    await fire(win, 'keydown', { key: 'Enter' });
    expect(exportPages).toHaveBeenCalledOnce();
  });

  it('names a missing page before the export starts', async () => {
    const withMissing = project(3);
    withMissing.pages[1].missing = true;
    await open({ project: withMissing });
    expect(container.textContent).toContain('The file of page 2 is missing.');
    expect(isDisabled('Export...')).toBe(true);
  });

  it('offers a crop only when the project has print guides', async () => {
    const base = project(1);
    await open({ project: { ...base, page: { ...base.page, guides: null } } });
    expect(container.textContent).not.toContain('Trim Size');
  });

  it('can leave out the page numbers of a project that has them', async () => {
    await open({ project: project(1) });
    expect(container.textContent).not.toContain('Page Numbers');
    await open({ project: project(1, { pageNumbers: DEFAULT_PAGE_NUMBERS }) });
    const box = checkbox();
    expect(container.textContent).toContain('Page Numbers');
    box.checked = false;
    await toggle(box);
    await click('Export...');
    expect(exportPages.mock.calls[0][2]).toBe(false);
  });

  it('shows progress, stays open while exporting and can cancel', async () => {
    await open({ project: project(4) });
    let finish: (ok: boolean) => void = () => {};
    exportPages.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const cancelExport = vi.spyOn(projectManager, 'cancelExport').mockImplementation(() => {});
    await click('Export...');
    // The save dialog is open: nothing to cancel yet.
    expect(isDisabled('Cancel')).toBe(true);

    await act(async () => useProjectStore.setState({ exportProgress: { done: 1, total: 4 } }));
    expect(container.textContent).toContain('Exported 1 of 4 pages');
    await fire(win, 'keydown', { key: 'Escape' });
    await fire(container.all((el) => el.getAttribute('role') === 'dialog')[0], 'click');
    expect(onClose).not.toHaveBeenCalled();

    await click('Cancel');
    expect(cancelExport).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Canceling...');
    expect(isDisabled('Cancel')).toBe(true);

    await act(async () => {
      useProjectStore.setState({ exportProgress: null });
      finish(false);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(isDisabled('Export...')).toBe(false);
    await fire(win, 'keydown', { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('export entry points', () => {
  it('opens the dialog from the File menu when a project is open', async () => {
    const entry = () => {
      const file = sections.find((s) => s.items.some((i) => i.id === 'file-export-pages'))!;
      return file.items.find((i) => i.id === 'file-export-pages')!;
    };
    let sections: ReturnType<typeof useAppMenuSections> = [];
    const Probe = () => {
      sections = useAppMenuSections({
        selectedLayerIds: [],
        layers: [],
        softProofSettings: {},
      } as unknown as UseAppMenuSectionsParams);
      return null;
    };
    await render(<Probe />);
    expect(entry().disabled).toBe(true);
    await act(async () => useProjectStore.setState({ project: project(1) }));
    expect(entry().disabled).toBe(false);
    await act(async () => entry().onClick?.());
    expect(useUiStore.getState().isExportPagesModalOpen).toBe(true);
    // The canvas has to make room for the dialog.
    expect(selectIsAnyModalOpen(useUiStore.getState(), false, false)).toBe(true);
  });

  it('shows the dialog from the Pages panel button and closes it again', async () => {
    useProjectStore.setState({ project: project(2) });
    await render(
      <>
        <PagesPanel onOpenFile={() => {}} />
        <ModalHost {...({ layers: [] } as unknown as ModalHostProps)} />
      </>
    );
    await click('Export Pages...');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain('Whole Paper');
    });
    await click('Cancel');
    expect(useUiStore.getState().isExportPagesModalOpen).toBe(false);
    expect(container.textContent).not.toContain('Whole Paper');
  });
});

describe('PageNumbersModal', () => {
  const onClose = vi.fn();
  const open = async (patch: Partial<ComicProject> = {}) => {
    onClose.mockClear();
    useProjectStore.setState({ project: project(4, patch) });
    const save = vi.spyOn(projectManager, 'setPageNumbers').mockResolvedValue(true);
    await render(<PageNumbersModal onClose={onClose} />);
    return save;
  };

  it('opens from the Pages panel and the File menu', async () => {
    useProjectStore.setState({ project: project(2) });
    let sections: ReturnType<typeof useAppMenuSections> = [];
    const Probe = () => {
      sections = useAppMenuSections({ layers: [], selectedLayerIds: [], softProofSettings: {} } as unknown as UseAppMenuSectionsParams);
      return null;
    };
    await render(
      <>
        <Probe />
        <PagesPanel onOpenFile={() => {}} />
        <ModalHost {...({ layers: [] } as unknown as ModalHostProps)} />
      </>
    );
    await click('Page Numbers...');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain('Number of Page 1');
    });
    expect(selectIsAnyModalOpen(useUiStore.getState(), false, false)).toBe(true);
    await click('Cancel');
    expect(useUiStore.getState().isPageNumbersModalOpen).toBe(false);
    const item = sections.flatMap((s) => s.items).find((i) => i.id === 'file-page-numbers')!;
    await act(async () => item.onClick?.());
    expect(useUiStore.getState().isPageNumbersModalOpen).toBe(true);
  });

  it('saves the edited settings', async () => {
    const save = await open();
    await type(input('Number of Page 1'), '25');
    await type(input('Show From Page'), '2');
    await type(input('Digit Height (mm)'), '3,5');
    await type(input('Font Family'), 'Verdana, Geneva, sans-serif');
    await click('White');
    await click('Top');
    await click('Inner Edge');
    await type(input('Distance from Top (mm)'), '5');
    await click('Apply');
    expect(save).toHaveBeenCalledWith({
      enabled: true,
      start: 25,
      firstPage: 2,
      fontFamily: 'Verdana, Geneva, sans-serif',
      sizeMm: 3.5,
      color: 'white',
      outline: true,
      edge: 'top',
      place: 'inner',
      marginXMm: 8,
      marginYMm: 5,
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('refuses values that do not work and says why', async () => {
    const save = await open();
    const attempts: Array<[string, string, string]> = [
      ['Number of Page 1', '1.5', 'Enter a first number from 0 to 9999.'],
      ['Show From Page', '5', 'Enter a page from 1 to 4.'],
      ['Digit Height (mm)', '0', 'Enter a digit height from 1 to 20 mm.'],
      ['Distance from Side (mm)', '', 'Enter distances from 0 to 500 mm.'],
    ];
    for (const [label, value, message] of attempts) {
      const before = input(label).value;
      await type(input(label), value);
      expect(container.textContent).toContain(message);
      await fire(win, 'keydown', { key: 'Enter' });
      expect(save).not.toHaveBeenCalled();
      await type(input(label), before);
    }
    // The side distance has no use for centered numbers.
    await type(input('Distance from Side (mm)'), 'x');
    await click('Center');
    await click('Apply');
    expect(save).toHaveBeenCalledWith({ ...DEFAULT_PAGE_NUMBERS, place: 'center' });
  });

  it('can be switched off even when the pages it started from are gone', async () => {
    const pageNumbers = { ...DEFAULT_PAGE_NUMBERS, firstPage: 9 };
    const save = await open({ pageNumbers });
    expect(isDisabled('Apply')).toBe(true);
    const box = checkbox();
    box.checked = false;
    await toggle(box);
    await click('Apply');
    expect(save).toHaveBeenCalledWith({ ...pageNumbers, enabled: false });
  });

  it('never carries settings over to a project opened meanwhile', async () => {
    const save = await open({ pageNumbers: { ...DEFAULT_PAGE_NUMBERS, start: 25 } });
    await type(input('Number of Page 1'), '30');
    const other = { ...DEFAULT_PAGE_NUMBERS, start: 7 };
    await act(async () =>
      useProjectStore.setState({ project: project(4, { path: '/art/B/B.inkproj', pageNumbers: other }) })
    );
    expect(input('Number of Page 1').value).toBe('7');
    await click('Apply');
    expect(save).toHaveBeenCalledWith(other);
  });

  it('previews a real spread, or one page when there is none', async () => {
    const previewed = async (patch: Partial<ComicProject>) => {
      await render(null);
      await open(patch);
      return numberImages().map(([text]) => text);
    };
    const layout = { facing: true, binding: 'right', startSide: 'left' } as const;
    expect(await previewed({ pageNumbers: DEFAULT_PAGE_NUMBERS })).toEqual(['data:2', 'data:1']);
    // Page 1 stands alone here, so the first pair is 3 and 2.
    expect(await previewed({ pageNumbers: DEFAULT_PAGE_NUMBERS, layout })).toEqual(['data:3', 'data:2']);
    // The page before the first numbered one is shown without a number.
    const from11 = { ...DEFAULT_PAGE_NUMBERS, firstPage: 2, start: 10 };
    expect(await previewed({ pageNumbers: from11 })).toEqual(['data:11']);
    expect(container.all((el) => el.nodeName === 'IMAGE' || el.nodeName === 'RECT')).toHaveLength(5);
    expect(await previewed({ pageNumbers: DEFAULT_PAGE_NUMBERS, pages: project(1).pages })).toEqual(['data:1']);
    const single = { ...layout, facing: false };
    expect(await previewed({ pageNumbers: DEFAULT_PAGE_NUMBERS, layout: single })).toEqual(['data:1']);
  });
});

describe('NewProjectModal', () => {
  it('creates a project with the edited settings', async () => {
    const create = vi.spyOn(projectManager, 'create').mockResolvedValue(true);
    const onClose = vi.fn();
    await render(<NewProjectModal onClose={onClose} />);
    await type(input('Project Name'), ' Neko ');
    await type(input('Pages'), '8');
    await click('300');
    await click('Grayscale');
    await click('Create Project...');
    expect(create).toHaveBeenCalledWith({
      name: 'Neko',
      layout: { facing: true, binding: 'right', startSide: 'left' },
      page: expect.objectContaining({ width: 3035, height: 4299, dpi: 300, colorMode: 'grayscale' }),
      pageCount: 8,
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('refuses values that do not work and says why', async () => {
    const create = vi.spyOn(projectManager, 'create');
    await render(<NewProjectModal onClose={() => {}} />);
    const attempts: Array<[string, string, string]> = [
      ['Pages', '0', 'Enter 1 to 500 pages.'],
      ['Tone (LPI)', '5', 'Enter a tone frequency'],
      ['Trim Width (mm)', '900', 'The inner frame has to fit'],
      ['Project Name', ' ', 'Enter a project name.'],
    ];
    for (const [label, value, message] of attempts) {
      const before = input(label).value;
      await type(input(label), value);
      expect(container.textContent).toContain(message);
      await fire(win, 'keydown', { key: 'Enter' });
      await type(input(label), before);
    }
    expect(create).not.toHaveBeenCalled();
  });
});

describe('PagesPanel', () => {
  const show = async (count = 4) => {
    useProjectStore.setState({ project: project(count), previews: { p1: 'data:p1' } });
    await render(<PagesPanel onOpenFile={() => {}} />);
  };
  const selected = () => useProjectStore.getState().selectedPageIds;

  it('lays out pairs for right binding and marks open and unsaved pages', async () => {
    documentStoreActions.commitDocumentState({
      documents: [tab('p1'), tab('p2', true)],
      activeDocumentId: 'tab-p1',
    });
    await show();
    const cells = container.all((el) => el.getAttribute('role') === 'option');
    expect(cells.map((el) => el.getAttribute('aria-label'))).toEqual(['Page 2', 'Page 1', 'Page 4', 'Page 3']);
    expect(cells.map((el) => el.textContent)).toEqual(['2 *', '1', '4', '3']);
    expect(isDisabled('Previous Page')).toBe(true);
    expect(isDisabled('Next Page')).toBe(false);
  });

  it('selects with click, Ctrl and Shift, and opens with a double click', async () => {
    const openPage = vi.spyOn(projectManager, 'openPage').mockResolvedValue();
    await show();
    await click('Page 2');
    await click('Page 4', { ctrlKey: true });
    expect(selected()).toEqual(['p2', 'p4']);
    await click('Page 2');
    await click('Page 4', { shiftKey: true });
    expect(selected()).toEqual(['p2', 'p3', 'p4']);
    await fire(control('Page 3'), 'dblclick');
    expect(openPage).toHaveBeenCalledWith('p3');
  });

  it('adds behind the selection and removes or duplicates it', async () => {
    const add = vi.spyOn(projectManager, 'addPages').mockResolvedValue(true);
    const duplicate = vi.spyOn(projectManager, 'duplicatePages').mockResolvedValue(true);
    const remove = vi.spyOn(projectManager, 'removePages').mockResolvedValue(true);
    await show();
    expect(isDisabled('Remove Pages')).toBe(true);
    await click('Page 2');
    await click('Add Page');
    await click('Duplicate Pages');
    await click('Remove Pages');
    expect(add).toHaveBeenCalledWith(1, 2);
    expect(duplicate).toHaveBeenCalledWith(['p2']);
    expect(remove).toHaveBeenCalledWith(['p2']);
  });

  it('moves a page by dragging and does not select it by the way', async () => {
    const reorder = vi.spyOn(projectManager, 'reorderPages').mockResolvedValue(true);
    await show();
    await fire(control('Page 1'), 'pointerdown', { button: 0, clientX: 50, clientY: 50 });
    doc.elementFromPoint = () => control('Page 3');
    // The left half of a cell is its far side when pages run right to left.
    await fire(win, 'pointermove', { clientX: 10, clientY: 50 });
    await fire(win, 'pointerup');
    expect(reorder).toHaveBeenCalledWith(['p2', 'p3', 'p1', 'p4']);
    await click('Page 1');
    expect(selected()).toEqual([]);
  });

  it('zooms the thumbnails with buttons and Ctrl+wheel, and remembers the size', async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
    const larger = 'Larger Thumbnails (Ctrl+Wheel)';
    const smaller = 'Smaller Thumbnails (Ctrl+Wheel)';
    const list = () => control('Pages');
    const width = () => (list().childNodes[0] as El).style.width;
    const isReversed = () => list().getAttribute('class')!.includes('flex-row-reverse');
    const wheel = (props: object) => fire(list(), 'wheel', { deltaMode: 0, ...props });
    try {
      await show();
      expect([width(), isReversed()]).toEqual(['100%', false]);
      // Spreads side by side follow the reading direction
      await click(smaller);
      expect([width(), isReversed()]).toEqual(['50%', true]);

      // Without Ctrl the wheel scrolls; small touchpad steps add up
      await wheel({ deltaY: -120 });
      expect(width()).toBe('50%');
      await wheel({ deltaY: -20, ctrlKey: true });
      expect(width()).toBe('50%');
      await wheel({ deltaY: -20, ctrlKey: true });
      expect(width()).toBe('100%');
      await wheel({ deltaY: -3, deltaMode: 1, ctrlKey: true });
      expect([width(), isReversed()]).toEqual(['150%', false]);

      await render(<PagesPanel key="second" onOpenFile={() => {}} />);
      expect(width()).toBe('150%');
      for (let i = 0; i < 9; i++) await wheel({ deltaY: -120, ctrlKey: true });
      expect([width(), isDisabled(larger), isDisabled(smaller)]).toEqual(['300%', true, false]);
      for (let i = 0; i < 9; i++) await wheel({ deltaY: 120, ctrlKey: true });
      expect([width(), isDisabled(larger), isDisabled(smaller)]).toEqual(['12.5%', false, true]);

      // A damaged setting falls back to the full width
      stored.set('ink_studio_page_thumb_zoom', 'x');
      await render(<PagesPanel key="third" onOpenFile={() => {}} />);
      expect(width()).toBe('100%');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the page under the pointer in place while zooming', async () => {
    await show();
    const list = control('Pages') as El & { scrollTop: number; scrollLeft: number };
    list.scrollLeft = 0;
    const rows = list.children as El[];
    expect(rows).toHaveLength(2);
    // Rows are half as high as wide in a list of 200 x 100 px
    const box = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
    list.getBoundingClientRect = () => box(0, 0, 200, 100);
    rows.forEach((row, i) => {
      row.getBoundingClientRect = () => {
        const width = parseFloat(row.style.width) * 2;
        return box(-list.scrollLeft, (i * width) / 2 - list.scrollTop, width, width / 2);
      };
    });
    // The middle of the second row is at the pointer, before and after
    list.scrollTop = 100;
    await fire(list, 'wheel', { deltaY: -120, deltaMode: 0, ctrlKey: true, clientX: 100, clientY: 50 });
    expect(rows[1].style.width).toBe('150%');
    expect([list.scrollTop, list.scrollLeft]).toEqual([175, 50]);
    // The buttons keep the top row
    list.scrollTop = 150;
    await click('Larger Thumbnails (Ctrl+Wheel)');
    expect(list.scrollTop).toBe(200);
  });

  it('limits the width of single pages', async () => {
    useProjectStore.setState({ project: project(2, { layout: { facing: false, binding: 'left', startSide: 'left' } }) });
    await render(<PagesPanel onOpenFile={() => {}} />);
    const style = () => (control('Pages').childNodes[0] as El).style;
    expect([style().width, style().maxWidth]).toEqual(['100%', '180px']);
    await click('Smaller Thumbnails (Ctrl+Wheel)');
    expect([style().width, style().maxWidth]).toEqual(['50%', '90px']);
  });

  it('changes the binding', async () => {
    const setLayout = vi.spyOn(projectManager, 'setLayout').mockResolvedValue(true);
    await show();
    const binding = control('Binding');
    binding.value = 'left';
    await fire(binding, 'change');
    expect(setLayout).toHaveBeenCalledWith({ facing: true, binding: 'left', startSide: 'right' });
  });
});

describe('PrintGuidesOverlay', () => {
  const overlay = (
    <PrintGuidesOverlay
      dimensions={{ width: 600, height: 1200, dpi: 100 }}
      livePan={{ x: 0, y: 0 }}
      liveZoom={1}
      liveRotation={0}
      liveFlipX={false}
      liveFlipY={false}
    />
  );
  const boxes = () =>
    container
      .all((el) => el.nodeName === 'RECT')
      .map((el) => ['x', 'y', 'width', 'height'].map((k) => Math.round(Number(el.getAttribute(k)))));

  it('draws bleed, trim and inner frame around the center of a project page', async () => {
    useProjectStore.setState({ project: project(1) });
    documentStoreActions.commitDocumentState({ documents: [tab('p1')], activeDocumentId: 'tab-p1' });
    await render(overlay);
    expect(boxes().slice(0, 2)).toEqual([
      [40, 90, 520, 1020],
      [50, 100, 500, 1000],
    ]);
    expect(boxes()).toHaveLength(3);
    await act(async () => useProjectStore.setState({ showPrintGuides: false }));
    expect(boxes()).toEqual([]);
  });

  it('shows the page number at the outer trim edge, also without the guides', async () => {
    const pageNumbers = { ...DEFAULT_PAGE_NUMBERS, sizeMm: 17.78, outline: false, marginXMm: 25.4, marginYMm: 12.7 };
    useProjectStore.setState({ project: project(3, { pageNumbers }), showPrintGuides: false });
    const show = async (pageId: string) => {
      documentStoreActions.commitDocumentState({ documents: [tab(pageId)], activeDocumentId: `tab-${pageId}` });
      await render(overlay);
      return numberImages();
    };
    // Trim size 500 x 1000 px at (50, 100); the number is 50 x 70 px.
    expect(await show('p1')).toEqual([['data:1', 400, 980]]);
    expect(await show('p2')).toEqual([['data:2', 150, 980]]);
    expect(await show('other')).toEqual([]);
    // After a reorder the page has another number and side.
    const { pages } = project(3);
    await act(async () =>
      useProjectStore.setState({ project: project(3, { pageNumbers, pages: [pages[1], pages[0], pages[2]] }) })
    );
    expect(await show('p2')).toEqual([['data:1', 400, 980]]);
  });

  it('draws the numbers again once their font is loaded, also in the preview of the dialog', async () => {
    let finish = () => {};
    const isLoading = new Promise<void>((resolve) => (finish = resolve));
    class FakeFontFace {
      load = () => isLoading.then(() => this);
    }
    const fonts = new Set<unknown>();
    Object.assign(doc, { fonts });
    vi.stubGlobal('FontFace', FakeFontFace);
    vi.spyOn(El.prototype, 'toDataURL').mockImplementation(() => (fonts.size > 0 ? 'data:font' : 'data:substitute'));
    try {
      const pageNumbers = { ...DEFAULT_PAGE_NUMBERS, fontFamily: "'Walrus Manga', sans-serif" };
      useProjectStore.setState({ project: project(1, { pageNumbers }) });
      documentStoreActions.commitDocumentState({ documents: [tab('p1')], activeDocumentId: 'tab-p1' });
      await render(
        <>
          {overlay}
          <PageNumbersModal onClose={() => {}} />
        </>
      );
      const images = () => numberImages().map(([url]) => url);
      expect(images()).toEqual(['data:substitute', 'data:substitute']);
      finish();
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(images()).toEqual(['data:font', 'data:font']);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stays away from documents outside the project', async () => {
    useProjectStore.setState({ project: project(1) });
    documentStoreActions.commitDocumentState({ documents: [tab('other')], activeDocumentId: 'tab-other' });
    await render(overlay);
    expect(boxes()).toEqual([]);
  });
});
