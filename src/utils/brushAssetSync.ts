/**
 * Content-addressed brush asset synchronization (tip, dualTip, paperTexture, subTips).
 * Strips inline base64 data URLs and DOM HTMLImageElements from STROKE_START, replacing them
 * with 128-bit content hashes and binary BRUSH_ASSET_DATA transfers verified by hash.
 */

import type { BrushSettings, CspSubTip } from '../types/editor';
import type { BrushAssetRefs, SubTipAssetRef } from '../types/multiplayer';

export const MAX_BRUSH_ASSET_BYTES = 2 * 1024 * 1024; // 2 MB per asset ceiling
export const MAX_CACHED_BRUSH_ASSETS = 128;
export const MAX_HASH_BY_DATA_URL_ENTRIES = 64;
export const MAX_SUB_TIPS_PER_BRUSH = 16;

const ALLOWED_MIMES = new Set(['image/png', 'image/webp', 'image/jpeg']);
const HASH_RE = /^[0-9a-f]{32}$/;

export interface BrushAssetRecord {
  hash: string;
  mime: string;
  bytes: Uint8Array;
  image: HTMLImageElement | null;
  objectUrl: string | null;
  dataUrl?: string;
  ready: boolean;
}

const assetByHash = new Map<string, BrushAssetRecord>();
const hashByDataUrl = new Map<string, string>();
const readyListeners = new Map<string, Set<(img: HTMLImageElement) => void>>();
const registeredListeners = new Map<string, Set<(rec: BrushAssetRecord) => void>>();

function getCachedHashByDataUrl(dataUrl: string): string | undefined {
  const hit = hashByDataUrl.get(dataUrl);
  if (hit === undefined) return undefined;
  hashByDataUrl.delete(dataUrl);
  hashByDataUrl.set(dataUrl, hit);
  return hit;
}

function setCachedHashByDataUrl(dataUrl: string, hash: string): void {
  if (hashByDataUrl.has(dataUrl)) {
    hashByDataUrl.delete(dataUrl);
  } else {
    while (hashByDataUrl.size >= MAX_HASH_BY_DATA_URL_ENTRIES) {
      const oldestKey = hashByDataUrl.keys().next().value;
      if (oldestKey === undefined) break;
      hashByDataUrl.delete(oldestKey);
    }
  }
  hashByDataUrl.set(dataUrl, hash);
}

function getCachedAssetByHash(hash: string): BrushAssetRecord | undefined {
  const hit = assetByHash.get(hash);
  if (!hit) return undefined;
  assetByHash.delete(hash);
  assetByHash.set(hash, hit);
  return hit;
}

/**
 * Deterministic, synchronous 128-bit content hash (4 independent mixed FNV-1a/avalanche lanes)
 * encoded as 32 lowercase hex chars. Fast enough for pointerdown without async races.
 */
export function computeBrushAssetHash(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  let h3 = 0x9e3779b9;
  let h4 = 0x85ebca6b;

  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (b ^ (i >>> 8)), 0xc2b2ae35);
    h4 = Math.imul(h4 ^ ((b * 31 + i) & 0xff), 0x27d4eb2f);
  }

  // Mix length and final avalanche
  h1 ^= len;
  h2 ^= len * 3;
  h3 ^= len * 7;
  h4 ^= len * 13;

  const mix32 = (v: number): number => {
    v ^= v >>> 16;
    v = Math.imul(v, 0x85ebca6b);
    v ^= v >>> 13;
    v = Math.imul(v, 0xc2b2ae35);
    v ^= v >>> 16;
    return v >>> 0;
  };

  return (
    mix32(h1 ^ h3).toString(16).padStart(8, '0') +
    mix32(h2 ^ h4).toString(16).padStart(8, '0') +
    mix32(h3 ^ h2).toString(16).padStart(8, '0') +
    mix32(h4 ^ h1).toString(16).padStart(8, '0')
  );
}

export function isValidBrushAssetHash(hash: unknown): hash is string {
  return typeof hash === 'string' && HASH_RE.test(hash);
}

export function isAllowedBrushAssetMime(mime: unknown): mime is string {
  return typeof mime === 'string' && ALLOWED_MIMES.has(mime);
}

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
    if (typeof atob !== 'function') return null;
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function encodeBytesToDataUrl(mime: string, bytes: Uint8Array): string | undefined {
  if (!isAllowedBrushAssetMime(mime) || !bytes || bytes.byteLength === 0) return undefined;
  if (typeof btoa !== 'function') return undefined;
  try {
    const CHUNK = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.byteLength; i += CHUNK) {
      const sub = bytes.subarray(i, Math.min(bytes.byteLength, i + CHUNK));
      let chunkStr = '';
      for (let j = 0; j < sub.length; j++) {
        chunkStr += String.fromCharCode(sub[j]);
      }
      bin += chunkStr;
    }
    return `data:${mime};base64,${btoa(bin)}`;
  } catch {
    return undefined;
  }
}

export function getBrushAssetDataUrl(hash?: string): string | undefined {
  if (!hash || !isValidBrushAssetHash(hash)) return undefined;
  const rec = getCachedAssetByHash(hash);
  if (!rec) return undefined;
  if (!rec.dataUrl) {
    rec.dataUrl = encodeBytesToDataUrl(rec.mime, rec.bytes);
  }
  return rec.dataUrl;
}

function parseImageDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  if (!dataUrl.startsWith('data:')) return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx <= 5) return null;
  const meta = dataUrl.slice(5, commaIdx);
  if (!meta.endsWith(';base64')) return null;
  const mime = meta.slice(0, -7).toLowerCase();
  if (!ALLOWED_MIMES.has(mime)) return null;
  const b64 = dataUrl.slice(commaIdx + 1);
  // Rough pre-check before decoding to avoid allocating huge buffers
  if (b64.length * 0.76 > MAX_BRUSH_ASSET_BYTES + 16) return null;
  const bytes = decodeBase64ToBytes(b64);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_BRUSH_ASSET_BYTES) {
    return null;
  }
  return { mime, bytes };
}

function evictIfNeeded(): void {
  while (assetByHash.size >= MAX_CACHED_BRUSH_ASSETS) {
    const oldestKey = assetByHash.keys().next().value;
    if (!oldestKey) break;
    const evicted = assetByHash.get(oldestKey);
    assetByHash.delete(oldestKey);
    // Drop any dataUrl -> hash mapping pointing at the evicted hash so large base64 keys are freed immediately
    for (const [urlKey, mappedHash] of hashByDataUrl.entries()) {
      if (mappedHash === oldestKey) {
        hashByDataUrl.delete(urlKey);
      }
    }
    readyListeners.delete(oldestKey);
    registeredListeners.delete(oldestKey);
    if (evicted?.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(evicted.objectUrl);
      } catch {
        // ignore revoke errors
      }
    }
  }
}

function notifyAssetRegistered(rec: BrushAssetRecord): void {
  const listeners = registeredListeners.get(rec.hash);
  if (!listeners || listeners.size === 0) return;
  for (const cb of listeners) {
    try {
      cb(rec);
    } catch {
      // isolate callback failures
    }
  }
  registeredListeners.delete(rec.hash);
}

function notifyAssetReady(hash: string, img: HTMLImageElement): void {
  const listeners = readyListeners.get(hash);
  if (!listeners || listeners.size === 0) return;
  for (const cb of listeners) {
    try {
      cb(img);
    } catch {
      // isolate callback failures
    }
  }
  readyListeners.delete(hash);
}

function decodeAssetImage(record: BrushAssetRecord, existingImage?: HTMLImageElement): void {
  if (existingImage && existingImage.complete && (existingImage.naturalWidth || existingImage.width) > 0) {
    record.image = existingImage;
    record.ready = true;
    notifyAssetReady(record.hash, existingImage);
    return;
  }
  if (typeof Image === 'undefined') return;

  const img = new Image();
  img.crossOrigin = 'anonymous';
  const markReady = () => {
    img.onload = null;
    img.onerror = null;
    if ((img.naturalWidth || img.width) > 0) {
      record.image = img;
      record.ready = true;
      notifyAssetReady(record.hash, img);
    }
  };
  const markFailed = () => {
    img.onload = null;
    img.onerror = null;
    if (record.image === img) {
      record.image = null;
    }
    if (record.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(record.objectUrl);
      } catch {
        // ignore revoke errors
      }
      record.objectUrl = null;
    }
  };
  img.onload = markReady;
  img.onerror = markFailed;

  if (
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const blobBytes = new Uint8Array(record.bytes.byteLength);
    blobBytes.set(record.bytes);
    const blob = new Blob([blobBytes], { type: record.mime });
    const objUrl = URL.createObjectURL(blob);
    record.objectUrl = objUrl;
    img.src = objUrl;
  } else {
    return;
  }

  record.image = img;
  if (typeof img.decode === 'function') {
    img.decode().then(markReady).catch(markFailed);
  }
}

function registerLocalDataUrl(
  dataUrl: string | undefined,
  existingImage?: HTMLImageElement
): BrushAssetRecord | null {
  if (!dataUrl) return null;
  const cachedHash = getCachedHashByDataUrl(dataUrl);
  if (cachedHash) {
    const existing = getCachedAssetByHash(cachedHash);
    if (existing) {
      if (!existing.ready && existingImage?.complete && (existingImage.naturalWidth || existingImage.width) > 0) {
        existing.image = existingImage;
        existing.ready = true;
      }
      return existing;
    }
  }

  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed) return null;

  const hash = computeBrushAssetHash(parsed.bytes);
  setCachedHashByDataUrl(dataUrl, hash);

  const existing = getCachedAssetByHash(hash);
  if (existing) return existing;

  evictIfNeeded();
  const record: BrushAssetRecord = {
    hash,
    mime: parsed.mime,
    bytes: parsed.bytes,
    image: null,
    objectUrl: null,
    ready: false,
  };
  assetByHash.set(hash, record);
  decodeAssetImage(record, existingImage);
  return record;
}

/**
 * Strips inline base64 URLs and non-serializable HTMLImageElements from BrushSettings,
 * returning compact hash references and the unique binary asset records for transport.
 */
export function prepareBrushSettingsForWire(bs: BrushSettings): {
  wireSettings: BrushSettings;
  assetRefs?: BrushAssetRefs;
  assets: BrushAssetRecord[];
} {
  const assetsByHash = new Map<string, BrushAssetRecord>();
  const refs: BrushAssetRefs = {};

  const tipRec = registerLocalDataUrl(bs.customTipDataUrl, bs.customTipImage);
  if (tipRec) {
    refs.tipHash = tipRec.hash;
    assetsByHash.set(tipRec.hash, tipRec);
  }

  const dualRec = registerLocalDataUrl(
    bs.dualTipDataUrl || bs.dualBrushConfig?.tipDataUrl,
    bs.dualTipImage || bs.dualBrushConfig?.tipImage
  );
  if (dualRec) {
    refs.dualTipHash = dualRec.hash;
    assetsByHash.set(dualRec.hash, dualRec);
  }

  const paperRec = registerLocalDataUrl(bs.paperTexture, bs.paperTextureImage);
  if (paperRec) {
    refs.paperTextureHash = paperRec.hash;
    assetsByHash.set(paperRec.hash, paperRec);
  }

  const dualPaperRec = registerLocalDataUrl(
    bs.dualBrushConfig?.paperTexture,
    bs.dualBrushConfig?.paperTextureImage
  );
  if (dualPaperRec) {
    refs.dualPaperTextureHash = dualPaperRec.hash;
    assetsByHash.set(dualPaperRec.hash, dualPaperRec);
  }

  if (bs.subTips && bs.subTips.length > 0) {
    const subRefs: SubTipAssetRef[] = [];
    const limit = Math.min(bs.subTips.length, MAX_SUB_TIPS_PER_BRUSH);
    for (let i = 0; i < limit; i++) {
      const st = bs.subTips[i];
      const rec = registerLocalDataUrl(st.dataUrl, bs.subTipImages?.[i]);
      if (rec) {
        subRefs.push({
          hash: rec.hash,
          width: st.width,
          height: st.height,
          isColor: st.isColor,
          ...(st.isDualToneTip ? { isDualToneTip: true } : {}),
        });
        assetsByHash.set(rec.hash, rec);
      }
    }
    if (subRefs.length > 0) {
      refs.subTipHashes = subRefs;
    }
  }

  const dualSubTipSource = bs.dualSubTips || bs.dualBrushConfig?.subTips;
  const dualSubImgSource = bs.dualSubTipImages || bs.dualBrushConfig?.subTipImages;
  if (dualSubTipSource && dualSubTipSource.length > 0) {
    const dualSubRefs: SubTipAssetRef[] = [];
    const limit = Math.min(dualSubTipSource.length, MAX_SUB_TIPS_PER_BRUSH);
    for (let i = 0; i < limit; i++) {
      const st = dualSubTipSource[i];
      const rec = registerLocalDataUrl(st.dataUrl, dualSubImgSource?.[i]);
      if (rec) {
        dualSubRefs.push({
          hash: rec.hash,
          width: st.width,
          height: st.height,
          isColor: st.isColor,
          ...(st.isDualToneTip ? { isDualToneTip: true } : {}),
        });
        assetsByHash.set(rec.hash, rec);
      }
    }
    if (dualSubRefs.length > 0) {
      refs.dualSubTipHashes = dualSubRefs;
    }
  }

  const {
    customTipDataUrl: _tipUrl,
    customTipImage: _tipImg,
    dualTipDataUrl: _dualUrl,
    dualTipImage: _dualImg,
    dualSubTips: _dualSubTips,
    dualSubTipImages: _dualSubImgs,
    dualBrushConfig: rawDualCfg,
    paperTexture: _paperUrl,
    paperTextureImage: _paperImg,
    subTips: _subTips,
    subTipImages: _subImgs,
    ...clean
  } = bs;

  if (rawDualCfg) {
    const {
      tipDataUrl: _dUrl,
      tipImage: _dImg,
      subTips: _dSubTips,
      subTipImages: _dSubImgs,
      paperTexture: _dPaperUrl,
      paperTextureImage: _dPaperImg,
      ...cleanDualCfg
    } = rawDualCfg;
    (clean as BrushSettings).dualBrushConfig = cleanDualCfg;
  }

  const hasRefs = Boolean(
    refs.tipHash ||
      refs.dualTipHash ||
      refs.paperTextureHash ||
      refs.dualPaperTextureHash ||
      refs.subTipHashes?.length ||
      refs.dualSubTipHashes?.length
  );

  return {
    wireSettings: clean as BrushSettings,
    assetRefs: hasRefs ? refs : undefined,
    assets: Array.from(assetsByHash.values()),
  };
}

/**
 * Verifies hash integrity and registers a binary brush asset received from a remote peer.
 */
export function registerRemoteBrushAsset(
  hash: string,
  mime: string,
  bytes: Uint8Array
): boolean {
  if (!isValidBrushAssetHash(hash)) return false;
  if (!isAllowedBrushAssetMime(mime)) return false;
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_BRUSH_ASSET_BYTES) {
    return false;
  }

  const actualHash = computeBrushAssetHash(bytes);
  if (actualHash !== hash) {
    return false;
  }

  const existing = getCachedAssetByHash(hash);
  if (existing) {
    if (!existing.ready && !existing.image) {
      decodeAssetImage(existing);
    }
    return true;
  }

  evictIfNeeded();
  const ownedBytes = new Uint8Array(bytes.byteLength);
  ownedBytes.set(bytes);

  const record: BrushAssetRecord = {
    hash,
    mime,
    bytes: ownedBytes,
    image: null,
    objectUrl: null,
    ready: false,
  };
  assetByHash.set(hash, record);
  notifyAssetRegistered(record);
  decodeAssetImage(record);
  return true;
}

export function onBrushAssetRegistered(
  hash: string,
  cb: (rec: BrushAssetRecord) => void
): () => void {
  if (!isValidBrushAssetHash(hash)) return () => {};
  const existing = assetByHash.get(hash);
  if (existing) {
    cb(existing);
    return () => {};
  }
  let set = registeredListeners.get(hash);
  if (!set) {
    set = new Set();
    registeredListeners.set(hash, set);
  }
  set.add(cb);
  return () => {
    set?.delete(cb);
    if (set && set.size === 0) {
      registeredListeners.delete(hash);
    }
  };
}

export function getBrushAssetRecord(hash: string): BrushAssetRecord | null {
  if (!isValidBrushAssetHash(hash)) return null;
  return getCachedAssetByHash(hash) ?? null;
}

export function getReadyBrushAssetImage(hash?: string): HTMLImageElement | null {
  if (!hash || !isValidBrushAssetHash(hash)) return null;
  const rec = getCachedAssetByHash(hash);
  if (!rec || !rec.ready || !rec.image) return null;
  return rec.image;
}

export function onBrushAssetReady(
  hash: string,
  cb: (img: HTMLImageElement) => void
): () => void {
  if (!isValidBrushAssetHash(hash)) return () => {};
  const existing = assetByHash.get(hash);
  if (existing?.ready && existing.image) {
    cb(existing.image);
    return () => {};
  }
  let set = readyListeners.get(hash);
  if (!set) {
    set = new Set();
    readyListeners.set(hash, set);
  }
  set.add(cb);
  return () => {
    set?.delete(cb);
    if (set && set.size === 0) {
      readyListeners.delete(hash);
    }
  };
}

/**
 * Hydrates a remote BrushSettings object with decoded HTMLImageElements from the hash cache.
 * Returns lists of missing hashes (need BRUSH_ASSET_REQUEST) and pending hashes (still decoding).
 */
export function hydrateBrushSettingsFromHashes(
  bs: BrushSettings,
  refs?: BrushAssetRefs
): {
  hydrated: BrushSettings;
  missingHashes: string[];
  pendingHashes: string[];
} {
  if (!refs) {
    return { hydrated: bs, missingHashes: [], pendingHashes: [] };
  }

  const missingSet = new Set<string>();
  const pendingSet = new Set<string>();
  const hydrated: BrushSettings = { ...bs };

  const resolveHash = (hash?: string): HTMLImageElement | undefined => {
    if (!hash || !isValidBrushAssetHash(hash)) return undefined;
    const rec = getCachedAssetByHash(hash);
    if (!rec) {
      missingSet.add(hash);
      return undefined;
    }
    if (!rec.ready || !rec.image) {
      pendingSet.add(hash);
      return undefined;
    }
    return rec.image;
  };

  if (refs.tipHash) {
    hydrated.customTipImage = resolveHash(refs.tipHash);
  }
  if (refs.dualTipHash) {
    hydrated.dualTipImage = resolveHash(refs.dualTipHash);
  }
  if (refs.paperTextureHash) {
    hydrated.paperTextureImage = resolveHash(refs.paperTextureHash);
  }
  if (refs.dualPaperTextureHash && hydrated.dualBrushConfig) {
    hydrated.dualBrushConfig = {
      ...hydrated.dualBrushConfig,
      paperTextureImage: resolveHash(refs.dualPaperTextureHash),
    };
  }
  if (refs.subTipHashes && refs.subTipHashes.length > 0) {
    const subImages: HTMLImageElement[] = [];
    const subTips: CspSubTip[] = [];
    let allReady = true;
    for (const ref of refs.subTipHashes) {
      const img = resolveHash(ref.hash);
      if (!img) {
        allReady = false;
      } else {
        subImages.push(img);
        subTips.push({
          dataUrl: '',
          width: ref.width,
          height: ref.height,
          isColor: ref.isColor,
          ...(ref.isDualToneTip ? { isDualToneTip: true } : {}),
        });
      }
    }
    if (allReady && subImages.length > 0) {
      hydrated.subTipImages = subImages;
      hydrated.subTips = subTips;
    }
  }

  if (refs.dualSubTipHashes && refs.dualSubTipHashes.length > 0) {
    const dualSubImages: HTMLImageElement[] = [];
    const dualSubTips: CspSubTip[] = [];
    let allReady = true;
    for (const ref of refs.dualSubTipHashes) {
      const img = resolveHash(ref.hash);
      if (!img) {
        allReady = false;
      } else {
        dualSubImages.push(img);
        dualSubTips.push({
          dataUrl: '',
          width: ref.width,
          height: ref.height,
          isColor: ref.isColor,
          ...(ref.isDualToneTip ? { isDualToneTip: true } : {}),
        });
      }
    }
    if (allReady && dualSubImages.length > 0) {
      hydrated.dualSubTipImages = dualSubImages;
      hydrated.dualSubTips = dualSubTips;
      if (hydrated.dualBrushConfig) {
        hydrated.dualBrushConfig = {
          ...hydrated.dualBrushConfig,
          subTipImages: dualSubImages,
          subTips: dualSubTips,
        };
      }
    }
  }

  if (hydrated.dualBrushConfig && hydrated.dualTipImage) {
    hydrated.dualBrushConfig = {
      ...hydrated.dualBrushConfig,
      tipImage: hydrated.dualTipImage,
    };
  }

  return {
    hydrated,
    missingHashes: Array.from(missingSet),
    pendingHashes: Array.from(pendingSet),
  };
}

/**
 * Hydrates a remote BrushSettings object for local interactive painting & saving
 * ("Grab an Artist's Brush"): restores BOTH decoded HTMLImageElements AND base64 data URLs
 * so local drawing, cursor outline generation, Brush Studio preview, outgoing STROKE_START,
 * and optional IndexedDB saving all work seamlessly.
 */
export function hydrateBrushSettingsForLocalUse(
  bs: BrushSettings,
  refs?: BrushAssetRefs
): {
  hydrated: BrushSettings;
  missingHashes: string[];
  pendingHashes: string[];
} {
  const base = hydrateBrushSettingsFromHashes(bs, refs);
  if (!refs) return base;

  const hydrated: BrushSettings = { ...base.hydrated };

  if (refs.tipHash) {
    const tipUrl = getBrushAssetDataUrl(refs.tipHash);
    if (tipUrl) hydrated.customTipDataUrl = tipUrl;
  }
  if (refs.dualTipHash) {
    const dualUrl = getBrushAssetDataUrl(refs.dualTipHash);
    if (dualUrl) {
      hydrated.dualTipDataUrl = dualUrl;
      if (hydrated.dualBrushConfig) {
        hydrated.dualBrushConfig = {
          ...hydrated.dualBrushConfig,
          tipDataUrl: dualUrl,
          tipImage: hydrated.dualTipImage ?? hydrated.dualBrushConfig.tipImage,
        };
      }
    }
  }
  if (refs.paperTextureHash) {
    const paperUrl = getBrushAssetDataUrl(refs.paperTextureHash);
    if (paperUrl) hydrated.paperTexture = paperUrl;
  }
  if (refs.dualPaperTextureHash && hydrated.dualBrushConfig) {
    const dualPaperUrl = getBrushAssetDataUrl(refs.dualPaperTextureHash);
    if (dualPaperUrl) {
      hydrated.dualBrushConfig = { ...hydrated.dualBrushConfig, paperTexture: dualPaperUrl };
    }
  }

  if (refs.subTipHashes && refs.subTipHashes.length > 0) {
    const resolvedSubTips: CspSubTip[] = [];
    let allPresent = true;
    for (const ref of refs.subTipHashes) {
      const url = getBrushAssetDataUrl(ref.hash);
      if (!url) {
        allPresent = false;
      } else {
        resolvedSubTips.push({
          dataUrl: url,
          width: ref.width,
          height: ref.height,
          isColor: ref.isColor,
          ...(ref.isDualToneTip ? { isDualToneTip: true } : {}),
        });
      }
    }
    if (allPresent && resolvedSubTips.length > 0) {
      hydrated.subTips = resolvedSubTips;
    }
  }

  if (refs.dualSubTipHashes && refs.dualSubTipHashes.length > 0) {
    const resolvedDualSubTips: CspSubTip[] = [];
    let allPresent = true;
    for (const ref of refs.dualSubTipHashes) {
      const url = getBrushAssetDataUrl(ref.hash);
      if (!url) {
        allPresent = false;
      } else {
        resolvedDualSubTips.push({
          dataUrl: url,
          width: ref.width,
          height: ref.height,
          isColor: ref.isColor,
          ...(ref.isDualToneTip ? { isDualToneTip: true } : {}),
        });
      }
    }
    if (allPresent && resolvedDualSubTips.length > 0) {
      hydrated.dualSubTips = resolvedDualSubTips;
      if (hydrated.dualBrushConfig) {
        hydrated.dualBrushConfig = {
          ...hydrated.dualBrushConfig,
          subTips: resolvedDualSubTips,
          subTipImages: hydrated.dualSubTipImages ?? hydrated.dualBrushConfig.subTipImages,
        };
      }
    }
  }

  return {
    hydrated,
    missingHashes: base.missingHashes,
    pendingHashes: base.pendingHashes,
  };
}

function sanitizeSubTipHashList(rawList: unknown): SubTipAssetRef[] | undefined {
  if (!Array.isArray(rawList)) return undefined;
  const list: SubTipAssetRef[] = [];
  const limit = Math.min(rawList.length, MAX_SUB_TIPS_PER_BRUSH);
  for (let i = 0; i < limit; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || !isValidBrushAssetHash(item.hash)) continue;
    const w = Number.isFinite(item.width) ? Math.max(1, Math.min(2048, Math.round(item.width))) : 64;
    const h = Number.isFinite(item.height) ? Math.max(1, Math.min(2048, Math.round(item.height))) : 64;
    list.push({
      hash: item.hash,
      width: w,
      height: h,
      isColor: Boolean(item.isColor),
      ...(item.isDualToneTip ? { isDualToneTip: true } : {}),
    });
  }
  return list.length > 0 ? list : undefined;
}

export function sanitizeBrushAssetRefs(raw: unknown): BrushAssetRefs | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as BrushAssetRefs;
  const out: BrushAssetRefs = {};
  if (isValidBrushAssetHash(r.tipHash)) out.tipHash = r.tipHash;
  if (isValidBrushAssetHash(r.dualTipHash)) out.dualTipHash = r.dualTipHash;
  if (isValidBrushAssetHash(r.paperTextureHash)) out.paperTextureHash = r.paperTextureHash;
  if (isValidBrushAssetHash(r.dualPaperTextureHash)) {
    out.dualPaperTextureHash = r.dualPaperTextureHash;
  }
  const subTips = sanitizeSubTipHashList(r.subTipHashes);
  if (subTips) out.subTipHashes = subTips;
  const dualSubTips = sanitizeSubTipHashList(r.dualSubTipHashes);
  if (dualSubTips) out.dualSubTipHashes = dualSubTips;
  return out.tipHash ||
    out.dualTipHash ||
    out.paperTextureHash ||
    out.dualPaperTextureHash ||
    out.subTipHashes ||
    out.dualSubTipHashes
    ? out
    : undefined;
}

export function resetBrushAssetCache(): void {
  for (const rec of assetByHash.values()) {
    if (rec.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(rec.objectUrl);
      } catch {
        // ignore
      }
    }
  }
  assetByHash.clear();
  hashByDataUrl.clear();
  readyListeners.clear();
  registeredListeners.clear();
}

// --- Content-Addressed BrushSettings Profile Caching Helpers ---

const profileTextEncoder = new TextEncoder();

export interface BrushProfileDynamicOverrides {
  color: string;
  size: number;
  opacity: number;
}

export interface CanonicalBrushProfile {
  /** Base BrushSettings with DOM/base64 fields stripped and dynamic color/size/opacity normalized. */
  baseSettings: BrushSettings;
  assetRefs?: BrushAssetRefs;
}

/**
 * Produces a deterministic canonical JSON string with sorted object keys so identical
 * brush configurations always yield the exact same 128-bit profile hash across peers & servers.
 */
function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts.push(item === undefined ? 'null' : canonicalJsonStringify(item));
    }
    return `[${parts.join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = obj[k];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJsonStringify(v)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * Sanitizes and normalizes a BrushSettings object into a canonical base profile
 * (independent of dynamic `color`, `size`, and `opacity` which travel cheaply in slim STROKE_START).
 */
export function canonicalizeBrushProfileSettings(raw: BrushSettings): BrushSettings {
  const flow = Number.isFinite(raw.flow) ? Math.max(0.01, Math.min(1, raw.flow)) : 1;
  const spacing = Number.isFinite(raw.spacing) ? Math.max(0.01, Math.min(2, raw.spacing)) : 0.1;
  const dynamics = raw.dynamics
    ? {
        ...raw.dynamics,
        count: Number.isFinite(raw.dynamics.count)
          ? Math.max(1, Math.min(16, Math.round(raw.dynamics.count)))
          : 1,
      }
    : undefined;
  const spray = raw.spray
    ? {
        ...raw.spray,
        density: Number.isFinite(raw.spray.density)
          ? Math.max(1, Math.min(64, Math.round(raw.spray.density)))
          : 12,
        size: Number.isFinite(raw.spray.size)
          ? Math.max(1, Math.min(200, raw.spray.size))
          : 3,
      }
    : undefined;

  const {
    customTipDataUrl: _tipUrl,
    customTipImage: _tipImg,
    dualTipDataUrl: _dualUrl,
    dualTipImage: _dualImg,
    dualSubTips: _dualSubTips,
    dualSubTipImages: _dualSubImgs,
    dualBrushConfig: rawDualCfg,
    paperTexture: _paperUrl,
    paperTextureImage: _paperImg,
    subTips: _subTips,
    subTipImages: _subImgs,
    color: _color,
    size: _size,
    opacity: _opacity,
    ...rest
  } = raw;

  let cleanDualCfg: BrushSettings['dualBrushConfig'] = undefined;
  if (rawDualCfg && typeof rawDualCfg === 'object') {
    const {
      tipDataUrl: _dUrl,
      tipImage: _dImg,
      subTips: _dSubTips,
      subTipImages: _dSubImgs,
      paperTexture: _dPaperUrl,
      paperTextureImage: _dPaperImg,
      ...restDual
    } = rawDualCfg;
    cleanDualCfg = restDual;
  }

  return {
    ...rest,
    ...(cleanDualCfg ? { dualBrushConfig: cleanDualCfg } : {}),
    color: '#000000',
    size: 10,
    opacity: 1,
    flow,
    spacing,
    ...(dynamics ? { dynamics } : {}),
    ...(spray ? { spray } : {}),
  } as BrushSettings;
}

/**
 * Computes a fast deterministic 128-bit hex hash (32 lowercase hex chars) for a
 * brush configuration `{ wireSettings, assetRefs }`, normalized over dynamic color/size/opacity.
 */
export function computeBrushProfileHash(
  wireSettings: BrushSettings,
  assetRefs?: BrushAssetRefs
): { hash: string; canonicalProfile: CanonicalBrushProfile; canonicalJson: string } {
  const baseSettings = canonicalizeBrushProfileSettings(wireSettings);
  const cleanRefs = sanitizeBrushAssetRefs(assetRefs);
  const payloadObj = cleanRefs
    ? { settings: baseSettings, assetRefs: cleanRefs }
    : { settings: baseSettings };
  const canonicalJson = canonicalJsonStringify(payloadObj);
  const hash = computeBrushAssetHash(profileTextEncoder.encode(canonicalJson));
  return {
    hash,
    canonicalProfile: {
      baseSettings,
      ...(cleanRefs ? { assetRefs: cleanRefs } : {}),
    },
    canonicalJson,
  };
}

/**
 * Reconstructs a full BrushSettings by applying slim STROKE_START dynamic overrides
 * (`color`, `size`, `opacity`) onto a cached canonical base profile.
 */
export function applyBrushProfileOverrides(
  baseSettings: BrushSettings,
  overrides: BrushProfileDynamicOverrides
): BrushSettings {
  return {
    ...baseSettings,
    color: overrides.color,
    size: Number.isFinite(overrides.size) ? Math.max(0.5, Math.min(2000, overrides.size)) : 8,
    opacity: Number.isFinite(overrides.opacity)
      ? Math.max(0, Math.min(1, overrides.opacity))
      : 1,
  };
}
