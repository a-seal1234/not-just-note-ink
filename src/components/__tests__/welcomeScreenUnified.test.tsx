/**
 * Unified Recent Projects regression tests for WelcomeScreen:
 * - No duplicate `Saved Documents` section on Web
 * - Web OPFS as Source of Truth with no 10–20 item truncation
 * - Deduplication strictly by `docId`
 * - Compact filter chips (`All | Notebooks | Canvases`)
 * - `Import Backup` inside Recent Projects header (Web only)
 * - `•••` card menu: `Backup (Export)` + confirmed destructive OPFS `Delete`
 *   vs non-destructive `Remove from Recent` for local desktop cards
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecentDocument } from '../../utils/recentDocumentsManager';
import type { WebCatalogEntry } from '../../utils/webStorage/types';

const mockEnv = vi.hoisted(() => ({
  isWeb: true,
  recentDocs: [] as RecentDocument[],
  opfsDocs: [] as WebCatalogEntry[],
  quotaWarn: false,
  deleteDocument: vi.fn(async () => undefined),
  exportBundle: vi.fn(async () => new Uint8Array([1, 2, 3])),
  renameDocument: vi.fn(async () => undefined),
  importBundle: vi.fn(async () => 'imported-1'),
  removeRecentDocument: vi.fn(async () => undefined),
  toggleStarDocument: vi.fn(async () => true),
  permanentlyDeleteDocument: vi.fn(async () => ({ success: true })),
}));

vi.mock('../../utils/engineTransport', () => ({
  isWebEngineMode: () => mockEnv.isWeb,
}));

vi.mock('../../utils/recentDocumentsManager', () => ({
  loadRecentDocuments: vi.fn(async () => mockEnv.recentDocs),
  removeRecentDocument: (...args: unknown[]) => mockEnv.removeRecentDocument(...(args as [])),
  toggleStarDocument: (...args: unknown[]) => mockEnv.toggleStarDocument(...(args as [])),
  permanentlyDeleteDocument: (...args: unknown[]) => mockEnv.permanentlyDeleteDocument(...(args as [])),
  formatFileSize: (bytes: number) => `${Math.round(bytes / 1024)} KB`,
}));

vi.mock('../../utils/webStorage/webDocumentStorage', () => ({
  webDocumentStorage: {
    listDocuments: vi.fn(async () => mockEnv.opfsDocs),
    getEstimate: vi.fn(async () => ({
      usage: mockEnv.quotaWarn ? 90 : 10,
      quota: 100,
      warn: mockEnv.quotaWarn,
    })),
    deleteDocument: (...args: unknown[]) => mockEnv.deleteDocument(...(args as [])),
    exportBundle: (...args: unknown[]) => mockEnv.exportBundle(...(args as [])),
    renameDocument: (...args: unknown[]) => mockEnv.renameDocument(...(args as [])),
    importBundle: (...args: unknown[]) => mockEnv.importBundle(...(args as [])),
  },
}));

vi.mock('../../utils/externalLinks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/externalLinks')>();
  return {
    ...actual,
    openExternalUrl: vi.fn(async () => undefined),
  };
});

import { WelcomeScreen, mergeProjectEntries } from '../WelcomeScreen';

// Minimal DOM shim matching the repo's React 19 component tests
class MiniNode {
  nodeType = 1;
  tagName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  textContentVal = '';
  private listeners = new Map<string, Set<Function>>();
  ownerDocument: any;

  constructor(tagName: string, ownerDocument: any) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.childNodes.length === 0) return this.textContentVal;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.textContentVal = String(v);
    this.childNodes = [];
  }
  appendChild(child: MiniNode) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null) {
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  contains(node: MiniNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.childNodes.some((c) => c.contains(node));
  }
  addEventListener(type: string, cb: Function) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }
  removeEventListener(type: string, cb: Function) {
    this.listeners.get(type)?.delete(cb);
  }
  dispatchEvent(ev: any) {
    if (!ev.target) ev.target = this;
    const set = this.listeners.get(ev.type);
    if (set) {
      for (const cb of Array.from(set)) cb(ev);
    }
    return true;
  }
  findAll(pred: (n: MiniNode) => boolean): MiniNode[] {
    const out: MiniNode[] = [];
    if (pred(this)) out.push(this);
    for (const c of this.childNodes) {
      out.push(...c.findAll(pred));
    }
    return out;
  }
  findByTestId(id: string): MiniNode | null {
    return this.findAll((n) => n.getAttribute('data-testid') === id)[0] ?? null;
  }
}

function installDom() {
  const g = globalThis as any;
  const doc: any = {
    nodeType: 9,
    createElement: (tag: string) => new MiniNode(tag, doc),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag, doc),
    createTextNode: (text: string) => {
      const n = new MiniNode('#text', doc);
      n.nodeType = 3;
      n.textContentVal = String(text);
      return n;
    },
    createComment: () => {
      const n = new MiniNode('#comment', doc);
      n.nodeType = 8;
      return n;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const body = new MiniNode('body', doc);
  doc.body = body;
  doc.activeElement = body;
  const win = Object.assign(new MiniNode('window', doc), {
    document: doc,
    confirm: vi.fn(() => true),
    prompt: vi.fn(() => null),
    URL: { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() },
    HTMLElement: MiniNode,
    HTMLIFrameElement: class {},
    SVGElement: MiniNode,
    Node: MiniNode,
    Element: MiniNode,
  });
  doc.defaultView = win;
  g.document = doc;
  g.window = win;
  g.HTMLElement = MiniNode;
  g.HTMLIFrameElement = win.HTMLIFrameElement;
  g.SVGElement = MiniNode;
  g.Node = MiniNode;
  g.Element = MiniNode;
  g.URL = win.URL;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { doc, win, container: new MiniNode('div', doc) };
}

function clickEl(el: MiniNode) {
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey ? (el as any)[propsKey] : null;
  if (props?.onClick) {
    props.onClick({
      preventDefault: () => {},
      stopPropagation: () => {},
      currentTarget: el,
      target: el,
    });
  } else {
    el.dispatchEvent({ type: 'click', preventDefault: () => {}, stopPropagation: () => {} });
  }
}

describe('mergeProjectEntries', () => {
  it('keeps ALL OPFS documents without 10-20 item truncation and sorts newest first', () => {
    const opfs: WebCatalogEntry[] = Array.from({ length: 30 }, (_, i) => ({
      docId: `doc-${i}`,
      title: `Sketch ${i}`,
      updatedAt: 1000 + i * 100,
      schemaVersion: 1,
    }));
    const merged = mergeProjectEntries([], opfs, true);
    expect(merged).toHaveLength(30);
    expect(merged[0].id).toBe('doc-29');
    expect(merged[29].id).toBe('doc-0');
    expect(merged.every((d) => d.source === 'opfs')).toBe(true);
  });

  it('deduplicates strictly by docId while preserving thumbnail and pin metadata', () => {
    const recent: RecentDocument[] = [
      {
        id: 'shared-1',
        title: 'Untitled.ink',
        path: 'C:\\Users\\Artist\\Documents\\InkStudio\\Untitled.ink',
        size: 4096,
        coverUrl: 'data:image/png;base64,abc',
        lastOpened: 2000,
        isStarred: true,
        width: 1920,
        height: 1080,
      },
    ];
    const opfs: WebCatalogEntry[] = [
      {
        docId: 'shared-1',
        title: 'Untitled.ink',
        updatedAt: 5000,
        schemaVersion: 1,
        meta: { mode: 'notebook' },
      },
    ];
    const merged = mergeProjectEntries(recent, opfs, true);
    expect(merged).toHaveLength(1);
    expect(merged[0].source).toBe('opfs');
    expect(merged[0].kind).toBe('notebook');
    expect(merged[0].isStarred).toBe(true);
    expect(merged[0].coverUrl).toBe('data:image/png;base64,abc');
    expect(merged[0].lastOpened).toBe(5000);
  });
});

describe('WelcomeScreen unified Recent Projects', () => {
  let root: Root | null = null;
  let dom: ReturnType<typeof installDom>;

  beforeEach(() => {
    dom = installDom();
    mockEnv.isWeb = true;
    mockEnv.recentDocs = [];
    mockEnv.opfsDocs = [];
    mockEnv.quotaWarn = false;
    mockEnv.deleteDocument.mockClear();
    mockEnv.exportBundle.mockClear();
    mockEnv.removeRecentDocument.mockClear();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
  });

  async function renderWelcome() {
    root = createRoot(dom.container as unknown as Element);
    await act(async () => {
      root!.render(
        <WelcomeScreen
          userName="Artist"
          onNewDocument={vi.fn()}
          onOpenFile={vi.fn()}
          onSelectRecentDocument={vi.fn()}
          onOpenSavedDocument={vi.fn()}
          showToast={vi.fn()}
        />
      );
    });
    // Flush async load effects
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('removes duplicate Saved Documents section, deduplicates by docId, filters Notebooks vs Canvases, and exposes Import Backup', async () => {
    mockEnv.opfsDocs = [
      {
        docId: 'nb-1',
        title: 'Lecture Notes',
        updatedAt: 5000,
        schemaVersion: 1,
        meta: { mode: 'notebook' },
      },
      {
        docId: 'cv-1',
        title: 'Untitled.ink',
        updatedAt: 4000,
        schemaVersion: 1,
      },
    ];
    mockEnv.recentDocs = [
      {
        id: 'cv-1',
        title: 'Untitled.ink',
        path: 'C:\\Users\\Artist\\Documents\\InkStudio\\Untitled.ink',
        size: 1024,
        lastOpened: 3500,
        isStarred: false,
      },
    ];

    await renderWelcome();

    // No separate Saved Documents section
    expect(dom.container.findByTestId('welcome-saved-docs')).toBeNull();
    // Import Backup lives inside Recent Projects header on Web
    expect(dom.container.findByTestId('welcome-import-backup-btn')).not.toBeNull();

    // Deduplicated: exactly 2 cards in Recent Projects
    const allCards = dom.container.findAll((n) =>
      (n.getAttribute('data-testid') ?? '').startsWith('project-card-')
    );
    expect(allCards).toHaveLength(2);

    // Filter to Notebooks
    act(() => clickEl(dom.container.findByTestId('welcome-filter-notebooks')!));
    const nbCards = dom.container.findAll((n) =>
      (n.getAttribute('data-testid') ?? '').startsWith('project-card-')
    );
    expect(nbCards).toHaveLength(1);
    expect(nbCards[0].getAttribute('data-testid')).toBe('project-card-nb-1');

    // Filter to Canvases
    act(() => clickEl(dom.container.findByTestId('welcome-filter-canvases')!));
    const cvCards = dom.container.findAll((n) =>
      (n.getAttribute('data-testid') ?? '').startsWith('project-card-')
    );
    expect(cvCards).toHaveLength(1);
    expect(cvCards[0].getAttribute('data-testid')).toBe('project-card-cv-1');
  });

  it('provides Backup (Export) and confirmed OPFS Delete in ••• menu on Web', async () => {
    mockEnv.opfsDocs = [
      {
        docId: 'opfs-1',
        title: 'Hero Art',
        updatedAt: 9000,
        schemaVersion: 1,
      },
    ];
    await renderWelcome();

    act(() => clickEl(dom.container.findByTestId('project-menu-btn-opfs-1')!));
    expect(dom.container.findByTestId('project-menu-backup-opfs-1')).not.toBeNull();
    expect(dom.container.findByTestId('project-menu-delete-opfs-1')?.textContent).toContain('Delete');

    // Backup action exports bundle
    await act(async () => {
      clickEl(dom.container.findByTestId('project-menu-backup-opfs-1')!);
      await Promise.resolve();
    });
    expect(mockEnv.exportBundle).toHaveBeenCalledWith('opfs-1');

    // Reopen menu and test destructive Delete with confirmation
    act(() => clickEl(dom.container.findByTestId('project-menu-btn-opfs-1')!));
    await act(async () => {
      clickEl(dom.container.findByTestId('project-menu-delete-opfs-1')!);
      await Promise.resolve();
    });
    expect(dom.win.confirm).toHaveBeenCalledTimes(1);
    expect(mockEnv.deleteDocument).toHaveBeenCalledWith('opfs-1');
  });

  it('provides non-destructive Remove from Recent in ••• menu for desktop local files', async () => {
    mockEnv.isWeb = false;
    mockEnv.recentDocs = [
      {
        id: 'local-1',
        title: 'Desktop.ink',
        path: 'C:\\Art\\Desktop.ink',
        size: 2048,
        lastOpened: 8000,
        isStarred: false,
      },
    ];
    await renderWelcome();

    expect(dom.container.findByTestId('welcome-import-backup-btn')).toBeNull();
    act(() => clickEl(dom.container.findByTestId('project-menu-btn-local-1')!));
    const removeBtn = dom.container.findByTestId('project-menu-delete-local-1');
    expect(removeBtn?.textContent).toContain('Remove from Recent');
    expect(dom.container.findByTestId('project-menu-backup-local-1')).toBeNull();

    await act(async () => {
      clickEl(removeBtn!);
      await Promise.resolve();
    });
    expect(mockEnv.removeRecentDocument).toHaveBeenCalledWith('local-1');
    expect(mockEnv.deleteDocument).not.toHaveBeenCalled();
  });
});
