import { t, td } from '../i18n';
import {
  uiStoreActions,
  useDocumentStore,
  useUiStore,
  workspaceStoreActions,
} from '../stores';
import {
  findPageIndexOfDocument,
  projectStoreActions,
  useProjectStore,
} from '../stores/useProjectStore';
import type { DocumentTab } from '../types/editor';
import type {
  ClipImportResult,
  ComicProject,
  NewProjectOptions,
  PageExportOptions,
  PageExportProgress,
  PageNumbers,
  ProjectLayout,
  ProjectPage,
  ProjectPageSpec,
} from '../types/project';
import { extractFilenameFromPath } from '../utils/fileDropImport';
import { getRememberedSaveDir, rememberSaveDir } from '../utils/fileSaveDialog';
import { findOpenDocumentBySourcePath, normalizePathForComparison } from '../utils/osFileOpen';
import { createNumberStamps } from '../utils/pageNumbers';
import { ensureTextFont, isTextFontReady } from '../utils/privateFonts';
import { saveRecentDocument } from '../utils/recentDocumentsManager';

/** Document operations the app provides to the page manager. */
export interface ProjectHost {
  openFilePaths: (paths: readonly string[]) => Promise<void>;
  /** Closes a tab without asking about unsaved changes. */
  forceCloseDocument: (id: string) => void;
  saveDocument: (id: string) => Promise<'saved' | 'canceled' | 'error'>;
}

interface PickSavePathResult {
  canceled: boolean;
  path?: string | null;
  directory?: string | null;
}

export const PROJECT_EXTENSION = '.inkproj';
/** Clip Studio Paint multi-page work. It is converted into a new project. */
const CLIP_WORK_EXTENSION = '.cmc';
const PREVIEW_BATCH = 12;
const EXPORT_PROGRESS_EVENT = 'project-export-progress';
const IMPORT_PROGRESS_EVENT = 'project-import-progress';
/** Time a canceled export or import gets to finish its page and remove its files on app close. */
const STOP_TIMEOUT_MS = 10_000;

let host: ProjectHost | null = null;
/** Project operations run one after another, so an older snapshot never replaces a newer one. */
let queue: Promise<unknown> = Promise.resolve();
let isExportCanceled = false;
let isImportCanceled = false;
/** Settles when the running import has finished or removed its files. */
let runningImport: Promise<unknown> | null = null;

function isClipWorkPath(path: string): boolean {
  return path.toLowerCase().endsWith(CLIP_WORK_EXTENSION);
}

/** Whether the path is opened as a project instead of a document. */
export function isProjectPath(path: string | null | undefined): boolean {
  return Boolean(
    path && (path.toLowerCase().endsWith(PROJECT_EXTENSION) || isClipWorkPath(path))
  );
}

async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

function reportError(title: string, message: string, err: unknown): void {
  void uiStoreActions.alertDialog({
    title,
    message,
    detail: err instanceof Error ? err.message : String(err),
  });
}

/** Queues an operation. Errors are shown to the user and reported as `false`. */
function run(
  errorTitle: string,
  op: () => Promise<void>,
  errorMessage = t('The comic project could not be updated.')
): Promise<boolean> {
  const next = queue.then(async () => {
    projectStoreActions.setBusy(true);
    try {
      await op();
      return true;
    } catch (err: unknown) {
      reportError(errorTitle, errorMessage, err);
      return false;
    } finally {
      projectStoreActions.setBusy(false);
    }
  });
  queue = next;
  return next;
}

function requireProject(): ComicProject {
  const { project } = useProjectStore.getState();
  if (!project) throw new Error(t('No comic project is open.'));
  return project;
}

function findPageDocument(project: ComicProject, pageId: string): DocumentTab | undefined {
  const page = project.pages.find((p) => p.id === pageId);
  return page && findOpenDocumentBySourcePath(useDocumentStore.getState().documents, page.path);
}

async function loadPreviews(project: ComicProject, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += PREVIEW_BATCH) {
    const batch = await call<Array<{ id: string; dataUrl: string | null }>>(
      'project_page_previews',
      { path: project.path, ids: ids.slice(i, i + PREVIEW_BATCH) }
    );
    if (useProjectStore.getState().project?.path !== project.path) return;
    projectStoreActions.mergePreviews(
      Object.fromEntries(batch.flatMap((p) => (p.dataUrl ? [[p.id, p.dataUrl]] : [])))
    );
  }
}

function refreshPreviews(project: ComicProject, ids: string[]): void {
  if (ids.length === 0) return;
  loadPreviews(project, ids).catch((err) => console.warn('[Project] Preview failed:', err));
}

/** Saves the unsaved tabs of these pages. Returns `false` when one stays unsaved. */
async function savePages(project: ComicProject, ids: string[]): Promise<boolean> {
  for (const id of ids) {
    const doc = findPageDocument(project, id);
    if (doc?.isDirty && (await host?.saveDocument(doc.id)) !== 'saved') return false;
  }
  return true;
}

/** Asks where a new project goes. It gets its own folder there. */
async function pickProjectTarget(name: string, title: string): Promise<string | null> {
  const picked = await call<PickSavePathResult>('native_pick_save_path', {
    suggestedName: `${name}${PROJECT_EXTENSION}`,
    filters: [{ name: t('Comic Project'), extensions: ['inkproj'] }],
    defaultFilterIndex: 0,
    title,
    initialDir: getRememberedSaveDir('project'),
  });
  if (picked.canceled || !picked.path) return null;
  rememberSaveDir('project', picked.directory);
  return picked.path;
}

/**
 * Converts a Clip Studio Paint work into a project at `target` and shows the progress. Returns
 * nothing when canceled.
 */
async function convertClipWork(source: string, target: string): Promise<ClipImportResult | null> {
  isImportCanceled = false;
  uiStoreActions.setLoading(true, t('Importing pages...'));
  let unlisten: (() => void) | undefined;
  try {
    const { listen } = await import('@tauri-apps/api/event');
    unlisten = await listen<PageExportProgress>(IMPORT_PROGRESS_EVENT, ({ payload }) => {
      uiStoreActions.setLoading(true, t('Imported {done} of {total} pages', { ...payload }));
      // A cancel sent before the import had started was not seen by it.
      if (isImportCanceled) sendCancel('project_import_cancel');
    });
    return await call<ClipImportResult | null>('project_import_clip', { source, path: target });
  } finally {
    unlisten?.();
    uiStoreActions.setLoading(false, '');
  }
}

const EXPORT_FILTERS = {
  images: { name: 'Images', extensions: { png: 'png', jpeg: 'jpg' } },
  cbz: { name: 'Comic Archive (CBZ)', extensions: { png: 'cbz', jpeg: 'cbz' } },
  pdf: { name: 'PDF Document', extensions: { png: 'pdf', jpeg: 'pdf' } },
} as const;

/** Asks where the export goes. Images get a new folder with the chosen name. */
async function pickExportTarget(
  project: ComicProject,
  { container, image }: PageExportOptions
): Promise<string | null> {
  const filter = EXPORT_FILTERS[container];
  const extension = filter.extensions[image];
  const name = container === 'images' ? `${project.title}_pages` : project.title;
  const picked = await call<PickSavePathResult>('native_pick_save_path', {
    suggestedName: `${name}.${extension}`,
    filters: [{ name: td(filter.name), extensions: [extension] }],
    defaultFilterIndex: 0,
    title: t('Export Pages'),
    initialDir: getRememberedSaveDir('project-export'),
  });
  if (picked.canceled || !picked.path) return null;
  rememberSaveDir('project-export', picked.directory);
  return picked.path;
}

/** Runs the export and keeps the progress in the store. Returns nothing when canceled. */
async function writeExport(
  project: ComicProject,
  ids: string[],
  target: string,
  options: PageExportOptions,
  withNumbers: boolean
): Promise<string | null> {
  isExportCanceled = false;
  projectStoreActions.setExportProgress({ done: 0, total: ids.length });
  let unlisten: (() => void) | undefined;
  try {
    const { listen } = await import('@tauri-apps/api/event');
    unlisten = await listen<PageExportProgress>(EXPORT_PROGRESS_EVENT, ({ payload }) => {
      projectStoreActions.setExportProgress(payload);
      // A cancel sent before the export had started was not seen by it.
      if (isExportCanceled) sendCancel('project_export_cancel');
    });
    const numberFont = withNumbers && project.pageNumbers?.enabled ? project.pageNumbers.fontFamily : '';
    await ensureTextFont(numberFont);
    if (!isTextFontReady(numberFont)) throw new Error(t('The page numbers could not be drawn.'));
    const stamps = withNumbers ? createNumberStamps(project, ids) : [];
    return await call<string | null>('project_export', {
      path: project.path,
      ids,
      target,
      options,
      stamps,
    });
  } finally {
    unlisten?.();
    projectStoreActions.setExportProgress(null);
  }
}

function sendCancel(command: 'project_export_cancel' | 'project_import_cancel'): void {
  call(command, {}).catch((err) => console.warn('[Project] Cancel failed:', err));
}

/** Applies a new snapshot and loads previews of pages that have none yet. */
function applySnapshot(project: ComicProject): void {
  projectStoreActions.setProject(project);
  const { previews } = useProjectStore.getState();
  refreshPreviews(
    project,
    project.pages.filter((p) => !p.missing && !previews[p.id]).map((p) => p.id)
  );
}

/**
 * Runs an operation that writes new files for pages. Their tabs are saved before it and opened
 * again with the new files after it.
 */
async function rewritePages(
  errorTitle: string,
  affected: (project: ComicProject) => string[],
  op: (project: ComicProject) => Promise<ComicProject>
): Promise<boolean> {
  let isDone = false;
  let reopen: string[] = [];
  const ok = await run(errorTitle, async () => {
    const project = requireProject();
    const tabs = affected(project).flatMap((id) => {
      const doc = findPageDocument(project, id);
      return doc ? [{ id, doc }] : [];
    });
    for (const { doc } of tabs) {
      if (doc.isDirty && (await host?.saveDocument(doc.id)) !== 'saved') return;
    }
    uiStoreActions.setLoading(true, t('Updating pages...'));
    try {
      const { activeDocumentId } = useDocumentStore.getState();
      const next = await op(project);
      const pathOf = new Map(next.pages.map((p) => [p.id, p.path]));
      const changed = tabs.filter(
        ({ id }) => pathOf.get(id) !== project.pages.find((p) => p.id === id)?.path
      );
      // The files of these tabs have moved. The one being edited is opened last, so it is in front.
      changed.sort((a, b) => Number(a.doc.id === activeDocumentId) - Number(b.doc.id === activeDocumentId));
      const known = new Set(project.pages.map((p) => p.id));
      reopen = changed.flatMap(({ id }) => pathOf.get(id) ?? []);
      if (changed.some(({ id }) => !pathOf.has(id))) {
        reopen.push(...next.pages.filter((p) => !known.has(p.id)).slice(0, 1).map((p) => p.path));
      }
      changed.forEach(({ doc }) => host?.forceCloseDocument(doc.id));
      applySnapshot(next);
      refreshPreviews(
        next,
        next.pages
          .filter((p) => known.has(p.id) && p.path !== project.pages.find((o) => o.id === p.id)?.path)
          .map((p) => p.id)
      );
      isDone = true;
    } finally {
      uiStoreActions.setLoading(false, '');
    }
  });
  if (reopen.length > 0) await host?.openFilePaths(reopen);
  return ok && isDone;
}

async function showProject(project: ComicProject): Promise<void> {
  // A project opened again from another path keeps no state of the previous one.
  if (useProjectStore.getState().project?.path !== project.path) projectStoreActions.setProject(null);
  projectStoreActions.setProject(project);
  uiStoreActions.setAppView('workspace');
  workspaceStoreActions.focusOrOpenPanel('pages');

  await loadPreviews(project, project.pages.slice(0, 1).map((p) => p.id)).catch(() => undefined);
  const { previews } = useProjectStore.getState();
  refreshPreviews(project, project.pages.slice(1).filter((p) => !p.missing).map((p) => p.id));
  saveRecentDocument({
    id: `project:${normalizePathForComparison(project.path)}`,
    title: `${project.title}${PROJECT_EXTENSION}`,
    path: project.path,
    size: 0,
    coverUrl: project.pages[0] && previews[project.pages[0].id],
    isStarred: false,
    fileType: PROJECT_EXTENSION,
    width: project.page.width,
    height: project.page.height,
    dpi: project.page.dpi,
    isSaved: true,
  }).catch(console.warn);
}

export const projectManager = {
  /** Connects the app's document operations. Returns a cleanup function. */
  bindHost(nextHost: ProjectHost): () => void {
    host = nextHost;

    // A page tab that turns from unsaved to saved has a new preview on disk.
    let documents = useDocumentStore.getState().documents;
    const unsubscribe = useDocumentStore.subscribe(() => {
      const previous = documents;
      documents = useDocumentStore.getState().documents;
      const { project } = useProjectStore.getState();
      if (!project || previous === documents) return;
      const wasDirty = new Set(previous.filter((d) => d.isDirty).map((d) => d.id));
      if (wasDirty.size === 0) return;
      const saved = documents
        .filter((d) => !d.isDirty && wasDirty.has(d.id))
        .map((d) => project.pages[findPageIndexOfDocument(project, d)]?.id)
        .filter((id): id is string => Boolean(id));
      refreshPreviews(project, saved);
    });
    return () => {
      unsubscribe();
      if (host === nextHost) host = null;
    };
  },

  /** Asks where to save, creates the project there and opens its first page. */
  async create(options: NewProjectOptions): Promise<boolean> {
    let created: ComicProject | null = null;
    const ok = await run(t('Could Not Create Project'), async () => {
      const target = await pickProjectTarget(options.name, t('Create Comic Project'));
      if (!target) return;
      uiStoreActions.setLoading(true, t('Creating {count} pages...', { count: options.pageCount }));
      try {
        created = await call<ComicProject>('project_create', {
          path: target,
          layout: options.layout,
          page: options.page,
          pageCount: options.pageCount,
        });
        await showProject(created);
      } finally {
        uiStoreActions.setLoading(false, '');
      }
    });
    const project = created as ComicProject | null;
    if (!ok || !project) return false;
    await projectManager.openPage(project.pages[0].id);
    return true;
  },

  /** Opens a project file. Its first page is opened too when no document is open yet. */
  async open(path: string): Promise<void> {
    if (isClipWorkPath(path)) return projectManager.importClipWork(path);
    const ok = await run(t('Could Not Open Project'), async () => {
      await showProject(await call<ComicProject>('project_open', { path }));
    });
    const { project } = useProjectStore.getState();
    const first = project?.pages.find((p) => !p.missing);
    if (ok && first && useDocumentStore.getState().documents.length === 0) {
      await projectManager.openPage(first.id);
    }
  },

  /** Converts a Clip Studio Paint work into a new project and opens its first page. */
  async importClipWork(source: string): Promise<void> {
    let imported: ClipImportResult | null = null;
    const ok = await run(
      t('Could Not Import Project'),
      async () => {
        const name = extractFilenameFromPath(source).slice(0, -CLIP_WORK_EXTENSION.length);
        const target = await pickProjectTarget(name, t('Import Clip Studio Paint Project'));
        if (!target) return;
        const conversion = convertClipWork(source, target);
        runningImport = conversion;
        try {
          imported = await conversion;
        } finally {
          runningImport = null;
        }
        if (imported) await showProject(imported.project);
      },
      t('The Clip Studio Paint project could not be imported.')
    );
    const result = imported as ClipImportResult | null;
    if (!ok || !result) return;
    const { project, skippedCorrectionLayers } = result;
    await projectManager.openPage(project.pages[0].id);
    if (skippedCorrectionLayers > 0) {
      void uiStoreActions.alertDialogInTurn({
        title: t('Correction Layers Left Out'),
        message: t(
          '{count} correction layer(s) of "{name}" were not imported. Colors can differ from Clip Studio Paint.',
          { count: skippedCorrectionLayers, name: project.title }
        ),
      });
    }
  },

  /** Closes the project. Page tabs stay open. */
  close(): void {
    projectStoreActions.setProject(null);
  },

  async openPage(pageId: string): Promise<void> {
    const page = useProjectStore.getState().project?.pages.find((p) => p.id === pageId);
    if (!page || !host) return;
    if (page.missing) {
      uiStoreActions.showToast(t('The file of this page is missing.'));
      return;
    }
    projectStoreActions.setSelectedPageIds([pageId]);
    await host.openFilePaths([page.path]);
  },

  /** Goes to the next (1) or previous (-1) page in reading order. */
  async stepPage(direction: 1 | -1): Promise<void> {
    const { project } = useProjectStore.getState();
    if (!project || useUiStore.getState().isLoadingFile) return;
    const { documents, activeDocumentId } = useDocumentStore.getState();
    const current = findPageIndexOfDocument(
      project,
      documents.find((d) => d.id === activeDocumentId)
    );
    const ahead =
      current < 0
        ? project.pages
        : direction > 0
          ? project.pages.slice(current + 1)
          : project.pages.slice(0, current).reverse();
    const target = ahead.find((p) => !p.missing);
    if (target) await projectManager.openPage(target.id);
  },

  /** Adds blank pages behind the selected or active page, else at the end. */
  addPages(count: number, index: number): Promise<boolean> {
    return run(t('Could Not Add Pages'), async () => {
      const { path } = requireProject();
      applySnapshot(await call<ComicProject>('project_add_pages', { path, index, count }));
    });
  },

  duplicatePages(ids: string[]): Promise<boolean> {
    return run(t('Could Not Duplicate Pages'), async () => {
      const project = requireProject();
      // The copy is made from the file on disk, so unsaved changes go there first.
      if (!(await savePages(project, ids))) return;
      applySnapshot(await call<ComicProject>('project_duplicate_pages', { path: project.path, ids }));
    });
  },

  async removePages(ids: string[]): Promise<boolean> {
    const { project } = useProjectStore.getState();
    if (!project || ids.length === 0) return false;
    if (ids.length >= project.pages.length) {
      uiStoreActions.showToast(t('A project needs at least one page.'));
      return false;
    }
    const hasUnsaved = ids.some((id) => findPageDocument(project, id)?.isDirty);
    const confirmed = await uiStoreActions.confirmDialog({
      variant: 'danger',
      title: t('Remove Pages'),
      message: t('Remove {count} page(s) from the project?', { count: ids.length }),
      detail: hasUnsaved
        ? t('The files move to the "removed" folder of the project. Unsaved changes on these pages are lost.')
        : t('The files move to the "removed" folder of the project.'),
      confirmLabel: t('Remove'),
    });
    if (!confirmed) return false;
    return run(t('Could Not Remove Pages'), async () => {
      const current = requireProject();
      const open = ids.flatMap((id) => findPageDocument(current, id)?.id ?? []);
      const next = await call<ComicProject>('project_remove_pages', { path: current.path, ids });
      // Tabs close only after the removal worked: they would save to a file that has moved.
      open.forEach((id) => host?.forceCloseDocument(id));
      applySnapshot(next);
    });
  },

  reorderPages(ids: string[]): Promise<boolean> {
    return run(t('Could Not Move Pages'), async () => {
      const { path } = requireProject();
      applySnapshot(await call<ComicProject>('project_reorder_pages', { path, ids }));
    });
  },

  /** Exports pages as image files, CBZ or PDF. Returns whether the export was written. */
  async exportPages(
    ids: string[],
    options: PageExportOptions,
    withNumbers = true
  ): Promise<boolean> {
    let written: string | null = null;
    const ok = await run(
      t('Could Not Export Pages'),
      async () => {
        const project = requireProject();
        // Pages are exported from the files on disk.
        const unsaved = ids.filter((id) => findPageDocument(project, id)?.isDirty);
        if (unsaved.length > 0) {
          const confirmed = await uiStoreActions.confirmDialog({
            title: t('Export Pages'),
            message: t('{count} page(s) have unsaved changes.', { count: unsaved.length }),
            detail: t('They are saved before the export.'),
            confirmLabel: t('Save and Export'),
          });
          if (!confirmed || !(await savePages(project, unsaved))) return;
        }
        const target = await pickExportTarget(project, options);
        if (target) written = await writeExport(project, ids, target, options, withNumbers);
      },
      t('The pages could not be exported.')
    );
    if (!ok || !written) return false;
    uiStoreActions.showToast(
      t('Exported {count} page(s) to {path}', { count: ids.length, path: written })
    );
    return true;
  },

  /** Stops the running export before its next page. Nothing is left behind. */
  cancelExport(): void {
    isExportCanceled = true;
    sendCancel('project_export_cancel');
  },

  /** Cancels a running export and waits until its files are removed, or the time is up. */
  async stopExport(): Promise<void> {
    const isRunning = () => useProjectStore.getState().exportProgress !== null;
    if (!isRunning()) return;
    projectManager.cancelExport();
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const timer = setTimeout(finish, STOP_TIMEOUT_MS);
      const unsubscribe = useProjectStore.subscribe(() => {
        if (!isRunning()) finish();
      });
    });
  },

  /** Same for a running import, which would leave a folder without a project file. */
  async stopImport(): Promise<void> {
    if (!runningImport) return;
    isImportCanceled = true;
    sendCancel('project_import_cancel');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, STOP_TIMEOUT_MS);
    });
    await Promise.race([runningImport.catch(() => undefined), timeout]);
    clearTimeout(timer);
  },

  setLayout(layout: ProjectLayout): Promise<boolean> {
    return run(t('Could Not Change Page Layout'), async () => {
      const { path } = requireProject();
      applySnapshot(await call<ComicProject>('project_set_layout', { path, layout }));
    });
  },

  setPageNumbers(numbers: PageNumbers): Promise<boolean> {
    return run(t('Could Not Change Page Numbers'), async () => {
      const { path } = requireProject();
      applySnapshot(await call<ComicProject>('project_set_page_numbers', { path, numbers }));
    });
  },

  /** Changes paper size, print guides and layout, also of the pages that exist already. */
  setSettings(layout: ProjectLayout, page: ProjectPageSpec): Promise<boolean> {
    return rewritePages(
      t('Could Not Change Project Settings'),
      (project) => project.pages.map((p) => p.id),
      ({ path }) => call<ComicProject>('project_set_settings', { path, layout, page })
    );
  },

  /** Joins two facing pages into one canvas. */
  async combinePages(pair: readonly [ProjectPage, ProjectPage]): Promise<boolean> {
    const confirmed = await uiStoreActions.confirmDialog({
      variant: 'confirm',
      title: t('Combine Pages'),
      message: t('Combine the two facing pages into one canvas?'),
      detail: t(
        'Each page keeps its layers in a folder, and you can split the spread again. The two old files move to the "removed" folder of the project.'
      ),
      confirmLabel: t('Combine'),
    });
    if (!confirmed) return false;
    return rewritePages(
      t('Could Not Combine Pages'),
      () => pair.map((p) => p.id),
      ({ path }) => call<ComicProject>('project_combine_pages', { path, firstId: pair[0].id })
    );
  },

  /** Cuts a spread into its two pages. */
  async splitSpread(id: string): Promise<boolean> {
    const confirmed = await uiStoreActions.confirmDialog({
      variant: 'confirm',
      title: t('Split Spread'),
      message: t('Split the spread into two pages?'),
      detail: t(
        'Everything is cut at the fold. The file of the spread moves to the "removed" folder of the project.'
      ),
      confirmLabel: t('Split'),
    });
    if (!confirmed) return false;
    return rewritePages(
      t('Could Not Split Spread'),
      () => [id],
      ({ path }) => call<ComicProject>('project_split_spread', { path, id })
    );
  },
};
