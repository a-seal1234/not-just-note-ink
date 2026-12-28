import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  CanvasColorMode,
  CanvasDimensions,
  CanvasSelection,
  ComicFrame,
  FillSettings,
  FrameDivideMode,
  LayerItem,
  LayerTreeDelta,
  ShapeDragPreview,
  TextLayerData,
  TextSettings,
  TileDelta,
  ToolType,
  hasTileBackedLayer,
  resolveLiquifyTarget,
  usesFillBrush,
} from '../../types/editor';
import {
  isBackgroundLayerId,
  resolveLiquifyTargetLayers,
} from '../layerManager/layerTreeOps';
import {
  FILL_CONTOUR_PX,
  FILL_PREVIEW_FADE_MS,
  FILL_PREVIEW_MAX_SIZE,
  startEasyFillPreview,
  type EasyFillPreviewSession,
  type FillAreaPreview,
} from './easyFillPreview';
import { documentStore } from '../../utils/documentStore';
import { LASSO_MIN_SPACING_PX } from '../../utils/selectionUtils';
import { computeShapeGeometry, resolveShapeFillColor } from '../../utils/shapeEngine';
import {
  EYEDROPPER_LOUPE_EVENT,
  EYEDROPPER_OPTIONS_CHANGE_EVENT,
  dispatchEyedropperLoupe,
  nativeClearToolPreview,
  nativeEasyFillDoc,
  nativeEasyFillPreview,
  type NativeEasyFillParams,
  nativeEncloseFillDoc,
  nativeFloodFillDoc,
  nativeLassoFillDoc,
  nativeLiquifyBegin,
  nativeLiquifyCancel,
  nativeLiquifyCommit,
  nativeLiquifyStepGpu,
  isCpuCompatibilityModeError,
  nativePaintUnfilledDoc,
  nativePickColor,
  nativeShapeCommit,
  nativeShapePreview,
  type NativeFillReferMode,
  type NativeShapeParams,
} from '../../utils/nativeEngineBridge';
import {
  constrainCutLineEnd,
  createRectFrame,
  CutGutters,
  doesCutSegmentCrossFrame,
  MANGA_GUTTER_HORIZONTAL_MM,
  MANGA_GUTTER_VERTICAL_MM,
  mmToPixels,
  Point2D,
} from '../../utils/frameEngine';
import { hitTestEditableVectorLayer } from '../../utils/vectorLayerRenderer';
import {
  extractPersistableTextStyle,
  normalizeTextLayerForEditing,
  normalizeTextSettings,
} from '../../utils/textSettings';
import { ensureTextFont } from '../../utils/privateFonts';
import { deepEqualWireValue } from '../../utils/collabSyncUtils';
import { interactiveToolBridge, useDocumentStore, useToolStore, toolStoreActions } from '../../stores';
import { t } from '../../i18n';
import { liquifyNeedsGpuMessage } from '../../utils/nativeGpuApi';
import { PushHistoryStepFn } from './types';
import { guardCollabEdit } from '../../utils/collabEditGuard';

export type EyedropperSampleRadius = 0 | 1 | 2 | 5;

export interface EyedropperSampleOptions {
  /** `true` = sample flattened display (all visible layers); `false` = sample current active layer only. */
  sampleAllLayers: boolean;
  /** Averaging radius in document px: `0` = 1x1 point, `1` = 3x3 average, `2` = 5x5 average, `5` = 11x11 average. */
  sampleRadius: EyedropperSampleRadius;
}

export interface SampleColorCallOptions {
  clientX?: number;
  clientY?: number;
  immediate?: boolean;
  sampleAllLayers?: boolean;
  sampleRadius?: EyedropperSampleRadius;
  currentColor?: string;
}

export const EYEDROPPER_OPTIONS_STORAGE_KEY = 'ink_studio_eyedropper_options_v1';
export { EYEDROPPER_OPTIONS_CHANGE_EVENT };

let cachedEyedropperOptions: EyedropperSampleOptions | null = null;
let lastEyedropperStorageRaw: string | null | undefined = undefined;

function sanitizeSampleRadius(raw: unknown): EyedropperSampleRadius {
  if (raw === 1 || raw === 2 || raw === 5) return raw;
  return 0;
}

export function sanitizeEyedropperOptions(
  raw: unknown,
  fallback: EyedropperSampleOptions = { sampleAllLayers: true, sampleRadius: 0 }
): EyedropperSampleOptions {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const src = raw as Partial<EyedropperSampleOptions>;
  return {
    sampleAllLayers:
      typeof src.sampleAllLayers === 'boolean' ? src.sampleAllLayers : fallback.sampleAllLayers,
    sampleRadius:
      src.sampleRadius !== undefined
        ? sanitizeSampleRadius(src.sampleRadius)
        : fallback.sampleRadius,
  };
}

export function getEyedropperOptions(): EyedropperSampleOptions {
  const defaults: EyedropperSampleOptions = { sampleAllLayers: true, sampleRadius: 0 };
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(EYEDROPPER_OPTIONS_STORAGE_KEY);
      if (raw === lastEyedropperStorageRaw && cachedEyedropperOptions) {
        return { ...cachedEyedropperOptions };
      }
      lastEyedropperStorageRaw = raw;
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<EyedropperSampleOptions>;
        cachedEyedropperOptions = sanitizeEyedropperOptions(parsed, defaults);
        return { ...cachedEyedropperOptions };
      }
      if (cachedEyedropperOptions) {
        return { ...cachedEyedropperOptions };
      }
    }
  } catch {
    // Ignore storage errors
  }
  if (cachedEyedropperOptions) return { ...cachedEyedropperOptions };
  cachedEyedropperOptions = defaults;
  return { ...defaults };
}

function applyEyedropperOptions(
  patch: Partial<EyedropperSampleOptions>,
  persistToStorage: boolean
): EyedropperSampleOptions {
  const prev = getEyedropperOptions();
  const next = sanitizeEyedropperOptions(patch, prev);
  cachedEyedropperOptions = next;
  if (persistToStorage) {
    try {
      if (typeof localStorage !== 'undefined') {
        const serialized = JSON.stringify(next);
        lastEyedropperStorageRaw = serialized;
        localStorage.setItem(EYEDROPPER_OPTIONS_STORAGE_KEY, serialized);
      }
    } catch {
      // Ignore storage errors
    }
  }
  return { ...next };
}

export function setEyedropperOptions(
  patch: Partial<EyedropperSampleOptions>
): EyedropperSampleOptions {
  const next = applyEyedropperOptions(patch, true);
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<EyedropperSampleOptions>(EYEDROPPER_OPTIONS_CHANGE_EVENT, {
        detail: { ...next },
      })
    );
  }
  return next;
}

export interface TextPlacementSession {
  x: number;
  y: number;
  settings: TextSettings;
  editingLayerId?: string | null;
  documentId: string | null;
  /** The stored text as it was opened. */
  original?: { x: number; y: number; settings: TextSettings };
}

export interface TextDragPreview {
  start: Point2D;
  end: Point2D;
}

export interface FrameDragPreview {
  mode: 'create' | 'divide';
  start: Point2D;
  end: Point2D;
}

/**
 * The fill preview is drawn above every layer, so it takes the active layer's opacity to match
 * what the commit will look like. The erase preview keeps the tool opacity.
 */
export function lassoPreviewOpacity(
  toolOpacity: number | undefined,
  layerOpacity: number | undefined,
  isErase: boolean
): number {
  const tool = Math.max(0, Math.min(1, toolOpacity ?? 1));
  return isErase ? tool : tool * Math.max(0, Math.min(1, layerOpacity ?? 1));
}

/** Fills that are dragged over the canvas and applied on release. */
type DragFillMode = 'lasso' | 'lasso-erase' | 'enclose-and-fill' | 'paint-unfilled' | 'easy-fill';

/** The dragged fill the current tool performs, or null for the click bucket and other tools. */
function resolveDragFillMode(tool: ToolType, fillSettings: FillSettings): DragFillMode | null {
  if (tool === 'easy-fill') return 'easy-fill';
  if (tool !== 'fill') return null;
  const { method } = fillSettings;
  return method === 'lasso' ||
    method === 'lasso-erase' ||
    method === 'enclose-and-fill' ||
    method === 'paint-unfilled'
    ? method
    : null;
}

const resolveFillBrushSize = (fillSettings: FillSettings): number =>
  Math.max(2, Math.min(300, fillSettings.brushSize ?? 24));

function easyFillParams(
  points: [number, number][],
  layerId: string,
  { fillSettings, primaryColor, isTransparentColor }: ReturnType<typeof useToolStore.getState>
): NativeEasyFillParams {
  return {
    points,
    brushRadius: resolveFillBrushSize(fillSettings) / 2,
    color: isTransparentColor ? '#00000000' : primaryColor,
    tolerance: fillSettings.tolerance ?? 32,
    closeGap: fillSettings.smartCloseGap ?? 10,
    areaScale: fillSettings.smartAreaScale ?? 1,
    detail: fillSettings.easyFillDetail ?? 8,
    antiAlias: fillSettings.antiAlias ?? true,
    opacity: Math.max(0, Math.min(1, fillSettings.opacity ?? 1)),
    referMode: mapFillReferMode(fillSettings.smartReferMode ?? 'refer-reference'),
    layerId,
  };
}

export interface LassoFillPreview {
  points: Point2D[];
  color: string;
  opacity: number;
  isTransparentInk: boolean;
  mode?: DragFillMode;
  brushSize?: number;
}

export interface UseShapeAndFillToolsParams {
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  layers: LayerItem[];
  activeLayer: LayerItem | undefined;
  activeLayerId: string;
  selectedLayerIds?: string[];
  selection: CanvasSelection | null;
  onCommitFloatingSelection?: () => void;
  flushPendingHistoryTasks?: () => void;
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean;
  getEffectiveOpacity: (layer: LayerItem) => number;
  getCanvasCoords: (e: React.PointerEvent<HTMLElement> | PointerEvent) => { x: number; y: number };
  zoomRef?: React.RefObject<number>;
  setActiveLayerId: (id: string) => void;
  upsertTextLayer: (textData: TextLayerData, editingLayerId?: string | null) => LayerItem;
  createFrameFolder: (
    frames: ComicFrame[],
    customName?: string,
    addInitialChildLayer?: boolean,
    historyLabel?: string
  ) => { folder: LayerItem; childLayer: LayerItem | null; layerTreeDelta: LayerTreeDelta };
  divideFrameFolder: (
    folderId: string,
    cutStart: Point2D,
    cutEnd: Point2D,
    dpi?: number,
    mode?: FrameDivideMode,
    historyLabel?: string,
    gutters?: CutGutters
  ) => { divided: boolean; layerTreeDelta?: LayerTreeDelta; tileDeltas?: TileDelta[] };
  deleteLayer?: (id: string) => void;
  updateLayerThumbnail: (layerId: string, immediate?: boolean) => void;
  pushHistoryStep: PushHistoryStepFn;
  showToast?: (msg: string) => void;
}

export interface UseShapeAndFillToolsResult {
  textSession: TextPlacementSession | null;
  setTextSession: React.Dispatch<React.SetStateAction<TextPlacementSession | null>>;
  textDragPreview: TextDragPreview | null;
  frameDragPreview: FrameDragPreview | null;
  shapeDragPreview: ShapeDragPreview | null;
  lassoFillPreview: LassoFillPreview | null;
  fillAreaPreview: FillAreaPreview | null;
  openLayerForEditing: (layer: LayerItem) => boolean;
  isPipetteSamplingRef: React.MutableRefObject<boolean>;
  handleSampleColor: (
    pt: { x: number; y: number },
    commit?: boolean,
    opts?: SampleColorCallOptions
  ) => void;
  handleConfirmText: () => void;
  finishOpenText: () => LayerItem | undefined;
  handleCancelText: () => void;
  handleDeleteText: () => void;
  handleShapeFillPointerDown: (
    e: React.PointerEvent<HTMLElement>,
    pt: { x: number; y: number }
  ) => boolean;
  handleShapeFillPointerMove: (
    e: React.PointerEvent<HTMLElement>,
    coalescedEvents?: PointerEvent[]
  ) => boolean;
  handleShapeFillPointerUp: (
    e: React.PointerEvent<HTMLElement>,
    pt: { x: number; y: number }
  ) => boolean;
}

function buildNativeShapeParams(
  preview: ShapeDragPreview,
  strokeColor: string,
  fillColor: string,
  layerId: string
): NativeShapeParams {
  const geom = computeShapeGeometry(
    preview.start,
    preview.end,
    preview.settings,
    preview.shiftKey,
    preview.altKey
  );
  const s = preview.settings;
  const startPt: [number, number] =
    s.shape === 'line' || s.shape === 'arrow' ? [geom.x1, geom.y1] : [geom.x, geom.y];
  const endPt: [number, number] =
    s.shape === 'line' || s.shape === 'arrow'
      ? [geom.x2, geom.y2]
      : [geom.x + geom.width, geom.y + geom.height];
  return {
    kind: s.shape,
    start: startPt,
    end: endPt,
    mode: s.mode,
    strokeColor,
    fillColor,
    strokeWidth: Math.max(1, s.strokeWidth),
    opacity: Math.max(0.01, Math.min(1, s.opacity)),
    dashed: s.dashed,
    dashLength: s.dashLength,
    dashGap: s.dashGap,
    cornerRadius: s.cornerRadius,
    polygonSides: s.polygonSides,
    starInnerRatio: s.starInnerRatio,
    antiAlias: s.antiAlias,
    layerId,
  };
}

function mapFillReferMode(mode: string | undefined): NativeFillReferMode {
  if (mode === 'refer-reference') return 'refer-reference';
  if (mode === 'active' || mode === 'refer-active') return 'refer-active';
  return 'refer-all';
}

/** Longest wait of the text editor for the font of its text. */
const FONT_WAIT_MS = 3000;

export function useShapeAndFillTools({
  dimensions,
  colorMode,
  layers,
  activeLayer,
  activeLayerId,
  selectedLayerIds = [],
  selection,
  onCommitFloatingSelection,
  flushPendingHistoryTasks,
  isLayerEffectivelyVisible,
  getCanvasCoords,
  zoomRef,
  setActiveLayerId,
  upsertTextLayer,
  createFrameFolder,
  divideFrameFolder,
  deleteLayer,
  updateLayerThumbnail,
  pushHistoryStep,
  showToast,
}: UseShapeAndFillToolsParams): UseShapeAndFillToolsResult {
  const [textSession, setTextSession] = useState<TextPlacementSession | null>(null);
  const [textDragPreview, setTextDragPreview] = useState<TextDragPreview | null>(null);
  const [frameDragPreview, setFrameDragPreview] = useState<FrameDragPreview | null>(null);
  const [shapeDragPreview, setShapeDragPreview] = useState<ShapeDragPreview | null>(null);
  const [lassoFillPreview, setLassoFillPreview] = useState<LassoFillPreview | null>(null);
  const [fillAreaPreview, setFillAreaPreview] = useState<FillAreaPreview | null>(null);

  const textSessionRef = useRef<TextPlacementSession | null>(null);
  textSessionRef.current = textSession;
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const upsertTextLayerRef = useRef(upsertTextLayer);
  upsertTextLayerRef.current = upsertTextLayer;
  const textDragRef = useRef<{ start: { x: number; y: number }; end: { x: number; y: number } } | null>(null);

  const isPipetteSamplingRef = useRef<boolean>(false);
  const activePipettePointerIdRef = useRef<number | null>(null);
  const eyedropperSeqRef = useRef<number>(0);
  const eyedropperRafRef = useRef<number | null>(null);
  const eyedropperPendingRef = useRef<{
    pt: { x: number; y: number };
    commit: boolean;
    opts?: SampleColorCallOptions;
  } | null>(null);
  const eyedropperInitialColorRef = useRef<string>('#000000');
  const activeLayerIdRef = useRef<string>(activeLayerId);
  activeLayerIdRef.current = activeLayerId;
  const lassoFillPointsRef = useRef<Array<{ x: number; y: number }>>([]);
  const lassoFillLayerOpacityRef = useRef(1);
  const activeSmartFillModeRef = useRef<DragFillMode | null>(null);
  const easyFillSessionRef = useRef<EasyFillPreviewSession | null>(null);
  const frameStartRef = useRef<{ x: number; y: number } | null>(null);
  // Unconstrained pointer position of the frame drag, so Shift can toggle without a pointer move
  const frameRawEndRef = useRef<{ x: number; y: number } | null>(null);
  const frameShiftRef = useRef(false);
  const shapeDragRef = useRef<{
    start: { x: number; y: number };
    end: { x: number; y: number };
    shiftKey: boolean;
    altKey: boolean;
    spaceHeld: boolean;
  } | null>(null);
  const shapePreviewInFlightRef = useRef<boolean>(false);

  // GPU Liquify session refs (120+ FPS native DX12 displacement field)
  const isLiquifyingRef = useRef<boolean>(false);
  const prevLiquifyPointRef = useRef<{ x: number; y: number } | null>(null);
  const liquifyLastPointerPosRef = useRef<{ pt: { x: number; y: number }; pressure: number } | null>(
    null
  );
  const liquifyRafIdRef = useRef<number | null>(null);
  const liquifyChainRef = useRef<Promise<unknown>>(Promise.resolve());
  /** Set when the engine refused Liquify (CPU compatibility mode): drop this gesture's steps. */
  const liquifyBlockedRef = useRef<boolean>(false);

  const pushLiveShapePreview = useCallback(
    (preview: ShapeDragPreview) => {
      if (shapePreviewInFlightRef.current || !activeLayerId) return;
      const { primaryColor, secondaryColor } = useToolStore.getState();
      const fillColor = resolveShapeFillColor(preview.settings, primaryColor, secondaryColor);
      const docId = documentStore.getActiveDocumentId();
      shapePreviewInFlightRef.current = true;
      void nativeShapePreview(
        buildNativeShapeParams(preview, primaryColor, fillColor, activeLayerId),
        docId
      )
        .catch(() => {})
        .finally(() => {
          shapePreviewInFlightRef.current = false;
        });
    },
    [activeLayerId]
  );

  const isShapeDragging = Boolean(shapeDragPreview);
  useEffect(() => {
    if (!isShapeDragging) return;
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (!shapeDragRef.current) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        shapeDragRef.current = null;
        setShapeDragPreview(null);
        void nativeClearToolPreview();
        return;
      }
      if (ev.key === ' ' || ev.code === 'Space') {
        shapeDragRef.current.spaceHeld = true;
      }
      if (ev.key === 'Shift' || ev.key === 'Alt') {
        shapeDragRef.current.shiftKey = ev.shiftKey;
        shapeDragRef.current.altKey = ev.altKey;
        const next: ShapeDragPreview = {
          start: { ...shapeDragRef.current.start },
          end: { ...shapeDragRef.current.end },
          shiftKey: ev.shiftKey,
          altKey: ev.altKey,
          settings: useToolStore.getState().shapeSettings,
        };
        setShapeDragPreview(next);
        pushLiveShapePreview(next);
      }
    };
    const handleKeyUp = (ev: KeyboardEvent) => {
      if (!shapeDragRef.current) return;
      if (ev.key === ' ' || ev.code === 'Space') {
        shapeDragRef.current.spaceHeld = false;
      }
      if (ev.key === 'Shift' || ev.key === 'Alt') {
        shapeDragRef.current.shiftKey = ev.shiftKey;
        shapeDragRef.current.altKey = ev.altKey;
        const next: ShapeDragPreview = {
          start: { ...shapeDragRef.current.start },
          end: { ...shapeDragRef.current.end },
          shiftKey: ev.shiftKey,
          altKey: ev.altKey,
          settings: useToolStore.getState().shapeSettings,
        };
        setShapeDragPreview(next);
        pushLiveShapePreview(next);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [isShapeDragging, pushLiveShapePreview]);

  /** Starts showing what the stroke in `lassoFillPointsRef` fills, in place of the last one. */
  const beginFillAreaPreview = useCallback(
    (layer: LayerItem) => {
      easyFillSessionRef.current?.stop();
      setFillAreaPreview(null);
      const docId = documentStore.getActiveDocumentId();
      const ts = useToolStore.getState();
      const look = {
        color: ts.primaryColor,
        opacity: lassoPreviewOpacity(ts.fillSettings.opacity, layer.opacity, ts.isTransparentColor),
        isErase: ts.isTransparentColor,
      };
      const contour = FILL_CONTOUR_PX / Math.max(0.02, zoomRef?.current ?? 1);
      let points: [number, number][] = [];
      const session = startEasyFillPreview(
        (options) => {
          // Empty once the brush is lifted
          const latest = lassoFillPointsRef.current;
          if (latest.length > 0) points = latest.map((p) => [p.x, p.y]);
          return nativeEasyFillPreview(
            easyFillParams(points, layer.id, useToolStore.getState()),
            { ...options, contour, maxSize: FILL_PREVIEW_MAX_SIZE },
            docId
          );
        },
        (area) =>
          setFillAreaPreview((last) =>
            area ? { ...look, ...area, phase: last?.phase ?? 'drag' } : null
          )
      );
      easyFillSessionRef.current = session;
      session.update();
    },
    [zoomRef]
  );

  const cancelFillAreaPreview = useCallback(() => {
    easyFillSessionRef.current?.stop();
    easyFillSessionRef.current = null;
    setFillAreaPreview(null);
  }, []);

  /** Keeps the areas on screen until `fill` has painted them, so nothing blinks in between. */
  const settleFillAreaPreview = useCallback((fill: Promise<{ modified: boolean } | null>) => {
    const session = easyFillSessionRef.current;
    if (!session) return;
    session.finish();
    setFillAreaPreview((area) => area && { ...area, phase: 'filling' });
    // A new stroke has its own session and preview
    const end = (update: (area: FillAreaPreview | null) => FillAreaPreview | null) => {
      if (easyFillSessionRef.current === session) setFillAreaPreview(update);
    };
    void fill
      .then(
        (res) => res?.modified ?? false,
        () => false
      )
      .then((modified) => {
        session.stop();
        if (!modified) {
          end(() => null);
          return;
        }
        end((area) => area && { ...area, phase: 'done' });
        setTimeout(() => end(() => null), FILL_PREVIEW_FADE_MS);
      });
  }, []);

  useEffect(() => () => easyFillSessionRef.current?.stop(), []);

  useEffect(() => {
    const cancelLassoFill = () => {
      if (lassoFillPointsRef.current.length > 0 || activeSmartFillModeRef.current !== null) {
        lassoFillPointsRef.current = [];
        activeSmartFillModeRef.current = null;
        setLassoFillPreview(null);
        cancelFillAreaPreview();
      }
    };
    const cancelFrameDrag = () => {
      if (frameStartRef.current !== null) {
        frameStartRef.current = null;
        setFrameDragPreview(null);
      }
    };
    const unsub = useToolStore.subscribe(() => {
      const s = useToolStore.getState();
      const activeMode = activeSmartFillModeRef.current;
      const mode = resolveDragFillMode(s.tool, s.fillSettings);
      if (mode === null || (activeMode !== null && mode !== activeMode)) {
        cancelLassoFill();
      }
      if (s.tool !== 'frame') {
        cancelFrameDrag();
      }
    });
    const onShiftChange = (ev: KeyboardEvent) => {
      const start = frameStartRef.current;
      const rawEnd = frameRawEndRef.current;
      if (ev.key !== 'Shift' || !start || !rawEnd) return;
      frameShiftRef.current = ev.type === 'keydown';
      if (useToolStore.getState().frameSettings.mode !== 'divide') return;
      setFrameDragPreview({
        mode: 'divide',
        start,
        end: frameShiftRef.current ? constrainCutLineEnd(start, rawEnd) : rawEnd,
      });
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      onShiftChange(ev);
      if (ev.key === 'Escape') {
        if (lassoFillPointsRef.current.length > 0) {
          ev.preventDefault();
          cancelLassoFill();
        }
        if (frameStartRef.current !== null) {
          ev.preventDefault();
          cancelFrameDrag();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onShiftChange);
    return () => {
      unsub();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onShiftChange);
    };
  }, []);

  const commitTextSession = useCallback((session: TextPlacementSession | null): LayerItem | undefined => {
    if (!session) return;
    const persistable = extractPersistableTextStyle(session.settings);
    toolStoreActions.updateTextSettings(persistable);
    if (!session.settings.text.trim()) return;
    const normalized = normalizeTextSettings(session.settings);
    const textData: TextLayerData = {
      ...normalized,
      x: Math.round(session.x),
      y: Math.round(session.y),
    };
    interactiveToolBridge.textsStored += 1;
    return upsertTextLayerRef.current(textData, session.editingLayerId);
  }, []);

  /** Ends editing when the user goes on to something else. Returns the layer if a text was stored. */
  const finishOpenText = useCallback((): LayerItem | undefined => {
    const session = textSessionRef.current;
    // The text belongs to the document it was opened in
    if (!session || session.documentId !== useDocumentStore.getState().activeDocumentId) return;
    // Now, because storing the text runs the tool listener again
    textSessionRef.current = null;
    setTextSession(null);
    const { editingLayerId, original, x, y, settings } = session;
    if (!editingLayerId) return commitTextSession(session);

    if (!layersRef.current.some((l) => l.id === editingLayerId && l.type === 'text')) return;
    // Drawing an unchanged text again could change its look: imported or transformed pixels
    const isUnchanged = JSON.stringify(original) === JSON.stringify({ x, y, settings });
    return isUnchanged ? undefined : commitTextSession(session);
  }, [commitTextSession]);

  useEffect(() => {
    if (!textSession) interactiveToolBridge.openText = undefined;
  }, [textSession]);

  /**
   * Opens the text editor, at once unless an added font has to be loaded first. Until then keys are
   * held back; Escape or a click leaves the editor closed. `takeOver` runs when the editor opens.
   */
  const openTextSession = useCallback((session: TextPlacementSession, takeOver?: () => void) => {
    interactiveToolBridge.cancelTextOpening?.();
    const open = () => {
      takeOver?.();
      interactiveToolBridge.openText = { isNew: !session.editingLayerId };
      // The style for new text may have changed during the wait
      const style = session.editingLayerId
        ? null
        : extractPersistableTextStyle(useToolStore.getState().textSettings);
      setTextSession({ ...session, settings: { ...session.settings, ...style } });
    };
    const font = ensureTextFont(session.settings.fontFamily);
    if (!font) {
      open();
      return;
    }
    // A text that is still open is replaced now, not when the font is there
    setTextSession(null);
    const textOf = () => layersRef.current.find((l) => l.id === session.editingLayerId && !l.locked)?.textData;
    const { tool } = useToolStore.getState();
    const { activeDocumentId } = useDocumentStore.getState();
    const text = textOf();
    const cancel = () => {
      interactiveToolBridge.cancelTextOpening = undefined;
      clearTimeout(limit);
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('keydown', holdKey, true);
    };
    const holdKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') cancel();
    };
    const finish = () => {
      if (interactiveToolBridge.cancelTextOpening !== cancel) return;
      cancel();
      if (
        useToolStore.getState().tool === tool &&
        useDocumentStore.getState().activeDocumentId === activeDocumentId &&
        deepEqualWireValue(textOf(), text)
      ) {
        open();
      }
    };
    interactiveToolBridge.cancelTextOpening = cancel;
    const limit = setTimeout(finish, FONT_WAIT_MS);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('keydown', holdKey, true);
    void font.then(finish);
  }, []);

  const openLayerForEditing = useCallback(
    (layer: LayerItem): boolean => {
      if (layer.locked) {
        showToast?.(t('Layer is locked'));
        return false;
      }
      if (layer.type === 'text' && layer.textData) {
        const open = textSessionRef.current;
        const documentId = useDocumentStore.getState().activeDocumentId;
        const isOpen = open?.editingLayerId === layer.id && open.documentId === documentId;
        if (isOpen) {
          // The editor may hold newer text than the layer
          setActiveLayerId(layer.id);
          return true;
        }
        finishOpenText();
        const td = layer.textData;
        const normalized = normalizeTextLayerForEditing(
          td,
          useToolStore.getState().textSettings.tateChuYoko
        );
        const original = { x: td.x, y: td.y, settings: normalized };
        openTextSession({ ...original, editingLayerId: layer.id, documentId, original }, () => {
          setActiveLayerId(layer.id);
          toolStoreActions.updateTextSettings(extractPersistableTextStyle(normalized));
        });
        return true;
      }
      return false;
    },
    [finishOpenText, openTextSession, setActiveLayerId, showToast]
  );

  useEffect(() => {
    let prevTool = useToolStore.getState().tool;
    let prevTextSettings = useToolStore.getState().textSettings;
    const unsub = useToolStore.subscribe(() => {
      const state = useToolStore.getState();
      const curTool = state.tool;
      if (prevTool === 'pipette' && curTool !== 'pipette' && isPipetteSamplingRef.current) {
        isPipetteSamplingRef.current = false;
        activePipettePointerIdRef.current = null;
        eyedropperSeqRef.current += 1;
        eyedropperPendingRef.current = null;
        if (eyedropperRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(eyedropperRafRef.current);
          eyedropperRafRef.current = null;
        }
        dispatchEyedropperLoupe({
          active: false,
          x: 0,
          y: 0,
          sampledColor: state.primaryColor,
          currentColor: eyedropperInitialColorRef.current,
        });
      }
      if (prevTool === 'liquify' && curTool !== 'liquify') {
        liquifyPendingStepRef.current = null;
      }
      if (prevTool === 'liquify' && curTool !== 'liquify' && isLiquifyingRef.current) {
        isLiquifyingRef.current = false;
        if (liquifyRafIdRef.current) {
          cancelAnimationFrame(liquifyRafIdRef.current);
          liquifyRafIdRef.current = null;
        }
        liquifyChainRef.current = liquifyChainRef.current
          .then(() => nativeLiquifyCancel())
          .catch(() => {});
      }
      const isToolChange = prevTool !== curTool;
      // Before the commit, which changes the store and so runs this listener again
      prevTool = curTool;
      if (isToolChange && curTool !== 'text' && curTool !== 'object') {
        if (textDragRef.current) {
          textDragRef.current = null;
          setTextDragPreview(null);
        }
        finishOpenText();
      }

      if (state.textSettings !== prevTextSettings) {
        prevTextSettings = state.textSettings;
        if (textSessionRef.current) {
          const syncedStyle = extractPersistableTextStyle(state.textSettings);
          setTextSession((prev) => {
            if (!prev) return null;
            const cur = prev.settings;
            let changed = false;
            for (const key of Object.keys(syncedStyle) as Array<keyof TextSettings>) {
              if (cur[key] !== syncedStyle[key]) {
                changed = true;
                break;
              }
            }
            return changed ? { ...prev, settings: { ...cur, ...syncedStyle } } : prev;
          });
        }
      }
    });
    return () => {
      unsub();
      if (eyedropperRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(eyedropperRafRef.current);
        eyedropperRafRef.current = null;
      }
      eyedropperPendingRef.current = null;
      if (isPipetteSamplingRef.current) {
        isPipetteSamplingRef.current = false;
        activePipettePointerIdRef.current = null;
        eyedropperSeqRef.current += 1;
        dispatchEyedropperLoupe({
          active: false,
          x: 0,
          y: 0,
          sampledColor: useToolStore.getState().primaryColor,
          currentColor: eyedropperInitialColorRef.current,
        });
      }
      if (liquifyRafIdRef.current) {
        cancelAnimationFrame(liquifyRafIdRef.current);
        liquifyRafIdRef.current = null;
      }
      liquifyPendingStepRef.current = null;
      if (isLiquifyingRef.current) {
        isLiquifyingRef.current = false;
        liquifyChainRef.current = liquifyChainRef.current
          .then(() => nativeLiquifyCancel())
          .catch(() => {});
      }
    };
  }, [finishOpenText]);

  // Track live loupe visibility across BOTH pipette tool & modifier/long-press eyedropper (#24.3)
  // so stale in-flight `!commit` nativePickColor IPCs never re-open a dismissed loupe.
  const loupeActiveRef = useRef<boolean>(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleLoupeEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
      loupeActiveRef.current = Boolean(detail?.active);
    };
    const handleEyedropperOptionsChange = (ev: Event) => {
      const detail = (ev as CustomEvent<Partial<EyedropperSampleOptions>>).detail;
      if (detail && typeof detail === 'object') {
        applyEyedropperOptions(detail, true);
      } else {
        lastEyedropperStorageRaw = undefined;
        getEyedropperOptions();
      }
    };
    const handleStorageChange = (ev: StorageEvent) => {
      if (ev.key === EYEDROPPER_OPTIONS_STORAGE_KEY) {
        lastEyedropperStorageRaw = undefined;
        getEyedropperOptions();
      }
    };
    window.addEventListener(EYEDROPPER_LOUPE_EVENT, handleLoupeEvent);
    window.addEventListener(EYEDROPPER_OPTIONS_CHANGE_EVENT, handleEyedropperOptionsChange);
    window.addEventListener('ink:eyedropper-options-changed', handleEyedropperOptionsChange);
    window.addEventListener('storage', handleStorageChange);
    return () => {
      window.removeEventListener(EYEDROPPER_LOUPE_EVENT, handleLoupeEvent);
      window.removeEventListener(EYEDROPPER_OPTIONS_CHANGE_EVENT, handleEyedropperOptionsChange);
      window.removeEventListener('ink:eyedropper-options-changed', handleEyedropperOptionsChange);
      window.removeEventListener('storage', handleStorageChange);
      loupeActiveRef.current = false;
    };
  }, []);

  // Sequenced, rAF-throttled native Rust Eyedropper / Pipette with layer-scope & averaging support (#5.8)
  const executeSampleColor = useCallback(
    (pt: { x: number; y: number }, commit: boolean, opts?: SampleColorCallOptions) => {
      const reqSeq = ++eyedropperSeqRef.current;
      const docId = documentStore.getActiveDocumentId();
      const storedOpts = getEyedropperOptions();
      const sampleAllLayers = opts?.sampleAllLayers ?? storedOpts.sampleAllLayers;
      const sampleRadius = opts?.sampleRadius ?? storedOpts.sampleRadius;
      const targetLayerId = sampleAllLayers ? null : activeLayerIdRef.current || null;
      const compareColor = opts?.currentColor ?? eyedropperInitialColorRef.current;

      void nativePickColor({
        x: Math.floor(pt.x),
        y: Math.floor(pt.y),
        sampleAllLayers,
        layerId: targetLayerId,
        sampleRadius,
        docId,
      })
        .then((picked) => {
          // Latest-wins monotonic guard: discard out-of-order / post-dismissal IPC responses
          if (reqSeq !== eyedropperSeqRef.current) return;
          if (picked?.hex) {
            if (commit || loupeActiveRef.current) {
              toolStoreActions.setPrimaryColor(picked.hex, commit, colorMode);
            }
            if (
              !commit &&
              loupeActiveRef.current &&
              typeof opts?.clientX === 'number' &&
              typeof opts?.clientY === 'number'
            ) {
              dispatchEyedropperLoupe({
                active: true,
                x: opts.clientX,
                y: opts.clientY,
                sampledColor: picked.hex,
                currentColor: compareColor,
              });
            }
          }
        })
        .catch(() => {});
    },
    [colorMode]
  );

  const handleSampleColor = useCallback(
    (pt: { x: number; y: number }, commit = true, opts?: SampleColorCallOptions) => {
      if (commit || opts?.immediate || typeof requestAnimationFrame !== 'function') {
        if (eyedropperRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(eyedropperRafRef.current);
          eyedropperRafRef.current = null;
        }
        eyedropperPendingRef.current = null;
        executeSampleColor(pt, commit, opts);
        return;
      }

      eyedropperPendingRef.current = { pt, commit: false, opts };
      if (eyedropperRafRef.current === null) {
        eyedropperRafRef.current = requestAnimationFrame(() => {
          eyedropperRafRef.current = null;
          const pending = eyedropperPendingRef.current;
          eyedropperPendingRef.current = null;
          if (pending) {
            executeSampleColor(pending.pt, pending.commit, pending.opts);
          }
        });
      }
    },
    [executeSampleColor]
  );

  const handleConfirmText = useCallback(() => {
    commitTextSession(textSessionRef.current);
    setTextSession(null);
  }, [commitTextSession]);

  const handleCancelText = useCallback(() => {
    setTextSession(null);
  }, []);

  const handleDeleteText = useCallback(() => {
    const editingId = textSessionRef.current?.editingLayerId;
    if (editingId && deleteLayer) {
      deleteLayer(editingId);
    }
    setTextSession(null);
  }, [deleteLayer]);

  const liquifyInFlightRef = useRef(false);
  const liquifyPendingStepRef = useRef<{
    from: { x: number; y: number };
    to: { x: number; y: number };
    pressure: number;
  } | null>(null);
  const dragPreviewRafRef = useRef<number | null>(null);
  const pendingDragPreviewFlushRef = useRef<(() => void) | null>(null);

  const scheduleDragPreviewFlush = useCallback((fn: () => void) => {
    if (typeof requestAnimationFrame === 'undefined') {
      pendingDragPreviewFlushRef.current = null;
      fn();
      return;
    }
    // Leading-edge + trailing rAF coalescing: zero 1-frame latency on first move,
    // at most 1 React update per display frame during 120-240Hz pointer bursts.
    if (dragPreviewRafRef.current === null) {
      pendingDragPreviewFlushRef.current = null;
      fn();
      dragPreviewRafRef.current = requestAnimationFrame(() => {
        dragPreviewRafRef.current = null;
        const trailing = pendingDragPreviewFlushRef.current;
        pendingDragPreviewFlushRef.current = null;
        trailing?.();
      });
    } else {
      pendingDragPreviewFlushRef.current = fn;
    }
  }, []);

  const cancelScheduledDragPreview = useCallback(() => {
    if (dragPreviewRafRef.current !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(dragPreviewRafRef.current);
      dragPreviewRafRef.current = null;
    }
    pendingDragPreviewFlushRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      cancelScheduledDragPreview();
    };
  }, [cancelScheduledDragPreview]);

  /** Appends one liquify step to the serialized IPC chain (runs strictly before any later
   * commit/cancel that is chained after it). */
  const chainLiquifyStep = useCallback(
    (step: { from: { x: number; y: number }; to: { x: number; y: number }; pressure: number }) => {
      const ls = useToolStore.getState().liquifySettings;
      return (liquifyChainRef.current = liquifyChainRef.current.then(() =>
        liquifyBlockedRef.current
          ? null
          : nativeLiquifyStepGpu({
              fromX: step.from.x,
              fromY: step.from.y,
              toX: step.to.x,
              toY: step.to.y,
              pressure: Math.max(0.05, Math.min(1, step.pressure || 1.0)),
              settings: {
                mode: ls.mode,
                size: ls.size,
                strength: Math.max(0.01, Math.min(1, ls.strength / 100)),
                hardness: Math.max(0, Math.min(1, ls.hardness / 100)),
                usePressure: Boolean(ls.usePressure),
                multiLayer: resolveLiquifyTarget(ls) !== 'current',
              },
            })
      ).catch((err) => console.warn('[Liquify] nativeLiquifyStepGpu failed:', err)));
    },
    []
  );

  const pumpLiquifyQueue = useCallback(() => {
    if (liquifyInFlightRef.current) return;
    const step = liquifyPendingStepRef.current;
    if (!step) return;
    liquifyPendingStepRef.current = null;
    liquifyInFlightRef.current = true;
    void chainLiquifyStep(step).finally(() => {
      liquifyInFlightRef.current = false;
      if (isLiquifyingRef.current && liquifyPendingStepRef.current) {
        pumpLiquifyQueue();
      }
    });
  }, [chainLiquifyStep]);

  /** Pointer-up / tool-switch: hand any coalesced pending step straight to the chain (even while
   * a step is in flight, which `pumpLiquifyQueue` would skip) and clear the queue so the next
   * Liquify stroke never starts with a stale segment from the end of this one. */
  const drainLiquifyQueue = useCallback(
    (apply: boolean) => {
      const step = liquifyPendingStepRef.current;
      liquifyPendingStepRef.current = null;
      if (apply && step) {
        void chainLiquifyStep(step);
      }
    },
    [chainLiquifyStep]
  );

  const queueLiquifyStep = useCallback(
    (from: { x: number; y: number }, to: { x: number; y: number }, pressure: number) => {
      const existing = liquifyPendingStepRef.current;
      if (existing) {
        existing.to = to;
        existing.pressure = pressure;
      } else {
        liquifyPendingStepRef.current = { from, to, pressure };
      }
      pumpLiquifyQueue();
    },
    [pumpLiquifyQueue]
  );

  const startLiquifyLoop = useCallback(() => {
    if (liquifyRafIdRef.current) cancelAnimationFrame(liquifyRafIdRef.current);
    const tick = () => {
      if (!isLiquifyingRef.current || !liquifyLastPointerPosRef.current) {
        liquifyRafIdRef.current = null;
        return;
      }
      // Never stack unbounded rAF steps behind slow GPU IPC: only enqueue when idle
      if (!liquifyInFlightRef.current && !liquifyPendingStepRef.current) {
        const { pt, pressure } = liquifyLastPointerPosRef.current;
        queueLiquifyStep(pt, pt, pressure);
      }
      liquifyRafIdRef.current = requestAnimationFrame(tick);
    };
    liquifyRafIdRef.current = requestAnimationFrame(tick);
  }, [queueLiquifyStep]);

  const handleShapeFillPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, pt: { x: number; y: number }): boolean => {
      const {
        tool,
        primaryColor,
        fillSettings,
        liquifySettings,
        shapeSettings,
      } = useToolStore.getState();

      if (tool === 'pipette') {
        e.preventDefault();
        try {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        activePipettePointerIdRef.current = e.pointerId;
        isPipetteSamplingRef.current = true;
        eyedropperInitialColorRef.current = primaryColor;
        dispatchEyedropperLoupe({
          active: true,
          x: e.clientX,
          y: e.clientY,
          sampledColor: primaryColor,
          currentColor: primaryColor,
        });
        handleSampleColor(pt, false, {
          clientX: e.clientX,
          clientY: e.clientY,
          immediate: true,
          currentColor: primaryColor,
        });
        return true;
      }

      if (tool === 'shape') {
        e.preventDefault();
        if (
          !activeLayer ||
          activeLayer.type !== 'raster' ||
          activeLayer.locked ||
          !isLayerEffectivelyVisible(activeLayer)
        ) {
          showToast?.(t('Select an unlocked, visible raster layer to draw shapes'));
          return true;
        }
        if (!guardCollabEdit(activeLayerId)) return true;
        try {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        shapeDragRef.current = {
          start: pt,
          end: pt,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          spaceHeld: false,
        };
        setShapeDragPreview({
          start: pt,
          end: pt,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          settings: shapeSettings,
        });
        return true;
      }

      if (tool === 'liquify') {
        e.preventDefault();
        const liquifyTarget = resolveLiquifyTarget(liquifySettings);
        const resolved = resolveLiquifyTargetLayers(
          liquifyTarget,
          layers,
          activeLayerId,
          selectedLayerIds,
          isLayerEffectivelyVisible
        );
        if (!resolved.ok) {
          showToast?.(
            resolved.reason === 'no-selected-layers'
              ? t('Select one or more unlocked, visible raster layers to use Liquify')
              : t('Select an unlocked, visible raster layer to use Liquify')
          );
          return true;
        }
        if (liquifyTarget === 'visible') {
          const hasAnyEditableVisible = layers.some(
            (l) =>
              l.type === 'raster' &&
              !l.locked &&
              !isBackgroundLayerId(l.id) &&
              isLayerEffectivelyVisible(l)
          );
          if (!hasAnyEditableVisible) {
            showToast?.(t('Select one or more unlocked, visible raster layers to use Liquify'));
            return true;
          }
        }
        const isMulti = resolved.multiLayer;
        const targetIds = resolved.layerIds;
        // Collab: every layer Liquify will rewrite must be editable by this peer.
        const liquifyGuardIds =
          targetIds && targetIds.length > 0
            ? targetIds
            : layers
                .filter(
                  (l) =>
                    hasTileBackedLayer(l) &&
                    !l.locked &&
                    !isBackgroundLayerId(l.id) &&
                    isLayerEffectivelyVisible(l)
                )
                .map((l) => l.id);
        if (!guardCollabEdit(liquifyGuardIds.length > 0 ? liquifyGuardIds : activeLayerId)) {
          return true;
        }
        flushPendingHistoryTasks?.();

        liquifyPendingStepRef.current = null;
        isLiquifyingRef.current = true;
        prevLiquifyPointRef.current = pt;
        liquifyLastPointerPosRef.current = { pt, pressure: e.pressure || 1.0 };

        try {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }

        liquifyBlockedRef.current = false;
        liquifyChainRef.current = liquifyChainRef.current
          .then(() => nativeLiquifyBegin(isMulti, targetIds))
          .catch((err) => {
            if (!isCpuCompatibilityModeError(err)) return;
            // The canvas runs on the CPU renderer: say so instead of silently doing nothing.
            liquifyBlockedRef.current = true;
            isLiquifyingRef.current = false;
            liquifyPendingStepRef.current = null;
            if (liquifyRafIdRef.current) {
              cancelAnimationFrame(liquifyRafIdRef.current);
              liquifyRafIdRef.current = null;
            }
            showToast?.(liquifyNeedsGpuMessage());
          });

        const mode = liquifySettings.mode;
        if (
          mode === 'expand' ||
          mode === 'pinch' ||
          mode === 'twirl-cw' ||
          mode === 'twirl-ccw' ||
          mode === 'reconstruct'
        ) {
          queueLiquifyStep(pt, pt, e.pressure || 1.0);
          startLiquifyLoop();
        }
        return true;
      }

      if (tool === 'fill' || tool === 'easy-fill') {
        e.preventDefault();
        if (selection?.floating) {
          onCommitFloatingSelection?.();
        }
        if (!activeLayerId || !activeLayer) {
          showToast?.(t('Select a raster layer to use the Fill tool'));
          return true;
        }
        if (activeLayer.type === 'frame-folder') {
          showToast?.(t('Select a child layer inside the Frame Border Folder to fill'));
          return true;
        }
        if (activeLayer.type !== 'raster') {
          showToast?.(t('Select a raster layer to use the Fill tool'));
          return true;
        }
        if (activeLayer.locked) {
          showToast?.(t('Active layer is locked'));
          return true;
        }
        if (!isLayerEffectivelyVisible(activeLayer)) {
          showToast?.(t('Active layer is hidden'));
          return true;
        }
        if (!guardCollabEdit(activeLayerId)) return true;

        const dragMode = resolveDragFillMode(tool, fillSettings);
        if (dragMode) {
          const isTransparentInk = useToolStore.getState().isTransparentColor;
          const isEraseMode = dragMode === 'lasso-erase' || isTransparentInk;
          const isBg = activeLayerId === 'layer-bg' || activeLayerId.startsWith('layer-bg');
          if (dragMode === 'paint-unfilled' && isTransparentInk && !isBg) {
            showToast?.(t('Switch off Transparent Ink (C) to paint unfilled areas'));
            return true;
          }
          try {
            (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId);
          } catch {
            // Ignore
          }
          activeSmartFillModeRef.current = dragMode;
          lassoFillPointsRef.current = [pt];
          lassoFillLayerOpacityRef.current = activeLayer.opacity;
          setLassoFillPreview({
            points: [pt],
            color: primaryColor,
            opacity: lassoPreviewOpacity(fillSettings.opacity, activeLayer.opacity, isEraseMode),
            isTransparentInk: isEraseMode,
            mode: dragMode,
            brushSize: usesFillBrush(tool, fillSettings)
              ? resolveFillBrushSize(fillSettings)
              : undefined,
          });
          if (dragMode === 'easy-fill') beginFillAreaPreview(activeLayer);
          return true;
        }

        const px = Math.floor(pt.x);
        const py = Math.floor(pt.y);
        if (px < 0 || px >= dimensions.width || py < 0 || py >= dimensions.height) return true;

        flushPendingHistoryTasks?.();
        const docId = documentStore.getActiveDocumentId();
        const isTransparentInk = useToolStore.getState().isTransparentColor;
        const targetLayerId = activeLayerId;

        void nativeFloodFillDoc(
          {
            x: px,
            y: py,
            color: isTransparentInk ? '#00000000' : primaryColor,
            tolerance: fillSettings.tolerance ?? 32,
            closeGap: fillSettings.closeGap ?? 0,
            areaScale: fillSettings.areaScale ?? 0,
            antiAlias: fillSettings.antiAlias ?? true,
            opacity: Math.max(0, Math.min(1, fillSettings.opacity ?? 1)),
            referMode: mapFillReferMode(fillSettings.method),
            layerId: targetLayerId,
          },
          docId
        )
          .then((fillRes) => {
            if (fillRes?.modified) {
              updateLayerThumbnail(targetLayerId, true);
            }
          })
          .catch((err) => {
            console.warn('Native flood fill failed:', err);
            showToast?.(t('Fill failed'));
          });
        return true;
      }

      if (tool === 'frame') {
        e.preventDefault();
        try {
          (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
        const mode = useToolStore.getState().frameSettings.mode ?? 'create';
        // Edit mode is handled by useFrameEditTool
        if (mode === 'edit') return true;
        frameStartRef.current = pt;
        frameRawEndRef.current = pt;
        frameShiftRef.current = e.shiftKey;
        setFrameDragPreview({ mode, start: pt, end: pt });
        return true;
      }

      if (tool === 'object') {
        e.preventDefault();
        const hit = hitTestEditableVectorLayer(layers, pt, isLayerEffectivelyVisible);
        if (hit) {
          openLayerForEditing(hit);
        } else {
          showToast?.(t('Click a Text layer to edit'));
        }
        return true;
      }

      if (tool === 'text') {
        e.preventDefault();
        const existingSession = textSessionRef.current;
        const hitText = hitTestEditableVectorLayer(layers, pt, isLayerEffectivelyVisible, 'text');
        if (existingSession) {
          const hadText = Boolean(existingSession.settings.text.trim());
          commitTextSession(existingSession);
          textSessionRef.current = null;
          setTextSession(null);
          if (hitText && hitText.id !== existingSession.editingLayerId && openLayerForEditing(hitText)) {
            return true;
          }
          if (hadText) return true;
        } else if (hitText && openLayerForEditing(hitText)) {
          return true;
        }

        try {
          (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
        textDragRef.current = { start: pt, end: pt };
        setTextDragPreview(null);
        return true;
      }

      return false;
    },
    [
      handleSampleColor,
      activeLayer,
      activeLayerId,
      selectedLayerIds,
      isLayerEffectivelyVisible,
      flushPendingHistoryTasks,
      selection,
      onCommitFloatingSelection,
      dimensions,
      queueLiquifyStep,
      startLiquifyLoop,
      layers,
      updateLayerThumbnail,
      openLayerForEditing,
      commitTextSession,
      showToast,
    ]
  );

  const handleShapeFillPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>, coalescedEvents?: PointerEvent[]): boolean => {
      const { tool, fillSettings } = useToolStore.getState();

      if (tool === 'pipette') {
        if (
          isPipetteSamplingRef.current &&
          (activePipettePointerIdRef.current === null ||
            activePipettePointerIdRef.current === e.pointerId)
        ) {
          const curPrimary = useToolStore.getState().primaryColor;
          dispatchEyedropperLoupe({
            active: true,
            x: e.clientX,
            y: e.clientY,
            sampledColor: curPrimary,
            currentColor: eyedropperInitialColorRef.current,
          });
          handleSampleColor(getCanvasCoords(e), false, {
            clientX: e.clientX,
            clientY: e.clientY,
            currentColor: eyedropperInitialColorRef.current,
          });
        }
        return true;
      }

      if (tool === 'shape') {
        if (!shapeDragRef.current) return true;
        const pt = getCanvasCoords(e);
        if (shapeDragRef.current.spaceHeld) {
          const dx = pt.x - shapeDragRef.current.end.x;
          const dy = pt.y - shapeDragRef.current.end.y;
          shapeDragRef.current.start = {
            x: shapeDragRef.current.start.x + dx,
            y: shapeDragRef.current.start.y + dy,
          };
        }
        shapeDragRef.current.end = pt;
        shapeDragRef.current.shiftKey = e.shiftKey;
        shapeDragRef.current.altKey = e.altKey;
        scheduleDragPreviewFlush(() => {
          if (!shapeDragRef.current) return;
          const preview: ShapeDragPreview = {
            start: { ...shapeDragRef.current.start },
            end: { ...shapeDragRef.current.end },
            shiftKey: shapeDragRef.current.shiftKey,
            altKey: shapeDragRef.current.altKey,
            settings: useToolStore.getState().shapeSettings,
          };
          setShapeDragPreview(preview);
          pushLiveShapePreview(preview);
        });
        return true;
      }

      if (tool === 'liquify') {
        if (!isLiquifyingRef.current) return true;
        const pt = getCanvasCoords(e);
        const pressure = e.pressure || 1.0;
        liquifyLastPointerPosRef.current = { pt, pressure };
        const prev = prevLiquifyPointRef.current || pt;
        prevLiquifyPointRef.current = pt;
        queueLiquifyStep(prev, pt, pressure);
        return true;
      }

      if (tool === 'frame' && frameStartRef.current) {
        const mode = useToolStore.getState().frameSettings.mode ?? 'create';
        if (mode === 'edit') return true;
        const rawEnd = getCanvasCoords(e);
        frameRawEndRef.current = rawEnd;
        frameShiftRef.current = e.shiftKey;
        scheduleDragPreviewFlush(() => {
          const start = frameStartRef.current;
          if (!start) return;
          const end =
            mode === 'divide' && frameShiftRef.current
              ? constrainCutLineEnd(start, rawEnd)
              : rawEnd;
          setFrameDragPreview({ mode, start, end });
        });
        return true;
      }

      if (tool === 'text' && textDragRef.current) {
        const pt = getCanvasCoords(e);
        textDragRef.current.end = pt;
        const dist = Math.hypot(
          pt.x - textDragRef.current.start.x,
          pt.y - textDragRef.current.start.y
        );
        if (dist >= 12) {
          scheduleDragPreviewFlush(() => {
            if (!textDragRef.current) return;
            setTextDragPreview({
              start: { ...textDragRef.current.start },
              end: { ...textDragRef.current.end },
            });
          });
        }
        return true;
      }

      const dragMode = resolveDragFillMode(tool, fillSettings);
      if (dragMode && lassoFillPointsRef.current.length > 0) {
        const pts = lassoFillPointsRef.current;
        const isBrush = usesFillBrush(tool, fillSettings);
        const minSpacing = isBrush ? 1.0 : LASSO_MIN_SPACING_PX;
        const before = pts.length;
        for (const ev of coalescedEvents && coalescedEvents.length > 0 ? coalescedEvents : [e]) {
          const pt = getCanvasCoords(ev);
          const last = pts[pts.length - 1];
          if (Math.hypot(pt.x - last.x, pt.y - last.y) >= minSpacing) pts.push(pt);
        }
        if (pts.length !== before) {
          scheduleDragPreviewFlush(() => {
            const curPts = lassoFillPointsRef.current;
            if (curPts.length === 0) return;
            const ts = useToolStore.getState();
            const isErase = dragMode === 'lasso-erase' || ts.isTransparentColor;
            setLassoFillPreview({
              points: [...curPts],
              color: ts.primaryColor,
              opacity: lassoPreviewOpacity(
                ts.fillSettings.opacity,
                lassoFillLayerOpacityRef.current,
                isErase
              ),
              isTransparentInk: isErase,
              mode: dragMode,
              brushSize: isBrush ? resolveFillBrushSize(ts.fillSettings) : undefined,
            });
            if (dragMode === 'easy-fill') easyFillSessionRef.current?.update();
          });
        }
        return true;
      }

      return false;
    },
    [getCanvasCoords, handleSampleColor, pushLiveShapePreview, queueLiquifyStep, scheduleDragPreviewFlush]
  );

  const handleShapeFillPointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>, pt: { x: number; y: number }): boolean => {
      const {
        tool,
        primaryColor,
        secondaryColor,
        fillSettings,
        frameSettings,
        shapeSettings,
      } = useToolStore.getState();

      const isCancel = e.type === 'pointercancel' || e.type === 'lostpointercapture';

      if (tool === 'pipette') {
        if (
          activePipettePointerIdRef.current !== null &&
          e.pointerId !== activePipettePointerIdRef.current
        ) {
          return true;
        }
        try {
          (e.target as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        activePipettePointerIdRef.current = null;
        if (isPipetteSamplingRef.current) {
          isPipetteSamplingRef.current = false;
          if (isCancel) {
            eyedropperSeqRef.current += 1;
            eyedropperPendingRef.current = null;
            if (eyedropperRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(eyedropperRafRef.current);
              eyedropperRafRef.current = null;
            }
          } else {
            handleSampleColor(pt, true, {
              clientX: e.clientX,
              clientY: e.clientY,
              immediate: true,
              currentColor: eyedropperInitialColorRef.current,
            });
          }
          dispatchEyedropperLoupe({
            active: false,
            x: e.clientX,
            y: e.clientY,
            sampledColor: useToolStore.getState().primaryColor,
            currentColor: eyedropperInitialColorRef.current,
          });
        }
        return true;
      }

      if (tool === 'shape') {
        try {
          (e.target as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        const drag = shapeDragRef.current;
        shapeDragRef.current = null;
        setShapeDragPreview(null);
        if (isCancel || !drag) {
          void nativeClearToolPreview();
          return true;
        }
        if (
          !activeLayer ||
          activeLayer.type !== 'raster' ||
          activeLayer.locked ||
          !isLayerEffectivelyVisible(activeLayer)
        ) {
          void nativeClearToolPreview();
          return true;
        }

        flushPendingHistoryTasks?.();
        const fillColor = resolveShapeFillColor(shapeSettings, primaryColor, secondaryColor);
        const finalPreview: ShapeDragPreview = {
          start: drag.start,
          end: pt,
          shiftKey: e.shiftKey || drag.shiftKey,
          altKey: e.altKey || drag.altKey,
          settings: shapeSettings,
        };
        const docId = documentStore.getActiveDocumentId();
        const targetLayerId = activeLayerId;
        if (!guardCollabEdit(targetLayerId)) {
          void nativeClearToolPreview();
          return true;
        }

        void nativeShapeCommit(
          buildNativeShapeParams(finalPreview, primaryColor, fillColor, targetLayerId),
          docId
        )
          .then((res) => {
            if (res?.modified) {
              updateLayerThumbnail(targetLayerId, true);
            }
          })
          .catch(() => {
            void nativeClearToolPreview();
          });
        return true;
      }

      if (tool === 'liquify') {
        try {
          (e.target as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        if (liquifyRafIdRef.current) {
          cancelAnimationFrame(liquifyRafIdRef.current);
          liquifyRafIdRef.current = null;
        }
        if (isLiquifyingRef.current) {
          drainLiquifyQueue(!isCancel);
          isLiquifyingRef.current = false;
          prevLiquifyPointRef.current = null;
          liquifyLastPointerPosRef.current = null;
          if (isCancel) {
            liquifyChainRef.current = liquifyChainRef.current
              .then(() => nativeLiquifyCancel())
              .catch(() => {});
          } else {
            const docId = documentStore.getActiveDocumentId();
            liquifyChainRef.current = liquifyChainRef.current
              .then(() => nativeLiquifyCommit(docId))
              .then((res) => {
                if (res?.layerIds?.length) {
                  for (const lid of res.layerIds) {
                    updateLayerThumbnail(lid, true);
                  }
                }
              })
              .catch(() => {});
          }
        }
        return true;
      }

      const dragMode = resolveDragFillMode(tool, fillSettings);
      if (dragMode && lassoFillPointsRef.current.length > 0) {
        try {
          (e.currentTarget as HTMLElement)?.releasePointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
        const activeMethod = activeSmartFillModeRef.current ?? dragMode;
        const isBrush = activeMethod === 'paint-unfilled' || activeMethod === 'easy-fill';
        const pts: [number, number][] = lassoFillPointsRef.current.map((p) => [p.x, p.y]);
        lassoFillPointsRef.current = [];
        activeSmartFillModeRef.current = null;
        setLassoFillPreview(null);
        if (isCancel) {
          cancelFillAreaPreview();
          return true;
        }
        if (!isBrush && pts.length < 3) {
          return true;
        }
        flushPendingHistoryTasks?.();
        if (
          !activeLayerId ||
          !activeLayer ||
          activeLayer.type !== 'raster' ||
          activeLayer.locked ||
          !isLayerEffectivelyVisible(activeLayer)
        ) {
          cancelFillAreaPreview();
          return true;
        }

        const docId = documentStore.getActiveDocumentId();
        const isTransparentInk = useToolStore.getState().isTransparentColor;
        const isEraseMode = activeMethod === 'lasso-erase' || isTransparentInk;
        const fillColor = isEraseMode ? '#00000000' : primaryColor;
        const fillOpacity = Math.max(0, Math.min(1, fillSettings.opacity ?? 1));
        const targetLayerId = activeLayerId;
        if (!guardCollabEdit(targetLayerId)) {
          cancelFillAreaPreview();
          return true;
        }

        const opPromise =
          activeMethod === 'easy-fill'
            ? nativeEasyFillDoc(easyFillParams(pts, targetLayerId, useToolStore.getState()), docId)
            : activeMethod === 'enclose-and-fill'
            ? nativeEncloseFillDoc(
                {
                  points: pts,
                  color: fillColor,
                  tolerance: fillSettings.tolerance ?? 32,
                  closeGap: fillSettings.smartCloseGap ?? 10,
                  areaScale: fillSettings.smartAreaScale ?? 1,
                  antiAlias: fillSettings.antiAlias ?? true,
                  opacity: fillOpacity,
                  referMode: mapFillReferMode(fillSettings.smartReferMode ?? 'refer-reference'),
                  encloseTarget: fillSettings.encloseTarget ?? 'all-enclosed',
                  layerId: targetLayerId,
                },
                docId
              )
            : activeMethod === 'paint-unfilled'
              ? nativePaintUnfilledDoc(
                  {
                    points: pts,
                    brushRadius: Math.max(1, Math.min(150, (fillSettings.brushSize ?? 24) * 0.5)),
                    color: fillColor,
                    tolerance: fillSettings.tolerance ?? 32,
                    closeGap: fillSettings.smartCloseGap ?? 10,
                    areaScale: fillSettings.smartAreaScale ?? 1,
                    antiAlias: fillSettings.antiAlias ?? true,
                    opacity: fillOpacity,
                    referMode: mapFillReferMode(fillSettings.smartReferMode ?? 'refer-reference'),
                    layerId: targetLayerId,
                  },
                  docId
                )
              : nativeLassoFillDoc(
                  {
                    points: pts,
                    color: fillColor,
                    opacity: fillOpacity,
                    antiAlias: fillSettings.antiAlias ?? true,
                    layerId: targetLayerId,
                  },
                  docId
                );

        if (activeMethod === 'easy-fill') settleFillAreaPreview(opPromise);

        void opPromise
          .then((res) => {
            if (res?.modified) {
              updateLayerThumbnail(targetLayerId, true);
            } else if (activeMethod === 'enclose-and-fill') {
              showToast?.(
                t('No closed outline found — try increasing Close Gap or check Reference Layer')
              );
            }
          })
          .catch((err) => {
            if (activeMethod !== 'easy-fill') return;
            console.warn('Easy fill failed:', err);
            showToast?.(t('Fill failed'));
          });
        return true;
      }

      if (tool === 'frame' && frameStartRef.current) {
        try {
          if ((e.currentTarget as HTMLElement)?.hasPointerCapture?.(e.pointerId)) {
            (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
          }
        } catch {
          // Ignore
        }
        const s = frameStartRef.current;
        frameStartRef.current = null;
        setFrameDragPreview(null);
        if (isCancel) {
          return true;
        }
        const mode = frameSettings.mode ?? 'create';
        const dpi = dimensions.dpi ?? 600;

        if (mode === 'divide') {
          if (Math.hypot(pt.x - s.x, pt.y - s.y) < 8) return true;
          const cutEnd = e.shiftKey ? constrainCutLineEnd(s, pt) : pt;
          const isCrossed = (l: LayerItem) =>
            (l.comicFrames || []).some((f) => doesCutSegmentCrossFrame(f, s, cutEnd));
          let targetFolder: LayerItem | undefined;
          if (activeLayer?.type === 'frame-folder') {
            targetFolder = activeLayer;
          } else if (activeLayer?.parentId) {
            const parent = layers.find((l) => l.id === activeLayer.parentId);
            if (parent?.type === 'frame-folder') targetFolder = parent;
          }
          // The active folder wins, unless the line was drawn across another one
          if (!targetFolder || !isCrossed(targetFolder)) {
            targetFolder =
              layers.find(
                (l) => l.type === 'frame-folder' && isLayerEffectivelyVisible(l) && isCrossed(l)
              ) ?? targetFolder;
          }
          if (!targetFolder) {
            showToast?.(t('No Frame Border Folder intersected by cut line'));
            return true;
          }
          const divideMode = frameSettings.divideMode ?? 'split-folders';
          const divideLabel =
            divideMode === 'split-folders' ? t('Divide Frame Folder') : t('Divide Frame Border');
          flushPendingHistoryTasks?.();
          const res = divideFrameFolder(
            targetFolder.id,
            s,
            cutEnd,
            dpi,
            divideMode,
            divideLabel,
            {
              verticalPx: mmToPixels(
                frameSettings.gutterVerticalMm ?? MANGA_GUTTER_VERTICAL_MM,
                dpi
              ),
              horizontalPx: mmToPixels(
                frameSettings.gutterHorizontalMm ?? MANGA_GUTTER_HORIZONTAL_MM,
                dpi
              ),
            }
          );
          if (res.divided) {
            pushHistoryStep(
              'frame',
              divideLabel,
              null,
              null,
              targetFolder.id,
              undefined,
              res.tileDeltas,
              undefined,
              undefined,
              undefined,
              undefined,
              res.layerTreeDelta
            );
            showToast?.(
              divideMode === 'split-folders'
                ? t('Frame split into 2 Frame Folders')
                : t('Frame divided with manga gutter')
            );
          } else {
            showToast?.(t('Cut line must cross completely through a frame border'));
          }
          return true;
        }

        const minX = Math.floor(Math.min(s.x, pt.x));
        const minY = Math.floor(Math.min(s.y, pt.y));
        const maxX = Math.ceil(Math.max(s.x, pt.x));
        const maxY = Math.ceil(Math.max(s.y, pt.y));
        const w = maxX - minX;
        const h = maxY - minY;
        const overlapsCanvas =
          maxX > 0 && maxY > 0 && minX < dimensions.width && minY < dimensions.height;

        if (w >= 8 && h >= 8 && overlapsCanvas) {
          flushPendingHistoryTasks?.();
          const rectFrame = createRectFrame('', minX, minY, w, h, {
            dpi,
            borderWidth: frameSettings.thickness || 4,
            gutterVerticalPx: mmToPixels(
              frameSettings.gutterVerticalMm ?? MANGA_GUTTER_VERTICAL_MM,
              dpi
            ),
            gutterHorizontalPx: mmToPixels(
              frameSettings.gutterHorizontalMm ?? MANGA_GUTTER_HORIZONTAL_MM,
              dpi
            ),
            fillBackground: frameSettings.fillBackground,
            fillColor: frameSettings.fillColor || '#ffffff',
            strokeColor: frameSettings.strokeColor || primaryColor || '#000000',
          });
          const { folder, layerTreeDelta } = createFrameFolder(
            [rectFrame],
            undefined,
            true,
            t('Create Frame Folder')
          );
          pushHistoryStep(
            'frame',
            t('Create Frame Folder'),
            null,
            null,
            folder.id,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            layerTreeDelta
          );
          showToast?.(t('Created Frame Border Folder (child layers auto-clip)'));
        }
        return true;
      }

      if (tool === 'text' && textDragRef.current) {
        try {
          if ((e.currentTarget as HTMLElement)?.hasPointerCapture?.(e.pointerId)) {
            (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
          }
        } catch {
          // Ignore
        }
        const drag = textDragRef.current;
        textDragRef.current = null;
        setTextDragPreview(null);
        if (isCancel) {
          return true;
        }

        const latestTextSettings = useToolStore.getState().textSettings;
        const dragW = Math.abs(pt.x - drag.start.x);
        const dragH = Math.abs(pt.y - drag.start.y);
        const isBoxDrag = dragW >= 36 && Math.hypot(dragW, dragH) >= 36;
        const originX = isBoxDrag ? Math.min(drag.start.x, pt.x) : drag.start.x;
        const originY = isBoxDrag ? Math.min(drag.start.y, pt.y) : drag.start.y;
        const maxWidth = isBoxDrag ? Math.round(dragW) : null;

        openTextSession({
          x: Math.round(originX),
          y: Math.round(originY),
          editingLayerId: null,
          documentId: useDocumentStore.getState().activeDocumentId,
          settings: normalizeTextSettings({
            ...latestTextSettings,
            text: '',
            maxWidth,
          }),
        });
        return true;
      }

      return false;
    },
    [
      handleSampleColor,
      activeLayerId,
      activeLayer,
      layers,
      isLayerEffectivelyVisible,
      pushHistoryStep,
      updateLayerThumbnail,
      flushPendingHistoryTasks,
      dimensions,
      createFrameFolder,
      divideFrameFolder,
      showToast,
      drainLiquifyQueue,
      openTextSession,
    ]
  );

  return {
    textSession,
    setTextSession,
    textDragPreview,
    frameDragPreview,
    shapeDragPreview,
    lassoFillPreview,
    fillAreaPreview,
    openLayerForEditing,
    isPipetteSamplingRef,
    handleSampleColor,
    handleConfirmText,
    finishOpenText,
    handleCancelText,
    handleDeleteText,
    handleShapeFillPointerDown,
    handleShapeFillPointerMove,
    handleShapeFillPointerUp,
  };
}
