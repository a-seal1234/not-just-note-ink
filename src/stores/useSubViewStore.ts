import { createStore } from './createStore';
import {
  handleIndexedDbError,
  safeLocalStorageGetItem,
  safeLocalStorageSetItem,
} from '../utils/safeStorage';
import {
  BoardPoint,
  DEFAULT_SUB_VIEW_TRANSFORM,
  SUB_VIEW_MAX_ZOOM,
  SUB_VIEW_MIN_ZOOM,
  SubViewBoardLayoutMode,
  SubViewBoardTool,
  SubViewMode,
  SubViewTransform,
  clampBoardCardScale,
  clampSubViewZoom,
  computeBoardAutoLayout,
  computeNormalizedBoardScale,
  computePlacementForNewBoardItems,
} from '../utils/subViewEngine';
import { t } from '../i18n';

export { SUB_VIEW_MIN_ZOOM, SUB_VIEW_MAX_ZOOM };
export type {
  SubViewTransform,
  SubViewMode,
  SubViewBoardTool,
  SubViewBoardLayoutMode,
};

export const SUB_VIEW_STORAGE_KEY = 'ink_studio_subview_v1';
const SUB_VIEW_DB_NAME = 'InkStudioSubViewDB';
const SUB_VIEW_DB_VERSION = 1;
const SUB_VIEW_IMAGE_STORE = 'subview_images';

export interface SubViewImageItem {
  id: string;
  name: string;
  src: string; // data: URL stored in IndexedDB (empty until hydrated or if evicted)
  width: number;
  height: number;
  // Single-mode per-image transform
  zoom: number;
  pan: { x: number; y: number };
  rotation: number;
  flipX: boolean;
  /** True until first fit-to-container calculation is performed for this item (Single mode) */
  needsInitialFit?: boolean;
  // PureRef Board-mode per-card transform & study properties
  boardX: number;
  boardY: number;
  boardScale: number;
  boardRotation: number;
  boardFlipX: boolean;
  boardFlipY: boolean;
  zIndex: number;
  opacity: number; // 0.1..1.0
  locked: boolean;
}

export interface SubViewStoreState {
  items: SubViewImageItem[];
  activeId: string | null;
  viewMode: SubViewMode;
  boardTool: SubViewBoardTool;
  boardTransform: SubViewTransform;
  boardNeedsInitialFit: boolean;
  autoEyedropper: boolean;
  manualEyedropper: boolean;
  showList: boolean;
  showPalette: boolean;
}

interface PersistedSubViewItem {
  id: string;
  name: string;
  width: number;
  height: number;
  zoom?: number;
  pan?: { x: number; y: number };
  rotation?: number;
  flipX?: boolean;
  needsInitialFit?: boolean;
  boardX?: number;
  boardY?: number;
  boardScale?: number;
  boardRotation?: number;
  boardFlipX?: boolean;
  boardFlipY?: boolean;
  zIndex?: number;
  opacity?: number;
  locked?: boolean;
}

interface PersistedSubViewPayload {
  version: 2;
  activeId: string | null;
  viewMode?: SubViewMode;
  boardTool?: SubViewBoardTool;
  boardTransform?: SubViewTransform;
  boardNeedsInitialFit?: boolean;
  autoEyedropper?: boolean;
  showList?: boolean;
  showPalette?: boolean;
  items: PersistedSubViewItem[];
}

interface SubViewImageRecord {
  id: string;
  src: string;
}

function clampOpacity(val: number): number {
  if (!Number.isFinite(val)) return 1;
  return Math.max(0.1, Math.min(1, val));
}

function isSafeImageSrc(src: unknown): src is string {
  if (typeof src !== 'string' || !src) return false;
  if (src.startsWith('data:image/')) return true;
  if (src.startsWith('blob:')) return false;
  return false;
}

let cachedSubViewDbPromise: Promise<IDBDatabase> | null = null;
let cachedSubViewIdbFactory: IDBFactory | null = null;

function openSubViewDB(): Promise<IDBDatabase> {
  const idb =
    typeof indexedDB !== 'undefined'
      ? indexedDB
      : typeof window !== 'undefined'
        ? window.indexedDB
        : undefined;
  if (!idb) {
    cachedSubViewDbPromise = null;
    cachedSubViewIdbFactory = null;
    return Promise.reject(new Error('IndexedDB is not available'));
  }
  if (cachedSubViewDbPromise && cachedSubViewIdbFactory === idb) {
    return cachedSubViewDbPromise;
  }
  cachedSubViewIdbFactory = idb;
  cachedSubViewDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = idb.open(SUB_VIEW_DB_NAME, SUB_VIEW_DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(SUB_VIEW_IMAGE_STORE)) {
        db.createObjectStore(SUB_VIEW_IMAGE_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        cachedSubViewDbPromise = null;
        cachedSubViewIdbFactory = null;
      };
      db.onversionchange = () => {
        db.close();
        cachedSubViewDbPromise = null;
        cachedSubViewIdbFactory = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedSubViewDbPromise = null;
      cachedSubViewIdbFactory = null;
      reject(req.error);
    };
  });
  return cachedSubViewDbPromise;
}

export async function saveSubViewImageToIdb(id: string, src: string): Promise<void> {
  if (!id || !isSafeImageSrc(src)) return;
  try {
    const db = await openSubViewDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SUB_VIEW_IMAGE_STORE, 'readwrite');
      const req = tx.objectStore(SUB_VIEW_IMAGE_STORE).put({ id, src } satisfies SubViewImageRecord);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } catch (err) {
    handleIndexedDbError(err, 'References image');
  }
}

export async function deleteSubViewImageFromIdb(id: string): Promise<void> {
  if (!id) return;
  try {
    const db = await openSubViewDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SUB_VIEW_IMAGE_STORE, 'readwrite');
      tx.objectStore(SUB_VIEW_IMAGE_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } catch {
    // Ignore delete failures when IDB is unavailable
  }
}

export async function clearSubViewImagesFromIdb(): Promise<void> {
  try {
    const db = await openSubViewDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SUB_VIEW_IMAGE_STORE, 'readwrite');
      tx.objectStore(SUB_VIEW_IMAGE_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } catch {
    // Ignore clear failures when IDB is unavailable
  }
}

export async function loadSubViewImagesFromIdb(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const db = await openSubViewDB();
    const records = await new Promise<SubViewImageRecord[]>((resolve, reject) => {
      const tx = db.transaction(SUB_VIEW_IMAGE_STORE, 'readonly');
      const req = tx.objectStore(SUB_VIEW_IMAGE_STORE).getAll();
      req.onsuccess = () => resolve((req.result as SubViewImageRecord[]) || []);
      req.onerror = () => reject(req.error);
    });
    for (const rec of records) {
      if (rec && typeof rec.id === 'string' && isSafeImageSrc(rec.src)) {
        map.set(rec.id, rec.src);
      }
    }
  } catch {
    // IDB unavailable
  }
  return map;
}

function createFallbackState(): SubViewStoreState {
  return {
    items: [],
    activeId: null,
    viewMode: 'board',
    boardTool: 'select',
    boardTransform: { ...DEFAULT_SUB_VIEW_TRANSFORM, pan: { x: 0, y: 0 } },
    boardNeedsInitialFit: true,
    autoEyedropper: true,
    manualEyedropper: false,
    showList: false,
    showPalette: false,
  };
}

function sanitizeTransform(raw: unknown): SubViewTransform {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SUB_VIEW_TRANSFORM, pan: { x: 0, y: 0 } };
  }
  const r = raw as Record<string, unknown>;
  const panRec = r.pan && typeof r.pan === 'object' ? (r.pan as Record<string, unknown>) : null;
  const panX = panRec && typeof panRec.x === 'number' && Number.isFinite(panRec.x) ? panRec.x : 0;
  const panY = panRec && typeof panRec.y === 'number' && Number.isFinite(panRec.y) ? panRec.y : 0;
  return {
    zoom: clampSubViewZoom(typeof r.zoom === 'number' ? r.zoom : 1),
    pan: { x: panX, y: panY },
    rotation: typeof r.rotation === 'number' && Number.isFinite(r.rotation) ? r.rotation : 0,
    flipX: Boolean(r.flipX),
  };
}

export function loadSubViewState(): SubViewStoreState {
  const fallback = createFallbackState();

  try {
    const raw = safeLocalStorageGetItem(SUB_VIEW_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return fallback;

    const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
    const items: SubViewImageItem[] = [];
    const legacyInlineImages: Array<{ id: string; src: string }> = [];
    const seen = new Set<string>();
    let hasAnyBoardCoords = false;

    for (let idx = 0; idx < rawItems.length; idx++) {
      const entry = rawItems[idx];
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Record<string, unknown>;
      const id = typeof r.id === 'string' && r.id.trim() ? r.id : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const name = typeof r.name === 'string' && r.name.trim() ? r.name.slice(0, 120) : 'Reference';
      const legacySrc = isSafeImageSrc(r.src) ? r.src : '';
      if (legacySrc) {
        legacyInlineImages.push({ id, src: legacySrc });
      }
      const width =
        typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0
          ? Math.round(r.width)
          : 0;
      const height =
        typeof r.height === 'number' && Number.isFinite(r.height) && r.height > 0
          ? Math.round(r.height)
          : 0;
      const zoom = clampSubViewZoom(typeof r.zoom === 'number' ? r.zoom : 1);
      const panRec = r.pan && typeof r.pan === 'object' ? (r.pan as Record<string, unknown>) : null;
      const panX = panRec && typeof panRec.x === 'number' && Number.isFinite(panRec.x) ? panRec.x : 0;
      const panY = panRec && typeof panRec.y === 'number' && Number.isFinite(panRec.y) ? panRec.y : 0;
      const rotation = typeof r.rotation === 'number' && Number.isFinite(r.rotation) ? r.rotation : 0;
      const flipX = Boolean(r.flipX);

      const hasBoardPos =
        typeof r.boardX === 'number' &&
        Number.isFinite(r.boardX) &&
        typeof r.boardY === 'number' &&
        Number.isFinite(r.boardY);
      if (hasBoardPos) hasAnyBoardCoords = true;

      const boardScale =
        typeof r.boardScale === 'number' && Number.isFinite(r.boardScale)
          ? clampBoardCardScale(r.boardScale)
          : computeNormalizedBoardScale(width || 100, height || 100);

      items.push({
        id,
        name,
        src: legacySrc,
        width,
        height,
        zoom,
        pan: { x: panX, y: panY },
        rotation,
        flipX,
        needsInitialFit:
          typeof r.needsInitialFit === 'boolean' ? r.needsInitialFit : !panX && !panY && zoom === 1,
        boardX: hasBoardPos ? (r.boardX as number) : 0,
        boardY: hasBoardPos ? (r.boardY as number) : 0,
        boardScale,
        boardRotation:
          typeof r.boardRotation === 'number' && Number.isFinite(r.boardRotation)
            ? r.boardRotation
            : 0,
        boardFlipX: Boolean(r.boardFlipX),
        boardFlipY: Boolean(r.boardFlipY),
        zIndex:
          typeof r.zIndex === 'number' && Number.isFinite(r.zIndex) ? Math.round(r.zIndex) : idx + 1,
        opacity: clampOpacity(typeof r.opacity === 'number' ? r.opacity : 1),
        locked: Boolean(r.locked),
      });
    }

    // If migrating v1 items that had no PureRef board coordinates, auto-pack them neatly
    const isV2 = parsed.version === 2;
    if (!isV2 && items.length > 0 && !hasAnyBoardCoords) {
      const autoLayout = computeBoardAutoLayout(
        items.map((it) => ({ id: it.id, width: it.width || 100, height: it.height || 100 })),
        'grid'
      );
      for (const it of items) {
        const p = autoLayout.get(it.id);
        if (p) {
          it.boardX = p.boardX;
          it.boardY = p.boardY;
          it.boardScale = p.boardScale;
        }
      }
    }

    const activeId =
      typeof parsed.activeId === 'string' && items.some((i) => i.id === parsed.activeId)
        ? parsed.activeId
        : items[0]?.id ?? null;

    const viewMode: SubViewMode =
      parsed.viewMode === 'single' || parsed.viewMode === 'board' ? parsed.viewMode : 'board';
    const boardTool: SubViewBoardTool =
      parsed.boardTool === 'eyedrop' || parsed.boardTool === 'select' || parsed.boardTool === 'pan'
        ? parsed.boardTool
        : 'select';

    const state: SubViewStoreState = {
      items,
      activeId,
      viewMode,
      boardTool,
      boardTransform: sanitizeTransform(parsed.boardTransform),
      boardNeedsInitialFit:
        typeof parsed.boardNeedsInitialFit === 'boolean'
          ? parsed.boardNeedsInitialFit
          : isV2
            ? true
            : !hasAnyBoardCoords,
      autoEyedropper: typeof parsed.autoEyedropper === 'boolean' ? parsed.autoEyedropper : true,
      manualEyedropper: false,
      showList: typeof parsed.showList === 'boolean' ? parsed.showList : false,
      showPalette: Boolean(parsed.showPalette),
    };

    // Migrate any legacy inline data URLs out of localStorage into IndexedDB immediately
    if (legacyInlineImages.length > 0) {
      saveSubViewState(state);
      for (const img of legacyInlineImages) {
        void saveSubViewImageToIdb(img.id, img.src);
      }
    }

    return state;
  } catch {
    return fallback;
  }
}

/**
 * Persists only lightweight Sub View metadata and IDs to localStorage,
 * omitting default fields to keep storage footprint tiny.
 * Image data URLs live exclusively in IndexedDB.
 */
export function saveSubViewState(state: SubViewStoreState): void {
  const bt = state.boardTransform;
  const hasCustomBoardTransform =
    bt.zoom !== 1 || bt.pan.x !== 0 || bt.pan.y !== 0 || bt.rotation !== 0 || bt.flipX;

  const payload: PersistedSubViewPayload = {
    version: 2,
    activeId: state.activeId,
    ...(state.viewMode !== 'board' ? { viewMode: state.viewMode } : {}),
    ...(state.boardTool !== 'select' ? { boardTool: state.boardTool } : {}),
    ...(hasCustomBoardTransform ? { boardTransform: bt } : {}),
    ...(state.boardNeedsInitialFit === false ? { boardNeedsInitialFit: false } : {}),
    ...(state.autoEyedropper === false ? { autoEyedropper: false } : {}),
    ...(state.showList ? { showList: true } : {}),
    ...(state.showPalette ? { showPalette: true } : {}),
    items: state.items.map((item) => {
      const entry: PersistedSubViewItem = {
        id: item.id,
        name: item.name,
        width: item.width,
        height: item.height,
      };
      if (item.zoom !== 1) entry.zoom = item.zoom;
      if (item.pan.x !== 0 || item.pan.y !== 0) entry.pan = item.pan;
      if (item.rotation !== 0) entry.rotation = item.rotation;
      if (item.flipX) entry.flipX = true;
      if (item.needsInitialFit === false) entry.needsInitialFit = false;
      if (item.boardX !== 0 || item.boardY !== 0) {
        entry.boardX = Math.round(item.boardX * 100) / 100;
        entry.boardY = Math.round(item.boardY * 100) / 100;
      }
      const defaultScale = computeNormalizedBoardScale(item.width || 100, item.height || 100);
      if (Math.abs(item.boardScale - defaultScale) > 1e-4) {
        entry.boardScale = Math.round(item.boardScale * 10000) / 10000;
      }
      if (item.boardRotation !== 0) entry.boardRotation = item.boardRotation;
      if (item.boardFlipX) entry.boardFlipX = true;
      if (item.boardFlipY) entry.boardFlipY = true;
      if (item.zIndex !== 1) entry.zIndex = item.zIndex;
      if (item.opacity !== 1) entry.opacity = item.opacity;
      if (item.locked) entry.locked = true;
      return entry;
    }),
  };

  safeLocalStorageSetItem(SUB_VIEW_STORAGE_KEY, JSON.stringify(payload), 'References layout');
}

export const useSubViewStore = createStore<SubViewStoreState>(loadSubViewState);

/**
 * Hydrates Sub View item image payloads from IndexedDB into the store.
 */
export async function hydrateSubViewImages(): Promise<void> {
  const imageMap = await loadSubViewImagesFromIdb();
  if (imageMap.size === 0) return;

  useSubViewStore.setState((prev) => {
    let changed = false;
    const nextItems = prev.items.map((item) => {
      if (!item.src) {
        const stored = imageMap.get(item.id);
        if (stored) {
          changed = true;
          return { ...item, src: stored };
        }
      }
      return item;
    });
    return changed ? { items: nextItems } : prev;
  });
}

let subViewIdSeq = 1;
export function createSubViewItemId(): string {
  subViewIdSeq += 1;
  return `sv-${Date.now().toString(36)}-${subViewIdSeq}`;
}

function persist(): void {
  saveSubViewState(useSubViewStore.getState());
}

function getNextZIndex(items: readonly SubViewImageItem[]): number {
  let maxZ = 0;
  for (const it of items) {
    if (it.zIndex > maxZ) maxZ = it.zIndex;
  }
  return maxZ + 1;
}

export const subViewStoreActions = {
  addImages(
    newItems: Array<{ name: string; src: string; width: number; height: number; id?: string }>,
    options?: { dropBoardPoint?: BoardPoint | null }
  ): void {
    if (newItems.length === 0) return;
    const prevState = useSubViewStore.getState();
    const wasEmpty = prevState.items.length === 0;
    const placements = computePlacementForNewBoardItems(
      prevState.items,
      newItems.map((it) => ({
        width: Math.max(1, Math.round(it.width)),
        height: Math.max(1, Math.round(it.height)),
      })),
      options?.dropBoardPoint ?? null
    );
    let nextZ = getNextZIndex(prevState.items);

    const prepared: SubViewImageItem[] = newItems.map((item, idx) => {
      const w = Math.max(1, Math.round(item.width));
      const h = Math.max(1, Math.round(item.height));
      const pos = placements[idx] ?? {
        boardX: 0,
        boardY: 0,
        boardScale: computeNormalizedBoardScale(w, h),
      };
      return {
        id: item.id || createSubViewItemId(),
        name: item.name.slice(0, 120) || 'Reference',
        src: item.src,
        width: w,
        height: h,
        zoom: 1,
        pan: { x: 0, y: 0 },
        rotation: 0,
        flipX: false,
        needsInitialFit: true,
        boardX: pos.boardX,
        boardY: pos.boardY,
        boardScale: pos.boardScale,
        boardRotation: 0,
        boardFlipX: false,
        boardFlipY: false,
        zIndex: nextZ++,
        opacity: 1,
        locked: false,
      };
    });

    useSubViewStore.setState((prev) => ({
      items: [...prev.items, ...prepared],
      activeId: prepared[prepared.length - 1].id,
      boardNeedsInitialFit: wasEmpty || (!options?.dropBoardPoint && prev.boardNeedsInitialFit),
    }));
    persist();
    for (const item of prepared) {
      void saveSubViewImageToIdb(item.id, item.src);
    }
  },

  removeImage(id: string): void {
    useSubViewStore.setState((prev) => {
      const idx = prev.items.findIndex((i) => i.id === id);
      if (idx < 0) return prev;
      const nextItems = prev.items.filter((i) => i.id !== id);
      let nextActive = prev.activeId;
      if (prev.activeId === id) {
        const fallbackIdx = Math.min(idx, nextItems.length - 1);
        nextActive = fallbackIdx >= 0 ? nextItems[fallbackIdx].id : null;
      }
      return {
        items: nextItems,
        activeId: nextActive,
        boardNeedsInitialFit: nextItems.length === 0 ? true : prev.boardNeedsInitialFit,
      };
    });
    persist();
    void deleteSubViewImageFromIdb(id);
  },

  clearAll(): void {
    useSubViewStore.setState({
      items: [],
      activeId: null,
      boardTransform: { ...DEFAULT_SUB_VIEW_TRANSFORM, pan: { x: 0, y: 0 } },
      boardNeedsInitialFit: true,
    });
    persist();
    void clearSubViewImagesFromIdb();
  },

  selectImage(id: string): void {
    useSubViewStore.setState((prev) => {
      if (!prev.items.some((i) => i.id === id) || prev.activeId === id) return prev;
      return { activeId: id };
    });
    persist();
  },

  stepActive(delta: -1 | 1): void {
    useSubViewStore.setState((prev) => {
      if (prev.items.length <= 1) return prev;
      const idx = prev.items.findIndex((i) => i.id === prev.activeId);
      const safeIdx = idx < 0 ? 0 : idx;
      const nextIdx = (safeIdx + delta + prev.items.length) % prev.items.length;
      return { activeId: prev.items[nextIdx].id };
    });
    persist();
  },

  setViewMode(viewMode: SubViewMode): void {
    useSubViewStore.setState((prev) => {
      if (prev.viewMode === viewMode) return prev;
      return { viewMode };
    });
    persist();
  },

  toggleViewMode(): void {
    useSubViewStore.setState((prev) => ({
      viewMode: prev.viewMode === 'board' ? 'single' : 'board',
    }));
    persist();
  },

  setBoardTool(boardTool: SubViewBoardTool): void {
    useSubViewStore.setState({
      boardTool,
      autoEyedropper: boardTool === 'eyedrop',
      manualEyedropper: boardTool === 'eyedrop',
    });
    persist();
  },

  updateBoardTransform(
    patch: Partial<SubViewTransform> & { needsInitialFit?: boolean },
    shouldPersist = true
  ): void {
    useSubViewStore.setState((prev) => ({
      boardTransform: {
        zoom: patch.zoom !== undefined ? clampSubViewZoom(patch.zoom) : prev.boardTransform.zoom,
        pan: patch.pan !== undefined ? { x: patch.pan.x, y: patch.pan.y } : prev.boardTransform.pan,
        rotation:
          patch.rotation !== undefined && Number.isFinite(patch.rotation)
            ? patch.rotation
            : prev.boardTransform.rotation,
        flipX: patch.flipX !== undefined ? patch.flipX : prev.boardTransform.flipX,
      },
      boardNeedsInitialFit:
        patch.needsInitialFit !== undefined ? patch.needsInitialFit : prev.boardNeedsInitialFit,
    }));
    if (shouldPersist) persist();
  },

  updateImageTransform(
    id: string,
    patch: Partial<SubViewTransform> & { needsInitialFit?: boolean },
    shouldPersist = true
  ): void {
    useSubViewStore.setState((prev) => ({
      items: prev.items.map((item) => {
        if (item.id !== id) return item;
        return {
          ...item,
          zoom: patch.zoom !== undefined ? clampSubViewZoom(patch.zoom) : item.zoom,
          pan: patch.pan !== undefined ? { x: patch.pan.x, y: patch.pan.y } : item.pan,
          rotation:
            patch.rotation !== undefined && Number.isFinite(patch.rotation)
              ? patch.rotation
              : item.rotation,
          flipX: patch.flipX !== undefined ? patch.flipX : item.flipX,
          needsInitialFit:
            patch.needsInitialFit !== undefined ? patch.needsInitialFit : item.needsInitialFit,
        };
      }),
    }));
    if (shouldPersist) persist();
  },

  updateCardBoardProps(
    id: string,
    patch: Partial<
      Pick<
        SubViewImageItem,
        | 'boardX'
        | 'boardY'
        | 'boardScale'
        | 'boardRotation'
        | 'boardFlipX'
        | 'boardFlipY'
        | 'zIndex'
        | 'opacity'
        | 'locked'
      >
    >,
    shouldPersist = true
  ): void {
    useSubViewStore.setState((prev) => ({
      items: prev.items.map((item) => {
        if (item.id !== id) return item;
        return {
          ...item,
          boardX:
            patch.boardX !== undefined && Number.isFinite(patch.boardX)
              ? patch.boardX
              : item.boardX,
          boardY:
            patch.boardY !== undefined && Number.isFinite(patch.boardY)
              ? patch.boardY
              : item.boardY,
          boardScale:
            patch.boardScale !== undefined
              ? clampBoardCardScale(patch.boardScale)
              : item.boardScale,
          boardRotation:
            patch.boardRotation !== undefined && Number.isFinite(patch.boardRotation)
              ? patch.boardRotation
              : item.boardRotation,
          boardFlipX: patch.boardFlipX !== undefined ? patch.boardFlipX : item.boardFlipX,
          boardFlipY: patch.boardFlipY !== undefined ? patch.boardFlipY : item.boardFlipY,
          zIndex:
            patch.zIndex !== undefined && Number.isFinite(patch.zIndex)
              ? Math.round(patch.zIndex)
              : item.zIndex,
          opacity: patch.opacity !== undefined ? clampOpacity(patch.opacity) : item.opacity,
          locked: patch.locked !== undefined ? patch.locked : item.locked,
        };
      }),
    }));
    if (shouldPersist) persist();
  },

  bringCardToFront(id: string): void {
    useSubViewStore.setState((prev) => {
      const target = prev.items.find((i) => i.id === id);
      if (!target) return prev;
      const maxZ = prev.items.reduce((m, i) => Math.max(m, i.zIndex), 0);
      if (target.zIndex === maxZ && prev.items.filter((i) => i.zIndex === maxZ).length === 1) {
        return prev;
      }
      return {
        items: prev.items.map((i) => (i.id === id ? { ...i, zIndex: maxZ + 1 } : i)),
      };
    });
    persist();
  },

  sendCardToBack(id: string): void {
    useSubViewStore.setState((prev) => {
      const target = prev.items.find((i) => i.id === id);
      if (!target) return prev;
      const minZ = prev.items.reduce((m, i) => Math.min(m, i.zIndex), 1);
      return {
        items: prev.items.map((i) => (i.id === id ? { ...i, zIndex: minZ - 1 } : i)),
      };
    });
    persist();
  },

  duplicateCard(id: string): void {
    const state = useSubViewStore.getState();
    const src = state.items.find((i) => i.id === id);
    if (!src) return;
    const cloneId = createSubViewItemId();
    const nextZ = getNextZIndex(state.items);
    const clone: SubViewImageItem = {
      ...src,
      id: cloneId,
      name: t('{name} Copy', { name: src.name }).slice(0, 120),
      boardX: src.boardX + 24,
      boardY: src.boardY + 24,
      zIndex: nextZ,
      locked: false,
    };
    useSubViewStore.setState((prev) => ({
      items: [...prev.items, clone],
      activeId: cloneId,
    }));
    persist();
    if (clone.src) {
      void saveSubViewImageToIdb(cloneId, clone.src);
    }
  },

  arrangeBoard(mode: SubViewBoardLayoutMode): void {
    useSubViewStore.setState((prev) => {
      if (prev.items.length === 0) return prev;
      const layout = computeBoardAutoLayout(
        prev.items.map((i) => ({ id: i.id, width: i.width || 100, height: i.height || 100 })),
        mode
      );
      return {
        items: prev.items.map((item) => {
          const p = layout.get(item.id);
          if (!p) return item;
          return {
            ...item,
            boardX: p.boardX,
            boardY: p.boardY,
            boardScale: p.boardScale,
            boardRotation: p.boardRotation,
          };
        }),
        boardNeedsInitialFit: true,
      };
    });
    persist();
  },

  replaceImageSrc(id: string, src: string, width: number, height: number): void {
    useSubViewStore.setState((prev) => ({
      items: prev.items.map((item) =>
        item.id === id
          ? {
              ...item,
              src,
              width: Math.max(1, Math.round(width)),
              height: Math.max(1, Math.round(height)),
              needsInitialFit: true,
              boardScale: computeNormalizedBoardScale(width, height),
            }
          : item
      ),
    }));
    persist();
    void saveSubViewImageToIdb(id, src);
  },

  setAutoEyedropper(enabled: boolean): void {
    useSubViewStore.setState((prev) => ({
      autoEyedropper: enabled,
      boardTool: enabled ? 'eyedrop' : prev.boardTool === 'eyedrop' ? 'select' : prev.boardTool,
    }));
    persist();
  },

  toggleAutoEyedropper(): void {
    useSubViewStore.setState((prev) => {
      const next = !prev.autoEyedropper;
      return {
        autoEyedropper: next,
        boardTool: next ? 'eyedrop' : prev.boardTool === 'eyedrop' ? 'select' : prev.boardTool,
      };
    });
    persist();
  },

  setManualEyedropper(enabled: boolean): void {
    useSubViewStore.setState((prev) => ({
      manualEyedropper: enabled,
      boardTool: enabled ? 'eyedrop' : prev.boardTool === 'eyedrop' ? 'pan' : prev.boardTool,
    }));
  },

  toggleShowList(): void {
    useSubViewStore.setState((prev) => ({ showList: !prev.showList }));
    persist();
  },

  toggleShowPalette(): void {
    useSubViewStore.setState((prev) => ({ showPalette: !prev.showPalette }));
    persist();
  },
};
