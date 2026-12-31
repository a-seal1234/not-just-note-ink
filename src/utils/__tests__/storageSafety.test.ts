import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CspBrush } from '../../types/editor';
import {
  BRUSH_INDEX_LS_KEY,
  MAX_HYDRATED_CUSTOM_BRUSHES,
  deleteCustomBrush,
  deleteCustomBrushes,
  getCachedCustomBrushes,
  hydrateCustomBrush,
  loadCustomBrushes,
  prepareBrushSettingsForCsp,
  resetBrushStorageCache,
  saveCustomBrush,
  saveCustomBrushDebounced,
  saveCustomBrushes,
} from '../brushStorage';
import {
  RECENT_DOCS_LS_KEY,
  RecentDocument,
  loadRecentDocuments,
  saveRecentDocument,
} from '../recentDocumentsManager';
import {
  SUB_VIEW_STORAGE_KEY,
  hydrateSubViewImages,
  subViewStoreActions,
  useSubViewStore,
} from '../../stores/useSubViewStore';
import { useUiStore, uiStoreActions } from '../../stores/useUiStore';
import { safeLocalStorageSetItem } from '../safeStorage';

function createFakeIndexedDB() {
  const databases = new Map<string, Map<string, Map<string, any>>>();

  const makeRequest = <T,>(exec: () => T) => {
    const req: any = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = exec();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  return {
    open(name: string) {
      const req: any = {
        result: undefined,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        let stores = databases.get(name);
        const isNew = !stores;
        if (!stores) {
          stores = new Map();
          databases.set(name, stores);
        }

        const db: any = {
          objectStoreNames: {
            contains: (storeName: string) => stores!.has(storeName),
          },
          createObjectStore: (storeName: string) => {
            if (!stores!.has(storeName)) stores!.set(storeName, new Map());
            return {
              createIndex: () => {},
            };
          },
          transaction: (storeNames: string | string[]) => {
            const first = Array.isArray(storeNames) ? storeNames[0] : storeNames;
            const tx: any = {
              error: null,
              oncomplete: null,
              onerror: null,
              objectStore: (sName: string = first) => {
                if (!stores!.has(sName)) stores!.set(sName, new Map());
                const map = stores!.get(sName)!;
                return {
                  getAll: () => makeRequest(() => Array.from(map.values()).map((v) => structuredClone(v))),
                  openCursor: () => {
                    const values = Array.from(map.values()).map((v) => structuredClone(v));
                    let index = 0;
                    const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
                    const step = () =>
                      queueMicrotask(() => {
                        req.result =
                          index < values.length
                            ? {
                                value: values[index],
                                continue: () => {
                                  index += 1;
                                  step();
                                },
                              }
                            : null;
                        req.onsuccess?.({ target: req });
                      });
                    step();
                    return req;
                  },
                  get: (key: string) => makeRequest(() => (map.has(key) ? structuredClone(map.get(key)) : undefined)),
                  put: (val: any) =>
                    makeRequest(() => {
                      map.set(val.id, structuredClone(val));
                      return val.id;
                    }),
                  delete: (key: string) =>
                    makeRequest(() => {
                      map.delete(key);
                    }),
                  clear: () =>
                    makeRequest(() => {
                      map.clear();
                    }),
                };
              },
            };
            // Fire tx.oncomplete after queued store operations finish
            queueMicrotask(() => {
              queueMicrotask(() => {
                tx.oncomplete?.();
              });
            });
            return tx;
          },
        };

        req.result = db;
        if (isNew) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

function createMemoryStorage(options?: { throwQuota?: boolean }): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      if (options?.throwQuota) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      store.set(key, String(value));
    },
  };
}

describe('Storage Safety, IndexedDB Migration & QuotaExceededError Handling', () => {
  const prevStorage = (globalThis as Record<string, unknown>).localStorage;
  const prevIndexedDB = (globalThis as Record<string, unknown>).indexedDB;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'indexedDB', {
      value: createFakeIndexedDB(),
      configurable: true,
      writable: true,
    });
    resetBrushStorageCache();
    useSubViewStore.reset();
    uiStoreActions.clearToast();
  });

  afterEach(() => {
    uiStoreActions.clearToast();
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
    if (prevIndexedDB === undefined) {
      delete (globalThis as Record<string, unknown>).indexedDB;
    } else {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: prevIndexedDB,
        configurable: true,
        writable: true,
      });
    }
  });

  it('stores custom brush data URLs only in IndexedDB and keeps localStorage lightweight', async () => {
    const heavyTip = 'data:image/png;base64,' + 'A'.repeat(20_000);
    const heavyPaper = 'data:image/png;base64,' + 'B'.repeat(15_000);
    const brush: CspBrush = {
      id: 'csp-heavy-1',
      name: 'Heavy Inker',
      tipDataUrl: heavyTip,
      secondaryTipDataUrl: heavyTip,
      subTips: [{ dataUrl: heavyTip, width: 64, height: 64 }],
      paperTexture: heavyPaper,
      size: 24,
      minSizeFactor: 0.1,
      opacity: 1,
      flow: 1,
      spacing: 0.05,
      hardness: 0.9,
      thickness: 1,
      angle: 0,
      usePressure: true,
      smoothing: true,
      stabilization: 12,
      importedAt: Date.now(),
    };

    await saveCustomBrush(brush);

    const lsRaw = localStorage.getItem(BRUSH_INDEX_LS_KEY) || '';
    expect(lsRaw).toContain('csp-heavy-1');
    expect(lsRaw).not.toContain('data:image/');
    expect(lsRaw.length).toBeLessThan(1000);

    // Reload from IndexedDB after clearing memory cache: the list holds metadata only,
    // the tips come back from IndexedDB when the brush is used.
    resetBrushStorageCache();
    const loaded = await loadCustomBrushes();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tipDataUrl).toBeUndefined();
    expect(loaded[0].deferredAssetsId).toBe('csp-heavy-1');
    const full = await hydrateCustomBrush('csp-heavy-1');
    expect(full?.tipDataUrl).toBe(heavyTip);
    expect(full?.paperTexture).toBe(heavyPaper);
    expect(full?.subTips?.[0].dataUrl).toBe(heavyTip);
    expect(full?.deferredAssetsId).toBeUndefined();

    await deleteCustomBrush('csp-heavy-1');
    resetBrushStorageCache();
    expect(await loadCustomBrushes()).toHaveLength(0);
  });

  it('migrates legacy heavy brushes out of localStorage into IndexedDB on load', async () => {
    const legacyTip = 'data:image/png;base64,' + 'Z'.repeat(8000);
    localStorage.setItem(
      BRUSH_INDEX_LS_KEY,
      JSON.stringify([
        {
          id: 'csp-legacy-1',
          name: 'Legacy Pen',
          tipDataUrl: legacyTip,
          size: 12,
          minSizeFactor: 0.2,
          opacity: 1,
          flow: 1,
          spacing: 0.06,
          hardness: 1,
          thickness: 1,
          angle: 0,
          usePressure: true,
          smoothing: true,
          stabilization: 10,
          importedAt: 1000,
        },
      ])
    );

    const loaded = await loadCustomBrushes();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tipDataUrl).toBeUndefined();
    expect((await hydrateCustomBrush('csp-legacy-1'))?.tipDataUrl).toBe(legacyTip);

    // localStorage must now be purged of data URLs
    const cleanedLs = localStorage.getItem(BRUSH_INDEX_LS_KEY) || '';
    expect(cleanedLs).toContain('csp-legacy-1');
    expect(cleanedLs).not.toContain('data:image/');
  });

  const makeHeavyBrush = (id: string, fill: string): CspBrush => ({
    id,
    name: `Brush ${id}`,
    tipDataUrl: 'data:image/png;base64,' + fill.repeat(30_000),
    subTips: [{ dataUrl: 'data:image/png;base64,' + fill.repeat(12_000), width: 32, height: 32 }],
    paperTexture: 'data:image/png;base64,' + fill.repeat(9_000),
    size: 20,
    minSizeFactor: 0.1,
    opacity: 1,
    flow: 1,
    spacing: 0.05,
    hardness: 0.9,
    thickness: 1,
    angle: 0,
    usePressure: true,
    smoothing: true,
    stabilization: 8,
    importedAt: 1,
  });
  const loadedTipChars = () =>
    getCachedCustomBrushes().reduce(
      (n, b) =>
        n +
        (b.tipDataUrl?.length ?? 0) +
        (b.paperTexture?.length ?? 0) +
        (b.subTips ?? []).reduce((m, st) => m + st.dataUrl.length, 0),
      0
    );

  it('keeps only the last few of 50 imported CSP brushes fully loaded in memory', async () => {
    for (let i = 0; i < 50; i += 1) {
      await saveCustomBrush(makeHeavyBrush(`csp-bulk-${i}`, String.fromCharCode(65 + (i % 26))));
    }
    const list = getCachedCustomBrushes();
    expect(list).toHaveLength(50);
    const full = list.filter((b) => b.tipDataUrl);
    expect(full.length).toBe(MAX_HYDRATED_CUSTOM_BRUSHES);
    expect(full.map((b) => b.id)).toEqual(['csp-bulk-46', 'csp-bulk-47', 'csp-bulk-48', 'csp-bulk-49']);
    expect(list.filter((b) => b.deferredAssetsId)).toHaveLength(50 - MAX_HYDRATED_CUSTOM_BRUSHES);
    const perBrush = 30_000 + 12_000 + 9_000;
    expect(loadedTipChars()).toBeLessThan(perBrush * (MAX_HYDRATED_CUSTOM_BRUSHES + 1));

    // After a restart nothing is loaded until a brush is used.
    resetBrushStorageCache();
    await loadCustomBrushes();
    expect(loadedTipChars()).toBe(0);
    const settings = await prepareBrushSettingsForCsp(
      getCachedCustomBrushes().find((b) => b.id === 'csp-bulk-3')!
    );
    expect(settings.customTipDataUrl).toBe('data:image/png;base64,' + 'D'.repeat(30_000));
    expect(settings.subTips?.[0].dataUrl).toBe('data:image/png;base64,' + 'D'.repeat(12_000));
    expect(settings.paperTexture).toBe('data:image/png;base64,' + 'D'.repeat(9_000));
    expect(getCachedCustomBrushes().find((b) => b.id === 'csp-bulk-3')?.tipDataUrl).toBeDefined();
  });

  it('saves a pack with one update of the brush list, without a brush deleted meanwhile', async () => {
    await saveCustomBrush(makeHeavyBrush('csp-old', 'O'));
    let listWrites = 0;
    const setItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (key: string, value: string) => {
      if (key === BRUSH_INDEX_LS_KEY) listWrites += 1;
      setItem(key, value);
    };
    const pack = Array.from({ length: 20 }, (_, i) => makeHeavyBrush(`csp-pack-${i}`, 'P'));
    const saving = saveCustomBrushes(pack);
    await deleteCustomBrush('csp-pack-0');
    listWrites = 0;
    await saving;
    expect(listWrites).toBe(1);

    const listed = (JSON.parse(localStorage.getItem(BRUSH_INDEX_LS_KEY)!) as CspBrush[]).map((b) => b.id);
    const expected = ['csp-old', ...pack.slice(1).map((b) => b.id)];
    expect(listed).toEqual(expected);
    resetBrushStorageCache();
    expect((await loadCustomBrushes()).map((b) => b.id).sort()).toEqual([...expected].sort());
    expect((await hydrateCustomBrush('csp-pack-19'))?.tipDataUrl).toContain('PPP');
  });

  it('deletes several brushes with one update of the brush list, also after a restart', async () => {
    const pack = Array.from({ length: 20 }, (_, i) => makeHeavyBrush(`csp-gone-${i}`, 'G'));
    await saveCustomBrushes([makeHeavyBrush('csp-kept', 'K'), ...pack]);
    let listWrites = 0;
    const setItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (key: string, value: string) => {
      if (key === BRUSH_INDEX_LS_KEY) listWrites += 1;
      setItem(key, value);
    };
    await deleteCustomBrushes(pack.map((b) => b.id));
    expect(listWrites).toBe(1);
    expect(getCachedCustomBrushes().map((b) => b.id)).toEqual(['csp-kept']);
    resetBrushStorageCache();
    expect((await loadCustomBrushes()).map((b) => b.id)).toEqual(['csp-kept']);
  });

  it('never drops stored tips when a lightweight brush entry (or a copy of it) is saved', async () => {
    await saveCustomBrush(makeHeavyBrush('csp-light-1', 'Q'));
    resetBrushStorageCache();
    await loadCustomBrushes();
    const light = getCachedCustomBrushes()[0];
    expect(light.tipDataUrl).toBeUndefined();

    await saveCustomBrush({ ...light, name: 'Renamed' });
    await saveCustomBrush({ ...light, id: 'csp-light-copy', name: 'Copy' });

    resetBrushStorageCache();
    await loadCustomBrushes();
    const renamed = await hydrateCustomBrush('csp-light-1');
    expect(renamed?.name).toBe('Renamed');
    expect(renamed?.tipDataUrl).toBe('data:image/png;base64,' + 'Q'.repeat(30_000));
    const copy = await hydrateCustomBrush('csp-light-copy');
    expect(copy?.name).toBe('Copy');
    expect(copy?.paperTexture).toBe('data:image/png;base64,' + 'Q'.repeat(9_000));
    expect(copy?.deferredAssetsId).toBeUndefined();
  });

  describe('a brush that is saved again while its preview is built', () => {
    const tip = (letter: string) => 'data:image/png;base64,' + letter.repeat(20_000);
    const previewOf = (letter: string) => 'data:image/png;base64,preview-' + letter;
    const pen = (letter: string, size: number) =>
      ({ id: 'pen', name: 'Pen', tipDataUrl: tip(letter), size }) as CspBrush;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    let decoding: Array<{ src: string; onload: (() => void) | null }>;
    const finishDecoding = () => decoding.splice(0).forEach((img) => img.onload?.());

    const stored = async () => {
      resetBrushStorageCache();
      await loadCustomBrushes();
      return hydrateCustomBrush('pen');
    };

    beforeEach(() => {
      decoding = [];
      vi.stubGlobal(
        'Image',
        class {
          onload: (() => void) | null = null;
          naturalWidth = 200;
          naturalHeight = 200;
          private url = '';
          get src() {
            return this.url;
          }
          set src(url: string) {
            this.url = url;
            decoding.push(this);
          }
          removeAttribute() {}
        }
      );
      vi.stubGlobal('document', {
        createElement: () => {
          let drawn = '';
          return {
            getContext: () => ({ drawImage: (img: { src: string }) => (drawn = img.src.slice(-1)) }),
            toDataURL: () => previewOf(drawn),
          };
        },
      });
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each(['during', 'after'])('keeps the new tip and gives it a preview (%s the save)', async (when) => {
      await saveCustomBrush(pen('A', 10));
      await settle();
      expect(decoding.map((img) => img.src)).toEqual([tip('A')]);
      const saving = saveCustomBrush(pen('B', 30));
      if (when === 'after') await saving;
      finishDecoding();
      await saving;
      await settle();
      expect(getCachedCustomBrushes()[0].previewTipDataUrl).toBeUndefined();
      expect(decoding.map((img) => img.src)).toEqual([tip('B')]);
      finishDecoding();
      await settle();
      const expected = { ...pen('B', 30), previewTipDataUrl: previewOf('B') };
      expect(getCachedCustomBrushes()).toMatchObject([expected]);
      expect(await stored()).toMatchObject(expected);
    });

    it('shows no preview of the old tip while the new one waits to be saved', async () => {
      await saveCustomBrush(pen('A', 10));
      await settle();
      saveCustomBrushDebounced(pen('B', 30), 60_000);
      finishDecoding();
      await settle();
      expect(getCachedCustomBrushes()).toEqual([pen('B', 30)]);
    });

    it('keeps other changes when the tip is the same', async () => {
      await saveCustomBrush(pen('A', 10));
      await settle();
      await saveCustomBrush(pen('A', 30));
      finishDecoding();
      await settle();
      const expected = { ...pen('A', 30), previewTipDataUrl: previewOf('A') };
      expect(getCachedCustomBrushes()).toMatchObject([expected]);
      expect(await stored()).toMatchObject(expected);
    });
  });

  it('stores SubView reference images in IndexedDB, keeping only lightweight metadata in localStorage', async () => {
    const heavyRef = 'data:image/png;base64,' + 'R'.repeat(30_000);
    subViewStoreActions.addImages([
      { id: 'sv-1', name: 'pose_ref.png', src: heavyRef, width: 800, height: 600 },
    ]);

    const lsRaw = localStorage.getItem(SUB_VIEW_STORAGE_KEY) || '';
    expect(lsRaw).toContain('sv-1');
    expect(lsRaw).toContain('pose_ref.png');
    expect(lsRaw).not.toContain('data:image/');
    expect(lsRaw.length).toBeLessThan(500);

    // Let async IDB write settle
    await new Promise((r) => setTimeout(r, 10));

    // Simulate reload: reset store (reads metadata from localStorage), then hydrate images from IDB
    useSubViewStore.reset();
    expect(useSubViewStore.getState().items[0].src).toBe('');

    await hydrateSubViewImages();
    expect(useSubViewStore.getState().items[0].src).toBe(heavyRef);

    // Clearing removes from IDB too
    subViewStoreActions.clearAll();
    await new Promise((r) => setTimeout(r, 10));
    useSubViewStore.reset();
    await hydrateSubViewImages();
    expect(useSubViewStore.getState().items).toHaveLength(0);
  });

  it('keeps recent document thumbnails in IndexedDB and strips coverUrl from localStorage fallback', async () => {
    const heavyThumb = 'data:image/jpeg;base64,' + 'T'.repeat(12_000);
    const doc: RecentDocument = {
      id: 'recent-1',
      title: 'Chapter1.ink',
      path: 'C:\\Art\\Chapter1.ink',
      size: 2_500_000,
      coverUrl: heavyThumb,
      lastOpened: Date.now(),
      isStarred: true,
      isSaved: true,
      fileType: '.ink',
    };

    // Seed legacy localStorage entry with coverUrl to test migration + strip
    localStorage.setItem(RECENT_DOCS_LS_KEY, JSON.stringify([doc]));

    const loaded = await loadRecentDocuments();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].coverUrl).toBe(heavyThumb);

    // localStorage must be stripped of coverUrl
    const lsRaw = localStorage.getItem(RECENT_DOCS_LS_KEY) || '';
    expect(lsRaw).toContain('recent-1');
    expect(lsRaw).not.toContain('data:image/');

    // Also test direct fallback when IndexedDB is unavailable
    delete (globalThis as Record<string, unknown>).indexedDB;
    await saveRecentDocument({
      ...doc,
      id: 'recent-2',
      title: 'Chapter2.ink',
      coverUrl: heavyThumb,
    });
    const fallbackRaw = localStorage.getItem(RECENT_DOCS_LS_KEY) || '';
    expect(fallbackRaw).toContain('recent-2');
    expect(fallbackRaw).not.toContain('data:image/');
  });

  it('handles QuotaExceededError gracefully without throwing and displays a toast notification', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage({ throwQuota: true }),
      configurable: true,
      writable: true,
    });

    expect(useUiStore.getState().toastMessage).toBeNull();

    const ok = safeLocalStorageSetItem('test_key', 'payload', 'Sub View layout');
    expect(ok).toBe(false);

    const toast = useUiStore.getState().toastMessage;
    expect(toast).toBeTruthy();
    expect(toast).toMatch(/storage quota exceeded/i);
    expect(toast).toContain('Sub View layout');
  });
});
