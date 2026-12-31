import type { ComicProject, PageExportProgress } from '../types/project';
import type { DocumentTab } from '../types/editor';
import { normalizePathForComparison } from '../utils/osFileOpen';
import { createStore } from './createStore';

export interface ProjectStoreState {
  project: ComicProject | null;
  /** Page previews by page id. */
  previews: Record<string, string>;
  selectedPageIds: string[];
  isBusy: boolean;
  showPrintGuides: boolean;
  /** Set while pages are exported. */
  exportProgress: PageExportProgress | null;
}

export const useProjectStore = createStore<ProjectStoreState>(() => ({
  project: null,
  previews: {},
  selectedPageIds: [],
  isBusy: false,
  showPrintGuides: true,
  exportProgress: null,
}));

export const projectStoreActions = {
  /** Replaces the project snapshot and drops state of pages that no longer exist. */
  setProject(project: ComicProject | null): void {
    useProjectStore.setState((prev) => {
      const ids = new Set(project?.pages.map((p) => p.id));
      return {
        project,
        previews: Object.fromEntries(Object.entries(prev.previews).filter(([id]) => ids.has(id))),
        selectedPageIds: prev.selectedPageIds.filter((id) => ids.has(id)),
      };
    });
  },

  mergePreviews(previews: Record<string, string>): void {
    useProjectStore.setState((prev) => ({ previews: { ...prev.previews, ...previews } }));
  },

  setSelectedPageIds(selectedPageIds: string[]): void {
    useProjectStore.setState({ selectedPageIds });
  },

  setBusy(isBusy: boolean): void {
    useProjectStore.setState({ isBusy });
  },

  setExportProgress(exportProgress: PageExportProgress | null): void {
    useProjectStore.setState({ exportProgress });
  },

  togglePrintGuides(): boolean {
    const showPrintGuides = !useProjectStore.getState().showPrintGuides;
    useProjectStore.setState({ showPrintGuides });
    return showPrintGuides;
  },
};

/** Index of the project page a document tab shows, or -1. */
export function findPageIndexOfDocument(
  project: ComicProject | null,
  doc: Pick<DocumentTab, 'sourcePath' | 'savedFileInfo'> | null | undefined
): number {
  const path = normalizePathForComparison(doc?.sourcePath ?? doc?.savedFileInfo?.path);
  if (!project || !path) return -1;
  return project.pages.findIndex((p) => normalizePathForComparison(p.path) === path);
}
