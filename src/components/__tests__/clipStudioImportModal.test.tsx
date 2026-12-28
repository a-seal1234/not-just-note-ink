import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CspBrush } from '../../types/editor';
import type { ClipStudioFontScan, ClipStudioScan, NativeSutExtract } from '../../utils/nativeBackend';

const storage = vi.hoisted(() => ({ brushes: [] as CspBrush[] }));
vi.mock('../../utils/brushStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/brushStorage')>()),
  loadCustomBrushes: async () => storage.brushes,
  getCachedCustomBrushes: () => storage.brushes,
  saveCustomBrushes: async (brushes: CspBrush[]) => {
    for (const brush of brushes) {
      const at = storage.brushes.findIndex((b) => b.id === brush.id);
      storage.brushes = [...storage.brushes];
      storage.brushes.splice(at < 0 ? storage.brushes.length : at, at < 0 ? 0 : 1, brush);
    }
  },
  hydrateCustomBrush: async (id: string) => storage.brushes.find((b) => b.id === id) ?? null,
}));

const native = vi.hoisted(() => ({
  chooseClipStudioFoldersNative: vi.fn(),
  scanClipStudioNative: vi.fn(),
  scanClipStudioFontsNative: vi.fn(),
  readClipStudioGroupNative: vi.fn(),
  readClipStudioFileNative: vi.fn(),
  parseSutSqliteNative: vi.fn(),
  parseSutgSqliteNative: vi.fn(),
}));
vi.mock('../../utils/nativeBackend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/nativeBackend')>()),
  isNativeRustAvailable: () => true,
  ...native,
}));

const addPrivateFontPaths = vi.hoisted(() => vi.fn());
vi.mock('../../utils/privateFonts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/privateFonts')>()),
  addPrivateFontPaths,
}));

import { ModalHost } from '../ModalHost';
import { ClipStudioImportModal } from '../ClipStudioImportModal';
import { useAppMenuSections, type UseAppMenuSectionsParams } from '../../hooks/useAppMenuSections';
import {
  selectIsAnyModalOpen,
  subToolGroupStoreActions,
  useSubToolGroupStore,
  useToolStore,
  useUiStore,
} from '../../stores';

/** The few parts of a DOM node that React needs to mount the dialog. */
class Node extends EventTarget {
  nodeType = 1;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: Node | null = null;
  childNodes: Node[] = [];
  style = { setProperty: () => {} };
  nodeValue = '';
  ownerDocument!: Node & { activeElement: Node | null };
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
  focus() {
    this.ownerDocument.activeElement = this;
  }
  all(...names: string[]): Node[] {
    return this.childNodes.flatMap((c) => [
      ...(names.includes(c.nodeName) ? [c] : []),
      ...c.all(...names),
    ]);
  }
  querySelectorAll() {
    return this.all('BUTTON', 'INPUT').filter((n) => !n.props.disabled);
  }
  /** The props React keeps on the node, to call its handlers directly. */
  get props(): Record<string, unknown> & Record<'onClick' | 'onChange', (event?: unknown) => void> {
    const key = Object.keys(this).find((k) => k.startsWith('__reactProps$'))!;
    return (this as unknown as Record<string, never>)[key];
  }
}

const TODB = 'C:\\CELSYS\\Tool\\EditImageTool.todb';

const extract = (nodeName: string, columns: Record<string, unknown> = {}): NativeSutExtract => ({
  nodeName,
  variantId: 1,
  variantValues: new Map(Object.entries({ brushsize: 12, ...columns })),
  materials: [],
});

/** Made-up but fixed UUID of a tool in the database. */
const uuidOf = (group: string, brush: string) => `${group}0-${brush.toLowerCase()}`;

/** Groups of the made-up database: id, name, tool, brushes. */
const GROUPS: Array<[string, string, string, string[]]> = [
  ['1', 'Pen', 'Pen', ['G-pen', 'Milli']],
  ['2', 'Pen', 'Eraser', ['Hard']],
  ['3', 'Oil', 'Brush', ['Thick', 'Lost']],
];

function databaseScan(overrides: Partial<ClipStudioScan['sources'][0]> = {}): ClipStudioScan {
  return {
    folders: ['C:\\CELSYS'],
    truncated: false,
    sources: [
      {
        id: TODB,
        path: TODB,
        kind: 'database',
        modified: Date.now(),
        error: null,
        groups: GROUPS.map(([id, name, tool, brushes]) => ({
          id,
          name,
          tool,
          brushes: brushes.map((b) => ({ name: b, uuid: uuidOf(id, b) })),
          skipped: id === '1' ? 3 : 0,
        })),
        ...overrides,
      },
    ],
  };
}

const file = (
  path: string,
  kind: 'brush' | 'pack',
  name: string,
  brushes: string[],
  { error = null as string | null, skipped = 0 } = {}
): ClipStudioScan['sources'][0] => ({
  id: path,
  path,
  kind,
  modified: 0,
  error,
  groups: error ? [] : [{ id: '', name, tool: null, brushes: brushes.map((b) => ({ name: b, uuid: null })), skipped }],
});

describe('Import from Clip Studio', () => {
  let root: Root;
  let doc: Node & { activeElement: Node | null };
  let container: Node;
  const onClose = vi.fn();

  const open = () => act(async () => root.render(<ClipStudioImportModal onClose={onClose} />));
  const button = (label: string) => {
    const found = container.all('BUTTON').find((b) => b.text === label);
    if (!found) throw new Error(`No button "${label}"`);
    return found;
  };
  const click = (label: string) => act(async () => button(label).props.onClick());
  const checkbox = (label: string) =>
    container.all('LABEL').find((l) => l.text.startsWith(label))!.all('INPUT')[0];
  const toggle = (label: string) =>
    act(async () => checkbox(label).props.onChange({ target: { checked: true } }));
  const press = async (key: string, init: Partial<KeyboardEvent> = {}) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...init });
    await act(async () => void window.dispatchEvent(event));
    return event;
  };
  const groupBrushes = () =>
    Object.fromEntries(
      useSubToolGroupStore
        .getState()
        .groups.map((g) => [
          g.name,
          g.brushIds.map((id) => storage.brushes.find((b) => b.id === id)?.name),
        ])
    );

  beforeEach(() => {
    doc = new Node('#document') as typeof doc;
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
    const win = Object.assign(new EventTarget(), {
      document: documentApi,
      HTMLIFrameElement: class {},
      __TAURI_INTERNALS__: {},
    });
    documentApi.defaultView = win;
    vi.stubGlobal('window', win);
    container = doc.create('DIV');
    root = createRoot(container as unknown as HTMLElement);

    storage.brushes = [];
    subToolGroupStoreActions.resetAllGroups();
    onClose.mockClear();
    Object.values(native).forEach((mock) => mock.mockReset());
    addPrivateFontPaths.mockReset();
    native.chooseClipStudioFoldersNative.mockResolvedValue(true);
    native.scanClipStudioNative.mockResolvedValue(databaseScan());
    native.scanClipStudioFontsNative.mockResolvedValue(null);
    native.readClipStudioGroupNative.mockImplementation(async (_path: string, id: string) => {
      const [, name, , brushes] = GROUPS.find((g) => g[0] === id)!;
      return {
        next: 0,
        group: {
          groupName: name,
          brushes: brushes
            .filter((b) => b !== 'Lost')
            .map((b) => ({ ...extract(b), nodeUuid: uuidOf(id, b) })),
        },
      };
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    useUiStore.reset();
    vi.unstubAllGlobals();
  });

  it('opens from the File menu of the desktop app and blocks the shortcuts behind it', async () => {
    let item: { onClick?: () => void } | undefined;
    const Menu = () => {
      const file = useAppMenuSections({ layers: [], selectedLayerIds: [], softProofSettings: {} } as unknown as UseAppMenuSectionsParams)
        .find((s) => s.id === 'file')!;
      item = file.items.find((i) => i.id === 'file-import-clip-studio');
      return null;
    };
    await act(async () => root.render(<Menu />));
    expect(selectIsAnyModalOpen(useUiStore.getState())).toBe(false);
    await act(async () => item!.onClick!());
    expect(useUiStore.getState().isClipStudioImportOpen).toBe(true);
    expect(selectIsAnyModalOpen(useUiStore.getState())).toBe(true);

    // The host shows the dialog
    const props = { layers: [] } as unknown as React.ComponentProps<typeof ModalHost>;
    await act(async () => root.render(<ModalHost {...props} />));
    await act(async () => vi.dynamicImportSettled());
    expect(container.text).toContain('Import from Clip Studio');
    await press('Escape');
    expect(useUiStore.getState().isClipStudioImportOpen).toBe(false);

    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    await act(async () => root.render(<Menu key="browser" />));
    expect(item).toBeUndefined();
  });

  it('imports the chosen groups and says what was left out', async () => {
    const activeTab = useSubToolGroupStore.getState().activeTab;
    const activeBrush = useToolStore.getState().brushSettings;
    await open();
    expect(native.chooseClipStudioFoldersNative).toHaveBeenCalledWith(undefined, undefined);
    // Groups of the same name are told apart by their tool
    expect(container.all('LI').map((li) => li.text)).toEqual([
      'PenBrushes: 2',
      'Eraser - PenBrushes: 1',
      'OilBrushes: 2',
    ]);
    await click('Import');
    expect(groupBrushes()).toEqual({
      Pen: ['G-pen', 'Milli'],
      'Eraser - Pen': ['Hard'],
      Oil: ['Thick'],
    });
    expect(container.text).toContain('Import finished.Brushes imported: 4');
    expect(container.text).toContain('Sub tool groups: Pen, Eraser - Pen, Oil');
    expect(container.text).toContain('not brushes: 3');
    expect(container.text).toContain('could not be read: 1');
    // The user keeps drawing with the same brush
    expect(useSubToolGroupStore.getState().activeTab).toBe(activeTab);
    expect(useToolStore.getState().brushSettings).toBe(activeBrush);
  });

  it('marks what is there already and replaces it only when asked', async () => {
    const own = { id: 'own', name: 'g-pen' } as CspBrush;
    storage.brushes = [own];
    subToolGroupStoreActions.createGroup({ name: 'Pen', initialBrushIds: ['own'] });
    await open();
    // The same name does not make it the same brush
    expect(container.all('LI')[0].text).toBe('PenBrushes: 2');
    await click('Select None');
    expect(button('Import').props.disabled).toBe(true);
    await toggle('Pen');
    await click('Import');
    expect(groupBrushes().Pen).toEqual(['g-pen', 'G-pen (2)', 'Milli']);

    await click('Back');
    expect(container.all('LI')[0].text).toBe('PenBrushes: 2 · Already there');
    const before = storage.brushes;
    await click('Import');
    expect(container.text).toContain('already there: 2');
    expect(storage.brushes).toEqual(before);
    await click('Back');
    await toggle('Replace');
    await click('Import');
    expect(container.text).toContain('Brushes imported: 2');
    expect(storage.brushes.map((b) => [b.id, b.name])).toEqual(before.map((b) => [b.id, b.name]));
    expect(storage.brushes[0]).toBe(own);

    // A complete group is not chosen again
    await act(async () => root.render(<ClipStudioImportModal key="again" onClose={onClose} />));
    expect(checkbox('Pen').props.checked).toBe(false);
    expect(checkbox('Oil').props.checked).toBe(true);
  });

  it('prefers the latest installation and never overwrites its brushes with older ones', async () => {
    const scan = databaseScan();
    scan.sources.push({ ...scan.sources[0], id: 'old', path: 'D:\\old\\EditImageTool.todb' });
    // The older settings of the same tools differ
    native.readClipStudioGroupNative.mockImplementation(async (source: string, id: string) => ({
      next: 0,
      group: {
        groupName: '',
        brushes: GROUPS.find((g) => g[0] === id)![3]
          .filter((b) => b !== 'Lost')
          .map((b) => ({
            ...extract(b, { brushsize: source === 'old' ? 3 : 12 }),
            nodeUuid: uuidOf(id, b),
          })),
      },
    }));
    native.scanClipStudioNative.mockResolvedValue(scan);
    await open();
    expect(container.all('INPUT').map((i) => i.props.checked)).toEqual([
      true, true, true, false, false, false, false,
    ]);
    await click('Select All');
    await toggle('Replace');
    await click('Import');
    expect(groupBrushes().Pen).toEqual(['G-pen', 'Milli']);
    expect(storage.brushes.map((b) => b.size)).toEqual([12, 12, 12, 12]);
    expect(container.text).toContain('already there: 4');
  });

  it('imports brush files, one group per folder, and goes on after a damaged one', async () => {
    native.scanClipStudioNative.mockResolvedValueOnce({ folders: [], sources: [], truncated: false });
    await open();
    expect(container.text).toContain('No Clip Studio Paint folder was found');
    native.scanClipStudioNative.mockResolvedValueOnce({
      folders: ['/b'],
      truncated: true,
      sources: [
        file('/b/inks/Dry.sut', 'brush', 'Dry', ['Dry']),
        file('/b/inks/Bad.sut', 'brush', 'Bad', ['Bad']),
        file('/b/inks/Wet.sut', 'brush', 'Wet', ['Wet']),
        file('/b/comic.sutg', 'pack', 'Comic', []),
        file('/b/huge.sutg', 'pack', '', [], { error: 'too-large' }),
      ],
    });
    native.readClipStudioFileNative.mockImplementation(async (path: string) => new TextEncoder().encode(path));
    native.parseSutSqliteNative.mockImplementation(async (bytes: Uint8Array) => {
      const name = new TextDecoder().decode(bytes);
      if (name.includes('Bad')) throw new Error('No tools inside');
      return extract(name.includes('Dry') ? 'Dry' : 'Wet');
    });
    native.parseSutgSqliteNative.mockResolvedValue({
      groupName: 'Comic',
      brushes: [
        extract('Line', {
          brushusepatternimage: 1,
          brushpatternimagearray: new TextEncoder().encode(
            '.:12:34:aaaaaaaaaa-bbbb-cccc-dddd-eeeeeeeeee:data:material_0.layer'
          ),
        }),
      ],
    });
    await click('Choose Folder...');
    expect(native.chooseClipStudioFoldersNative).toHaveBeenLastCalledWith('folder', expect.any(String));
    expect(container.text).toContain('huge.sutg: The file is too large.');
    expect(container.text).toContain('the search stopped early');
    await click('Import');
    expect(groupBrushes()).toEqual({ inks: ['Dry', 'Wet'], Comic: ['Line'] });
    expect(container.text).toContain('Bad.sut: No tools inside');
    expect(container.text).toContain('was not found: 1');
  });

  it('keeps different brushes of the same name and drops only copies of one brush', async () => {
    const sizes: Record<string, number> = { a: 5, b: 9, copy: 5, c: 20 };
    native.scanClipStudioNative.mockResolvedValue({
      folders: ['/p'],
      truncated: false,
      sources: Object.keys(sizes).map((name) => file(`/p/inks/${name}.sut`, 'brush', name, ['Ink'])),
    });
    native.readClipStudioFileNative.mockImplementation(async (id: string) => new TextEncoder().encode(id));
    native.parseSutSqliteNative.mockImplementation(async (bytes: Uint8Array) => {
      const name = /(\w+)\.sut$/.exec(new TextDecoder().decode(bytes))![1];
      return extract('Ink', { brushsize: sizes[name] });
    });
    const importedSizes = () => storage.brushes.map((b) => [b.name, b.size]);
    const expected = [['Ink', 5], ['Ink (2)', 9], ['Ink (3)', 20]];
    await open();
    await click('Import');
    expect(importedSizes()).toEqual(expected);
    expect(container.text).toContain('Brushes imported: 3');
    expect(container.text).toContain('already there: 1');

    // Again: nothing is added, and replacing keeps the brushes in their places
    const ids = storage.brushes.map((b) => b.id);
    await click('Back');
    await toggle('inks');
    await toggle('inks');
    await click('Import');
    expect(storage.brushes.map((b) => b.id)).toEqual(ids);
    await click('Back');
    await toggle('Replace');
    await click('Import');
    expect(importedSizes()).toEqual(expected);
    expect(storage.brushes.map((b) => b.id)).toEqual(ids);
  });

  it('counts tools that are no brushes and never imports them', async () => {
    native.scanClipStudioNative.mockResolvedValue({
      folders: ['/p'],
      truncated: false,
      sources: [
        file('/p/mix/Dry.sut', 'brush', 'Dry', ['Dry']),
        file('/p/mix/Lasso.sut', 'brush', 'Lasso', [], { skipped: 1 }),
        file('/p/mix/Unlisted.sut', 'brush', 'Unlisted', ['Unlisted']),
        file('/p/fills/Bucket.sut', 'brush', 'Bucket', [], { skipped: 1 }),
        file('/p/text.sutg', 'pack', 'Text', [], { skipped: 4 }),
      ],
    });
    native.readClipStudioFileNative.mockImplementation(async (id: string) => new TextEncoder().encode(id));
    native.parseSutSqliteNative.mockImplementation(async (bytes: Uint8Array) =>
      new TextDecoder().decode(bytes).includes('Dry')
        ? extract('Dry')
        : { ...extract('Unlisted'), variantValues: new Map([['filltolerance', 10]]) }
    );
    await open();
    expect(container.all('LABEL').map((l) => l.text)[0]).toBe('mixBrushes: 2');
    expect(container.text).toContain('/p/fills/: There are no brushes in it');
    expect(container.text).toContain('text.sutg: There are no brushes in it');
    await click('Import');
    expect(groupBrushes()).toEqual({ mix: ['Dry'] });
    expect(container.text).toContain('not brushes: 2');
    expect(container.text).not.toContain('could not be read');
  });

  it('reads a large group in batches', async () => {
    const batches = [['A', 'B'], ['C'], ['D']];
    const scan = databaseScan();
    scan.sources[0].groups = [{ id: '1', name: 'Big', tool: 'Pen', brushes: ['A', 'B', 'C', 'D', 'E'].map((name) => ({ name, uuid: null })), skipped: 0 }];
    native.scanClipStudioNative.mockResolvedValue(scan);
    native.readClipStudioGroupNative.mockImplementation(async (_id: string, _group: string, start: number) => ({
      next: start < 2 ? start + 1 : 0,
      group: { groupName: 'Big', brushes: batches[start].map((b) => extract(b)) },
    }));
    await open();
    await click('Import');
    expect(native.readClipStudioGroupNative.mock.calls.map((c) => c[2])).toEqual([0, 1, 2]);
    expect(groupBrushes()).toEqual({ Big: ['A', 'B', 'C', 'D'] });
    expect(container.text).toContain('could not be read: 1');
  });

  it('explains a database it cannot read and keeps the list when the file dialog is canceled', async () => {
    native.scanClipStudioNative.mockResolvedValueOnce(databaseScan({ error: 'layout', groups: [] }));
    await open();
    expect(container.text).toContain('Export the sub tools in Clip Studio Paint');
    expect(button('Import').props.disabled).toBe(true);
    native.chooseClipStudioFoldersNative.mockResolvedValueOnce(false);
    await click('Choose File...');
    expect(container.text).toContain('Export the sub tools in Clip Studio Paint');
    native.chooseClipStudioFoldersNative.mockRejectedValueOnce(new Error('No dialog here'));
    await click('Choose File...');
    expect(container.text).toContain('No dialog here');
  });

  describe('fonts', () => {
    const font = (path: string, families: string[], known: 'duplicate' | 'installed' | null = null) =>
      ({ path, families, known });
    const FONTS = [
      font('C:\\d\\1f3b', ['Manga']),
      font('C:\\d\\77aa', ['manga']),
      font('C:\\d\\a.ttc', ['Added', 'Added P'], 'duplicate'),
      font('C:\\d\\b.ttf', ['Sys'], 'installed'),
      font('C:\\d\\c.ttf', ['Half']),
      font('C:\\d\\d.ttf', ['Half'], 'installed'),
    ];
    const fontScan = (overrides: Partial<ClipStudioFontScan> = {}): ClipStudioFontScan => ({
      fonts: FONTS,
      truncated: false,
      hasNetworkFolder: false,
      ...overrides,
    });
    /** A font search that waits until it is told to finish. */
    const slowFontSearch = () => {
      let finish: (found: ClipStudioFontScan) => void = () => {};
      native.scanClipStudioFontsNative.mockImplementationOnce(
        () => new Promise((resolve) => (finish = resolve))
      );
      return (found: ClipStudioFontScan) => act(async () => finish(found));
    };
    const fontSection = () => container.all('SECTION')[1]?.text;
    const fontLines = () =>
      container.all('SECTION')[1].all('LI').map((li) => [li.text, li.all('INPUT')[0].props.checked]);
    const added = (name: string) => [{ name, font: { id: name }, error: null }];

    beforeEach(() => {
      native.scanClipStudioFontsNative.mockResolvedValue(fontScan({ truncated: true }));
      addPrivateFontPaths.mockImplementation(async ([path]: string[]) => added(path));
    });

    it('lists the families, marks what is there and preselects only new ones', async () => {
      await open();
      expect(fontLines()).toEqual([
        ['Added, Added PAlready added', false],
        ['HalfFiles: 2 · Already there: 1', true],
        ['MangaFiles: 2', true],
        ['SysInstalled on this computer', false],
      ]);
      expect(container.text).toContain('Check that the license of a font allows this use.');
      expect(container.text).toContain('The search for fonts stopped early.');
    });

    it('imports both sections at once and reports both', async () => {
      let finish = () => {};
      addPrivateFontPaths.mockImplementation(async ([path]: string[]) => {
        if (path.endsWith('77aa')) {
          await new Promise<void>((resolve) => (finish = resolve));
          return [{ name: '77aa', font: null, error: 'unusable' }];
        }
        if (path.endsWith('d.ttf')) return [{ name: 'd.ttf', font: null, error: 'installed' }];
        return added(path);
      });
      await open();
      await click('Import');
      // 3 groups and 3 of 4 fonts
      expect(container.all('PROGRESS')[0].props).toMatchObject({ value: 6, max: 7 });
      await act(async () => finish());
      expect(addPrivateFontPaths.mock.calls.map(([paths]) => paths)).toEqual([
        ['C:\\d\\c.ttf'], ['C:\\d\\d.ttf'], ['C:\\d\\1f3b'], ['C:\\d\\77aa'],
      ]);
      expect(container.text).toContain('Import finished.Brushes imported: 4');
      expect(container.text).toContain('Font files added: 2');
      expect(container.text).toContain('Ink Studio or this computer has them already: 1');
      expect(container.text).toContain('77aa: The app cannot draw with this font');

      await click('Back');
      expect(fontLines()[1][0]).toBe('HalfFiles: 2 · Already added');
      expect(fontLines()[2][0]).toBe('MangaFiles: 2 · Already there: 1');
    });

    it('selects each section on its own and imports fonts alone', async () => {
      await open();
      // The first pair of buttons belongs to the brushes
      await click('Select None');
      expect(fontLines()[2][1]).toBe(true);
      await click('Import');
      expect(native.readClipStudioGroupNative).not.toHaveBeenCalled();
      expect(container.text).toContain('Font files added: 4');
      expect(container.text).not.toContain('Brushes imported');
    });

    it('stops between two fonts when it is canceled', async () => {
      let finish = () => {};
      addPrivateFontPaths.mockImplementationOnce(
        ([path]: string[]) => new Promise((resolve) => (finish = () => resolve(added(path))))
      );
      await open();
      await click('Select None');
      await click('Import');
      expect(container.text).toContain('Importing font: c.ttf...');
      await press('Escape');
      await act(async () => finish());
      expect(addPrivateFontPaths).toHaveBeenCalledTimes(1);
      expect(container.text).toContain('Import canceled.Font files added: 1');
    });

    it('says when there are none, but not after a single file was picked', async () => {
      native.scanClipStudioFontsNative.mockResolvedValueOnce(fontScan({ fonts: [] }));
      await open();
      expect(fontSection()).toBe('FontsNo font files were found.');
      native.scanClipStudioFontsNative.mockResolvedValueOnce(null);
      await click('Choose File...');
      expect(container.all('SECTION')).toHaveLength(1);
    });

    it('explains why it lists no fonts of a network drive', async () => {
      native.scanClipStudioFontsNative.mockResolvedValueOnce(fontScan({ fonts: [], hasNetworkFolder: true }));
      await open();
      expect(fontSection()).toMatch(/^FontsFonts on network drives cannot be added\. Copy them/);
      expect(fontSection()).not.toContain('No font files');
      expect(checkbox('Pen').props.checked).toBe(true);
    });

    it('lists the brushes while it still searches for fonts, and keeps their selection', async () => {
      const finish = slowFontSearch();
      await open();
      expect(fontSection()).toBe('FontsSearching...');
      expect(button('Choose Folder...').props.disabled).toBe(false);
      expect(button('Import').props.disabled).toBe(false);
      await act(async () => checkbox('Oil').props.onChange({ target: { checked: false } }));
      await finish(fontScan());
      expect(checkbox('Pen').props.checked).toBe(true);
      expect(checkbox('Oil').props.checked).toBe(false);
      expect(fontLines()[2]).toEqual(['MangaFiles: 2', true]);
    });

    it('lists the fonts while it still searches for brushes', async () => {
      let finish = () => {};
      native.scanClipStudioNative.mockImplementationOnce(
        () => new Promise((resolve) => (finish = () => resolve(databaseScan())))
      );
      await open();
      expect(container.all('SECTION')[0].text).toBe('BrushesSearching...');
      expect(fontLines()).toHaveLength(4);
      await act(async () => finish());
      expect(checkbox('Pen').props.checked).toBe(true);
      expect(checkbox('Manga').props.checked).toBe(true);
    });

    it('imports what is there, and lists the fonts that were found meanwhile', async () => {
      const finish = slowFontSearch();
      let finishBrush = () => {};
      native.readClipStudioGroupNative.mockImplementationOnce(
        () => new Promise((resolve) => {
          finishBrush = () => resolve({ next: 0, group: { groupName: 'Pen', brushes: [extract('G-pen')] } });
        })
      );
      await open();
      await click('Import');
      await finish(fontScan());
      await act(async () => finishBrush());
      expect(addPrivateFontPaths).not.toHaveBeenCalled();
      expect(container.text).not.toContain('Font files added');
      expect(container.text).toContain('Fonts were still being searched');
      await click('Back');
      expect(fontLines()[2]).toEqual(['MangaFiles: 2', true]);
      await click('Import');
      expect(addPrivateFontPaths).toHaveBeenCalled();
      expect(container.text).toContain('Font files added');
      expect(container.text).not.toContain('Fonts were still being searched');
    });

    it('drops the fonts of an earlier folder, but not when the choice was canceled', async () => {
      const finish = slowFontSearch();
      await open();
      native.chooseClipStudioFoldersNative.mockResolvedValueOnce(false);
      await click('Choose Folder...');
      expect(fontSection()).toBe('FontsSearching...');

      const finishSecond = slowFontSearch();
      await click('Choose Folder...');
      await finish(fontScan());
      expect(fontSection()).toBe('FontsSearching...');
      await finishSecond(fontScan({ fonts: [font('E:\\x.ttf', ['Second'])] }));
      expect(fontLines()).toEqual([['Second', true]]);
    });
  });

  it('works by keyboard: Escape stops an import first, then closes; Tab stays inside', async () => {
    let finish = () => {};
    native.readClipStudioGroupNative.mockImplementationOnce(
      () => new Promise((resolve) => {
        finish = () => resolve({ next: 1, group: { groupName: 'Pen', brushes: [extract('G-pen')] } });
      })
    );
    await open();
    const dialog = container.all('DIV').find((d) => d.props.role === 'dialog')!;
    expect(doc.activeElement).toBe(dialog);
    const back = await press('Tab', { shiftKey: true });
    expect(back.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(button('Import'));
    await press('Tab');
    expect(doc.activeElement).toBe(dialog.all('BUTTON')[0]);

    await click('Import');
    expect(container.text).toContain('Importing Brush: Pen...');
    expect(container.all('PROGRESS')[0].props.max).toBe(3);
    await press('Escape');
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(container.text).toContain('Import canceled.Brushes imported: 1');
    expect(Object.keys(groupBrushes())).toEqual(['Pen']);
    await press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
