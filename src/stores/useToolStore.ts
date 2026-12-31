import {
  SelectionToolType,
  ToolType,
  isSelectionTool,
  BrushSettings,
  BrushPresetId,
  CanvasColorMode,
  CspBrush,
  SelectionCombineMode,
  WandSettings,
  FillSettings,
  TextSettings,
  ComicFrame,
  FrameSettings,
  LiquifySettings,
  ShapeSettings,
  GradientSettings,
  GradientMeshState,
  RetouchSettings,
  PenToolSettings,
  Point2D,
  resolveLiquifyTarget,
} from '../types/editor';
import { DEFAULT_SHAPE_SETTINGS } from '../utils/shapeEngine';
import {
  DEFAULT_GRADIENT_SETTINGS,
  DEFAULT_RETOUCH_SETTINGS,
  getSelectedMeshNodeIndices,
  invertGradientMeshSelection,
  rotateGradientMeshVertices,
  selectAllGradientMeshNodes,
  setGradientMeshRotation,
  setGradientMeshSelection,
  updateGradientMeshNodes,
} from '../utils/toolConfigs';
import {
  DEFAULT_TEXT_SETTINGS,
  extractPersistableTextStyle,
  loadInitialTextSettings,
  saveTextSettings,
} from '../utils/textSettings';
import {
  saveBrushSettingsDebounced,
  getEffectiveBrushSettings,
  getSavedBrushSettings,
  getActivePresetId,
  saveActivePresetId,
  getActiveDecorationPresetId,
  saveActiveDecorationPresetId,
  getActiveEraserPresetId,
  saveActiveEraserPresetId,
  getFallbackEraserPresetId,
  migrateLegacyPresetId,
  mergeDualBrushConfigPreservingAssets,
  DEFAULT_BRUSH_PRESET_ID,
  NEUTRAL_BRUSH_DEFAULTS,
} from '../utils/brushPresetManager';
import { DEFAULT_DECORATION_PRESET_ID, isBuiltinEraserPresetId } from '../utils/presetBrushes';
import { isEraserSubTool } from '../utils/subToolGroups';
import {
  getCachedCustomBrushes,
  isBuiltinBrushDeleted,
  loadCustomBrushes,
  preloadTipImage,
  prepareBrushSettingsForCsp,
} from '../utils/brushStorage';
import { enforceColorMode, isValidHex } from '../utils/colorUtils';
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from '../utils/safeStorage';
import { createStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';
import { useSubToolGroupStore } from './useSubToolGroupStore';
import { uiStoreActions } from './useUiStore';
import { store3DActions } from './use3DStore';

export interface QuickModifiersState {
  isAltActive: boolean;
  isSpaceDown: boolean;
  isShiftDown: boolean;
  isRotateModifier: boolean;
}

export interface ToolStoreState {
  tool: ToolType;
  activePresetId: BrushPresetId;
  activeBrushPresetId: BrushPresetId;
  activeDecorationPresetId: BrushPresetId;
  /** Eraser used by the Eraser tool; `activePresetId` keeps naming the last paint brush. */
  activeEraserPresetId: BrushPresetId;
  lastPaintTool: 'brush' | 'decoration';
  /** Selection tool that the Selection button brings back. */
  lastSelectionTool: SelectionToolType;
  brushSettings: BrushSettings;
  lastBrushSettings: BrushSettings | null;
  lastDecorationSettings: BrushSettings | null;
  lastEraserSettings: BrushSettings | null;
  primaryColor: string;
  secondaryColor: string;
  isTransparentColor: boolean;
  recentColors: string[];
  quickModifiers: QuickModifiersState;
  selectionMode: SelectionCombineMode;
  wandSettings: WandSettings;
  fillSettings: FillSettings;
  textSettings: TextSettings;
  frameSettings: FrameSettings;
  liquifySettings: LiquifySettings;
  shapeSettings: ShapeSettings;
  gradientSettings: GradientSettings;
  retouchSettings: RetouchSettings;
  penSettings: PenToolSettings;
  activeGradientMesh: GradientMeshState | null;
  isPickingCloneSource: boolean;
  cloneSourceAnchor: Point2D | null;
  activePenPointCount: number;
  activePenClosed: boolean;
  activePenSelectedAnchor: number | null;
  /** Style of the panel selected by the Frame tool's Edit mode. */
  selectedFramePanel: SelectedFramePanelStyle | null;
}

export type SelectedFramePanelStyle = Pick<
  ComicFrame,
  'borderWidth' | 'strokeColor' | 'fillBackground' | 'fillColor'
>;

export const COLOR_HISTORY_STORAGE_KEY = 'ink_studio_color_history_v1';
export const MAX_COLOR_HISTORY = 96;

const DEFAULT_RECENT_COLORS = [
  '#000000',
  '#3b82f6',
  '#ef4444',
  '#10b981',
  '#f59e0b',
  '#ffffff',
];

function normalizeHistoryHex(color: unknown): string | null {
  if (typeof color !== 'string') return null;
  const trimmed = color.trim();
  if (!isValidHex(trimmed)) return null;
  const bare = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (bare.length === 3) {
    return `#${bare[0]}${bare[0]}${bare[1]}${bare[1]}${bare[2]}${bare[2]}`.toLowerCase();
  }
  return `#${bare.slice(0, 6)}`.toLowerCase();
}

function loadInitialRecentColors(): string[] {
  try {
    const raw = safeLocalStorageGetItem(COLOR_HISTORY_STORAGE_KEY);
    if (raw === null) return [...DEFAULT_RECENT_COLORS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_RECENT_COLORS];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      const hex = normalizeHistoryHex(item);
      if (hex && !seen.has(hex)) {
        seen.add(hex);
        out.push(hex);
        if (out.length >= MAX_COLOR_HISTORY) break;
      }
    }
    return out;
  } catch {
    return [...DEFAULT_RECENT_COLORS];
  }
}

function persistRecentColors(colors: string[]): void {
  safeLocalStorageSetItem(COLOR_HISTORY_STORAGE_KEY, JSON.stringify(colors), 'color history');
}

function pushColorHistory(prev: string[], rawColor: string): { list: string[]; changed: boolean } {
  const safePrev = Array.isArray(prev) ? prev.filter((c): c is string => typeof c === 'string') : [];
  const normalized = normalizeHistoryHex(rawColor);
  if (!normalized) return { list: safePrev, changed: false };
  if (safePrev.length > 0 && safePrev[0].toLowerCase() === normalized) {
    return { list: safePrev, changed: false };
  }
  const filtered = safePrev.filter((c) => c.toLowerCase() !== normalized);
  return {
    list: [normalized, ...filtered].slice(0, MAX_COLOR_HISTORY),
    changed: true,
  };
}

function createInitialBrushSettings(): { presetId: BrushPresetId; brushSettings: BrushSettings } {
  const activePreset = getActivePresetId();
  const effective = getEffectiveBrushSettings(activePreset);
  const resolvedPreset = (effective.preset || activePreset || DEFAULT_BRUSH_PRESET_ID) as BrushPresetId;
  return {
    presetId: resolvedPreset,
    brushSettings: {
      preset: resolvedPreset,
      size: effective.size ?? 8,
      minSizeFactor: effective.minSizeFactor ?? 0.04,
      color: '#000000',
      secondaryColor: '#ffffff',
      opacity: effective.opacity ?? 1.0,
      flow: effective.flow ?? 1.0,
      spacing: effective.spacing ?? 0.04,
      grain: effective.grain ?? 0,
      usePressure: effective.usePressure ?? true,
      smoothing: effective.smoothing ?? true,
      stabilization: effective.stabilization ?? 6,
      simplifyTolerance: effective.simplifyTolerance ?? 0.35,
      hardness: effective.hardness ?? 1.0,
      ...effective,
    } as BrushSettings,
  };
}

function loadInitialLiquifySettings(): LiquifySettings {
  const defaults: LiquifySettings = {
    mode: 'push',
    size: 80,
    strength: 50,
    hardness: 50,
    usePressure: true,
    multiLayer: false,
    target: 'current',
  };
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('ink_studio_liquify_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const merged = { ...defaults, ...(parsed as Partial<LiquifySettings>) };
          // Migrate the legacy Multi-layer checkbox into the explicit target selector.
          const target = resolveLiquifyTarget(parsed as Partial<LiquifySettings>);
          return { ...merged, target, multiLayer: target === 'visible' };
        }
      }
    }
  } catch {
    // Ignore storage errors
  }
  return defaults;
}

function loadInitialShapeSettings(): ShapeSettings {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('ink_studio_shape_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ...DEFAULT_SHAPE_SETTINGS, ...(parsed as Partial<ShapeSettings>) };
        }
      }
    }
  } catch {
    // Ignore storage errors
  }
  return { ...DEFAULT_SHAPE_SETTINGS };
}

const DEFAULT_PEN_SETTINGS: PenToolSettings = {
  mode: 'draw',
  strokeWidth: 4,
  opacity: 1,
  strokeEnabled: true,
  fillEnabled: false,
  fillColorMode: 'secondary',
  customFillColor: '#ffffff',
  rubberBandPreview: true,
};

function loadInitialGradientSettings(): GradientSettings {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('ink_studio_gradient_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Partial<GradientSettings>;
          const validStops = Array.isArray(rec.stops)
            ? rec.stops.filter(
                (s): s is GradientSettings['stops'][number] =>
                  Boolean(s) &&
                  typeof s === 'object' &&
                  typeof s.color === 'string' &&
                  typeof s.offset === 'number' &&
                  Number.isFinite(s.offset)
              )
            : [];
          return {
            ...DEFAULT_GRADIENT_SETTINGS,
            ...rec,
            // Older options bars saved values the engine rejects ('none', 'mirror', 'darken', 'lighten').
            repeat:
              (rec.repeat as string) === 'mirror'
                ? 'reflect'
                : rec.repeat === 'repeat' || rec.repeat === 'reflect'
                  ? rec.repeat
                  : 'clamp',
            blendMode:
              rec.blendMode === 'multiply' ||
              rec.blendMode === 'screen' ||
              rec.blendMode === 'overlay'
                ? rec.blendMode
                : 'normal',
            stops:
              validStops.length >= 2
                ? validStops
                : DEFAULT_GRADIENT_SETTINGS.stops.map((s) => ({ ...s })),
          };
        }
      }
    }
  } catch {
    // Ignore storage errors
  }
  return {
    ...DEFAULT_GRADIENT_SETTINGS,
    stops: DEFAULT_GRADIENT_SETTINGS.stops.map((s) => ({ ...s })),
  };
}

function loadInitialRetouchSettings(): RetouchSettings {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('ink_studio_retouch_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ...DEFAULT_RETOUCH_SETTINGS, ...(parsed as Partial<RetouchSettings>) };
        }
      }
    }
  } catch {
    // Ignore storage errors
  }
  return { ...DEFAULT_RETOUCH_SETTINGS };
}

function loadInitialPenSettings(): PenToolSettings {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem('ink_studio_pen_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ...DEFAULT_PEN_SETTINGS, ...(parsed as Partial<PenToolSettings>) };
        }
      }
    }
  } catch {
    // Ignore storage errors
  }
  return { ...DEFAULT_PEN_SETTINGS };
}

const createInitialToolState = (): ToolStoreState => {
  const { presetId, brushSettings } = createInitialBrushSettings();
  const decorationPresetId = getActiveDecorationPresetId();
  return {
    tool: 'brush',
    activePresetId: presetId,
    activeBrushPresetId: presetId,
    activeDecorationPresetId: decorationPresetId,
    activeEraserPresetId: getActiveEraserPresetId(),
    lastPaintTool: 'brush',
    lastSelectionTool: 'select-rect',
    brushSettings,
    lastBrushSettings: brushSettings,
    lastDecorationSettings: null,
    lastEraserSettings: null,
    primaryColor: '#000000',
    secondaryColor: '#ffffff',
    isTransparentColor: false,
    recentColors: loadInitialRecentColors(),
    quickModifiers: {
      isAltActive: false,
      isSpaceDown: false,
      isShiftDown: false,
      isRotateModifier: false,
    },
    selectionMode: 'replace',
    wandSettings: {
      tolerance: 32,
      contiguous: true,
      antiAlias: true,
      referMode: 'active',
    },
    fillSettings: {
      method: 'refer-all',
      tolerance: 32,
      opacity: 1,
      smartReferMode: 'refer-reference',
      encloseTarget: 'all-enclosed',
      smartCloseGap: 10,
      smartAreaScale: 1,
      brushSize: 24,
      easyFillDetail: 8,
    },
    textSettings: loadInitialTextSettings(),
    frameSettings: {
      mode: 'create',
      divideMode: 'split-folders',
      thickness: 4,
      fillBackground: true,
      fillColor: '#ffffff',
      strokeColor: '#000000',
      gutterVerticalMm: 3.0,
      gutterHorizontalMm: 5.0,
    },
    liquifySettings: loadInitialLiquifySettings(),
    shapeSettings: loadInitialShapeSettings(),
    gradientSettings: loadInitialGradientSettings(),
    retouchSettings: loadInitialRetouchSettings(),
    penSettings: loadInitialPenSettings(),
    activeGradientMesh: null,
    isPickingCloneSource: false,
    cloneSourceAnchor: null,
    activePenPointCount: 0,
    activePenClosed: false,
    activePenSelectedAnchor: null,
    selectedFramePanel: null,
  };
};

export const useToolStore = createStore<ToolStoreState>(createInitialToolState);

/** Preset the current tool draws with: the active eraser for the Eraser, else the paint brush. */
export function selectActiveSubToolPresetId(
  state: Pick<ToolStoreState, 'tool' | 'activePresetId' | 'activeEraserPresetId'>
): BrushPresetId {
  return state.tool === 'eraser' ? state.activeEraserPresetId : state.activePresetId;
}

function isValidBrushPresetId(presetId?: string | null): presetId is BrushPresetId {
  return Boolean(presetId && !isBuiltinEraserPresetId(migrateLegacyPresetId(presetId)));
}

function resolveBrushPresetId(state: ToolStoreState): BrushPresetId {
  if (isValidBrushPresetId(state.activeBrushPresetId)) {
    return state.activeBrushPresetId;
  }
  if (state.tool !== 'decoration' && isValidBrushPresetId(state.activePresetId)) {
    return state.activePresetId;
  }
  if (isValidBrushPresetId(state.lastBrushSettings?.preset)) {
    return state.lastBrushSettings.preset;
  }
  return getActivePresetId();
}

function resolveDecorationPresetId(state: ToolStoreState): BrushPresetId {
  if (isValidBrushPresetId(state.activeDecorationPresetId)) {
    return state.activeDecorationPresetId;
  }
  if (state.tool === 'decoration' && isValidBrushPresetId(state.activePresetId)) {
    return state.activePresetId;
  }
  if (isValidBrushPresetId(state.lastDecorationSettings?.preset)) {
    return state.lastDecorationSettings.preset;
  }
  return getActiveDecorationPresetId() || DEFAULT_DECORATION_PRESET_ID;
}

function resolveCurrentPaintPresetId(state: ToolStoreState): BrushPresetId {
  if (state.tool === 'decoration') {
    return resolveDecorationPresetId(state);
  }
  return resolveBrushPresetId(state);
}

function buildRestoredBrushSettings(
  state: ToolStoreState,
  presetId: BrushPresetId,
  snapshotOverride?: BrushSettings | null
): BrushSettings {
  const effective = getEffectiveBrushSettings(presetId);
  const candidateSnapshot =
    snapshotOverride !== undefined ? snapshotOverride : state.lastBrushSettings;
  const snapshot =
    candidateSnapshot && candidateSnapshot.preset === presetId
      ? candidateSnapshot
      : null;

  // If getEffectiveBrushSettings couldn't resolve a custom brush from storage/cache
  // and fell back to the default preset, restore the in-memory snapshot instead.
  if (snapshot && effective.preset !== presetId) {
    return {
      ...snapshot,
      preset: presetId,
      color: state.primaryColor,
      secondaryColor: state.secondaryColor,
      isTransparentInk: state.isTransparentColor,
    };
  }

  return {
    ...state.brushSettings,
    ...effective,
    preset: (effective.preset || presetId) as BrushPresetId,
    customTipImage: effective.customTipImage ?? snapshot?.customTipImage,
    dualTipImage: effective.dualTipImage ?? snapshot?.dualTipImage,
    paperTextureImage: effective.paperTextureImage ?? snapshot?.paperTextureImage,
    subTipImages: effective.subTipImages ?? snapshot?.subTipImages,
    color: state.primaryColor,
    secondaryColor: state.secondaryColor,
    isTransparentInk: state.isTransparentColor,
  };
}

function isMissingCustomBrushAssetUrls(settings: BrushSettings, custom: CspBrush): boolean {
  if (custom.tipDataUrl && !settings.customTipDataUrl) return true;
  if (
    custom.subTips &&
    custom.subTips.length > 0 &&
    (!settings.subTips || settings.subTips.length === 0)
  ) {
    return true;
  }
  if (custom.paperTexture && !settings.paperTexture) return true;
  const customDualTipUrl = custom.secondaryTipDataUrl || custom.dualBrushConfig?.tipDataUrl;
  if (customDualTipUrl && !settings.dualTipDataUrl && !settings.dualBrushConfig?.tipDataUrl) {
    return true;
  }
  const customDualSubTips = custom.dualSubTips || custom.dualBrushConfig?.subTips;
  if (
    customDualSubTips &&
    customDualSubTips.length > 0 &&
    (!settings.dualSubTips || settings.dualSubTips.length === 0) &&
    (!settings.dualBrushConfig?.subTips || settings.dualBrushConfig.subTips.length === 0)
  ) {
    return true;
  }
  return false;
}

async function applyHydratedCustomBrushAssets(
  presetId: string,
  custom: CspBrush
): Promise<boolean> {
  const prepared = await prepareBrushSettingsForCsp(custom).catch(() => null);
  if (!prepared) return false;
  const cur = useToolStore.getState();
  if (cur.brushSettings.preset !== presetId) return false;

  const patch: Partial<BrushSettings> = {};
  if (!cur.brushSettings.customTipDataUrl && prepared.customTipDataUrl) {
    patch.customTipDataUrl = prepared.customTipDataUrl;
  }
  if (!cur.brushSettings.customTipImage && prepared.customTipImage) {
    patch.customTipImage = prepared.customTipImage;
  }
  if (
    (!cur.brushSettings.subTips || cur.brushSettings.subTips.length === 0) &&
    prepared.subTips &&
    prepared.subTips.length > 0
  ) {
    patch.subTips = prepared.subTips;
  }
  if (
    (!cur.brushSettings.subTipImages || cur.brushSettings.subTipImages.length === 0) &&
    prepared.subTipImages &&
    prepared.subTipImages.length > 0
  ) {
    patch.subTipImages = prepared.subTipImages;
  }
  if (!cur.brushSettings.dualTipDataUrl && prepared.dualTipDataUrl) {
    patch.dualTipDataUrl = prepared.dualTipDataUrl;
  }
  if (!cur.brushSettings.dualTipImage && prepared.dualTipImage) {
    patch.dualTipImage = prepared.dualTipImage;
  }
  if (
    (!cur.brushSettings.dualSubTips || cur.brushSettings.dualSubTips.length === 0) &&
    prepared.dualSubTips &&
    prepared.dualSubTips.length > 0
  ) {
    patch.dualSubTips = prepared.dualSubTips;
  }
  if (
    (!cur.brushSettings.dualSubTipImages || cur.brushSettings.dualSubTipImages.length === 0) &&
    prepared.dualSubTipImages &&
    prepared.dualSubTipImages.length > 0
  ) {
    patch.dualSubTipImages = prepared.dualSubTipImages;
  }
  if (!cur.brushSettings.paperTexture && prepared.paperTexture) {
    patch.paperTexture = prepared.paperTexture;
  }
  if (!cur.brushSettings.paperTextureImage && prepared.paperTextureImage) {
    patch.paperTextureImage = prepared.paperTextureImage;
  }
  const mergedDual = mergeDualBrushConfigPreservingAssets(
    prepared.dualBrushConfig,
    cur.brushSettings.dualBrushConfig
  );
  if (mergedDual !== undefined && mergedDual !== cur.brushSettings.dualBrushConfig) {
    patch.dualBrushConfig = mergedDual;
  }
  if (
    cur.brushSettings.ribbonRepeatMode === undefined &&
    prepared.ribbonRepeatMode !== undefined
  ) {
    patch.ribbonRepeatMode = prepared.ribbonRepeatMode;
  }
  if (Object.keys(patch).length > 0) {
    toolStoreActions.updateBrushSettings(patch);
  }
  return true;
}

/**
 * Hydrates the active brush restored synchronously at startup.
 * Because the synchronous localStorage brush index strips heavy tip/sub-tip/dual-tip/paper
 * data URLs (kept in IndexedDB), an imported brush that was selected on previous exit starts
 * without its tip/texture assets until hydrated here. Also restores an active imported brush
 * from IndexedDB if it was missing from the localStorage lightweight index.
 */
export async function hydrateStartupActiveBrush(): Promise<void> {
  const initialState = useToolStore.getState();
  const initialTool = initialState.tool;
  const initialPresetId = initialState.brushSettings.preset;

  // Fast path: active preset is already a known custom brush in cache/localStorage index.
  if (initialPresetId && !isBuiltinEraserPresetId(initialPresetId)) {
    const cachedMatch = getCachedCustomBrushes().find((b) => b.id === initialPresetId);
    if (cachedMatch) {
      if (
        cachedMatch.deferredAssetsId ||
        isMissingCustomBrushAssetUrls(initialState.brushSettings, cachedMatch)
      ) {
        await applyHydratedCustomBrushAssets(initialPresetId, cachedMatch);
      } else {
        hydrateMissingBrushImages(initialState.brushSettings);
      }
      return;
    }
  }

  // Fallback path: saved active preset is an imported brush not yet in the synchronous
  // localStorage index (so startup fell back to the default preset). Load from IndexedDB
  // and restore it if the user has not switched brushes in the meantime.
  const savedActivePreset =
    initialTool === 'decoration' ? getActiveDecorationPresetId() : getActivePresetId();
  const isCustomId =
    Boolean(savedActivePreset) &&
    (savedActivePreset.startsWith('csp-') || savedActivePreset.startsWith('inkb-'));
  if (!isCustomId) {
    hydrateMissingBrushImages(initialState.brushSettings);
    return;
  }

  const loaded = await loadCustomBrushes().catch(() => []);
  const match = loaded.find((b) => b.id === savedActivePreset);
  if (!match) return;

  const currentState = useToolStore.getState();
  if (currentState.tool !== initialTool || currentState.brushSettings.preset !== initialPresetId) {
    return;
  }

  if (currentState.brushSettings.preset === savedActivePreset) {
    await applyHydratedCustomBrushAssets(savedActivePreset, match);
    return;
  }

  const prepared = await prepareBrushSettingsForCsp(match).catch(() => null);
  if (!prepared) return;
  const latestState = useToolStore.getState();
  if (latestState.tool !== initialTool || latestState.brushSettings.preset !== initialPresetId) {
    return;
  }
  const saved = getSavedBrushSettings(savedActivePreset);
  const mergedDual = mergeDualBrushConfigPreservingAssets(
    prepared.dualBrushConfig,
    saved?.dualBrushConfig
  );
  toolStoreActions.updateBrushSettings({
    ...NEUTRAL_BRUSH_DEFAULTS,
    ...prepared,
    ...saved,
    ...(mergedDual !== undefined ? { dualBrushConfig: mergedDual } : {}),
    preset: savedActivePreset,
  });
}

/**
 * Lazily hydrates any missing `HTMLImageElement` fields on a synchronously restored brush
 * (e.g. after switching tools or resetting a custom brush whose tip image was evicted from
 * the bounded 64-entry tip LRU) and patches `useToolStore` only if that preset is still active.
 */
export function hydrateMissingBrushImages(settings: BrushSettings): void {
  const presetId = settings.preset;
  if (!presetId) return;

  // Lazily stored custom brush (or hydrated brush whose asset URLs are not yet on `settings`):
  // load its tips/textures from IndexedDB first and patch them into the active tool state.
  const customMatch = getCachedCustomBrushes().find((b) => b.id === presetId);
  if (
    customMatch &&
    (customMatch.deferredAssetsId || isMissingCustomBrushAssetUrls(settings, customMatch))
  ) {
    void applyHydratedCustomBrushAssets(presetId, customMatch);
    return;
  }

  const missingTipUrl = !settings.customTipImage && settings.customTipDataUrl ? settings.customTipDataUrl : undefined;
  const dualTipUrl = settings.dualTipDataUrl || settings.dualBrushConfig?.tipDataUrl;
  const missingDualTipUrl =
    !settings.dualTipImage && !settings.dualBrushConfig?.tipImage && dualTipUrl
      ? dualTipUrl
      : undefined;
  const missingPaperUrl =
    !settings.paperTextureImage && settings.paperTexture && settings.paperTexture.startsWith('data:')
      ? settings.paperTexture
      : undefined;
  const needSubTips =
    Array.isArray(settings.subTips) &&
    settings.subTips.length > 0 &&
    (!settings.subTipImages || settings.subTipImages.length < settings.subTips.length);
  const dualSubTips = settings.dualBrushConfig?.subTips;
  const needDualSubTips =
    Array.isArray(dualSubTips) &&
    dualSubTips.length > 0 &&
    (!settings.dualBrushConfig?.subTipImages ||
      settings.dualBrushConfig.subTipImages.length < dualSubTips.length);

  if (!missingTipUrl && !missingDualTipUrl && !missingPaperUrl && !needSubTips && !needDualSubTips) {
    return;
  }

  void (async () => {
    const patch: Partial<BrushSettings> = {};
    const dualPatch: Partial<NonNullable<BrushSettings['dualBrushConfig']>> = {};

    if (missingTipUrl) {
      try {
        patch.customTipImage = await preloadTipImage(missingTipUrl);
      } catch {
        // ignore decode failures
      }
    }
    if (missingDualTipUrl) {
      try {
        const img = await preloadTipImage(missingDualTipUrl);
        patch.dualTipImage = img;
        if (settings.dualBrushConfig) dualPatch.tipImage = img;
      } catch {
        // ignore decode failures
      }
    }
    if (missingPaperUrl) {
      try {
        patch.paperTextureImage = await preloadTipImage(missingPaperUrl);
      } catch {
        // ignore decode failures
      }
    }
    if (needSubTips && settings.subTips) {
      const loaded = await Promise.all(
        settings.subTips.map((st) =>
          st.dataUrl ? preloadTipImage(st.dataUrl).catch(() => null) : Promise.resolve(null)
        )
      );
      const imgs = loaded.filter((im): im is HTMLImageElement => im !== null);
      if (imgs.length > 0) patch.subTipImages = imgs;
    }
    if (needDualSubTips && dualSubTips) {
      const loaded = await Promise.all(
        dualSubTips.map((st) =>
          st.dataUrl ? preloadTipImage(st.dataUrl).catch(() => null) : Promise.resolve(null)
        )
      );
      const imgs = loaded.filter((im): im is HTMLImageElement => im !== null);
      if (imgs.length > 0 && settings.dualBrushConfig) dualPatch.subTipImages = imgs;
    }

    if (Object.keys(patch).length === 0 && Object.keys(dualPatch).length === 0) return;
    const cur = useToolStore.getState();
    if (cur.brushSettings.preset !== presetId) return;
    const safePatch: Partial<BrushSettings> = {};
    if (patch.customTipImage && cur.brushSettings.customTipDataUrl === missingTipUrl) {
      safePatch.customTipImage = patch.customTipImage;
    }
    if (
      patch.dualTipImage &&
      (cur.brushSettings.dualTipDataUrl || cur.brushSettings.dualBrushConfig?.tipDataUrl) ===
        missingDualTipUrl
    ) {
      safePatch.dualTipImage = patch.dualTipImage;
    }
    if (patch.paperTextureImage && cur.brushSettings.paperTexture === missingPaperUrl) {
      safePatch.paperTextureImage = patch.paperTextureImage;
    }
    if (patch.subTipImages && cur.brushSettings.subTips === settings.subTips) {
      safePatch.subTipImages = patch.subTipImages;
    }
    const safeDualPatch: Partial<NonNullable<BrushSettings['dualBrushConfig']>> = {};
    if (
      dualPatch.tipImage &&
      (cur.brushSettings.dualTipDataUrl || cur.brushSettings.dualBrushConfig?.tipDataUrl) ===
        missingDualTipUrl
    ) {
      safeDualPatch.tipImage = dualPatch.tipImage;
    }
    if (dualPatch.subTipImages && cur.brushSettings.dualBrushConfig?.subTips === dualSubTips) {
      safeDualPatch.subTipImages = dualPatch.subTipImages;
    }
    if (Object.keys(safePatch).length === 0 && Object.keys(safeDualPatch).length === 0) return;
    const mergedDual =
      Object.keys(safeDualPatch).length > 0 && cur.brushSettings.dualBrushConfig
        ? { ...cur.brushSettings.dualBrushConfig, ...safeDualPatch }
        : cur.brushSettings.dualBrushConfig;
    toolStoreActions.updateBrushSettings({
      ...safePatch,
      ...(mergedDual ? { dualBrushConfig: mergedDual } : {}),
    });
  })();
}

/** Tip/texture images are too heavy for saved settings, so they are carried over in memory. */
const ERASER_ASSET_KEYS = [
  'customTipDataUrl',
  'customTipImage',
  'isColorTip',
  'subTips',
  'subTipImages',
  'paperTexture',
  'paperTextureImage',
  'dualTipDataUrl',
  'dualTipImage',
  'dualSubTips',
  'dualSubTipImages',
] as const;

function restoreEraserAssets(
  settings: Partial<BrushSettings>,
  last: BrushSettings | null
): Partial<BrushSettings> {
  if (!last || last.preset !== settings.preset) return settings;
  const restored: Record<string, unknown> = { ...settings };
  for (const key of ERASER_ASSET_KEYS) restored[key] = last[key];
  if (settings.dualBrushConfig) {
    restored.dualBrushConfig = mergeDualBrushConfigPreservingAssets(
      last.dualBrushConfig,
      settings.dualBrushConfig
    );
  }
  return restored as Partial<BrushSettings>;
}

/** Settings for an eraser preset, falling back to an available one if it no longer exists. */
function buildEraserBrushSettings(
  state: ToolStoreState,
  presetId: BrushPresetId,
  last: BrushSettings | null
): BrushSettings {
  const { groups, brushGroupOverrides } = useSubToolGroupStore.getState();
  let effective: Partial<BrushSettings> | null = null;
  if (!isBuiltinBrushDeleted(presetId) && isEraserSubTool(presetId, groups, brushGroupOverrides)) {
    effective = getEffectiveBrushSettings(presetId);
  }
  if (effective?.preset !== presetId) {
    effective = getEffectiveBrushSettings(getFallbackEraserPresetId());
  }
  return {
    ...state.brushSettings,
    ...restoreEraserAssets(effective, last),
    color: state.primaryColor,
    secondaryColor: state.secondaryColor,
    isTransparentInk: state.isTransparentColor,
  };
}

export const toolStoreActions = {
  selectTool(newTool: ToolType): void {
    const state = useToolStore.getState();
    const prevTool = state.tool;
    if (newTool === '3d') {
      if (prevTool !== '3d') {
        store3DActions.setPreviousToolBefore3D(prevTool);
      }
      store3DActions.setReferenceVisible(true);
      if (useDocumentStore.getState().documents.length > 0) {
        uiStoreActions.set3DLayerOpen(true);
      }
    }
    if (prevTool === newTool) return;
    if (isSelectionTool(newTool)) useToolStore.setState({ lastSelectionTool: newTool });
    if (prevTool === 'eraser') {
      useToolStore.setState({ lastEraserSettings: state.brushSettings });
    }

    const savedBrushSettings =
      prevTool === 'brush' && isValidBrushPresetId(state.brushSettings.preset)
        ? state.brushSettings
        : state.lastBrushSettings;
    const savedDecoSettings =
      prevTool === 'decoration' && isValidBrushPresetId(state.brushSettings.preset)
        ? state.brushSettings
        : state.lastDecorationSettings;
    const nextLastPaintTool: 'brush' | 'decoration' =
      prevTool === 'decoration'
        ? 'decoration'
        : prevTool === 'brush'
          ? 'brush'
          : state.lastPaintTool;

    if (newTool === 'eraser') {
      const preservedPresetId = resolveCurrentPaintPresetId(state);
      const eraserSettings = buildEraserBrushSettings(
        state,
        state.activeEraserPresetId,
        state.lastEraserSettings
      );
      useToolStore.setState({
        tool: newTool,
        activePresetId: preservedPresetId,
        activeEraserPresetId: eraserSettings.preset as BrushPresetId,
        lastPaintTool: nextLastPaintTool,
        lastBrushSettings: savedBrushSettings,
        lastDecorationSettings: savedDecoSettings,
        brushSettings: eraserSettings,
      });
      hydrateMissingBrushImages(eraserSettings);
      return;
    }

    if (newTool === 'decoration') {
      const decoPreset = resolveDecorationPresetId(state);
      const restoredDeco = buildRestoredBrushSettings(state, decoPreset, savedDecoSettings);
      const resolvedDecoId = (restoredDeco.preset || decoPreset) as BrushPresetId;
      useToolStore.setState({
        tool: 'decoration',
        activePresetId: resolvedDecoId,
        activeDecorationPresetId: resolvedDecoId,
        lastPaintTool: 'decoration',
        brushSettings: restoredDeco,
        lastBrushSettings: savedBrushSettings,
        lastDecorationSettings: restoredDeco,
      });
      hydrateMissingBrushImages(restoredDeco);
      return;
    }

    if (newTool === 'brush') {
      const brushPreset = resolveBrushPresetId(state);
      const restoredBrush = buildRestoredBrushSettings(state, brushPreset, savedBrushSettings);
      const resolvedBrushId = (restoredBrush.preset || brushPreset) as BrushPresetId;
      useToolStore.setState({
        tool: 'brush',
        activePresetId: resolvedBrushId,
        activeBrushPresetId: resolvedBrushId,
        lastPaintTool: 'brush',
        brushSettings: restoredBrush,
        lastBrushSettings: restoredBrush,
        lastDecorationSettings: savedDecoSettings,
      });
      hydrateMissingBrushImages(restoredBrush);
      return;
    }

    const needsBrushRestore =
      prevTool === 'eraser' ||
      Boolean(state.brushSettings.preset && !isValidBrushPresetId(state.brushSettings.preset));

    if (needsBrushRestore) {
      const targetIsDeco = nextLastPaintTool === 'decoration';
      const activePreset = targetIsDeco
        ? resolveDecorationPresetId(state)
        : resolveBrushPresetId(state);
      const restored = buildRestoredBrushSettings(
        state,
        activePreset,
        targetIsDeco ? savedDecoSettings : savedBrushSettings
      );
      const resolvedId = (restored.preset || activePreset) as BrushPresetId;
      useToolStore.setState({
        tool: newTool,
        activePresetId: resolvedId,
        lastPaintTool: nextLastPaintTool,
        brushSettings: restored,
        lastBrushSettings: targetIsDeco ? savedBrushSettings : restored,
        lastDecorationSettings: targetIsDeco ? restored : savedDecoSettings,
      });
      return;
    }

    useToolStore.setState({
      tool: newTool,
      lastPaintTool: nextLastPaintTool,
      lastBrushSettings: savedBrushSettings,
      lastDecorationSettings: savedDecoSettings,
    });
  },

  /** Picks an eraser preset, switching to the Eraser tool if needed. It stays the one E returns to. */
  selectEraserPreset(presetId: BrushPresetId): void {
    const targetId = migrateLegacyPresetId(presetId);
    saveActiveEraserPresetId(targetId);
    const state = useToolStore.getState();
    if (state.tool !== 'eraser') {
      useToolStore.setState({ activeEraserPresetId: targetId });
      toolStoreActions.selectTool('eraser');
      return;
    }
    if (state.activeEraserPresetId === targetId) return;
    const eraserSettings = buildEraserBrushSettings(state, targetId, state.lastEraserSettings);
    useToolStore.setState({
      activeEraserPresetId: eraserSettings.preset as BrushPresetId,
      brushSettings: eraserSettings,
      lastEraserSettings: state.brushSettings,
    });
    hydrateMissingBrushImages(eraserSettings);
  },

  setToolRaw(tool: ToolType): void {
    useToolStore.setState({ tool });
  },

  updateBrushSettings(newSettings: Partial<BrushSettings>): void {
    const state = useToolStore.getState();
    const isEraser = state.tool === 'eraser';
    const isDeco = state.tool === 'decoration';
    const next: BrushSettings = { ...state.brushSettings, ...newSettings };
    const nextValidPreset = isValidBrushPresetId(next.preset) ? next.preset : null;
    const targetPresetId = isEraser
      ? state.activeEraserPresetId
      : nextValidPreset || resolveCurrentPaintPresetId(state);
    const isEphemeralShared =
      typeof targetPresetId === 'string' && targetPresetId.startsWith('collab-shared-');

    if (!isEphemeralShared) {
      saveBrushSettingsDebounced(targetPresetId, next);
      if (!isEraser && nextValidPreset) {
        if (isDeco) {
          saveActiveDecorationPresetId(nextValidPreset);
        } else if (state.tool === 'brush') {
          saveActivePresetId(nextValidPreset);
        }
      }
    }

    useToolStore.setState({
      brushSettings: next,
      activePresetId:
        !isEraser && nextValidPreset && (state.tool === 'brush' || isDeco)
          ? nextValidPreset
          : state.activePresetId,
      activeBrushPresetId:
        !isEraser && nextValidPreset && state.tool === 'brush'
          ? nextValidPreset
          : state.activeBrushPresetId,
      activeDecorationPresetId:
        !isEraser && nextValidPreset && isDeco
          ? nextValidPreset
          : state.activeDecorationPresetId,
      lastBrushSettings:
        !isEraser && !isDeco && nextValidPreset ? next : state.lastBrushSettings,
      lastDecorationSettings:
        !isEraser && isDeco && nextValidPreset ? next : state.lastDecorationSettings,
    });
  },

  /**
   * Equips a brush grabbed/shared from a remote collaborative artist without modifying
   * or overwriting any of the local user's persisted built-in or custom brush presets.
   */
  applySharedBrush(
    settings: BrushSettings,
    targetTool: 'brush' | 'decoration' = 'brush'
  ): void {
    const state = useToolStore.getState();
    const presetId = (settings.preset || 'collab-shared-brush') as BrushPresetId;
    const nextSettings: BrushSettings = {
      ...settings,
      preset: presetId,
      color: state.primaryColor,
      secondaryColor: state.secondaryColor,
      isTransparentInk: state.isTransparentColor,
    };

    useToolStore.setState({
      tool: targetTool,
      lastEraserSettings:
        state.tool === 'eraser' ? state.brushSettings : state.lastEraserSettings,
      activePresetId: presetId,
      activeBrushPresetId:
        targetTool === 'brush' ? presetId : state.activeBrushPresetId,
      activeDecorationPresetId:
        targetTool === 'decoration' ? presetId : state.activeDecorationPresetId,
      lastPaintTool: targetTool,
      brushSettings: nextSettings,
      lastBrushSettings:
        targetTool === 'brush' ? nextSettings : state.lastBrushSettings,
      lastDecorationSettings:
        targetTool === 'decoration' ? nextSettings : state.lastDecorationSettings,
    });
  },

  addRecentColor(color: string): void {
    const state = useToolStore.getState();
    const { list, changed } = pushColorHistory(state.recentColors, color);
    if (!changed) return;
    useToolStore.setState({ recentColors: list });
    persistRecentColors(list);
  },

  removeRecentColor(color: string): void {
    const normalized = normalizeHistoryHex(color);
    if (!normalized) return;
    const state = useToolStore.getState();
    const next = state.recentColors.filter((c) => c.toLowerCase() !== normalized);
    if (next.length === state.recentColors.length) return;
    useToolStore.setState({ recentColors: next });
    persistRecentColors(next);
  },

  clearRecentColors(): void {
    const state = useToolStore.getState();
    if (state.recentColors.length === 0) {
      persistRecentColors([]);
      return;
    }
    useToolStore.setState({ recentColors: [] });
    persistRecentColors([]);
  },

  setPrimaryColor(color: string, commit = true, colorModeOverride?: CanvasColorMode): void {
    const mode = colorModeOverride ?? useDocumentStore.getState().colorMode;
    const effective = enforceColorMode(color, mode);
    const state = useToolStore.getState();
    const isEraser = state.tool === 'eraser';
    const isDeco = state.tool === 'decoration';

    const nextBrush: BrushSettings = {
      ...state.brushSettings,
      color: effective,
      isTransparentInk: false,
    };
    const targetPresetId = isEraser
      ? state.activeEraserPresetId
      : isValidBrushPresetId(nextBrush.preset)
        ? nextBrush.preset
        : resolveCurrentPaintPresetId(state);
    if (typeof targetPresetId !== 'string' || !targetPresetId.startsWith('collab-shared-')) {
      saveBrushSettingsDebounced(targetPresetId, nextBrush);
    }

    const historyResult = commit
      ? pushColorHistory(state.recentColors, effective)
      : { list: state.recentColors, changed: false };
    const nextRecent = historyResult.list;

    let nextActiveGradientMesh = state.activeGradientMesh;
    if (
      state.tool === 'gradient' &&
      state.gradientSettings.type === 'mesh' &&
      state.activeGradientMesh
    ) {
      const selectedMeshIndices = getSelectedMeshNodeIndices(state.activeGradientMesh);
      if (selectedMeshIndices.length > 0) {
        nextActiveGradientMesh = updateGradientMeshNodes(
          state.activeGradientMesh,
          selectedMeshIndices,
          { color: effective }
        );
      }
    }

    useToolStore.setState({
      primaryColor: effective,
      isTransparentColor: false,
      brushSettings: nextBrush,
      lastBrushSettings:
        !isEraser && !isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastBrushSettings,
      lastDecorationSettings:
        !isEraser && isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastDecorationSettings,
      recentColors: nextRecent,
      activeGradientMesh: nextActiveGradientMesh,
    });

    if (historyResult.changed) {
      persistRecentColors(nextRecent);
    }

    if (isEraser) {
      toolStoreActions.selectTool(state.lastPaintTool || 'brush');
    }
  },

  setSecondaryColor(color: string, commit = true, colorModeOverride?: CanvasColorMode): void {
    const mode = colorModeOverride ?? useDocumentStore.getState().colorMode;
    const effective = enforceColorMode(color, mode);
    const state = useToolStore.getState();
    const isEraser = state.tool === 'eraser';
    const isDeco = state.tool === 'decoration';

    const nextBrush: BrushSettings = {
      ...state.brushSettings,
      secondaryColor: effective,
    };
    const targetPresetId = isEraser
      ? state.activeEraserPresetId
      : isValidBrushPresetId(nextBrush.preset)
        ? nextBrush.preset
        : resolveCurrentPaintPresetId(state);
    if (typeof targetPresetId !== 'string' || !targetPresetId.startsWith('collab-shared-')) {
      saveBrushSettingsDebounced(targetPresetId, nextBrush);
    }

    const historyResult = commit
      ? pushColorHistory(state.recentColors, effective)
      : { list: state.recentColors, changed: false };
    const nextRecent = historyResult.list;

    useToolStore.setState({
      secondaryColor: effective,
      brushSettings: nextBrush,
      lastBrushSettings:
        !isEraser && !isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastBrushSettings,
      lastDecorationSettings:
        !isEraser && isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastDecorationSettings,
      recentColors: nextRecent,
    });

    if (historyResult.changed) {
      persistRecentColors(nextRecent);
    }
  },

  swapColors(colorModeOverride?: CanvasColorMode): void {
    const mode = colorModeOverride ?? useDocumentStore.getState().colorMode;
    const state = useToolStore.getState();
    const isEraser = state.tool === 'eraser';
    const isDeco = state.tool === 'decoration';
    const prevPrimary = state.primaryColor;
    const effectivePrimary = enforceColorMode(state.secondaryColor, mode);
    const nextBrush: BrushSettings = {
      ...state.brushSettings,
      color: effectivePrimary,
      secondaryColor: prevPrimary,
      isTransparentInk: false,
    };
    const targetPresetId = isEraser
      ? state.activeEraserPresetId
      : isValidBrushPresetId(nextBrush.preset)
        ? nextBrush.preset
        : resolveCurrentPaintPresetId(state);
    if (typeof targetPresetId !== 'string' || !targetPresetId.startsWith('collab-shared-')) {
      saveBrushSettingsDebounced(targetPresetId, nextBrush);
    }

    const historyResult = pushColorHistory(state.recentColors, effectivePrimary);
    const nextRecent = historyResult.list;

    useToolStore.setState({
      primaryColor: effectivePrimary,
      secondaryColor: prevPrimary,
      isTransparentColor: false,
      brushSettings: nextBrush,
      lastBrushSettings:
        !isEraser && !isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastBrushSettings,
      lastDecorationSettings:
        !isEraser && isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastDecorationSettings,
      recentColors: nextRecent,
    });

    if (historyResult.changed) {
      persistRecentColors(nextRecent);
    }

    if (isEraser) {
      toolStoreActions.selectTool(state.lastPaintTool || 'brush');
    }
  },

  toggleTransparentColor(): boolean {
    const state = useToolStore.getState();
    const isEraser = state.tool === 'eraser';
    const isDeco = state.tool === 'decoration';
    const next = !state.isTransparentColor;
    const nextBrush: BrushSettings = {
      ...state.brushSettings,
      isTransparentInk: next,
    };
    const targetPresetId = isEraser
      ? state.activeEraserPresetId
      : isValidBrushPresetId(nextBrush.preset)
        ? nextBrush.preset
        : resolveCurrentPaintPresetId(state);
    if (typeof targetPresetId !== 'string' || !targetPresetId.startsWith('collab-shared-')) {
      saveBrushSettingsDebounced(targetPresetId, nextBrush);
    }

    useToolStore.setState({
      isTransparentColor: next,
      brushSettings: nextBrush,
      lastBrushSettings:
        !isEraser && !isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastBrushSettings,
      lastDecorationSettings:
        !isEraser && isDeco && isValidBrushPresetId(nextBrush.preset)
          ? nextBrush
          : state.lastDecorationSettings,
    });
    return next;
  },

  resetDefaultColors(colorModeOverride?: CanvasColorMode): void {
    toolStoreActions.setPrimaryColor('#000000', true, colorModeOverride);
    toolStoreActions.setSecondaryColor('#ffffff', false, colorModeOverride);
  },

  setQuickModifiers(patch: Partial<QuickModifiersState>): void {
    useToolStore.setState((prev) => ({
      quickModifiers: { ...prev.quickModifiers, ...patch },
    }));
  },

  setSelectionMode(selectionMode: SelectionCombineMode): void {
    useToolStore.setState({ selectionMode });
  },

  updateWandSettings(patch: Partial<WandSettings>): void {
    useToolStore.setState((prev) => ({
      wandSettings: { ...prev.wandSettings, ...patch },
    }));
  },

  updateFillSettings(patch: Partial<FillSettings>): void {
    useToolStore.setState((prev) => ({
      fillSettings: { ...prev.fillSettings, ...patch },
    }));
  },

  updateTextSettings(patch: Partial<TextSettings>): void {
    useToolStore.setState((prev) => {
      const sanitizedStyle = extractPersistableTextStyle(patch);
      const next: TextSettings = {
        ...prev.textSettings,
        ...sanitizedStyle,
        text: patch.text !== undefined ? patch.text : prev.textSettings.text,
      };
      saveTextSettings(next);
      return { textSettings: next };
    });
  },

  resetTextSettings(): void {
    const next: TextSettings = { ...DEFAULT_TEXT_SETTINGS };
    saveTextSettings(next);
    interactiveToolBridge.fontChoice = undefined;
    useToolStore.setState({ textSettings: next });
  },

  updateFrameSettings(patch: Partial<FrameSettings>): void {
    useToolStore.setState((prev) => ({
      frameSettings: { ...prev.frameSettings, ...patch },
    }));
  },

  updateLiquifySettings(patch: Partial<LiquifySettings>): void {
    useToolStore.setState((prev) => {
      const next = { ...prev.liquifySettings, ...patch };
      if (patch.target !== undefined) {
        next.multiLayer = patch.target === 'visible';
      } else if (patch.multiLayer !== undefined) {
        next.target = patch.multiLayer ? 'visible' : 'current';
      }
      safeLocalStorageSetItem('ink_studio_liquify_settings', JSON.stringify(next), 'liquify settings');
      return { liquifySettings: next };
    });
  },

  updateShapeSettings(patch: Partial<ShapeSettings>): void {
    useToolStore.setState((prev) => {
      const next = { ...prev.shapeSettings, ...patch };
      safeLocalStorageSetItem('ink_studio_shape_settings', JSON.stringify(next), 'shape settings');
      return { shapeSettings: next };
    });
  },

  updateGradientSettings(patch: Partial<GradientSettings>): void {
    useToolStore.setState((prev) => {
      const next = { ...prev.gradientSettings, ...patch };
      safeLocalStorageSetItem('ink_studio_gradient_settings', JSON.stringify(next), 'gradient settings');
      return { gradientSettings: next };
    });
  },

  updateRetouchSettings(patch: Partial<RetouchSettings>): void {
    useToolStore.setState((prev) => {
      const next = { ...prev.retouchSettings, ...patch };
      safeLocalStorageSetItem('ink_studio_retouch_settings', JSON.stringify(next), 'retouch settings');
      return { retouchSettings: next };
    });
  },

  updatePenSettings(patch: Partial<PenToolSettings>): void {
    useToolStore.setState((prev) => {
      const next = { ...prev.penSettings, ...patch };
      safeLocalStorageSetItem('ink_studio_pen_settings', JSON.stringify(next), 'pen settings');
      return { penSettings: next };
    });
  },

  setActiveGradientMesh(
    updater:
      | GradientMeshState
      | null
      | ((prev: GradientMeshState | null) => GradientMeshState | null)
  ): void {
    useToolStore.setState((prev) => ({
      activeGradientMesh:
        typeof updater === 'function' ? updater(prev.activeGradientMesh) : updater,
    }));
  },

  updateActiveGradientMeshNode(index: number, patch: { color?: string; opacity?: number }): void {
    toolStoreActions.updateActiveGradientMeshNodes([index], patch);
  },

  updateActiveGradientMeshNodes(
    indices: readonly number[],
    patch: { color?: string; opacity?: number }
  ): void {
    useToolStore.setState((prev) => {
      const mesh = prev.activeGradientMesh;
      if (!mesh || indices.length === 0) return prev;
      const updated = updateGradientMeshNodes(mesh, indices, patch);
      return updated === mesh ? prev : { activeGradientMesh: updated };
    });
  },

  rotateActiveGradientMesh(deltaDeg: number): void {
    useToolStore.setState((prev) => {
      const mesh = prev.activeGradientMesh;
      if (!mesh) return prev;
      return { activeGradientMesh: rotateGradientMeshVertices(mesh, deltaDeg) };
    });
  },

  setActiveGradientMeshRotation(targetDeg: number): void {
    useToolStore.setState((prev) => {
      const mesh = prev.activeGradientMesh;
      if (!mesh) return prev;
      return { activeGradientMesh: setGradientMeshRotation(mesh, targetDeg) };
    });
  },

  selectAllActiveGradientMeshNodes(): void {
    useToolStore.setState((prev) => {
      const mesh = prev.activeGradientMesh;
      if (!mesh) return prev;
      return { activeGradientMesh: selectAllGradientMeshNodes(mesh) };
    });
  },

  clearActiveGradientMeshSelection(): void {
    useToolStore.setState((prev) => {
      const mesh = prev.activeGradientMesh;
      if (!mesh) return prev;
      return { activeGradientMesh: setGradientMeshSelection(mesh, []) };
    });
  },

  invertActiveGradientMeshSelection(): void {
    useToolStore.setState((prev) => {
      const mesh = prev.activeGradientMesh;
      if (!mesh) return prev;
      return { activeGradientMesh: invertGradientMeshSelection(mesh) };
    });
  },

  setIsPickingCloneSource(picking: boolean): void {
    useToolStore.setState({ isPickingCloneSource: picking });
  },

  setCloneSourceAnchor(anchor: Point2D | null): void {
    useToolStore.setState({ cloneSourceAnchor: anchor });
  },

  setActivePenSessionMeta(
    pointCount: number,
    closed: boolean,
    selectedAnchor: number | null
  ): void {
    useToolStore.setState({
      activePenPointCount: pointCount,
      activePenClosed: closed,
      activePenSelectedAnchor: selectedAnchor,
    });
  },

  setSelectedFramePanel(style: SelectedFramePanelStyle | null): void {
    useToolStore.setState({ selectedFramePanel: style });
  },
};

export interface InteractiveToolActionsBridge {
  initGradientMesh?: () => void;
  applyGradientMesh?: () => void;
  cancelGradientMesh?: () => void;
  commitPenPath?: () => void;
  cancelPenPath?: () => void;
  toggleClosePenPath?: () => void;
  deleteSelectedPenAnchor?: () => void;
  toggleSelectedPenAnchorSmooth?: () => void;
  updateSelectedFramePanel?: (patch: Partial<SelectedFramePanelStyle>) => void;
  deleteSelectedFramePanel?: () => void;
  /** Set while a text editor waits for its font: keys belong to it. */
  cancelTextOpening?: () => void;
  /** Stands for the text in the editor: another object for each text that is opened. */
  openText?: { isNew: boolean };
  /** Counts the texts stored by the editor. */
  textsStored: number;
  /** The newest font choice that is not applied yet; a reset of the style takes it back. */
  fontChoice?: object;
}

export const interactiveToolBridge: InteractiveToolActionsBridge = { textsStored: 0 };
