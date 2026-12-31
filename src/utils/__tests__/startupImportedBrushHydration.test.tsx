import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CspBrush } from '../../types/editor';
import {
  BRUSH_INDEX_LS_KEY,
  CUSTOM_BRUSHES_CHANGED_EVENT,
  deleteCustomBrush,
  getCachedCustomBrushes,
  hydrateCustomBrush,
  loadCustomBrushes,
  resetBrushStorageCache,
  saveCustomBrush,
} from '../brushStorage';
import {
  DEFAULT_BRUSH_PRESET_ID,
  resetBrushSettingsCache,
  saveActivePresetId,
  saveBrushSettingsImmediately,
} from '../brushPresetManager';
import {
  hydrateMissingBrushImages,
  hydrateStartupActiveBrush,
  useToolStore,
} from '../../stores/useToolStore';
import { activateSubToolPreset } from '../subToolNavigation';
import { activateQuickBrush, resolveQuickBrush } from '../quickBrushUtils';
import { clearBrushPreviewCache } from '../brushPreview';
import * as nativeBridge from '../nativeEngineBridge';
import { BrushPreview } from '../../components/BrushPreview';

function createMemoryStorage(): Storage {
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
      store.set(key, String(value));
    },
  };
}

function createFakeIndexedDB() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const makeRequest = <T,>(exec: () => T) => {
    const req: {
      result: T | undefined;
      error: unknown;
      onsuccess: ((e: { target: unknown }) => void) | null;
      onerror: ((e: { target: unknown }) => void) | null;
    } = {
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
      const req: {
        result: unknown;
        error: unknown;
        onupgradeneeded: ((e: { target: unknown }) => void) | null;
        onsuccess: ((e: { target: unknown }) => void) | null;
        onerror: ((e: { target: unknown }) => void) | null;
      } = {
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

        const db = {
          objectStoreNames: {
            contains: (storeName: string) => stores!.has(storeName),
          },
          createObjectStore: (storeName: string) => {
            if (!stores!.has(storeName)) stores!.set(storeName, new Map());
            return { createIndex: () => {} };
          },
          transaction: (storeNames: string | string[]) => {
            const first = Array.isArray(storeNames) ? storeNames[0] : storeNames;
            const tx: {
              error: unknown;
              oncomplete: (() => void) | null;
              onerror: (() => void) | null;
              objectStore: (sName?: string) => unknown;
            } = {
              error: null,
              oncomplete: null,
              onerror: null,
              objectStore: (sName: string = first) => {
                if (!stores!.has(sName)) stores!.set(sName, new Map());
                const map = stores!.get(sName)!;
                return {
                  getAll: () =>
                    makeRequest(() => Array.from(map.values()).map((v) => structuredClone(v))),
                  openCursor: () => {
                    const values = Array.from(map.values()).map((v) => structuredClone(v));
                    let index = 0;
                    const cReq: {
                      result: unknown;
                      error: unknown;
                      onsuccess: ((e: { target: unknown }) => void) | null;
                      onerror: ((e: { target: unknown }) => void) | null;
                    } = { result: undefined, error: null, onsuccess: null, onerror: null };
                    const step = () =>
                      queueMicrotask(() => {
                        cReq.result =
                          index < values.length
                            ? {
                                value: values[index],
                                continue: () => {
                                  index += 1;
                                  step();
                                },
                              }
                            : null;
                        cReq.onsuccess?.({ target: cReq });
                      });
                    step();
                    return cReq;
                  },
                  get: (key: string) =>
                    makeRequest(() => (map.has(key) ? structuredClone(map.get(key)) : undefined)),
                  put: (val: { id: string }) =>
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
            queueMicrotask(() => {
              queueMicrotask(() => {
                tx.oncomplete?.();
              });
            });
            return tx;
          },
          close: () => {},
          onclose: null,
          onversionchange: null,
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

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style: Record<string, string> = {};
  className = '';
  width = 0;
  height = 0;
  attrs = new Map<string, string>();

  constructor(
    tag: string,
    public ownerDocument: MiniDoc
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    child: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
    if (name === 'class') this.className = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  getContext?: (kind: string) => unknown;
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  nodeName = '#document';
  activeElement: MiniEl | null = null;
  body: MiniEl;
  documentElement: MiniEl;
  defaultView: Record<string, unknown>;

  constructor(win: Record<string, unknown>) {
    super();
    this.defaultView = win;
    this.documentElement = new MiniEl('html', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniEl {
    const el = new MiniEl(tag, this);
    if (tag.toLowerCase() === 'canvas') {
      const ctx = {
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        drawImage: vi.fn(),
        putImageData: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        arc: vi.fn(),
        fill: vi.fn(),
        translate: vi.fn(),
        rotate: vi.fn(),
        canvas: el,
      };
      el.getContext = () => ctx;
    }
    return el;
  }

  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }

  createComment(text: string): MiniComment {
    return new MiniComment(text, this);
  }
}

function makeImportedBrush(id: string, suffix: string): CspBrush {
  return {
    id,
    name: `Imported Brush ${suffix}`,
    tipDataUrl: `data:image/png;base64,${suffix.repeat(8000)}`,
    subTips: [
      { dataUrl: `data:image/png;base64,${suffix.repeat(6000)}`, width: 64, height: 64 },
      { dataUrl: `data:image/png;base64,${suffix.repeat(6001)}`, width: 64, height: 64 },
    ],
    paperTexture: `data:image/png;base64,${suffix.repeat(5000)}`,
    secondaryTipDataUrl: `data:image/png;base64,${suffix.repeat(4500)}`,
    dualBrush: true,
    dualBrushConfig: {
      enabled: true,
      compositeMode: 'multiply',
      size: 24,
      linkSizeWithMain: true,
      spacing: 0.12,
      scatter: 0.1,
      thickness: 0.9,
      angle: 15,
      hardness: 0.85,
      density: 0.9,
      tipDataUrl: `data:image/png;base64,${suffix.repeat(4500)}`,
      subTips: [{ dataUrl: `data:image/png;base64,${suffix.repeat(4200)}`, width: 32, height: 32 }],
    },
    size: 28,
    minSizeFactor: 0.12,
    opacity: 0.95,
    flow: 0.85,
    spacing: 0.06,
    hardness: 0.88,
    thickness: 0.75,
    angle: 12,
    usePressure: true,
    smoothing: true,
    stabilization: 10,
    isRibbon: true,
    ribbonRepeatMode: 'reverse',
    importedAt: 1_700_000_000_000,
  };
}

describe('Startup imported brush hydration & preview regression', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevStorage = g.localStorage;
  const prevIndexedDB = g.indexedDB;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevImage = g.Image;
  const prevRaf = g.requestAnimationFrame;
  const prevCancelRaf = g.cancelAnimationFrame;
  const prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;

  let fakeWin: EventTarget & Record<string, unknown>;
  let fakeDoc: MiniDoc;

  beforeEach(() => {
    const winTarget = new EventTarget();
    fakeWin = Object.assign(winTarget, {
      devicePixelRatio: 1,
      HTMLIFrameElement: class {},
      getComputedStyle: () => ({ color: '#e5e5e5', getPropertyValue: () => '' }),
    }) as unknown as EventTarget & Record<string, unknown>;
    fakeDoc = new MiniDoc(fakeWin);
    fakeWin.document = fakeDoc;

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
    g.window = fakeWin;
    g.document = fakeDoc;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.requestAnimationFrame = (cb: (ts: number) => void) => {
      cb(0);
      return 1;
    };
    g.cancelAnimationFrame = () => {};

    class MockImage {
      complete = false;
      naturalWidth = 64;
      naturalHeight = 64;
      width = 64;
      height = 64;
      crossOrigin = '';
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      private _src = '';
      constructor() {
        Object.defineProperty(this, 'src', {
          get: () => this._src,
          set: (val: string) => {
            this._src = val;
            this.complete = true;
            queueMicrotask(() => {
              this.onload?.();
            });
          },
        });
      }
      addEventListener() {}
      removeEventListener() {}
      removeAttribute() {}
    }
    g.Image = MockImage;

    resetBrushStorageCache();
    resetBrushSettingsCache();
    clearBrushPreviewCache();
    useToolStore.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetBrushStorageCache();
    resetBrushSettingsCache();
    clearBrushPreviewCache();
    Object.defineProperty(globalThis, 'localStorage', {
      value: prevStorage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'indexedDB', {
      value: prevIndexedDB,
      configurable: true,
      writable: true,
    });
    g.window = prevWindow;
    g.document = prevDocument;
    g.Image = prevImage;
    g.requestAnimationFrame = prevRaf;
    g.cancelAnimationFrame = prevCancelRaf;
    g.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    useToolStore.reset();
  });

  it('does not bring a brush back when it is deleted while the library is loading', async () => {
    const make = (id: string) =>
      ({ id, name: id, category: 'custom', badge: 'CSP', importedAt: 1 }) as unknown as CspBrush;
    await saveCustomBrush(make('keep'));
    await saveCustomBrush(make('gone'));

    const loading = loadCustomBrushes();
    const deleting = deleteCustomBrush('gone');
    const loaded = await loading;
    await deleting;

    expect(loaded.map((b) => b.id)).toEqual(['keep']);
    expect(getCachedCustomBrushes().map((b) => b.id)).toEqual(['keep']);
    resetBrushStorageCache(); // app restart
    expect((await loadCustomBrushes()).map((b) => b.id)).toEqual(['keep']);
  });

  it('hydrates an imported brush selected at startup without requiring a brush switch', async () => {
    const brush = makeImportedBrush('csp-startup-1', 'A');
    await saveCustomBrush(brush);
    saveActivePresetId(brush.id);
    // Persist user tweaks (e.g., resized brush and adjusted dual spacing)
    saveBrushSettingsImmediately(brush.id, {
      size: 42,
      dualBrushConfig: {
        ...brush.dualBrushConfig!,
        spacing: 0.33,
      },
    });

    // Simulate cold program restart: empty RAM caches, reload store from localStorage
    resetBrushStorageCache();
    resetBrushSettingsCache();
    useToolStore.reset();

    // Immediately after synchronous store boot, the imported brush IS selected,
    // but heavy assets are still deferred in IndexedDB
    expect(useToolStore.getState().activePresetId).toBe(brush.id);
    expect(useToolStore.getState().brushSettings.preset).toBe(brush.id);
    expect(useToolStore.getState().brushSettings.size).toBe(42);
    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBeUndefined();

    let changedEvents = 0;
    const onChanged = () => {
      changedEvents += 1;
    };
    fakeWin.addEventListener(CUSTOM_BRUSHES_CHANGED_EVENT, onChanged);
    try {
      await hydrateStartupActiveBrush();
    } finally {
      fakeWin.removeEventListener(CUSTOM_BRUSHES_CHANGED_EVENT, onChanged);
    }

    const hydratedSettings = useToolStore.getState().brushSettings;
    expect(hydratedSettings.preset).toBe(brush.id);
    expect(hydratedSettings.size).toBe(42);
    expect(hydratedSettings.customTipDataUrl).toBe(brush.tipDataUrl);
    expect(hydratedSettings.customTipImage).toBeDefined();
    expect(hydratedSettings.subTips).toHaveLength(2);
    expect(hydratedSettings.subTipImages).toHaveLength(2);
    expect(hydratedSettings.paperTexture).toBe(brush.paperTexture);
    expect(hydratedSettings.paperTextureImage).toBeDefined();
    expect(hydratedSettings.dualTipDataUrl).toBe(brush.secondaryTipDataUrl);
    expect(hydratedSettings.dualBrushConfig?.tipDataUrl).toBe(brush.dualBrushConfig?.tipDataUrl);
    expect(hydratedSettings.dualBrushConfig?.subTips).toHaveLength(1);
    expect(hydratedSettings.dualBrushConfig?.spacing).toBe(0.33);
    expect(hydratedSettings.ribbonRepeatMode).toBe('reverse');

    // In-memory custom brush registry is also hydrated so SubToolList / QuickBrush thumbnails update
    const cached = getCachedCustomBrushes().find((b) => b.id === brush.id);
    expect(cached?.deferredAssetsId).toBeUndefined();
    expect(cached?.tipDataUrl).toBe(brush.tipDataUrl);
    expect(cached?.subTips).toHaveLength(2);
    expect(cached?.paperTexture).toBe(brush.paperTexture);
    expect(changedEvents).toBeGreaterThan(0);
  });

  it('does not let concurrent loadCustomBrushes() clobber the active hydrated brush back to deferred', async () => {
    const activeBrush = makeImportedBrush('csp-race-active', 'B');
    const otherBrush = makeImportedBrush('csp-race-other', 'C');
    await saveCustomBrush(activeBrush);
    await saveCustomBrush(otherBrush);
    saveActivePresetId(activeBrush.id);

    resetBrushStorageCache();
    resetBrushSettingsCache();
    useToolStore.reset();

    // Launch multiple concurrent loadCustomBrushes() calls (as DockWorkspace, LeftPanel,
    // ToolOptionsBar, and GlobalShortcutListener do on mount) alongside startup hydration.
    const [loaded1, loaded2] = await Promise.all([
      loadCustomBrushes(),
      loadCustomBrushes(),
      hydrateStartupActiveBrush(),
    ]);

    expect(loaded1).toHaveLength(2);
    expect(loaded2).toHaveLength(2);

    const activeEntry = getCachedCustomBrushes().find((b) => b.id === activeBrush.id);
    const otherEntry = getCachedCustomBrushes().find((b) => b.id === otherBrush.id);
    expect(activeEntry?.deferredAssetsId).toBeUndefined();
    expect(activeEntry?.tipDataUrl).toBe(activeBrush.tipDataUrl);
    // Unselected brushes remain lazily deferred in IndexedDB to keep UI RAM low
    expect(otherEntry?.deferredAssetsId).toBe(otherBrush.id);
    expect(otherEntry?.tipDataUrl).toBeUndefined();
    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBe(activeBrush.tipDataUrl);
  });

  it('restores and hydrates the active imported brush from IndexedDB even if localStorage index was missing', async () => {
    const brush = makeImportedBrush('csp-idb-only', 'D');
    await saveCustomBrush(brush);
    saveActivePresetId(brush.id);

    // Wipe the lightweight localStorage brush index while keeping IndexedDB & active preset ID
    localStorage.removeItem(BRUSH_INDEX_LS_KEY);
    resetBrushStorageCache();
    resetBrushSettingsCache();
    useToolStore.reset();

    // Sync startup fell back to default brush because localStorage index was empty
    expect(useToolStore.getState().brushSettings.preset).toBe(DEFAULT_BRUSH_PRESET_ID);

    await hydrateStartupActiveBrush();

    const restored = useToolStore.getState().brushSettings;
    expect(restored.preset).toBe(brush.id);
    expect(restored.customTipDataUrl).toBe(brush.tipDataUrl);
    expect(restored.paperTexture).toBe(brush.paperTexture);
    expect(restored.dualBrushConfig?.tipDataUrl).toBe(brush.dualBrushConfig?.tipDataUrl);
  });

  it('does not overwrite a newly chosen brush if the user switches before startup hydration completes', async () => {
    const brush = makeImportedBrush('csp-switch-away', 'E');
    await saveCustomBrush(brush);
    saveActivePresetId(brush.id);

    resetBrushStorageCache();
    resetBrushSettingsCache();
    useToolStore.reset();

    const hydrationPromise = hydrateStartupActiveBrush();
    // User immediately switches to built-in g-pen before IndexedDB responds
    activateSubToolPreset('g-pen');
    await hydrationPromise;

    expect(useToolStore.getState().brushSettings.preset).toBe('g-pen');
    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBeUndefined();
  });

  it('preserves dualBrushConfig tip assets when activating a custom brush with saved scalar overrides', async () => {
    const brush = makeImportedBrush('csp-dual-override', 'F');
    await saveCustomBrush(brush);
    saveBrushSettingsImmediately(brush.id, {
      size: 64,
      dualBrushConfig: {
        ...brush.dualBrushConfig!,
        spacing: 0.45,
      },
    });

    resetBrushStorageCache();
    resetBrushSettingsCache();
    await loadCustomBrushes();

    activateSubToolPreset(brush.id);
    await new Promise((r) => setTimeout(r, 20));

    let bs = useToolStore.getState().brushSettings;
    expect(bs.preset).toBe(brush.id);
    expect(bs.size).toBe(64);
    expect(bs.dualBrushConfig?.spacing).toBe(0.45);
    expect(bs.dualBrushConfig?.tipDataUrl).toBe(brush.dualBrushConfig?.tipDataUrl);
    expect(bs.dualBrushConfig?.subTips).toHaveLength(1);

    // Verify activateQuickBrush preserves dual tip assets as well
    resetBrushStorageCache();
    const loaded = await loadCustomBrushes();
    const resolved = resolveQuickBrush(brush.id, loaded);
    expect(resolved).not.toBeNull();
    await activateQuickBrush(resolved!, loaded);

    bs = useToolStore.getState().brushSettings;
    expect(bs.dualBrushConfig?.spacing).toBe(0.45);
    expect(bs.dualBrushConfig?.tipDataUrl).toBe(brush.dualBrushConfig?.tipDataUrl);
    expect(bs.dualBrushConfig?.subTips).toHaveLength(1);
  });

  it('patches asset URLs via hydrateMissingBrushImages even if the brush was already hydrated in cache', async () => {
    const brush = makeImportedBrush('csp-already-hydrated', 'G');
    await saveCustomBrush(brush);
    saveActivePresetId(brush.id);

    resetBrushStorageCache();
    resetBrushSettingsCache();
    useToolStore.reset();

    await loadCustomBrushes();
    const cachedBefore = getCachedCustomBrushes().find((b) => b.id === brush.id)!;
    expect(cachedBefore.deferredAssetsId).toBe(brush.id);
    await hydrateCustomBrush(brush.id);
    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBeUndefined();

    hydrateMissingBrushImages(useToolStore.getState().brushSettings);
    await new Promise((r) => setTimeout(r, 20));

    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBe(brush.tipDataUrl);
    expect(useToolStore.getState().brushSettings.paperTexture).toBe(brush.paperTexture);
  });

  it('migrates and hydrates an active legacy heavy brush stored only in localStorage', async () => {
    const legacy = makeImportedBrush('csp-legacy-active', 'H');
    localStorage.setItem(BRUSH_INDEX_LS_KEY, JSON.stringify([legacy]));
    saveActivePresetId(legacy.id);

    resetBrushStorageCache();
    resetBrushSettingsCache();
    useToolStore.reset();

    expect(useToolStore.getState().brushSettings.preset).toBe(legacy.id);
    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBeUndefined();

    await hydrateStartupActiveBrush();

    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBe(legacy.tipDataUrl);
    expect(useToolStore.getState().brushSettings.paperTexture).toBe(legacy.paperTexture);
  });

  it('upgrades BrushPreview from Canvas2D fallback to native GPU preview when native canvas activates after mount', async () => {
    let active = false;
    const listeners = new Set<(v: boolean) => void>();

    vi.spyOn(nativeBridge, 'isNativeCanvasActive').mockImplementation(() => active);
    vi.spyOn(nativeBridge, 'subscribeNativeCanvasActive').mockImplementation((cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    });
    const renderNativeSpy = vi
      .spyOn(nativeBridge, 'renderNativeBrushPreview')
      .mockResolvedValue(null);

    const container = fakeDoc.createElement('div');
    fakeDoc.body.appendChild(container);
    let root: Root | null = null;
    const brush = makeImportedBrush('csp-gpu-upgrade', 'K');

    try {
      await act(async () => {
        root = createRoot(container as unknown as Element);
        root.render(
          <BrushPreview
            preset={brush.id}
            settings={{
              preset: brush.id,
              size: 24,
              customTipDataUrl: brush.tipDataUrl,
            }}
            width={60}
            height={20}
          />
        );
      });

      // Before native engine finishes init, native preview was NOT invoked
      expect(renderNativeSpy).not.toHaveBeenCalled();

      // Native DX12 engine finishes startup initialization
      await act(async () => {
        active = true;
        for (const fn of listeners) fn(true);
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(renderNativeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });
});
