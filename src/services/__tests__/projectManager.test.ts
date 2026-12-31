import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from 'vitest';
import type { DocumentTab } from '../../types/editor';
import type { ComicProject, NewProjectOptions, PageExportOptions } from '../../types/project';
import { documentStoreActions, uiStoreActions, useDocumentStore, useUiStore } from '../../stores';
import { useProjectStore } from '../../stores/useProjectStore';
import { _resetAppCloseFlowForTests, finalizeAppClose } from '../../utils/appCloseFlow';
import { DEFAULT_PAGE_NUMBERS } from '../../utils/pageNumbers';
import { projectManager } from '../projectManager';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
/** Sends an export progress event while the listener is attached. */
let sendProgress: ((payload: { done: number; total: number }) => void) | null = null;
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    sendProgress = (payload) => handler({ payload });
    return () => {
      sendProgress = null;
    };
  }),
}));
vi.mock('../../utils/recentDocumentsManager', () => ({ saveRecentDocument: vi.fn(async () => {}) }));

const page = {
  width: 100,
  height: 200,
  dpi: 72,
  colorMode: 'color',
  backgroundColor: '#ffffff',
  toneFrequency: 60,
  frameFolder: false,
  guides: null,
} as const;
const layout = { facing: true, binding: 'left', startSide: 'right' } as const;
const project = (...ids: string[]): ComicProject => ({
  path: '/art/M/M.inkproj',
  title: 'M',
  layout,
  page,
  pageNumbers: null,
  pages: ids.map((id) => ({ id, path: `/art/M/pages/${id}.ink`, missing: false })),
});
const tab = (id: string, pageId: string, isDirty = false) =>
  ({ id, name: pageId, isDirty, sourcePath: `/art/M/pages/${pageId}.ink`, layers: [] }) as unknown as DocumentTab;

/** Backend answers by command. Previews are always available. */
let answers: Record<string, unknown>;
const host = {
  openFilePaths: vi.fn(async () => {}),
  forceCloseDocument: vi.fn(),
  saveDocument: vi.fn(async (): Promise<'saved' | 'canceled' | 'error'> => 'saved'),
};
const commands = () => invoke.mock.calls.map(([name]) => name as string);
let unbind: () => void;

beforeEach(() => {
  answers = {};
  invoke.mockImplementation(async (name: string, args: { ids: string[] }) => {
    if (name === 'project_page_previews') return args.ids.map((id) => ({ id, dataUrl: `data:${id}` }));
    const answer = answers[name];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  unbind = projectManager.bindHost(host);
});

afterEach(() => {
  unbind();
  vi.clearAllMocks();
  useProjectStore.reset();
  useDocumentStore.reset();
  useUiStore.reset();
});

describe('projectManager', () => {
  const options: NewProjectOptions = { name: 'M', layout, page, pageCount: 2 };

  it('creates a project at the chosen place and opens page 1', async () => {
    answers.native_pick_save_path = { canceled: false, path: '/art/M.inkproj', directory: '/art' };
    answers.project_create = project('a', 'b');
    expect(await projectManager.create(options)).toBe(true);
    expect(invoke).toHaveBeenCalledWith('project_create', {
      path: '/art/M.inkproj',
      layout,
      page,
      pageCount: 2,
    });
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/a.ink']);
    expect(useUiStore.getState().isLoadingFile).toBe(false);
  });

  it('creates nothing when the save dialog is canceled', async () => {
    answers.native_pick_save_path = { canceled: true };
    expect(await projectManager.create(options)).toBe(false);
    expect(commands()).not.toContain('project_create');
    expect(useProjectStore.getState().project).toBeNull();
  });

  it('opens a project without changing the open documents', async () => {
    documentStoreActions.setDocuments([tab('d', 'other')]);
    answers.project_open = project('a', 'b');
    await projectManager.open('/art/M/M.inkproj');
    expect(host.openFilePaths).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(useProjectStore.getState().previews).toEqual({ a: 'data:a', b: 'data:b' })
    );
  });

  it('imports a Clip Studio Paint work as a new project', async () => {
    documentStoreActions.setDocuments([tab('d', 'other')]);
    const alert = vi.spyOn(uiStoreActions, 'alertDialog').mockResolvedValue();
    answers.native_pick_save_path = { canceled: false, path: '/art/Book.inkproj', directory: '/art' };
    const respond = invoke.getMockImplementation()!;
    let status = '';
    invoke.mockImplementation(async (name: string, args: { ids: string[] }) => {
      if (name !== 'project_import_clip') return respond(name, args);
      sendProgress?.({ done: 1, total: 2 });
      status = useUiStore.getState().loadingStatus;
      return { project: project('a', 'b'), skippedCorrectionLayers: 0 };
    });
    await projectManager.open('C:\\clip\\Book.CMC');
    expect(invoke).toHaveBeenCalledWith(
      'native_pick_save_path',
      expect.objectContaining({ suggestedName: 'Book.inkproj' })
    );
    expect(invoke).toHaveBeenCalledWith('project_import_clip', {
      source: 'C:\\clip\\Book.CMC',
      path: '/art/Book.inkproj',
    });
    expect(status).toBe('Imported 1 of 2 pages');
    expect(sendProgress).toBeNull();
    expect(useUiStore.getState().isLoadingFile).toBe(false);
    expect(useProjectStore.getState().project?.pages).toHaveLength(2);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/a.ink']);
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
  });

  it('cancels a running import and waits for it before the app closes', async () => {
    answers.native_pick_save_path = { canceled: false, path: '/art/Book.inkproj', directory: '/art' };
    let finish: (result: null) => void = () => {};
    answers.project_import_clip = new Promise((resolve) => (finish = resolve));
    const destroyTauriWindow = vi.fn(async () => {});
    await projectManager.stopImport();
    expect(commands()).not.toContain('project_import_cancel');

    const importing = projectManager.open('/clip/Book.cmc');
    await vi.waitFor(() => expect(commands()).toContain('project_import_clip'));
    const closing = finalizeAppClose({ isTauri: () => true, flushBrushSettings: () => {}, destroyTauriWindow });
    const cancels = () => commands().filter((name) => name === 'project_import_cancel').length;
    await vi.waitFor(() => expect(cancels()).toBe(1));
    // The backend may have missed the first one
    sendProgress?.({ done: 0, total: 2 });
    await vi.waitFor(() => expect(cancels()).toBe(2));
    expect(destroyTauriWindow).not.toHaveBeenCalled();
    finish(null);
    await Promise.all([importing, closing]);
    expect(destroyTauriWindow).toHaveBeenCalledOnce();
    expect(useProjectStore.getState().project).toBeNull();
    expect(host.openFilePaths).not.toHaveBeenCalled();
    _resetAppCloseFlowForTests();
  });

  it('tells about import errors and left out layers, and stops when canceled', async () => {
    const alert = vi.spyOn(uiStoreActions, 'alertDialog').mockResolvedValue();
    answers.native_pick_save_path = { canceled: true };
    await projectManager.open('/clip/Book.cmc');
    expect(commands()).not.toContain('project_import_clip');

    answers.native_pick_save_path = { canceled: false, path: '/art/Book.inkproj', directory: '/art' };
    answers.project_import_clip = new Error('Page file is missing');
    await projectManager.open('/clip/Book.cmc');
    expect(alert).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Could Not Import Project', detail: 'Page file is missing' })
    );
    expect(useProjectStore.getState().project).toBeNull();
    expect(useUiStore.getState().isLoadingFile).toBe(false);

    const alertInTurn = vi.spyOn(uiStoreActions, 'alertDialogInTurn').mockResolvedValue();
    answers.project_import_clip = { project: project('a'), skippedCorrectionLayers: 2 };
    await projectManager.open('/clip/Book.cmc');
    expect(alertInTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Correction Layers Left Out', message: expect.stringContaining('2 correction') })
    );
    alertInTurn.mockRestore();
    alert.mockRestore();
  });

  it('steps through the pages and stops at both ends', async () => {
    answers.project_open = project('a', 'b');
    documentStoreActions.commitDocumentState({ documents: [tab('d', 'a')], activeDocumentId: 'd' });
    await projectManager.open('/art/M/M.inkproj');
    await projectManager.stepPage(-1);
    expect(host.openFilePaths).not.toHaveBeenCalled();
    await projectManager.stepPage(1);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/b.ink']);
  });

  it('steps over pages whose file is missing', async () => {
    const book = project('a', 'b', 'c');
    book.pages[1].missing = true;
    answers.project_open = book;
    documentStoreActions.commitDocumentState({ documents: [tab('d', 'a')], activeDocumentId: 'd' });
    await projectManager.open('/art/M/M.inkproj');
    await projectManager.stepPage(1);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/c.ink']);
  });

  it('saves unsaved pages before duplicating and stops if that fails', async () => {
    useProjectStore.setState({ project: project('a', 'b') });
    documentStoreActions.setDocuments([tab('d', 'a', true)]);
    host.saveDocument.mockResolvedValueOnce('canceled');
    await projectManager.duplicatePages(['a']);
    expect(commands()).not.toContain('project_duplicate_pages');

    answers.project_duplicate_pages = project('a', 'c', 'b');
    await projectManager.duplicatePages(['a']);
    expect(host.saveDocument).toHaveBeenCalledWith('d');
    expect(useProjectStore.getState().project?.pages).toHaveLength(3);
  });

  it('closes tabs of removed pages only after the removal worked', async () => {
    useProjectStore.setState({ project: project('a', 'b'), selectedPageIds: ['a'] });
    documentStoreActions.setDocuments([tab('d', 'a'), tab('e', 'b')]);
    const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(true);

    answers.project_remove_pages = new Error('disk full');
    expect(await projectManager.removePages(['a'])).toBe(false);
    expect(host.forceCloseDocument).not.toHaveBeenCalled();

    answers.project_remove_pages = project('b');
    expect(await projectManager.removePages(['a'])).toBe(true);
    expect(host.forceCloseDocument.mock.calls).toEqual([['d']]);
    expect(useProjectStore.getState().selectedPageIds).toEqual([]);
    confirm.mockRestore();
  });

  it('does not remove every page', async () => {
    useProjectStore.setState({ project: project('a', 'b') });
    expect(await projectManager.removePages(['a', 'b'])).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('reloads the preview when a page is saved', async () => {
    useProjectStore.setState({ project: project('a', 'b'), previews: { a: 'old', b: 'old' } });
    documentStoreActions.setDocuments([tab('d', 'a', true)]);
    documentStoreActions.setDocuments([tab('d', 'a', false)]);
    await vi.waitFor(() =>
      expect(useProjectStore.getState().previews).toEqual({ a: 'data:a', b: 'old' })
    );
  });

  it('saves the page number settings', async () => {
    useProjectStore.setState({ project: project('a') });
    answers.project_set_page_numbers = { ...project('a'), pageNumbers: DEFAULT_PAGE_NUMBERS };
    expect(await projectManager.setPageNumbers(DEFAULT_PAGE_NUMBERS)).toBe(true);
    expect(invoke).toHaveBeenCalledWith('project_set_page_numbers', {
      path: '/art/M/M.inkproj',
      numbers: DEFAULT_PAGE_NUMBERS,
    });
    expect(useProjectStore.getState().project?.pageNumbers).toEqual(DEFAULT_PAGE_NUMBERS);
  });

  describe('exportPages', () => {
    const pdf: PageExportOptions = { container: 'pdf', image: 'jpeg', quality: 0.9, crop: 'trim' };
    const progress = () => useProjectStore.getState().exportProgress;
    let confirm: MockInstance<typeof uiStoreActions.confirmDialog>;

    beforeEach(() => {
      useProjectStore.setState({ project: project('a', 'b') });
      answers.native_pick_save_path = { canceled: false, path: '/out/M.pdf', directory: '/out' };
      answers.project_export = '/out/M.pdf';
      confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(true);
    });
    afterEach(() => confirm.mockRestore());

    it('exports to the chosen file and names it in the message', async () => {
      expect(await projectManager.exportPages(['a', 'b'], pdf)).toBe(true);
      expect(invoke).toHaveBeenCalledWith('project_export', {
        path: '/art/M/M.inkproj',
        ids: ['a', 'b'],
        target: '/out/M.pdf',
        options: pdf,
        stamps: [],
      });
      expect(useUiStore.getState().toastMessage).toContain('/out/M.pdf');
      expect(confirm).not.toHaveBeenCalled();
      expect(progress()).toBeNull();
      expect(sendProgress).toBeNull();
    });

    it('sends the drawn numbers of the exported pages', async () => {
      const ctx = {
        measureText: () => ({
          actualBoundingBoxAscent: 70,
          actualBoundingBoxDescent: 0,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: 9,
        }),
        strokeText: vi.fn(),
        fillText: vi.fn(),
      };
      const createElement = () => ({ getContext: () => ctx, toDataURL: () => `data:image/png;base64,${btoa('abc')}` });
      vi.stubGlobal('document', { createElement });
      const numbers = { ...DEFAULT_PAGE_NUMBERS, start: 7, firstPage: 2 };
      useProjectStore.setState({ project: { ...project('a', 'b', 'c'), pageNumbers: numbers } });
      const stamps = () => invoke.mock.calls.filter(([name]) => name === 'project_export').pop()![1].stamps;
      try {
        await projectManager.exportPages(['a', 'b'], pdf);
        // Page 1 shows none, page 3 is not exported. Page 2 of this book is a left page.
        const place = { edge: 'bottom', marginXMm: 8, marginYMm: 8 };
        expect(stamps()).toEqual([{ id: 'b', png: [97, 98, 99], dpi: 72, half: null, align: 'left', ...place }]);
        expect(ctx.fillText.mock.calls.map(([text]) => text)).toEqual(['8']);

        await projectManager.exportPages(['a', 'b'], pdf, false);
        expect(stamps()).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('waits for the font of the numbers', async () => {
      const fonts = new Set<unknown>();
      let fails = true;
      const drawnWith: number[] = [];
      const box = { actualBoundingBoxAscent: 70, actualBoundingBoxDescent: 0, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 9 };
      const ctx = { measureText: () => box, strokeText: () => {}, fillText: () => drawnWith.push(fonts.size) };
      const createElement = () => ({ getContext: () => ctx, toDataURL: () => `data:image/png;base64,${btoa('a')}` });
      vi.stubGlobal('document', { createElement, fonts });
      vi.stubGlobal(
        'FontFace',
        class {
          load = async () => {
            if (fails) throw new Error('rejected');
            return this;
          };
        }
      );
      const numbers = { ...DEFAULT_PAGE_NUMBERS, fontFamily: "'Walrus Manga', sans-serif" };
      useProjectStore.setState({ project: { ...project('a'), pageNumbers: numbers } });
      try {
        // No export with a substitute
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(await projectManager.exportPages(['a'], pdf)).toBe(false);
        expect(commands()).not.toContain('project_export');

        fails = false;
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 5000);
        expect(await projectManager.exportPages(['a'], pdf)).toBe(true);
        // Regular, italic, bold and bold italic
        expect(drawnWith).toEqual([4]);
      } finally {
        vi.mocked(Date.now).mockRestore?.();
        vi.mocked(console.warn).mockRestore?.();
        vi.unstubAllGlobals();
      }
    });

    it('fails instead of leaving the numbers out', async () => {
      vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
      try {
        useProjectStore.setState({ project: { ...project('a'), pageNumbers: DEFAULT_PAGE_NUMBERS } });
        expect(await projectManager.exportPages(['a'], pdf)).toBe(false);
        expect(commands()).not.toContain('project_export');
        expect(progress()).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('suggests a name and file type for each format', async () => {
      const suggested = async (options: Partial<PageExportOptions>) => {
        invoke.mockClear();
        await projectManager.exportPages(['a'], { ...pdf, ...options });
        const args = invoke.mock.calls.find(([name]) => name === 'native_pick_save_path')![1];
        return [args.suggestedName, ...args.filters[0].extensions];
      };
      expect(await suggested({})).toEqual(['M.pdf', 'pdf']);
      expect(await suggested({ container: 'cbz' })).toEqual(['M.cbz', 'cbz']);
      expect(await suggested({ container: 'images' })).toEqual(['M_pages.jpg', 'jpg']);
      expect(await suggested({ container: 'images', image: 'png' })).toEqual(['M_pages.png', 'png']);
    });

    it('saves unsaved pages of the export first, and only those', async () => {
      documentStoreActions.setDocuments([tab('d', 'a', true), tab('e', 'b', true)]);
      expect(await projectManager.exportPages(['a'], pdf)).toBe(true);
      expect(host.saveDocument.mock.calls).toEqual([['d']]);
      expect(host.saveDocument.mock.invocationCallOrder[0]).toBeLessThan(
        invoke.mock.invocationCallOrder[commands().indexOf('project_export')]
      );
    });

    it('stops when saving is refused, fails or the save dialog is canceled', async () => {
      documentStoreActions.setDocuments([tab('d', 'a', true)]);
      confirm.mockResolvedValueOnce(false);
      expect(await projectManager.exportPages(['a'], pdf)).toBe(false);
      expect(host.saveDocument).not.toHaveBeenCalled();

      host.saveDocument.mockResolvedValueOnce('error');
      expect(await projectManager.exportPages(['a'], pdf)).toBe(false);

      answers.native_pick_save_path = { canceled: true };
      expect(await projectManager.exportPages(['b'], pdf)).toBe(false);
      expect(commands()).not.toContain('project_export');
    });

    it('reports an export error with its own message', async () => {
      answers.project_export = new Error('Page 2: disk full');
      expect(await projectManager.exportPages(['a', 'b'], pdf)).toBe(false);
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'The pages could not be exported.',
          detail: 'Page 2: disk full',
        })
      );
      expect(progress()).toBeNull();
      expect(useProjectStore.getState().isBusy).toBe(false);
    });

    it('stops a running export before the app closes', async () => {
      const destroyTauriWindow = vi.fn(async () => {});
      const close = () => finalizeAppClose({ isTauri: () => true, flushBrushSettings: () => {}, destroyTauriWindow });
      let finish: (path: string | null) => void = () => {};
      answers.project_export = new Promise((resolve) => (finish = resolve));
      const exporting = projectManager.exportPages(['a'], pdf);
      await vi.waitFor(() => expect(commands()).toContain('project_export'));

      const closing = close();
      await vi.waitFor(() => expect(commands()).toContain('project_export_cancel'));
      expect(destroyTauriWindow).not.toHaveBeenCalled();
      finish(null);
      await Promise.all([exporting, closing]);
      expect(destroyTauriWindow).toHaveBeenCalledOnce();
      _resetAppCloseFlowForTests();
    });

    it('closes the app even when the export does not stop', async () => {
      vi.useFakeTimers();
      try {
        useProjectStore.setState({ exportProgress: { done: 0, total: 1 } });
        let stopped = false;
        void projectManager.stopExport().then(() => (stopped = true));
        await vi.advanceTimersByTimeAsync(9_000);
        expect(stopped).toBe(false);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(stopped).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows progress, and repeats a cancel the backend may have missed', async () => {
      let finish: (path: string | null) => void = () => {};
      answers.project_export = new Promise((resolve) => (finish = resolve));
      const exporting = projectManager.exportPages(['a', 'b'], pdf);
      await vi.waitFor(() => expect(commands()).toContain('project_export'));
      expect(progress()).toEqual({ done: 0, total: 2 });
      const cancels = () => commands().filter((name) => name === 'project_export_cancel').length;

      projectManager.cancelExport();
      await vi.waitFor(() => expect(cancels()).toBe(1));
      sendProgress?.({ done: 1, total: 2 });
      expect(progress()).toEqual({ done: 1, total: 2 });
      await vi.waitFor(() => expect(cancels()).toBe(2));

      finish(null);
      expect(await exporting).toBe(false);
      expect(progress()).toBeNull();
      expect(useUiStore.getState().toastMessage).toBeFalsy();

      // The next export starts without the old cancel.
      answers.project_export = '/out/M.pdf';
      expect(await projectManager.exportPages(['a'], pdf)).toBe(true);
      expect(cancels()).toBe(2);
    });
  });

  it('combines two pages, closes their tabs and opens the spread', async () => {
    const before = project('a', 'b', 'c');
    useProjectStore.setState({ project: before });
    documentStoreActions.commitDocumentState({
      documents: [tab('d', 'a', true), tab('e', 'c')],
      activeDocumentId: 'd',
    });
    const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(true);
    const pair = [before.pages[0], before.pages[1]] as const;

    host.saveDocument.mockResolvedValueOnce('canceled');
    expect(await projectManager.combinePages(pair)).toBe(false);
    expect(commands()).not.toContain('project_combine_pages');

    answers.project_combine_pages = new Error('disk full');
    expect(await projectManager.combinePages(pair)).toBe(false);
    expect(host.forceCloseDocument).not.toHaveBeenCalled();
    expect(host.openFilePaths).not.toHaveBeenCalled();

    answers.project_combine_pages = project('s', 'c');
    expect(await projectManager.combinePages(pair)).toBe(true);
    expect(invoke).toHaveBeenCalledWith('project_combine_pages', { path: before.path, firstId: 'a' });
    expect(host.forceCloseDocument.mock.calls).toEqual([['d']]);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/s.ink']);
    expect(useUiStore.getState().isLoadingFile).toBe(false);
    confirm.mockRestore();
  });

  it('opens only the changed pages again after new settings', async () => {
    useProjectStore.setState({
      project: project('a', 'b'),
      previews: { a: 'old', b: 'old' },
    });
    documentStoreActions.commitDocumentState({
      documents: [tab('d', 'a'), tab('e', 'b')],
      activeDocumentId: 'd',
    });
    const after = project('a', 'b');
    after.pages[0].path = '/art/M/pages/new.ink';
    answers.project_set_settings = after;
    expect(await projectManager.setSettings(layout, page)).toBe(true);
    expect(host.forceCloseDocument.mock.calls).toEqual([['d']]);
    expect(host.openFilePaths).toHaveBeenCalledWith(['/art/M/pages/new.ink']);
    await vi.waitFor(() =>
      expect(useProjectStore.getState().previews).toEqual({ a: 'data:a', b: 'old' })
    );
  });
});
