import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  Trash2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ArrowLeft,
  ArrowRight,
  Minus,
  Move,
  Shapes,
  Plus,
  GripVertical,
  BoxSelect,
  Music,
  Video,
  X,
} from 'lucide-react';
import {
  AnimationAudioClip,
  AnimationCamera,
  AnimationTimeline as TimelineData,
  LayerItem,
  LayerMotion,
  LayerSymbol,
  AnimationExportFormat,
} from '../types/editor';
import {
  interactiveToolBridge,
  selectLayerMotion,
  useAnimationCameraStore,
  useDocumentStore,
  useLayerMotionStore,
  useToolStore,
  useUiStore,
  uiStoreActions,
} from '../stores';
import {
  AnimationCelInsertMode,
  AnimationCelSpan,
  BatchCelDurationResult,
  MAX_ANIMATION_FRAMES,
  adjustCelSpansDuration,
  getCelInsertAvailability,
  getCelSpans,
  getCelSpanAtFrame,
  getCelSpansInFrameRange,
  moveCelSpan,
  nudgeCelSpan,
  setCelSpanDuration,
  setCelSpansDuration,
  hasDefaultCelName,
  getAnimationExportSize,
  exportAnimationToGif,
  exportAnimationToApng,
  exportAnimationToVideo,
  exportAnimationToMov,
  exportAnimationToPngZip,
  saveAnimationBlob,
  type AnimationExportOptions,
} from '../utils/animationEngine';
import { getVideoExportSupport } from '../utils/videoEncoder';
import { MAX_AUDIO_CLIPS, getFramesForAudioClip } from '../utils/animationAudioClips';
import { createAnimationCamera, getActiveCamera } from '../utils/animationCamera';
import { removeKey } from '../utils/animationKeys';
import {
  MAX_LAYER_MOTIONS,
  createLayerMotion,
  getCarrierLayerIds,
  getShownMotions,
  replaceMotion,
} from '../utils/layerMotion';
import {
  getKeyedDrawing,
  getLayerOnFrame,
  getShownDrawing,
  getShownSymbols,
  getSymbolDrawings,
  getSymbolOfLayer,
  isInSymbol,
  replaceSymbol,
  setDrawingKey,
  type SymbolAction,
} from '../utils/layerSymbols';
import { SHUTTER_ANGLES, type MotionBlurStrength } from '../utils/motionBlur';
import { getNativeLayerContentBounds } from '../utils/nativeEngineBridge';
import {
  AUDIO_FILE_ACCEPT,
  importAudioFile,
  isAudible,
  renderAudioMix,
  scrubAudio,
  useAudioSources,
} from '../services/animationAudio';
import { MAX_CEL_TRACKS, getCelTrackRows, selectCelTrack } from '../utils/animationTracks';
import { CelTrackHeader, CelTrackRow } from './AnimationCelTracks';
import { useTimelineZoom } from '../hooks/useTimelineZoom';
import { useTimelinePlayback } from '../hooks/useTimelinePlayback';
import type { CanvasNavigationHandle } from '../hooks/useCanvasNavigation';
import { CameraControls, CameraTrackHeader } from './AnimationCameraTrack';
import { KeyTrackRow, trackSelectCls } from './AnimationKeyTrack';
import {
  LayerTrackHeaders,
  LayerTrackRows,
  MotionControls,
  getLayerTracks,
  type LayerTrack,
} from './AnimationLayerTracks';
import { SymbolControls } from './AnimationSymbolControls';
import { CameraLookThrough } from './CameraLookThrough';
import {
  AUDIO_ROW_HEIGHT,
  AudioClipControls,
  AudioTrackHeaders,
  AudioTrackRows,
} from './AnimationAudioTracks';
import { notifyOccludersDirty } from './focus/focusHudUtils';
import { isImeComposing, useI18n } from '../i18n';
import {
  displayLayerName,
  getFolderDescendantIds,
  isBackgroundLayerId,
} from '../hooks/layerManager/layerTreeOps';

interface TimelineDragPreview {
  mode: 'move' | 'resize' | 'batch-resize';
  layerId: string;
  activeStartFrame: number;
  previewTimeline: TimelineData;
  previewSelectedStarts?: number[];
  batchDelta?: number;
}

interface CelActionsMenuState {
  targetFrame: number;
  anchor: 'header' | 'context';
  left?: number;
}

interface CelRenameState {
  layerId: string;
  currentName: string;
  left: number;
}

const CEL_MENU_WIDTH = 224;
/** Ruler and cel track, px */
const CEL_AREA_HEIGHT = 62;
/** Horizontal scrollbar under the last visible row, px */
const SCROLLBAR_HEIGHT = 10;
/** Rows of the camera, layers and sounds; more of them scroll */
const MAX_VISIBLE_ROWS = 6;
const MOTION_BLUR_LABELS: Array<[MotionBlurStrength, string]> = [
  ['off', 'Off'],
  ['light', 'Light'],
  ['normal', 'Normal'],
  ['strong', 'Strong'],
];
const NO_AUDIO: readonly AnimationAudioClip[] = [];
const NO_LAYERS: ReadonlySet<string> = new Set();

/** Whether a key belongs to a text field, a text that opens or a dialog rather than to the selected track */
function isKeyTaken(e: KeyboardEvent): boolean {
  const target = e.target as HTMLElement | null;
  return Boolean(
    isImeComposing(e) ||
      interactiveToolBridge.cancelTextOpening ||
      (target instanceof HTMLInputElement && target.type !== 'range') ||
      target instanceof HTMLTextAreaElement ||
      target?.isContentEditable ||
      document.querySelector('[role="dialog"]')
  );
}

/** Ruler labels are at least this far apart, px */
const MIN_RULER_LABEL_SPACING = 28;
const RULER_LABEL_STEPS = [1, 5, 10, 25, 50, 100, 250, 500];

/** Vertical line at the right edge of each of `count` equal columns, optionally with a center dot */
function columnLines(count: number, color: string, dotColor?: string): React.CSSProperties {
  const line = `linear-gradient(to left, ${color} 1px, transparent 1px)`;
  return {
    backgroundImage: dotColor
      ? `radial-gradient(circle, ${dotColor} 1.5px, transparent 2px), ${line}`
      : line,
    backgroundSize: `${100 / count}% 100%`,
  };
}

export interface AnimationTimelineProps {
  timeline: TimelineData;
  onChangeTimeline: (timeline: TimelineData) => void;
  layers: LayerItem[];
  activeLayerId: string;
  dimensions: { width: number; height: number };
  onAddCel: (frameIndex: number) => void;
  onCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
  /** Returns the folder of the symbol, `null` when nothing was done */
  onSymbolAction?: (action: SymbolAction) => string | null;
  /** Puts the cels that are there already into a folder */
  onCollectCels?: () => void;
  /** Adds a row of cels above the others */
  onAddCelTrack?: () => void;
  onDeleteCel: (frameIndex: number) => void;
  onSelectCelLayer?: (layerId: string) => void;
  onRenameCel?: (layerId: string, name: string) => void;
  onClose?: () => void;
  viewportRef?: React.RefObject<HTMLDivElement | null>;
  navigation?: CanvasNavigationHandle;
}

export const AnimationTimeline: React.FC<AnimationTimelineProps> = ({
  timeline,
  onChangeTimeline,
  layers,
  activeLayerId,
  dimensions,
  onAddCel,
  onCelAction,
  onSymbolAction,
  onCollectCels,
  onAddCelTrack,
  onDeleteCel,
  onSelectCelLayer,
  onRenameCel,
  onClose,
  viewportRef,
  navigation,
}) => {
  const { t, tc } = useI18n();
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [showOnionSettings, setShowOnionSettings] = useState<boolean>(false);
  const [celActionsMenu, setCelActionsMenu] = useState<CelActionsMenuState | null>(null);
  const [showExportModal, setShowExportModal] = useState<boolean>(false);
  const [exportFormat, setExportFormat] = useState<AnimationExportFormat>('gif');
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<string>('');
  const [exportError, setExportError] = useState<string | null>(null);
  const [unsupportedFormats, setUnsupportedFormats] = useState<AnimationExportFormat[]>([]);
  const [silentFormats, setSilentFormats] = useState<AnimationExportFormat[]>(['gif', 'apng']);
  const [includeAudio, setIncludeAudio] = useState<boolean>(true);
  const [motionBlur, setMotionBlur] = useState<MotionBlurStrength>('off');
  /** `null` until one chooses: a MOV is made for its transparency, other files show the paper */
  const [hideBackground, setHideBackground] = useState<boolean | null>(null);
  const [selectedAudioId, setSelectedAudioId] = useState<string | null>(null);
  const [selectedSymbolId, setSelectedSymbolId] = useState<string | null>(null);
  const [isImportingAudio, setIsImportingAudio] = useState<boolean>(false);
  const exportCancelledRef = useRef<boolean>(false);
  const autoCreateCels = useUiStore((s) => s.appSettings.autoCreateAnimationCels);
  const groupCels = useUiStore((s) => s.appSettings.groupAnimationCels);
  const [celRename, setCelRename] = useState<CelRenameState | null>(null);
  const celRenameInputRef = useRef<HTMLInputElement | null>(null);
  const finishedCelRenameRef = useRef<CelRenameState | null>(null);
  const [totalFramesDraft, setTotalFramesDraft] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<TimelineDragPreview | null>(null);
  const [durationDraft, setDurationDraft] = useState<string>('');
  const [selectedCelStarts, setSelectedCelStarts] = useState<number[]>([]);
  const [isDragSelectMode, setIsDragSelectMode] = useState<boolean>(false);
  const [selectionMarquee, setSelectionMarquee] = useState<{
    startFrame: number;
    endFrame: number;
  } | null>(null);
  const [batchDurationDraft, setBatchDurationDraft] = useState<string>('');

  const timelineRootRef = useRef<HTMLDivElement | null>(null);
  const onionSettingsRef = useRef<HTMLDivElement | null>(null);
  const celActionsWrapRef = useRef<HTMLDivElement | null>(null);
  const celContextMenuRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const audioHeadersRef = useRef<HTMLDivElement | null>(null);
  const selectionAnchorStartRef = useRef<number | null>(null);
  const timelineRef = useRef<TimelineData>(timeline);
  timelineRef.current = timeline;
  const onChangeTimelineRef = useRef(onChangeTimeline);
  onChangeTimelineRef.current = onChangeTimeline;
  const selectedCelStartsRef = useRef<number[]>(selectedCelStarts);
  selectedCelStartsRef.current = selectedCelStarts;

  const validLayerIds = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);
  const validLayerIdsRef = useRef<ReadonlySet<string>>(validLayerIds);
  validLayerIdsRef.current = validLayerIds;
  const layerNameById = useMemo(() => new Map(layers.map((l) => [l.id, displayLayerName(l.name)])), [layers, t]);
  const renamedLayerIds = useMemo(
    () => new Set(layers.filter((l) => !hasDefaultCelName(l.name)).map((l) => l.id)),
    [layers]
  );

  const audioClips = timeline.audioClips ?? NO_AUDIO;
  const audioSources = useAudioSources(audioClips);
  const selectedAudio = audioClips.find((c) => c.id === selectedAudioId) ?? null;

  const activeCamera = getActiveCamera(timeline);
  const cameraDraft = useAnimationCameraStore((s) => s.draft);
  const camera = activeCamera && (cameraDraft ?? activeCamera);
  const hasCamera = camera !== null;
  const isCameraSelected = useAnimationCameraStore((s) => s.isSelected) && hasCamera;
  const isLookingThrough = useAnimationCameraStore((s) => s.isLookingThrough);

  const motions = useMemo(
    () => getShownMotions(timeline, validLayerIds),
    [timeline.motions, validLayerIds]
  );
  /** Whether motion blur would change anything */
  const hasMovement = [...motions, ...(activeCamera ? [activeCamera] : [])].some(
    (track) => track.keys.length > 1
  );
  const selectedMotionLayerId = useLayerMotionStore((s) => s.selectedLayerId);
  const selectedMotion = motions.find((m) => m.layerId === selectedMotionLayerId) ?? null;
  const canAnimateActiveLayer =
    validLayerIds.has(activeLayerId) && !isBackgroundLayerId(activeLayerId);
  const symbols = useMemo(
    () => getShownSymbols(timeline, validLayerIds),
    [timeline.symbols, validLayerIds]
  );
  const selectedSymbol = symbols.find((s) => s.layerId === selectedSymbolId) ?? null;
  const activeSymbol = getSymbolOfLayer(symbols, layers, activeLayerId);
  /** A symbol moves with all of its drawings, unless the active one has a movement of its own */
  const motionLayerId =
    activeSymbol && !motions.some((m) => m.layerId === activeLayerId)
      ? activeSymbol.layerId
      : activeLayerId;
  const hasActiveLayerMotion = motions.some((m) => m.layerId === motionLayerId);
  /** Layers shown where they were drawn, because the active layer moves along with them */
  const restingLayerIds = useMemo(
    () => (selectedMotion ? NO_LAYERS : getCarrierLayerIds(layers, [activeLayerId])),
    [selectedMotion !== null, layers, activeLayerId]
  );
  const editedLayerId = isPlaying || selectedMotion ? null : activeLayerId;
  /** The drawing that every symbol shows on the canvas */
  const shownDrawings = useMemo(
    () =>
      new Map(
        symbols.map((symbol) => [
          symbol.layerId,
          getShownDrawing(symbol, layers, timeline.currentFrame, editedLayerId)?.baseLayer.id ??
            null,
        ])
      ),
    [symbols, layers, timeline.currentFrame, editedLayerId]
  );
  const editedSymbolIds = useMemo(
    () =>
      new Set(
        symbols
          .filter((symbol) => {
            const shown = shownDrawings.get(symbol.layerId);
            const keyed = getShownDrawing(symbol, layers, timeline.currentFrame);
            return shown && shown !== keyed?.baseLayer.id;
          })
          .map((symbol) => symbol.layerId)
      ),
    [symbols, shownDrawings]
  );
  const layerTracks = useMemo(
    () => getLayerTracks(layers, motions, symbols),
    [layers, motions, symbols]
  );
  const isTrackSelected = ({ kind, layerId }: LayerTrack) =>
    layerId === (kind === 'motion' ? selectedMotionLayerId : selectedSymbolId);
  const selectedTrackIndex = layerTracks.findIndex(isTrackSelected);

  const celRows = useMemo(
    () => getCelTrackRows(timeline, layers),
    [timeline.cels, timeline.trackId, timeline.otherTracks, layers]
  );
  const selectedRowId = timeline.trackId ?? '';
  const hasCelRows = celRows.length > 1;
  const selectedRowIndex = celRows.findIndex((row) => row.id === selectedRowId);
  const rowsAbove = hasCelRows ? celRows.slice(0, Math.max(0, selectedRowIndex)) : [];
  const rowsBelow = hasCelRows ? celRows.slice(selectedRowIndex + 1) : [];
  /** Height that the rows of cels add to the one of the selected row */
  const celRowsHeight = (rowsAbove.length + rowsBelow.length) * AUDIO_ROW_HEIGHT;
  const celAreaHeight = CEL_AREA_HEIGHT + celRowsHeight;

  const rowCount = (hasCamera ? 1 : 0) + layerTracks.length + audioClips.length;
  const visibleRows = Math.min(rowCount, MAX_VISIBLE_ROWS);

  const displayTimeline = dragPreview ? dragPreview.previewTimeline : timeline;
  const zoom = useTimelineZoom({
    totalFrames: displayTimeline.totalFrames,
    currentFrame: displayTimeline.currentFrame,
    isPlaying,
  });
  const celSpans = useMemo(
    () => getCelSpans(displayTimeline, validLayerIds),
    [displayTimeline, validLayerIds]
  );
  const activeSpan = useMemo(
    () => getCelSpanAtFrame(displayTimeline, displayTimeline.currentFrame, validLayerIds),
    [displayTimeline, validLayerIds]
  );

  const effectiveSelectedStarts = useMemo(() => {
    if (dragPreview?.previewSelectedStarts) {
      return dragPreview.previewSelectedStarts;
    }
    if (selectionMarquee) {
      return getCelSpansInFrameRange(
        displayTimeline,
        selectionMarquee.startFrame,
        selectionMarquee.endFrame,
        validLayerIds
      ).map((s) => s.startFrame);
    }
    const validStarts = new Set(celSpans.map((s) => s.startFrame));
    return selectedCelStarts.filter((start) => validStarts.has(start));
  }, [dragPreview?.previewSelectedStarts, selectionMarquee, displayTimeline, validLayerIds, celSpans, selectedCelStarts]);

  const selectedStartSet = useMemo(() => new Set(effectiveSelectedStarts), [effectiveSelectedStarts]);
  const selectedSpans = useMemo(
    () => celSpans.filter((s) => selectedStartSet.has(s.startFrame)),
    [celSpans, selectedStartSet]
  );
  const isMultiSelected = selectedSpans.length > 1;

  const menuAvailability = useMemo(
    () =>
      celActionsMenu
        ? getCelInsertAvailability(timeline, celActionsMenu.targetFrame, validLayerIds)
        : null,
    [celActionsMenu, timeline, validLayerIds]
  );

  useEffect(() => {
    setDurationDraft(activeSpan ? String(activeSpan.duration) : '');
  }, [activeSpan?.startFrame, activeSpan?.duration, activeSpan?.layerId]);

  useEffect(() => {
    if (selectedSpans.length > 1) {
      const firstDur = selectedSpans[0].duration;
      const allSame = selectedSpans.every((s) => s.duration === firstDur);
      setBatchDurationDraft(allSame ? String(firstDur) : '');
    } else {
      setBatchDurationDraft('');
    }
  }, [selectedSpans]);

  useEffect(() => {
    notifyOccludersDirty();
  }, [
    showOnionSettings,
    Boolean(celActionsMenu),
    celActionsMenu?.anchor,
    celActionsMenu?.left,
    celRename,
    visibleRows,
  ]);

  // The track keeps focus where it is on click, so the rename box can't rely on blur alone
  useEffect(() => {
    if (!celRename) return;
    const input = celRenameInputRef.current;
    input?.focus();
    input?.select?.();
    const handleOutside = (e: PointerEvent) => {
      if (e.target !== celRenameInputRef.current) finishCelRenameRef.current(true);
    };
    window.addEventListener('pointerdown', handleOutside, true);
    return () => window.removeEventListener('pointerdown', handleOutside, true);
  }, [celRename]);

  // Show a sound that was just added below the visible rows
  const audioRowCountRef = useRef(audioClips.length);
  useEffect(() => {
    const viewport = zoom.viewportRef.current;
    if (viewport && audioClips.length > audioRowCountRef.current) {
      viewport.scrollTop = viewport.scrollHeight;
    }
    audioRowCountRef.current = audioClips.length;
  }, [audioClips.length, zoom.viewportRef]);

  // Show the selected layer when its row is scrolled out of view
  useEffect(() => {
    const viewport = zoom.viewportRef.current;
    if (!viewport || selectedTrackIndex < 0) return;
    const bottom = ((hasCamera ? 1 : 0) + selectedTrackIndex + 1) * AUDIO_ROW_HEIGHT;
    viewport.scrollTop = Math.max(
      bottom - visibleRows * AUDIO_ROW_HEIGHT,
      Math.min(bottom - AUDIO_ROW_HEIGHT, viewport.scrollTop)
    );
  }, [selectedTrackIndex, hasCamera, visibleRows, zoom.viewportRef]);

  // The selected sound takes the Delete key, so it stays selected only while the timeline is in use
  const hasSelectedAudio = selectedAudio !== null;
  useEffect(() => {
    if (!hasSelectedAudio) return;
    const handleOutside = (e: PointerEvent) => {
      if (!timelineRootRef.current?.contains(e.target as Node)) setSelectedAudioId(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isKeyTaken(e)) return;
      if (e.key === 'Delete' || e.key === 'Backspace') deleteSelectedAudioRef.current();
      else if (e.key === 'Escape') setSelectedAudioId(null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('pointerdown', handleOutside, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handleOutside, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [hasSelectedAudio]);

  // The camera and moving layers can also be dragged on the canvas, so they stay selected there;
  // another tool or panel ends the editing
  const isKeyTrackSelected = isCameraSelected || selectedMotion !== null;
  useEffect(() => {
    if (!isKeyTrackSelected) return;
    const deselect = () => {
      useAnimationCameraStore.setState({ isSelected: false });
      selectLayerMotion(null);
    };
    const handleOutside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!timelineRootRef.current?.contains(target) && !viewportRef?.current?.contains(target)) {
        deselect();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        isKeyTaken(e) ||
        useAnimationCameraStore.getState().draft ||
        useLayerMotionStore.getState().draft
      ) {
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') deleteSelectedKeyRef.current();
      else if (e.key === 'Escape') deselect();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    const { tool } = useToolStore.getState();
    const unsubscribe = useToolStore.subscribe(() => {
      if (useToolStore.getState().tool !== tool) deselect();
    });
    window.addEventListener('pointerdown', handleOutside, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      unsubscribe();
      window.removeEventListener('pointerdown', handleOutside, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isKeyTrackSelected, viewportRef]);

  // A symbol stays selected while one draws, so it takes keys only while the timeline is in use
  const hasSelectedSymbol = selectedSymbol !== null;
  useEffect(() => {
    if (!hasSelectedSymbol) return;
    let isInUse = true;
    const handlePointerDown = (e: PointerEvent) => {
      isInUse = Boolean(timelineRootRef.current?.contains(e.target as Node));
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isInUse || isKeyTaken(e)) return;
      if (e.key === 'Delete' || e.key === 'Backspace') deleteSelectedKeyRef.current();
      else if (e.key === 'Escape') setSelectedSymbolId(null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [hasSelectedSymbol]);

  // Nothing of the camera stays behind when it is turned off, with another document or without
  // the timeline
  useEffect(() => {
    if (hasCamera) return () => useAnimationCameraStore.reset();
  }, [hasCamera, activeDocumentId]);

  useEffect(() => () => useLayerMotionStore.reset(), [activeDocumentId]);

  // The motion or its layer is gone, for example after undo
  useEffect(() => {
    if (selectedMotionLayerId && !selectedMotion) selectLayerMotion(null);
  }, [selectedMotionLayerId, selectedMotion]);

  // Offer only the video formats this system can encode
  useEffect(() => {
    if (!showExportModal) return;
    let active = true;
    void Promise.all(
      (['webm', 'mp4'] as const).map(async (format) => ({
        format,
        ...(await getVideoExportSupport(format)),
      }))
    ).then((formats) => {
      if (!active) return;
      setUnsupportedFormats(formats.filter((f) => !f.video).map((f) => f.format));
      setSilentFormats(['gif', 'apng', ...formats.filter((f) => !f.audio).map((f) => f.format)]);
    });
    return () => {
      active = false;
    };
  }, [showExportModal]);

  // Close cel actions popover/context menu on outside click or Escape
  useEffect(() => {
    if (!celActionsMenu) return;
    const handleOutside = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const inHeaderWrap = Boolean(
        celActionsWrapRef.current && target && celActionsWrapRef.current.contains(target)
      );
      const inContextMenu = Boolean(
        celContextMenuRef.current && target && celContextMenuRef.current.contains(target)
      );
      if (!inHeaderWrap && !inContextMenu) {
        setCelActionsMenu(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setCelActionsMenu(null);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [celActionsMenu]);

  // Close onion skin settings popover on outside click or Escape
  useEffect(() => {
    if (!showOnionSettings) return;
    const handleOutside = (e: PointerEvent) => {
      if (onionSettingsRef.current && !onionSettingsRef.current.contains(e.target as Node)) {
        setShowOnionSettings(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setShowOnionSettings(false);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [showOnionSettings]);

  // Keep `timeline.isPlaying` synchronized so onion skin hides cleanly during playback
  // and resumes immediately on pause, stop, or unmount.
  useEffect(() => {
    const curr = timelineRef.current;
    if (Boolean(curr.isPlaying) !== isPlaying) {
      onChangeTimelineRef.current({
        ...curr,
        isPlaying,
      });
    }
  }, [isPlaying]);

  useEffect(() => {
    return () => {
      const curr = timelineRef.current;
      if (curr.isPlaying) {
        onChangeTimelineRef.current({
          ...curr,
          isPlaying: false,
        });
      }
    };
  }, []);

  // Pause playback and clear transient selection/menus when switching documents
  useEffect(() => {
    setIsPlaying(false);
    setSelectedCelStarts([]);
    setCelActionsMenu(null);
    setCelRename(null);
    setSelectedAudioId(null);
    setSelectedSymbolId(null);
  }, [activeDocumentId]);

  useTimelinePlayback({
    isPlaying,
    timeline,
    timelineRef,
    audioClips,
    audioSources,
    onFrame: (currentFrame, playing) =>
      onChangeTimelineRef.current({ ...timelineRef.current, currentFrame, isPlaying: playing }),
    onEnd: () => setIsPlaying(false),
  });

  /** Moves the playhead by hand; when paused, the sound of the new frame is heard. */
  const seekToFrame = useCallback(
    (frame: number) => {
      const curr = timelineRef.current;
      const currentFrame = Math.max(0, Math.min(curr.totalFrames - 1, frame));
      if (currentFrame !== curr.currentFrame && !isPlaying) {
        void scrubAudio(curr.audioClips ?? NO_AUDIO, curr.fps, currentFrame);
      }
      onChangeTimelineRef.current({ ...curr, currentFrame });
    },
    [isPlaying]
  );

  /** Selects a row of cels and goes on drawing in it */
  const selectCelRow = (trackId: string, frame?: number) => {
    const curr = timelineRef.current;
    const next = selectCelTrack(curr, trackId);
    if (next === curr) return;
    const currentFrame = frame ?? next.currentFrame;
    deselectTracks();
    setSelectedCelStarts([]);
    setCelActionsMenu(null);
    onChangeTimelineRef.current({ ...next, currentFrame });
    const celId = next.cels[currentFrame];
    // An empty frame: the folder of the row, so that drawing makes a cel in it
    onSelectCelLayer?.(validLayerIds.has(celId) ? celId : trackId);
  };

  // The folder of the selected row was deleted
  const isSelectedRowGone = selectedRowIndex < 0 && celRows.length > 0;
  useEffect(() => {
    if (isSelectedRowGone) selectCelRow(celRows[0].id);
  }, [isSelectedRowGone]);

  const renderCelRows = (rows: typeof celRows) =>
    rows.map((row) => (
      <CelTrackRow
        key={row.id}
        track={row}
        timeline={displayTimeline}
        layerNames={layerNameById}
        validLayerIds={validLayerIds}
        frameWidth={frameWidth}
        onSelect={(id, clientX) => selectCelRow(id, clientXToFrame(clientX))}
      />
    ));
  const renderCelRowHeaders = (rows: typeof celRows) =>
    rows.map((row) => (
      <CelTrackHeader
        key={row.id}
        trackId={row.id}
        name={layerNameById.get(row.id) ?? t('Cels')}
        onSelect={(id) => selectCelRow(id)}
      />
    ));

  // Go on drawing on the cel of the new frame, unless one is drawing on a symbol
  const frameCelId = timeline.cels[timeline.currentFrame];
  const existingFrameCelId = validLayerIds.has(frameCelId) ? frameCelId : null;
  useEffect(() => {
    if (existingFrameCelId && !isInSymbol(timeline, layers, activeLayerId)) {
      onSelectCelLayer?.(existingFrameCelId);
    }
  }, [timeline.currentFrame, existingFrameCelId]);

  /** Symbol that is the active layer only because it shows nothing on this frame */
  const emptySymbolRef = useRef<string | null>(null);
  /** Goes on drawing on the drawing that the symbol shows now. */
  const followDrawing = (
    next: TimelineData,
    isWaiting = emptySymbolRef.current === activeLayerId
  ) => {
    const layerId = getLayerOnFrame(next, layers, next.currentFrame, activeLayerId, isWaiting);
    if (!layerId || (layerId === activeLayerId && !isWaiting)) return;
    emptySymbolRef.current = next.symbols?.some((s) => s.layerId === layerId) ? layerId : null;
    if (layerId !== activeLayerId) onSelectCelLayer?.(layerId);
  };
  const keyedDrawings = symbols
    .map((symbol) => getKeyedDrawing(symbol, timeline.currentFrame))
    .map((drawing) => (drawing === null || validLayerIds.has(drawing) ? drawing : '?'))
    .join();
  useEffect(() => followDrawing(timeline), [timeline.currentFrame, keyedDrawings]);
  useEffect(() => {
    if (emptySymbolRef.current !== activeLayerId) emptySymbolRef.current = null;
  }, [activeLayerId]);

  const scrubCleanupRef = useRef<(() => void) | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      scrubCleanupRef.current?.();
      scrubCleanupRef.current = null;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const clientXToFrame = useCallback((clientX: number, totalFramesOverride?: number): number => {
    if (!scrubberRef.current) return 0;
    const rect = scrubberRef.current.getBoundingClientRect();
    const totalFrames = Math.max(1, totalFramesOverride ?? timelineRef.current.totalFrames);
    if (rect.width <= 0) return 0;
    const clampedX = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const ratio = clampedX / rect.width;
    return Math.max(0, Math.min(totalFrames - 1, Math.floor(ratio * totalFrames)));
  }, []);

  // Handle Scrub Click/Drag
  const handleScrub = useCallback(
    (clientX: number) => {
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      seekToFrame(clientXToFrame(clientX, timelineRef.current.totalFrames));
    },
    [clientXToFrame, seekToFrame]
  );

  const changeAudioClips = (next: AnimationAudioClip[]) =>
    onChangeTimelineRef.current({ ...timelineRef.current, audioClips: next });

  const changeAudioClip = (clip: AnimationAudioClip) =>
    changeAudioClips(
      (timelineRef.current.audioClips ?? []).map((c) => (c.id === clip.id ? clip : c))
    );

  const deselectTracks = () => {
    setSelectedAudioId(null);
    setSelectedSymbolId(null);
    useAnimationCameraStore.setState({ isSelected: false });
    selectLayerMotion(null);
  };

  const selectAudioClip = (id: string | null) => {
    deselectTracks();
    setSelectedAudioId(id);
    setSelectedCelStarts([]);
    setCelActionsMenu(null);
    timelineRootRef.current?.focus?.({ preventScroll: true });
  };

  const deleteSelectedAudio = () => {
    changeAudioClips((timelineRef.current.audioClips ?? []).filter((c) => c.id !== selectedAudioId));
    setSelectedAudioId(null);
  };
  const deleteSelectedAudioRef = useRef(deleteSelectedAudio);
  deleteSelectedAudioRef.current = deleteSelectedAudio;

  const changeCamera = (next: AnimationCamera) => {
    if (next !== timelineRef.current.camera) {
      onChangeTimelineRef.current({ ...timelineRef.current, camera: next });
    }
  };

  const selectCamera = () => {
    selectAudioClip(null);
    useAnimationCameraStore.setState({ isSelected: true });
  };

  const toggleCamera = () => {
    const saved = timelineRef.current.camera;
    changeCamera(
      saved ? { ...saved, enabled: !saved.enabled } : createAnimationCamera(dimensions)
    );
    if (!saved?.enabled) selectCamera();
  };

  const changeMotions = (next: LayerMotion[]) =>
    onChangeTimelineRef.current({ ...timelineRef.current, motions: next });

  const changeMotion = (motion: LayerMotion) => {
    const saved = timelineRef.current.motions ?? [];
    if (!saved.includes(motion)) changeMotions(replaceMotion(saved, motion));
  };

  const selectMotion = (layerId: string) => {
    if (useLayerMotionStore.getState().selectedLayerId !== layerId) selectAudioClip(null);
    selectLayerMotion(layerId);
  };

  /** Selects the motion of the active layer. A new one turns around the middle of the drawing. */
  const animateActiveLayer = async () => {
    const layerId = motionLayerId;
    const hasMotion = () => timelineRef.current.motions?.some((m) => m.layerId === layerId);
    if (!hasMotion()) {
      if ((timelineRef.current.motions?.length ?? 0) >= MAX_LAYER_MOTIONS) return;
      const layerIds = [layerId, ...getFolderDescendantIds(layers, layerId)];
      const bounds = await getNativeLayerContentBounds(layerIds, activeDocumentId).catch(() => null);
      const isGone =
        !timelineRootRef.current ||
        useDocumentStore.getState().activeDocumentId !== activeDocumentId;
      if (isGone || hasMotion()) return;
      const { x, y, width, height } = bounds ?? { x: 0, y: 0, ...dimensions };
      const pivot = { x: x + width / 2, y: y + height / 2 };
      changeMotions([
        ...(timelineRef.current.motions ?? []),
        createLayerMotion(layerId, timelineRef.current.currentFrame, pivot),
      ]);
    }
    selectMotion(layerId);
  };

  const deleteMotion = (layerId: string) =>
    changeMotions((timelineRef.current.motions ?? []).filter((m) => m.layerId !== layerId));

  const changeSymbol = (symbol: LayerSymbol) => {
    const saved = timelineRef.current.symbols ?? [];
    if (!saved.includes(symbol)) {
      onChangeTimelineRef.current({
        ...timelineRef.current,
        symbols: replaceSymbol(saved, symbol),
      });
    }
  };

  const selectSymbol = (layerId: string) => {
    if (selectedSymbolId === layerId) return;
    selectAudioClip(null);
    setSelectedSymbolId(layerId);
  };

  const runSymbolAction = (action: SymbolAction) => {
    const symbolId = onSymbolAction?.(action);
    if (symbolId) selectSymbol(symbolId);
  };

  /** Shows a drawing from the current frame on, and draws on it if one was drawing on the symbol. */
  const chooseDrawing = (symbol: LayerSymbol, drawing: string | null) => {
    const { currentFrame } = timeline;
    const isNew = getKeyedDrawing(symbol, currentFrame) !== drawing;
    const next = isNew ? setDrawingKey(symbol, currentFrame, drawing) : symbol;
    changeSymbol(next);
    followDrawing(
      { ...timeline, symbols: replaceSymbol(timeline.symbols ?? [], next) },
      activeLayerId === symbol.layerId
    );
  };

  const deleteSymbol = (layerId: string) => {
    onChangeTimelineRef.current({
      ...timelineRef.current,
      symbols: (timelineRef.current.symbols ?? []).filter((s) => s.layerId !== layerId),
    });
    setSelectedSymbolId(null);
  };

  const selectTrack = ({ kind, layerId }: LayerTrack) =>
    kind === 'motion' ? selectMotion(layerId) : selectSymbol(layerId);

  const deleteSelectedKey = () => {
    const { currentFrame } = timelineRef.current;
    if (selectedSymbol) changeSymbol(removeKey(selectedSymbol, currentFrame));
    else if (selectedMotion) changeMotion(removeKey(selectedMotion, currentFrame));
    else if (activeCamera) changeCamera(removeKey(activeCamera, currentFrame));
  };
  const deleteSelectedKeyRef = useRef(deleteSelectedKey);
  deleteSelectedKeyRef.current = deleteSelectedKey;

  /** Adds each file as its own row, starting at the playhead; all of them are one undo step. */
  const handleImportAudio = async (files: File[]) => {
    if (files.length === 0) return;
    const documentId = activeDocumentId;
    const startFrame = timeline.currentFrame;
    const added: AnimationAudioClip[] = [];
    setIsImportingAudio(true);
    try {
      for (const file of files) {
        if ((timelineRef.current.audioClips?.length ?? 0) + added.length >= MAX_AUDIO_CLIPS) {
          throw new Error(t('The timeline can hold up to {count} sounds', { count: MAX_AUDIO_CLIPS }));
        }
        added.push({
          ...(await importAudioFile(file)),
          id: `audio-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          startFrame,
          trimStart: 0,
          volume: 1,
        });
      }
    } catch (err) {
      console.warn('[audio] Import failed:', err);
      uiStoreActions.showToast(err instanceof Error && err.message ? err.message : String(err));
    }
    setIsImportingAudio(false);
    // Not into another document, if it was switched while the files were loading
    if (added.length === 0 || useDocumentStore.getState().activeDocumentId !== documentId) return;
    changeAudioClips([...(timelineRef.current.audioClips ?? []), ...added]);
    selectAudioClip(added[added.length - 1].id);
  };

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);
    scrubCleanupRef.current?.();
    handleScrub(e.clientX);

    const onPointerMove = (ev: PointerEvent) => handleScrub(ev.clientX);
    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (scrubCleanupRef.current === cleanup) {
        scrubCleanupRef.current = null;
      }
    };

    scrubCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  // Drag-select marquee across the cel track (works from empty track slots, Shift+Drag, or Select mode)
  const startMarqueeSelection = useCallback(
    (
      startClientX: number,
      anchorFrame: number,
      options: {
        onSimpleClick: () => void;
        additive?: boolean;
      }
    ) => {
      scrubCleanupRef.current?.();
      dragCleanupRef.current?.();

      const startX = startClientX;
      const baseSelection = options.additive ? [...selectedCelStartsRef.current] : [];
      let hasDragged = false;
      let cancelled = false;
      let latestEndFrame = anchorFrame;

      const cleanup = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (!hasDragged) {
          if (Math.abs(ev.clientX - startX) < 4) return;
          hasDragged = true;
          setIsPlaying(false);
        }
        const currFrame = clientXToFrame(ev.clientX, timelineRef.current.totalFrames);
        latestEndFrame = currFrame;
        setSelectionMarquee({ startFrame: anchorFrame, endFrame: currFrame });
      };

      const onCancel = () => {
        cancelled = true;
        cleanup();
        setSelectionMarquee(null);
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onCancel();
        }
      };

      const onPointerUp = () => {
        cleanup();
        setSelectionMarquee(null);
        if (cancelled) return;
        if (!hasDragged) {
          options.onSimpleClick();
          return;
        }
        const hitSpans = getCelSpansInFrameRange(
          timelineRef.current,
          anchorFrame,
          latestEndFrame,
          validLayerIdsRef.current
        );
        const merged = Array.from(
          new Set([...baseSelection, ...hitSpans.map((s) => s.startFrame)])
        ).sort((a, b) => a - b);
        setSelectedCelStarts(merged);
        if (merged.length > 0) {
          selectionAnchorStartRef.current = merged[0];
        }
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
    },
    [clientXToFrame]
  );

  // Clicking empty track space scrubs playhead; dragging across empty space marquee-selects cels
  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);
    deselectTracks();

    const downFrame = clientXToFrame(e.clientX, timelineRef.current.totalFrames);
    startMarqueeSelection(e.clientX, downFrame, {
      additive: e.ctrlKey || e.metaKey,
      onSimpleClick: () => {
        setSelectedCelStarts([]);
        seekToFrame(downFrame);
      },
    });
  };

  // Drag a cel block body horizontally to rearrange drawings, or Shift/Select-mode drag to marquee-select
  const handleCelBodyPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    span: AnimationCelSpan
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);
    deselectTracks();

    const startTl = timelineRef.current;
    const downFrame = clientXToFrame(e.clientX, startTl.totalFrames);

    // Ctrl/Cmd + Click: toggle this cel in multi-cel selection
    if (e.ctrlKey || e.metaKey) {
      const currentSpans = getCelSpans(startTl, validLayerIdsRef.current);
      const validSet = new Set(currentSpans.map((s) => s.startFrame));
      const existing = selectedCelStartsRef.current.filter((st) => validSet.has(st));
      const curActiveSpan = getCelSpanAtFrame(startTl, startTl.currentFrame, validLayerIdsRef.current);
      const seed =
        existing.length > 0
          ? existing
          : curActiveSpan && curActiveSpan.startFrame !== span.startFrame
            ? [curActiveSpan.startFrame]
            : [];
      const nextSet = new Set(seed);
      if (nextSet.has(span.startFrame)) {
        nextSet.delete(span.startFrame);
      } else {
        nextSet.add(span.startFrame);
      }
      const sorted = Array.from(nextSet).sort((a, b) => a - b);
      setSelectedCelStarts(sorted);
      selectionAnchorStartRef.current = span.startFrame;
      return;
    }

    // Shift + Drag/Click OR Drag-Select Mode: marquee drag-select across cels (or range select on click)
    if (e.shiftKey || isDragSelectMode) {
      const isShift = Boolean(e.shiftKey);
      startMarqueeSelection(e.clientX, downFrame, {
        onSimpleClick: () => {
          if (isShift) {
            const curSpans = getCelSpans(timelineRef.current, validLayerIdsRef.current);
            const curActive = getCelSpanAtFrame(
              timelineRef.current,
              timelineRef.current.currentFrame,
              validLayerIdsRef.current
            );
            const anchorStart =
              selectionAnchorStartRef.current ?? curActive?.startFrame ?? span.startFrame;
            const lo = Math.min(anchorStart, span.startFrame);
            const hi = Math.max(anchorStart, span.startFrame);
            const rangeStarts = curSpans
              .filter((s) => s.startFrame >= lo && s.startFrame <= hi)
              .map((s) => s.startFrame);
            setSelectedCelStarts(rangeStarts);
          } else {
            setSelectedCelStarts([span.startFrame]);
            selectionAnchorStartRef.current = span.startFrame;
            onChangeTimelineRef.current({
              ...timelineRef.current,
              currentFrame: downFrame,
            });
          }
        },
      });
      return;
    }

    scrubCleanupRef.current?.();
    dragCleanupRef.current?.();

    const startX = e.clientX;
    const grabOffset = Math.max(0, Math.min(span.duration - 1, downFrame - span.startFrame));

    let hasDragged = false;
    let cancelled = false;
    let latestPreview: TimelineData | null = null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!hasDragged) {
        if (Math.abs(ev.clientX - startX) < 4) return;
        hasDragged = true;
        setIsPlaying(false);
        setSelectedCelStarts([]);
      }
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;

      const activeTotal = (latestPreview ?? startTl).totalFrames;
      const rawFrame = Math.floor(((ev.clientX - rect.left) / rect.width) * activeTotal);
      const maxStart = Math.max(0, startTl.totalFrames - span.duration);
      const desiredStart = Math.max(0, Math.min(maxStart, rawFrame - grabOffset));

      const nextPreview = moveCelSpan(
        startTl,
        span.startFrame,
        desiredStart,
        validLayerIdsRef.current
      );
      latestPreview = nextPreview;
      setDragPreview({
        mode: 'move',
        layerId: span.layerId,
        activeStartFrame: nextPreview === startTl ? span.startFrame : nextPreview.currentFrame,
        previewTimeline: nextPreview,
      });
    };

    const onCancel = () => {
      cancelled = true;
      cleanup();
      setDragPreview(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }
    };

    const onPointerUp = () => {
      cleanup();
      setDragPreview(null);
      if (cancelled) return;
      if (!hasDragged) {
        setSelectedCelStarts([]);
        selectionAnchorStartRef.current = span.startFrame;
        onSelectCelLayer?.(span.layerId);
        onChangeTimelineRef.current({
          ...timelineRef.current,
          currentFrame: downFrame,
        });
        return;
      }
      if (latestPreview && latestPreview !== startTl) {
        onChangeTimelineRef.current(latestPreview);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  // Drag the right edge of a cel block to adjust its frame count (or all selected cels together!)
  const handleCelResizePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    span: AnimationCelSpan
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);

    scrubCleanupRef.current?.();
    dragCleanupRef.current?.();
    setIsPlaying(false);

    const startTl = timelineRef.current;
    const validStarts = new Set(
      getCelSpans(startTl, validLayerIdsRef.current).map((s) => s.startFrame)
    );
    const activeBatchStarts = selectedCelStartsRef.current.filter((st) => validStarts.has(st));
    const isBatchResize =
      activeBatchStarts.length > 1 && activeBatchStarts.includes(span.startFrame);

    let cancelled = false;
    let latestPreview: TimelineData | null = null;
    let latestBatchResult: BatchCelDurationResult | null = null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;

      const activeTotal = (latestPreview ?? startTl).totalFrames;
      const rawEndFrame = Math.round(((ev.clientX - rect.left) / rect.width) * activeTotal);
      const clampedEnd = Math.max(span.startFrame + 1, Math.min(MAX_ANIMATION_FRAMES, rawEndFrame));
      const desiredDuration = Math.max(1, clampedEnd - span.startFrame);

      if (isBatchResize) {
        const delta = desiredDuration - span.duration;
        const batchRes = adjustCelSpansDuration(
          startTl,
          activeBatchStarts,
          delta,
          validLayerIdsRef.current
        );
        latestBatchResult = batchRes;
        latestPreview = batchRes.timeline;
        setDragPreview({
          mode: 'batch-resize',
          layerId: span.layerId,
          activeStartFrame: span.startFrame,
          previewTimeline: batchRes.timeline,
          previewSelectedStarts: batchRes.selectedStartFrames,
          batchDelta: delta,
        });
        return;
      }

      const nextPreview = setCelSpanDuration(
        startTl,
        span.startFrame,
        desiredDuration,
        validLayerIdsRef.current
      );
      latestPreview = nextPreview;
      setDragPreview({
        mode: 'resize',
        layerId: span.layerId,
        activeStartFrame: span.startFrame,
        previewTimeline: nextPreview,
      });
    };

    const onCancel = () => {
      cancelled = true;
      cleanup();
      setDragPreview(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }
    };

    const onPointerUp = () => {
      cleanup();
      setDragPreview(null);
      if (cancelled) return;
      if (isBatchResize && latestBatchResult && latestBatchResult.timeline !== startTl) {
        setSelectedCelStarts(latestBatchResult.selectedStartFrames);
        onChangeTimelineRef.current(latestBatchResult.timeline);
        return;
      }
      if (latestPreview && latestPreview !== startTl) {
        onChangeTimelineRef.current(latestPreview);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  /** Horizontal position of a popup opened at the pointer, kept inside the timeline */
  const popupLeft = (clientX: number): number => {
    const rootRect = timelineRootRef.current?.getBoundingClientRect();
    if (!rootRect) return 12;
    const maxLeft = Math.max(8, rootRect.width - CEL_MENU_WIDTH - 8);
    return Math.max(8, Math.min(maxLeft, Math.round(clientX - rootRect.left)));
  };

  const startCelRename = (layerId: string, left: number) => {
    if (!onRenameCel) return;
    setCelActionsMenu(null);
    setCelRename({ layerId, currentName: layerNameById.get(layerId) ?? '', left });
  };

  const finishCelRename = (save: boolean) => {
    // Enter, a click outside and the blur that follows can all end the same rename
    if (!celRename || finishedCelRenameRef.current === celRename) return;
    finishedCelRenameRef.current = celRename;
    const name = celRenameInputRef.current?.value.trim() ?? '';
    setCelRename(null);
    if (save && name && name !== celRename.currentName) {
      onRenameCel?.(celRename.layerId, name);
    }
  };
  const finishCelRenameRef = useRef(finishCelRename);
  finishCelRenameRef.current = finishCelRename;

  const handleCelContextMenu = (
    e: React.MouseEvent<HTMLDivElement>,
    span: AnimationCelSpan
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setShowOnionSettings(false);
    setCelActionsMenu({
      targetFrame: span.startFrame,
      anchor: 'context',
      left: popupLeft(e.clientX),
    });
  };

  const handleTriggerCelAction = useCallback(
    (mode: AnimationCelInsertMode) => {
      if (!celActionsMenu) return;
      const targetFrame = celActionsMenu.targetFrame;
      setIsPlaying(false);
      setSelectedCelStarts([]);
      setCelActionsMenu(null);
      onCelAction?.(mode, targetFrame);
    },
    [celActionsMenu, onCelAction]
  );

  const handleAdjustSelectedCelsDuration = useCallback((delta: number) => {
    const curr = timelineRef.current;
    const starts = selectedCelStartsRef.current;
    if (starts.length === 0) return;
    setIsPlaying(false);
    const res = adjustCelSpansDuration(curr, starts, delta, validLayerIdsRef.current);
    setSelectedCelStarts(res.selectedStartFrames);
    if (res.timeline !== curr) {
      onChangeTimelineRef.current(res.timeline);
    }
  }, []);

  const handleSetSelectedCelsDuration = useCallback((targetDuration: number) => {
    const curr = timelineRef.current;
    const starts = selectedCelStartsRef.current;
    if (starts.length === 0) return;
    setIsPlaying(false);
    const res = setCelSpansDuration(curr, starts, targetDuration, validLayerIdsRef.current);
    setSelectedCelStarts(res.selectedStartFrames);
    if (res.timeline !== curr) {
      onChangeTimelineRef.current(res.timeline);
    }
  }, []);

  const handleChangeActiveCelDuration = useCallback(
    (nextDuration: number) => {
      const curr = timelineRef.current;
      const span = getCelSpanAtFrame(curr, curr.currentFrame, validLayerIdsRef.current);
      if (!span) return;
      setIsPlaying(false);
      const next = setCelSpanDuration(curr, span.startFrame, nextDuration, validLayerIdsRef.current);
      if (next !== curr) {
        onChangeTimelineRef.current(next);
      }
    },
    []
  );

  const handleNudgeActiveCel = useCallback((direction: -1 | 1) => {
    const curr = timelineRef.current;
    setIsPlaying(false);
    const next = nudgeCelSpan(curr, curr.currentFrame, direction, validLayerIdsRef.current);
    if (next !== curr) {
      onChangeTimelineRef.current(next);
    }
  }, []);

  // Keyboard navigation shortcuts (Alt+Space anywhere, or Space when timeline has focus, avoiding canvas Space-pan collision)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }

      if (e.code === 'Space') {
        if (e.repeat || e.ctrlKey || e.metaKey) return;
        const isTimelineFocused = Boolean(
          timelineRootRef.current && document.activeElement && timelineRootRef.current.contains(document.activeElement)
        );
        const altSpaceModifierBound =
          useUiStore.getState().appSettings.modifierKeys.altSpace !== 'none';
        if ((e.altKey && !altSpaceModifierBound) || isTimelineFocused) {
          e.preventDefault();
          setIsPlaying((p) => !p);
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Shift + Left/Right: Rearrange active drawing earlier/later on the timeline
      if (e.shiftKey) {
        if (e.code === 'ArrowLeft') {
          e.preventDefault();
          handleNudgeActiveCel(-1);
        } else if (e.code === 'ArrowRight') {
          e.preventDefault();
          handleNudgeActiveCel(1);
        }
        return;
      }

      if (e.key === 'Escape' && selectedCelStartsRef.current.length > 0 && !celActionsMenu) {
        e.preventDefault();
        setSelectedCelStarts([]);
        return;
      }

      if (e.code === 'Home') {
        e.preventDefault();
        seekToFrame(0);
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        seekToFrame(timeline.currentFrame - 1);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        seekToFrame(timeline.currentFrame + 1);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [timeline, seekToFrame, handleNudgeActiveCel, celActionsMenu]);

  const applyTotalFrames = (raw: string) => {
    const parsed = parseInt(raw, 10);
    setTotalFramesDraft(null);
    if (!Number.isFinite(parsed)) return;
    const nextTotal = Math.max(2, Math.min(MAX_ANIMATION_FRAMES, parsed));
    if (nextTotal === timeline.totalFrames) return;
    onChangeTimeline({
      ...timeline,
      totalFrames: nextTotal,
      currentFrame: Math.min(timeline.currentFrame, nextTotal - 1),
    });
  };

  // Closing the dialog during an export stops it
  const closeExportModal = () => {
    exportCancelledRef.current = true;
    setShowExportModal(false);
    setExportError(null);
  };

  const canHidePaper =
    exportFormat !== 'mp4' && layers.some((l) => l.visible && isBackgroundLayerId(l.id));
  const isPaperHidden = canHidePaper && (hideBackground ?? exportFormat === 'mov');

  // Export Action
  const handleExport = async () => {
    exportCancelledRef.current = false;
    setExportError(null);
    setIsExporting(true);
    setExportProgress(t('Encoding frames...'));

    try {
      const onProgress = (current: number, total: number) => {
        if (exportCancelledRef.current) throw new Error('Export cancelled');
        setExportProgress(t('Rendering {current}/{total}...', { current, total }));
      };

      const audio =
        includeAudio && !silentFormats.includes(exportFormat)
          ? await renderAudioMix(timeline.audioClips, timeline.fps, timeline.totalFrames)
          : null;
      const options: AnimationExportOptions = {
        docId: activeDocumentId,
        audio,
        shutterAngle: SHUTTER_ANGLES[motionBlur],
        hideBackground: isPaperHidden,
        onProgress,
      };
      let blob: Blob;
      let filename = `animation_${Date.now()}`;

      if (exportFormat === 'gif') {
        blob = await exportAnimationToGif(timeline, layers, dimensions, options);
        filename += '.gif';
      } else if (exportFormat === 'apng') {
        blob = await exportAnimationToApng(timeline, layers, dimensions, options);
        filename += '.png';
      } else if (exportFormat === 'mov') {
        blob = await exportAnimationToMov(timeline, layers, dimensions, options);
        filename += '.mov';
      } else if (exportFormat === 'webm' || exportFormat === 'mp4') {
        blob = await exportAnimationToVideo(timeline, layers, dimensions, exportFormat, options);
        filename += `.${exportFormat}`;
      } else {
        blob = await exportAnimationToPngZip(timeline, layers, dimensions, options);
        filename += '.zip';
      }

      if (exportCancelledRef.current) return;
      const saveRes = await saveAnimationBlob(blob, filename);
      if (saveRes.canceled) {
        return;
      }
      setShowExportModal(false);
      uiStoreActions.showToast(t('Animation exported'));
    } catch (err) {
      if (exportCancelledRef.current) return;
      console.error('[Animation Export Failed]:', err);
      setExportError(err instanceof Error && err.message ? err.message : String(err));
    } finally {
      setIsExporting(false);
      setExportProgress('');
    }
  };

  const currentCelId = displayTimeline.cels[displayTimeline.currentFrame];
  const currentCelLayer = currentCelId ? layers.find((l) => l.id === currentCelId) : null;
  const draggedSpan = dragPreview
    ? celSpans.find(
        (s) =>
          s.layerId === dragPreview.layerId && s.startFrame === dragPreview.activeStartFrame
      ) ?? null
    : null;

  const popupBottom = 78 + celRowsHeight + visibleRows * AUDIO_ROW_HEIGHT;
  const frameWidth = zoom.frameWidth;
  const trackView = {
    currentFrame: displayTimeline.currentFrame,
    totalFrames: displayTimeline.totalFrames,
    frameWidth,
    firstVisibleFrame: zoom.firstVisibleFrame,
    lastVisibleFrame: zoom.lastVisibleFrame,
    onSeek: seekToFrame,
  };
  const rulerStep =
    RULER_LABEL_STEPS.find((step) => step * frameWidth >= MIN_RULER_LABEL_SPACING) ?? 1000;
  const rulerFrames: number[] = [];
  for (let f = zoom.firstVisibleFrame; f < zoom.lastVisibleFrame; f++) {
    if (rulerStep === 1 || f === 0 || (f + 1) % rulerStep === 0) rulerFrames.push(f);
  }
  const exportSize = getAnimationExportSize(exportFormat, timeline, dimensions);

  const canDecreaseSelectedCels = selectedSpans.some((s) => s.duration > 1);

  const renderCelActionsMenuItems = () => {
    if (!menuAvailability || !celActionsMenu) return null;
    const menuSpan = getCelSpanAtFrame(timeline, celActionsMenu.targetFrame, validLayerIds);
    const menuRowCls =
      'w-full px-3 py-1.5 text-left text-[11px] font-medium transition-colors text-ui-primary hover:bg-ui-control-hover disabled:text-ui-muted disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed cursor-pointer';
    return (
      <>
        <button
          type="button"
          data-testid="animation-cel-action-add-after"
          disabled={!menuAvailability.canAddAfter}
          onClick={() => handleTriggerCelAction('add-after')}
          className={menuRowCls}
        >
          {t('Add after')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-add-split-halfway"
          disabled={!menuAvailability.canSplitHalfway}
          onClick={() => handleTriggerCelAction('add-split-halfway')}
          className={menuRowCls}
        >
          {t('Add split halfway')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-add-split-current"
          disabled={!menuAvailability.canSplitAtCurrentFrame}
          onClick={() => handleTriggerCelAction('add-split-current')}
          className={menuRowCls}
        >
          {t('Add split at current frame')}
        </button>
        <div className="my-0.5 border-t border-ui-subtle" />
        <button
          type="button"
          data-testid="animation-cel-action-duplicate-after"
          disabled={!menuAvailability.canDuplicateAfter}
          onClick={() => handleTriggerCelAction('duplicate-after')}
          className={menuRowCls}
        >
          {t('Duplicate after')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-duplicate-split-halfway"
          disabled={!menuAvailability.canDuplicateSplitHalfway}
          onClick={() => handleTriggerCelAction('duplicate-split-halfway')}
          className={menuRowCls}
        >
          {t('Duplicate split halfway')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-duplicate-split-current"
          disabled={!menuAvailability.canDuplicateSplitAtCurrentFrame}
          onClick={() => handleTriggerCelAction('duplicate-split-current')}
          className={menuRowCls}
        >
          {t('Duplicate split at current frame')}
        </button>
        {onRenameCel && (
          <>
            <div className="my-0.5 border-t border-ui-subtle" />
            <button
              type="button"
              data-testid="animation-cel-action-rename"
              disabled={!menuSpan}
              onClick={() =>
                menuSpan &&
                startCelRename(
                  menuSpan.layerId,
                  celActionsMenu?.left ??
                    popupLeft(celActionsWrapRef.current?.getBoundingClientRect().left ?? 0)
                )
              }
              className={menuRowCls}
            >
              {t('Rename')}
            </button>
          </>
        )}
      </>
    );
  };

  return (
    <div
      ref={timelineRootRef}
      data-native-occluder="true"
      tabIndex={-1}
      className="absolute inset-x-0 bottom-0 z-40 bg-ui-panel border-t border-ui-default shadow-ui-floating flex flex-col select-none text-xs text-ui-primary outline-none"
    >
      {camera && isLookingThrough && viewportRef && navigation && (
        <CameraLookThrough
          camera={camera}
          frame={timeline.currentFrame}
          dimensions={dimensions}
          viewportRef={viewportRef}
          timelineRef={timelineRootRef}
          navigation={navigation}
        />
      )}

      {/* 1. Header & Transport Controls Dock */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-ui-subtle bg-ui-header">
        {/* Playback Transport */}
        <div className="flex items-center space-x-1.5">
          <button
            type="button"
            onClick={() => seekToFrame(0)}
            className="p-1 hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('First Frame (Home)')}
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => seekToFrame(timeline.currentFrame - 1)}
            className="p-1 hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('Previous Frame (Left Arrow)')}
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setIsPlaying(!isPlaying)}
            className={`py-1 px-2.5 rounded-ui-sm font-medium flex items-center space-x-1.5 transition-colors cursor-pointer ${
              isPlaying
                ? 'bg-ui-control-active text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-accent text-ui-accent-contrast hover:opacity-90'
            }`}
            title={t('Play / Pause (Alt+Space)')}
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span className="text-[11px] font-medium">{isPlaying ? t('Pause') : t('Play')}</span>
          </button>
          <button
            type="button"
            onClick={() => seekToFrame(timeline.currentFrame + 1)}
            className="p-1 hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('Next Frame (Right Arrow)')}
          >
            <ChevronRight className="w-4 h-4" />
          </button>

          {/* Loop Toggle */}
          <button
            type="button"
            onClick={() => onChangeTimeline({ ...timeline, loop: !timeline.loop })}
            className={`px-2 py-1 rounded-ui-sm text-[11px] transition-colors cursor-pointer ${
              timeline.loop
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Loop Playback')}
          >
            {t('Loop')}
          </button>

          {/* Frame Rate FPS Selector */}
          <div className="flex items-center space-x-1 bg-ui-input rounded-ui-sm px-2 py-0.5 border border-ui-subtle">
            <span className="text-[10px] text-ui-muted font-ui-mono">FPS</span>
            <select
              value={timeline.fps}
              onChange={(e) =>
                onChangeTimeline({
                  ...timeline,
                  fps: parseInt(e.target.value, 10),
                })
              }
              className="bg-transparent text-ui-primary font-ui-mono tabular-nums text-[11px] outline-none cursor-pointer"
            >
              {[6, 8, 12, 16, 24, 30, 60].map((rate) => (
                <option key={rate} value={rate} className="bg-ui-elevated text-ui-primary">
                  {rate} fps
                </option>
              ))}
            </select>
          </div>

          {/* Frame Ticker Counter */}
          <div className="font-ui-mono tabular-nums text-ui-primary bg-ui-input px-2.5 py-0.5 rounded-ui-sm border border-ui-subtle text-[11px] tracking-wider">
            {String(timeline.currentFrame + 1).padStart(3, '0')} / {String(timeline.totalFrames).padStart(3, '0')}
          </div>
        </div>

        {/* Cel & Onion Skin Tools */}
        <div className="flex items-center space-x-1.5">
          {/* Add Cel at Playhead + Split/Duplicate Cel Actions Split Button */}
          <div ref={celActionsWrapRef} className="relative flex items-center">
            <button
              type="button"
              data-testid="animation-add-cel-btn"
              onClick={() => {
                setCelActionsMenu(null);
                setSelectedCelStarts([]);
                onAddCel(timeline.currentFrame);
              }}
              className="px-2.5 py-1 bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-primary rounded-l-ui-sm text-[11px] font-medium transition-colors cursor-pointer"
              title={t('Add Cel at Playhead (Alt+C)')}
            >
              {t('+ Add Cel')}
            </button>
            <button
              type="button"
              data-testid="animation-cel-actions-btn"
              onClick={() => {
                setShowOnionSettings(false);
                setCelActionsMenu((prev) =>
                  prev?.anchor === 'header'
                    ? null
                    : { targetFrame: timeline.currentFrame, anchor: 'header' }
                );
              }}
              aria-expanded={celActionsMenu?.anchor === 'header'}
              aria-label={t('Split / Duplicate Cel')}
              className={`px-1 py-1 rounded-r-ui-sm border border-l-0 border-ui-subtle text-[11px] transition-colors cursor-pointer flex items-center justify-center ${
                celActionsMenu?.anchor === 'header'
                  ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border'
                  : 'bg-ui-control text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={t('Split / Duplicate Cel')}
            >
              <ChevronDown
                className={`w-3 h-3 transition-transform ${
                  celActionsMenu?.anchor === 'header' ? 'rotate-180' : ''
                }`}
              />
            </button>

            {celActionsMenu?.anchor === 'header' && (
              <div
                data-testid="animation-cel-actions-menu"
                data-native-occluder="true"
                role="menu"
                className="absolute bottom-full mb-2 right-0 w-56 bg-ui-elevated border border-ui-default rounded-ui-md py-1 shadow-ui-popover z-50 flex flex-col"
              >
                {renderCelActionsMenuItems()}
                <div className="my-0.5 border-t border-ui-subtle" />
                <label className="px-3 py-1.5 flex items-center gap-2 text-[11px] font-medium text-ui-primary hover:bg-ui-control-hover cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="animation-auto-create-cels"
                    checked={autoCreateCels}
                    onChange={(e) =>
                      uiStoreActions.updateAppSettings({
                        ...useUiStore.getState().appSettings,
                        autoCreateAnimationCels: e.target.checked,
                      })
                    }
                  />
                  <span>{t('New cel when drawing on an empty frame')}</span>
                </label>
                <label className="px-3 py-1.5 flex items-center gap-2 text-[11px] font-medium text-ui-primary hover:bg-ui-control-hover cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="animation-group-cels"
                    checked={groupCels}
                    onChange={(e) => {
                      uiStoreActions.updateAppSettings({
                        ...useUiStore.getState().appSettings,
                        groupAnimationCels: e.target.checked,
                      });
                      if (e.target.checked) onCollectCels?.();
                    }}
                  />
                  <span>{t('Keep cels in a folder')}</span>
                </label>
              </div>
            )}
          </div>

          <button
            type="button"
            data-testid="animation-add-audio-btn"
            disabled={isImportingAudio}
            onClick={() => audioInputRef.current?.click()}
            className="px-2 py-1 bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-primary rounded-ui-sm text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
            title={t('Add a sound file at the playhead')}
          >
            <Music className="w-3 h-3" />
            <span>{isImportingAudio ? t('Loading...') : t('+ Sound')}</span>
          </button>
          <input
            ref={audioInputRef}
            type="file"
            accept={AUDIO_FILE_ACCEPT}
            multiple
            hidden
            data-testid="animation-audio-input"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              void handleImportAudio(files);
            }}
          />

          <button
            type="button"
            data-testid="animation-camera-toggle"
            aria-pressed={hasCamera}
            onClick={toggleCamera}
            className={`px-2 py-1 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer ${
              hasCamera
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={
              hasCamera
                ? t('Turn the camera off (its keys are kept)')
                : t('Animate a camera: move, zoom and rotate the picture')
            }
          >
            <Video className="w-3 h-3" />
            <span>{t('Camera')}</span>
          </button>

          <button
            type="button"
            data-testid="animation-motion-add"
            disabled={!canAnimateActiveLayer}
            onClick={() => void animateActiveLayer()}
            className={`px-2 py-1 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              hasActiveLayerMotion
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Animate the active layer or folder: move, scale and rotate it')}
          >
            <Move className="w-3 h-3" />
            <span>{t('Motion')}</span>
          </button>

          <button
            type="button"
            data-testid="animation-symbol-create"
            disabled={!activeSymbol && !canAnimateActiveLayer}
            onClick={() =>
              activeSymbol
                ? selectSymbol(activeSymbol.layerId)
                : runSymbolAction({ type: 'create', layerId: activeLayerId })
            }
            className={`px-2 py-1 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              activeSymbol
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Give the active layer or folder several drawings and choose which one is shown')}
          >
            <Shapes className="w-3 h-3" />
            <span>{t('Symbol')}</span>
          </button>

          {/* Drag-Select Cels Mode Toggle */}
          <button
            type="button"
            data-testid="animation-drag-select-toggle"
            aria-pressed={isDragSelectMode}
            onClick={() => setIsDragSelectMode((v) => !v)}
            className={`px-2 py-1 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer ${
              isDragSelectMode
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Drag-Select Cels (or Shift+Drag across cels to batch-adjust frames)')}
          >
            <BoxSelect className="w-3 h-3" />
            <span>{t('Select')}</span>
          </button>

          {/* Delete Cel Button */}
          {currentCelId && (
            <button
              type="button"
              onClick={() => onDeleteCel(timeline.currentFrame)}
              className="p-1 hover:bg-ui-danger/15 text-ui-icon-muted hover:text-ui-danger rounded-ui-xs transition-colors cursor-pointer"
              title={t('Delete Cel from Current Frame')}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          {/* Onion Skin Direct Toggle + Quick Settings Popover */}
          <div ref={onionSettingsRef} className="relative flex items-center">
            <button
              type="button"
              data-testid="animation-onion-skin-toggle"
              onClick={() =>
                onChangeTimeline({
                  ...timeline,
                  onionSkin: {
                    ...timeline.onionSkin,
                    enabled: !timeline.onionSkin.enabled,
                  },
                })
              }
              aria-pressed={timeline.onionSkin.enabled}
              className={`px-2 py-1 rounded-l-ui-sm text-[11px] transition-colors cursor-pointer ${
                timeline.onionSkin.enabled
                  ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                  : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={
                timeline.onionSkin.enabled
                  ? t('Disable Onion Skinning')
                  : t('Enable Onion Skinning')
              }
            >
              {t('Onion Skin')}
            </button>
            <button
              type="button"
              data-testid="animation-onion-skin-settings-btn"
              onClick={() => setShowOnionSettings((v) => !v)}
              aria-expanded={showOnionSettings}
              aria-label={t('Configure Colored Onion Skinning')}
              className={`px-1 py-1 rounded-r-ui-sm border-l-0 text-[11px] transition-colors cursor-pointer flex items-center justify-center ${
                timeline.onionSkin.enabled
                  ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border hover:bg-ui-accent/20'
                  : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={t('Configure Colored Onion Skinning')}
            >
              <ChevronDown
                className={`w-3 h-3 transition-transform ${showOnionSettings ? 'rotate-180' : ''}`}
              />
            </button>

            {showOnionSettings && (
              <div
                data-testid="animation-onion-skin-popover"
                data-native-occluder="true"
                className="absolute bottom-full mb-2 right-0 bg-ui-elevated border border-ui-default rounded-ui-md p-3 shadow-ui-popover z-50 flex flex-col space-y-2.5 w-64"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-ui-primary text-xs">{t('Onion Skin')}</span>
                  <label className="flex items-center space-x-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={timeline.onionSkin.enabled}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            enabled: e.target.checked,
                          },
                        })
                      }
                    />
                    <span className="text-[10px] text-ui-muted">{t('Enabled')}</span>
                  </label>
                </div>

                {/* Prior Frames Settings */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span className="tabular-nums">
                    {t('Prior Frames ({count})', { count: timeline.onionSkin.prevFrames })}
                  </span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="color"
                      value={timeline.onionSkin.prevTint}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            prevTint: e.target.value,
                          },
                        })
                      }
                      className="w-5 h-5 rounded-ui-xs cursor-pointer border-0 bg-transparent"
                    />
                    <input
                      type="range"
                      min="0"
                      max="5"
                      value={timeline.onionSkin.prevFrames}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            prevFrames: parseInt(e.target.value, 10),
                          },
                        })
                      }
                      className="w-16"
                    />
                  </div>
                </div>

                {/* Next Frames Settings */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span className="tabular-nums">
                    {t('Next Frames ({count})', { count: timeline.onionSkin.nextFrames })}
                  </span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="color"
                      value={timeline.onionSkin.nextTint}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            nextTint: e.target.value,
                          },
                        })
                      }
                      className="w-5 h-5 rounded-ui-xs cursor-pointer border-0 bg-transparent"
                    />
                    <input
                      type="range"
                      min="0"
                      max="5"
                      value={timeline.onionSkin.nextFrames}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            nextFrames: parseInt(e.target.value, 10),
                          },
                        })
                      }
                      className="w-16"
                    />
                  </div>
                </div>

                {/* Base Opacity */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span>{t('Opacity')}</span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="range"
                      min="0.1"
                      max="0.8"
                      step="0.05"
                      value={timeline.onionSkin.opacity}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            opacity: parseFloat(e.target.value),
                          },
                        })
                      }
                      className="w-24"
                    />
                    <span className="font-ui-mono tabular-nums text-[10px] w-7 text-right text-ui-muted">
                      {Math.round(timeline.onionSkin.opacity * 100)}%
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Total Frames Adjuster */}
          <div className="flex items-center space-x-1 bg-ui-input rounded-ui-sm px-1.5 py-0.5 border border-ui-subtle">
            <span className="text-[10px] text-ui-muted">{t('Total')}</span>
            <input
              type="number"
              min="2"
              max={MAX_ANIMATION_FRAMES}
              data-testid="animation-total-frames-input"
              value={totalFramesDraft ?? timeline.totalFrames}
              onChange={(e) => {
                // Arrow buttons apply at once; a typed number only when it is complete
                const step = Math.abs(parseInt(e.target.value, 10) - timeline.totalFrames);
                if (step === 1) applyTotalFrames(e.target.value);
                else setTotalFramesDraft(e.target.value);
              }}
              onBlur={() => {
                if (totalFramesDraft !== null) applyTotalFrames(totalFramesDraft);
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
              }}
              className="w-12 bg-transparent font-ui-mono tabular-nums text-ui-primary text-center text-[11px] outline-none"
            />
          </div>

          {/* Export Video Modal Button */}
          <button
            type="button"
            onClick={() => setShowExportModal(true)}
            className="px-2.5 py-1 bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-primary rounded-ui-sm text-[11px] font-medium transition-colors cursor-pointer"
            title={t('Export Animation')}
          >
            {t('Export')}
          </button>

          {/* Close Timeline */}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="p-1 text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-xs transition-colors cursor-pointer"
              title={t('Close Timeline Dock')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 2. Interactive Scrubber & Rearrangeable Cel Timeline Track */}
      <div className="px-3 py-2 flex flex-col space-y-1.5 bg-ui-void">
        <div className="flex rounded-ui-sm border border-ui-default bg-ui-input overflow-hidden">
          {(visibleRows > 0 || hasCelRows) && (
            <div
              ref={audioHeadersRef}
              style={{ maxHeight: celAreaHeight + visibleRows * AUDIO_ROW_HEIGHT }}
              className="w-28 shrink-0 border-r border-ui-default overflow-hidden flex flex-col"
            >
              <div
                style={{ height: celAreaHeight }}
                className="sticky top-0 z-10 bg-ui-input shrink-0 flex flex-col"
              >
                {hasCelRows && (
                  <>
                    <div className="h-5 shrink-0 border-b border-ui-subtle bg-ui-header" />
                    {renderCelRowHeaders(rowsAbove)}
                    <div
                      data-testid="animation-cel-row-selected"
                      className="h-[42px] shrink-0 px-2 flex items-center text-[10px] bg-ui-accent-subtle text-ui-accent"
                    >
                      <span className="truncate">
                        {layerNameById.get(selectedRowId) ?? t('Cels')}
                      </span>
                    </div>
                    {renderCelRowHeaders(rowsBelow)}
                  </>
                )}
              </div>
              {hasCamera && (
                <CameraTrackHeader isSelected={isCameraSelected} onSelect={selectCamera} />
              )}
              <LayerTrackHeaders
                tracks={layerTracks}
                layerNames={layerNameById}
                restingLayerIds={restingLayerIds}
                editedSymbolIds={editedSymbolIds}
                isSelected={isTrackSelected}
                onSelect={selectTrack}
              />
              <AudioTrackHeaders
                clips={audioClips}
                selectedId={selectedAudioId}
                onSelect={selectAudioClip}
                onChange={changeAudioClip}
              />
            </div>
          )}
          <div
            ref={zoom.viewportRef}
            onScroll={(e) => {
              zoom.onScroll();
              if (audioHeadersRef.current) {
                audioHeadersRef.current.scrollTop = e.currentTarget.scrollTop;
              }
            }}
            style={
              rowCount > visibleRows
                ? {
                    maxHeight:
                      celAreaHeight + visibleRows * AUDIO_ROW_HEIGHT + SCROLLBAR_HEIGHT,
                  }
                : undefined
            }
            className="flex-1 min-w-0 overflow-x-auto"
          >
            <div
              ref={scrubberRef}
              style={{
                minWidth: `${zoom.trackMinWidth}px`,
                width: '100%',
                height: celAreaHeight + rowCount * AUDIO_ROW_HEIGHT,
              }}
              className="relative overflow-clip"
            >
              {/* The ruler and the cels stay in place while many rows are scrolled */}
              <div
                style={{ height: celAreaHeight }}
                className="sticky top-0 z-20 bg-ui-input flex flex-col justify-between"
              >
                {/* Top Frame Tick Ruler (always scrubs playhead) */}
                <div
                  data-testid="animation-frame-ruler"
                  onPointerDown={handleRulerPointerDown}
                  className="relative h-5 border-b border-ui-subtle bg-ui-header shrink-0 cursor-pointer"
                >
                  {rulerFrames.map((f) => (
                    <div
                      key={f}
                      style={{
                        left: `${(f / displayTimeline.totalFrames) * 100}%`,
                        width: rulerStep === 1 ? `${100 / displayTimeline.totalFrames}%` : undefined,
                      }}
                      className={`absolute inset-y-0 border-ui-subtle flex items-center text-[9px] font-ui-mono tabular-nums select-none ${
                        rulerStep === 1 ? 'border-r justify-center' : 'border-l pl-0.5'
                      } ${
                        f === 0 || (f + 1) % 5 === 0
                          ? 'text-ui-primary font-semibold'
                          : 'text-ui-muted text-[8px]'
                      }`}
                    >
                      {f + 1}
                    </div>
                  ))}
                </div>

                {renderCelRows(rowsAbove)}

                {/* Cel Slots Background Grid + Contiguous Rearrangeable Cel Spans */}
                <div
                  data-testid="animation-cel-track"
                  onPointerDown={handleTrackPointerDown}
                  style={
                    frameWidth >= 6
                      ? columnLines(
                          displayTimeline.totalFrames,
                          'var(--ui-border-subtle)',
                          frameWidth >= 16 ? 'var(--ui-text-disabled)' : undefined
                        )
                      : undefined
                  }
                  className={`relative h-[42px] shrink-0 ${
                    isDragSelectMode ? 'cursor-crosshair' : 'cursor-pointer'
                  }`}
                >
                  {/* Current Frame Highlight */}
                  <div
                    className="absolute inset-y-0 bg-ui-accent/8 pointer-events-none"
                    style={{
                      left: `${(displayTimeline.currentFrame / displayTimeline.totalFrames) * 100}%`,
                      width: `${100 / displayTimeline.totalFrames}%`,
                    }}
                  />

                  {/* Contiguous Cel Span Blocks (draggable to rearrange, right-edge resizable, Shift/Select-mode drag-selectable, right-click to split/duplicate) */}
                  {celSpans.map((span) => {
                    if (
                      span.startFrame >= zoom.lastVisibleFrame ||
                      span.startFrame + span.duration <= zoom.firstVisibleFrame
                    ) {
                      return null;
                    }
                    const spanWidth = span.duration * frameWidth;
                    // Little room: a name the user gave matters more than the frame count
                    const isNarrow = spanWidth < 84;
                    const showName = !isNarrow || renamedLayerIds.has(span.layerId);
                    const showCount = !isNarrow || !showName || (span.duration > 1 && spanWidth >= 56);
                    const isCurrentSpan =
                      displayTimeline.currentFrame >= span.startFrame &&
                      displayTimeline.currentFrame < span.startFrame + span.duration;
                    const isSelectedSpan = selectedStartSet.has(span.startFrame);
                    const isBeingDragged =
                      dragPreview !== null &&
                      ((dragPreview.mode === 'batch-resize' && isSelectedSpan) ||
                        (dragPreview.layerId === span.layerId &&
                          span.startFrame === dragPreview.activeStartFrame));
                    const layerName =
                      layerNameById.get(span.layerId) ||
                      t('Cel {index}', { index: span.celIndex });
                    const startNum = span.startFrame + 1;
                    const endNum = span.startFrame + span.duration;
                    const frameRangeLabel =
                      span.duration > 1 ? `F${startNum}–F${endNum}` : `F${startNum}`;
                    const tooltip =
                      span.duration > 1
                        ? t('{name} · {range} ({count} frames) — Drag to rearrange, drag right edge to adjust frame count', {
                            name: layerName,
                            range: frameRangeLabel,
                            count: span.duration,
                          })
                        : t('{name} · {range} (1 frame) — Drag to rearrange, drag right edge to adjust frame count', {
                            name: layerName,
                            range: frameRangeLabel,
                          });

                    return (
                      <div
                        key={`${span.layerId}-${span.startFrame}`}
                        data-testid={`animation-cel-span-${span.startFrame}`}
                        data-cel-layer-id={span.layerId}
                        data-cel-start-frame={span.startFrame}
                        data-cel-duration={span.duration}
                        data-cel-selected={isSelectedSpan ? 'true' : 'false'}
                        style={{
                          left: `${(span.startFrame / displayTimeline.totalFrames) * 100}%`,
                          width: `${(span.duration / displayTimeline.totalFrames) * 100}%`,
                        }}
                        onPointerDown={(e) => handleCelBodyPointerDown(e, span)}
                        onDoubleClick={(e) => startCelRename(span.layerId, popupLeft(e.clientX))}
                        onContextMenu={(e) => handleCelContextMenu(e, span)}
                        title={tooltip}
                        className={`group absolute top-1 bottom-1 z-10 select-none ${
                          spanWidth >= 12 ? 'px-0.5' : ''
                        } ${
                          isDragSelectMode
                            ? 'cursor-crosshair'
                            : isBeingDragged
                              ? 'z-20 cursor-grabbing'
                              : 'cursor-grab'
                        }`}
                      >
                        <div
                          className={`relative w-full h-full rounded-ui-xs flex items-center justify-between overflow-hidden transition-colors border ${
                            spanWidth >= 16 ? 'pl-1 pr-2' : ''
                          } ${
                            isCurrentSpan
                              ? 'bg-ui-accent text-ui-accent-contrast border-transparent font-semibold shadow-sm'
                              : isSelectedSpan
                                ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent font-medium shadow-sm'
                                : 'bg-ui-control text-ui-primary hover:bg-ui-control-hover border-ui-default'
                          } ${
                            isSelectedSpan
                              ? 'ring-2 ring-ui-accent ring-offset-1 ring-offset-ui-input'
                              : ''
                          } ${isBeingDragged ? 'ring-2 ring-ui-accent-border brightness-110' : ''}`}
                        >
                          {/* Subtle internal frame-boundary ticks for multi-frame held cels */}
                          {span.duration > 1 && frameWidth >= 6 && (
                            <div
                              style={columnLines(span.duration, 'currentColor')}
                              className={`absolute inset-x-0 top-1 bottom-1 pointer-events-none ${
                                isCurrentSpan ? 'opacity-20' : 'opacity-10'
                              }`}
                            />
                          )}

                          {/* Drawing Label + Per-Cel Frame Count Badge (as much as fits) */}
                          {spanWidth >= 16 && showName && (
                            <div className="flex items-center gap-0.5 min-w-0 relative z-[1]">
                              {!isNarrow && <GripVertical className="w-2.5 h-2.5 opacity-50 shrink-0" />}
                              <span
                                data-testid={`animation-cel-name-${span.startFrame}`}
                                className="text-[9px] truncate leading-none"
                              >
                                {layerName}
                              </span>
                            </div>
                          )}
                          {spanWidth >= 16 && showCount && (
                            <span
                              data-testid={`animation-cel-frame-count-${span.startFrame}`}
                              className={`relative z-[1] font-ui-mono tabular-nums text-[9px] leading-none ${
                                showName
                                  ? `shrink-0 ml-1 px-1 py-0.5 rounded-ui-xs ${
                                      isCurrentSpan
                                        ? 'bg-black/20 text-current'
                                        : 'bg-ui-input text-ui-secondary border border-ui-subtle'
                                    }`
                                  : 'w-full text-center truncate'
                              }`}
                            >
                              {span.duration}f
                            </span>
                          )}

                          {/* Right-edge Resize Handle for adjusting this cel's frame count (or all selected cels together) */}
                          {spanWidth >= 16 && (
                            <div
                              data-testid={`animation-cel-resize-handle-${span.startFrame}`}
                              onDoubleClick={(e) => e.stopPropagation()}
                              onPointerDown={(e) => handleCelResizePointerDown(e, span)}
                              title={
                                isMultiSelected && isSelectedSpan
                                  ? t('Drag edge to adjust frame count of all {count} selected cels', {
                                      count: selectedSpans.length,
                                    })
                                  : t('Drag edge to adjust frame count')
                              }
                              className={`absolute top-0 bottom-0 right-0 w-2 z-[2] cursor-ew-resize flex items-center justify-center ${
                                isCurrentSpan
                                  ? 'hover:bg-black/20'
                                  : 'hover:bg-ui-accent/25'
                              }`}
                            >
                              <div
                                className={`w-[2px] h-3.5 rounded-full transition-opacity ${
                                  isCurrentSpan
                                    ? 'bg-current opacity-40 group-hover:opacity-90'
                                    : 'bg-ui-muted opacity-40 group-hover:opacity-100'
                                }`}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {/* Live Marquee Drag-Selection Band */}
                  {selectionMarquee && (() => {
                    const lo = Math.min(selectionMarquee.startFrame, selectionMarquee.endFrame);
                    const hi = Math.max(selectionMarquee.startFrame, selectionMarquee.endFrame);
                    return (
                      <div
                        data-testid="animation-cel-marquee"
                        className="absolute top-0.5 bottom-0.5 z-20 pointer-events-none rounded-ui-xs border border-ui-accent bg-ui-accent/20"
                        style={{
                          left: `${(lo / displayTimeline.totalFrames) * 100}%`,
                          width: `${((hi - lo + 1) / displayTimeline.totalFrames) * 100}%`,
                        }}
                      />
                    );
                  })()}
                </div>

                {renderCelRows(rowsBelow)}
              </div>

              {activeCamera && (
                <KeyTrackRow
                  testId="animation-camera"
                  track={activeCamera}
                  keyTitle={t('Camera key — drag to another frame')}
                  isSelected={isCameraSelected}
                  onSelect={selectCamera}
                  onChange={changeCamera}
                  {...trackView}
                />
              )}
              <LayerTrackRows
                tracks={layerTracks}
                layerNames={layerNameById}
                isSelected={isTrackSelected}
                onSelect={selectTrack}
                onChangeMotion={changeMotion}
                onChangeSymbol={changeSymbol}
                {...trackView}
              />
              {audioClips.length > 0 && (
                <AudioTrackRows
                  clips={audioClips}
                  sources={audioSources}
                  selectedId={selectedAudioId}
                  fps={timeline.fps}
                  totalFrames={displayTimeline.totalFrames}
                  frameWidth={frameWidth}
                  firstVisibleFrame={zoom.firstVisibleFrame}
                  lastVisibleFrame={zoom.lastVisibleFrame}
                  onSelect={selectAudioClip}
                  onChange={changeAudioClip}
                  onSeek={handleScrub}
                />
              )}

              {/* Scrub Playhead Line */}
              <div
                className="absolute top-0 bottom-0 pointer-events-none z-30 transition-all duration-75 flex flex-col items-center"
                style={{
                  left: `${((displayTimeline.currentFrame + 0.5) / displayTimeline.totalFrames) * 100}%`,
                  transform: 'translateX(-50%)',
                }}
              >
                <div className="w-2.5 h-1.5 bg-ui-danger rounded-b" />
                <div className="w-[1.5px] h-full bg-ui-danger" />
              </div>
            </div>
          </div>
        </div>

        {/* Right-click Cel Context Menu (Split / Duplicate) */}
        {celActionsMenu?.anchor === 'context' && (
          <div
            ref={celContextMenuRef}
            data-testid="animation-cel-actions-menu"
            data-native-occluder="true"
            role="menu"
            style={{ left: `${celActionsMenu.left ?? 12}px`, bottom: popupBottom }}
            className="absolute w-56 bg-ui-elevated border border-ui-default rounded-ui-md py-1 shadow-ui-popover z-50 flex flex-col"
          >
            {renderCelActionsMenuItems()}
          </div>
        )}

        {celRename && (
          <div
            data-native-occluder="true"
            style={{ left: `${celRename.left}px`, bottom: popupBottom }}
            className="absolute w-56 bg-ui-elevated border border-ui-default rounded-ui-md p-1.5 shadow-ui-popover z-50"
          >
            <input
              ref={celRenameInputRef}
              type="text"
              data-testid="animation-cel-rename-input"
              aria-label={t('Cel name')}
              defaultValue={celRename.currentName}
              maxLength={120}
              onBlur={() => finishCelRename(true)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') finishCelRename(true);
                else if (e.key === 'Escape') finishCelRename(false);
              }}
              className="w-full bg-ui-input border border-ui-subtle rounded-ui-sm px-2 py-1 text-[11px] text-ui-primary outline-none focus:border-ui-accent-border"
            />
          </div>
        )}

        {/* Cel Info, Frame Count & Rearrangement Bar (switches to Batch Frame Control when multiple cels are selected) */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-ui-muted px-1">
          <div className="flex items-center flex-wrap gap-2">
            {selectedAudio ? (
              <AudioClipControls
                key={selectedAudio.id}
                clip={selectedAudio}
                fps={timeline.fps}
                totalFrames={timeline.totalFrames}
                onChange={changeAudioClip}
                onFitTimeline={() =>
                  applyTotalFrames(String(getFramesForAudioClip(selectedAudio, timeline.fps)))
                }
                onDelete={deleteSelectedAudio}
              />
            ) : selectedMotion ? (
              <MotionControls
                key={selectedMotion.layerId}
                motion={selectedMotion}
                layerName={layerNameById.get(selectedMotion.layerId) ?? ''}
                frame={timeline.currentFrame}
                onChange={changeMotion}
                onDelete={() => deleteMotion(selectedMotion.layerId)}
              />
            ) : selectedSymbol ? (
              <SymbolControls
                key={selectedSymbol.layerId}
                symbol={selectedSymbol}
                layerName={layerNameById.get(selectedSymbol.layerId) ?? ''}
                drawings={getSymbolDrawings(layers, selectedSymbol.layerId).map(({ baseLayer }) => ({
                  id: baseLayer.id,
                  name: layerNameById.get(baseLayer.id) ?? '',
                }))}
                shownId={shownDrawings.get(selectedSymbol.layerId) ?? null}
                frame={timeline.currentFrame}
                onChoose={(drawing) => chooseDrawing(selectedSymbol, drawing)}
                onAdd={() => runSymbolAction({ type: 'add', symbolId: selectedSymbol.layerId })}
                onDuplicate={(drawingId) =>
                  runSymbolAction({
                    type: 'duplicate',
                    symbolId: selectedSymbol.layerId,
                    drawingId,
                  })
                }
                onChange={changeSymbol}
                onDelete={() => deleteSymbol(selectedSymbol.layerId)}
              />
            ) : isCameraSelected && camera ? (
              <CameraControls
                camera={camera}
                frame={timeline.currentFrame}
                canvas={dimensions}
                onChange={changeCamera}
              />
            ) : isMultiSelected ? (
              <>
                <span
                  data-testid="animation-multi-cel-badge"
                  className="px-1.5 py-0.5 rounded-ui-xs bg-ui-accent-subtle text-ui-accent border border-ui-accent-border font-medium font-ui-mono tabular-nums"
                >
                  {t('{count} cels selected', { count: selectedSpans.length })}
                </span>

                {/* Batch Simultaneous Frame Count Control */}
                <div
                  data-testid="animation-batch-duration-control"
                  className="flex items-center gap-0.5 bg-ui-input border border-ui-accent-border rounded-ui-sm px-1 py-0.5"
                >
                  <span className="text-[10px] text-ui-muted px-1">{t('Frames')}</span>
                  <button
                    type="button"
                    data-testid="animation-batch-duration-dec"
                    disabled={!canDecreaseSelectedCels}
                    onClick={() => handleAdjustSelectedCelsDuration(-1)}
                    className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    title={t('Remove 1 frame from all selected cels')}
                  >
                    <Minus className="w-2.5 h-2.5" />
                  </button>
                  <input
                    type="number"
                    data-testid="animation-batch-duration-input"
                    aria-label={t('Selected Cels Frame Count')}
                    placeholder="—"
                    min={1}
                    max={MAX_ANIMATION_FRAMES}
                    value={batchDurationDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setBatchDurationDraft(raw);
                      const parsed = parseInt(raw, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        handleSetSelectedCelsDuration(parsed);
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(batchDurationDraft, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        handleSetSelectedCelsDuration(parsed);
                      }
                    }}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') {
                        const parsed = parseInt(batchDurationDraft, 10);
                        if (Number.isFinite(parsed) && parsed >= 1) {
                          handleSetSelectedCelsDuration(parsed);
                        }
                        (e.currentTarget as HTMLInputElement).blur();
                      }
                    }}
                    className="w-8 bg-transparent font-ui-mono tabular-nums text-[10px] text-ui-primary text-center outline-none"
                  />
                  <span className="text-[9px] font-ui-mono text-ui-muted pr-0.5">f</span>
                  <button
                    type="button"
                    data-testid="animation-batch-duration-inc"
                    onClick={() => handleAdjustSelectedCelsDuration(1)}
                    className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    title={t('Add 1 frame to all selected cels')}
                  >
                    <Plus className="w-2.5 h-2.5" />
                  </button>
                </div>

                <button
                  type="button"
                  data-testid="animation-clear-selection-btn"
                  onClick={() => setSelectedCelStarts([])}
                  className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer"
                  title={t('Clear Cel Selection (Esc)')}
                >
                  {t('Clear')}
                </button>
              </>
            ) : (
              <>
                <span>
                  {t('Active Cel:')}{' '}
                  {currentCelLayer ? (
                    <span className="text-ui-accent font-medium font-ui-mono">
                      {displayLayerName(currentCelLayer.name)}
                    </span>
                  ) : (
                    <span className="text-ui-muted italic">
                      {autoCreateCels
                        ? t('None (Drawing creates new frame cel)')
                        : t('None (Alt+C adds a cel)')}
                    </span>
                  )}
                </span>

                {activeSpan && (
                  <>
                    <span className="text-[10px] font-ui-mono tabular-nums text-ui-secondary">
                      {activeSpan.duration > 1
                        ? `F${activeSpan.startFrame + 1}–F${activeSpan.startFrame + activeSpan.duration}`
                        : `F${activeSpan.startFrame + 1}`}
                    </span>

                    {/* Per-Cel Frame Count Control */}
                    <div
                      data-testid="animation-cel-duration-control"
                      className="flex items-center gap-0.5 bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5"
                    >
                      <span className="text-[10px] text-ui-muted px-1">{t('Frames')}</span>
                      <button
                        type="button"
                        data-testid="animation-cel-duration-dec"
                        disabled={activeSpan.duration <= 1}
                        onClick={() => handleChangeActiveCelDuration(activeSpan.duration - 1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Decrease cel frame count (-1 frame)')}
                      >
                        <Minus className="w-2.5 h-2.5" />
                      </button>
                      <input
                        type="number"
                        data-testid="animation-cel-duration-input"
                        aria-label={t('Cel Frame Count')}
                        min={1}
                        max={MAX_ANIMATION_FRAMES}
                        value={durationDraft}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setDurationDraft(raw);
                          const parsed = parseInt(raw, 10);
                          if (Number.isFinite(parsed) && parsed >= 1) {
                            handleChangeActiveCelDuration(parsed);
                          }
                        }}
                        onBlur={() => {
                          const parsed = parseInt(durationDraft, 10);
                          if (Number.isFinite(parsed) && parsed >= 1) {
                            handleChangeActiveCelDuration(parsed);
                          } else {
                            setDurationDraft(String(activeSpan.duration));
                          }
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (isImeComposing(e)) return;
                          if (e.key === 'Enter') {
                            const parsed = parseInt(durationDraft, 10);
                            if (Number.isFinite(parsed) && parsed >= 1) {
                              handleChangeActiveCelDuration(parsed);
                            } else {
                              setDurationDraft(String(activeSpan.duration));
                            }
                            (e.currentTarget as HTMLInputElement).blur();
                          }
                        }}
                        className="w-8 bg-transparent font-ui-mono tabular-nums text-[10px] text-ui-primary text-center outline-none"
                      />
                      <span className="text-[9px] font-ui-mono text-ui-muted pr-0.5">f</span>
                      <button
                        type="button"
                        data-testid="animation-cel-duration-inc"
                        disabled={activeSpan.startFrame + activeSpan.duration >= MAX_ANIMATION_FRAMES}
                        onClick={() => handleChangeActiveCelDuration(activeSpan.duration + 1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Increase cel frame count (+1 frame)')}
                      >
                        <Plus className="w-2.5 h-2.5" />
                      </button>
                    </div>

                    {/* Rearrange Cel Earlier / Later Controls */}
                    <div
                      data-testid="animation-cel-move-control"
                      className="flex items-center gap-0.5 bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5"
                    >
                      <span className="text-[10px] text-ui-muted px-1">{t('Reorder')}</span>
                      <button
                        type="button"
                        data-testid="animation-cel-move-left"
                        disabled={activeSpan.startFrame <= 0}
                        onClick={() => handleNudgeActiveCel(-1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Move Drawing Earlier (Shift+←)')}
                      >
                        <ArrowLeft className="w-2.5 h-2.5" />
                      </button>
                      <button
                        type="button"
                        data-testid="animation-cel-move-right"
                        disabled={
                          activeSpan.startFrame + activeSpan.duration >= displayTimeline.totalFrames
                        }
                        onClick={() => handleNudgeActiveCel(1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Move Drawing Later (Shift+→)')}
                      >
                        <ArrowRight className="w-2.5 h-2.5" />
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          <div className="flex items-center space-x-2 text-ui-muted">
            <button
              type="button"
              data-testid="animation-add-track-btn"
              disabled={celRows.length >= MAX_CEL_TRACKS}
              onClick={() => {
                setSelectedCelStarts([]);
                setCelActionsMenu(null);
                deselectTracks();
                onAddCelTrack?.();
              }}
              className="px-1.5 py-0.5 whitespace-nowrap bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-primary rounded-ui-sm text-[10px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
              title={t('Add a track with its own cels above the others. Each track is a folder in the Layers panel')}
            >
              {t('+ Track')}
            </button>
            {dragPreview?.mode === 'batch-resize' ? (
              <span className="text-ui-accent font-ui-mono tabular-nums font-medium">
                {t('Adjusting {count} cels ({delta}f) · Esc to cancel', {
                  count: effectiveSelectedStarts.length,
                  delta:
                    (dragPreview.batchDelta ?? 0) >= 0
                      ? `+${dragPreview.batchDelta ?? 0}`
                      : String(dragPreview.batchDelta ?? 0),
                })}
              </span>
            ) : dragPreview && draggedSpan ? (
              <span className="text-ui-accent font-ui-mono tabular-nums font-medium">
                {dragPreview.mode === 'move'
                  ? t('Moving to {range} ({count}f) · Esc to cancel', {
                      range:
                        draggedSpan.duration > 1
                          ? `F${draggedSpan.startFrame + 1}–F${draggedSpan.startFrame + draggedSpan.duration}`
                          : `F${draggedSpan.startFrame + 1}`,
                      count: draggedSpan.duration,
                    })
                  : t('Duration: {count}f · Esc to cancel', { count: draggedSpan.duration })}
              </span>
            ) : isMultiSelected ? (
              <span>
                {t('Click +/- or drag any selected edge to adjust frames together · Esc to clear')}
              </span>
            ) : (
              <>
                <span className="font-ui-mono tabular-nums text-ui-secondary">
                  {t('{count} cels', { count: celSpans.length })}
                </span>
                <span>·</span>
                <span>{t('Shift+Drag to multi-select · Right-click cel to split/duplicate')}</span>
                <span>·</span>
                <span>{t('Alt+Space: Play/Pause')}</span>
              </>
            )}
            <div
              className="flex items-center gap-0.5 bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5"
              title={t('Timeline zoom (Ctrl+wheel)')}
            >
              <button
                type="button"
                data-testid="animation-timeline-zoom-out"
                aria-label={t('Zoom Out')}
                disabled={!zoom.canZoomOut}
                onClick={() => zoom.zoomBy(1 / 1.5)}
                className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
              >
                <Minus className="w-2.5 h-2.5" />
              </button>
              <input
                type="range"
                min="0"
                max="1"
                step="0.01"
                aria-label={t('Timeline zoom (Ctrl+wheel)')}
                value={zoom.zoomPosition}
                onChange={(e) => zoom.setZoomPosition(parseFloat(e.target.value))}
                className="w-20"
              />
              <button
                type="button"
                data-testid="animation-timeline-zoom-in"
                aria-label={t('Zoom In')}
                disabled={!zoom.canZoomIn}
                onClick={() => zoom.zoomBy(1.5)}
                className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
              >
                <Plus className="w-2.5 h-2.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 3. Export Modal */}
      {showExportModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-ui-overlay flex items-center justify-center"
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              closeExportModal();
            }
          }}
        >
          <div className="bg-ui-elevated border border-ui-default rounded-ui-lg p-4 shadow-ui-popover w-80 flex flex-col space-y-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-ui-primary">{t('Export Animation')}</span>
              <button
                type="button"
                onClick={closeExportModal}
                aria-label={isExporting ? t('Cancel') : t('Close')}
                className="p-1 text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-xs transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex flex-col space-y-1.5">
              <label className="text-[11px] text-ui-muted">{t('Format')}</label>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                {(
                  [
                    ['gif', 'Animated GIF'],
                    ['apng', 'Animated PNG'],
                    ['mp4', 'MP4 Video'],
                    ['webm', 'WebM Video'],
                    ['mov', 'MOV (ProRes 4444)'],
                    ['png-zip', 'PNG Sequence (.zip)'],
                  ] as Array<[AnimationExportFormat, string]>
                ).map(([fmt, label]) => (
                  <button
                    key={fmt}
                    type="button"
                    disabled={isExporting || unsupportedFormats.includes(fmt)}
                    title={
                      unsupportedFormats.includes(fmt)
                        ? t('This system has no encoder for this video format. Try another one.')
                        : undefined
                    }
                    onClick={() => {
                      setExportFormat(fmt);
                      setExportError(null);
                    }}
                    className={`py-1.5 px-2.5 rounded-ui-sm text-left border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      exportFormat === fmt
                        ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent font-medium'
                        : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                    }`}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>

            <div className="text-[11px] text-ui-secondary space-y-1 bg-ui-input p-2.5 rounded-ui-sm border border-ui-subtle font-ui-mono tabular-nums">
              <div>
                {t('Resolution: {width} × {height} px', {
                  width: exportSize.width,
                  height: exportSize.height,
                })}
              </div>
              <div>{t('Frame Rate: {fps} FPS', { fps: timeline.fps })}</div>
              <div>{t('Total Frames: {count}', { count: timeline.totalFrames })}</div>
              {exportFormat === 'mp4' && <div>{t('MP4 has no transparency: empty areas turn white')}</div>}
              {exportFormat === 'mov' && (
                <div>{t('For Premiere and other video editors. Large files.')}</div>
              )}
            </div>

            {canHidePaper && (
              <label className="flex items-center gap-2 text-[11px] text-ui-primary cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="animation-export-hide-background"
                  checked={isPaperHidden}
                  disabled={isExporting}
                  onChange={(e) => setHideBackground(e.target.checked)}
                />
                <span>{t('Transparent background')}</span>
              </label>
            )}

            {hasMovement && (
              <label className="flex items-center justify-between gap-2 text-[11px] text-ui-primary">
                <span>{t('Motion Blur')}</span>
                <select
                  data-testid="animation-export-motion-blur"
                  title={t('Blurs layers and the camera while they move between keys')}
                  value={motionBlur}
                  disabled={isExporting}
                  onChange={(e) => setMotionBlur(e.target.value as MotionBlurStrength)}
                  className={trackSelectCls}
                >
                  {MOTION_BLUR_LABELS.map(([strength, label]) => (
                    <option key={strength} value={strength}>
                      {tc('motionBlur', label)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {audioClips.some(isAudible) &&
              (silentFormats.includes(exportFormat) ? (
                <div className="text-[11px] text-ui-muted">
                  {exportFormat === 'gif' || exportFormat === 'apng'
                    ? t('This format has no sound')
                    : t("This system can't add sound to this format")}
                </div>
              ) : (
                <label className="flex items-center gap-2 text-[11px] text-ui-primary cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="animation-export-include-audio"
                    checked={includeAudio}
                    disabled={isExporting}
                    onChange={(e) => setIncludeAudio(e.target.checked)}
                  />
                  <span>
                    {exportFormat === 'png-zip'
                      ? t('Add the sound as audio.wav')
                      : t('Include sound')}
                  </span>
                </label>
              ))}

            {exportError && (
              <div
                role="alert"
                data-testid="animation-export-error"
                className="text-[11px] text-ui-danger bg-ui-danger/10 border border-ui-danger/30 rounded-ui-sm p-2.5 break-words select-text"
              >
                {t('Export failed')}: {exportError}
              </div>
            )}

            <button
              type="button"
              onClick={handleExport}
              disabled={isExporting}
              className="w-full py-1.5 bg-ui-accent text-ui-accent-contrast hover:opacity-90 font-medium rounded-ui-sm text-xs transition-opacity disabled:opacity-50 cursor-pointer"
            >
              {isExporting ? exportProgress || t('Exporting...') : t('Start Export')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
