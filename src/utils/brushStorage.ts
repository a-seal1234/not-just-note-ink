import { CspBrush, BrushSettings, CspDualBrushConfig } from '../types/editor';
import {
  handleIndexedDbError,
  safeLocalStorageGetItem,
  safeLocalStorageSetItem,
} from './safeStorage';

const DB_NAME = 'InkStudioBrushesDB';
const DB_VERSION = 1;
const STORE_NAME = 'csp_brushes';
export const BRUSH_INDEX_LS_KEY = 'ink_studio_custom_brushes';
export const DELETED_BUILTIN_BRUSHES_LS_KEY = 'ink_studio_deleted_builtin_brushes_v1';

export const CUSTOM_BRUSHES_CHANGED_EVENT = 'ink-custom-brushes-changed';
export const DELETED_BUILTIN_BRUSHES_CHANGED_EVENT = 'ink-deleted-builtin-brushes-changed';

// Bounded LRU cache of lazily decoded HTMLImageElements for active/recent custom brushes
export const MAX_TIP_IMAGE_CACHE_ENTRIES = 64;
const tipImageCache = new Map<string, HTMLImageElement>();
const inFlightTipLoads = new Map<string, Promise<HTMLImageElement>>();

function getCachedTipImage(dataUrl: string): HTMLImageElement | null {
  const cached = tipImageCache.get(dataUrl);
  if (!cached) return null;
  tipImageCache.delete(dataUrl);
  tipImageCache.set(dataUrl, cached);
  return cached;
}

function setCachedTipImage(dataUrl: string, img: HTMLImageElement): void {
  if (tipImageCache.has(dataUrl)) {
    tipImageCache.delete(dataUrl);
  } else {
    while (tipImageCache.size >= MAX_TIP_IMAGE_CACHE_ENTRIES) {
      const oldestKey = tipImageCache.keys().next().value;
      if (oldestKey === undefined) break;
      tipImageCache.delete(oldestKey);
    }
  }
  tipImageCache.set(dataUrl, img);
}

function collectBrushAssetDataUrls(brush: CspBrush): string[] {
  const urls: string[] = [];
  if (brush.tipDataUrl) urls.push(brush.tipDataUrl);
  const dualTipUrl = brush.secondaryTipDataUrl || brush.dualBrushConfig?.tipDataUrl;
  if (dualTipUrl) urls.push(dualTipUrl);
  if (brush.subTips) {
    for (const st of brush.subTips) {
      if (st.dataUrl) urls.push(st.dataUrl);
    }
  }
  const dualSubTipList = brush.dualSubTips || brush.dualBrushConfig?.subTips;
  if (dualSubTipList) {
    for (const dst of dualSubTipList) {
      if (dst.dataUrl) urls.push(dst.dataUrl);
    }
  }
  if (brush.paperTexture) urls.push(brush.paperTexture);
  if (brush.dualBrushConfig?.paperTexture) urls.push(brush.dualBrushConfig.paperTexture);
  return urls;
}

// Cached IndexedDB connection keyed by factory instance (auto-invalidated on close or test mock swaps)
let _cachedDbFactory: IDBFactory | null = null;
let _cachedDbPromise: Promise<IDBDatabase> | null = null;

// In-memory registry of loaded custom brushes so tool switches (E -> B) never lose .sut presets
let _cachedCustomBrushes: CspBrush[] = [];
let _hasLoadedCustomBrushes = false;
/**
 * Brushes deleted this session. Loads, saves and preview jobs are async, so one that started
 * before a delete could otherwise write the brush back after it.
 */
const _deletedCustomBrushIds = new Set<string>();
const _debouncedBrushSaves = new Map<string, ReturnType<typeof setTimeout>>();

// Cached deleted built-in brush IDs synced against raw localStorage value so test resets
// (`localStorage.clear()`) are reflected immediately with O(1) steady-state lookup.
let _deletedBuiltinRaw: string | null | undefined = undefined;
let _deletedBuiltinList: string[] = [];
let _deletedBuiltinSet: Set<string> = new Set();
const _deletedBuiltinListeners = new Set<() => void>();

function emitCustomBrushesChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(CUSTOM_BRUSHES_CHANGED_EVENT));
  }
}

function emitDeletedBuiltinBrushesChanged(): void {
  for (const listener of _deletedBuiltinListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(DELETED_BUILTIN_BRUSHES_CHANGED_EVENT));
  }
}

function syncDeletedBuiltinCache(): void {
  const raw = safeLocalStorageGetItem(DELETED_BUILTIN_BRUSHES_LS_KEY);
  if (raw === _deletedBuiltinRaw) return;
  _deletedBuiltinRaw = raw;
  if (!raw) {
    _deletedBuiltinList = [];
    _deletedBuiltinSet = new Set();
    return;
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const cleaned: string[] = [];
      const seen = new Set<string>();
      for (const item of parsed) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            cleaned.push(trimmed);
          }
        }
      }
      _deletedBuiltinList = cleaned;
      _deletedBuiltinSet = seen;
      return;
    }
  } catch {
    // Ignore malformed storage data
  }
  _deletedBuiltinList = [];
  _deletedBuiltinSet = new Set();
}

function persistDeletedBuiltinIds(nextList: string[]): void {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const id of nextList) {
    const trimmed = id.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
  }
  const serialized = JSON.stringify(cleaned);
  _deletedBuiltinList = cleaned;
  _deletedBuiltinSet = seen;
  _deletedBuiltinRaw = serialized;
  safeLocalStorageSetItem(DELETED_BUILTIN_BRUSHES_LS_KEY, serialized, 'deleted built-in brushes');
  emitDeletedBuiltinBrushesChanged();
}

export function getDeletedBuiltinBrushIds(): string[] {
  syncDeletedBuiltinCache();
  return [..._deletedBuiltinList];
}

export function getDeletedBuiltinBrushIdSet(): ReadonlySet<string> {
  syncDeletedBuiltinCache();
  return _deletedBuiltinSet;
}

export function isBuiltinBrushDeleted(brushId: string | null | undefined): boolean {
  if (!brushId) return false;
  syncDeletedBuiltinCache();
  return _deletedBuiltinSet.has(brushId);
}

export function deleteBuiltinBrush(brushId: string): void {
  const trimmed = typeof brushId === 'string' ? brushId.trim() : '';
  if (!trimmed) return;
  syncDeletedBuiltinCache();
  if (_deletedBuiltinSet.has(trimmed)) return;
  persistDeletedBuiltinIds([..._deletedBuiltinList, trimmed]);
}

export function restoreBuiltinBrush(brushId: string): void {
  const trimmed = typeof brushId === 'string' ? brushId.trim() : '';
  if (!trimmed) return;
  syncDeletedBuiltinCache();
  if (!_deletedBuiltinSet.has(trimmed)) return;
  persistDeletedBuiltinIds(_deletedBuiltinList.filter((id) => id !== trimmed));
}

export function restoreAllBuiltinBrushes(): void {
  syncDeletedBuiltinCache();
  if (_deletedBuiltinList.length === 0) return;
  persistDeletedBuiltinIds([]);
}

export function subscribeDeletedBuiltinBrushesChanged(listener: () => void): () => void {
  _deletedBuiltinListeners.add(listener);
  return () => {
    _deletedBuiltinListeners.delete(listener);
  };
}

function sanitizeDualBrushConfigForStorage(
  cfg: CspDualBrushConfig | undefined,
  stripHeavyDataUrls: boolean
): CspDualBrushConfig | undefined {
  if (!cfg) return undefined;
  const {
    tipImage: _tipImg,
    subTipImages: _subImgs,
    paperTextureImage: _paperImg,
    tipDataUrl,
    subTips,
    paperTexture,
    ...rest
  } = cfg;
  if (stripHeavyDataUrls) {
    return rest;
  }
  return {
    ...rest,
    ...(tipDataUrl !== undefined ? { tipDataUrl } : {}),
    ...(subTips !== undefined ? { subTips } : {}),
    ...(paperTexture !== undefined ? { paperTexture } : {}),
  };
}

function normalizePersistedBrushCategory(brush: CspBrush): CspBrush {
  if ((brush.category as string | undefined) === 'texture-fx') {
    return { ...brush, category: 'brush' };
  }
  return brush;
}

export function sanitizeBrushForIndexedDb(brush: CspBrush): CspBrush {
  const normalized = normalizePersistedBrushCategory(brush);
  if (!normalized.dualBrushConfig) return normalized;
  return {
    ...normalized,
    dualBrushConfig: sanitizeDualBrushConfigForStorage(normalized.dualBrushConfig, false),
  };
}

function hasHeavyBrushAssets(brush: CspBrush): boolean {
  return Boolean(
    brush.tipDataUrl ||
    brush.secondaryTipDataUrl ||
    brush.paperTexture ||
    (brush.subTips && brush.subTips.length > 0) ||
    (brush.dualSubTips && brush.dualSubTips.length > 0) ||
    brush.dualBrushConfig?.tipDataUrl ||
    brush.dualBrushConfig?.paperTexture ||
    (brush.dualBrushConfig?.subTips && brush.dualBrushConfig.subTips.length > 0)
  );
}

/**
 * Strips heavy base64 data URLs so only lightweight settings/IDs ever touch localStorage.
 */
function stripHeavyBrushAssets(brush: CspBrush): CspBrush {
  const {
    tipDataUrl: _tip,
    secondaryTipDataUrl: _sec,
    subTips: _subs,
    dualSubTips: _dualSubs,
    paperTexture: _tex,
    deferredAssetsId: _deferred,
    dualBrushConfig,
    ...lightweight
  } = brush;
  const lightDual = sanitizeDualBrushConfigForStorage(dualBrushConfig, true);
  return lightDual ? { ...lightweight, dualBrushConfig: lightDual } : lightweight;
}

// ---------------------------------------------------------------------------------------------
// Lazy custom brushes: the in-memory list keeps metadata + a small tip preview per brush; tips,
// sub-tips and paper textures stay in IndexedDB until a brush is used (`hydrateCustomBrush`).
// Only the last few used brushes stay fully loaded.
// ---------------------------------------------------------------------------------------------

/** Recently used custom brushes kept fully loaded (tips/textures) in memory. */
export const MAX_HYDRATED_CUSTOM_BRUSHES = 4;
/** Longest side of the in-memory tip preview. */
export const BRUSH_PREVIEW_TIP_MAX_PX = 64;
/** Tips whose data URL is already this small are reused as their own preview. */
const PREVIEW_TIP_INLINE_MAX_CHARS = 6_000;

let _hydratedBrushIds: string[] = [];
const _inFlightHydrations = new Map<string, Promise<CspBrush | null>>();
let _inFlightLoadCustomBrushes: Promise<CspBrush[]> | null = null;
let _storageResetGeneration = 0;
const _previewJobs = new Set<string>();
/** Brushes that were saved again while they were in `_previewJobs`. */
const _previewRepeats = new Set<string>();

/** True when this list entry holds only metadata and its tips/textures are still in IndexedDB. */
export function isCustomBrushAssetsDeferred(brush: CspBrush | null | undefined): boolean {
  return Boolean(brush?.deferredAssetsId);
}

/** Thumbnail for brush lists: the small preview, or the tip itself when it is loaded. */
export function getCustomBrushPreviewUrl(brush: CspBrush): string | undefined {
  return brush.previewTipDataUrl || brush.tipDataUrl || brush.subTips?.[0]?.dataUrl;
}

function withoutDeferredMarker(brush: CspBrush): CspBrush {
  if (brush.deferredAssetsId === undefined) return brush;
  const { deferredAssetsId: _deferred, ...rest } = brush;
  return rest;
}

/** Lightweight in-memory form of a stored brush (metadata + preview, assets left in IDB). */
function toDeferredBrush(brush: CspBrush): CspBrush {
  if (!hasHeavyBrushAssets(brush)) return withoutDeferredMarker(brush);
  return { ...stripHeavyBrushAssets(brush), deferredAssetsId: brush.deferredAssetsId ?? brush.id };
}

/** Fills the tip/texture fields `brush` lacks from a stored record; fields `brush` has win. */
function mergeDeferredAssets(brush: CspBrush, record: CspBrush): CspBrush {
  const out: CspBrush = { ...withoutDeferredMarker(brush) };
  if (out.tipDataUrl === undefined && record.tipDataUrl !== undefined) {
    out.tipDataUrl = record.tipDataUrl;
  }
  if (out.secondaryTipDataUrl === undefined && record.secondaryTipDataUrl !== undefined) {
    out.secondaryTipDataUrl = record.secondaryTipDataUrl;
  }
  if (out.subTips === undefined && record.subTips !== undefined) out.subTips = record.subTips;
  if (out.dualSubTips === undefined && record.dualSubTips !== undefined) {
    out.dualSubTips = record.dualSubTips;
  }
  if (out.paperTexture === undefined && record.paperTexture !== undefined) {
    out.paperTexture = record.paperTexture;
  }
  if (out.previewTipDataUrl === undefined && record.previewTipDataUrl !== undefined) {
    out.previewTipDataUrl = record.previewTipDataUrl;
  }
  const recDual = record.dualBrushConfig;
  if (out.dualBrushConfig && recDual) {
    const dual = { ...out.dualBrushConfig };
    if (dual.tipDataUrl === undefined && recDual.tipDataUrl !== undefined) {
      dual.tipDataUrl = recDual.tipDataUrl;
    }
    if (dual.subTips === undefined && recDual.subTips !== undefined) dual.subTips = recDual.subTips;
    if (dual.paperTexture === undefined && recDual.paperTexture !== undefined) {
      dual.paperTexture = recDual.paperTexture;
    }
    out.dualBrushConfig = dual;
  } else if (!out.dualBrushConfig && recDual) {
    out.dualBrushConfig = { ...recDual };
  }
  return out;
}

async function readBrushRecord(brushId: string): Promise<CspBrush | null> {
  const db = await openDB();
  return new Promise<CspBrush | null>((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(brushId);
    request.onsuccess = () => {
      const rec = request.result as CspBrush | undefined;
      resolve(rec ? normalizePersistedBrushCategory(rec) : null);
    };
    request.onerror = () => reject(request.error);
  });
}

async function putBrushRecord(record: CspBrush): Promise<void> {
  const db = await openDB();
  if (_deletedCustomBrushIds.has(record.id)) return;
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readwrite');
    const request = transaction.objectStore(STORE_NAME).put(record);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

function replaceCachedBrush(brushId: string, next: CspBrush): boolean {
  const idx = _cachedCustomBrushes.findIndex((b) => b.id === brushId);
  if (idx < 0) return false;
  _cachedCustomBrushes = [
    ..._cachedCustomBrushes.slice(0, idx),
    next,
    ..._cachedCustomBrushes.slice(idx + 1),
  ];
  return true;
}

/**
 * Records `brushId` as the most recently used fully loaded brush and turns the oldest ones back
 * into lightweight entries (dropping their decoded tip images unless another loaded brush uses
 * them). Returns true when the list changed.
 */
function markBrushHydrated(brushId: string): boolean {
  _hydratedBrushIds = [..._hydratedBrushIds.filter((id) => id !== brushId), brushId];
  if (_hydratedBrushIds.length <= MAX_HYDRATED_CUSTOM_BRUSHES) return false;
  const evicted = new Set(_hydratedBrushIds.slice(0, -MAX_HYDRATED_CUSTOM_BRUSHES));
  _hydratedBrushIds = _hydratedBrushIds.slice(-MAX_HYDRATED_CUSTOM_BRUSHES);

  const released: string[] = [];
  let changed = false;
  _cachedCustomBrushes = _cachedCustomBrushes.map((b) => {
    if (!evicted.has(b.id) || b.deferredAssetsId || !hasHeavyBrushAssets(b)) return b;
    if (_debouncedBrushSaves.has(b.id)) {
      // Unsaved edits: keep it loaded until its save lands; it is evicted on a later switch.
      _hydratedBrushIds = [b.id, ..._hydratedBrushIds];
      return b;
    }
    released.push(...collectBrushAssetDataUrls(b));
    changed = true;
    return toDeferredBrush(b);
  });
  if (released.length > 0 && tipImageCache.size > 0) {
    const stillUsed = new Set<string>();
    for (const b of _cachedCustomBrushes) {
      if (!b.deferredAssetsId) for (const u of collectBrushAssetDataUrls(b)) stillUsed.add(u);
    }
    for (const u of released) {
      if (!stillUsed.has(u)) tipImageCache.delete(u);
    }
  }
  return changed;
}

/**
 * Returns the fully loaded custom brush (tips, sub-tips, textures), reading its assets from
 * IndexedDB when the in-memory entry is lightweight. Keeps it among the recently used brushes.
 */
export function hydrateCustomBrush(brushId: string): Promise<CspBrush | null> {
  const entry = _cachedCustomBrushes.find((b) => b.id === brushId);
  if (entry && !entry.deferredAssetsId) {
    if (hasHeavyBrushAssets(entry) && markBrushHydrated(brushId)) emitCustomBrushesChanged();
    return Promise.resolve(entry);
  }
  const inFlight = _inFlightHydrations.get(brushId);
  if (inFlight) return inFlight;

  const promise = (async () => {
    const sourceId = entry?.deferredAssetsId ?? brushId;
    let record = await readBrushRecord(sourceId).catch(() => null);
    if (
      !record &&
      loadRawFromLocalStorage().some((b) => b.id === sourceId && hasHeavyBrushAssets(b))
    ) {
      await loadCustomBrushes().catch(() => []);
      record = await readBrushRecord(sourceId).catch(() => null);
    }
    const current = _cachedCustomBrushes.find((b) => b.id === brushId);
    if (!record) return current ?? null;
    if (current && !current.deferredAssetsId) return current; // a full save landed meanwhile
    const full = current ? mergeDeferredAssets(current, record) : record;
    if (current) {
      replaceCachedBrush(brushId, full);
      markBrushHydrated(brushId);
      emitCustomBrushesChanged();
    }
    return full;
  })().finally(() => {
    _inFlightHydrations.delete(brushId);
  });
  _inFlightHydrations.set(brushId, promise);
  return promise;
}

/** Brush-settings fields that carry tip/texture assets (used to patch a lazily loaded brush in). */
export function pickBrushAssetSettings(prepared: Partial<BrushSettings>): Partial<BrushSettings> {
  return {
    customTipDataUrl: prepared.customTipDataUrl,
    customTipImage: prepared.customTipImage,
    subTips: prepared.subTips,
    subTipImages: prepared.subTipImages,
    dualTipDataUrl: prepared.dualTipDataUrl,
    dualTipImage: prepared.dualTipImage,
    dualBrushConfig: prepared.dualBrushConfig,
    dualSubTips: prepared.dualSubTips,
    dualSubTipImages: prepared.dualSubTipImages,
    paperTexture: prepared.paperTexture,
    paperTextureImage: prepared.paperTextureImage,
  };
}

function firstTipUrl(brush: CspBrush): string | undefined {
  return brush.tipDataUrl || brush.subTips?.[0]?.dataUrl;
}

/** Downscales a tip to a ≤64 px PNG thumbnail; `undefined` without a DOM canvas. */
async function buildTipPreviewDataUrl(src: string): Promise<string | undefined> {
  if (src.length <= PREVIEW_TIP_INLINE_MAX_CHARS) return src;
  if (typeof document === 'undefined' || typeof Image === 'undefined') return undefined;
  const img = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('preview decode timeout')), 4000);
      img.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      img.onerror = () => {
        clearTimeout(timer);
        reject(new Error('preview decode failed'));
      };
      img.src = src;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return undefined;
    const scale = Math.min(1, BRUSH_PREVIEW_TIP_MAX_PX / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/png');
    canvas.width = 0;
    canvas.height = 0;
    return url.startsWith('data:image/png') ? url : undefined;
  } catch {
    return undefined;
  } finally {
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('src');
  }
}

/**
 * Adds a preview to the stored brush, which may have changed since `tip` was read. Returns false
 * when it has another tip by now or is gone.
 */
async function putBrushPreview(brushId: string, tip: string, preview: string): Promise<boolean> {
  const db = await openDB();
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    transaction.onerror = () => reject(transaction.error);
    const read = store.get(brushId);
    read.onsuccess = () => {
      const stored = read.result as CspBrush | undefined;
      if (!stored || _deletedCustomBrushIds.has(brushId) || firstTipUrl(stored) !== tip) {
        resolve(false);
        return;
      }
      const write = store.put({ ...stored, previewTipDataUrl: preview });
      write.onsuccess = () => resolve(true);
    };
  });
}

/** Generates missing list previews in the background, one brush at a time. */
function scheduleBrushPreviews(brushIds: string[]): void {
  for (const id of brushIds) if (_previewJobs.has(id)) _previewRepeats.add(id);
  const todo = brushIds.filter((id) => !_previewJobs.has(id));
  if (todo.length === 0) return;
  for (const id of todo) _previewJobs.add(id);
  const startGen = _storageResetGeneration;
  void (async () => {
    let pendingEmitCount = 0;
    for (const id of todo) {
      try {
        if (_storageResetGeneration !== startGen) return;
        _previewRepeats.delete(id);
        const record = await readBrushRecord(id).catch(() => null);
        const src = record ? firstTipUrl(record) : undefined;
        if (!record || !src || record.previewTipDataUrl) continue;
        const preview = await buildTipPreviewDataUrl(src);
        if (!preview || _storageResetGeneration !== startGen) continue;
        // Skip persisting if the brush was deleted while decoding its preview.
        if (!_cachedCustomBrushes.some((b) => b.id === id)) continue;
        if (!(await putBrushPreview(id, src, preview).catch(() => true))) continue;
        const current = _cachedCustomBrushes.find((b) => b.id === id);
        // A new version is in memory before it is stored
        const hasSameTip = current && (current.deferredAssetsId || firstTipUrl(current) === src);
        if (hasSameTip && !current.previewTipDataUrl) {
          replaceCachedBrush(id, { ...current, previewTipDataUrl: preview });
          pendingEmitCount += 1;
          // Flush on the first preview and in small batches so visible list thumbnails appear promptly.
          if (pendingEmitCount === 1 || pendingEmitCount >= 4) {
            pendingEmitCount = 0;
            emitCustomBrushesChanged();
          }
        }
      } finally {
        if (_storageResetGeneration === startGen) {
          _previewJobs.delete(id);
          if (_previewRepeats.delete(id)) scheduleBrushPreviews([id]);
        }
      }
    }
    if (pendingEmitCount > 0 && _storageResetGeneration === startGen) {
      emitCustomBrushesChanged();
    }
  })();
}

/**
 * Synchronous accessor for cached custom brushes.
 */
export function getCachedCustomBrushes(): CspBrush[] {
  if (!_hasLoadedCustomBrushes) {
    const fallback = loadLightweightIndexFromLocalStorage();
    if (fallback.length > 0) {
      _cachedCustomBrushes = fallback;
      _hasLoadedCustomBrushes = true;
    }
  }
  return _cachedCustomBrushes;
}

/**
 * Resets in-memory brush cache (intended for unit tests).
 */
export function resetBrushStorageCache(): void {
  _storageResetGeneration += 1;
  for (const timer of _debouncedBrushSaves.values()) {
    clearTimeout(timer);
  }
  _debouncedBrushSaves.clear();
  tipImageCache.clear();
  inFlightTipLoads.clear();
  _hydratedBrushIds = [];
  _inFlightHydrations.clear();
  _inFlightLoadCustomBrushes = null;
  _previewJobs.clear();
  _previewRepeats.clear();
  _cachedCustomBrushes = [];
  _hasLoadedCustomBrushes = false;
  _deletedCustomBrushIds.clear();
  _cachedDbFactory = null;
  _cachedDbPromise = null;
}

/**
 * Lazily loads and decodes an image element from a data URL into a bounded LRU cache
 * (deduplicates concurrent loads).
 */
export function preloadTipImage(dataUrl: string): Promise<HTMLImageElement> {
  const cached = getCachedTipImage(dataUrl);
  if (cached && cached.complete) {
    return Promise.resolve(cached);
  }
  const existing = inFlightTipLoads.get(dataUrl);
  if (existing) {
    return existing;
  }
  if (typeof Image === 'undefined') {
    return Promise.reject(new Error('Image constructor unavailable'));
  }

  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      img.onload = null;
      img.onerror = null;
      inFlightTipLoads.delete(dataUrl);
      setCachedTipImage(dataUrl, img);
      resolve(img);
    };
    img.onerror = (err) => {
      img.onload = null;
      img.onerror = null;
      inFlightTipLoads.delete(dataUrl);
      reject(err);
    };
    img.src = dataUrl;
  });
  inFlightTipLoads.set(dataUrl, promise);
  return promise;
}

/**
 * Synchronous getter for an already decoded tip image (refreshes LRU recency).
 */
export function getPreloadedTipImage(dataUrl?: string): HTMLImageElement | null {
  if (!dataUrl) return null;
  return getCachedTipImage(dataUrl);
}

/**
 * Opens or reuses the cached IndexedDB database connection.
 */
function openDB(): Promise<IDBDatabase> {
  const idb =
    typeof indexedDB !== 'undefined'
      ? indexedDB
      : typeof window !== 'undefined'
        ? window.indexedDB
        : undefined;
  if (!idb) {
    return Promise.reject(new Error('IndexedDB is not supported in this environment.'));
  }
  if (_cachedDbPromise && _cachedDbFactory === idb) {
    return _cachedDbPromise;
  }

  _cachedDbFactory = idb;
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = idb.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (e: IDBVersionChangeEvent) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => {
        if (_cachedDbPromise === promise) _cachedDbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        if (_cachedDbPromise === promise) _cachedDbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      if (_cachedDbPromise === promise) _cachedDbPromise = null;
      reject(request.error);
    };
  });
  _cachedDbPromise = promise;
  return promise;
}

/**
 * Loads all imported Clip Studio Paint brushes from persistent IndexedDB storage.
 * Automatically migrates any legacy heavy brush payloads out of localStorage into IndexedDB.
 */
export function loadCustomBrushes(): Promise<CspBrush[]> {
  if (_inFlightLoadCustomBrushes) return _inFlightLoadCustomBrushes;

  const startGen = _storageResetGeneration;
  const loadPromise = (async (): Promise<CspBrush[]> => {
    const rawLegacy = loadRawFromLocalStorage();
    const hasLegacyHeavy = rawLegacy.some(hasHeavyBrushAssets);

    try {
      const db = await openDB();
      // Brushes that are fully loaded in memory stay that way (they may hold unsaved edits).
      const loadedInMemory = new Map<string, CspBrush>();
      for (const id of _hydratedBrushIds) {
        const b = _cachedCustomBrushes.find((c) => c.id === id);
        if (b && !b.deferredAssetsId) loadedInMemory.set(id, b);
      }
      const needPreview: string[] = [];
      // Cursor scan: one stored brush is materialized at a time and reduced to its lightweight
      // entry right away, so tips of all brushes never sit in memory together.
      const idbBrushes = await new Promise<CspBrush[]>((resolve, reject) => {
        const out: CspBrush[] = [];
        const transaction = db.transaction([STORE_NAME], 'readonly');
        const request = transaction.objectStore(STORE_NAME).openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve(out);
            return;
          }
          const rec = normalizePersistedBrushCategory(cursor.value as CspBrush);
          const kept = loadedInMemory.get(rec.id);
          if (kept) {
            out.push(
              !kept.previewTipDataUrl && rec.previewTipDataUrl
                ? { ...kept, previewTipDataUrl: rec.previewTipDataUrl }
                : kept
            );
          } else {
            if (!rec.previewTipDataUrl && firstTipUrl(rec)) needPreview.push(rec.id);
            out.push(toDeferredBrush(rec));
          }
          cursor.continue();
        };
        request.onerror = () => reject(request.error);
      });

      const byId = new Map<string, CspBrush>();
      for (const b of idbBrushes) {
        byId.set(b.id, b);
      }

      // Migrate any legacy brushes that still exist only in localStorage into IndexedDB
      const toMigrate: CspBrush[] = [];
      for (const legacy of rawLegacy) {
        const normalizedLegacy = normalizePersistedBrushCategory(legacy);
        if (_deletedCustomBrushIds.has(normalizedLegacy.id)) continue;
        if (!byId.has(normalizedLegacy.id)) {
          byId.set(normalizedLegacy.id, toDeferredBrush(normalizedLegacy));
          toMigrate.push(normalizedLegacy);
          if (firstTipUrl(normalizedLegacy)) needPreview.push(normalizedLegacy.id);
        }
      }

      if (toMigrate.length > 0) {
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction([STORE_NAME], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            for (const b of toMigrate) {
              if (_deletedCustomBrushIds.has(b.id)) continue;
              store.put(b);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        } catch (err) {
          handleIndexedDbError(err, 'custom brush migration');
        }
      }

      // Re-check live in-memory state after async IDB reads so a brush hydrated or edited
      // concurrently (e.g. active brush hydration at startup) is never clobbered back to deferred.
      if (_storageResetGeneration !== startGen) {
        return Array.from(byId.values());
      }
      const hydratedSet = new Set(_hydratedBrushIds);
      const liveById = new Map<string, CspBrush>(_cachedCustomBrushes.map((b) => [b.id, b]));
      for (const [id, scanned] of byId) {
        const live = liveById.get(id);
        if (!live) continue;
        if ((!live.deferredAssetsId && hydratedSet.has(id)) || _debouncedBrushSaves.has(id)) {
          byId.set(
            id,
            !live.previewTipDataUrl && scanned.previewTipDataUrl
              ? { ...live, previewTipDataUrl: scanned.previewTipDataUrl }
              : live
          );
        } else if (live.previewTipDataUrl && !scanned.previewTipDataUrl) {
          byId.set(id, { ...scanned, previewTipDataUrl: live.previewTipDataUrl });
        }
      }
      for (const [id, live] of liveById) {
        if (
          !byId.has(id) &&
          ((!live.deferredAssetsId && hydratedSet.has(id)) || _debouncedBrushSaves.has(id))
        ) {
          byId.set(id, live);
        }
      }

      for (const id of _deletedCustomBrushIds) byId.delete(id);

      const brushes = Array.from(byId.values());
      if (hasLegacyHeavy || toMigrate.length > 0) {
        writeLightweightIndexToLocalStorage(brushes);
      }

      _cachedCustomBrushes = brushes;
      _hasLoadedCustomBrushes = true;
      scheduleBrushPreviews(needPreview);
      return brushes;
    } catch {
      // Strip heavy data URLs from localStorage even if IDB is unavailable
      if (hasLegacyHeavy) {
        writeLightweightIndexToLocalStorage(rawLegacy);
      }
      if (_storageResetGeneration !== startGen) {
        return _cachedCustomBrushes;
      }
      if (_cachedCustomBrushes.length > 0) {
        _hasLoadedCustomBrushes = true;
        return _cachedCustomBrushes;
      }
      const fallback = rawLegacy.map(stripHeavyBrushAssets);
      _cachedCustomBrushes = fallback;
      _hasLoadedCustomBrushes = true;
      return fallback;
    }
  })().finally(() => {
    if (_inFlightLoadCustomBrushes === loadPromise) {
      _inFlightLoadCustomBrushes = null;
    }
  });

  _inFlightLoadCustomBrushes = loadPromise;
  return loadPromise;
}

/**
 * Saves or updates a Clip Studio Paint brush in persistent IndexedDB storage.
 * Only lightweight metadata/IDs are mirrored to localStorage (never tip/texture data URLs).
 */
export async function saveCustomBrush(brush: CspBrush): Promise<void> {
  await saveCustomBrushes([brush]);
}

/** Saves several brushes, with one update of the brush list at the end. */
export async function saveCustomBrushes(brushes: CspBrush[]): Promise<void> {
  const stored: Array<{ entry: CspBrush; needsPreview: boolean }> = [];
  for (const brush of brushes) stored.push(await storeCustomBrush(brush));

  // Without those that were deleted while saving
  const saved = stored.filter(({ entry }) => !_deletedCustomBrushIds.has(entry.id));
  if (saved.length === 0) return;
  syncLightweightIndexToLocalStorage(saved.map(({ entry }) => entry));
  emitCustomBrushesChanged();
  const needPreview = saved.filter((b) => b.needsPreview).map(({ entry }) => entry.id);
  if (needPreview.length > 0) scheduleBrushPreviews(needPreview);
}

/** An edited brush is still the same imported one, so a later import has to recognize it. */
function keepImportSource(brush: CspBrush): CspBrush {
  if (brush.importSource) return brush;
  const importSource = _cachedCustomBrushes.find((b) => b.id === brush.id)?.importSource;
  return importSource ? { ...brush, importSource } : brush;
}

/** Puts a brush into memory and IndexedDB. */
async function storeCustomBrush(
  input: CspBrush
): Promise<{ entry: CspBrush; needsPreview: boolean }> {
  const brush = keepImportSource(input);
  // A lightweight entry (or a copy of one) carries `deferredAssetsId`: its tips/textures are
  // merged back from that IndexedDB record so saving metadata never drops them.
  const deferredFrom = brush.deferredAssetsId;
  const cleanBrush = sanitizeBrushForIndexedDb(brush);
  _deletedCustomBrushIds.delete(cleanBrush.id);
  const existingIdx = _cachedCustomBrushes.findIndex((b) => b.id === cleanBrush.id);
  if (existingIdx >= 0) {
    _cachedCustomBrushes = [
      ..._cachedCustomBrushes.slice(0, existingIdx),
      cleanBrush,
      ..._cachedCustomBrushes.slice(existingIdx + 1),
    ];
  } else {
    _cachedCustomBrushes = [..._cachedCustomBrushes, cleanBrush];
  }
  _hasLoadedCustomBrushes = true;
  if (!deferredFrom && hasHeavyBrushAssets(cleanBrush)) {
    markBrushHydrated(cleanBrush.id);
  }

  let record = withoutDeferredMarker(cleanBrush);
  try {
    if (deferredFrom) {
      const stored = await readBrushRecord(deferredFrom).catch(() => null);
      if (stored) record = sanitizeBrushForIndexedDb(mergeDeferredAssets(record, stored));
    }
    await putBrushRecord(record);
    if (deferredFrom && deferredFrom !== cleanBrush.id) {
      // A copy of another brush now owns its assets under its own record.
      const current = _cachedCustomBrushes.find((b) => b.id === cleanBrush.id);
      if (current?.deferredAssetsId) {
        replaceCachedBrush(cleanBrush.id, { ...current, deferredAssetsId: cleanBrush.id });
      }
    }
  } catch (err) {
    handleIndexedDbError(err, `custom brush "${cleanBrush.name}"`);
  }
  return { entry: cleanBrush, needsPreview: !record.previewTipDataUrl && !!firstTipUrl(record) };
}

/**
 * Debounced variant of saveCustomBrush so live slider drags do not serialize Base64 blobs at 240Hz.
 */
export function saveCustomBrushDebounced(input: CspBrush, delayMs: number = 350): void {
  const brush = keepImportSource(input);
  const existingIdx = _cachedCustomBrushes.findIndex((b) => b.id === brush.id);
  if (existingIdx >= 0) {
    _cachedCustomBrushes[existingIdx] = brush;
  } else {
    _cachedCustomBrushes.push(brush);
  }
  _hasLoadedCustomBrushes = true;
  if (!brush.deferredAssetsId && hasHeavyBrushAssets(brush)) {
    _hydratedBrushIds = [..._hydratedBrushIds.filter((id) => id !== brush.id), brush.id];
  }

  const prevTimer = _debouncedBrushSaves.get(brush.id);
  if (prevTimer) clearTimeout(prevTimer);

  const timer = setTimeout(() => {
    _debouncedBrushSaves.delete(brush.id);
    saveCustomBrush(brush).catch(() => {});
  }, delayMs);
  _debouncedBrushSaves.set(brush.id, timer);
}

/**
 * Deletes a Clip Studio Paint brush from persistent storage.
 */
export async function deleteCustomBrush(brushId: string): Promise<void> {
  await deleteCustomBrushes([brushId]);
}

/** Deletes several brushes, with one update of the brush list at the end. */
export async function deleteCustomBrushes(brushIds: readonly string[]): Promise<void> {
  if (brushIds.length === 0) return;
  const ids = new Set(brushIds);
  for (const id of ids) _deletedCustomBrushIds.add(id);
  // Before the async IndexedDB delete, so a concurrent load cannot "migrate" the entries back.
  removeFromLightweightIndex(ids);
  for (const id of ids) {
    const pending = _debouncedBrushSaves.get(id);
    if (pending) {
      clearTimeout(pending);
      _debouncedBrushSaves.delete(id);
    }
  }
  const deletedBrushes = _cachedCustomBrushes.filter((b) => ids.has(b.id));
  _cachedCustomBrushes = _cachedCustomBrushes.filter((b) => !ids.has(b.id));
  _hydratedBrushIds = _hydratedBrushIds.filter((id) => !ids.has(id));

  if (deletedBrushes.length > 0 && tipImageCache.size > 0) {
    const removedUrls = deletedBrushes.flatMap(collectBrushAssetDataUrls);
    if (removedUrls.length > 0) {
      const stillReferenced = new Set<string>();
      for (const b of _cachedCustomBrushes) {
        for (const u of collectBrushAssetDataUrls(b)) {
          stillReferenced.add(u);
        }
      }
      for (const u of removedUrls) {
        if (!stillReferenced.has(u)) {
          tipImageCache.delete(u);
        }
      }
    }
  }

  try {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([STORE_NAME], 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      for (const id of ids) store.delete(id);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // Ignore IDB failure during delete
  }
  emitCustomBrushesChanged();
}

function loadRawFromLocalStorage(): CspBrush[] {
  try {
    const data = safeLocalStorageGetItem(BRUSH_INDEX_LS_KEY);
    if (!data) return [];
    const parsed = JSON.parse(data);
    return Array.isArray(parsed) ? parsed.map(normalizePersistedBrushCategory) : [];
  } catch {
    return [];
  }
}

function loadLightweightIndexFromLocalStorage(): CspBrush[] {
  // Index entries never hold assets; mark them so using one loads its tips from IndexedDB.
  return loadRawFromLocalStorage().map((b) => ({
    ...stripHeavyBrushAssets(b),
    deferredAssetsId: b.id,
  }));
}

function writeLightweightIndexToLocalStorage(brushes: CspBrush[]): void {
  const lightweight = brushes.map(stripHeavyBrushAssets);
  safeLocalStorageSetItem(BRUSH_INDEX_LS_KEY, JSON.stringify(lightweight), 'custom brush list');
}

function syncLightweightIndexToLocalStorage(brushes: CspBrush[]): void {
  const ids = new Set(brushes.map((b) => b.id));
  const current = loadLightweightIndexFromLocalStorage().filter((b) => !ids.has(b.id));
  current.push(...brushes.map(stripHeavyBrushAssets));
  safeLocalStorageSetItem(BRUSH_INDEX_LS_KEY, JSON.stringify(current), 'custom brush list');
}

function removeFromLightweightIndex(brushIds: ReadonlySet<string>): void {
  const current = loadLightweightIndexFromLocalStorage().filter((b) => !brushIds.has(b.id));
  safeLocalStorageSetItem(BRUSH_INDEX_LS_KEY, JSON.stringify(current), 'custom brush list');
}

/**
 * Assembles fully resolved BrushSettings for a Clip Studio Paint brush,
 * ensuring all tips, dual-tips, sub-tips, curves, paper grain textures, and watercolor wet-edges are preloaded.
 */
export async function prepareBrushSettingsForCsp(
  brushInput: CspBrush
): Promise<Partial<BrushSettings>> {
  let brush = brushInput;
  if (brush.deferredAssetsId) {
    const full = await hydrateCustomBrush(brush.id).catch(() => null);
    if (full && !full.deferredAssetsId) brush = mergeDeferredAssets(brush, full);
  } else if (hasHeavyBrushAssets(brush) && _cachedCustomBrushes.some((b) => b.id === brush.id)) {
    if (markBrushHydrated(brush.id)) emitCustomBrushesChanged();
  }
  let tipImg: HTMLImageElement | undefined = undefined;
  if (brush.tipDataUrl) {
    tipImg =
      getPreloadedTipImage(brush.tipDataUrl) ||
      (await preloadTipImage(brush.tipDataUrl).catch(() => undefined));
  }

  let dualTipImg: HTMLImageElement | undefined = undefined;
  const dualTipUrl = brush.secondaryTipDataUrl || brush.dualBrushConfig?.tipDataUrl;
  if (dualTipUrl) {
    dualTipImg =
      getPreloadedTipImage(dualTipUrl) ||
      (await preloadTipImage(dualTipUrl).catch(() => undefined));
  }

  let subTipImages: HTMLImageElement[] | undefined = undefined;
  if (brush.subTips && brush.subTips.length > 0) {
    subTipImages = [];
    for (const st of brush.subTips) {
      const img =
        getPreloadedTipImage(st.dataUrl) ||
        (await preloadTipImage(st.dataUrl).catch(() => undefined));
      if (img) subTipImages.push(img);
    }
  }

  let dualSubTipImages: HTMLImageElement[] | undefined = undefined;
  const resolvedDualSubTips = brush.dualSubTips || brush.dualBrushConfig?.subTips;
  if (resolvedDualSubTips && resolvedDualSubTips.length > 0) {
    dualSubTipImages = [];
    for (const dst of resolvedDualSubTips) {
      const img =
        getPreloadedTipImage(dst.dataUrl) ||
        (await preloadTipImage(dst.dataUrl).catch(() => undefined));
      if (img) dualSubTipImages.push(img);
    }
  }

  let paperTextureImage: HTMLImageElement | undefined = undefined;
  if (brush.paperTexture) {
    paperTextureImage =
      getPreloadedTipImage(brush.paperTexture) ||
      (await preloadTipImage(brush.paperTexture).catch(() => undefined));
  }

  return {
    preset: brush.id,
    brushName: brush.name,
    size: brush.size,
    brushSizeUnit: brush.brushSizeUnit,
    brushSizeSpecifiedByScreen: brush.brushSizeSpecifiedByScreen,
    minSizeFactor: brush.minSizeFactor,
    flow: brush.flow,
    brushDensity: brush.brushDensity,
    adjustDensityByGap: brush.adjustDensityByGap,
    cspRules: brush.cspRules,
    blendTipsMode: brush.blendTipsMode,
    brushCombineMode: brush.brushCombineMode,
    opacity: brush.opacity,
    spacing: brush.spacing,
    hardness: brush.hardness,
    thickness: brush.thickness,
    thicknessVertical: brush.thicknessVertical,
    thicknessSensor: brush.thicknessSensor,
    antiAlias: brush.antiAlias,
    stabilization: brush.stabilization,
    postCorrection: brush.postCorrection,
    sharpCorners: brush.sharpCorners ?? true,
    simplifyTolerance:
      typeof brush.simplifyTolerance === 'number' && Number.isFinite(brush.simplifyTolerance)
        ? brush.simplifyTolerance
        : 0.35,
    smoothing: brush.smoothing ?? true,
    customTipDataUrl: brush.tipDataUrl,
    customTipImage: tipImg,
    isColorTip: brush.isColorTip,
    isDualToneTip: brush.isDualToneTip,
    flipH: brush.flipH,
    flipV: brush.flipV,
    customTipAngle: brush.angle,
    customTipAngleDynamics: brush.angleDynamics,
    customTipRotationRandomScale: brush.rotationRandomScale,
    rotateCursor: brush.rotateCursor,
    subTips: brush.subTips,
    subTipOrder: brush.subTipOrder,
    subTipImages,
    pressureCurve: brush.pressureCurve,
    pressureCurveGamma: brush.pressureCurveGamma ?? 1.0,
    pressureSmoothing: brush.pressureSmoothing ?? 0.35,
    pressureInputMin: brush.pressureInputMin ?? 0.0,
    pressureInputMax: brush.pressureInputMax ?? 1.0,
    ignoreGlobalPressureCurve: brush.ignoreGlobalPressureCurve ?? false,
    velocityCurve: brush.velocityCurve,
    usePressure: brush.usePressure,
    useVelocity: brush.useVelocity,
    useTilt: brush.useTilt ?? false,
    tiltScale: brush.tiltScale,
    sizeSensor: brush.sizeSensor,
    opacitySensor: brush.opacitySensor,
    densitySensor: brush.densitySensor,
    intervalSensor: brush.intervalSensor,
    textureDensitySensor: brush.textureDensitySensor,
    bristleSplaySensor: brush.bristleSplaySensor,
    paintLoadSensor: brush.paintLoadSensor,
    grainPenetrationSensor: brush.grainPenetrationSensor,
    angleSensor: brush.angleSensor,
    scatterSensor: brush.scatterSensor,
    spray: brush.spray,
    taper: brush.taper,
    isRibbon: brush.isRibbon,
    ribbonRepeatMode: brush.ribbonRepeatMode,
    colorMixing: brush.colorMixing,
    perceptualMixing: brush.perceptualMixing ?? true,
    amountOfPaint: brush.amountOfPaint ?? 0.7,
    densityOfPaint: brush.densityOfPaint ?? 0.8,
    colorStretch: brush.colorStretch ?? 0.6,
    amountOfPaintSensor: brush.amountOfPaintSensor,
    densityOfPaintSensor: brush.densityOfPaintSensor,
    colorStretchSensor: brush.colorStretchSensor,
    mixGroundColor: brush.mixGroundColor,
    useBlur: brush.useBlur,
    blurStrength: brush.blurStrength,
    mixingMode: brush.mixingMode ?? 'blend',
    wetEdge: brush.wetEdge ?? 0,
    wetEdgeRadius: brush.wetEdgeRadius,
    wetEdgeAlphaPower: brush.wetEdgeAlphaPower,
    wetEdgeValuePower: brush.wetEdgeValuePower,
    grain: brush.textureDensity ?? 0,
    textureDensity: brush.textureDensity,
    paperTexture: brush.paperTexture,
    paperTextureImage,
    surfaceTextureId: brush.surfaceTextureId,
    grainMappingMode: brush.grainMappingMode,
    paperTextureScale: brush.paperTextureScale,
    paperTextureRotate: brush.paperTextureRotate,
    paperTextureOffsetX: brush.paperTextureOffsetX,
    paperTextureOffsetY: brush.paperTextureOffsetY,
    paperTextureMode: brush.paperTextureMode,
    paperTextureBrightness: brush.paperTextureBrightness,
    paperTextureContrast: brush.paperTextureContrast,
    paperTextureApplyEachPlot: brush.paperTextureApplyEachPlot,
    paperTextureEmphasizeDensity: brush.paperTextureEmphasizeDensity,
    paperTextureInverted: brush.paperTextureInverted,
    dualBrush: brush.dualBrush,
    dualBrushConfig: brush.dualBrushConfig
      ? {
          ...brush.dualBrushConfig,
          tipImage: dualTipImg ?? brush.dualBrushConfig.tipImage,
          subTipImages: dualSubTipImages ?? brush.dualBrushConfig.subTipImages,
        }
      : undefined,
    dualTipDataUrl: dualTipUrl,
    dualTipImage: dualTipImg,
    dualBrushCompositeMode: (brush.dualBrushCompositeMode as BrushSettings['dualBrushCompositeMode']) || 'multiply',
    dualSize: brush.dualSize,
    dualLinkSize: brush.dualLinkSize,
    dualSpacing: brush.dualSpacing,
    dualScatter: brush.dualScatter,
    dualThickness: brush.dualThickness,
    dualThicknessVertical: brush.dualThicknessVertical,
    dualAngle: brush.dualAngle,
    dualAngleDynamics: brush.dualAngleDynamics,
    dualAngleSensor: brush.dualAngleSensor,
    dualHardness: brush.dualHardness,
    dualDensity: brush.dualDensity,
    dualSubTips: resolvedDualSubTips,
    dualSubTipImages,
    dualSubTipOrder: brush.dualSubTipOrder,
    dualFlipH: brush.dualFlipH,
    dualFlipV: brush.dualFlipV,
    dualSpray: brush.dualSpray,
    dualIsRibbon: brush.dualIsRibbon,
    dualScale: brush.dualScale,
    dualSurfaceTextureId: brush.dualSurfaceTextureId,
    dualGrainDepth: brush.dualGrainDepth,
    dynamics: brush.dynamics,
    renderMode: brush.renderMode,
    bristle: brush.bristle,
    naturalPaint: brush.naturalPaint,
    impasto: brush.impasto,
    importWarnings: brush.importWarnings,
    useGpu: true,
  };
}
