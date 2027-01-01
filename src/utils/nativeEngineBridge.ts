import type {
  BlendMode,
  BrushSettings,
  CanvasColorMode,
  CanvasDimensions,
  CanvasTextureSettings,
  DocumentStateDelta,
  ExpressionColor,
  HistoryItemMeta,
  LayerColorLabel,
  LayerItem,
  LayerType,
  ToolType,
  VectorStroke,
  TonePosterizeStep,
} from '../types/editor';
import type { CelFolder } from './celFolder';
import { insertLayerFromSnapshot } from './layerSnapshot';
import { applyStrokeListChange, strokeListChange, type StrokeListChange } from './vectorEngine';
import type { PerspectiveRuler, StraightRuler } from '../types/perspective';
import type {
  ModifierAction,
  ModifierKeySettings,
  PressureCurveSettings,
} from '../types/settings';
import { resolveDualBrushConfig } from './dualBrushConfig';
import { isBuiltinSurfaceTextureUrl } from './proceduralBrushTips';
import {
  webClearLayerQuad,
  webClearNeighborPageSlots,
  webClearWorldLayout,
  webIngestDirtyRect,
  webOpenInkBytes,
  webSetLayerQuad,
  webSetNeighborPageSlots,
  webSetNeighborSlotTexture,
  webSetWorldLayout,
} from './wasmEngineClient';
import {
  isEngineBackendActive,
  isWebEngineEnabled,
  isWebEngineMode,
  pushPenSamplesWeb,
  pushTouchSamplesWeb,
  waitForWebEngineReady,
  webEngineReadyState,
  webInvoke,
  webListen,
} from './engineTransport';
import { wrapRawBodyForAndroid } from '../njn/bridgeHelpers';

export type ToneAreaDisplay = 'off' | 'selected' | 'all';
type ToneDotShape = NonNullable<LayerItem['toneDotShape']>;
type ToneDensityType = NonNullable<LayerItem['toneDensityType']>;

export interface NativeViewportRect {
  xPx: number;
  yPx: number;
  widthPx: number;
  heightPx: number;
  dpr: number;
  visible: boolean;
}

export interface NativeUiRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeCameraState {
  panX: number;
  panY: number;
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
}

export interface NativeCameraEvent extends NativeCameraState {
  commit: boolean;
}

export interface NativeCursorConfig {
  size: number;
  thicknessRatio: number;
  thicknessVertical: boolean;
  tipAngleDeg: number;
  isSquare: boolean;
  visible: boolean;
  /** Draw the uploaded brush-tip silhouette (see `setNativeCursorShape`) instead of an ellipse. */
  useTipShape?: boolean;
  /** Tip image aspect ratio (`height / width`). */
  tipAspect?: number;
  /** Live input that rotates the cursor, mirroring the brush's angle dynamics. */
  rotationSource?: 'none' | 'direction' | 'tilt' | 'twist';
  /** Static silhouette orientation offset in degrees. */
  orientationOffsetDeg?: number;
}

export interface NativeCursorShape {
  width: number;
  height: number;
  /** Row-major signed distances in texels (negative inside), quantized `* 16`. */
  sdf: number[];
  contentScale: [number, number];
}

export interface NativeBrushParams {
  size: number;
  opacity: number;
  hardness: number;
  spacing: number;
  minSizeRatio: number;
  usePressureSize: boolean;
  usePressureOpacity: boolean;
  color: [number, number, number, number];
  isEraser: boolean;
}

export type NativeToolKind =
  | 'brush'
  | 'decoration'
  | 'eraser'
  | 'select-pen'
  | 'select-eraser'
  | 'liquify'
  | 'retouch'
  | 'other';
export type NativeWheelNavMode = 'zoom' | 'scroll' | 'brush-size';

export interface NativeModifierKeyBindings {
  space: ModifierAction;
  shift: ModifierAction;
  ctrl: ModifierAction;
  alt: ModifierAction;
  ctrlSpace: ModifierAction;
  shiftSpace: ModifierAction;
  altSpace: ModifierAction;
  ctrlAlt: ModifierAction;
  shiftAlt: ModifierAction;
  rightClick: ModifierAction;
  middleClick: ModifierAction;
  stylusButton1: ModifierAction;
  stylusButton2: ModifierAction;
}

export interface NativeInteractionPolicy {
  activeTool: NativeToolKind;
  nativeStrokeEnabled: boolean;
  wheelMode: NativeWheelNavMode;
  textInputFocused: boolean;
  workspaceInteracting: boolean;
  modalOpen: boolean;
  /** User-remapped keyboard, mouse, and stylus barrel modifier bindings (`crates/ink-engine::ModifierKeyBindings`). */
  modifierKeys?: NativeModifierKeyBindings;
}

export type NativeSymmetryMode =
  | 'off'
  | 'vertical'
  | 'horizontal'
  | 'quadrant'
  | 'radial'
  | 'kaleidoscope';

export interface NativeSymmetryRulerConfig {
  enabled: boolean;
  visible: boolean;
  mode: NativeSymmetryMode;
  /** Center X (normalized `[0..1]` in `localStorage`/DOM events; document pixels when sent to Rust). */
  centerX: number;
  /** Center Y (normalized `[0..1]` in `localStorage`/DOM events; document pixels when sent to Rust). */
  centerY: number;
  /** Axis rotation angle in degrees (clockwise in document Y-down coordinates). */
  angleDeg: number;
  /** Sector count for `radial` / `kaleidoscope` modes (clamped `2..=16`). */
  radialCount: number;
}

export type NativeStabilizerMode = 'weighted-ema' | 'pull-string';

export interface NativeStabilizerModeConfig {
  mode: NativeStabilizerMode;
  pullStringRadiusPx: number;
}

export interface NativeCursorProOptions {
  showCenterDot: boolean;
  showCrosshair: boolean;
  showDirectionTick: boolean | null;
  centerDotMinRadiusCss: number;
}

export interface NativeEngineStatus {
  active: boolean;
  initializing: boolean;
  initError: string | null;
  adapterName: string;
  backend: string;
  compositionMode: string;
  logPath: string;
  /** Log of the previous launch (survives a hard crash and restart). */
  previousLogPath?: string;
  /** CPU renderer forced because an earlier launch closed while DirectX 12 was starting. */
  gpuCrashFallback?: boolean;
}

export interface NativeEngineDiagnostics {
  ready: boolean;
  adapterName: string;
  backend: string;
  presentMode: string;
  fps: number;
  frameTimeMs: number;
  inputToPresentMs: number;
  swapchainWidth: number;
  swapchainHeight: number;
  docWidth: number;
  docHeight: number;
  activeStrokeDabs: number;
  totalFramesRendered: number;
  deviceLostRecoveries: number;
  maxFrameLatency: number;
  compositionMode: string;
  gpuVramUsedBytes?: number;
  gpuVramBudgetBytes?: number;
  gpuTilesResident?: number;
  gpuTilesCapacity?: number;
  stackCacheHits?: number;
  stackCacheRebuilds?: number;
  isIdle?: boolean;
  colorAtlasGrows?: number;
  colorAtlasEvictions?: number;
  validationErrorCount?: number;
  totalAllocatedVramBytes?: number;
  syncReadbackMs?: number;
  droppedEvents?: number;
  /** Why the last DX12 device-lost recovery happened (wgpu error / D3D12 removed reason). */
  lastDeviceLostReason?: string;
}

export interface NativeSoftProofConfig {
  enabled: boolean;
  standard: 'japan-color-2001' | 'us-web-coated-swop' | 'iso-coated-v2';
  gamutWarning: boolean;
  gamutWarningColor: string;
}

export interface NativeOnionSkinFrame {
  layerId: string;
  tint: [number, number, number];
  opacity: number;
}

/** Where a layer or folder is drawn, relative to where its pixels are. */
export interface NativeLayerPose {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  pivotX: number;
  pivotY: number;
}

export interface NativeCompositorDisplayConfig {
  showCheckerboard: boolean;
  matteColor: [number, number, number, number];
  softProof: NativeSoftProofConfig;
  valueCheckEnabled: boolean;
  /** Which tones show the area they cover */
  toneArea?: ToneAreaDisplay;
  showPixelGrid: boolean;
  showCanvasShadow: boolean;
  onionSkinFrames: NativeOnionSkinFrame[];
  celVisibilityOverrides: Record<string, boolean>;
  layerPoses: Record<string, NativeLayerPose>;
  autoCreateCelForFrame?: number | null;
  autoCreateCelFolder?: CelFolder | null;
  layerStackCaching: boolean;
  renderScale?: number;
}

/** Renders the canvas as seen by this camera, in place of the whole canvas or a region. */
export interface NativeFlattenView {
  width: number;
  height: number;
  camera: {
    panX: number;
    panY: number;
    zoom: number;
    rotation: number;
    flipX: boolean;
    flipY: boolean;
  };
}

/** Where everything is at one moment of a frame with motion blur */
export interface NativeFlattenMoment {
  view?: NativeFlattenView;
  layerPoses: Record<string, NativeLayerPose>;
}

export interface NativeFlattenOptions {
  view?: NativeFlattenView;
  maxDim?: number;
  region?: { x: number; y: number; width: number; height: number };
  fillWhiteBackground?: boolean;
  showCheckerboard?: boolean;
  applySoftProof?: boolean;
  softProof?: NativeSoftProofConfig;
  applyValueCheck?: boolean;
  celVisibilityOverrides?: Record<string, boolean>;
  layerPoses?: Record<string, NativeLayerPose>;
  /** The frame is the mean of these, which replace `view` and `layerPoses` */
  moments?: NativeFlattenMoment[];
  onionSkinFrames?: NativeOnionSkinFrame[];
}

export interface NativeFlattenedImage {
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
}

export interface NativePointerStatEvent {
  docX: number | null;
  docY: number | null;
  pressure: number;
}

export interface NativeWebviewPenSample {
  physX: number;
  physY: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  timestampMs: number;
  phase: 0 | 1 | 2 | 3 | 4;
  isEraser?: boolean;
  spaceKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export interface NativeWebviewTouchSample {
  physX: number;
  physY: number;
  pressure?: number;
  timestampMs: number;
  phase: 1 | 2 | 3 | 4;
  isEraser?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

// ---------------------------------------------------------------------------
// Phase 2: Rust Document Store, Layer Tree, CoW History & Tiered Memory Types
// ---------------------------------------------------------------------------

export interface NativeLayerNodeMeta {
  id: string;
  name: string;
  type: LayerType;
  visible: boolean;
  opacity: number;
  blendMode: BlendMode;
  locked: boolean;
  alphaLocked?: boolean;
  clipped?: boolean;
  collapsed?: boolean;
  parentId: string | null;
  isReference?: boolean;
  colorLabel?: LayerColorLabel;
  backgroundColor?: string;
  thumbnailUrl?: string;
  isToneLayer?: boolean;
  toneEnabled?: boolean;
  toneFrequency?: number;
  toneAngle?: number;
  toneDotShape?: ToneDotShape;
  toneDensity?: number;
  toneDensityType?: ToneDensityType;
  toneNoiseSize?: number;
  toneNoiseFactor?: number;
  toneOffsetX?: number;
  toneOffsetY?: number;
  toneTextureId?: string;
  toneTextureScale?: number;
  toneTextureMix?: number;
  toneTextureInvert?: boolean;
  toneReflectOpacity?: boolean;
  toneWhite?: boolean;
  tonePosterize?: TonePosterizeStep[];
  layerColorEnabled?: boolean;
  layerColor?: string;
  layerSubColor?: string;
  expressionColor?: ExpressionColor;
  monoThreshold?: number;
  monoExpressBlack?: boolean;
  monoExpressWhite?: boolean;
  hasMask?: boolean;
  maskEnabled?: boolean;
  maskLinked?: boolean;
  maskThumbnailUrl?: string;
  maskVersion?: number;
  adjustmentData?: unknown;
  styles?: unknown;
  comicFrames?: unknown;
  textData?: unknown;
  vectorStrokes?: unknown;
}

export interface NativeLayerPropsPatch {
  name?: string;
  visible?: boolean;
  opacity?: number;
  blendMode?: BlendMode;
  locked?: boolean;
  alphaLocked?: boolean;
  clipped?: boolean;
  collapsed?: boolean;
  parentId?: string | null;
  isReference?: boolean;
  colorLabel?: LayerColorLabel;
  isToneLayer?: boolean;
  toneEnabled?: boolean;
  toneFrequency?: number;
  toneAngle?: number;
  toneDotShape?: ToneDotShape;
  toneDensity?: number;
  toneDensityType?: ToneDensityType;
  toneNoiseSize?: number;
  toneNoiseFactor?: number;
  toneOffsetX?: number;
  toneOffsetY?: number;
  toneTextureId?: string;
  toneTextureScale?: number;
  toneTextureMix?: number;
  toneTextureInvert?: boolean;
  toneReflectOpacity?: boolean;
  toneWhite?: boolean;
  tonePosterize?: TonePosterizeStep[];
  layerColorEnabled?: boolean;
  layerColor?: string;
  layerSubColor?: string;
  expressionColor?: ExpressionColor;
  monoThreshold?: number;
  monoExpressBlack?: boolean;
  monoExpressWhite?: boolean;
  maskEnabled?: boolean;
  maskLinked?: boolean;
  adjustmentData?: unknown;
  styles?: unknown;
  comicFrames?: unknown;
  textData?: unknown;
  vectorStrokes?: unknown;
  recordHistory?: boolean;
  historyLabel?: string;
  coalesceKey?: string;
}

export interface NativeHistoryStateSnapshot {
  entries: HistoryItemMeta[];
  /** Legacy alias kept optional for mocks/backward compatibility. */
  items?: HistoryItemMeta[];
  index: number;
  canUndo: boolean;
  canRedo: boolean;
}

/**
 * Safely extracts the ordered history entry list from a Rust `HistoryStateSnapshot`
 * (which serializes `entries`, while older TS mocks may supply `items`).
 */
export function getHistorySnapshotEntries(
  snap: NativeHistoryStateSnapshot | null | undefined
): HistoryItemMeta[] {
  if (!snap) return [];
  if (Array.isArray(snap.entries)) return snap.entries;
  if (Array.isArray(snap.items)) return snap.items;
  return [];
}

export interface NativeDocumentMetaSnapshot {
  id: string;
  name: string;
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  defaultToneFrequency: number;
  layers: NativeLayerNodeMeta[];
  activeLayerId: string | null;
  history: NativeHistoryStateSnapshot;
  workTimeMs: number;
  previewDataUrl?: string | null;
  perspectiveRuler?: unknown;
  straightRuler?: unknown;
  animationTimeline?: unknown;
  timelapse?: unknown;
  canvasTexture?: CanvasTextureSettings | null;
}

export interface NativeOpenDocumentResult {
  doc: NativeDocumentMetaSnapshot;
  previewDataUrl: string | null;
  sourceFormat: string;
  fileSizeBytes?: number;
  skippedCorrectionLayers?: number;
}

export interface NativeSaveInkResult {
  path: string | null;
  bytesWritten: number;
  previewDataUrl: string | null;
  tileCount: number;
  maskCount: number;
}

export interface NativeSelectiveUndoOutcome {
  applied: boolean;
  strokeId?: string | null;
  layerId?: string | null;
  contestedTileCount: number;
  preservedPeerEdits: boolean;
  history: NativeHistoryStateSnapshot;
}

export interface NativeHistoryMutationResult {
  doc: NativeDocumentMetaSnapshot;
  dimensionsChanged: boolean;
  layersChanged: boolean;
  changedLayerIds: string[];
  documentStateDelta?: unknown;
  selectiveOutcome?: NativeSelectiveUndoOutcome;
  /**
   * Exact raster tiles per layer that changed OR became empty in this history step. Streaming
   * exactly these coords sends the changed tiles plus `TILE_CODEC_EMPTY` tombstones for the
   * cleared ones, and nothing else of the layer.
   */
  changedTiles?: Record<string, { tx: number; ty: number }[]>;
  /** Layers whose mask changed (peers need a mask packet, not raster tiles). */
  changedMaskLayerIds?: string[];
  /** What changed in the stroke lists of vector layers, in the order it was applied. */
  strokeChanges?: { layerId: string; change: StrokeListChange }[];
  /** Tiles where a collaborator's pixels were kept by the conflict-aware merge. */
  contestedTileCount?: number;
  preservedPeerEdits?: boolean;
  /** CoW capture of `changedTiles` taken inside the history step (collab sessions only). */
  collabCaptureId?: number;
}

export interface NativeMemoryStats {
  ramRawBytes: number;
  ramLz4Bytes: number;
  ramTotalBytes: number;
  ramBudgetBytes: number;
  diskPagedTiles: number;
  diskPagedLogicalBytes: number;
  vramUsedBytes: number;
  vramBudgetBytes: number;
  vramSlotsUsed: number;
  vramSlotsCapacity: number;
  solidTileCount: number;
  rawTileCount: number;
  lz4TileCount: number;
  totalTileCount: number;
  historyEntryCount: number;
  openDocumentCount: number;
  /** Only on `native_engine_purge_memory`: RAM the purge freed. */
  freedBytes?: number;
}

export interface NativeMemoryBudgetInput {
  ramBudgetMb?: number;
  vramBudgetMb?: number;
  maxHistorySteps?: number;
  offloadInactiveTabs?: boolean;
}

export interface NativeThumbnailUpdate {
  layerId: string;
  thumbnailUrl?: string;
  maskThumbnailUrl?: string;
}

export interface NativeHistoryEvent {
  docId: string;
  history: NativeHistoryStateSnapshot;
}

export interface NativeThumbnailsEvent {
  docId: string;
  updates: NativeThumbnailUpdate[];
}

export interface NativeCommittedStrokePoint {
  x: number;
  y: number;
  pressure: number;
  width: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  timestampMs: number;
  isCorner?: boolean;
}

export interface NativeStrokeCommittedEvent {
  docId: string;
  layerId: string;
  entryId: string;
  dirtyRect: { x: number; y: number; width: number; height: number };
  history: NativeHistoryStateSnapshot;
  points: NativeCommittedStrokePoint[];
  /** Real history stroke id (`stroke-<seed>`), the same id the Rust history entry carries. */
  strokeId?: string;
  /** The stroke painted the layer mask: peers need the mask, not raster tiles. */
  isMask?: boolean;
  /** Exact raster tile coords the stroke changed (incl. tiles that became empty). */
  touchedCoords?: { tx: number; ty: number }[];
  /** CoW capture of `touchedCoords` taken inside the commit (collab sessions only). */
  collabCaptureId?: number;
}

/**
 * Author side of a live collab stroke (only while collab points are enabled). `strokeId` is the
 * same `stroke-<seed>` the later `stroke-committed` event / history entry carries.
 */
export interface NativeCollabLiveStrokeStartEvent {
  docId: string;
  layerId: string;
  strokeId: string;
  firstPoint: NativeCommittedStrokePoint;
  /** Symmetry ruler in document pixels, when one was active for this stroke. */
  symmetryRuler?: NativeSymmetryRulerConfig | null;
}

export interface NativeCollabLiveStrokeChunkEvent {
  docId: string;
  layerId: string;
  strokeId: string;
  points: NativeCommittedStrokePoint[];
}

export interface NativeCollabLiveStrokeCancelEvent {
  docId: string;
  layerId: string;
  strokeId: string;
}

export interface NativeAutoCreatedCelEvent {
  docId: string;
  frameIndex: number;
  layer: NativeLayerNodeMeta;
  folder: CelFolder | null;
}

export interface NativeTimelapseCaptureResult {
  width: number;
  height: number;
  bytes: number;
  frameIndex: number;
}

export interface NativeRecoveryCheckpointResult {
  snapshotBytes: number;
  thumbnailBytes: number;
}

const EVENT_CAMERA = 'native-engine://camera';
const EVENT_DIAGNOSTICS = 'native-engine://diagnostics';
const EVENT_POINTER_STAT = 'native-engine://pointer-stat';
const EVENT_HISTORY = 'native-engine://history';
const EVENT_THUMBNAILS = 'native-engine://thumbnails';
const EVENT_STROKE_COMMITTED = 'native-engine://stroke-committed';
const EVENT_COLLAB_LIVE_STROKE_START = 'native-engine://collab-live-stroke-start';
const EVENT_COLLAB_LIVE_STROKE_CHUNK = 'native-engine://collab-live-stroke-chunk';
const EVENT_COLLAB_LIVE_STROKE_CANCEL = 'native-engine://collab-live-stroke-cancel';
const EVENT_DOC_PIXELS_CHANGED = 'native-engine://doc-pixels-changed';
const EVENT_COLLAB_LOCAL_PIXELS = 'native-engine://collab-local-pixels';
const EVENT_SELECTION_CHANGED = 'native-engine://selection-changed';
const EVENT_AUTO_CREATED_CEL = 'native-engine://auto-created-cel';
const EVENT_VIEWPORT_INVALIDATED = 'native-engine://viewport-invalidated';
const EVENT_DEVICE_RECOVERED = 'native-engine://device-recovered';
const EVENT_READY = 'native-engine://ready';

// Cross-worker studio DOM event & storage contracts
export const OCCLUDERS_DIRTY_EVENT = 'ink:occluders-dirty';
export const EYEDROPPER_LOUPE_EVENT = 'ink:eyedropper-loupe';
export const ACTION_TOAST_EVENT = 'ink:action-toast';
export const SYMMETRY_RULER_STORAGE_KEY = 'inkstudio:symmetryRuler';
export const SYMMETRY_RULER_CHANGE_EVENT = 'ink:symmetry-ruler-change';
export const STABILIZER_MODE_STORAGE_KEY = 'inkstudio:stabilizerMode';
export const STABILIZER_MODE_CHANGE_EVENT = 'ink:stabilizer-mode-change';
export const CURSOR_PRO_OPTIONS_STORAGE_KEY = 'inkstudio:cursorProOptions';
export const CURSOR_PRO_OPTIONS_CHANGE_EVENT = 'ink:cursor-pro-options-change';
export const EYEDROPPER_OPTIONS_CHANGE_EVENT = 'ink:eyedropper-options-change';

export const DEFAULT_SYMMETRY_RULER_PREF: NativeSymmetryRulerConfig = {
  enabled: false,
  visible: true,
  mode: 'vertical',
  centerX: 0.5,
  centerY: 0.5,
  angleDeg: 0,
  radialCount: 6,
};

export const DEFAULT_STABILIZER_MODE_CONFIG: NativeStabilizerModeConfig = {
  mode: 'weighted-ema',
  pullStringRadiusPx: 24,
};

export const DEFAULT_CURSOR_PRO_OPTIONS: NativeCursorProOptions = {
  showCenterDot: true,
  showCrosshair: false,
  showDirectionTick: null,
  centerDotMinRadiusCss: 14,
};

const VALID_SYMMETRY_MODES = new Set<NativeSymmetryMode>([
  'off',
  'vertical',
  'horizontal',
  'quadrant',
  'radial',
  'kaleidoscope',
]);

const VALID_MODIFIER_ACTIONS = new Set<ModifierAction>([
  'none',
  'pan',
  'rotate',
  'zoom-drag',
  'eyedropper',
  'brush-size',
  'straight-line',
  'temp-eraser',
  'undo',
  'swap-colors',
  'quick-palette',
]);

function sanitizeModifierAction(raw: unknown, fallback: ModifierAction): ModifierAction {
  return typeof raw === 'string' && VALID_MODIFIER_ACTIONS.has(raw as ModifierAction)
    ? (raw as ModifierAction)
    : fallback;
}

/**
 * Extracts the exact 13 `ModifierKeyBindings` fields accepted by Rust `InteractionPolicy`
 * (omitting UI-only `mouseWheel`, which is sent via `wheelMode`).
 */
export function extractNativeModifierKeyBindings(
  settings?: Partial<ModifierKeySettings> | null
): NativeModifierKeyBindings | undefined {
  if (!settings || typeof settings !== 'object') return undefined;
  return {
    space: sanitizeModifierAction(settings.space, 'pan'),
    shift: sanitizeModifierAction(settings.shift, 'straight-line'),
    ctrl: sanitizeModifierAction(settings.ctrl, 'none'),
    alt: sanitizeModifierAction(settings.alt, 'eyedropper'),
    ctrlSpace: sanitizeModifierAction(settings.ctrlSpace, 'zoom-drag'),
    shiftSpace: sanitizeModifierAction(settings.shiftSpace, 'rotate'),
    altSpace: sanitizeModifierAction(settings.altSpace, 'none'),
    ctrlAlt: sanitizeModifierAction(settings.ctrlAlt, 'brush-size'),
    shiftAlt: sanitizeModifierAction(settings.shiftAlt, 'brush-size'),
    rightClick: sanitizeModifierAction(settings.rightClick, 'eyedropper'),
    middleClick: sanitizeModifierAction(settings.middleClick, 'pan'),
    stylusButton1: sanitizeModifierAction(settings.stylusButton1, 'eyedropper'),
    stylusButton2: sanitizeModifierAction(settings.stylusButton2, 'pan'),
  };
}

export function sanitizeSymmetryRulerPref(raw: unknown): NativeSymmetryRulerConfig {
  const src = raw && typeof raw === 'object' ? (raw as Partial<NativeSymmetryRulerConfig>) : {};
  const mode: NativeSymmetryMode =
    typeof src.mode === 'string' && VALID_SYMMETRY_MODES.has(src.mode as NativeSymmetryMode)
      ? (src.mode as NativeSymmetryMode)
      : DEFAULT_SYMMETRY_RULER_PREF.mode;
  const centerX =
    typeof src.centerX === 'number' && Number.isFinite(src.centerX)
      ? Math.max(0, Math.min(1, src.centerX))
      : DEFAULT_SYMMETRY_RULER_PREF.centerX;
  const centerY =
    typeof src.centerY === 'number' && Number.isFinite(src.centerY)
      ? Math.max(0, Math.min(1, src.centerY))
      : DEFAULT_SYMMETRY_RULER_PREF.centerY;
  const angleDeg =
    typeof src.angleDeg === 'number' && Number.isFinite(src.angleDeg)
      ? Math.max(-360, Math.min(360, src.angleDeg))
      : DEFAULT_SYMMETRY_RULER_PREF.angleDeg;
  const radialCount =
    typeof src.radialCount === 'number' && Number.isFinite(src.radialCount)
      ? Math.max(2, Math.min(16, Math.round(src.radialCount)))
      : DEFAULT_SYMMETRY_RULER_PREF.radialCount;
  return {
    enabled: Boolean(src.enabled),
    visible: src.visible !== false,
    mode,
    centerX,
    centerY,
    angleDeg,
    radialCount,
  };
}

export function loadSymmetryRulerPref(): NativeSymmetryRulerConfig {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(SYMMETRY_RULER_STORAGE_KEY);
      if (raw) {
        return sanitizeSymmetryRulerPref(JSON.parse(raw));
      }
    }
  } catch {
    // Ignore malformed storage entries
  }
  return { ...DEFAULT_SYMMETRY_RULER_PREF };
}

/**
 * Converts normalized `[0..1]` symmetry ruler preferences into document-pixel coordinates
 * expected by Rust's `native_set_symmetry_ruler`.
 */
export function toDocSpaceSymmetryRuler(
  pref: NativeSymmetryRulerConfig,
  docWidth: number,
  docHeight: number
): NativeSymmetryRulerConfig {
  const safeW = Number.isFinite(docWidth) && docWidth > 0 ? docWidth : 1;
  const safeH = Number.isFinite(docHeight) && docHeight > 0 ? docHeight : 1;
  const clean = sanitizeSymmetryRulerPref(pref);
  return {
    ...clean,
    centerX: clean.centerX * safeW,
    centerY: clean.centerY * safeH,
  };
}

export function sanitizeStabilizerModeConfig(raw: unknown): NativeStabilizerModeConfig {
  const src = raw && typeof raw === 'object' ? (raw as Partial<NativeStabilizerModeConfig>) : {};
  const mode: NativeStabilizerMode = src.mode === 'pull-string' ? 'pull-string' : 'weighted-ema';
  const pullStringRadiusPx =
    typeof src.pullStringRadiusPx === 'number' && Number.isFinite(src.pullStringRadiusPx)
      ? Math.max(0, Math.min(200, src.pullStringRadiusPx))
      : DEFAULT_STABILIZER_MODE_CONFIG.pullStringRadiusPx;
  return { mode, pullStringRadiusPx };
}

export function loadStabilizerModeConfig(): NativeStabilizerModeConfig {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(STABILIZER_MODE_STORAGE_KEY);
      if (raw) {
        return sanitizeStabilizerModeConfig(JSON.parse(raw));
      }
    }
  } catch {
    // Ignore malformed storage entries
  }
  return { ...DEFAULT_STABILIZER_MODE_CONFIG };
}

export function sanitizeCursorProOptions(raw: unknown): NativeCursorProOptions {
  const src = raw && typeof raw === 'object' ? (raw as Partial<NativeCursorProOptions>) : {};
  const showDirectionTick =
    typeof src.showDirectionTick === 'boolean' ? src.showDirectionTick : null;
  const centerDotMinRadiusCss =
    typeof src.centerDotMinRadiusCss === 'number' && Number.isFinite(src.centerDotMinRadiusCss)
      ? Math.max(0, Math.min(256, src.centerDotMinRadiusCss))
      : DEFAULT_CURSOR_PRO_OPTIONS.centerDotMinRadiusCss;
  return {
    showCenterDot: src.showCenterDot !== false,
    showCrosshair: Boolean(src.showCrosshair),
    showDirectionTick,
    centerDotMinRadiusCss,
  };
}

export function loadCursorProOptions(): NativeCursorProOptions {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(CURSOR_PRO_OPTIONS_STORAGE_KEY);
      if (raw) {
        return sanitizeCursorProOptions(JSON.parse(raw));
      }
    }
  } catch {
    // Ignore malformed storage entries
  }
  return { ...DEFAULT_CURSOR_PRO_OPTIONS };
}

export interface EyedropperLoupeEventDetail {
  active: boolean;
  x: number;
  y: number;
  sampledColor: string;
  currentColor: string;
}

export interface ActionToastEventDetail {
  message: string;
  kind: 'history' | 'nav' | 'tool';
}

/**
 * True for the engine's reply when a GPU-only tool (Liquify; Mesh / Puppet / Cage warp) is used
 * while the canvas runs on the CPU compatibility renderer.
 */
export function isCpuCompatibilityModeError(err: unknown): boolean {
  const msg =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : typeof (err as { message?: unknown } | null)?.message === 'string'
          ? String((err as { message: string }).message)
          : '';
  return /CPU compatibility mode/i.test(msg);
}

export function dispatchActionToast(
  message: string,
  kind: 'history' | 'nav' | 'tool'
): void {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
  window.dispatchEvent(
    new CustomEvent<ActionToastEventDetail>(ACTION_TOAST_EVENT, {
      detail: { message, kind },
    })
  );
}

export function dispatchEyedropperLoupe(detail: EyedropperLoupeEventDetail): void {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
  window.dispatchEvent(
    new CustomEvent<EyedropperLoupeEventDetail>(EYEDROPPER_LOUPE_EVENT, {
      detail,
    })
  );
}

type TauriInvokeFn = typeof import('@tauri-apps/api/core').invoke;
type TauriListenFn = typeof import('@tauri-apps/api/event').listen;

let cachedNativeActive = false;
let initPromise: Promise<boolean> | null = null;
const activeListeners = new Set<(active: boolean) => void>();

let cachedTauriInvoke: TauriInvokeFn | null = null;
let tauriInvokePromise: Promise<TauriInvokeFn> | null = null;
let cachedTauriListen: TauriListenFn | null = null;
let tauriListenPromise: Promise<TauriListenFn> | null = null;

async function getTauriInvoke(): Promise<TauriInvokeFn> {
  if (cachedTauriInvoke) return cachedTauriInvoke;
  // TASK-208 web mode: route commands through the engine transport (ink-wasm)
  // instead of the Tauri IPC channel. Not gated on the opt-in flag: pre-init
  // calls reject into the callers' existing catch paths, same as Tauri would.
  if (isWebEngineMode()) {
    cachedTauriInvoke = webInvoke as unknown as TauriInvokeFn;
    return cachedTauriInvoke;
  }
  if (!tauriInvokePromise) {
    tauriInvokePromise = import('@tauri-apps/api/core')
      .then((m) => {
        cachedTauriInvoke = wrapRawBodyForAndroid(
          m.invoke as unknown as (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>
        ) as unknown as TauriInvokeFn;
        return cachedTauriInvoke;
      })
      .catch((err) => {
        tauriInvokePromise = null;
        throw err;
      });
  }
  return tauriInvokePromise;
}

async function getTauriListen(): Promise<TauriListenFn> {
  if (cachedTauriListen) return cachedTauriListen;
  // TASK-208 web mode: engine events arrive as native-engine://* CustomEvents.
  // Subscriptions are set up at app mount — BEFORE the canvas mount enables the
  // engine — so this must not wait for the opt-in flag (webListen is harmless
  // pre-init; the ready event is replayed for late subscribers by the transport).
  if (isWebEngineMode()) {
    cachedTauriListen = webListen as unknown as TauriListenFn;
    return cachedTauriListen;
  }
  if (!tauriListenPromise) {
    tauriListenPromise = import('@tauri-apps/api/event')
      .then((m) => {
        cachedTauriListen = m.listen;
        return m.listen;
      })
      .catch((err) => {
        tauriListenPromise = null;
        throw err;
      });
  }
  return tauriListenPromise;
}

export function isTauriDesktopRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
}

/**
 * Synchronous check used on hot input paths (pointer handlers, cursor ring, document ops)
 * to determine whether the native Windows DX12 DirectComposition engine is currently active.
 * Always returns `false` in web/Vitest environments.
 */
export function isNativeCanvasActive(): boolean {
  return cachedNativeActive;
}

/**
 * Returns true if the given tool is natively handled on the zero-IPC Rust stroke path.
 */
export function isNativeStrokeTool(tool: ToolType | string): boolean {
  return (
    tool === 'brush' ||
    tool === 'decoration' ||
    tool === 'eraser' ||
    tool === 'select-pen' ||
    tool === 'select-eraser'
  );
}

export function classifyNativeTool(tool: ToolType | string): NativeToolKind {
  if (tool === 'brush') return 'brush';
  if (tool === 'decoration') return 'decoration';
  if (tool === 'eraser') return 'eraser';
  if (tool === 'select-pen') return 'select-pen';
  if (tool === 'select-eraser') return 'select-eraser';
  if (tool === 'liquify') return 'liquify';
  if (
    tool === 'retouch' ||
    tool === 'smudge' ||
    tool === 'blur' ||
    tool === 'dodge' ||
    tool === 'burn' ||
    tool === 'sponge' ||
    tool === 'clone-stamp' ||
    tool === 'heal'
  ) {
    return 'retouch';
  }
  return 'other';
}

/**
 * Phase 5/6 native capability check:
 * **100% of brush presets** and selection pen/eraser execute exclusively in native Rust DX12
 * `ink-engine` for raster layers, layer masks, and the sparse selection mask.
 */
export function canNativeEngineHandleBrush(
  tool: ToolType | string,
  bs: BrushSettings | null | undefined,
  activeLayer?: Pick<LayerItem, 'type' | 'locked' | 'visible'> | null,
  _isMaskMode: boolean = false
): boolean {
  if (tool === 'select-pen' || tool === 'select-eraser') return true;
  if (!isNativeStrokeTool(tool) || !bs) return false;
  if (activeLayer && activeLayer.type !== 'raster') return false;
  return true;
}

/**
 * Maps `performanceManager`'s `gpuTexturePoolPreset` string to an L1 DX12 VRAM tile budget (MB).
 */
export function vramBudgetMbFromPreset(preset?: string): number {
  switch (preset) {
    case 'low':
      return 128;
    case 'balanced':
    case 'medium':
      return 256;
    case 'high':
      return 512;
    case 'ultra':
      return 1024;
    default:
      return 256;
  }
}

/**
 * Converts a React `LayerItem` into a compact JSON-serializable `NativeLayerNodeMeta`
 * (stripping DOM canvas references while preserving all layer properties and mask flags).
 */
export function toNativeLayerNodeMeta(layer: LayerItem): NativeLayerNodeMeta {
  const { maskCanvas, ...rest } = layer;
  const anyLayer = layer as LayerItem & { hasMask?: boolean };
  return {
    ...rest,
    hasMask: Boolean(maskCanvas || anyLayer.hasMask),
  } as NativeLayerNodeMeta;
}

/**
 * Hydrates a compact Rust `NativeLayerNodeMeta` into a React `LayerItem` without allocating
 * any full-resolution JS pixel buffers or DOM canvases.
 */
export function fromNativeLayerNodeMeta(meta: NativeLayerNodeMeta): LayerItem {
  return {
    ...(meta as unknown as LayerItem),
    thumbnailUrl: meta.thumbnailUrl ?? '',
  };
}

export function subscribeNativeCanvasActive(listener: (active: boolean) => void): () => void {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
}

function setCachedNativeActive(active: boolean) {
  if (cachedNativeActive === active) return;
  cachedNativeActive = active;
  for (const cb of activeListeners) {
    try {
      cb(active);
    } catch {
      // Ignore subscriber errors
    }
  }
}

/**
 * Queries the Tauri host once to verify whether `ink-engine` initialized its Windows DX12
 * DirectComposition swapchain cleanly. Safe to call repeatedly.
 */
export async function initNativeEngineBridge(): Promise<boolean> {
  // TASK-208 web mode: the canvas mount owns engine startup; wait for its state.
  // The mount kicks off startWebEngine() in a LATER effect, so isWebEngineEnabled()
  // can still be false when this runs first. Falling through to the "not Tauri =>
  // inactive" latch below would wedge nativeActive off for the whole session —
  // strokes and camera transforms never route to the engine, so drawing and
  // zoom/rotate/pan silently do nothing on web while the engine renders fine.
  if (isWebEngineMode()) {
    const ready = await waitForWebEngineReady();
    setCachedNativeActive(ready);
    if (ready) installEngineCrashWatcher();
    return ready;
  }
  if (!isTauriDesktopRuntime()) {
    setCachedNativeActive(false);
    return false;
  }
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const invoke = await getTauriInvoke();
      const active = await invoke<boolean>('native_engine_is_active');
      const resolved = Boolean(active);
      if (!resolved) {
        initPromise = null;
      } else {
        installEngineCrashWatcher();
      }
      setCachedNativeActive(resolved);
      return resolved;
    } catch {
      initPromise = null;
      setCachedNativeActive(false);
      return false;
    }
  })();

  return initPromise;
}

/**
 * Ensures the native bridge readiness check has completed on Tauri desktop runtimes before
 * issuing critical document-lifecycle IPCs (e.g. cold-launch `createNativeDocument`).
 * Resolves immediately to `false` outside Tauri desktop runtimes (web / Vitest).
 */
async function ensureNativeBridgeActive(): Promise<boolean> {
  // TASK-208 web mode: delegate readiness to the transport (mount-owned init).
  if (isWebEngineMode() && isWebEngineEnabled()) {
    return webEngineReadyState();
  }
  if (!isTauriDesktopRuntime()) return false;
  if (cachedNativeActive) return true;
  return initNativeEngineBridge();
}

/**
 * Parses a CSS hex (`#rgb`, `#rrggbb`, `#rrggbbaa`) or `rgb()/rgba()` color string into
 * normalized `[r, g, b, a]` in `0.0..=1.0`.
 */
export function parseCssColorToRgba(
  cssColor: string | null | undefined,
  fallback: [number, number, number, number] = [0.086, 0.086, 0.086, 1.0]
): [number, number, number, number] {
  const safeFallback: [number, number, number, number] =
    Array.isArray(fallback) && fallback.length >= 4
      ? [
          Number.isFinite(fallback[0]) ? fallback[0] : 0.086,
          Number.isFinite(fallback[1]) ? fallback[1] : 0.086,
          Number.isFinite(fallback[2]) ? fallback[2] : 0.086,
          Number.isFinite(fallback[3]) ? fallback[3] : 1.0,
        ]
      : [0.086, 0.086, 0.086, 1.0];
  if (typeof cssColor !== 'string') return safeFallback;
  const raw = cssColor.trim();
  if (!raw) return safeFallback;
  if (raw.startsWith('#')) {
    const hex = raw.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return [r / 255, g / 255, b / 255, 1.0];
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255;
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b) && !Number.isNaN(a)) {
        return [r / 255, g / 255, b / 255, a / 255];
      }
    }
    return safeFallback;
  }

  const match = raw.match(
    /rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i
  );
  if (match) {
    const r = Math.max(0, Math.min(255, Number(match[1]))) / 255;
    const g = Math.max(0, Math.min(255, Number(match[2]))) / 255;
    const b = Math.max(0, Math.min(255, Number(match[3]))) / 255;
    const a = match[4] !== undefined ? Math.max(0, Math.min(1, Number(match[4]))) : 1.0;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
      return [r, g, b, a];
    }
  }
  return safeFallback;
}

async function invokeFireAndForget(cmd: string, args?: Record<string, unknown>): Promise<void> {
  if (!cachedNativeActive || !isEngineBackendActive()) return;
  try {
    const invoke = await getTauriInvoke();
    await invoke(cmd, args);
  } catch {
    // Ignore transient IPC errors during window teardown
  }
}

async function invokeNative<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = await getTauriInvoke();
  return invoke<T>(cmd, args);
}

// ---------------------------------------------------------------------------
// Phase 1: Viewport, Camera, Brush, Cursor & Policy Commands
// ---------------------------------------------------------------------------

export function setNativeViewport(rect: NativeViewportRect): Promise<void> {
  return invokeFireAndForget('native_engine_set_viewport', {
    xPx: Math.round(rect.xPx),
    yPx: Math.round(rect.yPx),
    widthPx: Math.max(0, Math.round(rect.widthPx)),
    heightPx: Math.max(0, Math.round(rect.heightPx)),
    dpr: rect.dpr,
    visible: rect.visible,
  });
}

/**
 * Forwards WebView2 DOM pen events (`pointerType === 'pen'`) into the native DX12 engine
 * strictly as a fallback when neither WinTab nor same-process Win32 `WM_POINTER*` is
 * delivering packets (e.g. Windows Ink enabled over cross-process WebView2).
 * Returns `true` if accepted by Rust, or `false` if a hardware tablet pipeline already owns input.
 */
export async function pushNativePenSamples(
  samples: NativeWebviewPenSample[]
): Promise<boolean> {
  if (samples.length === 0) {
    return false;
  }
  // TASK-208 web mode: packed Float32Array wasm boundary — never JSON.
  if (isWebEngineMode() && isEngineBackendActive()) {
    return pushPenSamplesWeb(samples);
  }
  if (!cachedNativeActive || !isEngineBackendActive()) {
    return false;
  }
  try {
    const accepted = await invokeNative<boolean>('native_engine_push_pen_samples', { samples });
    return Boolean(accepted);
  } catch {
    return false;
  }
}

/**
 * Forwards single-finger WebView2 DOM touch samples (`pointerType === 'touch'`) into the
 * native DX12 engine SPSC ring (`backend = 4`) when finger tool drawing is active.
 */
export async function pushNativeTouchSamples(
  samples: NativeWebviewTouchSample[]
): Promise<boolean> {
  if (samples.length === 0) {
    return false;
  }
  // TASK-208 web mode: packed Float32Array wasm boundary — never JSON.
  if (isWebEngineMode() && isEngineBackendActive()) {
    return pushTouchSamplesWeb(samples);
  }
  if (!cachedNativeActive || !isEngineBackendActive()) {
    return false;
  }
  try {
    const accepted = await invokeNative<boolean>('native_engine_push_touch_samples', { samples });
    return Boolean(accepted);
  } catch {
    return false;
  }
}

export function setNativeOccludedRects(rects: NativeUiRect[]): Promise<void> {
  return invokeFireAndForget('native_engine_set_occluded_rects', { rects });
}

export function setNativeDocument(
  width: number,
  height: number,
  showCheckerboard: boolean
): Promise<void> {
  return invokeFireAndForget('native_engine_set_document', {
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    showCheckerboard,
  });
}

export function setNativeAppearance(
  matteRgba: [number, number, number, number],
  showCheckerboard: boolean
): Promise<void> {
  return invokeFireAndForget('native_engine_set_appearance', {
    matteRgba,
    showCheckerboard,
  });
}

export function setNativeDisplayConfig(config: NativeCompositorDisplayConfig): Promise<void> {
  return invokeFireAndForget('native_engine_set_display_config', { config });
}

export function invalidateNativeCompositorCache(): Promise<void> {
  return invokeFireAndForget('native_engine_invalidate_compositor_cache');
}

export function flushNativeGpuPool(): Promise<void> {
  return invokeFireAndForget('native_engine_flush_gpu_pool');
}

function decodePackedRgbaResponse(raw: unknown): NativeFlattenedImage | null {
  let bytes: Uint8Array | null = null;
  if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (Array.isArray(raw)) {
    bytes = Uint8Array.from(raw);
  }
  if (!bytes || bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(0, true);
  const height = view.getUint32(4, true);
  const expected = width * height * 4;
  if (width === 0 || height === 0 || bytes.byteLength < 8 + expected) return null;
  const rgba = new Uint8ClampedArray(new ArrayBuffer(expected));
  rgba.set(bytes.subarray(8, 8 + expected));
  return { width, height, rgba };
}

/**
 * Renders the document (full-res or downscaled / sub-region) directly on the native DX12 GPU
 * via `WgpuCompositor::render_document_flattened`.
 */
export async function flattenNativeDocument(
  docId?: string | null,
  options?: NativeFlattenOptions
): Promise<NativeFlattenedImage | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  await whenNativeVectorRasterIdle();
  try {
    const raw = await invokeNative<ArrayBuffer | Uint8Array>('native_engine_flatten_document', {
      docId: docId ?? null,
      options: options ?? null,
    });
    return decodePackedRgbaResponse(raw);
  } catch {
    return null;
  }
}

/**
 * Renders a GPU-accelerated Navigator preview image directly on DX12 via `ink-engine`.
 */
export async function renderNativeNavigatorPreview(params: {
  docId?: string | null;
  maxDim?: number;
  showCheckerboard?: boolean;
  applySoftProof?: boolean;
  softProof?: NativeSoftProofConfig;
  applyValueCheck?: boolean;
}): Promise<NativeFlattenedImage | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    const raw = await invokeNative<ArrayBuffer | Uint8Array>(
      'native_engine_render_navigator_preview',
      {
        docId: params.docId ?? null,
        maxDim: params.maxDim ?? 256,
        showCheckerboard: params.showCheckerboard ?? false,
        applySoftProof: params.applySoftProof ?? false,
        softProof: params.softProof ?? null,
        applyValueCheck: params.applyValueCheck ?? false,
      }
    );
    return decodePackedRgbaResponse(raw);
  } catch {
    return null;
  }
}

export function setNativeCamera(camera: NativeCameraState): Promise<void> {
  return invokeFireAndForget('native_engine_set_camera', { camera });
}

export function setNativeCursor(config: NativeCursorConfig): Promise<void> {
  return invokeFireAndForget('native_engine_set_cursor', { config });
}

/** Uploads (or clears with `null`) the brush-tip silhouette the native GPU cursor draws. */
export function setNativeCursorShape(shape: NativeCursorShape | null): Promise<void> {
  return invokeFireAndForget('native_engine_set_cursor_shape', { shape });
}

export function setNativeBrush(params: NativeBrushParams): Promise<void> {
  return invokeFireAndForget('native_engine_set_brush', { params });
}

// ---------------------------------------------------------------------------
// Phase 4: Full CSP Brush Config, Global Pressure Curve, Rulers & Texture Cache
// ---------------------------------------------------------------------------

const uploadedBrushTextureHashes = new Set<string>();

/**
 * Clears the JS-side uploaded brush/paper texture hash cache (e.g. after a DX12
 * `DeviceRecovered` event recreates `TipTextureCache` empty on the GPU).
 */
export function clearUploadedBrushTextureCache(): void {
  uploadedBrushTextureHashes.clear();
}

export function getUploadedBrushTextureCacheSize(): number {
  return uploadedBrushTextureHashes.size;
}

export function fnv1aHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch & 0xff;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (ch >>> 8) ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}_${input.length}`;
}

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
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

async function decodeImageDataUrlToRgba8(
  dataUrl: string
): Promise<{ width: number; height: number; rgba: Uint8Array } | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = Math.max(1, Math.min(2048, img.naturalWidth || img.width || 64));
        const h = Math.max(1, Math.min(2048, img.naturalHeight || img.height || 64));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const imgData = ctx.getImageData(0, 0, w, h);
        resolve({ width: w, height: h, rgba: new Uint8Array(imgData.data.buffer) });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

/**
 * Content-hashed one-time binary upload of a brush tip or paper texture into `ink-engine`.
 * Uploads at most once per unique content hash; subsequent brush switches hit GPU cache directly!
 */
export async function ensureNativeTextureUploaded(
  dataUrl: string | undefined | null,
  kind: 'tip' | 'paper'
): Promise<string | null> {
  if (!dataUrl || typeof dataUrl !== 'string' || !cachedNativeActive || !isEngineBackendActive()) {
    return null;
  }
  const hash = `${kind}:${fnv1aHashHex(dataUrl)}`;
  if (uploadedBrushTextureHashes.has(hash)) {
    return hash;
  }

  try {
    const invoke = await getTauriInvoke();
    const pngPrefix = 'data:image/png;base64,';
    if (dataUrl.startsWith(pngPrefix)) {
      const pngBytes = decodeBase64ToBytes(dataUrl.slice(pngPrefix.length));
      if (!pngBytes || pngBytes.byteLength < 16) return null;
      await invoke('native_engine_upload_brush_texture', pngBytes, {
        headers: {
          'x-hash': hash,
          'x-kind': kind,
          'x-format': 'png',
          'x-width': '0',
          'x-height': '0',
        },
      });
      uploadedBrushTextureHashes.add(hash);
      return hash;
    }

    // Non-PNG data URL (e.g. WebP/JPEG): decode once to RGBA8 and upload
    const decoded = await decodeImageDataUrlToRgba8(dataUrl);
    if (!decoded) return null;
    await invoke('native_engine_upload_brush_texture', decoded.rgba, {
      headers: {
        'x-hash': hash,
        'x-kind': kind,
        'x-format': 'rgba8',
        'x-width': String(decoded.width),
        'x-height': String(decoded.height),
      },
    });
    uploadedBrushTextureHashes.add(hash);
    return hash;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Screentone textures & swatches
// ---------------------------------------------------------------------------

const registeredToneTextureIds = new Set<string>();

/**
 * Registers a user screentone texture (`user:<hash>`, 8-bit gray) with the engine. Uploads at most
 * once per id per session; the engine also embeds it into saved `.ink` files.
 */
export async function registerNativeToneTexture(
  id: string,
  name: string,
  width: number,
  height: number,
  gray: Uint8Array,
  seamless: boolean,
  flatten: boolean
): Promise<boolean> {
  if (!id.startsWith('user:') || !isTauriDesktopRuntime()) return false;
  if (registeredToneTextureIds.has(id)) return true;
  if (!(await ensureNativeBridgeActive())) return false;
  try {
    const invoke = await getTauriInvoke();
    const evicted = await invoke<string[] | null>('native_engine_register_tone_texture', gray, {
      headers: {
        'x-id': id,
        'x-name': encodeURIComponent(name.slice(0, 120)),
        'x-width': String(width),
        'x-height': String(height),
        'x-seamless': seamless ? '1' : '0',
        'x-flatten': flatten ? '1' : '0',
        'x-format': 'gray8',
      },
    });
    if (Array.isArray(evicted)) {
      for (const evictedId of evicted) {
        if (typeof evictedId === 'string') {
          registeredToneTextureIds.delete(evictedId);
        }
      }
    }
    registeredToneTextureIds.add(id);
    return true;
  } catch (err) {
    console.warn('[tone] texture registration failed', err);
    return false;
  }
}

/** Stores a sound file for the animation timeline and returns its `audio:<sha-256>` id. */
export async function storeNativeAudioSource(bytes: Uint8Array): Promise<string> {
  const invoke = await getTauriInvoke();
  return invoke<string>('native_audio_source_put', bytes);
}

/** Original bytes of a timeline sound, or `null` when this computer doesn't have the file. */
export async function readNativeAudioSource(id: string): Promise<ArrayBuffer | null> {
  const bytes = await invokeNative<ArrayBuffer>('native_audio_source_get', { id });
  return bytes.byteLength > 0 ? bytes : null;
}

/** True when the engine already holds a user tone texture (e.g. restored from an opened `.ink`). */
export async function hasNativeToneTexture(id: string): Promise<boolean> {
  if (registeredToneTextureIds.has(id)) return true;
  if (!isEngineBackendActive() || !(await ensureNativeBridgeActive())) return false;
  try {
    const has = await invokeNative<boolean>('native_engine_has_tone_texture', { id });
    if (has) registeredToneTextureIds.add(id);
    return has;
  } catch {
    return false;
  }
}

export interface NativeToneSwatchRequest {
  dotShape: ToneDotShape;
  /** Dots of an image turn into round holes above 50 %. */
  densityType?: ToneDensityType;
  posterize?: TonePosterizeStep[];
  frequency: number;
  angle: number;
  noiseSize?: number;
  noiseFactor?: number;
  offsetX?: number;
  offsetY?: number;
  textureId?: string;
  textureScale?: number;
  textureMix?: number;
  textureInvert?: boolean;
  width: number;
  height: number;
  /** Flat density 0..1 (ignored with `gradient`). */
  density?: number;
  /** Left-to-right 0 → 100 % density ramp. */
  gradient?: boolean;
  dpi?: number;
  /** Swatch pixels per document pixel. */
  zoom?: number;
}

/** Renders a screentone swatch with the engine's exact threshold rules (black ink on transparent). */
export async function renderNativeToneSwatch(
  request: NativeToneSwatchRequest
): Promise<NativeFlattenedImage | null> {
  if (!isTauriDesktopRuntime()) return null;
  try {
    const raw = await invokeNative<ArrayBuffer | Uint8Array>('native_engine_render_tone_swatch', {
      request: {
        ...request,
        width: Math.max(1, Math.min(1024, Math.round(request.width))),
        height: Math.max(1, Math.min(1024, Math.round(request.height))),
      },
    });
    return decodePackedRgbaResponse(raw);
  } catch {
    return null;
  }
}

export function setNativeFullBrush(config: Record<string, unknown>): Promise<void> {
  return invokeFireAndForget('native_engine_set_full_brush', { config });
}

/**
 * Resets persistent dirty GPU brush pigment reservoirs (`autoClean: false`).
 * Omit `presetKey` to clean all presets.
 */
export function cleanNativeDirtyBrush(presetKey?: string): Promise<void> {
  return invokeFireAndForget('native_engine_clean_dirty_brush', {
    presetKey: presetKey ?? null,
  });
}

/**
 * Toggles whether active native DX12 brush strokes paint onto the active layer's
 * 8-bit non-destructive mask tiles instead of its raster tiles.
 */
export function setNativeMaskMode(enabled: boolean): Promise<void> {
  return invokeFireAndForget('native_engine_set_mask_mode', { enabled: Boolean(enabled) });
}

/**
 * Enables or disables embedding the full `points` array on `native-engine://stroke-committed`
 * events. Keep disabled during solo sketching to avoid per-stroke cloning & JSON serialization.
 */
export function setNativeCollabPointsEnabled(enabled: boolean): Promise<void> {
  return invokeFireAndForget('native_engine_set_collab_points_enabled', {
    enabled: Boolean(enabled),
  });
}

export interface NativeScratchpadStrokePoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  timestampMs: number;
}

export interface NativeScratchpadStrokeInput {
  points: NativeScratchpadStrokePoint[];
  color: [number, number, number];
  seed: number;
}

/**
 * Renders a GPU-accelerated S-curve brush preview directly on DX12 via `ink-engine`.
 */
export async function renderNativeBrushPreview(
  tool: ToolType,
  bs: BrushSettings,
  primaryColor: string,
  secondaryColor: string,
  width: number,
  height: number
): Promise<NativeFlattenedImage | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    const config = await buildNativeBrushConfigPayload(tool, bs, primaryColor, secondaryColor, false);
    const raw = await invokeNative<ArrayBuffer | Uint8Array>('native_engine_render_brush_preview', {
      brush: config,
      width: Math.max(32, Math.min(1024, Math.round(width))),
      height: Math.max(16, Math.min(512, Math.round(height))),
    });
    return decodePackedRgbaResponse(raw);
  } catch {
    return null;
  }
}

/**
 * Re-renders Brush Studio scratchpad strokes directly on DX12 via `ink-engine`
 * with the live-edited BrushSettings so every parameter change updates in real time.
 */
export async function renderNativeScratchpadPreview(
  tool: ToolType,
  bs: BrushSettings,
  primaryColor: string,
  secondaryColor: string,
  strokes: NativeScratchpadStrokeInput[],
  width: number,
  height: number
): Promise<NativeFlattenedImage | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    const config = await buildNativeBrushConfigPayload(tool, bs, primaryColor, secondaryColor, false);
    const raw = await invokeNative<ArrayBuffer | Uint8Array>(
      'native_engine_render_scratchpad_preview',
      {
        brush: config,
        strokes,
        width: Math.max(32, Math.min(1024, Math.round(width))),
        height: Math.max(32, Math.min(1024, Math.round(height))),
      }
    );
    return decodePackedRgbaResponse(raw);
  } catch {
    return null;
  }
}

function sanitizeOptionalCurveForNative(curve: unknown): [number, number][] | null {
  if (!Array.isArray(curve) || curve.length === 0) return null;
  const valid: [number, number][] = [];
  for (const pt of curve) {
    if (
      Array.isArray(pt) &&
      pt.length >= 2 &&
      typeof pt[0] === 'number' &&
      typeof pt[1] === 'number' &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1])
    ) {
      valid.push([Math.max(0, Math.min(1, pt[0])), Math.max(0, Math.min(1, pt[1]))]);
    }
  }
  return valid.length > 0 ? valid : null;
}

export function setNativePressureCurve(curve: PressureCurveSettings | null | undefined): Promise<void> {
  const validPoints = sanitizeOptionalCurveForNative(curve?.points);
  const payload =
    curve && typeof curve === 'object'
      ? {
          enabled: Boolean(curve.enabled),
          points: validPoints && validPoints.length >= 2 ? validPoints : [[0, 0], [1, 1]],
          gamma: 1.0,
        }
      : {
          enabled: false,
          points: [
            [0, 0],
            [1, 1],
          ],
          gamma: 1.0,
        };
  return invokeFireAndForget('native_engine_set_pressure_curve', { curve: payload });
}

export function setNativeRulers(
  straight: StraightRuler | null | undefined,
  perspective: PerspectiveRuler | null | undefined
): Promise<void> {
  const straightExt = straight as (StraightRuler & { length?: number; visible?: boolean }) | null | undefined;
  const straightPayload = straightExt
    ? {
        enabled: Boolean(straightExt.enabled),
        visible: straightExt.visible !== undefined ? Boolean(straightExt.visible) : Boolean(straightExt.enabled),
        snapEnabled: Boolean(straightExt.snapEnabled),
        x: straightExt.x,
        y: straightExt.y,
        angle: straightExt.angle,
        length:
          typeof straightExt.length === 'number' &&
          Number.isFinite(straightExt.length) &&
          straightExt.length > 0
            ? straightExt.length
            : 600,
        locked: Boolean(straightExt.locked),
      }
    : null;

  const perspExt = perspective as (PerspectiveRuler & { visible?: boolean }) | null | undefined;
  const perspPayload = perspExt
    ? {
        enabled: Boolean(perspExt.enabled),
        visible: perspExt.visible !== undefined ? Boolean(perspExt.visible) : Boolean(perspExt.enabled),
        snapEnabled: Boolean(perspExt.snapEnabled),
        mode: perspExt.type,
        horizonAngle: perspExt.horizonAngle ?? 0,
        vanishingPoints: (perspExt.vps || []).map((vp) => {
          const vpExt = vp as typeof vp & { enabled?: boolean };
          return {
            id: vp.id,
            x: vp.x,
            y: vp.y,
            enabled: vpExt.enabled !== undefined ? Boolean(vpExt.enabled) : true,
          };
        }),
      }
    : null;

  return invokeFireAndForget('native_engine_set_rulers', {
    straight: straightPayload,
    perspective: perspPayload,
  });
}

function mapSensorToNative(sensor: BrushSettings['sizeSensor']): Record<string, unknown> | null {
  if (!sensor || typeof sensor !== 'object') return null;
  const ext = sensor as typeof sensor & {
    tiltInvert?: boolean;
    invertDistance?: boolean;
    distanceInvert?: boolean;
  };
  return {
    usePressure: Boolean(sensor.usePressure),
    pressureMin: sensor.pressureMin ?? 0,
    pressureCurve: sanitizeOptionalCurveForNative(sensor.pressureCurve),
    useTilt: Boolean(sensor.useTilt),
    tiltMin: sensor.tiltMin ?? 0,
    tiltMax: sensor.tiltMax ?? 1.0,
    tiltInvert: Boolean(sensor.invertTilt ?? ext.tiltInvert),
    tiltCurve: sanitizeOptionalCurveForNative(sensor.tiltCurve),
    useVelocity: Boolean(sensor.useVelocity),
    velocityMin: sensor.velocityMin ?? 0,
    velocityInvert: Boolean(sensor.invertVelocity),
    velocityCurve: sanitizeOptionalCurveForNative(sensor.velocityCurve),
    useRandom: Boolean(sensor.useRandom),
    randomMin: sensor.randomMin ?? 0,
    useDistance: Boolean(sensor.useDistance),
    distanceMin: sensor.distanceMin ?? 0,
    distanceMaxPx: sensor.distanceMaxPx ?? 300,
    distanceInvert: Boolean(ext.invertDistance ?? ext.distanceInvert),
  };
}

/**
 * Fits a power-law exponent `p` (`y = x^p`) from a `[x, y][]` penetration curve so
 * Rust's scalar `penetration_curve: f32` accurately reproduces linear (`1.0`), convex (`< 1`),
 * and concave (`> 1`) curves (avoiding the midpoint-index bug that mapped linear curves to `0.25`).
 */
export function fitPenetrationCurveExponent(curve: unknown): number {
  if (typeof curve === 'number' && Number.isFinite(curve)) {
    return Math.max(0.25, Math.min(4.0, curve));
  }
  const pts = sanitizeOptionalCurveForNative(curve);
  if (!pts || pts.length === 0) return 1.0;

  const sorted = [...pts].sort((a, b) => a[0] - b[0]);
  let num = 0;
  let den = 0;
  for (const [x, y] of sorted) {
    if (x > 0.02 && x < 0.98 && y > 0.02 && y < 0.98) {
      const lx = Math.log(x);
      const ly = Math.log(y);
      num += lx * ly;
      den += lx * lx;
    }
  }
  if (den > 1e-6) {
    return Math.max(0.25, Math.min(4.0, num / den));
  }

  // No strictly interior points (e.g. `[[0, 0], [1, 1]]`): sample piecewise-linear at x = 0.5
  let yAtHalf = 0.5;
  if (sorted.length >= 2) {
    for (let i = 0; i < sorted.length - 1; i++) {
      const [x0, y0] = sorted[i];
      const [x1, y1] = sorted[i + 1];
      if (x0 <= 0.5 && x1 >= 0.5) {
        const span = x1 - x0;
        const t = span > 1e-6 ? (0.5 - x0) / span : 0;
        yAtHalf = y0 + (y1 - y0) * t;
        break;
      }
    }
  } else {
    yAtHalf = sorted[0][1];
  }
  const clampedY = Math.max(0.05, Math.min(0.95, yAtHalf));
  return Math.max(0.25, Math.min(4.0, Math.log(clampedY) / Math.log(0.5)));
}

function mapDynamicsToNative(dyn: BrushSettings['dynamics']): Record<string, unknown> {
  return {
    sizeJitter: dyn?.sizeJitter ?? 0,
    angleJitter: dyn?.angleJitter ?? 0,
    roundnessJitter: dyn?.roundnessJitter ?? 0,
    scatter: dyn?.scatter ?? 0,
    scatterBothAxes: Boolean(dyn?.scatterBothAxes),
    count: Math.max(1, Math.min(10, Math.round(dyn?.count ?? 1))),
    flowJitter: dyn?.flowJitter ?? 0,
    colorJitterEnabled: Boolean(dyn?.colorJitterEnabled),
    colorJitterPerDab: dyn?.colorJitterPerStroke !== true,
    hueJitter: dyn?.hueJitter ?? 0,
    saturationJitter: dyn?.saturationJitter ?? 0,
    luminanceJitter: dyn?.brightnessJitter ?? 0,
    fgBgJitter: dyn?.foregroundBackgroundJitter ?? 0,
    temperatureJitter: dyn?.temperatureJitter ?? 0,
    hueJitterSensor: mapSensorToNative(dyn?.hueJitterSensor),
    saturationJitterSensor: mapSensorToNative(dyn?.saturationJitterSensor),
    luminanceJitterSensor: mapSensorToNative(dyn?.luminanceJitterSensor),
    fgBgJitterSensor: mapSensorToNative(dyn?.subColorMixSensor),
    hueShift: dyn?.hueShift ?? 0,
    saturationShift: dyn?.saturationShift ?? 0,
    luminanceShift: dyn?.brightnessShift ?? 0,
    colorChangeTarget: dyn?.colorChangeTarget ?? 'main',
    strokeJitter: [
      dyn?.strokeSubColorJitter ?? 0,
      dyn?.strokeHueJitter ?? 0,
      dyn?.strokeSaturationJitter ?? 0,
      dyn?.strokeBrightnessJitter ?? 0,
    ],
  };
}

function mapSprayToNative(spray: BrushSettings['spray']): Record<string, unknown> | null {
  if (!spray || !spray.enabled) return null;
  return {
    enabled: true,
    particleSize: spray.particleSize ?? 6,
    linkSize: spray.linkSize !== false,
    density: spray.density ?? 3,
    // Brushes imported before `deviation` was filled carry only CSP `bias` (higher = center).
    deviation: spray.deviation ?? (Number.isFinite(spray.bias) ? -spray.bias : 0),
    direction: spray.direction ?? 0,
    directionDynamics: spray.directionDynamics ?? 'random',
    sizeSensor: mapSensorToNative(spray.sizeSensor),
    densitySensor: mapSensorToNative(spray.densitySensor),
    directionSensor: mapSensorToNative(spray.directionSensor),
    directionRandom:
      typeof spray.directionRandom === 'number' && Number.isFinite(spray.directionRandom)
        ? Math.max(0, Math.min(1, spray.directionRandom))
        : null,
  };
}

/**
 * Uploads any uncached custom tips / sub-tips / dual-tips / paper texture once by content hash,
 * and constructs the full Phase 4 + Phase 5 CSP-compatible `NativeBrushConfig` payload.
 */
export async function buildNativeBrushConfigPayload(
  tool: ToolType,
  bs: BrushSettings | Partial<BrushSettings> | null | undefined,
  primaryColor: string,
  secondaryColor: string,
  isBgEraser = false
): Promise<Record<string, unknown>> {
  const safeBs = (bs && typeof bs === 'object' ? bs : {}) as Partial<BrushSettings>;
  const fg = parseCssColorToRgba(primaryColor, [0.05, 0.05, 0.05, 1.0]);
  const bg = parseCssColorToRgba(secondaryColor, [1.0, 1.0, 1.0, 1.0]);

  const primaryTipDataUrl = safeBs.customTipDataUrl || safeBs.customTipImage?.src;
  const tipKey = await ensureNativeTextureUploaded(primaryTipDataUrl, 'tip');

  const subTipKeys: string[] = [];
  if (Array.isArray(safeBs.subTips) && safeBs.subTips.length > 0) {
    for (const st of safeBs.subTips) {
      if (!st || typeof st !== 'object') continue;
      const k = await ensureNativeTextureUploaded(st.dataUrl, 'tip');
      if (k) subTipKeys.push(k);
    }
  } else if (Array.isArray(safeBs.subTipImages) && safeBs.subTipImages.length > 0) {
    for (const img of safeBs.subTipImages) {
      const k = await ensureNativeTextureUploaded(img?.src, 'tip');
      if (k) subTipKeys.push(k);
    }
  }

  const isBuiltinSurfacePaper = Boolean(
    safeBs.surfaceTextureId && (!safeBs.paperTexture || isBuiltinSurfaceTextureUrl(safeBs.paperTexture))
  );
  const paperKey = isBuiltinSurfacePaper
    ? null
    : await ensureNativeTextureUploaded(safeBs.paperTexture, 'paper');

  // Dual brush secondary tip(s)
  const dualCfg = resolveDualBrushConfig(safeBs as BrushSettings);
  let dualPayload: Record<string, unknown> | null = null;
  if (dualCfg && dualCfg.enabled) {
    const dualTipDataUrl = dualCfg.tipDataUrl || dualCfg.tipImage?.src;
    const dualTipKey = await ensureNativeTextureUploaded(dualTipDataUrl, 'tip');
    const dualSubTipKeys: string[] = [];
    if (Array.isArray(dualCfg.subTips) && dualCfg.subTips.length > 0) {
      for (const st of dualCfg.subTips) {
        if (!st || typeof st !== 'object') continue;
        const k = await ensureNativeTextureUploaded(st.dataUrl, 'tip');
        if (k) dualSubTipKeys.push(k);
      }
    } else if (Array.isArray(dualCfg.subTipImages) && dualCfg.subTipImages.length > 0) {
      for (const img of dualCfg.subTipImages) {
        const k = await ensureNativeTextureUploaded(img?.src, 'tip');
        if (k) dualSubTipKeys.push(k);
      }
    }
    const rawDual = (safeBs.dualBrushConfig ?? {}) as Partial<typeof dualCfg> & {
      rotationRandomScale?: number;
      adjustDensityByGap?: boolean;
      ribbonRepeatMode?: 'repeat' | 'reverse' | 'once';
      sizeSensor?: BrushSettings['sizeSensor'];
      densitySensor?: BrushSettings['densitySensor'];
      thicknessSensor?: BrushSettings['thicknessSensor'];
      intervalSensor?: BrushSettings['intervalSensor'];
      dynamics?: BrushSettings['dynamics'];
    };
    const dualExt = dualCfg as typeof dualCfg & {
      rotationRandomScale?: number;
      adjustDensityByGap?: boolean;
      ribbonRepeatMode?: 'repeat' | 'reverse' | 'once';
      sizeSensor?: BrushSettings['sizeSensor'];
      densitySensor?: BrushSettings['densitySensor'];
      thicknessSensor?: BrushSettings['thicknessSensor'];
      intervalSensor?: BrushSettings['intervalSensor'];
      dynamics?: BrushSettings['dynamics'];
    };
    const rawDualDynamics = rawDual.dynamics ?? dualExt.dynamics;
    const dualDynamicsInput: BrushSettings['dynamics'] | undefined = rawDualDynamics
      ? {
          ...rawDualDynamics,
          scatter:
            typeof rawDualDynamics.scatter === 'number' && rawDualDynamics.scatter > 0
              ? rawDualDynamics.scatter
              : (dualCfg.scatter ?? 0),
          scatterBothAxes:
            rawDualDynamics.scatterBothAxes !== undefined
              ? rawDualDynamics.scatterBothAxes
              : (dualCfg.scatter ?? 0) > 0.001,
        }
      : (dualCfg.scatter ?? 0) > 0.001
        ? ({ scatter: dualCfg.scatter, scatterBothAxes: true } as BrushSettings['dynamics'])
        : undefined;
    const rawDualThickness =
      typeof dualCfg.thickness === 'number' && Number.isFinite(dualCfg.thickness)
        ? dualCfg.thickness
        : 1.0;
    const rawDualRotRand = rawDual.rotationRandomScale ?? dualExt.rotationRandomScale;

    const dualPaperKey = dualCfg.paper
      ? await ensureNativeTextureUploaded(
          dualCfg.paperTexture || dualCfg.paperTextureImage?.src,
          'paper'
        )
      : null;

    dualPayload = {
      enabled: true,
      combineMode: dualCfg.compositeMode ?? 'multiply',
      size: dualCfg.size ?? safeBs.size ?? 12,
      linkSize: dualCfg.linkSizeWithMain !== false,
      sizeRatio: dualCfg.sizeRatio ?? safeBs.dualScale ?? 1.0,
      spacing: dualCfg.spacing ?? safeBs.spacing ?? 0.15,
      hardness: dualCfg.hardness ?? safeBs.hardness ?? 0.8,
      thickness: Math.max(0.05, Math.min(20.0, rawDualThickness)),
      thicknessVertical: Boolean(dualCfg.thicknessVertical),
      angle: dualCfg.angle ?? 0,
      angleDynamics: dualCfg.angleDynamics ?? 'none',
      angleSensor: mapSensorToNative(dualCfg.angleSensor ?? rawDual.angleSensor),
      rotationRandomScale:
        typeof rawDualRotRand === 'number' && Number.isFinite(rawDualRotRand)
          ? rawDualRotRand
          : 0,
      flipH: dualCfg.flipH ?? 'none',
      flipV: dualCfg.flipV ?? 'none',
      density: dualCfg.density ?? 1.0,
      adjustDensityByGap: Boolean(rawDual.adjustDensityByGap ?? dualExt.adjustDensityByGap),
      subTipOrder: dualCfg.subTipOrder ?? 'sequential',
      isRibbon: Boolean(dualCfg.isRibbon),
      ribbonRepeatMode: rawDual.ribbonRepeatMode ?? dualExt.ribbonRepeatMode ?? 'repeat',
      tipKey: dualTipKey,
      subTipKeys: dualSubTipKeys,
      sizeSensor: mapSensorToNative(rawDual.sizeSensor ?? dualExt.sizeSensor),
      densitySensor: mapSensorToNative(rawDual.densitySensor ?? dualExt.densitySensor),
      thicknessSensor: mapSensorToNative(rawDual.thicknessSensor ?? dualExt.thicknessSensor),
      intervalSensor: mapSensorToNative(rawDual.intervalSensor ?? dualExt.intervalSensor),
      dynamics: dualDynamicsInput ? mapDynamicsToNative(dualDynamicsInput) : null,
      spray: mapSprayToNative(dualCfg.spray),
      blendColor: Boolean(dualCfg.blendColor),
      antiAlias:
        typeof dualCfg.antiAlias === 'number'
          ? Math.max(0, Math.min(3, Math.round(dualCfg.antiAlias)))
          : null,
      blendTipsMode: dualCfg.blendTipsMode ?? 'normal',
      isColorTip: Boolean(dualCfg.isColorTip),
      isDualToneTip: Boolean(dualCfg.isDualToneTip),
      paper:
        dualCfg.paper && dualPaperKey
          ? {
              textureKey: dualPaperKey,
              density: dualCfg.paper.density,
              densitySensor: mapSensorToNative(dualCfg.paper.densitySensor),
              mode: dualCfg.paper.mode ?? 'normal',
              mappingMode: dualCfg.paper.mappingMode ?? 'canvas-locked',
              scale: dualCfg.paper.scale ?? 1,
              rotate: dualCfg.paper.rotate ?? 0,
              brightness: dualCfg.paper.brightness ?? 0,
              contrast: dualCfg.paper.contrast ?? 0,
              invert: Boolean(dualCfg.paper.inverted),
              applyEachPlot: Boolean(dualCfg.paper.applyEachPlot),
              emphasizeDensity: Boolean(dualCfg.paper.emphasizeDensity),
            }
          : null,
    };
  }

  const taperPayload = safeBs.taper
    ? {
        useIn: Boolean(safeBs.taper.useIn),
        inLength: safeBs.taper.inLength ?? 0,
        inRatio: safeBs.taper.inRatio ?? 0,
        useOut: Boolean(safeBs.taper.useOut),
        outLength: safeBs.taper.outLength ?? 0,
        outRatio: safeBs.taper.outRatio ?? 0,
        inOutType: safeBs.taper.inOutType ?? 2,
        inOutBySpeed: Boolean(safeBs.taper.inOutBySpeed),
        startingSharpness: safeBs.taper.startingSharpness ?? 0.5,
        endingSharpness: safeBs.taper.endingSharpness ?? 0.5,
        affectSize: safeBs.taper.affectSize !== false,
        minSizeRatio: safeBs.taper.minSizeRatio ?? 0,
        affectOpacity: Boolean(safeBs.taper.affectOpacity),
        affectDensity: Boolean(safeBs.taper.affectDensity),
        minDensityRatio: safeBs.taper.minDensityRatio ?? 0,
        affectAmountOfPaint: Boolean(safeBs.taper.affectAmountOfPaint),
        minAmountRatio: safeBs.taper.minAmountRatio ?? 0,
        affectDensityOfPaint: Boolean(safeBs.taper.affectDensityOfPaint),
        minPaintDensityRatio: safeBs.taper.minPaintDensityRatio ?? 0,
        affectLoad: Boolean(safeBs.taper.affectLoad),
      }
    : null;

  const isEraser = tool === 'eraser' || Boolean(safeBs.isTransparentInk);

  return {
    fgColor: [fg?.[0] ?? 0.05, fg?.[1] ?? 0.05, fg?.[2] ?? 0.05],
    bgColor: [bg?.[0] ?? 1.0, bg?.[1] ?? 1.0, bg?.[2] ?? 1.0],
    size: Math.max(0.5, Number.isFinite(safeBs.size) ? (safeBs.size as number) : 12),
    minSizeFactor: Math.max(0, Math.min(1, safeBs.minSizeFactor ?? 0.05)),
    opacity: Math.max(0.01, Math.min(1, safeBs.opacity ?? 1.0)),
    flow: Math.max(0.01, Math.min(1, safeBs.flow ?? 1.0)),
    brushDensity: Math.max(0.01, Math.min(1, safeBs.brushDensity ?? 1.0)),
    adjustDensityByGap: Boolean(safeBs.adjustDensityByGap),
    cspRules: Boolean(safeBs.cspRules),
    hardness: Math.max(0, Math.min(1, safeBs.hardness ?? 0.9)),
    antiAlias: Math.max(0, Math.min(3, Math.round(safeBs.antiAlias ?? 2))),
    spacing: Math.max(safeBs.cspRules ? 0.01 : 0.02, Math.min(4.0, safeBs.spacing || 0.1)),
    stabilization: Math.max(0, Math.min(50, safeBs.stabilization ?? 0)),
    sharpCorners: Boolean(safeBs.sharpCorners),
    postCorrection: Math.max(0, Math.min(5, Math.round(safeBs.postCorrection ?? 0))),
    smoothing: safeBs.smoothing !== false,
    usePressure:
      safeBs.usePressure !== undefined
        ? Boolean(safeBs.usePressure)
        : Boolean(safeBs.sizeSensor?.usePressure ?? true),
    useTilt: Boolean(safeBs.useTilt),
    tiltScale: safeBs.tiltScale ?? 1.0,
    pressureCurveGamma:
      typeof safeBs.pressureCurveGamma === 'number' && Number.isFinite(safeBs.pressureCurveGamma)
        ? Math.max(0.2, Math.min(5.0, safeBs.pressureCurveGamma))
        : 1.0,
    pressureCurve: sanitizeOptionalCurveForNative(safeBs.pressureCurve),
    pressureSmoothing:
      typeof safeBs.pressureSmoothing === 'number' && Number.isFinite(safeBs.pressureSmoothing)
        ? Math.max(0, Math.min(1, safeBs.pressureSmoothing))
        : 0.35,
    pressureInputMin:
      typeof safeBs.pressureInputMin === 'number' && Number.isFinite(safeBs.pressureInputMin)
        ? Math.max(0, Math.min(0.95, safeBs.pressureInputMin))
        : 0.0,
    pressureInputMax: (() => {
      const lo =
        typeof safeBs.pressureInputMin === 'number' && Number.isFinite(safeBs.pressureInputMin)
          ? Math.max(0, Math.min(0.95, safeBs.pressureInputMin))
          : 0.0;
      const hi =
        typeof safeBs.pressureInputMax === 'number' && Number.isFinite(safeBs.pressureInputMax)
          ? Math.max(0.05, Math.min(1, safeBs.pressureInputMax))
          : 1.0;
      return Math.max(lo + 0.05, Math.min(1, hi));
    })(),
    ignoreGlobalPressureCurve: Boolean(safeBs.ignoreGlobalPressureCurve),
    isEraser,
    isTransparentInk: Boolean(safeBs.isTransparentInk),
    isBgEraser: Boolean(isBgEraser),
    // Only enable ballistic post-lift flick extrapolation when speed-driven tapering is explicitly
    // enabled (`inOutBySpeed`); geometric end tapering (`useOut`) must never slide past pen-up.
    enableFlickTaper: Boolean(safeBs.taper?.inOutBySpeed),
    tipKey,
    subTipKeys,
    subTipOrder: safeBs.subTipOrder ?? 'sequential',
    isColorTip: Boolean(safeBs.isColorTip),
    isDualToneTip: Boolean(safeBs.isDualToneTip),
    thickness: Math.max(
      0.05,
      Math.min(20.0, typeof safeBs.thickness === 'number' && Number.isFinite(safeBs.thickness) ? safeBs.thickness : 1.0)
    ),
    thicknessVertical: Boolean(safeBs.thicknessVertical),
    customTipAngle: safeBs.customTipAngle ?? 0,
    customTipAngleDynamics: safeBs.customTipAngleDynamics ?? 'none',
    customTipRotationRandomScale: safeBs.customTipRotationRandomScale ?? 0,
    flipH: safeBs.flipH ?? 'none',
    flipV: safeBs.flipV ?? 'none',
    blendTipsMode: safeBs.blendTipsMode ?? 'normal',
    brushCombineMode: safeBs.brushCombineMode ?? 'normal',
    paperTextureKey: paperKey,
    surfaceTextureId: safeBs.surfaceTextureId ?? null,
    grain: safeBs.grain ?? 0,
    textureDensity: safeBs.textureDensity ?? 0,
    paperTextureMode: safeBs.paperTextureMode ?? 'subtract',
    grainMappingMode: safeBs.grainMappingMode ?? 'canvas-locked',
    paperTextureScale: safeBs.paperTextureScale ?? 1.0,
    paperTextureRotate: safeBs.paperTextureRotate ?? 0,
    paperTextureOffsetX: safeBs.paperTextureOffsetX ?? 0,
    paperTextureOffsetY: safeBs.paperTextureOffsetY ?? 0,
    paperTextureBrightness: safeBs.paperTextureBrightness ?? 0,
    paperTextureContrast: safeBs.paperTextureContrast ?? 0,
    paperTextureInvert: Boolean(safeBs.paperTextureInverted),
    paperTextureApplyEachPlot: safeBs.paperTextureApplyEachPlot !== false,
    emphasizeDensity: Boolean(safeBs.paperTextureEmphasizeDensity),
    wetEdge: safeBs.wetEdge ?? 0,
    wetEdgeRadius: safeBs.wetEdgeRadius ?? 3.0,
    wetEdgeAlphaPower: safeBs.wetEdgeAlphaPower ?? 1.0,
    wetEdgeValuePower: safeBs.wetEdgeValuePower ?? 1.0,
    sizeSensor: mapSensorToNative(safeBs.sizeSensor),
    opacitySensor: mapSensorToNative(safeBs.opacitySensor),
    densitySensor: mapSensorToNative(safeBs.densitySensor),
    thicknessSensor: mapSensorToNative(safeBs.thicknessSensor),
    intervalSensor: mapSensorToNative(safeBs.intervalSensor),
    textureDensitySensor: mapSensorToNative(safeBs.textureDensitySensor),
    angleSensor: mapSensorToNative(safeBs.angleSensor),
    dynamics: mapDynamicsToNative(safeBs.dynamics),
    spray: mapSprayToNative(safeBs.spray),
    taper: taperPayload,
    dualBrush: Boolean(dualPayload),
    dualBrushConfig: dualPayload,
    // Phase 5: Natural Paint, Pigment Mixing, Bristle Ribbon, Continuous Ribbon & Impasto
    presetKey: safeBs.preset ?? safeBs.brushName ?? null,
    renderMode: safeBs.renderMode ?? 'stamp',
    isRibbon: Boolean(safeBs.isRibbon),
    ribbonRepeatMode: safeBs.ribbonRepeatMode ?? 'repeat',
    colorMixing: Boolean(safeBs.colorMixing),
    perceptualMixing: safeBs.perceptualMixing !== false,
    amountOfPaint: safeBs.amountOfPaint ?? 0.75,
    densityOfPaint: safeBs.densityOfPaint ?? 0.85,
    colorStretch: safeBs.colorStretch ?? 0.5,
    mixGroundColor: Boolean(safeBs.mixGroundColor),
    useBlur: Boolean(safeBs.useBlur),
    blurStrength: safeBs.blurStrength ?? 0.35,
    mixingMode: safeBs.mixingMode ?? 'blend',
    amountOfPaintSensor: mapSensorToNative(safeBs.amountOfPaintSensor),
    densityOfPaintSensor: mapSensorToNative(safeBs.densityOfPaintSensor),
    colorStretchSensor: mapSensorToNative(safeBs.colorStretchSensor),
    bristleSplaySensor: mapSensorToNative(safeBs.bristleSplaySensor),
    paintLoadSensor: mapSensorToNative(safeBs.paintLoadSensor),
    grainPenetrationSensor: mapSensorToNative(safeBs.grainPenetrationSensor),
    dualSurfaceTextureId: safeBs.dualSurfaceTextureId ?? null,
    dualGrainDepth: safeBs.dualGrainDepth ?? 0.0,
    bristle: safeBs.bristle
      ? {
          profile: safeBs.bristle.profile ?? 'filbert',
          count: Math.max(4, Math.min(64, Math.round(safeBs.bristle.count ?? 24))),
          clumping: safeBs.bristle.clumping ?? 0.35,
          stiffness: safeBs.bristle.stiffness ?? 0.55,
          length: safeBs.bristle.length ?? 1.0,
          splay: safeBs.bristle.splay ?? 0.4,
          irregularity: safeBs.bristle.irregularity ?? 0.3,
          edgeRidge: safeBs.bristle.edgeRidge ?? 0.45,
        }
      : null,
    naturalPaint: safeBs.naturalPaint
      ? {
          enabled: Boolean(safeBs.naturalPaint.enabled),
          spatialMixing: safeBs.naturalPaint.spatialMixing !== false,
          pigmentMixingStrength: safeBs.naturalPaint.pigmentMixingStrength ?? 0.85,
          paintLoad: safeBs.naturalPaint.paintLoad ?? 0.85,
          depletionRate: safeBs.naturalPaint.depletionRate ?? 0.25,
          wetness: safeBs.naturalPaint.wetness ?? 0.45,
          viscosity: safeBs.naturalPaint.viscosity ?? 0.5,
          autoClean: safeBs.naturalPaint.autoClean !== false,
          chargePerPressure: safeBs.naturalPaint.chargePerPressure ?? 0.5,
          dryBrush: safeBs.naturalPaint.dryBrush ?? 0.0,
          granulation: safeBs.naturalPaint.granulation ?? 0.0,
          penetrationCurve: fitPenetrationCurveExponent(safeBs.naturalPaint.penetrationCurve),
          penetrationCurvePoints: sanitizeOptionalCurveForNative(safeBs.naturalPaint.penetrationCurve),
        }
      : null,
    impasto: safeBs.impasto
      ? {
          enabled: Boolean(safeBs.impasto.enabled),
          depth: safeBs.impasto.depth ?? 0.72,
          bristleRelief: safeBs.impasto.bristleRelief ?? 0.78,
          gloss: safeBs.impasto.gloss ?? 0.42,
          reliefContrast: safeBs.impasto.reliefContrast ?? 1.15,
          lightAzimuth: safeBs.impasto.lightAzimuth ?? 315,
          lightElevation: safeBs.impasto.lightElevation ?? 50,
        }
      : null,
  };
}

let nativeBrushSyncSeq = 0;

/**
 * Uploads any uncached custom tips / sub-tips / dual-tips / paper texture once by content hash,
 * then syncs the full CSP-compatible `NativeBrushConfig` to `ink-engine`.
 */
export async function syncNativeFullBrushConfig(
  tool: ToolType,
  bs: BrushSettings | Partial<BrushSettings> | null | undefined,
  primaryColor: string,
  secondaryColor: string,
  isBgEraser = false
): Promise<void> {
  if (!cachedNativeActive || !isEngineBackendActive() || !bs) return;
  const seq = ++nativeBrushSyncSeq;
  try {
    const payload = await buildNativeBrushConfigPayload(
      tool,
      bs,
      primaryColor,
      secondaryColor,
      isBgEraser
    );
    if (seq !== nativeBrushSyncSeq) return;
    await setNativeFullBrush(payload);
  } catch {
    // Ignore transient IPC / malformed brush config errors during sync
  }
}

export function setNativePolicy(policy: NativeInteractionPolicy): Promise<void> {
  const modifierKeys = policy.modifierKeys
    ? extractNativeModifierKeyBindings(policy.modifierKeys)
    : undefined;
  const payload: NativeInteractionPolicy = modifierKeys
    ? { ...policy, modifierKeys }
    : { ...policy };
  return invokeFireAndForget('native_engine_set_policy', { policy: payload });
}

export async function isNativeStrokeActive(): Promise<boolean> {
  if (!cachedNativeActive || !isEngineBackendActive()) return false;
  try {
    return Boolean(await invokeNative<boolean>('native_engine_is_stroke_active'));
  } catch {
    return false;
  }
}

/**
 * Synchronously flushes (or cancels) any active native DX12 stroke on the engine thread via
 * Wave 2B's `EngineCommand::BarrierFlushOrCancelStroke` (`native_flush_active_stroke`).
 */
export async function flushNativeActiveStroke(commit: boolean = true): Promise<void> {
  if (!cachedNativeActive || !isEngineBackendActive()) return;
  try {
    await invokeNative<void>('native_flush_active_stroke', { commit: Boolean(commit) });
  } catch {
    // Ignore transient IPC errors during window teardown
  }
}

/**
 * Sets or clears the document-space native Symmetry Ruler in `ink-engine` (`native_set_symmetry_ruler`).
 * Expects `centerX` / `centerY` in document pixels (see `toDocSpaceSymmetryRuler`).
 */
export function setNativeSymmetryRuler(config: NativeSymmetryRulerConfig | null): Promise<void> {
  if (!config) {
    return invokeFireAndForget('native_set_symmetry_ruler', { config: null });
  }
  const mode: NativeSymmetryMode = VALID_SYMMETRY_MODES.has(config.mode) ? config.mode : 'off';
  const payload: NativeSymmetryRulerConfig = {
    enabled: Boolean(config.enabled),
    visible: config.visible !== false,
    mode,
    centerX: Number.isFinite(config.centerX) ? config.centerX : 0,
    centerY: Number.isFinite(config.centerY) ? config.centerY : 0,
    angleDeg: Number.isFinite(config.angleDeg) ? Math.max(-360, Math.min(360, config.angleDeg)) : 0,
    radialCount: Number.isFinite(config.radialCount)
      ? Math.max(2, Math.min(16, Math.round(config.radialCount)))
      : 6,
  };
  return invokeFireAndForget('native_set_symmetry_ruler', { config: payload });
}

/**
 * Switches `ink-engine`'s stroke stabilizer between classic CSP 3-stage exponential smoothing
 * (`weighted-ema`) and Pull-String ("Lazy Mouse") fixed-radius deadzone (`pull-string`).
 */
export function setNativeStabilizerMode(
  mode: NativeStabilizerMode,
  pullStringRadiusPx: number
): Promise<void> {
  const safe = sanitizeStabilizerModeConfig({ mode, pullStringRadiusPx });
  return invokeFireAndForget('native_set_stabilizer_mode', {
    mode: safe.mode,
    pullStringRadiusPx: safe.pullStringRadiusPx,
  });
}

/**
 * Configures GPU pro cursor overlays (center dot, precision crosshair, direction tick).
 */
export function setNativeCursorProOptions(options: NativeCursorProOptions): Promise<void> {
  const safe = sanitizeCursorProOptions(options);
  return invokeFireAndForget('native_set_cursor_pro_options', { options: safe });
}

/**
 * Native stroke barrier invoked before history mutations (`undo` / `redo` / `jumpHistory`).
 * Uses Wave 2B's engine-thread `native_flush_active_stroke` barrier so any active DX12 stroke
 * commits (or cancels when `commitOrTimeout === false`) cleanly before `documents.write()` runs.
 */
export async function ensureNativeStrokeFlushedBeforeHistory(
  commitOrTimeout: boolean | number = true
): Promise<void> {
  await whenNativeVectorRasterIdle();
  if (!cachedNativeActive || !isEngineBackendActive()) return;
  const commit = typeof commitOrTimeout === 'boolean' ? commitOrTimeout : true;
  await flushNativeActiveStroke(commit);
}

export function clearNativeCanvas(): Promise<void> {
  return invokeFireAndForget('native_engine_clear_canvas');
}

export async function getNativeDiagnostics(): Promise<NativeEngineDiagnostics | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    return await invokeNative<NativeEngineDiagnostics>('native_engine_get_diagnostics');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Phase 2: Document Lifecycle & Zero-Copy File I/O Commands
// ---------------------------------------------------------------------------

const inFlightCreatePromises = new Map<string, Promise<NativeDocumentMetaSnapshot | null>>();
const inFlightOpenPromises = new Map<string, Promise<NativeOpenDocumentResult>>();

export async function createNativeDocument(params: {
  docId: string;
  name: string;
  dimensions: CanvasDimensions;
  colorMode?: CanvasColorMode;
  backgroundHex?: string;
  defaultToneFrequency?: number;
  canvasTexture?: CanvasTextureSettings | null;
}): Promise<NativeDocumentMetaSnapshot | null> {
  if (!params || typeof params !== 'object') {
    return null;
  }
  // TASK-208 web: at cold start the WASM engine spawns when the workspace mounts —
  // which happens right after this call (setAppView runs in the same handler).
  // Wait for the engine instead of dropping the document creation.
  if (isWebEngineMode() && !isEngineBackendActive()) {
    const ready = await waitForWebEngineReady(15_000);
    if (!ready) return null;
  }
  const active = await ensureNativeBridgeActive();
  if (!active) {
    return null;
  }

  const resolvedDocId =
    typeof params.docId === 'string' && params.docId ? params.docId : `doc-${Date.now()}`;
  const existingInFlight = inFlightCreatePromises.get(resolvedDocId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const safeDims: CanvasDimensions = {
    width:
      typeof params.dimensions?.width === 'number' &&
      Number.isFinite(params.dimensions.width) &&
      params.dimensions.width >= 1
        ? Math.round(params.dimensions.width)
        : 1920,
    height:
      typeof params.dimensions?.height === 'number' &&
      Number.isFinite(params.dimensions.height) &&
      params.dimensions.height >= 1
        ? Math.round(params.dimensions.height)
        : 1080,
    dpi:
      typeof params.dimensions?.dpi === 'number' &&
      Number.isFinite(params.dimensions.dpi) &&
      params.dimensions.dpi >= 1
        ? Math.round(params.dimensions.dpi)
        : 300,
  };
  const payload = {
    docId: resolvedDocId,
    name: typeof params.name === 'string' && params.name ? params.name : 'Untitled',
    dimensions: safeDims,
    colorMode: params.colorMode ?? 'color',
    backgroundHex:
      typeof params.backgroundHex === 'string' && params.backgroundHex.trim().length > 0
        ? params.backgroundHex
        : '#ffffff',
    defaultToneFrequency:
      typeof params.defaultToneFrequency === 'number' &&
      Number.isFinite(params.defaultToneFrequency)
        ? params.defaultToneFrequency
        : 60,
    canvasTexture: params.canvasTexture ?? null,
  };

  const attemptCreate = async (): Promise<NativeDocumentMetaSnapshot | null> => {
    const snap = await invokeNative<NativeDocumentMetaSnapshot | null | undefined>(
      'native_engine_create_document',
      payload
    );
    if (!snap || typeof snap !== 'object') return null;
    return {
      ...snap,
      layers: Array.isArray(snap.layers) ? snap.layers : [],
    };
  };

  const taskPromise = (async (): Promise<NativeDocumentMetaSnapshot | null> => {
    try {
      const snap = await attemptCreate();
      if (snap) return snap;
      console.warn('[NativeEngine] createNativeDocument returned empty snapshot, retrying once:', resolvedDocId);
    } catch (err) {
      console.warn('[NativeEngine] createNativeDocument failed, retrying once:', resolvedDocId, err);
    }

    await new Promise((resolve) => setTimeout(resolve, 120));
    if (!(await ensureNativeBridgeActive())) {
      return null;
    }
    try {
      return await attemptCreate();
    } catch (retryErr) {
      console.warn('[NativeEngine] createNativeDocument retry failed:', resolvedDocId, retryErr);
      return null;
    }
  })().finally(() => {
    if (inFlightCreatePromises.get(resolvedDocId) === taskPromise) {
      inFlightCreatePromises.delete(resolvedDocId);
    }
  });

  inFlightCreatePromises.set(resolvedDocId, taskPromise);
  return taskPromise;
}

export async function openNativeDocumentFromPath(
  docId: string,
  path: string
): Promise<NativeOpenDocumentResult> {
  const openPromise = (async () => {
    if (isWebEngineMode() && !isEngineBackendActive()) {
      const ready = await waitForWebEngineReady(20_000);
      if (!ready) {
        throw new Error('Web engine did not become ready in time');
      }
    }
    return invokeNative<NativeOpenDocumentResult>('native_engine_open_file', {
      docId,
      path,
    });
  })().finally(() => {
    if (inFlightOpenPromises.get(docId) === openPromise) {
      inFlightOpenPromises.delete(docId);
    }
  });
  inFlightOpenPromises.set(docId, openPromise);
  return openPromise;
}

export async function openNativeDocumentBytes(
  docId: string,
  fileName: string,
  bytes: Uint8Array
): Promise<NativeOpenDocumentResult> {
  const openPromise = (async () => {
    // Web cold-start: wait for the WASM engine spawned by CanvasArea mount
    // before touching open_ink_bytes / webInvoke (which reject with
    // "wasm engine init not started" if called before initWasmEngine).
    if (isWebEngineMode() && !isEngineBackendActive()) {
      const ready = await waitForWebEngineReady(20_000);
      if (!ready) {
        throw new Error('Web engine did not become ready in time');
      }
    }
    // TASK-210 — web branch: route `.ink` opens through the dedicated
    // `open_ink_bytes` wasm binding (raw bytes borrowed as &[u8], no JSON
    // bloat) instead of the `native_engine_open_file_bytes` dispatch stub.
    // Colliding docIds are replaced cleanly by the binding. Other formats keep
    // the existing dispatch path.
    if (isWebEngineMode() && fileName.toLowerCase().endsWith('.ink')) {
      const result = (await webOpenInkBytes({ docId, fileName, bytes })) as
        | NativeOpenDocumentResult
        | undefined;
      if (result && result.doc) return result;
      throw new Error(`ink-wasm open_ink_bytes returned no document meta for ${docId}`);
    }
    const invoke = await getTauriInvoke();
    const payload =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : bytes.slice();
    return invoke<NativeOpenDocumentResult>('native_engine_open_file_bytes', payload, {
      headers: {
        'x-doc-id': encodeURIComponent(docId),
        'x-file-name': encodeURIComponent(fileName),
      },
    });
  })().finally(() => {
    if (inFlightOpenPromises.get(docId) === openPromise) {
      inFlightOpenPromises.delete(docId);
    }
  });
  inFlightOpenPromises.set(docId, openPromise);
  return openPromise;
}

export async function saveNativeInkDocument(
  docId: string,
  path: string
): Promise<NativeSaveInkResult> {
  await whenNativeVectorRasterIdle();
  return invokeNative<NativeSaveInkResult>('native_engine_save_ink', {
    docId,
    path,
  });
}

/** Saves into the `.clip` file the document was opened from. */
export async function saveNativeClipDocument(
  docId: string,
  path: string
): Promise<Pick<NativeSaveInkResult, 'bytesWritten' | 'previewDataUrl'>> {
  await whenNativeVectorRasterIdle();
  return invokeNative('native_engine_save_clip', { docId, path });
}

export interface NativeIncrementalSaveTarget {
  path: string;
  fileName: string;
  extension: string;
}

export async function prepareNativeIncrementalSavePath(
  sourcePath: string,
  preferredExtension?: string | null
): Promise<NativeIncrementalSaveTarget> {
  return invokeNative<NativeIncrementalSaveTarget>('native_prepare_incremental_save_path', {
    sourcePath,
    preferredExtension: preferredExtension ?? null,
  });
}

export async function saveNativeInkDocumentIncremental(
  docId: string,
  sourcePath: string
): Promise<NativeSaveInkResult> {
  await whenNativeVectorRasterIdle();
  return invokeNative<NativeSaveInkResult>('native_engine_save_ink_incremental', {
    docId,
    sourcePath,
  });
}

export async function saveNativeInkDocumentWithDialog(
  docId: string,
  suggestedName: string,
  initialDir?: string
): Promise<NativeSaveInkResult> {
  await whenNativeVectorRasterIdle();
  return invokeNative<NativeSaveInkResult>('native_engine_save_ink_with_dialog', {
    docId,
    suggestedName,
    initialDir: initialDir ?? null,
  });
}

export async function switchNativeDocument(
  docId: string
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive && !(await ensureNativeBridgeActive())) return null;
  if (!isEngineBackendActive()) return null;
  try {
    return await invokeNative<NativeDocumentMetaSnapshot>('native_engine_switch_document', {
      docId,
    });
  } catch {
    return null;
  }
}

export async function closeNativeDocument(docId: string): Promise<boolean> {
  if (!cachedNativeActive || !isEngineBackendActive()) return false;
  try {
    return await invokeNative<boolean>('native_engine_close_document', { docId });
  } catch {
    return false;
  }
}

export async function getNativeDocumentState(
  docId?: string
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!(await ensureNativeBridgeActive())) return null;
  if (docId) {
    const pendingCreate = inFlightCreatePromises.get(docId);
    if (pendingCreate) {
      const created = await pendingCreate;
      if (created) return created;
    }
    const pendingOpen = inFlightOpenPromises.get(docId);
    if (pendingOpen) {
      try {
        const opened = await pendingOpen;
        if (opened?.doc) return opened.doc;
      } catch {
        // Fall through to query live state if the open failed
      }
    }
  }
  try {
    return await invokeNative<NativeDocumentMetaSnapshot | null>(
      'native_engine_get_document_state',
      { docId: docId ?? null }
    );
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Phase 2: Layer Tree CRUD, Properties, Masks & Dirty-Rect Raster Ingestion
// ---------------------------------------------------------------------------

export async function addNativeLayer(
  docId: string,
  layer: LayerItem,
  insertIndex?: number,
  recordHistory: boolean = true
): Promise<NativeDocumentMetaSnapshot | null> {
  // Web cold-start fallback: mirror createNativeDocument — the engine spawns
  // when the workspace mounts, which happens right after this call. Without
  // the poll, webEngineReadyState() resolves false immediately (the mount
  // hook has not started init yet) and the add is silently dropped — the
  // PdfLinked seed layer then never reaches the engine ("Layer not found"
  // on the first tile ingest).
  if (isWebEngineMode() && !isEngineBackendActive()) {
    const ready = await waitForWebEngineReady(15_000);
    if (!ready) return null;
  }
  return sendLayerOrder(docId, async (unknown) => {
    if (!(await ensureNativeBridgeActive())) return null;
    const isBelow = (made: EngineLayer) =>
      (insertIndex ?? 0) > snapshotLayers(made).findIndex((l) => l.id === made.layerId);
    return invokeNative<NativeDocumentMetaSnapshot>('native_engine_add_layer', {
      docId,
      layer: toNativeLayerNodeMeta(layer),
      insertIndex: insertIndex === undefined ? null : insertIndex + unknown.filter(isBelow).length,
      recordHistory,
    });
  });
}

export async function deleteNativeLayer(
  docId: string,
  layerId: string,
  recordHistory: boolean = true
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!(await ensureNativeBridgeActive())) return null;
  return inVectorRasterOrder(() =>
    invokeNative<NativeDocumentMetaSnapshot>('native_engine_delete_layer', {
      docId,
      layerId,
      recordHistory,
    })
  );
}

export async function duplicateNativeLayer(
  docId: string,
  sourceLayerId: string,
  newLayerId: string,
  recordHistory: boolean = true
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!(await ensureNativeBridgeActive())) return null;
  return inVectorRasterOrder(() =>
    invokeNative<NativeDocumentMetaSnapshot>('native_engine_duplicate_layer', {
      docId,
      sourceLayerId,
      newLayerId,
      recordHistory,
    })
  );
}

export async function reorderNativeLayers(
  docId: string,
  orderedIds: string[],
  parentOverrides?: Record<string, string | null>,
  recordHistory: boolean = true
): Promise<NativeDocumentMetaSnapshot | null> {
  return sendLayerOrder(docId, async (unknown) => {
    if (!(await ensureNativeBridgeActive())) return null;
    return invokeNative<NativeDocumentMetaSnapshot>('native_engine_reorder_layers', {
      docId,
      orderedIds: withUnknownIds(unknown, orderedIds, parentOverrides),
      parentOverrides: parentOverrides ?? null,
      recordHistory,
    });
  });
}

export async function updateNativeLayer(
  docId: string,
  layerId: string,
  patch: NativeLayerPropsPatch
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!(await ensureNativeBridgeActive())) return null;
  const update = () =>
    invokeNative<NativeDocumentMetaSnapshot>('native_engine_update_layer', {
      docId,
      layerId,
      patch,
    });
  // A lock would reject the strokes drawn before it
  return inVectorRasterOrder(update);
}

export async function syncNativeLayers(
  docId: string,
  layers: LayerItem[],
  activeLayerId?: string | null,
  options?: {
    recordHistory?: boolean;
    historyLabel?: string;
    /** `[source, new id]` layers whose pixels are copied in the same undo step. */
    duplicates?: Array<[string, string]>;
    /** What the app has to restore together with the layers */
    documentStateDelta?: DocumentStateDelta;
  }
): Promise<NativeDocumentMetaSnapshot | null> {
  const sync = async (unknown: EngineLayer[]) => {
    if (!(await ensureNativeBridgeActive())) return null;
    const list = unknown.reduce(
      (known, made) => insertLayerFromSnapshot(known, snapshotLayers(made), made.layerId),
      layers
    );
    return invokeNative<NativeDocumentMetaSnapshot>('native_engine_sync_layers', {
      docId,
      layers: list.map(toNativeLayerNodeMeta),
      // Rust has made the new layer the active one
      activeLayerId: list === layers ? (activeLayerId ?? null) : null,
      recordHistory: options?.recordHistory ?? false,
      historyLabel: options?.historyLabel ?? null,
      duplicates: options?.duplicates ?? [],
      documentStateDelta: options?.documentStateDelta ?? null,
    });
  };
  // An older list must never arrive after a newer one, or after an edit or undo of its content
  return sendLayerOrder(docId, sync);
}

export function setNativeActiveLayer(
  docId: string,
  layerId: string | null
): Promise<void> {
  if (!cachedNativeActive || !isEngineBackendActive() || !docId) return Promise.resolve();
  return invokeFireAndForget('native_engine_set_active_layer', {
    docId,
    layerId: layerId ?? null,
  });
}

export async function setNativeCanvasTexture(
  docId: string,
  canvasTexture: CanvasTextureSettings | null,
  recordHistory: boolean = true,
  options?: { hasBeforeOverride?: boolean; beforeCanvasTexture?: CanvasTextureSettings | null }
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!docId || !isEngineBackendActive()) return null;
  const active = await ensureNativeBridgeActive();
  if (!active) return null;
  try {
    const snap = await invokeNative<NativeDocumentMetaSnapshot | null | undefined>(
      'native_engine_set_canvas_texture',
      {
        docId,
        canvasTexture: canvasTexture ?? null,
        recordHistory,
        hasBeforeOverride: Boolean(options?.hasBeforeOverride),
        beforeCanvasTexture: options?.beforeCanvasTexture ?? null,
      }
    );
    if (!snap || typeof snap !== 'object') return null;
    return {
      ...snap,
      layers: Array.isArray(snap.layers) ? snap.layers : [],
    };
  } catch {
    return null;
  }
}

export async function syncNativeDocumentMeta(
  docId: string,
  meta: {
    name?: string;
    perspectiveRuler?: unknown;
    straightRuler?: unknown;
    animationTimeline?: unknown;
    timelapse?: unknown;
    workTimeMs?: number;
  }
): Promise<void> {
  if (!cachedNativeActive || !isEngineBackendActive() || !docId) return;
  await invokeNative<void>('native_engine_sync_document_meta', {
    docId,
    name: meta.name ?? null,
    perspectiveRuler: meta.perspectiveRuler === undefined ? null : meta.perspectiveRuler,
    straightRuler: meta.straightRuler === undefined ? null : meta.straightRuler,
    animationTimeline: meta.animationTimeline === undefined ? null : meta.animationTimeline,
    timelapse: meta.timelapse === undefined ? null : meta.timelapse,
    workTimeMs: typeof meta.workTimeMs === 'number' && Number.isFinite(meta.workTimeMs)
      ? Math.max(0, Math.round(meta.workTimeMs))
      : null,
  });
}

export async function clearNativeLayer(
  docId: string,
  layerId: string,
  recordHistory: boolean = true
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return inVectorRasterOrder(() => {
    strokesBeforeFailure.delete(strokeListKey(docId, layerId));
    return invokeNative<NativeDocumentMetaSnapshot>('native_engine_clear_layer', {
      docId,
      layerId,
      recordHistory,
    });
  });
}

export async function setNativeBackgroundColor(
  docId: string,
  layerId: string,
  hex: string,
  recordHistory: boolean = true
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeNative<NativeDocumentMetaSnapshot>('native_engine_set_background_color', {
    docId,
    layerId,
    hex,
    recordHistory,
  });
}

export async function mergeNativeDown(
  docId: string,
  srcLayerId: string
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return inVectorRasterOrder(() =>
    invokeNative<NativeDocumentMetaSnapshot>('native_engine_merge_down', {
      docId,
      srcLayerId,
    })
  );
}

export async function mergeNativeFolder(
  docId: string,
  folderId: string,
  newLayerId: string
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  await whenNativeVectorRasterIdle();
  return invokeNative<NativeDocumentMetaSnapshot>('native_engine_merge_folder', {
    docId,
    folderId,
    newLayerId,
  });
}

export async function mergeNativeLayers(
  docId: string,
  layerIds: string[],
  newLayerId: string
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isTauriDesktopRuntime()) return null;
  await whenNativeVectorRasterIdle();
  return invokeNative<NativeDocumentMetaSnapshot>('native_engine_merge_layers', {
    docId,
    layerIds,
    newLayerId,
  });
}

export async function mergeNativeVisibleToNewLayer(
  docId: string,
  newLayerId: string,
  name: string
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  await whenNativeVectorRasterIdle();
  return invokeNative<NativeDocumentMetaSnapshot | null>(
    'native_engine_merge_visible_to_new_layer',
    {
      docId,
      newLayerId,
      name,
    }
  );
}

export async function addNativeLayerMask(
  docId: string,
  layerId: string,
  defaultValue: number = 255,
  recordHistory: boolean = true,
  /** Build the mask from the active selection (reveals it, or hides it when `invert`). */
  options: { fromSelection?: boolean; invert?: boolean } = {}
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeNative<NativeDocumentMetaSnapshot>('native_engine_add_mask', {
    docId,
    layerId,
    defaultValue,
    recordHistory,
    fromSelection: options.fromSelection ?? false,
    invert: options.invert ?? false,
  });
}

export async function removeNativeLayerMask(
  docId: string,
  layerId: string,
  applyToRaster: boolean = false,
  recordHistory: boolean = true
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeNative<NativeDocumentMetaSnapshot>('native_engine_remove_mask', {
    docId,
    layerId,
    applyToRaster,
    recordHistory,
  });
}

export async function resizeNativeCanvas(params: {
  docId: string;
  dimensions: CanvasDimensions;
  offsetX?: number;
  offsetY?: number;
  scaleContent?: boolean;
  bgHex?: string;
  recordHistory?: boolean;
  /** What undo has to restore in the app together with the canvas */
  documentStateDelta?: DocumentStateDelta;
  /** Layers whose text, strokes or frames move with the pixels, in the same undo step */
  movedLayers?: LayerItem[];
}): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  const contents = (params.movedLayers ?? []).map((l) => ({
    layerId: l.id,
    textData: l.textData,
    vectorStrokes: l.vectorStrokes,
    comicFrames: l.comicFrames,
  }));
  return inVectorRasterOrder(() => {
    // Rust gets the full stroke lists, also those of failed drawings
    for (const { layerId } of contents) {
      strokesBeforeFailure.delete(strokeListKey(params.docId, layerId));
    }
    return invokeNative<NativeDocumentMetaSnapshot>('native_engine_resize_canvas', {
      docId: params.docId,
      dimensions: params.dimensions,
      offsetX: Math.round(params.offsetX ?? 0),
      offsetY: Math.round(params.offsetY ?? 0),
      scaleContent: Boolean(params.scaleContent),
      bgHex: params.bgHex ?? '#ffffff',
      recordHistory: params.recordHistory ?? true,
      documentStateDelta: params.documentStateDelta ?? null,
      contents,
    });
  });
}

/**
 * Raw binary IPC ingestion of a dirty rectangle (RGBA8 or 8-bit mask) into Rust's sparse
 * tile grid — used when UI-edited layers (text, 3D bakes, image paste) commit.
 */
export async function ingestNativeDirtyRect(params: {
  docId: string;
  layerId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  bytes: Uint8Array;
  isMask?: boolean;
  recordHistory?: boolean;
  actionType?: string;
  label?: string;
  peerId?: string;
  strokeId?: string;
}): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  // TASK-208 web: Tauri's raw-bytes-body + headers IPC shape does not exist in the
  // browser. Route pixels through the dedicated zero-copy wasm binding (Uint8Array
  // borrowed as &[u8]) instead of the JSON dispatch channel — same engine-side
  // ingest (tiles + dirty rect + history) as native.
  if (isWebEngineMode()) {
    return (await webIngestDirtyRect({
      docId: params.docId,
      layerId: params.layerId,
      x: params.x,
      y: params.y,
      width: params.width,
      height: params.height,
      isMask: params.isMask,
      recordHistory: params.recordHistory,
      actionType: params.actionType,
      label: params.label,
      peerId: params.peerId,
      strokeId: params.strokeId,
      bytes: params.bytes,
    })) as NativeDocumentMetaSnapshot;
  }
  const invoke = await getTauriInvoke();
  const payload =
    params.bytes.byteOffset === 0 && params.bytes.byteLength === params.bytes.buffer.byteLength
      ? params.bytes
      : params.bytes.slice();
  const headers: Record<string, string> = {
    'x-doc-id': encodeURIComponent(params.docId),
    'x-layer-id': encodeURIComponent(params.layerId),
    'x-x': String(Math.round(params.x)),
    'x-y': String(Math.round(params.y)),
    'x-width': String(Math.max(1, Math.round(params.width))),
    'x-height': String(Math.max(1, Math.round(params.height))),
    'x-is-mask': params.isMask ? '1' : '0',
    'x-record-history': params.recordHistory === false ? '0' : '1',
    'x-action-type': encodeURIComponent(params.actionType ?? 'raster'),
    'x-label': encodeURIComponent(params.label ?? 'Edit Layer'),
  };
  if (params.peerId) headers['x-peer-id'] = encodeURIComponent(params.peerId);
  if (params.strokeId) headers['x-stroke-id'] = encodeURIComponent(params.strokeId);
  return invoke<NativeDocumentMetaSnapshot>('native_engine_ingest_dirty_rect', payload, {
    headers,
  });
}

/**
 * Replaces text and pixels of a text layer in one undo step. Everything goes in one call, so an
 * undo can never land between the old and the new text.
 */
export async function commitNativeTextLayer(params: {
  docId: string;
  layer: LayerItem;
  chunks: Array<{ x: number; y: number; width: number; height: number; bytes: Uint8Array }>;
}): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isTauriDesktopRuntime()) return null;
  const { docId, layer, chunks } = params;
  const json = new TextEncoder().encode(
    JSON.stringify({
      docId,
      layerId: layer.id,
      name: layer.name,
      textData: layer.textData,
      rects: chunks.map(({ x, y, width, height }) => ({ x, y, width, height })),
    })
  );
  const size = chunks.reduce((sum, c) => sum + c.bytes.byteLength, 4 + json.byteLength);
  const payload = new Uint8Array(size);
  new DataView(payload.buffer).setUint32(0, json.byteLength, true);
  payload.set(json, 4);
  let offset = 4 + json.byteLength;
  for (const { bytes } of chunks) {
    payload.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return inVectorRasterOrder(async () => {
    const invoke = await getTauriInvoke();
    return invoke<NativeDocumentMetaSnapshot>('native_engine_commit_text_layer', payload);
  }, true);
}

/** Turns a text or vector layer into a raster layer in one undo step, after its last stroke. */
export async function rasterizeNativeLayer(
  docId: string,
  layerId: string
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!cachedNativeActive || !isTauriDesktopRuntime()) return null;
  return inVectorRasterOrder(
    () => invokeNative<NativeDocumentMetaSnapshot>('native_engine_rasterize_layer', { docId, layerId }),
    true
  );
}

// ---------------------------------------------------------------------------
// Phase 2: Rust CoW Undo / Redo & Collaborative Selective Undo Commands
// ---------------------------------------------------------------------------

export async function nativeUndo(docId: string): Promise<NativeHistoryMutationResult | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeHistoryStep('native_engine_undo', { docId });
}

export async function nativeRedo(docId: string): Promise<NativeHistoryMutationResult | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeHistoryStep('native_engine_redo', { docId });
}

export async function nativeJumpHistory(
  docId: string,
  targetIndex: number
): Promise<NativeHistoryMutationResult | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeHistoryStep('native_engine_jump_history', {
    docId,
    targetIndex,
  });
}

export async function nativeSelectiveUndo(
  docId: string,
  peerId?: string | number | null,
  strokeId?: string | null
): Promise<NativeHistoryMutationResult | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeHistoryStep('native_engine_selective_undo', {
    docId,
    peerId: peerId !== undefined && peerId !== null ? String(peerId) : null,
    strokeId: strokeId ?? null,
  });
}

export async function nativeSelectiveRedo(
  docId: string,
  peerId?: string | number | null
): Promise<NativeHistoryMutationResult | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeHistoryStep('native_engine_selective_redo', {
    docId,
    peerId: peerId !== undefined && peerId !== null ? String(peerId) : null,
  });
}

export async function nativePushHistoryMeta(params: {
  docId: string;
  actionType: string;
  label: string;
  layerId?: string | null;
  documentStateDelta?: unknown;
  coalesceKey?: string;
}): Promise<NativeHistoryStateSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeNative<NativeHistoryStateSnapshot>('native_engine_push_history_meta', {
    docId: params.docId,
    actionType: params.actionType,
    label: params.label,
    layerId: params.layerId ?? null,
    documentStateDelta: params.documentStateDelta ?? null,
    coalesceKey: params.coalesceKey ?? null,
  });
}

export async function nativeGetHistory(docId: string): Promise<NativeHistoryStateSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    return await invokeNative<NativeHistoryStateSnapshot>('native_engine_get_history', { docId });
  } catch {
    return null;
  }
}

export async function nativeResetHistory(
  docId: string,
  label?: string
): Promise<NativeHistoryStateSnapshot | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    return await invokeNative<NativeHistoryStateSnapshot>('native_engine_reset_history', {
      docId,
      label: label ?? null,
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Phase 2: Tiered Memory, Async Thumbnails, Timelapse & Crash Recovery
// ---------------------------------------------------------------------------

export async function getNativeMemoryStats(): Promise<NativeMemoryStats | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    return await invokeNative<NativeMemoryStats>('native_engine_get_memory_stats');
  } catch {
    return null;
  }
}

export async function setNativeMemoryBudget(
  input: NativeMemoryBudgetInput
): Promise<NativeMemoryStats | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    return await invokeNative<NativeMemoryStats>('native_engine_set_memory_budget', { input });
  } catch {
    return null;
  }
}

export async function purgeNativeMemory(): Promise<NativeMemoryStats | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  try {
    return await invokeNative<NativeMemoryStats>('native_engine_purge_memory');
  } catch {
    return null;
  }
}

export function requestNativeThumbnails(docId: string, layerIds?: string[]): Promise<void> {
  return invokeFireAndForget('native_engine_request_thumbnails', {
    docId,
    layerIds: layerIds ?? null,
  });
}

export async function captureNativeTimelapseFrame(params: {
  docId: string;
  sessionId: string;
  frameIndex: number;
  maxDim?: number;
  captureArea?: string;
}): Promise<NativeTimelapseCaptureResult | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeNative<NativeTimelapseCaptureResult>('native_engine_capture_timelapse_frame', {
    docId: params.docId,
    sessionId: params.sessionId,
    frameIndex: params.frameIndex,
    maxDim: params.maxDim ?? 1920,
    captureArea: params.captureArea ?? null,
  });
}

export async function nativeRecoveryCheckpoint(
  docId: string,
  sessionId: string,
  manifestJson?: string
): Promise<NativeRecoveryCheckpointResult | null> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  return invokeNative<NativeRecoveryCheckpointResult>('native_engine_recovery_checkpoint', {
    docId,
    sessionId,
    manifestJson: manifestJson ?? null,
  });
}

export async function nativeRecoveryRestore(
  sessionId: string,
  docId: string
): Promise<NativeDocumentMetaSnapshot> {
  return invokeNative<NativeDocumentMetaSnapshot>('native_engine_recovery_restore', {
    sessionId,
    docId,
  });
}

// ---------------------------------------------------------------------------
// Event Subscriptions (Rust -> React)
// ---------------------------------------------------------------------------

function subscribeTauriEvent<T>(eventName: string, handler: (payload: T) => void): () => void {
  // Web mode subscribes through the transport's window-event bus even before the
  // engine is enabled (subscriptions happen at app mount; events flow later).
  if (!isTauriDesktopRuntime() && !isWebEngineMode()) return () => {};
  let unlistenFn: (() => void) | null = null;
  let disposed = false;

  void getTauriListen()
    .then((listen) =>
      listen<T>(eventName, (event) => {
        if (!disposed) {
          handler(event.payload);
        }
      })
    )
    .then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenFn = unlisten;
      }
    })
    .catch(() => {
      // Ignore outside Tauri
    });

  return () => {
    disposed = true;
    unlistenFn?.();
    unlistenFn = null;
  };
}

export function subscribeNativeCamera(cb: (ev: NativeCameraEvent) => void): () => void {
  return subscribeTauriEvent<NativeCameraEvent>(EVENT_CAMERA, cb);
}

export function subscribeNativeDiagnostics(cb: (diag: NativeEngineDiagnostics) => void): () => void {
  return subscribeTauriEvent<NativeEngineDiagnostics>(EVENT_DIAGNOSTICS, cb);
}

export function subscribeNativePointerStat(
  cb: (stat: NativePointerStatEvent) => void
): () => void {
  return subscribeTauriEvent<NativePointerStatEvent>(EVENT_POINTER_STAT, cb);
}

export function subscribeNativeHistory(cb: (ev: NativeHistoryEvent) => void): () => void {
  return subscribeTauriEvent<NativeHistoryEvent>(EVENT_HISTORY, cb);
}

export function subscribeNativeThumbnails(cb: (ev: NativeThumbnailsEvent) => void): () => void {
  return subscribeTauriEvent<NativeThumbnailsEvent>(EVENT_THUMBNAILS, cb);
}

export function subscribeNativeStrokeCommitted(
  cb: (ev: NativeStrokeCommittedEvent) => void
): () => void {
  return subscribeTauriEvent<NativeStrokeCommittedEvent>(EVENT_STROKE_COMMITTED, cb);
}

export function subscribeNativeCollabLiveStrokeStart(
  cb: (ev: NativeCollabLiveStrokeStartEvent) => void
): () => void {
  return subscribeTauriEvent<NativeCollabLiveStrokeStartEvent>(EVENT_COLLAB_LIVE_STROKE_START, cb);
}

export function subscribeNativeCollabLiveStrokeChunk(
  cb: (ev: NativeCollabLiveStrokeChunkEvent) => void
): () => void {
  return subscribeTauriEvent<NativeCollabLiveStrokeChunkEvent>(EVENT_COLLAB_LIVE_STROKE_CHUNK, cb);
}

export function subscribeNativeCollabLiveStrokeCancel(
  cb: (ev: NativeCollabLiveStrokeCancelEvent) => void
): () => void {
  return subscribeTauriEvent<NativeCollabLiveStrokeCancelEvent>(EVENT_COLLAB_LIVE_STROKE_CANCEL, cb);
}

/** Document pixels changed without a local stroke / history entry (e.g. collaborators' tiles). */
export interface NativeDocPixelsChangedEvent {
  docId: string;
  layerIds: string[];
}

export function subscribeNativeDocPixelsChanged(
  cb: (ev: NativeDocPixelsChangedEvent) => void
): () => void {
  return subscribeTauriEvent<NativeDocPixelsChangedEvent>(EVENT_DOC_PIXELS_CHANGED, cb);
}

/**
 * A LOCAL non-brush tool (fill, shape, gradient, filter / tonal correction, liquify, transform,
 * selection pixel op, merge, background colour, local dirty-rect ingest) changed pixels while a
 * collaboration session is connected. Never emitted for remote edits, brush strokes
 * (`stroke-committed`) or undo / redo (mirrored from their command results).
 */
export interface NativeCollabLocalPixelsEvent {
  docId: string;
  /** Changed AND emptied tile coords per layer (emptied tiles go out as tombstones). */
  changedTiles: Record<string, { tx: number; ty: number }[]>;
  /** Layers whose mask changed (and still have one). */
  changedMaskLayerIds: string[];
  /** Rust CoW capture of `changedTiles` taken under the operation's document lock. */
  collabCaptureId?: number;
}

export function subscribeNativeCollabLocalPixels(
  cb: (ev: NativeCollabLocalPixelsEvent) => void
): () => void {
  return subscribeTauriEvent<NativeCollabLocalPixelsEvent>(EVENT_COLLAB_LOCAL_PIXELS, cb);
}

export function subscribeNativeAutoCreatedCel(
  cb: (ev: NativeAutoCreatedCelEvent) => void
): () => void {
  return subscribeTauriEvent<NativeAutoCreatedCelEvent>(EVENT_AUTO_CREATED_CEL, cb);
}

export function subscribeNativeViewportInvalidated(cb: () => void): () => void {
  return subscribeTauriEvent<unknown>(EVENT_VIEWPORT_INVALIDATED, () => cb());
}

/**
 * Non-blocking query returning current DX12 engine startup state, active adapter,
 * initialization error (if any), and path to `engine.log`. Returns `null` outside Tauri desktop.
 */
export async function getNativeEngineStatus(): Promise<NativeEngineStatus | null> {
  if (!isEngineBackendActive()) return null;
  try {
    const invoke = await getTauriInvoke();
    const status = await invoke<NativeEngineStatus>('native_engine_get_status');
    if (status?.active) {
      setCachedNativeActive(true);
      initPromise = Promise.resolve(true);
    }
    return status ?? null;
  } catch {
    return null;
  }
}

/**
 * Forgets an earlier DirectX 12 start-up crash so the next launch tries the graphics card
 * again instead of the CPU renderer. Returns an error message on failure.
 */
export async function retryNativeEngineGpu(): Promise<string | null> {
  if (!isEngineBackendActive()) return null;
  try {
    const invoke = await getTauriInvoke();
    await invoke('native_engine_retry_gpu');
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Subscribes to `native-engine://ready`, emitted by Rust when background DX12 initialization
 * completes (successfully or with an error). Automatically promotes `isNativeCanvasActive()`
 * to `true` if initialization finishes after the main window was revealed.
 */
export function subscribeNativeEngineReady(
  cb: (status: NativeEngineStatus) => void
): () => void {
  return subscribeTauriEvent<NativeEngineStatus>(EVENT_READY, (status) => {
    if (status?.active) {
      setCachedNativeActive(true);
      initPromise = Promise.resolve(true);
    }
    cb(status);
  });
}

/**
 * Fires after DX12 device-lost recovery recreates `GpuRenderer` / `TipTextureCache` empty
 * so JS clears `uploadedBrushTextureHashes` and re-uploads active brush/paper textures.
 */
export function subscribeNativeDeviceRecovered(cb: () => void): () => void {
  return subscribeTauriEvent<unknown>(EVENT_DEVICE_RECOVERED, () => cb());
}

const EVENT_ENGINE_CRASHED = 'native-engine://engine-crashed';
const EVENT_BRUSH_TEXTURES_EVICTED = 'native-engine://brush-textures-evicted';
let engineCrashWatcherInstalled = false;
let nativeEngineCrashMessage: string | null = null;

/** Message of the native render-thread crash this session, or `null` if it never crashed. */
export function getNativeEngineCrashMessage(): string | null {
  return nativeEngineCrashMessage;
}

/**
 * The native render thread died. The host already cleared `ENGINE_ACTIVE`; mirror that here so
 * pointer handlers stop routing strokes into a dead engine, and broadcast
 * `ink:native-engine-crashed` (detail: message) for UI that wants to tell the user.
 */
function installEngineCrashWatcher(): void {
  if (engineCrashWatcherInstalled || !isEngineBackendActive()) return;
  engineCrashWatcherInstalled = true;
  subscribeTauriEvent<string[]>(EVENT_BRUSH_TEXTURES_EVICTED, (evictedHashes) => {
    if (Array.isArray(evictedHashes)) {
      for (const hash of evictedHashes) {
        if (typeof hash === 'string') {
          uploadedBrushTextureHashes.delete(hash);
        }
      }
    }
  });
  subscribeTauriEvent<string>(EVENT_ENGINE_CRASHED, (message) => {
    console.error('[native-engine] render thread stopped:', message);
    nativeEngineCrashMessage = typeof message === 'string' && message ? message : 'unknown error';
    // Drop the cached "active" answer so later readiness checks re-ask the host.
    initPromise = null;
    setCachedNativeActive(false);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ink:native-engine-crashed', { detail: message }));
    }
  });
}

// ---------------------------------------------------------------------------
// Phase 6: Native Selection, GPU Liquify, Fill/Eyedropper, 5-Mode Transform,
// Retouch, Gradients, Shapes, Live Filters/Tonal, Vector, Collab & Zero-Canvas IO
// ---------------------------------------------------------------------------

export interface NativeRectI32 {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type NativeSelectionCombineMode = 'replace' | 'add' | 'subtract' | 'intersect';
export type NativeWandReferMode = 'active' | 'all' | 'reference';

export interface NativeSelectionMetaSnapshot {
  active: boolean;
  bounds: NativeRectI32;
  version: number;
  hasFloating: boolean;
  floatingX?: number;
  floatingY?: number;
  floatingWidth?: number;
  floatingHeight?: number;
  floatingLayerId?: string;
}

export interface NativeSelectionChangedEvent {
  docId: string;
  selection: NativeSelectionMetaSnapshot;
}

export interface NativeSelectionFillResult {
  modified: boolean;
  dirtyRect: NativeRectI32;
}

export function subscribeNativeSelectionChanged(
  cb: (ev: NativeSelectionChangedEvent) => void
): () => void {
  return subscribeTauriEvent<NativeSelectionChangedEvent>(EVENT_SELECTION_CHANGED, cb);
}

export async function nativeSelectRect(params: {
  docId?: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  mode?: NativeSelectionCombineMode;
}): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_select_rect', {
    docId: params.docId ?? null,
    x: Math.round(params.x),
    y: Math.round(params.y),
    width: Math.max(0, Math.round(params.width)),
    height: Math.max(0, Math.round(params.height)),
    mode: params.mode ?? 'replace',
  });
}

export async function nativeSelectLasso(params: {
  docId?: string | null;
  points: [number, number][];
  antiAlias?: boolean;
  mode?: NativeSelectionCombineMode;
}): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_select_lasso', {
    docId: params.docId ?? null,
    points: params.points,
    antiAlias: params.antiAlias ?? true,
    mode: params.mode ?? 'replace',
  });
}

export async function nativeSelectMagicWand(params: {
  docId?: string | null;
  x: number;
  y: number;
  tolerance?: number;
  contiguous?: boolean;
  antiAlias?: boolean;
  referMode?: NativeWandReferMode;
  mode?: NativeSelectionCombineMode;
}): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_select_magic_wand', {
    docId: params.docId ?? null,
    x: Math.round(params.x),
    y: Math.round(params.y),
    tolerance: params.tolerance ?? 32,
    contiguous: params.contiguous ?? true,
    antiAlias: params.antiAlias ?? true,
    referMode: params.referMode ?? 'active',
    mode: params.mode ?? 'replace',
  });
}

/** Selection from a layer's opaque pixels (CSP "Selection from layer" / Ctrl+Click thumbnail). */
export async function nativeSelectLayerAlpha(params: {
  docId?: string | null;
  layerId?: string | null;
  mode?: NativeSelectionCombineMode;
}): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_select_layer_alpha', {
    docId: params.docId ?? null,
    layerId: params.layerId ?? null,
    mode: params.mode ?? 'replace',
  });
}

export async function nativeSelectAll(
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_select_all', { docId: docId ?? null });
}

export async function nativeDeselect(
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_deselect', { docId: docId ?? null });
}

export async function nativeSelectionInvert(
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_selection_invert', {
    docId: docId ?? null,
  });
}

export async function nativeSelectionExpand(
  pixels: number,
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_selection_expand', {
    docId: docId ?? null,
    pixels: Math.round(pixels),
  });
}

export async function nativeSelectionFeather(
  radius: number,
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_selection_feather', {
    docId: docId ?? null,
    radius,
  });
}

export async function nativeSelectionClearPixels(
  layerId?: string | null,
  docId?: string | null,
  targetMask: boolean = false
): Promise<NativeSelectionFillResult | null> {
  if (!isTauriDesktopRuntime()) return null;
  return inVectorRasterOrder(() =>
    invokeNative<NativeSelectionFillResult>('native_selection_clear_pixels', {
      docId: docId ?? null,
      layerId: layerId ?? null,
      targetMask,
    })
  );
}

export async function nativeSelectionClearOutside(
  layerId?: string | null,
  docId?: string | null,
  targetMask: boolean = false
): Promise<NativeSelectionFillResult | null> {
  if (!isTauriDesktopRuntime()) return null;
  return inVectorRasterOrder(() =>
    invokeNative<NativeSelectionFillResult>('native_selection_clear_outside', {
      docId: docId ?? null,
      layerId: layerId ?? null,
      targetMask,
    })
  );
}

export async function nativeSelectionFillColor(params: {
  color: string;
  opacity?: number;
  layerId?: string | null;
  docId?: string | null;
  targetMask?: boolean;
}): Promise<NativeSelectionFillResult | null> {
  if (!isTauriDesktopRuntime()) return null;
  return inVectorRasterOrder(() =>
    invokeNative<NativeSelectionFillResult>('native_selection_fill_color', {
      targetMask: params.targetMask ?? false,
      docId: params.docId ?? null,
      layerId: params.layerId ?? null,
      color: params.color,
      opacity: params.opacity ?? 1.0,
    })
  );
}

export async function nativeSelectionCopy(
  layerId?: string | null,
  docId?: string | null
): Promise<boolean> {
  if (!isTauriDesktopRuntime()) return false;
  return invokeNative<boolean>('native_selection_copy', {
    docId: docId ?? null,
    layerId: layerId ?? null,
  });
}

export async function nativeSelectionCut(
  layerId?: string | null,
  docId?: string | null
): Promise<boolean> {
  if (!isTauriDesktopRuntime()) return false;
  return invokeNative<boolean>('native_selection_cut', {
    docId: docId ?? null,
    layerId: layerId ?? null,
  });
}

export async function nativeSelectionPaste(
  newLayerId: string,
  docId?: string | null
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return makeLayerInEngine(newLayerId, () =>
    invokeNative<NativeDocumentMetaSnapshot | null>('native_selection_paste', {
      docId: docId ?? null,
      newLayerId,
    })
  );
}

export async function nativeSelectionMoveToNewLayer(
  newLayerId: string,
  srcLayerId?: string | null,
  docId?: string | null
): Promise<NativeDocumentMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return makeLayerInEngine(newLayerId, () =>
    invokeNative<NativeDocumentMetaSnapshot | null>('native_selection_move_to_new_layer', {
      docId: docId ?? null,
      srcLayerId: srcLayerId ?? null,
      newLayerId,
    })
  );
}

export async function nativeSelectionLiftFloating(
  layerId?: string | null,
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_selection_lift_floating', {
    docId: docId ?? null,
    layerId: layerId ?? null,
  });
}

export async function nativeSelectionMoveFloating(
  x: number,
  y: number,
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_selection_move_floating', {
    docId: docId ?? null,
    x: Math.round(x),
    y: Math.round(y),
  });
}

export async function nativeSelectionCommitFloating(
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_selection_commit_floating', {
    docId: docId ?? null,
  });
}

export async function nativeSelectionGetState(
  docId?: string | null
): Promise<NativeSelectionMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeSelectionMetaSnapshot>('native_selection_get_state', {
    docId: docId ?? null,
  });
}

// --- 2. Interactive DX12 GPU Liquify ---

export type NativeLiquifyMode =
  | 'push'
  | 'expand'
  | 'pinch'
  | 'push-left'
  | 'push-right'
  | 'twirl-cw'
  | 'twirl-ccw'
  | 'reconstruct';

export interface NativeLiquifySettings {
  mode: NativeLiquifyMode;
  size: number;
  strength: number;
  hardness: number;
  usePressure: boolean;
  multiLayer?: boolean;
}

export interface NativeLiquifyStepParams {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  pressure: number;
  settings: NativeLiquifySettings;
}

export async function nativeLiquifyBegin(
  multiLayer: boolean = false,
  layerIds?: string[] | null
): Promise<string[]> {
  if (!isTauriDesktopRuntime()) return [];
  return invokeNative<string[]>('native_liquify_begin', {
    multiLayer,
    layerIds: layerIds ?? null,
  });
}

export async function nativeLiquifyStepGpu(
  step: NativeLiquifyStepParams
): Promise<NativeRectI32 | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeRectI32>('native_liquify_step_gpu', { step });
}

export async function nativeLiquifyCommit(
  docId?: string | null
): Promise<{ layerIds: string[]; dirtyRect: NativeRectI32 } | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<{ layerIds: string[]; dirtyRect: NativeRectI32 }>('native_liquify_commit', {
    docId: docId ?? null,
  });
}

export function nativeLiquifyCancel(): Promise<void> {
  return invokeFireAndForget('native_liquify_cancel');
}

// --- 3. Direct Rust Flood Fill, Lasso Fill, Smart Line Fill & Eyedropper ---

export type NativeFillReferMode = 'refer-all' | 'refer-active' | 'refer-reference';
export type NativeEncloseTarget = 'all-enclosed' | 'unfilled-only';

export interface NativeFillOutcome {
  modified: boolean;
  layerId: string;
  dirtyRect: NativeRectI32;
}

export interface NativePickedColor {
  hex: string;
  r: number;
  g: number;
  b: number;
  a: number;
}

export async function nativeFloodFillDoc(
  params: {
    x: number;
    y: number;
    color: string;
    tolerance?: number;
    closeGap?: number;
    areaScale?: number;
    antiAlias?: boolean;
    opacity?: number;
    referMode?: NativeFillReferMode;
    layerId?: string | null;
  },
  docId?: string | null
): Promise<NativeFillOutcome | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeFillOutcome>('native_flood_fill_doc', {
    docId: docId ?? null,
    params: {
      x: Math.round(params.x),
      y: Math.round(params.y),
      color: params.color,
      tolerance: Math.round(params.tolerance ?? 32),
      closeGap: Math.max(0, Math.round(params.closeGap ?? 0)),
      areaScale: Math.round(params.areaScale ?? 0),
      antiAlias: params.antiAlias ?? true,
      opacity: params.opacity ?? 1.0,
      referMode: params.referMode ?? 'refer-all',
      layerId: params.layerId ?? null,
    },
  });
}

export async function nativeLassoFillDoc(
  params: {
    points: [number, number][];
    color: string;
    opacity?: number;
    antiAlias?: boolean;
    layerId?: string | null;
  },
  docId?: string | null
): Promise<NativeFillOutcome | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeFillOutcome>('native_lasso_fill_doc', {
    docId: docId ?? null,
    params: {
      points: params.points,
      color: params.color,
      opacity: params.opacity ?? 1.0,
      antiAlias: params.antiAlias ?? true,
      layerId: params.layerId ?? null,
    },
  });
}

export async function nativeEncloseFillDoc(
  params: {
    points: [number, number][];
    color: string;
    tolerance?: number;
    closeGap?: number;
    areaScale?: number;
    antiAlias?: boolean;
    opacity?: number;
    referMode?: NativeFillReferMode;
    encloseTarget?: NativeEncloseTarget;
    layerId?: string | null;
  },
  docId?: string | null
): Promise<NativeFillOutcome | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeFillOutcome>('native_enclose_fill_doc', {
    docId: docId ?? null,
    params: {
      points: params.points,
      color: params.color,
      tolerance: Math.round(params.tolerance ?? 32),
      closeGap: Math.max(0, Math.round(params.closeGap ?? 4)),
      areaScale: Math.round(params.areaScale ?? 0),
      antiAlias: params.antiAlias ?? true,
      opacity: params.opacity ?? 1.0,
      referMode: params.referMode ?? 'refer-all',
      encloseTarget: params.encloseTarget ?? 'all-enclosed',
      layerId: params.layerId ?? null,
    },
  });
}

export async function nativePaintUnfilledDoc(
  params: {
    points: [number, number][];
    brushRadius: number;
    color: string;
    tolerance?: number;
    closeGap?: number;
    areaScale?: number;
    antiAlias?: boolean;
    opacity?: number;
    referMode?: NativeFillReferMode;
    layerId?: string | null;
  },
  docId?: string | null
): Promise<NativeFillOutcome | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeFillOutcome>('native_paint_unfilled_doc', {
    docId: docId ?? null,
    params: {
      points: params.points,
      brushRadius: params.brushRadius,
      color: params.color,
      tolerance: Math.round(params.tolerance ?? 32),
      closeGap: Math.max(0, Math.round(params.closeGap ?? 4)),
      areaScale: Math.round(params.areaScale ?? 0),
      antiAlias: params.antiAlias ?? true,
      opacity: params.opacity ?? 1.0,
      referMode: params.referMode ?? 'refer-all',
      layerId: params.layerId ?? null,
    },
  });
}

export interface NativeEasyFillParams {
  points: [number, number][];
  brushRadius: number;
  color: string;
  tolerance: number;
  closeGap: number;
  areaScale: number;
  detail: number;
  antiAlias: boolean;
  opacity: number;
  referMode: NativeFillReferMode;
  layerId: string;
}

const roundEasyFillParams = (params: NativeEasyFillParams): NativeEasyFillParams => ({
  ...params,
  tolerance: Math.round(params.tolerance),
  closeGap: Math.max(0, Math.round(params.closeGap)),
  areaScale: Math.round(params.areaScale),
  detail: Math.max(0, Math.round(params.detail)),
});

export async function nativeEasyFillDoc(
  params: NativeEasyFillParams,
  docId?: string | null
): Promise<NativeFillOutcome | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeFillOutcome>('native_easy_fill_doc', {
    docId: docId ?? null,
    params: roundEasyFillParams(params),
  });
}

/** The areas an Easy Fill stroke is going to fill. */
export interface NativeEasyFillPreview {
  /** Changes with the areas, 0 = nothing gets filled */
  serial: number;
  /** The areas go on further than shown: ask again with `grow` */
  partial: boolean;
  /** Null when it is the preview passed as `knownSerial` */
  mask: EasyFillMask | null;
}

export interface EasyFillMask {
  /** Place on the canvas in document px */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Size of `data`: 0 = empty, up to 254 = filled, 255 = contour */
  cols: number;
  rows: number;
  data: Uint8Array;
}

export function decodeEasyFillPreview(raw: ArrayBuffer | Uint8Array): NativeEasyFillPreview | null {
  const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
  if (bytes.byteLength < 32) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [serial, partial, x, y, width, height, cols, rows] = Array.from({ length: 8 }, (_, i) =>
    view.getInt32(i * 4, true)
  );
  if (bytes.byteLength !== 32 + cols * rows) return null;
  const data = bytes.subarray(32);
  return {
    serial: serial >>> 0,
    partial: partial !== 0,
    mask: data.length > 0 ? { x, y, width, height, cols, rows, data } : null,
  };
}

export async function nativeEasyFillPreview(
  params: NativeEasyFillParams,
  options: { grow: boolean; knownSerial: number; contour: number; maxSize: number },
  docId?: string | null
): Promise<NativeEasyFillPreview | null> {
  if (!isTauriDesktopRuntime()) return null;
  const raw = await invokeNative<ArrayBuffer | Uint8Array>('native_easy_fill_preview', {
    docId: docId ?? null,
    params: roundEasyFillParams(params),
    options,
  });
  return raw ? decodeEasyFillPreview(raw) : null;
}

export async function nativePickColor(params: {
  x: number;
  y: number;
  sampleAllLayers?: boolean;
  layerId?: string | null;
  /** Averaging radius in document pixels: 0 = 1x1 point, 1 = 3x3 average, 2 = 5x5 average, 5 = 11x11 average. */
  sampleRadius?: number;
  docId?: string | null;
}): Promise<NativePickedColor | null> {
  if (!isTauriDesktopRuntime()) return null;
  const radius =
    typeof params.sampleRadius === 'number' && Number.isFinite(params.sampleRadius)
      ? Math.max(0, Math.min(16, Math.round(params.sampleRadius)))
      : 0;
  return invokeNative<NativePickedColor>('native_pick_color', {
    docId: params.docId ?? null,
    x: Math.round(params.x),
    y: Math.round(params.y),
    sampleAllLayers: params.sampleAllLayers ?? true,
    layerId: params.layerId ?? null,
    sampleRadius: radius,
  });
}

// --- 4. Interactive 5-Mode GPU Transform & Warp ---

export type NativeTransformMode = 'affine' | 'perspective' | 'mesh' | 'puppet' | 'cage';

export interface NativePoint2D {
  x: number;
  y: number;
}

export interface NativeAffineState {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  skewX: number;
  skewY: number;
  flipX: boolean;
  flipY: boolean;
}

export interface NativeMeshState {
  cols: number;
  rows: number;
  points: NativePoint2D[];
}

export interface NativePuppetPin {
  id: string;
  restX: number;
  restY: number;
  x: number;
  y: number;
  rotation: number;
  depth: number;
}

export interface NativePuppetState {
  pins: NativePuppetPin[];
  meshVertices: NativePoint2D[];
  meshTriangles: [number, number, number][];
}

export interface NativeCageState {
  restPoints: NativePoint2D[];
  points: NativePoint2D[];
  closed: boolean;
}

export interface NativeTransformSessionSnapshot {
  active: boolean;
  docId: string;
  mode: NativeTransformMode;
  targetLayerIds: string[];
  sourceBounds: NativeRectI32;
  affine: NativeAffineState;
  corners: [NativePoint2D, NativePoint2D, NativePoint2D, NativePoint2D];
  mesh: NativeMeshState;
  puppet: NativePuppetState;
  cage: NativeCageState;
  showMesh: boolean;
}

export interface NativeTransformUpdatePayload {
  mode: NativeTransformMode;
  affine?: NativeAffineState;
  corners?: [NativePoint2D, NativePoint2D, NativePoint2D, NativePoint2D];
  mesh?: NativeMeshState;
  puppetPins?: NativePuppetPin[];
  cage?: NativeCageState;
}

export interface NativeTransformCommitResult {
  modified: boolean;
  layerIds: string[];
  dirtyRect: NativeRectI32;
}

export async function nativeTransformBegin(
  mode: NativeTransformMode,
  layerIds?: string[] | null,
  ignoreSelection?: boolean
): Promise<NativeTransformSessionSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeTransformSessionSnapshot>('native_transform_begin', {
    mode,
    layerIds: layerIds ?? null,
    ignoreSelection: ignoreSelection ?? false,
  });
}

export async function nativeTransformUpdate(
  payload: NativeTransformUpdatePayload
): Promise<NativeTransformSessionSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeTransformSessionSnapshot>('native_transform_update', { payload });
}

export async function nativeTransformSwitchMode(
  nextMode: NativeTransformMode
): Promise<NativeTransformSessionSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeTransformSessionSnapshot>('native_transform_switch_mode', {
    nextMode,
  });
}

export async function nativeTransformCommit(
  docId?: string | null
): Promise<NativeTransformCommitResult | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeTransformCommitResult>('native_transform_commit', {
    docId: docId ?? null,
  });
}

export function nativeTransformCancel(): Promise<void> {
  return invokeFireAndForget('native_transform_cancel');
}

// --- 5. Direct Rust Retouch ---

export type NativeRetouchKind =
  | 'smudge'
  | 'blur'
  | 'dodge'
  | 'burn'
  | 'sponge'
  | 'clone-stamp'
  | 'heal';

export interface NativeRetouchStepParams {
  x: number;
  y: number;
  pressure: number;
  cloneSource?: [number, number] | null;
  settings: {
    kind: NativeRetouchKind;
    size: number;
    hardness: number;
    strength: number;
    usePressure: boolean;
    smudgeFingerPainting?: boolean;
    fgColor?: string;
    pigmentBlending?: boolean;
    pigmentStrength?: number;
    tonalRange?: 'shadows' | 'midtones' | 'highlights';
    protectTones?: boolean;
    spongeMode?: 'saturate' | 'desaturate';
    cloneAligned?: boolean;
    cloneSampleMode?: 'active' | 'all-visible';
  };
}

export async function nativeRetouchStep(
  params: NativeRetouchStepParams,
  docId?: string | null
): Promise<NativeRectI32 | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeRectI32>('native_retouch_step', {
    docId: docId ?? null,
    params,
  });
}

export async function nativeRetouchCommit(
  docId?: string | null
): Promise<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 } | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 }>(
    'native_retouch_commit',
    { docId: docId ?? null }
  );
}

export function nativeRetouchCancel(docId?: string | null): Promise<void> {
  return invokeFireAndForget('native_retouch_cancel', { docId: docId ?? null });
}

// --- 6. Gradients, Shapes & QuickShape ---

export interface NativeGradientParams {
  gradientType: 'linear' | 'radial' | 'conical' | 'diamond' | 'mesh';
  stops: { position: number; color: string; opacity: number }[];
  start: [number, number];
  end: [number, number];
  repeat?: 'clamp' | 'repeat' | 'reflect';
  blendMode?: 'normal' | 'multiply' | 'screen' | 'overlay';
  opacity?: number;
  dither?: boolean;
  reverse?: boolean;
  pigmentBlending?: boolean;
  mesh?: {
    cols: number;
    rows: number;
    x: number;
    y: number;
    width: number;
    height: number;
    rotation: number;
    nodes: { u: number; v: number; color: string; opacity: number }[];
  } | null;
  layerId?: string | null;
}

export async function nativeGradientPreview(
  params: NativeGradientParams,
  docId?: string | null
): Promise<NativeRectI32 | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeRectI32>('native_gradient_preview', {
    docId: docId ?? null,
    params,
  });
}

export async function nativeGradientCommit(
  params: NativeGradientParams,
  docId?: string | null
): Promise<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 } | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 }>(
    'native_gradient_commit',
    { docId: docId ?? null, params }
  );
}

export interface NativeShapeParams {
  kind:
    | 'line'
    | 'rectangle'
    | 'rounded-rect'
    | 'ellipse'
    | 'triangle'
    | 'polygon'
    | 'star'
    | 'arrow';
  start: [number, number];
  end: [number, number];
  mode: 'stroke' | 'fill' | 'both';
  strokeColor: string;
  fillColor: string;
  strokeWidth: number;
  opacity?: number;
  dashed?: boolean;
  dashLength?: number;
  dashGap?: number;
  cornerRadius?: number;
  polygonSides?: number;
  starInnerRatio?: number;
  antiAlias?: boolean;
  layerId?: string | null;
}

export async function nativeShapePreview(
  params: NativeShapeParams,
  docId?: string | null
): Promise<NativeRectI32 | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeRectI32>('native_shape_preview', {
    docId: docId ?? null,
    params,
  });
}

export async function nativeShapeCommit(
  params: NativeShapeParams,
  docId?: string | null
): Promise<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 } | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 }>(
    'native_shape_commit',
    { docId: docId ?? null, params }
  );
}

export interface NativeQuickShapeResult {
  recognized: boolean;
  kind?: 'line' | 'arc' | 'circle' | 'ellipse' | 'triangle' | 'rectangle';
  snappedPoints: [number, number][];
  closed: boolean;
}

export async function nativeRecognizeQuickShape(
  points: [number, number][]
): Promise<NativeQuickShapeResult | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeQuickShapeResult>('native_recognize_quick_shape', { points });
}

export function nativeClearToolPreview(): Promise<void> {
  return invokeFireAndForget('native_clear_tool_preview');
}

// --- 7. Live GPU Filters, Tonal Corrections & Layer Histogram ---

export type NativeFilterSpec =
  | { kind: 'gaussian-blur'; radius: number }
  | { kind: 'motion-blur'; distance: number; angle: number }
  | { kind: 'unsharp-mask'; amount: number; radius: number; threshold: number }
  | { kind: 'film-grain'; intensity: number; size: number; monochrome: boolean; seed: number }
  | { kind: 'sharpen'; strength: number }
  | {
      kind: 'hsl-adjust';
      model: 'hsl' | 'hsv';
      colorize: boolean;
      master: NativeHueRangeAdjust;
      /** Reds, yellows, greens, cyans, blues, magentas. */
      ranges: NativeHueRangeAdjust[];
    }
  | { kind: 'desaturate'; method: 'luminosity' | 'lightness' | 'average' | 'max' | 'min' }
  | { kind: 'auto-contrast'; clip: number; perChannel: boolean }
  | { kind: 'color-to-alpha'; color: string; tolerance: number }
  | {
      kind: 'halftone';
      mode: 'mono' | 'color' | 'cmyk';
      pattern: 'dot' | 'line' | 'diamond';
      size: number;
      angle: number;
      inkColor: string;
      transparent: boolean;
    }
  | { kind: 'oil-paint'; radius: number; detail: number }
  | { kind: 'pixelize'; size: number }
  | { kind: 'reduce-colors'; colors: number; dither: boolean }
  | {
      kind: 'edge-detect';
      strength: number;
      output: 'dark-lines' | 'light-lines' | 'transparent-lines';
    }
  | { kind: 'emboss'; angle: number; height: number; amount: number; keepColor: boolean };

export interface NativeHueRangeAdjust {
  hue: number;
  saturation: number;
  lightness: number;
}

export type NativeTonalSpec =
  | { kind: 'brightness-contrast'; brightness: number; contrast: number }
  | { kind: 'binarization'; threshold: number }
  | { kind: 'hue-saturation'; hue: number; saturation: number; luminosity: number }
  | { kind: 'posterization'; levels: number }
  | {
      kind: 'level-correction';
      inBlack: number;
      inWhite: number;
      gamma: number;
      outBlack: number;
      outWhite: number;
      channel?: 'rgb' | 'r' | 'g' | 'b';
    }
  | { kind: 'reverse-gradient' }
  | {
      kind: 'curves';
      rgb: { x: number; y: number }[];
      r: { x: number; y: number }[];
      g: { x: number; y: number }[];
      b: { x: number; y: number }[];
    }
  | { kind: 'gradient-map'; stops: { position: number; color: string }[]; smooth?: boolean }
  | {
      kind: 'color-balance';
      shadows: [number, number, number];
      midtones: [number, number, number];
      highlights: [number, number, number];
      preserveLuminosity: boolean;
    };

export type NativeImageOpSpec =
  | { category: 'filter'; filter: NativeFilterSpec }
  | { category: 'tonal'; tonal: NativeTonalSpec };

export interface NativeLayerHistogram {
  rgb: number[];
  /** Compatibility alias populated from `rgb` so legacy callers reading `.luminance` still work. */
  luminance: number[];
  r: number[];
  g: number[];
  b: number[];
  totalOpaquePixels: number;
  /** Compatibility alias populated from `totalOpaquePixels`. */
  pixelCount: number;
}

export async function nativeImageOpPreview(
  op: NativeImageOpSpec,
  layerId?: string | null,
  docId?: string | null
): Promise<NativeRectI32 | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<NativeRectI32>('native_image_op_preview', {
    docId: docId ?? null,
    layerId: layerId ?? null,
    op,
  });
}

export async function nativeImageOpApply(
  op: NativeImageOpSpec,
  layerId?: string | null,
  docId?: string | null
): Promise<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 } | null> {
  if (!isTauriDesktopRuntime()) return null;
  return inVectorRasterOrder(() =>
    invokeNative<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 }>(
      'native_image_op_apply',
      {
        docId: docId ?? null,
        layerId: layerId ?? null,
        op,
      }
    )
  );
}

export async function nativeLayerHistogram(
  layerId?: string | null,
  docId?: string | null
): Promise<NativeLayerHistogram | null> {
  if (!isTauriDesktopRuntime()) return null;
  const raw = await invokeNative<Partial<NativeLayerHistogram>>('native_layer_histogram', {
    docId: docId ?? null,
    layerId: layerId ?? null,
  });
  if (!raw) return null;
  const rgb = Array.isArray(raw.rgb)
    ? raw.rgb
    : Array.isArray(raw.luminance)
      ? raw.luminance
      : new Array<number>(256).fill(0);
  const totalOpaquePixels =
    typeof raw.totalOpaquePixels === 'number'
      ? raw.totalOpaquePixels
      : typeof raw.pixelCount === 'number'
        ? raw.pixelCount
        : 0;
  return {
    rgb,
    luminance: rgb,
    r: Array.isArray(raw.r) ? raw.r : new Array<number>(256).fill(0),
    g: Array.isArray(raw.g) ? raw.g : new Array<number>(256).fill(0),
    b: Array.isArray(raw.b) ? raw.b : new Array<number>(256).fill(0),
    totalOpaquePixels,
    pixelCount: totalOpaquePixels,
  };
}

// --- 8. Vector Layer & Bézier Pen Fast Rasterization ---

export interface NativeVectorStrokePath {
  id: string;
  points: { x: number; y: number; pressure: number; width?: number }[];
  color: string;
  size: number;
  opacity?: number;
  hardness?: number;
  closed?: boolean;
}

let vectorRasterChain: Promise<unknown> = Promise.resolve();

let rastersInOrder = 0;

/**
 * Runs `op` after every vector stroke drawn before it, and before every one drawn later. Only
 * strokes make others wait: without one, `op` starts at once and nothing can overtake it.
 */
function inVectorRasterOrder<T>(op: () => Promise<T>, isRaster = false): Promise<T> {
  const run = isRaster || rastersInOrder > 0 ? vectorRasterChain.then(op) : op();
  const holds = isRaster || rastersInOrder > 0 ? 1 : 0;
  rastersInOrder += holds;
  const done = () => {
    rastersInOrder -= holds;
  };
  vectorRasterChain = Promise.all([vectorRasterChain, run.then(done, done)]);
  return run;
}

/** Resolves once no vector stroke is on its way to Rust: undo, saving and export wait for it. */
export async function whenNativeVectorRasterIdle(): Promise<void> {
  let settled: Promise<unknown> | null = null;
  while (settled !== vectorRasterChain) {
    settled = vectorRasterChain;
    await settled;
  }
}

/**
 * Layers Rust makes itself. A layer list that was sent before the app had such a layer leaves it
 * out, and Rust would delete it. `seenAt` is when the app took it over.
 */
interface EngineLayer {
  layerId: string;
  doc: NativeDocumentMetaSnapshot | null;
  seenAt: number;
}
const engineLayers = new Set<EngineLayer>();
let engineLayerClock = 0;

/** Runs a command that makes a layer in Rust. Layer lists, undo and redo wait for it. */
function makeLayerInEngine(
  layerId: string,
  make: () => Promise<NativeDocumentMetaSnapshot | null>
): Promise<NativeDocumentMetaSnapshot | null> {
  const made: EngineLayer = { layerId, doc: null, seenAt: Infinity };
  return inVectorRasterOrder(async () => {
    made.doc = await make();
    if (made.doc) engineLayers.add(made);
    return made.doc;
  }, true);
}

/** Has to be called once the app has added a layer that Rust made to its own list. */
export function markEngineLayerSeen(layerId: string): void {
  engineLayerClock += 1;
  for (const made of engineLayers) {
    if (made.layerId !== layerId) continue;
    made.seenAt = engineLayerClock;
    // Everything sent before is in line by now
    void vectorRasterChain.then(() => engineLayers.delete(made));
  }
}

/**
 * Sends a command about the order of the layers in line. `send` gets the layers that Rust has made
 * and that the app did not know at the time of the call.
 */
function sendLayerOrder(
  docId: string,
  send: (unknown: EngineLayer[]) => Promise<NativeDocumentMetaSnapshot | null>
): Promise<NativeDocumentMetaSnapshot | null> {
  const sentAt = engineLayerClock;
  return inVectorRasterOrder(async () => {
    const unknown = [...engineLayers].filter((made) => made.doc?.id === docId && made.seenAt > sentAt);
    const doc = await send(unknown);
    // The next command counts from the new order
    for (const made of unknown) if (doc && made.doc) made.doc = doc;
    return doc;
  });
}

const snapshotLayers = (made: EngineLayer) => (made.doc?.layers ?? []).map(fromNativeLayerNodeMeta);

/** The ids of an order together with those of `unknown`. Rust puts layers without a place at the bottom. */
function withUnknownIds(
  unknown: EngineLayer[],
  orderedIds: string[],
  parentOverrides?: Record<string, string | null>
): string[] {
  return unknown.reduce((ids, made) => {
    const snapshot = snapshotLayers(made);
    const parents = new Map(snapshot.map((l) => [l.id, l.parentId]));
    const layers = ids.map((id) => {
      const moved = parentOverrides?.[id];
      return { id, parentId: (moved === undefined ? parents.get(id) : moved) ?? null } as LayerItem;
    });
    return insertLayerFromSnapshot(layers, snapshot, made.layerId).map((l) => l.id);
  }, orderedIds);
}

/** Stroke lists as Rust has them, for layers whose last drawing failed. */
const strokesBeforeFailure = new Map<string, VectorStroke[]>();
const strokeListKey = (docId: string | null | undefined, layerId: string) => `${docId}/${layerId}`;

/** Runs an undo or redo in order and takes its stroke changes into the lists above. */
function invokeHistoryStep(
  cmd: string,
  args: { docId: string } & Record<string, unknown>
): Promise<NativeHistoryMutationResult> {
  return inVectorRasterOrder(async () => {
    const result = await invokeNative<NativeHistoryMutationResult>(cmd, args);
    for (const made of engineLayers) {
      const isUndone = result?.layersChanged && !result.doc.layers.some((l) => l.id === made.layerId);
      if (made.doc?.id === args.docId && isUndone) engineLayers.delete(made);
    }
    for (const { layerId, change } of result?.strokeChanges ?? []) {
      const key = strokeListKey(args.docId, layerId);
      const list = strokesBeforeFailure.get(key);
      if (list) strokesBeforeFailure.set(key, applyStrokeListChange(list, change));
    }
    return result;
  });
}

/**
 * Draws `strokes`, all strokes of a vector layer, one call after the other: an older call must not
 * finish last. Pass `edit` whenever the stroke list of the layer changed: Rust saves, undoes and
 * recovers the list together with the pixels. The change of a failed call goes with the next one.
 */
export async function nativeRasterizeVectorLayer(
  layerId: string,
  strokes: NativeVectorStrokePath[],
  recordHistory: boolean = true,
  docId?: string | null,
  edit?: { before: VectorStroke[]; after: VectorStroke[] }
): Promise<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 } | null> {
  if (!isTauriDesktopRuntime()) return null;
  return inVectorRasterOrder(async () => {
    const key = strokeListKey(docId, layerId);
    const before = strokesBeforeFailure.get(key) ?? edit?.before;
    try {
      const result = await invokeNative<{
        modified: boolean;
        layerId: string;
        dirtyRect: NativeRectI32;
      }>('native_rasterize_vector_layer', {
        docId: docId ?? null,
        layerId,
        strokes,
        strokeChange: edit && before ? strokeListChange(before, edit.after) : null,
        recordHistory,
      });
      if (edit) strokesBeforeFailure.delete(key);
      return result;
    } catch (err) {
      if (edit && before) strokesBeforeFailure.set(key, before);
      throw err;
    }
  }, true);
}

export async function nativeRasterizeBezier(
  params: {
    anchors: { x: number; y: number; handleIn?: [number, number] | null; handleOut?: [number, number] | null }[];
    closed?: boolean;
    strokeColor?: string;
    fillColor?: string | null;
    strokeWidth?: number;
    opacity?: number;
    stroke?: boolean;
    fill?: boolean;
    antiAlias?: boolean;
    layerId?: string | null;
  },
  docId?: string | null
): Promise<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 } | null> {
  if (!isTauriDesktopRuntime()) return null;
  return invokeNative<{ modified: boolean; layerId: string; dirtyRect: NativeRectI32 }>(
    'native_rasterize_bezier',
    { docId: docId ?? null, params }
  );
}

// --- 9. Multiplayer Collab GPU Draft Fast-Path & Direct Binary Tile Delta Sync ---

/** Live-draft brush of a collaborator's stroke (mirrors Rust `RemoteStrokeStartParams`). */
export interface NativeRemoteStrokeStartParams {
  peerId: string;
  strokeId: string;
  layerId: string;
  color: string;
  size: number;
  opacity: number;
  hardness: number;
  isEraser: boolean;
  usePressureSize: boolean;
  flow?: number;
  /** Dab spacing as a fraction of the diameter (0.01..1). */
  spacing?: number;
  /** Minor / major tip axis ratio (1 = round). */
  roundness?: number;
  angleDeg?: number;
  usePressureOpacity?: boolean;
  minSizeFactor?: number;
  /** Native tip key (`tip:<hash>`) already uploaded with `ensureNativeTextureUploaded`. */
  tipHash?: string | null;
  /** Symmetry ruler in document pixels. */
  symmetry?: NativeSymmetryRulerConfig | null;
}

export interface NativeRemoteStrokePoint {
  x: number;
  y: number;
  pressure: number;
  /** Author's dab diameter; 0 = derive from size and pressure. */
  width?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  isCorner?: boolean;
}

export function nativeCollabRemoteStrokeStart(params: NativeRemoteStrokeStartParams): Promise<void> {
  return invokeFireAndForget('native_collab_remote_stroke_start', { params });
}

export function nativeCollabRemoteStrokeChunk(
  peerId: string,
  strokeId: string,
  points: NativeRemoteStrokePoint[]
): Promise<void> {
  return invokeFireAndForget('native_collab_remote_stroke_chunk', {
    peerId,
    strokeId,
    points,
  });
}

/**
 * The collaborator lifted the pen. The draft stays until the stroke's tiles are applied with
 * `nativeCollabApplyTileDeltas(..., disposeStrokes)` (atomic handoff) or a 10 s timeout.
 */
export function nativeCollabRemoteStrokeFinish(peerId: string, strokeId: string): Promise<void> {
  return invokeFireAndForget('native_collab_remote_stroke_finish', { peerId, strokeId });
}

/** Drops every live draft painted on `layerId` (layer deleted / cleared). */
export function nativeCollabRemoteLayerDispose(layerId: string): Promise<void> {
  return invokeFireAndForget('native_collab_remote_layer_dispose', { layerId });
}

/** Drops every live draft (document resynced / disconnected). */
export function nativeCollabRemoteDraftsClear(): Promise<void> {
  return invokeFireAndForget('native_collab_remote_drafts_clear', {});
}

export function nativeCollabRemoteStrokeDispose(peerId: string, strokeId: string): Promise<void> {
  return invokeFireAndForget('native_collab_remote_stroke_dispose', { peerId, strokeId });
}

export function nativeCollabRemotePeerDispose(peerId: string): Promise<void> {
  return invokeFireAndForget('native_collab_remote_peer_dispose', { peerId });
}

/** `versioned`: every packet starts with `[token u32][base u32]`, for `CODE_TILE_VERSIONED`. */
export type EncodedTilePackets = Uint8Array[] & { versioned?: boolean };

export type CollabShadowOp =
  | 'host'
  | 'stash'
  | 'join'
  | 'resume'
  | 'reset'
  | 'clear'
  | 'end';

/** Tiles of one layer that hold local work the room does not have yet. */
export interface CollabDirtyLayer {
  layerId: string;
  coords: [number, number][];
  /** The layer mask must be sent too. */
  mask?: boolean;
}

/** Life cycle of the engine's record of what the room holds (see `native_collab_shadow`). */
export async function nativeCollabShadow(
  op: CollabShadowOp,
  args: { layerId?: string; version?: number } = {}
): Promise<CollabDirtyLayer[]> {
  if (!isTauriDesktopRuntime()) return [];
  const dirty = await invokeNative<CollabDirtyLayer[]>('native_collab_shadow', {
    op,
    docId: null,
    layerId: args.layerId ?? null,
    version: args.version ?? null,
  });
  return Array.isArray(dirty) ? dirty : [];
}

export async function nativeCollabEncodeTiles(
  layerId: string,
  coords?: { tx: number; ty: number }[] | null,
  docId?: string | null,
  captureId?: number | null,
  tracked: boolean = false
): Promise<EncodedTilePackets> {
  if (!isTauriDesktopRuntime() && !isWebEngineMode()) return [];
  const invoke = await getTauriInvoke();
  const raw = await invoke<ArrayBuffer>('native_collab_encode_tiles', {
    docId: docId ?? null,
    layerId,
    coords: coords ?? null,
    captureId: captureId ?? null,
    tracked,
  });
  const bytes = new Uint8Array(raw);
  if (bytes.byteLength < 4) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const head = view.getUint32(0, true);
  const count = head & 0x7fffffff;
  const packets: EncodedTilePackets = [];
  if (head >>> 31) packets.versioned = true;
  let offset = 4;
  for (let i = 0; i < count && offset + 4 <= bytes.byteLength; i++) {
    const len = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > bytes.byteLength) break;
    packets.push(bytes.slice(offset, offset + len));
    offset += len;
  }
  return packets;
}

export async function nativeCollabApplyTileDelta(
  layerId: string,
  packet: Uint8Array,
  bumpEpoch: boolean = true,
  docId?: string | null
): Promise<{ layerId: string; tx: number; ty: number; codec: number; cleared: boolean } | null> {
  if (!isTauriDesktopRuntime() && !isWebEngineMode()) return null;
  const invoke = await getTauriInvoke();
  const payload =
    packet.byteOffset === 0 && packet.byteLength === packet.buffer.byteLength
      ? packet
      : packet.slice();
  const headers: Record<string, string> = {
    'x-layer-id': encodeURIComponent(layerId),
    'x-bump-epoch': bumpEpoch ? '1' : '0',
  };
  if (docId) headers['x-doc-id'] = encodeURIComponent(docId);
  return invoke('native_collab_apply_tile_delta', payload, { headers });
}

/**
 * Applies an ordered batch of remote `CODE_TILE_DELTA` tile packets in a single native call
 * (one document write lock, one re-sync, strict arrival order). Resolves to the tiles that now
 * also hold local work the room lacks and must be sent back.
 *
 * `disposeStrokes` (`[peerId, strokeId]`): live drafts of finished strokes whose tiles are in
 * (or precede) this batch. They are dropped in the same engine step that shows the new tiles —
 * no flash, no double-darkening. May be sent with an empty batch (cancelled stroke).
 */
export async function nativeCollabApplyTileDeltas(
  entries: ReadonlyArray<NativeTileBatchEntry>,
  bumpEpoch: boolean = true,
  docId?: string | null,
  disposeStrokes?: ReadonlyArray<readonly [string, string]> | null
): Promise<CollabDirtyLayer[]> {
  const hasDisposals = !!disposeStrokes && disposeStrokes.length > 0;
  if ((!isTauriDesktopRuntime() && !isWebEngineMode()) || (entries.length === 0 && !hasDisposals)) return [];
  const encoded: Uint8Array[] = new Array(entries.length);
  let total = 4;
  for (let i = 0; i < entries.length; i++) {
    const idBytes = bridgeTextEncoder.encode(entries[i].layerId);
    encoded[i] = idBytes;
    total += 5 + 2 + idBytes.byteLength + 4 + entries[i].packet.byteLength;
  }
  const body = new Uint8Array(total);
  const view = new DataView(body.buffer);
  view.setUint32(0, entries.length, true);
  let off = 4;
  for (let i = 0; i < entries.length; i++) {
    const idBytes = encoded[i];
    const pkt = entries[i].packet;
    view.setUint8(off, entries[i].verdict ? 1 : entries[i].mask ? 2 : 0);
    view.setUint32(off + 1, entries[i].seq ?? 0, true);
    off += 5;
    view.setUint16(off, idBytes.byteLength, true);
    off += 2;
    body.set(idBytes, off);
    off += idBytes.byteLength;
    view.setUint32(off, pkt.byteLength, true);
    off += 4;
    body.set(pkt, off);
    off += pkt.byteLength;
  }
  const invoke = await getTauriInvoke();
  const headers: Record<string, string> = { 'x-bump-epoch': bumpEpoch ? '1' : '0' };
  if (docId) headers['x-doc-id'] = encodeURIComponent(docId);
  if (hasDisposals) {
    headers['x-dispose-strokes'] = encodeURIComponent(JSON.stringify(disposeStrokes));
  }
  const result = await invoke<{ applied: number; resend?: CollabDirtyLayer[] } | null>(
    'native_collab_apply_tile_deltas',
    body,
    { headers }
  );
  return result?.resend ?? [];
}

/** A tile that became room version `seq`, or (`verdict`) the room's answer to an own tile. */
export interface NativeTileBatchEntry {
  layerId: string;
  packet: Uint8Array;
  seq?: number;
  verdict?: boolean;
  /** `packet` is a layer mask: `[full u8][solid u8][x, y, width, height u32]` + pixels. */
  mask?: boolean;
}

const bridgeTextEncoder = new TextEncoder();

/** `versionPrefix` (`[token u32][base u32]`) is there when the room checks versions. */
export async function nativeCollabEncodeMask(
  layerId: string,
  docId?: string | null,
  tracked: boolean = false
): Promise<{ packet: Uint8Array; versionPrefix?: Uint8Array } | null> {
  if (!isTauriDesktopRuntime() && !isWebEngineMode()) return null;
  const invoke = await getTauriInvoke();
  const raw = await invoke<ArrayBuffer>('native_collab_encode_mask', {
    docId: docId ?? null,
    layerId,
    tracked,
  });
  const bytes = new Uint8Array(raw);
  return bytes[0] === 0x81
    ? { packet: bytes.subarray(9), versionPrefix: bytes.subarray(1, 9) }
    : { packet: bytes };
}

export async function nativeCollabApplyMask(
  layerId: string,
  packet: Uint8Array,
  docId?: string | null
): Promise<void> {
  if (!isTauriDesktopRuntime() && !isWebEngineMode()) return;
  const invoke = await getTauriInvoke();
  const payload =
    packet.byteOffset === 0 && packet.byteLength === packet.buffer.byteLength
      ? packet
      : packet.slice();
  const headers: Record<string, string> = {
    'x-layer-id': encodeURIComponent(layerId),
  };
  if (docId) headers['x-doc-id'] = encodeURIComponent(docId);
  await invoke('native_collab_apply_mask', payload, { headers });
}

export async function nativeCollabChecksum(docId?: string | null): Promise<string | null> {
  if (!isTauriDesktopRuntime() && !isWebEngineMode()) return null;
  return invokeNative<string>('native_collab_checksum', { docId: docId ?? null });
}

export interface NativeLayerStateChecksum {
  layerId: string;
  hash: number;
  tileCount: number;
  /** `"tx:ty" -> u32` full-content FNV-1a digest (omitted for empty or very large layers). */
  tileDigests?: Record<string, number>;
}

export interface NativeDocumentStateChecksum {
  docHash: number;
  layers: NativeLayerStateChecksum[];
}

/**
 * Exact per-layer / per-tile document checksum computed in Rust (effectively visible layers only,
 * every tile byte hashed, cached per tile version) for `STATE_CHECKSUM_AUDIT`.
 */
export async function nativeCollabStateChecksum(
  docId?: string | null
): Promise<NativeDocumentStateChecksum | null> {
  if (!isTauriDesktopRuntime() && !isWebEngineMode()) return null;
  return invokeNative<NativeDocumentStateChecksum>('native_collab_state_checksum', {
    docId: docId ?? null,
  });
}

let nativeCollabOpChain: Promise<unknown> = Promise.resolve();

/**
 * Runs an incoming-collaboration native mutation strictly after every previously queued one.
 *
 * Remote document creation, layer add/delete/sync/clear, tile batches and masks all target
 * Rust state created by earlier messages; issued as independent `void` promises a `BINARY_TILE`
 * could reach `native_collab_apply_tile_deltas` before the `DOC_SYNC_RESPONSE` document or the
 * `LAYER_ADD` layer existed, and be dropped as "Layer not found". A failing op never blocks the
 * ops queued after it.
 */
export function runSerializedNativeCollabOp<T>(op: () => Promise<T> | T): Promise<T> {
  const run = nativeCollabOpChain.then(
    () => op(),
    () => op()
  );
  nativeCollabOpChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** Resolves once every native collab op queued so far has settled (tests / barriers). */
export function whenNativeCollabOpsIdle(): Promise<void> {
  return nativeCollabOpChain.then(
    () => undefined,
    () => undefined
  );
}

// --- 10. Zero-Canvas Native Image Export, Import & Layer Read ---

export async function exportNativeDocumentImage(params: {
  docId?: string | null;
  format: 'png' | 'jpg' | 'jpeg' | 'webp';
  quality?: number;
  options?: NativeFlattenOptions;
}): Promise<Uint8Array | null> {
  if (!isTauriDesktopRuntime()) return null;
  await whenNativeVectorRasterIdle();
  const invoke = await getTauriInvoke();
  const raw = await invoke<ArrayBuffer>('native_engine_export_image', {
    docId: params.docId ?? null,
    format: params.format,
    quality: params.quality ?? 0.92,
    options: params.options ?? null,
  });
  return new Uint8Array(raw);
}

/** Renders the document as a ProRes 4444 frame for `writeMov`. */
export async function renderNativeProResFrame(
  docId: string | null | undefined,
  options: NativeFlattenOptions
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!isTauriDesktopRuntime()) return null;
  await whenNativeVectorRasterIdle();
  const invoke = await getTauriInvoke();
  const raw = await invoke<ArrayBuffer>('native_engine_render_prores_frame', {
    docId: docId ?? null,
    options,
  });
  return new Uint8Array(raw);
}

/**
 * Flattens, encodes (PNG / JPEG / WebP), and atomically writes the document directly to an
 * authorized disk path inside Rust without transferring multi-MB image buffers through WebView IPC.
 */
export async function exportNativeDocumentImageToPath(params: {
  docId?: string | null;
  path: string;
  format: 'png' | 'jpg' | 'jpeg' | 'webp';
  quality?: number;
  options?: NativeFlattenOptions;
}): Promise<number | null> {
  if (!isTauriDesktopRuntime()) return null;
  await whenNativeVectorRasterIdle();
  const invoke = await getTauriInvoke();
  return invoke<number>('native_engine_export_image_to_path', {
    docId: params.docId ?? null,
    path: params.path,
    format: params.format,
    quality: params.quality ?? 0.92,
    options: params.options ?? null,
  });
}

export async function importNativeImageLayer(params: {
  docId?: string | null;
  layerId: string;
  name: string;
  bytes: Uint8Array;
  offsetX?: number;
  offsetY?: number;
  recordHistory?: boolean;
}): Promise<NativeDocumentMetaSnapshot | null> {
  if (!isTauriDesktopRuntime()) return null;
  const invoke = await getTauriInvoke();
  const payload =
    params.bytes.byteOffset === 0 && params.bytes.byteLength === params.bytes.buffer.byteLength
      ? params.bytes
      : params.bytes.slice();
  const headers: Record<string, string> = {
    'x-layer-id': encodeURIComponent(params.layerId),
    'x-name': encodeURIComponent(params.name),
    'x-record-history': params.recordHistory === false ? '0' : '1',
  };
  if (params.docId) headers['x-doc-id'] = encodeURIComponent(params.docId);
  if (params.offsetX !== undefined) headers['x-offset-x'] = String(Math.round(params.offsetX));
  if (params.offsetY !== undefined) headers['x-offset-y'] = String(Math.round(params.offsetY));
  return makeLayerInEngine(params.layerId, () =>
    invoke<NativeDocumentMetaSnapshot>('native_engine_import_image_layer', payload, { headers })
  );
}

export async function readNativeLayerBoundsRgba(
  layerId: string,
  docId?: string | null
): Promise<{ x: number; y: number; width: number; height: number; rgba: Uint8ClampedArray<ArrayBuffer> } | null> {
  if (!isTauriDesktopRuntime()) return null;
  const invoke = await getTauriInvoke();
  const raw = await invoke<ArrayBuffer>('native_engine_read_layer_rgba', {
    docId: docId ?? null,
    layerId,
  });
  const bytes = new Uint8Array(raw);
  if (bytes.byteLength < 17 || bytes[0] === 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const x = view.getInt32(1, true);
  const y = view.getInt32(5, true);
  const width = view.getUint32(9, true);
  const height = view.getUint32(13, true);
  const rgba = new Uint8ClampedArray(new ArrayBuffer(bytes.byteLength - 17));
  rgba.set(bytes.subarray(17));
  return { x, y, width, height, rgba };
}

/** Smallest rectangle around everything painted on these layers, `null` when they are empty. */
export async function getNativeLayerContentBounds(
  layerIds: string[],
  docId?: string | null
): Promise<NativeRectI32 | null> {
  if (!isTauriDesktopRuntime()) return null;
  const invoke = await getTauriInvoke();
  return invoke<NativeRectI32 | null>('native_engine_layer_content_bounds', {
    docId: docId ?? null,
    layerIds,
  });
}

/** A place on a layer, in the pixels of the layer itself. */
export interface NativeLayerPoint {
  layerId: string;
  x: number;
  y: number;
  /** How far away the paint may be */
  radius: number;
}

/** Which of these layers are painted at their point. */
export async function getPaintedNativeLayers(
  points: NativeLayerPoint[],
  docId?: string | null
): Promise<string[]> {
  if (points.length === 0 || !isTauriDesktopRuntime()) return [];
  const invoke = await getTauriInvoke();
  return invoke<string[]>('native_engine_painted_layers', {
    docId: docId ?? null,
    points,
  });
}

export async function readNativeLayerMaskRgba(
  layerId: string,
  docId?: string | null
): Promise<{ width: number; height: number; defaultColor: number; rgba: Uint8ClampedArray<ArrayBuffer> } | null> {
  if (!isTauriDesktopRuntime()) return null;
  const invoke = await getTauriInvoke();
  const raw = await invoke<ArrayBuffer>('native_engine_read_layer_mask_rgba', {
    docId: docId ?? null,
    layerId,
  });
  const bytes = new Uint8Array(raw);
  if (bytes.byteLength < 10 || bytes[0] === 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const defaultColor = bytes[1];
  const width = view.getUint32(2, true);
  const height = view.getUint32(6, true);
  const rgba = new Uint8ClampedArray(new ArrayBuffer(bytes.byteLength - 10));
  rgba.set(bytes.subarray(10));
  return { width, height, defaultColor, rgba };
}

// ── Stylus system (restored after conflict-cleanup drop) ──
export function setNativeStylusOnly(enabled: boolean): Promise<void> {
  return invokeFireAndForget('native_engine_set_stylus_only', { enabled });
}

export interface NativeStylusGestureEvent {
  keyCode: number;
  action: number;
  repeatCount: number;
}

export function subscribeNativeStylusGesture(
  cb: (ev: NativeStylusGestureEvent) => void
): () => void {
  return subscribeTauriEvent<NativeStylusGestureEvent>('native-engine://stylus-gesture', cb);
}

/** TASK-200: barrel roll in degrees (-180..180) from the vendor posture stream. */
export interface NativeStylusRotationEvent {
  degrees: number;
}

export function subscribeNativeStylusRotation(
  cb: (ev: NativeStylusRotationEvent) => void
): () => void {
  return subscribeTauriEvent<NativeStylusRotationEvent>('native-engine://stylus-rotation', cb);
}
/**
 * PR 6 — Upload a transient RGBA8 quad buffer (`base` or `lod`) for a decoupled
 * `PdfLinked` layer. Bypasses `SparseLayerGrid` and the `Rgba16Float` tile pool.
 */
export async function setNativeLayerQuad(params: {
  docId: string;
  layerId: string;
  slot: 'base' | 'lod';
  docRect: [number, number, number, number];
  width: number;
  height: number;
  bytes: Uint8Array;
}): Promise<unknown> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  if (isWebEngineMode()) {
    return webSetLayerQuad(params);
  }
  return null;
}

/**
 * PR 6 — Clear one slot (`'base' | 'lod'`) or both slots (`null`/`undefined`) of a
 * layer's transient `PdfLinked` quad storage.
 */
export async function clearNativeLayerQuad(params: {
  docId: string;
  layerId: string;
  slot?: 'base' | 'lod' | null;
}): Promise<unknown> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  if (isWebEngineMode()) {
    return webClearLayerQuad(params);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Continuous Scroll — World-Space layout + neighbor ghost slots (Phase 1)
// ---------------------------------------------------------------------------

/**
 * Continuous Scroll — pushes the notebook's World-Space layout bounds (active-page-relative)
 * to the engine so camera panning flows smoothly across all pages.
 */
export async function setNativeWorldLayout(params: {
  bounds: [number, number, number, number];
  activeRect: [number, number, number, number];
}): Promise<unknown> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  if (isWebEngineMode()) {
    return webSetWorldLayout(params);
  }
  return null;
}

/** Continuous Scroll — clears the World-Space layout (back to single-page clamping). */
export async function clearNativeWorldLayout(): Promise<unknown> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  if (isWebEngineMode()) {
    return webClearWorldLayout();
  }
  return null;
}

/**
 * Continuous Scroll — replaces the neighbor ghost slot list (display-only; never serialized).
 * Geometry only; upload preview pixels per page via `setNativeNeighborSlotTexture`.
 */
export async function setNativeNeighborPageSlots(params: {
  docId: string;
  slots: Array<{
    pageId: string;
    worldRect: [number, number, number, number];
    backdrop: [number, number, number, number];
    opacity: number;
  }>;
}): Promise<unknown> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  if (isWebEngineMode()) {
    return webSetNeighborPageSlots(params);
  }
  return null;
}

/**
 * Continuous Scroll — zero-copy ghost preview texture upload for one neighbor page
 * (mirrors `setNativeLayerQuad`: borrows `Uint8Array`; empty bytes removes the texture).
 */
export async function setNativeNeighborSlotTexture(params: {
  docId: string;
  pageId: string;
  width: number;
  height: number;
  bytes: Uint8Array;
}): Promise<unknown> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  if (isWebEngineMode()) {
    return webSetNeighborSlotTexture(params);
  }
  return null;
}

/** Continuous Scroll — clears all ghost slots + pixel data for the document. */
export async function clearNativeNeighborPageSlots(docId: string): Promise<unknown> {
  if (!cachedNativeActive || !isEngineBackendActive()) return null;
  if (isWebEngineMode()) {
    return webClearNeighborPageSlots(docId);
  }
  return null;
}

// ================= Phase 2 Hard Cutover: Rust-first vector runtime =================
// Restored from the pre-merge fork bridge (dropped by 927954b conflict cleanup).

export interface VectorStrokeSummaryItem {
  vecNum: number;
  name?: string;
  parentId?: string;
  visible: boolean;
  locked: boolean;
  tool: import('../types/editor').VectorTool;
  color: string;
  fillColor?: string;
  baseWidth: number;
  opacity: number;
  closed: boolean;
  bounds: import('../types/editor').VectorBounds;
  rev: number;
}

export interface VectorLayerSummary {
  nextVecNum: number;
  order: number[];
  items: VectorStrokeSummaryItem[];
  canUndo: boolean;
  canRedo: boolean;
}

export function vectorStrokeBegin(params: {
  docId: string;
  layerId: string;
  tempId: string;
  style: import('../njn/bridgeHelpers').ActiveVectorToolStyle;
  sample: import('../njn/bridgeHelpers').RawPointerSample;
}): Promise<void> {
  return invokeNative<void>('native_engine_vector_begin', params);
}

export function vectorStrokePushPoints(params: {
  docId: string;
  layerId: string;
  tempId: string;
  samples: import('../njn/bridgeHelpers').RawPointerSample[];
}): Promise<void> {
  return invokeNative<void>('native_engine_vector_push_points', params);
}

export function vectorStrokeEnd(params: {
  docId: string;
  layerId: string;
  tempId: string;
  deferToHost?: boolean;
}): Promise<import('../njn/bridgeHelpers').VectorStrokeEndResult | null> {
  return invokeNative<import('../njn/bridgeHelpers').VectorStrokeEndResult | null>(
    'native_engine_vector_end',
    {
      ...params,
      deferToHost: params.deferToHost ?? false,
    }
  );
}

export function vectorStrokeCancel(params: {
  docId: string;
  layerId: string;
  tempId: string;
}): Promise<void> {
  return invokeNative<void>('native_engine_vector_cancel', params);
}

/// D2.1: Layer-wide brush swap for vector layers.
export function vectorSetLayerBrush(params: {
  docId: string;
  layerId: string;
  brushConfig: Record<string, unknown>;
  presetKey?: string;
}): Promise<{ layerBrushRev: number; previewGen: number }> {
  return invokeNative('native_engine_vector_set_layer_brush', params);
}

export function vectorPromotePending(params: {
  docId: string;
  layerId: string;
  tempId: string;
  vecNum: number;
}): Promise<{ vecNum: number; bounds: import('../types/editor').VectorBounds; rev: number }> {
  return invokeNative('native_engine_vector_promote_pending', params);
}

export function vectorAddStrokes(params: {
  docId: string;
  layerId: string;
  strokes: import('../types/editor').VectorStroke[];
}): Promise<{ vecNums: number[] }> {
  return invokeNative('native_engine_vector_add_strokes', params);
}

export function vectorPatchStroke(params: {
  docId: string;
  layerId: string;
  vecNum: number;
  patch: import('../types/editor').VectorStrokePatch;
}): Promise<{ rev: number | null }> {
  return invokeNative('native_engine_vector_patch', params);
}

export function vectorTransformStroke(params: {
  docId: string;
  layerId: string;
  vecNum: number;
  transform: import('../types/editor').VectorTransform;
}): Promise<{ rev: number | null }> {
  return invokeNative('native_engine_vector_transform', params);
}

export function vectorUpdateGeometry(params: {
  docId: string;
  layerId: string;
  vecNum: number;
  knots: import('../types/editor').VectorKnot[];
  closed: boolean;
}): Promise<{ rev: number | null }> {
  return invokeNative('native_engine_vector_update_geometry', params);
}

export function vectorDeleteStroke(params: {
  docId: string;
  layerId: string;
  vecNum: number;
}): Promise<{ deleted: boolean }> {
  return invokeNative('native_engine_vector_delete', params);
}

export function vectorReorderStroke(params: {
  docId: string;
  layerId: string;
  vecNum: number;
  toIndex: number;
}): Promise<{ moved: boolean }> {
  return invokeNative('native_engine_vector_reorder', params);
}

export function vectorUndo(docId: string, layerId: string): Promise<{ undone: boolean }> {
  return invokeNative('native_engine_vector_undo', { docId, layerId });
}

export function vectorRedo(docId: string, layerId: string): Promise<{ redone: boolean }> {
  return invokeNative('native_engine_vector_redo', { docId, layerId });
}

export function vectorGetSummary(docId: string, layerId: string): Promise<VectorLayerSummary> {
  return invokeNative('native_engine_vector_get_summary', { docId, layerId });
}

export function vectorGetStroke(
  docId: string,
  layerId: string,
  vecNum: number
): Promise<import('../types/editor').VectorStroke | null> {
  return invokeNative('native_engine_vector_get_stroke', { docId, layerId, vecNum });
}

export function vectorHitTest(params: {
  docId: string;
  layerId: string;
  docX: number;
  docY: number;
  tolerance?: number;
}): Promise<number | null> {
  return invokeNative('native_engine_vector_hit_test', params);
}

export function vectorExportLayer(
  docId: string,
  layerId: string
): Promise<import('../types/editor').VectorLayerState> {
  return invokeNative('native_engine_vector_export_layer', { docId, layerId });
}

// D4.1: Fetch content-store asset bytes by hash (for HTML widget payload).
export async function getAssetBytes(docId: string, hash: string): Promise<Uint8Array | null> {
  try {
    const result = await invokeNative<{ bytes: number[] }>('native_engine_get_asset_bytes', { docId, hash });
    return new Uint8Array(result.bytes);
  } catch {
    return null;
  }
}

// [NJN] Re-export helpers
// [NJN] Re-export helpers
export type { ActiveVectorToolStyle, RawPointerSample, VectorStrokeEndResult } from '../njn/bridgeHelpers';
export { bytesToBase64, isAndroidTauriRuntime, wrapRawBodyForAndroid } from '../njn/bridgeHelpers';
