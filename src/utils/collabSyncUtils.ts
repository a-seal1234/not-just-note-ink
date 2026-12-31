import {
  ALL_BLEND_MODES,
  AdjustmentLayerData,
  AnimationTimeline,
  BlendMode,
  CanvasDimensions,
  ComicFrame,
  ExpressionColor,
  LayerItem,
  LayerStyles,
  LayerType,
  TextLayerData,
  VectorStroke,
  hasTileBackedLayer,
} from '../types/editor';
import { isAdjustmentType } from './adjustmentTypes';
import {
  LayerClearableField,
  WireLayerItem,
} from '../types/multiplayer';
import { PerspectiveRuler, StraightRuler, VanishingPoint } from '../types/perspective';
import { AnchorPosition, ResizeCanvasOptions } from '../types/settings';
import { sanitizeAudioClips } from './animationAudioClips';
import { sanitizeAnimationCamera } from './animationCamera';
import { sanitizeLayerMotions } from './layerMotion';
import { sanitizeLayerSymbols } from './layerSymbols';
import { normalizeLayerColorLabel } from './layerOrganization';
import {
  MAX_TONE_FREQUENCY,
  isToneDotShape,
  normalizeToneAngle,
  sanitizeTonePosterize,
} from './toneCatalog';

export const MAX_SYNC_LAYERS = 512;
export const MAX_SYNC_VECTOR_STROKES = 20000;
export const MAX_SYNC_COMIC_FRAMES = 256;
export const MAX_SYNC_CANVAS_DIM = 20000; // = MAX_CANVAS_DIM; keep in sync with src-tauri server.rs
import { sanitizeCelTracks } from './animationTracks';

export const MAX_SYNC_ANIM_FRAMES = 10000;

const ALLOWED_LAYER_TYPES = new Set<LayerType>([
  'raster',
  'folder',
  'frame-folder',
  'vector',
  'frame',
  'adjustment',
  'text',
]);

const ALLOWED_BLEND_MODES = new Set<BlendMode>(ALL_BLEND_MODES);

const ALLOWED_EXPRESSION_COLORS = new Set<ExpressionColor>(['color', 'gray', 'monochrome']);
const ALLOWED_ANCHORS = new Set<AnchorPosition>([
  'top-left',
  'top',
  'top-right',
  'left',
  'center',
  'right',
  'bottom-left',
  'bottom',
  'bottom-right',
]);

const CLEARABLE_FIELDS_SET = new Set<LayerClearableField>([
  'alphaLocked',
  'clipped',
  'isReference',
  'colorLabel',
  'isToneLayer',
  'toneEnabled',
  'toneFrequency',
  'toneAngle',
  'toneDotShape',
  'toneDensity',
  'toneDensityType',
  'toneNoiseSize',
  'toneNoiseFactor',
  'toneOffsetX',
  'toneOffsetY',
  'toneTextureId',
  'toneTextureScale',
  'toneTextureMix',
  'toneTextureInvert',
  'toneReflectOpacity',
  'toneWhite',
  'tonePosterize',
  'layerColorEnabled',
  'layerColor',
  'layerSubColor',
  'expressionColor',
  'monoThreshold',
  'monoExpressBlack',
  'monoExpressWhite',
  'maskEnabled',
  'maskLinked',
  'maskVersion',
  'hasMask',
  'adjustmentData',
  'styles',
  'vectorStrokes',
  'comicFrames',
  'textData',
  'ownerPeerId',
  'ownerPeerName',
  'reservedByPeerId',
  'reservedByPeerName',
]);

/** Keys compared when detecting semantic layer mutations (excludes transient UI/DOM fields). */
const SYNCED_LAYER_KEYS: ReadonlyArray<keyof WireLayerItem> = [
  'name',
  'type',
  'visible',
  'opacity',
  'blendMode',
  'locked',
  'alphaLocked',
  'clipped',
  'parentId',
  'isReference',
  'colorLabel',
  'isToneLayer',
  'toneEnabled',
  'toneFrequency',
  'toneAngle',
  'toneDotShape',
  'toneDensity',
  'toneDensityType',
  'toneNoiseSize',
  'toneNoiseFactor',
  'toneOffsetX',
  'toneOffsetY',
  'toneTextureId',
  'toneTextureScale',
  'toneTextureMix',
  'toneTextureInvert',
  'toneReflectOpacity',
  'toneWhite',
  'tonePosterize',
  'layerColorEnabled',
  'layerColor',
  'layerSubColor',
  'expressionColor',
  'monoThreshold',
  'monoExpressBlack',
  'monoExpressWhite',
  'maskEnabled',
  'maskLinked',
  'hasMask',
  'adjustmentData',
  'styles',
  'vectorStrokes',
  'comicFrames',
  'textData',
  'ownerPeerId',
  'ownerPeerName',
  'reservedByPeerId',
  'reservedByPeerName',
];

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function clampFinite(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function safeString(val: unknown, maxLen: number, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  return val.length > maxLen ? val.slice(0, maxLen) : val;
}

/** Strips prototype-pollution keys and enforces max recursion depth. */
function cloneSafeJson<T>(val: unknown, depth = 0): T | undefined {
  if (depth > 12) return undefined;
  if (val === null || typeof val === 'boolean') return val as T;
  if (typeof val === 'number') return (Number.isFinite(val) ? val : 0) as T;
  if (typeof val === 'string') return (val.length > 65536 ? val.slice(0, 65536) : val) as T;
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (let i = 0; i < val.length; i++) {
      out.push(cloneSafeJson(val[i], depth + 1));
    }
    return out as T;
  }
  if (typeof val === 'object') {
    const src = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const v = cloneSafeJson(src[k], depth + 1);
      if (v !== undefined) out[k] = v;
    }
    return out as T;
  }
  return undefined;
}

export function deepEqualWireValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualWireValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);

  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (objA[k] === undefined) continue;
    countA++;
    if (!deepEqualWireValue(objA[k], objB[k])) return false;
  }
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (objB[keysB[i]] !== undefined) countB++;
  }
  return countA === countB;
}

/**
 * Strips DOM/UI fields (`maskCanvas`, `thumbnailUrl`, `maskThumbnailUrl`, `collapsed`, `maskVersion`)
 * to produce a clean canonical wire layer object.
 */
export function serializeLayerForWire(layer: LayerItem): WireLayerItem {
  const {
    maskCanvas,
    thumbnailUrl: _thumb,
    maskThumbnailUrl: _mThumb,
    collapsed: _collapsed,
    maskVersion: _mVer,
    ...rest
  } = layer;

  const wire: WireLayerItem = {
    ...rest,
    hasMask: Boolean(maskCanvas || (layer as WireLayerItem).hasMask),
  };

  if (!wire.hasMask) {
    delete wire.hasMask;
  }
  return wire;
}

export function sanitizeWireLayer(raw: unknown): WireLayerItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const id = safeString(src.id, 256).trim();
  if (!id) return null;

  const type: LayerType = ALLOWED_LAYER_TYPES.has(src.type as LayerType)
    ? (src.type as LayerType)
    : 'raster';
  const blendMode: BlendMode = ALLOWED_BLEND_MODES.has(src.blendMode as BlendMode)
    ? (src.blendMode as BlendMode)
    : type === 'folder'
      ? 'pass-through'
      : 'normal';

  const parentId =
    src.parentId === null || src.parentId === undefined
      ? null
      : safeString(src.parentId, 256) || null;

  const base: WireLayerItem = {
    id,
    name: safeString(src.name, 256, 'Layer'),
    type,
    visible: src.visible !== false,
    opacity: clampFinite(src.opacity, 0, 1, 1),
    blendMode,
    locked: Boolean(src.locked),
    parentId: parentId === id ? null : parentId,
  };

  const patch = sanitizeWireLayerPatch(src);
  return { ...base, ...patch, id, type, blendMode, parentId: base.parentId };
}

export function sanitizeWireLayerPatch(raw: unknown): Partial<WireLayerItem> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: Partial<WireLayerItem> = {};

  if (typeof src.name === 'string') out.name = safeString(src.name, 256);
  if (ALLOWED_LAYER_TYPES.has(src.type as LayerType)) out.type = src.type as LayerType;
  if (typeof src.visible === 'boolean') out.visible = src.visible;
  if (typeof src.opacity === 'number' && Number.isFinite(src.opacity)) {
    out.opacity = clampFinite(src.opacity, 0, 1, 1);
  }
  if (ALLOWED_BLEND_MODES.has(src.blendMode as BlendMode)) {
    out.blendMode = src.blendMode as BlendMode;
  }
  if (typeof src.locked === 'boolean') out.locked = src.locked;
  if (typeof src.alphaLocked === 'boolean') out.alphaLocked = src.alphaLocked;
  if (typeof src.clipped === 'boolean') out.clipped = src.clipped;
  if (src.parentId === null || typeof src.parentId === 'string') {
    out.parentId = src.parentId === null ? null : safeString(src.parentId, 256) || null;
  }
  if (typeof src.isReference === 'boolean') out.isReference = src.isReference;
  if (typeof src.colorLabel === 'string') {
    const normalizedLabel = normalizeLayerColorLabel(src.colorLabel);
    if (normalizedLabel) out.colorLabel = normalizedLabel;
  }

  // Screentone
  if (typeof src.isToneLayer === 'boolean') out.isToneLayer = src.isToneLayer;
  if (typeof src.toneEnabled === 'boolean') out.toneEnabled = src.toneEnabled;
  if (typeof src.toneFrequency === 'number' && Number.isFinite(src.toneFrequency)) {
    out.toneFrequency = clampFinite(src.toneFrequency, 1, MAX_TONE_FREQUENCY, 60);
  }
  if (typeof src.toneAngle === 'number' && Number.isFinite(src.toneAngle)) {
    out.toneAngle = normalizeToneAngle(src.toneAngle);
  }
  if (isToneDotShape(src.toneDotShape)) {
    out.toneDotShape = src.toneDotShape;
  }
  if (typeof src.toneDensity === 'number' && Number.isFinite(src.toneDensity)) {
    out.toneDensity = Math.round(clampFinite(src.toneDensity, 1, 100, 40));
  }
  if (src.toneDensityType === 'specified' || src.toneDensityType === 'image') {
    out.toneDensityType = src.toneDensityType;
  }
  if (typeof src.toneNoiseSize === 'number' && Number.isFinite(src.toneNoiseSize)) {
    out.toneNoiseSize = clampFinite(src.toneNoiseSize, 0.5, 32, 2);
  }
  if (typeof src.toneNoiseFactor === 'number' && Number.isFinite(src.toneNoiseFactor)) {
    out.toneNoiseFactor = Math.round(clampFinite(src.toneNoiseFactor, 0, 100, 30));
  }
  if (typeof src.toneOffsetX === 'number' && Number.isFinite(src.toneOffsetX)) {
    out.toneOffsetX = Math.round(clampFinite(src.toneOffsetX, -100000, 100000, 0));
  }
  if (typeof src.toneOffsetY === 'number' && Number.isFinite(src.toneOffsetY)) {
    out.toneOffsetY = Math.round(clampFinite(src.toneOffsetY, -100000, 100000, 0));
  }
  if (typeof src.toneTextureId === 'string' && /^(paper|tone|user):[a-z0-9-]{1,64}$/i.test(src.toneTextureId)) {
    out.toneTextureId = src.toneTextureId;
  }
  if (typeof src.toneTextureScale === 'number' && Number.isFinite(src.toneTextureScale)) {
    out.toneTextureScale = Math.round(clampFinite(src.toneTextureScale, 10, 800, 100));
  }
  if (typeof src.toneTextureMix === 'number' && Number.isFinite(src.toneTextureMix)) {
    out.toneTextureMix = Math.round(clampFinite(src.toneTextureMix, 0, 100, 0));
  }
  if (typeof src.toneTextureInvert === 'boolean') out.toneTextureInvert = src.toneTextureInvert;
  if (typeof src.toneReflectOpacity === 'boolean') out.toneReflectOpacity = src.toneReflectOpacity;
  if (typeof src.toneWhite === 'boolean') out.toneWhite = src.toneWhite;
  if (Array.isArray(src.tonePosterize)) out.tonePosterize = sanitizeTonePosterize(src.tonePosterize);

  // Layer Color Tint
  if (typeof src.layerColorEnabled === 'boolean') out.layerColorEnabled = src.layerColorEnabled;
  if (typeof src.layerColor === 'string') out.layerColor = safeString(src.layerColor, 64);
  if (typeof src.layerSubColor === 'string') out.layerSubColor = safeString(src.layerSubColor, 64);

  // Expression Color
  if (ALLOWED_EXPRESSION_COLORS.has(src.expressionColor as ExpressionColor)) {
    out.expressionColor = src.expressionColor as ExpressionColor;
  }
  if (typeof src.monoThreshold === 'number' && Number.isFinite(src.monoThreshold)) {
    out.monoThreshold = Math.round(clampFinite(src.monoThreshold, 1, 255, 128));
  }
  if (typeof src.monoExpressBlack === 'boolean') out.monoExpressBlack = src.monoExpressBlack;
  if (typeof src.monoExpressWhite === 'boolean') out.monoExpressWhite = src.monoExpressWhite;

  // Layer Mask flags
  if (typeof src.maskEnabled === 'boolean') out.maskEnabled = src.maskEnabled;
  if (typeof src.maskLinked === 'boolean') out.maskLinked = src.maskLinked;
  if (typeof src.hasMask === 'boolean') out.hasMask = src.hasMask;

  // Structured non-destructive data (prototype-safe deep clone + caps)
  if (src.adjustmentData && typeof src.adjustmentData === 'object') {
    const safeAdj = cloneSafeJson<AdjustmentLayerData>(src.adjustmentData);
    if (safeAdj && isAdjustmentType(safeAdj.type)) {
      out.adjustmentData = safeAdj;
    }
  }
  if (src.styles && typeof src.styles === 'object') {
    const safeStyles = cloneSafeJson<LayerStyles>(src.styles);
    if (safeStyles) out.styles = safeStyles;
  }
  // BUG #8: the server v2 wire format carries `vectorStrokes` as an OBJECT
  // ({nextVecNum, strokes, order, history}); late joiners / resync peers must
  // not drop it just because it isn't an array. Accept both forms.
  if (Array.isArray(src.vectorStrokes) && src.vectorStrokes.length <= MAX_SYNC_VECTOR_STROKES) {
    const safeStrokes = cloneSafeJson<VectorStroke[]>(src.vectorStrokes);
    if (safeStrokes) out.vectorStrokes = safeStrokes;
  } else if (src.vectorStrokes && typeof src.vectorStrokes === 'object') {
    const safeVecState = cloneSafeJson<unknown>(src.vectorStrokes);
    if (safeVecState) {
      (out as Record<string, unknown>).vectorStrokes = safeVecState;
    }
  }
  if (Array.isArray(src.comicFrames) && src.comicFrames.length <= MAX_SYNC_COMIC_FRAMES) {
    const safeFrames = cloneSafeJson<ComicFrame[]>(src.comicFrames);
    if (safeFrames) out.comicFrames = safeFrames;
  }
  if (src.textData && typeof src.textData === 'object') {
    const safeText = cloneSafeJson<TextLayerData>(src.textData);
    if (safeText && typeof safeText.text === 'string') out.textData = safeText;
  }
  if (typeof src.ownerPeerId === 'string' || typeof src.ownerPeerId === 'number') {
    out.ownerPeerId =
      typeof src.ownerPeerId === 'string' ? safeString(src.ownerPeerId, 128) : src.ownerPeerId;
  }
  if (typeof src.ownerPeerName === 'string') {
    out.ownerPeerName = safeString(src.ownerPeerName, 64);
  }
  if (typeof src.reservedByPeerId === 'string' || typeof src.reservedByPeerId === 'number') {
    out.reservedByPeerId =
      typeof src.reservedByPeerId === 'string'
        ? safeString(src.reservedByPeerId, 128)
        : src.reservedByPeerId;
  }
  if (typeof src.reservedByPeerName === 'string') {
    out.reservedByPeerName = safeString(src.reservedByPeerName, 64);
  }

  return out;
}

export function sanitizeClearedFields(raw: unknown): LayerClearableField[] {
  if (!Array.isArray(raw)) return [];
  const out: LayerClearableField[] = [];
  for (let i = 0; i < raw.length && out.length < 64; i++) {
    const f = raw[i];
    if (typeof f === 'string' && CLEARABLE_FIELDS_SET.has(f as LayerClearableField)) {
      out.push(f as LayerClearableField);
    }
  }
  return out;
}

export function sanitizeWireLayerTree(raw: unknown): WireLayerItem[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SYNC_LAYERS) return null;
  const out: WireLayerItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = sanitizeWireLayer(raw[i]);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  if (out.length === 0) return null;

  // Break invalid parent references & cycles
  const byId = new Map(out.map((l) => [l.id, l]));
  for (const layer of out) {
    if (!layer.parentId) continue;
    if (!byId.has(layer.parentId)) {
      layer.parentId = null;
      continue;
    }
    const visited = new Set<string>([layer.id]);
    let curr: WireLayerItem | undefined = byId.get(layer.parentId);
    while (curr) {
      if (visited.has(curr.id)) {
        layer.parentId = null;
        break;
      }
      visited.add(curr.id);
      curr = curr.parentId ? byId.get(curr.parentId) : undefined;
    }
  }
  return out;
}

export function sanitizePerspectiveRuler(raw: unknown): PerspectiveRuler | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.type !== '1-point' && r.type !== '2-point' && r.type !== '3-point') return undefined;
  if (!Array.isArray(r.vps) || r.vps.length === 0 || r.vps.length > 3) return undefined;

  const vps: VanishingPoint[] = [];
  for (let i = 0; i < r.vps.length; i++) {
    const vp = r.vps[i] as Record<string, unknown>;
    if (!vp || typeof vp !== 'object') return undefined;
    if (vp.id !== 'vp1' && vp.id !== 'vp2' && vp.id !== 'vp3') return undefined;
    if (typeof vp.x !== 'number' || !Number.isFinite(vp.x)) return undefined;
    if (typeof vp.y !== 'number' || !Number.isFinite(vp.y)) return undefined;
    vps.push({
      id: vp.id,
      x: clampFinite(vp.x, -1_000_000, 1_000_000, 0),
      y: clampFinite(vp.y, -1_000_000, 1_000_000, 0),
      label: safeString(vp.label, 32, vp.id.toUpperCase()),
      color: safeString(vp.color, 32, '#38bdf8'),
    });
  }

  const gridRaw = (r.grid && typeof r.grid === 'object' ? r.grid : {}) as Record<string, unknown>;
  const plane =
    gridRaw.plane === 'ground' ||
    gridRaw.plane === 'wall-left' ||
    gridRaw.plane === 'wall-right' ||
    gridRaw.plane === 'all'
      ? gridRaw.plane
      : 'ground';

  return {
    id: safeString(r.id, 128, 'perspective-ruler'),
    type: r.type,
    enabled: Boolean(r.enabled),
    locked: Boolean(r.locked),
    snapEnabled: Boolean(r.snapEnabled),
    vps,
    horizonAngle: clampFinite(r.horizonAngle, -360, 360, 0),
    guideRayCount: Math.round(clampFinite(r.guideRayCount, 1, 64, 12)),
    grid: {
      enabled: Boolean(gridRaw.enabled),
      density: Math.round(clampFinite(gridRaw.density, 2, 100, 12)),
      plane,
      opacity: clampFinite(gridRaw.opacity, 0, 1, 0.35),
    },
  };
}

export function sanitizeStraightRuler(raw: unknown): StraightRuler | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.x !== 'number' || !Number.isFinite(r.x)) return undefined;
  if (typeof r.y !== 'number' || !Number.isFinite(r.y)) return undefined;
  return {
    enabled: Boolean(r.enabled),
    x: clampFinite(r.x, -1_000_000, 1_000_000, 0),
    y: clampFinite(r.y, -1_000_000, 1_000_000, 0),
    angle: clampFinite(r.angle, -360, 360, 0),
    locked: Boolean(r.locked),
    snapEnabled: Boolean(r.snapEnabled),
  };
}

export function sanitizeAnimationTimeline(raw: unknown): AnimationTimeline | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  const totalFrames = Math.round(clampFinite(t.totalFrames, 1, MAX_SYNC_ANIM_FRAMES, 24));
  const celsRaw = t.cels && typeof t.cels === 'object' ? (t.cels as Record<string, unknown>) : {};
  const cels: Record<number, string> = {};
  let celCount = 0;
  for (const key of Object.keys(celsRaw)) {
    if (celCount >= MAX_SYNC_ANIM_FRAMES) break;
    const frameIdx = Number(key);
    const layerId = celsRaw[key];
    if (
      Number.isInteger(frameIdx) &&
      frameIdx >= 0 &&
      frameIdx < MAX_SYNC_ANIM_FRAMES &&
      typeof layerId === 'string' &&
      layerId.length > 0 &&
      layerId.length <= 256
    ) {
      cels[frameIdx] = layerId;
      celCount++;
    }
  }
  const os = (t.onionSkin && typeof t.onionSkin === 'object'
    ? t.onionSkin
    : {}) as Record<string, unknown>;

  const audioClips = sanitizeAudioClips(t.audioClips);
  const camera = sanitizeAnimationCamera(t.camera);
  const motions = sanitizeLayerMotions(t.motions);
  const symbols = sanitizeLayerSymbols(t.symbols);

  return {
    fps: Math.round(clampFinite(t.fps, 1, 120, 12)),
    totalFrames,
    currentFrame: Math.round(clampFinite(t.currentFrame, 0, totalFrames - 1, 0)),
    cels,
    ...sanitizeCelTracks(t, MAX_SYNC_ANIM_FRAMES),
    ...(audioClips ? { audioClips } : {}),
    ...(camera ? { camera } : {}),
    ...(motions ? { motions } : {}),
    ...(symbols ? { symbols } : {}),
    onionSkin: {
      enabled: Boolean(os.enabled),
      prevFrames: Math.round(clampFinite(os.prevFrames, 0, 10, 1)),
      nextFrames: Math.round(clampFinite(os.nextFrames, 0, 10, 1)),
      prevTint: safeString(os.prevTint, 32, '#ef4444'),
      nextTint: safeString(os.nextTint, 32, '#3b82f6'),
      opacity: clampFinite(os.opacity, 0, 1, 0.3),
    },
    isPlaying: false,
    loop: t.loop !== false,
  };
}

export function sanitizeCanvasResize(
  raw: unknown
): { dimensions: CanvasDimensions; options: ResizeCanvasOptions } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const d = m.dimensions as Record<string, unknown> | undefined;
  const o = m.options as Record<string, unknown> | undefined;
  if (!d || typeof d !== 'object') return null;

  if (
    typeof d.width !== 'number' ||
    !Number.isFinite(d.width) ||
    d.width < 1 ||
    d.width > MAX_SYNC_CANVAS_DIM ||
    typeof d.height !== 'number' ||
    !Number.isFinite(d.height) ||
    d.height < 1 ||
    d.height > MAX_SYNC_CANVAS_DIM
  ) {
    return null;
  }
  const width = Math.round(d.width);
  const height = Math.round(d.height);
  const dpi = d.dpi !== undefined ? Math.round(clampFinite(d.dpi, 36, 2400, 300)) : undefined;

  const anchor: AnchorPosition = ALLOWED_ANCHORS.has(o?.anchor as AnchorPosition)
    ? (o!.anchor as AnchorPosition)
    : 'center';
  const offsetX =
    typeof o?.offsetX === 'number' && Number.isFinite(o.offsetX)
      ? Math.round(clampFinite(o.offsetX, -MAX_SYNC_CANVAS_DIM, MAX_SYNC_CANVAS_DIM, 0))
      : undefined;
  const offsetY =
    typeof o?.offsetY === 'number' && Number.isFinite(o.offsetY)
      ? Math.round(clampFinite(o.offsetY, -MAX_SYNC_CANVAS_DIM, MAX_SYNC_CANVAS_DIM, 0))
      : undefined;

  return {
    dimensions: { width, height, dpi },
    options: {
      width,
      height,
      dpi,
      scaleContent: Boolean(o?.scaleContent),
      anchor,
      ...(offsetX !== undefined ? { offsetX } : {}),
      ...(offsetY !== undefined ? { offsetY } : {}),
      backgroundColor: safeString(o?.backgroundColor, 64, '#ffffff'),
    },
  };
}

// --- Deterministic Layer Tree Diff ---

export type LayerTreeDiff =
  | { kind: 'none' }
  | {
      kind: 'single-update';
      layerId: string;
      patch: Partial<WireLayerItem>;
      clearedFields: LayerClearableField[];
      maskCreated: boolean;
      maskRemoved: boolean;
      rasterized: boolean;
    }
  | {
      kind: 'tree-sync';
      layers: WireLayerItem[];
      addedLayerIds: string[];
      removedLayerIds: string[];
      maskCreatedIds: string[];
      maskRemovedIds: string[];
    };

/**
 * Deep-compares two optional `brushOverrides` objects. Phase B derived-width
 * strokes carry taper + pressure settings here, so change detection must see
 * them (including nested taper fields and curve control-point arrays).
 */
function areBrushOverridesEqual(
  a: VectorStroke['brushOverrides'],
  b: VectorStroke['brushOverrides']
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return deepEqualWireValue(a, b);
}

function isVectorStrokeEqualFast(
  sa: VectorStroke | undefined,
  sb: VectorStroke | undefined,
  compareAllKnots: boolean
): boolean {
  if (sa === sb) return true;
  if (!sa || !sb) return false;
  if (
    sa.vecNum !== sb.vecNum ||
    sa.visible !== sb.visible ||
    sa.locked !== sb.locked ||
    sa.rev !== sb.rev ||
    sa.color !== sb.color ||
    sa.baseWidth !== sb.baseWidth ||
    sa.opacity !== sb.opacity ||
    sa.tool !== sb.tool ||
    sa.curveType !== sb.curveType ||
    Boolean(sa.closed) !== Boolean(sb.closed) ||
    sa.fillColor !== sb.fillColor ||
    sa.drawZoom !== sb.drawZoom ||
    sa.brushId !== sb.brushId ||
    sa.brushHash !== sb.brushHash ||
    sa.assetHash !== sb.assetHash ||
    sa.activeMaskHash !== sb.activeMaskHash ||
    sa.seed !== sb.seed ||
    // `bakedWidths` defaults to true (missing ≡ true, matching Rust serde default)
    (sa.bakedWidths !== false) !== (sb.bakedWidths !== false)
  ) {
    return false;
  }

  if (!areBrushOverridesEqual(sa.brushOverrides, sb.brushOverrides)) {
    return false;
  }

  const ba = sa.bounds;
  const bb = sb.bounds;
  if (ba !== bb) {
    if (
      !ba ||
      !bb ||
      ba.minX !== bb.minX ||
      ba.minY !== bb.minY ||
      ba.maxX !== bb.maxX ||
      ba.maxY !== bb.maxY
    ) {
      return false;
    }
  }

  const ka = sa.knots;
  const kb = sb.knots;
  if (ka === kb) return true;
  if (!ka || !kb || ka.length !== kb.length) return false;
  const kLen = ka.length;
  if (kLen === 0) return true;

  if (compareAllKnots) {
    for (let i = 0; i < kLen; i++) {
      const pa = ka[i];
      const pb = kb[i];
      if (pa === pb) continue;
      if (
        pa.x !== pb.x ||
        pa.y !== pb.y ||
        pa.width !== pb.width ||
        pa.pressure !== pb.pressure ||
        pa.velocity !== pb.velocity ||
        pa.timestamp !== pb.timestamp ||
        pa.tiltX !== pb.tiltX ||
        pa.tiltY !== pb.tiltY ||
        pa.twist !== pb.twist ||
        pa.handleType !== pb.handleType ||
        (pa.handleIn?.x ?? null) !== (pb.handleIn?.x ?? null) ||
        (pa.handleIn?.y ?? null) !== (pb.handleIn?.y ?? null) ||
        (pa.handleOut?.x ?? null) !== (pb.handleOut?.x ?? null) ||
        (pa.handleOut?.y ?? null) !== (pb.handleOut?.y ?? null)
      ) {
        return false;
      }
    }
    return true;
  }

  // O(1) sampled knot check for large JSON-cloned arrays
  const kLast = kLen - 1;
  const kMid = kLast >> 1;
  const checkIdx = (idx: number): boolean => {
    const pa = ka[idx];
    const pb = kb[idx];
    if (pa === pb) return true;
    return (
      pa.x === pb.x &&
      pa.y === pb.y &&
      pa.width === pb.width &&
      pa.pressure === pb.pressure &&
      pa.velocity === pb.velocity
    );
  };
  return checkIdx(0) && (kLast === 0 || (checkIdx(kMid) && checkIdx(kLast)));
}

/**
 * High-performance equality check for `vectorStrokes` arrays (up to 20,000 items).
 * Uses O(1) reference/length/tail fast-paths and avoids recursive `Object.keys` traversal.
 */
export function areVectorStrokesEqual(
  a: VectorStroke[] | undefined,
  b: VectorStroke[] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const len = a.length;
  if (len !== b.length) return false;
  if (len === 0) return true;

  // Tail fast-path catches stroke appends / tail edits in O(1)
  const lastIdx = len - 1;
  if (a[lastIdx] !== b[lastIdx] && !isVectorStrokeEqualFast(a[lastIdx], b[lastIdx], true)) {
    return false;
  }

  let clonedCount = 0;
  for (let i = 0; i < len; i++) {
    const sa = a[i];
    const sb = b[i];
    if (sa === sb) continue;
    clonedCount++;
    // Compare every knot when only a few strokes differ by reference (e.g. pinch/width edits);
    // switch to O(1) per-stroke header+bounds+sampled-knot check when whole 20k array was JSON-cloned.
    const compareAllKnots = clonedCount <= 16;
    if (!isVectorStrokeEqualFast(sa, sb, compareAllKnots)) return false;
  }
  return true;
}

function isSyncedLayerFieldEqual(
  key: keyof WireLayerItem,
  a: unknown,
  b: unknown
): boolean {
  if (a === b) return true;
  if (key === 'vectorStrokes') {
    return areVectorStrokesEqual(
      a as VectorStroke[] | undefined,
      b as VectorStroke[] | undefined
    );
  }
  return deepEqualWireValue(a, b);
}

/**
 * Serializes `nextLayers` while reusing previously serialized `WireLayerItem` objects
 * for unchanged `LayerItem` references (eliminating redundant allocations & deep diffs
 * on thumbnail refreshes or unrelated layer updates).
 */
export function serializeLayersForWireCached(
  nextLayers: LayerItem[],
  prevSourceLayers: LayerItem[],
  prevWireLayers: WireLayerItem[]
): WireLayerItem[] {
  const len = nextLayers.length;
  if (prevSourceLayers.length === len && prevWireLayers.length === len) {
    let allSame = true;
    for (let i = 0; i < len; i++) {
      const l = nextLayers[i];
      const prevL = prevSourceLayers[i];
      const prevW = prevWireLayers[i];
      if (
        l !== prevL ||
        l.vectorStrokes !== prevW.vectorStrokes ||
        Boolean(l.maskCanvas || (l as WireLayerItem).hasMask) !== Boolean(prevW.hasMask)
      ) {
        allSame = false;
        break;
      }
    }
    if (allSame) return prevWireLayers;
  }

  let prevByRef: Map<LayerItem, WireLayerItem> | null = null;
  if (prevSourceLayers.length > 0 && prevSourceLayers.length === prevWireLayers.length) {
    prevByRef = new Map();
    for (let i = 0; i < prevSourceLayers.length; i++) {
      prevByRef.set(prevSourceLayers[i], prevWireLayers[i]);
    }
  }

  const out = new Array<WireLayerItem>(len);
  for (let i = 0; i < len; i++) {
    const l = nextLayers[i];
    const cached = prevByRef?.get(l);
    if (
      cached &&
      l.vectorStrokes === cached.vectorStrokes &&
      Boolean(l.maskCanvas || (l as WireLayerItem).hasMask) === Boolean(cached.hasMask)
    ) {
      out[i] = cached;
    } else {
      out[i] = serializeLayerForWire(l);
    }
  }
  return out;
}

export function diffWireLayerTrees(
  prev: WireLayerItem[],
  next: WireLayerItem[]
): LayerTreeDiff {
  if (prev === next) return { kind: 'none' };

  const sameOrderAndIds =
    prev.length === next.length && prev.every((l, i) => l.id === next[i].id);

  if (sameOrderAndIds) {
    let changedIdx = -1;
    let changedCount = 0;

    for (let i = 0; i < prev.length; i++) {
      const a = prev[i];
      const b = next[i];
      if (a === b) continue;
      let layerChanged = false;
      for (let k = 0; k < SYNCED_LAYER_KEYS.length; k++) {
        const key = SYNCED_LAYER_KEYS[k];
        if (!isSyncedLayerFieldEqual(key, a[key], b[key])) {
          layerChanged = true;
          break;
        }
      }
      if (layerChanged) {
        changedIdx = i;
        changedCount++;
        if (changedCount > 1) break;
      }
    }

    if (changedCount === 0) return { kind: 'none' };

    if (changedCount === 1) {
      const a = prev[changedIdx];
      const b = next[changedIdx];
      const patch: Partial<WireLayerItem> = {};
      const clearedFields: LayerClearableField[] = [];

      for (let k = 0; k < SYNCED_LAYER_KEYS.length; k++) {
        const key = SYNCED_LAYER_KEYS[k];
        if (!isSyncedLayerFieldEqual(key, a[key], b[key])) {
          if (b[key] === undefined) {
            if (CLEARABLE_FIELDS_SET.has(key as LayerClearableField)) {
              clearedFields.push(key as LayerClearableField);
            }
          } else {
            (patch as Record<string, unknown>)[key] = b[key];
          }
        }
      }

      const maskCreated = !a.hasMask && Boolean(b.hasMask);
      const maskRemoved = Boolean(a.hasMask) && !b.hasMask;
      const rasterized =
        b.type === 'raster' && (a.type === 'text' || a.type === 'vector');

      return {
        kind: 'single-update',
        layerId: b.id,
        patch,
        clearedFields,
        maskCreated,
        maskRemoved,
        rasterized,
      };
    }
  }

  // Structural change (add, delete, reorder, group, duplicate, merge, batch edit)
  const prevById = new Map(prev.map((l) => [l.id, l]));
  const nextById = new Map(next.map((l) => [l.id, l]));

  const addedLayerIds: string[] = [];
  const removedLayerIds: string[] = [];
  const maskCreatedIds: string[] = [];
  const maskRemovedIds: string[] = [];

  for (const l of next) {
    const old = prevById.get(l.id);
    if (!old) {
      addedLayerIds.push(l.id);
      if (l.hasMask) maskCreatedIds.push(l.id);
    } else {
      if (!old.hasMask && l.hasMask) maskCreatedIds.push(l.id);
      if (old.hasMask && !l.hasMask) maskRemovedIds.push(l.id);
    }
  }
  for (const l of prev) {
    if (!nextById.has(l.id)) {
      removedLayerIds.push(l.id);
    }
  }

  return {
    kind: 'tree-sync',
    layers: next,
    addedLayerIds,
    removedLayerIds,
    maskCreatedIds,
    maskRemovedIds,
  };
}

// --- Remote Layer Merge Helpers (Native Rust-Backed Masks, Zero DOM Canvas) ---

export function mergeRemoteWireLayerIntoLocal(
  local: LayerItem | undefined,
  wire: WireLayerItem,
  _dims: CanvasDimensions
): LayerItem {
  const { hasMask, ...wireRest } = wire;
  const maskPresent = Boolean(hasMask);

  return {
    ...wireRest,
    hasMask: maskPresent || undefined,
    collapsed: local?.collapsed ?? false,
    thumbnailUrl: local?.thumbnailUrl ?? '',
    maskThumbnailUrl: maskPresent ? local?.maskThumbnailUrl : undefined,
    maskVersion: maskPresent ? (local?.maskVersion ?? 1) : undefined,
    maskEnabled: maskPresent ? wire.maskEnabled ?? true : undefined,
    maskLinked: maskPresent ? wire.maskLinked ?? true : undefined,
  };
}

export function applyRemoteLayerPatch(
  local: LayerItem,
  patch: Partial<WireLayerItem>,
  clearedFields?: LayerClearableField[],
  _dims?: CanvasDimensions
): LayerItem {
  const { hasMask, ...patchRest } = patch;
  const next: LayerItem = {
    ...local,
    ...patchRest,
  };

  if (clearedFields && clearedFields.length > 0) {
    for (const field of clearedFields) {
      if (field === 'hasMask') continue;
      delete (next as unknown as Record<string, unknown>)[field];
    }
  }

  const maskRemoved =
    hasMask === false || (clearedFields !== undefined && clearedFields.includes('hasMask'));
  if (maskRemoved) {
    next.hasMask = undefined;
    next.maskCanvas = undefined;
    next.maskThumbnailUrl = undefined;
    next.maskVersion = undefined;
    next.maskEnabled = undefined;
    next.maskLinked = undefined;
  } else if (hasMask === true) {
    next.hasMask = true;
    next.maskVersion = local.maskVersion ?? 1;
    next.maskEnabled = next.maskEnabled ?? true;
    next.maskLinked = next.maskLinked ?? true;
  }

  return next;
}

export interface MergeRemoteLayerTreeResult {
  nextLayers: LayerItem[];
  removedIds: string[];
  preservedIds: string[];
  newlyAddedTileLayers: LayerItem[];
  newlyCreatedMaskLayers: LayerItem[];
  toRenderText: LayerItem[];
  toRenderVector: LayerItem[];
}

function isBgLayerId(id: string): boolean {
  return id === 'layer-bg' || id.startsWith('layer-bg');
}

function isDescendantOfInList(
  list: ReadonlyArray<LayerItem>,
  candidate: LayerItem,
  ancestorId: string
): boolean {
  let currParent = candidate.parentId;
  const visited = new Set<string>([candidate.id]);
  while (currParent) {
    if (currParent === ancestorId) return true;
    if (visited.has(currParent)) return false;
    visited.add(currParent);
    const parent = list.find((l) => l.id === currParent);
    currParent = parent ? parent.parentId : null;
  }
  return false;
}

function findAfterBlockIndex(list: ReadonlyArray<LayerItem>, anchorIdx: number): number {
  const anchor = list[anchorIdx];
  if (!anchor) return anchorIdx + 1;
  let end = anchorIdx + 1;
  if (anchor.type === 'folder' || anchor.type === 'frame-folder') {
    while (end < list.length && isDescendantOfInList(list, list[end], anchor.id)) {
      end++;
    }
  }
  return end;
}

/**
 * Conflict-safe LAYER_TREE_SYNC merge by `layerId`:
 * - Applies the sender's ordering and properties for all layers in `wireLayers`.
 * - ONLY removes local layers explicitly named in `removedLayerIds` (not in `wireLayers`).
 * - Preserves locally-created / concurrently-added layers unknown to the sender, inserting
 *   them deterministically relative to their original parent/siblings without breaking cycles.
 */
export function mergeRemoteLayerTree(
  prevLayers: LayerItem[],
  wireLayers: WireLayerItem[],
  removedLayerIds: string[] | undefined,
  dims: CanvasDimensions
): MergeRemoteLayerTreeResult {
  const prevById = new Map(prevLayers.map((l) => [l.id, l]));
  const incomingIds = new Set(wireLayers.map((l) => l.id));

  const removedSet = new Set<string>();
  if (removedLayerIds && removedLayerIds.length > 0) {
    for (let i = 0; i < removedLayerIds.length; i++) {
      const remId = removedLayerIds[i];
      if (!incomingIds.has(remId)) {
        removedSet.add(remId);
      }
    }
  }

  const newlyAddedTileLayers: LayerItem[] = [];
  const newlyCreatedMaskLayers: LayerItem[] = [];
  const toRenderText: LayerItem[] = [];
  const toRenderVector: LayerItem[] = [];

  const nextLayers: LayerItem[] = wireLayers.map((wire) => {
    const existing = prevById.get(wire.id);
    const merged = mergeRemoteWireLayerIntoLocal(existing, wire, dims);
    if (!existing && hasTileBackedLayer(merged)) {
      newlyAddedTileLayers.push(merged);
    }
    if ((merged.hasMask || merged.maskCanvas) && !(existing?.hasMask || existing?.maskCanvas)) {
      newlyCreatedMaskLayers.push(merged);
    }
    if (
      merged.type === 'text' &&
      merged.textData &&
      (!existing || !deepEqualWireValue(existing.textData, merged.textData))
    ) {
      toRenderText.push(merged);
    }
    if (
      merged.type === 'vector' &&
      merged.vectorStrokes &&
      (!existing || !areVectorStrokesEqual(existing.vectorStrokes, merged.vectorStrokes))
    ) {
      toRenderVector.push(merged);
    }
    return merged;
  });

  // Preserve locally-added layers that are not in the sender's tree and not explicitly removed
  const preservedIds: string[] = [];
  const preservedEntries: Array<{ layer: LayerItem; prevIdx: number }> = [];
  for (let i = 0; i < prevLayers.length; i++) {
    const localLayer = prevLayers[i];
    if (!incomingIds.has(localLayer.id) && !removedSet.has(localLayer.id)) {
      preservedEntries.push({ layer: localLayer, prevIdx: i });
    }
  }

  for (let p = 0; p < preservedEntries.length; p++) {
    const { layer: rawPreserved, prevIdx } = preservedEntries[p];
    const parentExists =
      rawPreserved.parentId !== null &&
      nextLayers.some((l) => l.id === rawPreserved.parentId);
    const preserved: LayerItem =
      rawPreserved.parentId && !parentExists
        ? { ...rawPreserved, parentId: null }
        : rawPreserved;

    let insertIdx = 0;

    if (preserved.parentId) {
      let anchored = false;
      for (let j = prevIdx - 1; j >= 0; j--) {
        const cand = prevLayers[j];
        if (cand.parentId === preserved.parentId) {
          const sibIdx = nextLayers.findIndex((l) => l.id === cand.id);
          if (sibIdx >= 0) {
            insertIdx = findAfterBlockIndex(nextLayers, sibIdx);
            anchored = true;
            break;
          }
        }
      }
      if (!anchored) {
        const parentIdx = nextLayers.findIndex((l) => l.id === preserved.parentId);
        insertIdx = parentIdx >= 0 ? parentIdx + 1 : 0;
      }
    } else if (prevIdx === 0) {
      insertIdx = 0;
    } else {
      let anchored = false;
      for (let j = prevIdx - 1; j >= 0; j--) {
        const cand = prevLayers[j];
        if (cand.parentId === null && !isBgLayerId(cand.id)) {
          const anchorIdx = nextLayers.findIndex((l) => l.id === cand.id);
          if (anchorIdx >= 0) {
            insertIdx = findAfterBlockIndex(nextLayers, anchorIdx);
            anchored = true;
            break;
          }
        }
      }
      if (!anchored) {
        for (let j = prevIdx + 1; j < prevLayers.length; j++) {
          const cand = prevLayers[j];
          if (cand.parentId === null) {
            const succIdx = nextLayers.findIndex((l) => l.id === cand.id);
            if (succIdx >= 0) {
              insertIdx = succIdx;
              anchored = true;
              break;
            }
          }
        }
      }
      if (!anchored) {
        const bgIdx = nextLayers.findIndex((l) => isBgLayerId(l.id));
        insertIdx = bgIdx >= 0 ? bgIdx : 0;
      }
    }

    if (!isBgLayerId(preserved.id)) {
      const bgIdx = nextLayers.findIndex((l) => isBgLayerId(l.id));
      if (bgIdx >= 0 && insertIdx > bgIdx) {
        insertIdx = bgIdx;
      }
    }

    insertIdx = Math.max(0, Math.min(insertIdx, nextLayers.length));
    nextLayers.splice(insertIdx, 0, preserved);
    preservedIds.push(preserved.id);
  }

  // Enforce acyclic, valid parentId graph after merge
  const mergedById = new Map<string, LayerItem>(nextLayers.map((l) => [l.id, l]));
  for (let i = 0; i < nextLayers.length; i++) {
    const layer = nextLayers[i];
    if (!layer.parentId) continue;
    if (layer.parentId === layer.id || !mergedById.has(layer.parentId)) {
      const fixed = { ...layer, parentId: null };
      nextLayers[i] = fixed;
      mergedById.set(fixed.id, fixed);
      continue;
    }
    const visited = new Set<string>([layer.id]);
    let curr: LayerItem | undefined = mergedById.get(layer.parentId);
    while (curr) {
      if (visited.has(curr.id)) {
        const fixed = { ...layer, parentId: null };
        nextLayers[i] = fixed;
        mergedById.set(fixed.id, fixed);
        break;
      }
      visited.add(curr.id);
      curr = curr.parentId ? mergedById.get(curr.parentId) : undefined;
    }
  }

  return {
    nextLayers,
    removedIds: Array.from(removedSet),
    preservedIds,
    newlyAddedTileLayers,
    newlyCreatedMaskLayers,
    toRenderText,
    toRenderVector,
  };
}
