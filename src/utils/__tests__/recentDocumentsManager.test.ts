import { describe, it, expect, beforeEach } from 'vitest';
import { useProjectStore } from '../../stores/useProjectStore';
import type { ComicProject } from '../../types/project';
import {
  loadRecentDocuments,
  saveRecentDocument,
  toggleStarDocument,
  removeRecentDocument,
  permanentlyDeleteDocument,
  formatFileSize,
  RecentDocument,
} from '../recentDocumentsManager';

describe('recentDocumentsManager', () => {
  beforeEach(() => {
    const storage: Record<string, string> = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] || null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        Object.keys(storage).forEach((k) => delete storage[k]);
      },
    };
  });

  it('formats file sizes accurately', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(1024)).toBe('1.0 KB');
    expect(formatFileSize(1048576)).toBe('1.0 MB');
    expect(formatFileSize(4404019)).toBe('4.2 MB');
  });

  it('returns empty array when no documents are stored', async () => {
    const docs = await loadRecentDocuments();
    expect(Array.isArray(docs)).toBe(true);
    expect(docs.length).toBe(0);
  });

  it('saves and updates recent documents correctly', async () => {
    const newDoc: RecentDocument = {
      id: 'test-doc-123',
      title: 'Manga_Test.ink',
      path: 'C:\\Users\\Test\\Manga_Test.ink',
      size: 2048000,
      isStarred: false,
      lastOpened: Date.now(),
    };

    await saveRecentDocument(newDoc);
    const docs = await loadRecentDocuments();
    const found = docs.find((d) => d.id === 'test-doc-123');
    expect(found).toBeDefined();
    expect(found?.title).toBe('Manga_Test.ink');
  });

  it('lists a comic project instead of its pages', async () => {
    const save = (path: string, isStarred = false) =>
      saveRecentDocument({ id: path, title: path, path, size: 1, isStarred });
    for (const path of [
      '/art/Book/pages/page_001.ink',
      '/art/Book/Book.inkproj',
      '/art/Book/pages/page_002.ink',
      '/art/Book/cover.ink',
      '/art/Other/pages/page_001.ink',
      'D:\\Art\\Manga\\Manga.inkproj',
      'D:\\art\\manga\\pages\\page_001.ink',
    ]) {
      await save(path);
    }
    await save('/art/Book/pages/page_003.ink', true);
    const listed = (await loadRecentDocuments()).map((d) => d.path).sort();
    expect(listed).toEqual([
      '/art/Book/Book.inkproj',
      '/art/Book/cover.ink',
      '/art/Book/pages/page_003.ink',
      '/art/Other/pages/page_001.ink',
      'D:\\Art\\Manga\\Manga.inkproj',
    ]);
  });

  it('leaves out pages of the open project even when the project is not listed', async () => {
    const save = (path: string) =>
      saveRecentDocument({ id: path, title: path, path, size: 1, isStarred: false });
    const pages = [{ id: 'a', path: '/art/Open/pages/page_001.ink', missing: false }];
    useProjectStore.setState({ project: { path: '/art/Open/Open.inkproj', pages } as ComicProject });
    try {
      await save('/art/Open/pages/page_001.ink');
      await save('/art/single.ink');
    } finally {
      useProjectStore.reset();
    }
    expect((await loadRecentDocuments()).map((d) => d.path)).toEqual(['/art/single.ink']);
    // Without its project a page is a file like any other
    await save('/art/Open/pages/page_001.ink');
    expect(await loadRecentDocuments()).toHaveLength(2);
  });

  it('toggles star state of documents', async () => {
    const testDoc: RecentDocument = {
      id: 'star-toggle-doc',
      title: 'Star_Test.ink',
      path: 'C:\\Users\\Test\\Star_Test.ink',
      size: 1024,
      isStarred: false,
      lastOpened: Date.now(),
    };
    await saveRecentDocument(testDoc);
    const newStarred = await toggleStarDocument(testDoc.id);
    expect(newStarred).toBe(true);
    const unstarred = await toggleStarDocument(testDoc.id);
    expect(unstarred).toBe(false);
  });

  it('removes documents from app list', async () => {
    const testDoc: RecentDocument = {
      id: 'doc-to-remove',
      title: 'Remove_Test.ink',
      path: 'C:\\Users\\Test\\Remove_Test.ink',
      size: 1024,
      isStarred: false,
      lastOpened: Date.now(),
    };
    await saveRecentDocument(testDoc);
    await removeRecentDocument(testDoc.id);
    const docs = await loadRecentDocuments();
    expect(docs.find((d) => d.id === testDoc.id)).toBeUndefined();
  });

  it('handles permanent delete calls gracefully', async () => {
    const testDoc: RecentDocument = {
      id: 'doc-to-perm-delete',
      title: 'Temp.ink',
      path: 'C:\\Invalid\\NonExistent\\Temp.ink',
      size: 1024,
      isStarred: false,
      lastOpened: Date.now(),
    };
    await saveRecentDocument(testDoc);
    const res = await permanentlyDeleteDocument(testDoc);
    expect(res.success).toBe(true);
    const docs = await loadRecentDocuments();
    expect(docs.find((d) => d.id === testDoc.id)).toBeUndefined();
  });

  it('filters out unsaved files and dummy canvas creation entries', async () => {
    // Unsaved dummy created canvas from handleCreateNewCanvas
    const unsavedDummy: RecentDocument = {
      id: 'doc-unsaved-1',
      title: 'Untitled*',
      path: 'InkStudio\\Untitled.ink',
      size: 524288,
      isStarred: false,
      lastOpened: Date.now(),
      isSaved: false,
    };
    await saveRecentDocument(unsavedDummy);

    // Document explicitly flagged as not saved
    const notSavedDoc: RecentDocument = {
      id: 'doc-unsaved-2',
      title: 'Manga Draft',
      path: 'C:\\Draft.ink',
      size: 1024,
      isStarred: false,
      lastOpened: Date.now(),
      isSaved: false,
    };
    await saveRecentDocument(notSavedDoc);

    // Valid actually saved document
    const savedDoc: RecentDocument = {
      id: 'doc-saved-1',
      title: 'Finished_Page.ink',
      path: 'C:\\Users\\Artist\\Documents\\Finished_Page.ink',
      size: 1572864,
      isStarred: false,
      lastOpened: Date.now(),
      isSaved: true,
      fileType: '.ink',
    };
    await saveRecentDocument(savedDoc);

    const docs = await loadRecentDocuments();
    expect(docs.find((d) => d.id === 'doc-unsaved-1')).toBeUndefined();
    expect(docs.find((d) => d.id === 'doc-unsaved-2')).toBeUndefined();
    expect(docs.find((d) => d.id === 'doc-saved-1')).toBeDefined();
    expect(docs.length).toBe(1);
  });

  it('strips non-serializable file handles in localStorage fallback', async () => {
    const fakeHandle = {
      name: 'Panel.ink',
      getFile: async () => new File([new Uint8Array([1, 2, 3])], 'Panel.ink'),
    };
    await saveRecentDocument({
      id: 'doc-with-handle',
      title: 'Panel.ink',
      path: 'InkStudio\\Panel.ink',
      size: 2048,
      isStarred: false,
      isSaved: true,
      fileType: '.ink',
      handle: fakeHandle,
    });

    const docs = await loadRecentDocuments();
    const saved = docs.find((d) => d.id === 'doc-with-handle');
    expect(saved).toBeDefined();
    expect(saved?.handle).toBeUndefined();
  });
});
