import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useDocumentLifecycle,
  UseDocumentLifecycleParams,
} from '../../components/DocumentLifecycleManager';
import {
  documentStoreActions,
  uiStoreActions,
  useDocumentStore,
  useUiStore,
} from '../../stores';
import { projectStoreActions } from '../../stores/useProjectStore';
import { DocumentTab, LayerItem } from '../../types/editor';
import type { ComicProject } from '../../types/project';
import { clearNativeLayer, initNativeEngineBridge } from '../nativeEngineBridge';
import { RecentDocument } from '../recentDocumentsManager';

const mockOpenFile = vi.fn();
const mockTauriInvoke = vi.fn();
const mockSaveRecentDocument = vi.fn().mockResolvedValue(undefined);

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockTauriInvoke(...args),
}));

vi.mock('../imageLoader', () => ({
  openFile: (...args: unknown[]) => mockOpenFile(...args),
}));

vi.mock('../recentDocumentsManager', () => ({
  saveRecentDocument: (...args: unknown[]) => mockSaveRecentDocument(...args),
}));

// Minimal DOM shim matching the repo's node-environment React test setup
class MiniNode {
  public parentNode: MiniElement | null = null;
  constructor(
    public nodeType: number,
    public nodeName: string,
    public ownerDocument: MiniDocument
  ) {}
}

class MiniElement extends EventTarget {
  public nodeType = 1;
  public nodeName: string;
  public tagName: string;
  public namespaceURI = 'http://www.w3.org/1999/xhtml';
  public parentNode: MiniElement | null = null;
  public childNodes: Array<MiniElement | MiniNode> = [];
  public style: Record<string, string> = {};
  constructor(tag: string, public ownerDocument: MiniDocument) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }
  appendChild<T extends MiniElement | MiniNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild<T extends MiniElement | MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniDocument extends EventTarget {
  public nodeType = 9;
  public defaultView: unknown = globalThis;
  public documentElement: MiniElement;
  public body: MiniElement;
  constructor() {
    super();
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(): MiniNode {
    return new MiniNode(3, '#text', this);
  }
  createComment(): MiniNode {
    return new MiniNode(8, '#comment', this);
  }
}

describe('Home screen direct file opening', () => {
  let root: Root | null = null;
  let container: MiniElement | null = null;
  let hookApi: ReturnType<typeof useDocumentLifecycle> | null = null;

  const baseLayer: LayerItem = {
    id: 'layer-1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };

  const makeParams = (): UseDocumentLifecycleParams => ({
    layers: [baseLayer],
    activeLayer: baseLayer,
    activeLayerId: 'layer-1',
    getEffectiveOpacity: () => 1,
    isLayerEffectivelyVisible: () => true,
    setActiveLayerId: vi.fn(),
    setLayers: vi.fn(),
    resetToNewCanvas: vi.fn(() => ({ layers: [baseLayer], activeLayerId: 'layer-1' })),
    setDefaultToneFrequency: vi.fn(),
    clearDocument: vi.fn(),
    loadDocument: vi.fn(),
    switchDocumentSession: vi.fn(),
    resizeCanvas: vi.fn(),
    moveLayerContents: vi.fn(() => []),
    runAfterHistory: (task) => task(),
    copyLayer: vi.fn(() => null),
    pasteLayer: vi.fn(async () => ({ success: false })),
    deleteLayer: vi.fn(),
    pasteLayerFromFile: vi.fn(async () => 'Pasted'),
    resetZoomAndCenter: vi.fn(),
    resetHistory: vi.fn(),
    pushHistoryStep: vi.fn(),
    showToast: vi.fn(),
  });

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const miniDoc = new MiniDocument();
    (globalThis as Record<string, unknown>).document = miniDoc;
    (globalThis as Record<string, unknown>).window = globalThis;
    (globalThis as Record<string, unknown>).HTMLElement = MiniElement;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = class HTMLIFrameElement {};
    (globalThis as Record<string, unknown>).Element = MiniElement;
    (globalThis as Record<string, unknown>).Node = MiniNode;
    container = miniDoc.createElement('div');
    miniDoc.body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);

    documentStoreActions.setDocuments([]);
    documentStoreActions.setActiveDocumentId(null);
    documentStoreActions.setSavedFileInfo(null);
    uiStoreActions.setAppView('home');
    mockOpenFile.mockReset();
    mockTauriInvoke.mockReset();
    mockSaveRecentDocument.mockClear();
    delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
    hookApi = null;
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = null;
    container = null;
  });

  function mountLifecycle(params: UseDocumentLifecycleParams) {
    function Harness() {
      hookApi = useDocumentLifecycle(params);
      return null;
    }
    act(() => {
      root!.render(React.createElement(Harness));
    });
  }

  it('switches directly from home screen to workspace when opening a file via handleProcessFile', async () => {
    const params = makeParams();
    mountLifecycle(params);

    mockOpenFile.mockResolvedValue({
      name: 'sketch.ink',
      dimensions: { width: 1200, height: 800, dpi: 300 },
      colorMode: 'color',
      layers: [baseLayer],
    });

    const file = new File([new Uint8Array([1, 2, 3])], 'sketch.ink');
    expect(useUiStore.getState().appView).toBe('home');

    await act(async () => {
      await hookApi!.handleProcessFile(file);
    });

    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useDocumentStore.getState().documents).toHaveLength(1);
    expect(useDocumentStore.getState().activeDocumentId).toBe(
      useDocumentStore.getState().documents[0].id
    );
  });

  it('saves no incremental copy of a project page', async () => {
    const params = makeParams();
    mountLifecycle(params);
    const tab = { id: 'd', name: 'page_001', sourcePath: '/art/M/pages/page_001.ink', layers: [baseLayer] };
    documentStoreActions.commitDocumentState({
      documents: [tab as unknown as DocumentTab],
      activeDocumentId: 'd',
    });
    const page = { id: 'a', path: '/art/M/pages/page_001.ink', missing: false };
    projectStoreActions.setProject({ path: '/art/M/M.inkproj', pages: [page] } as unknown as ComicProject);
    await act(async () => hookApi!.handleSaveIncremental());
    projectStoreActions.setProject(null);
    expect(params.showToast).toHaveBeenCalledWith(expect.stringContaining('no incremental copies'));
    expect(mockTauriInvoke).not.toHaveBeenCalledWith(expect.stringContaining('incremental'), expect.anything());
    expect(useDocumentStore.getState().documents[0].sourcePath).toBe(tab.sourcePath);
  });

  it('says when correction layers were left out, and only then', async () => {
    mountLifecycle(makeParams());
    const open = async (name: string, skippedCorrectionLayers: number) => {
      mockOpenFile.mockResolvedValue({
        name,
        dimensions: { width: 1600, height: 2400, dpi: 600 },
        colorMode: 'color',
        layers: [baseLayer],
        skippedCorrectionLayers,
      });
      await act(async () => {
        await hookApi!.handleProcessFile(new File([new Uint8Array([1])], name));
      });
    };
    const dialog = () => useUiStore.getState().appDialog;
    const close = () => act(async () => uiStoreActions.resolveAppDialog(true));

    await open('plain.clip', 0);
    expect(dialog().isOpen).toBe(false);
    // Files opened together: each message waits for the one before
    await open('cover.clip', 3);
    await open('back.clip', 1);
    expect(dialog().message).toContain('3 correction layer(s) of "cover.clip"');
    await close();
    await vi.waitFor(() =>
      expect(dialog().message).toContain('1 correction layer(s) of "back.clip"')
    );
    await close();
    expect(dialog().isOpen).toBe(false);
  });

  describe('saving a .clip file', () => {
    const path = '/home/me/page.clip';
    const saveCalls = () =>
      mockTauriInvoke.mock.calls.filter(([cmd]) => /save|write/.test(String(cmd)));

    const openClip = async () => {
      (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      mountLifecycle(makeParams());
      mockOpenFile.mockResolvedValue({
        name: 'page',
        dimensions: { width: 512, height: 512, dpi: 300 },
        colorMode: 'color',
        layers: [baseLayer],
      });
      await act(async () => {
        await hookApi!.handleProcessFile(new File([new Uint8Array([1])], 'page.clip'), {
          sourcePath: path,
        });
      });
      const id = useDocumentStore.getState().activeDocumentId!;
      documentStoreActions.setDocuments((prev) => prev.map((d) => ({ ...d, isDirty: true })));
      mockTauriInvoke.mockClear();
      return id;
    };

    it('writes into the file it was opened from', async () => {
      const id = await openClip();
      mockSaveRecentDocument.mockClear();
      mockTauriInvoke.mockResolvedValue({ bytesWritten: 4711, previewDataUrl: 'data:page' });
      await act(async () => {
        expect(await hookApi!.handleSaveDocumentById(id)).toBe('saved');
      });
      expect(saveCalls()).toEqual([['native_engine_save_clip', { docId: id, path }]]);
      expect(mockSaveRecentDocument).toHaveBeenCalledWith(
        expect.objectContaining({ coverUrl: 'data:page', size: 4711 })
      );
      const doc = useDocumentStore.getState().documents[0];
      expect(doc.isDirty).toBe(false);
      expect(doc.savedFileInfo).toMatchObject({ path, extension: '.clip' });
    });

    it('waits for edits that are still on their way to the engine', async () => {
      const id = await openClip();
      let finish = () => {};
      mockTauriInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_engine_is_active') return true;
        if (cmd === 'native_engine_clear_layer') await new Promise<void>((resolve) => (finish = resolve));
        return { bytesWritten: 1, previewDataUrl: null };
      });
      await initNativeEngineBridge();
      await act(async () => {
        const edit = clearNativeLayer(id, baseLayer.id);
        const pending = hookApi!.handleSaveDocumentById(id);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(saveCalls()).toHaveLength(0);
        finish();
        await edit;
        expect(await pending).toBe('saved');
      });
      expect(saveCalls()).toHaveLength(1);
      delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
      expect(await initNativeEngineBridge()).toBe(false);
    });

    it('asks once before it saves without the rulers', async () => {
      const id = await openClip();
      mockTauriInvoke.mockResolvedValue({ bytesWritten: 1, previewDataUrl: null });
      documentStoreActions.setPerspectiveRuler({} as never);
      const save = async (answer?: boolean) => {
        let result: unknown;
        await act(async () => {
          const pending = hookApi!.handleSaveDocumentById(id);
          if (answer !== undefined) {
            await vi.waitFor(() => expect(useUiStore.getState().appDialog.isOpen).toBe(true));
            expect(saveCalls()).toHaveLength(0);
            uiStoreActions.resolveAppDialog(answer);
          }
          result = await pending;
        });
        return result;
      };
      expect(await save(false)).toBe('canceled');
      expect(useDocumentStore.getState().documents[0].isDirty).toBe(true);
      expect(await save(true)).toBe('saved');
      expect(await save()).toBe('saved');
      expect(saveCalls()).toHaveLength(2);

      // Another kind of ruler was not part of the answer
      mockTauriInvoke.mockClear();
      documentStoreActions.setStraightRuler({} as never);
      expect(await save(false)).toBe('canceled');
    });

    it('does not drop an animation timeline that the engine does not know', async () => {
      const id = await openClip();
      documentStoreActions.setAnimationTimeline({ fps: 12, cels: {} } as never);
      await act(async () => {
        const pending = hookApi!.handleSaveDocumentById(id);
        await vi.waitFor(() => expect(useUiStore.getState().appDialog.isOpen).toBe(true));
        expect(useUiStore.getState().appDialog.detail).toContain('timeline');
        uiStoreActions.resolveAppDialog(false);
        expect(await pending).toBe('canceled');
      });
      expect(saveCalls()).toHaveLength(0);
    });

    it('offers .ink when the drawing cannot be stored, and keeps the document unsaved if declined', async () => {
      const id = await openClip();
      mockTauriInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_engine_save_clip') throw new Error('cannot store this yet: a mask');
        return null;
      });
      let result: Promise<unknown> = Promise.resolve();
      await act(async () => {
        result = hookApi!.handleSaveDocumentById(id);
        await vi.waitFor(() => expect(useUiStore.getState().appDialog.isOpen).toBe(true));
      });
      expect(useUiStore.getState().appDialog).toMatchObject({
        detail: 'cannot store this yet: a mask',
        confirmLabel: 'Save As .ink',
      });
      await act(async () => {
        uiStoreActions.resolveAppDialog(false);
        expect(await result).toBe('canceled');
      });
      expect(saveCalls()).toHaveLength(1);
      expect(useDocumentStore.getState().documents[0].isDirty).toBe(true);
    });

    it('never writes another format into the .clip file', async () => {
      const id = await openClip();
      mockTauriInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_engine_save_clip') throw new Error('no');
        return { canceled: true };
      });
      await act(async () => {
        const result = hookApi!.handleSaveDocumentById(id);
        await vi.waitFor(() => expect(useUiStore.getState().appDialog.isOpen).toBe(true));
        uiStoreActions.resolveAppDialog(true);
        await result;
      });
      const others = mockTauriInvoke.mock.calls.filter(([c]) => c !== 'native_engine_save_clip');
      expect(JSON.stringify(others)).not.toContain(path);
      expect(others).toHaveLength(1);
      expect(others[0][0]).toBe('native_pick_save_path');
      expect((others[0][1] as { filters: unknown[] }).filters[0]).toMatchObject({
        extensions: ['ink'],
      });
    });
  });

  it('opens a recent document directly in workspace using its persisted FileSystemFileHandle', async () => {
    const params = makeParams();
    mountLifecycle(params);

    mockOpenFile.mockResolvedValue({
      name: 'chapter1.ink',
      dimensions: { width: 1600, height: 2400, dpi: 600 },
      colorMode: 'color',
      layers: [baseLayer],
    });

    const file = new File([new Uint8Array([4, 5, 6])], 'chapter1.ink');
    const mockHandle = {
      name: 'chapter1.ink',
      queryPermission: vi.fn(async () => 'granted' as const),
      getFile: vi.fn(async () => file),
    };

    const recent: RecentDocument = {
      id: 'recent-doc-1',
      title: 'chapter1.ink',
      path: 'InkStudio\\chapter1.ink',
      size: 4096,
      lastOpened: Date.now(),
      isStarred: true,
      isSaved: true,
      fileType: '.ink',
      handle: mockHandle,
    };

    await act(async () => {
      await hookApi!.handleSelectWelcomeDocument(recent);
    });

    expect(mockHandle.getFile).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useDocumentStore.getState().activeDocumentId).toBe('recent-doc-1');
    expect(useDocumentStore.getState().savedFileInfo?.handle).toBe(mockHandle);
  });

  it('focuses an already-open tab directly in workspace when clicked from home screen', async () => {
    const params = makeParams();
    const existingTab: DocumentTab = {
      id: 'open-doc-42',
      name: 'existing.ink',
      dimensions: { width: 1000, height: 1000, dpi: 300 },
      colorMode: 'color',
      layers: [baseLayer],
      activeLayerId: 'layer-1',
    };
    documentStoreActions.setDocuments([existingTab]);
    documentStoreActions.setActiveDocumentId('open-doc-42');
    uiStoreActions.setAppView('home');

    mountLifecycle(params);

    const recent: RecentDocument = {
      id: 'open-doc-42',
      title: 'existing.ink',
      path: 'InkStudio\\existing.ink',
      size: 2048,
      lastOpened: Date.now(),
      isStarred: false,
      isSaved: true,
    };

    await act(async () => {
      await hookApi!.handleSelectWelcomeDocument(recent);
    });

    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useDocumentStore.getState().documents).toHaveLength(1);
    expect(mockOpenFile).not.toHaveBeenCalled();
  });

  it('opens a recent document directly via Tauri disk read when authorized on desktop', async () => {
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const params = makeParams();
    mountLifecycle(params);

    const payload = new Uint8Array([73, 78, 75, 50]);
    mockTauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'read_file_binary') return payload.buffer;
      throw new Error(`Unexpected command: ${cmd}`);
    });
    mockOpenFile.mockResolvedValue({
      name: 'Illustration 4K.ink',
      dimensions: { width: 2160, height: 3840, dpi: 300 },
      colorMode: 'color',
      layers: [baseLayer],
    });

    const recent: RecentDocument = {
      id: 'recent-desktop-1',
      title: 'Illustration 4K.ink',
      path: 'D:\\Art\\Illustration 4K.ink',
      size: 16357786,
      lastOpened: Date.now() - 17 * 3600 * 1000,
      isStarred: false,
      isSaved: true,
      fileType: '.ink',
    };

    await act(async () => {
      await hookApi!.handleSelectWelcomeDocument(recent);
    });

    expect(mockTauriInvoke).toHaveBeenCalledWith('read_file_binary', {
      path: 'D:\\Art\\Illustration 4K.ink',
    });
    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useDocumentStore.getState().activeDocumentId).toBe('recent-desktop-1');
    expect(useDocumentStore.getState().savedFileInfo?.path).toBe('D:\\Art\\Illustration 4K.ink');
    expect(params.showToast).not.toHaveBeenCalledWith(
      expect.stringContaining('Cannot reopen')
    );
  });

  it('uses native_pick_open_path on Tauri desktop for File > Open and persists real disk path', async () => {
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const params = makeParams();
    mountLifecycle(params);

    const payload = new Uint8Array([73, 78, 75, 50]);
    mockTauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_pick_open_path') {
        return {
          canceled: false,
          fileName: 'Illustration 4K.ink',
          path: 'D:\\Art\\Illustration 4K.ink',
          directory: 'D:\\Art',
          extension: '.ink',
        };
      }
      if (cmd === 'read_file_binary') return payload.buffer;
      throw new Error(`Unexpected command: ${cmd}`);
    });
    mockOpenFile.mockResolvedValue({
      name: 'Illustration 4K.ink',
      dimensions: { width: 2160, height: 3840, dpi: 300 },
      colorMode: 'color',
      layers: [baseLayer],
    });

    await act(async () => {
      hookApi!.handleTriggerOpenFile();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(mockTauriInvoke).toHaveBeenCalledWith(
      'native_pick_open_path',
      expect.objectContaining({ title: 'Open File' })
    );
    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useDocumentStore.getState().savedFileInfo?.path).toBe('D:\\Art\\Illustration 4K.ink');
    expect(mockSaveRecentDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Illustration 4K.ink',
        path: 'D:\\Art\\Illustration 4K.ink',
      })
    );
  });

  it('falls back to native_pick_open_path in the file directory if direct Tauri read is denied', async () => {
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const params = makeParams();
    mountLifecycle(params);

    const payload = new Uint8Array([73, 78, 75, 50]);
    let readAttempt = 0;
    mockTauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'read_file_binary') {
        readAttempt += 1;
        if (readAttempt === 1) {
          throw new Error('Access denied: file is outside allowed InkStudio paths');
        }
        return payload.buffer;
      }
      if (cmd === 'native_pick_open_path') {
        return {
          canceled: false,
          fileName: 'Illustration 4K.ink',
          path: 'D:\\Art\\Illustration 4K.ink',
          directory: 'D:\\Art',
          extension: '.ink',
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });
    mockOpenFile.mockResolvedValue({
      name: 'Illustration 4K.ink',
      dimensions: { width: 2160, height: 3840, dpi: 300 },
      colorMode: 'color',
      layers: [baseLayer],
    });

    const legacyRecent: RecentDocument = {
      id: 'legacy-recent-1',
      title: 'Illustration 4K.ink',
      path: '\\\\?\\D:\\Art\\Illustration 4K.ink',
      size: 16357786,
      lastOpened: Date.now() - 17 * 3600 * 1000,
      isStarred: true,
      isSaved: true,
      fileType: '.ink',
    };

    await act(async () => {
      await hookApi!.handleSelectWelcomeDocument(legacyRecent);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(mockTauriInvoke).toHaveBeenCalledWith(
      'native_pick_open_path',
      expect.objectContaining({ initialDir: 'D:\\Art' })
    );
    expect(useUiStore.getState().appView).toBe('workspace');
    expect(useDocumentStore.getState().activeDocumentId).toBe('legacy-recent-1');
    expect(mockSaveRecentDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'legacy-recent-1',
        path: 'D:\\Art\\Illustration 4K.ink',
        isStarred: true,
      })
    );
  });
});
