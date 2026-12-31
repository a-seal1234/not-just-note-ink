import React, { useEffect, useRef, useState } from 'react';
import { TipOutline } from '../../utils/brushOutline';
import { useNativeDiagnostics, useToolStore } from '../../stores';
import { StraightRulerOverlay } from '../StraightRulerOverlay';
import { PerspectiveRulerOverlay } from '../PerspectiveRulerOverlay';
import { SymmetryRulerOverlay } from '../SymmetryRulerOverlay';
import { CanvasGridOverlay } from '../CanvasGridOverlay';
import { PrintGuidesOverlay } from '../PrintGuidesOverlay';
import { CanvasTipCaptureOverlay } from '../CanvasTipCaptureOverlay';
import { notifyOccludersDirty } from '../focus/focusHudUtils';

const LazyAnimationTimeline = React.lazy(() =>
  import('../AnimationTimeline').then((m) => ({ default: m.AnimationTimeline }))
);
import {
  CAMERA_CHANGE_EVENT,
  CameraTransformState,
  CanvasNavigationHandle,
  isCanvasOffscreen,
} from '../../hooks/useCanvasNavigation';
import { shortcutManager } from '../../utils/shortcutManager';
import { CanvasDimensions, usesFillBrush } from '../../types/editor';
import { CanvasAreaProps } from './types';
import { QuickPalettePopover } from './QuickPalettePopover';
import { useI18n } from '../../i18n';
import type { NativeEngineDiagnostics } from '../../utils/nativeEngineBridge';
import { nativeGpuBackendLabel } from '../../utils/nativeGpuApi';
import { nativeEngineGenericName } from '../../utils/performanceManager';

export {
  computeSymmetryGuideAxes,
  type SymmetryGuideConfig,
  type SymmetryGuideSegment,
} from '../SymmetryRulerOverlay';

export const DEBUG_PERF_HUD_STORAGE_KEY = 'inkstudio:debugPerfHud';

type Wave2BDiagnostics = NativeEngineDiagnostics & {
  colorAtlasGrows?: number;
  colorAtlasEvictions?: number;
  validationErrorCount?: number;
  totalAllocatedVramBytes?: number;
  syncReadbackMs?: number;
  droppedEvents?: number;
};

export interface EyedropperLoupeEventDetail {
  active: boolean;
  x?: number;
  y?: number;
  sampledColor?: string;
  currentColor?: string;
}

export interface ActionToastEventDetail {
  message: string;
  kind?: 'history' | 'nav' | 'tool';
}

function readDebugPerfHudEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DEBUG_PERF_HUD_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Isolated leaf component that subscribes to 4 Hz `native-engine://diagnostics` updates via
 * `useSyncExternalStore` ONLY while mounted. Gated behind `localStorage['inkstudio:debugPerfHud'] === '1'`
 * so production artists never see a debug telemetry strip or accidental clear button, and stays
 * strictly `pointer-events-none` without `data-native-occluder` so 4 Hz digit updates never
 * trigger `setNativeOccludedRects` IPC or block canvas drawing underneath.
 */
const NativeGpuPerfHud: React.FC = React.memo(() => {
  const nativeDiagnostics = useNativeDiagnostics() as Wave2BDiagnostics | null;

  const renderFpsReadout = () => {
    if (!nativeDiagnostics) {
      return (
        <>
          <span className="inline-block w-[46px] text-right text-ui-primary">-- FPS</span>
          <span className="inline-block w-[38px] text-right text-ui-muted">--</span>
        </>
      );
    }
    const frameMs = nativeDiagnostics.frameTimeMs;
    const safeActiveFps =
      nativeDiagnostics.fps < 15 && frameMs > 0 && frameMs < 20
        ? Math.min(240, Math.round(1000 / Math.max(0.5, frameMs)))
        : Math.round(nativeDiagnostics.fps);
    if (nativeDiagnostics.isIdle) {
      return (
        <>
          <span
            className="inline-block w-[46px] text-right text-ui-muted"
            title={
              safeActiveFps > 0
                ? `On-demand idle (last active: ${safeActiveFps} FPS)`
                : 'On-demand idle'
            }
          >
            Idle
          </span>
          <span className="inline-block w-[38px] text-right text-ui-muted">
            {frameMs > 0 ? `${frameMs.toFixed(1)}ms` : '--'}
          </span>
        </>
      );
    }
    return (
      <>
        <span className="inline-block w-[46px] text-right text-ui-primary">{`${safeActiveFps} FPS`}</span>
        <span className="inline-block w-[38px] text-right text-ui-muted">{`${frameMs.toFixed(1)}ms`}</span>
      </>
    );
  };

  const hasWave2BCounters = Boolean(
    nativeDiagnostics &&
      (typeof nativeDiagnostics.totalAllocatedVramBytes === 'number' ||
        typeof nativeDiagnostics.colorAtlasGrows === 'number' ||
        typeof nativeDiagnostics.colorAtlasEvictions === 'number' ||
        typeof nativeDiagnostics.syncReadbackMs === 'number' ||
        typeof nativeDiagnostics.validationErrorCount === 'number' ||
        typeof nativeDiagnostics.droppedEvents === 'number')
  );

  return (
    <div
      data-testid="native-gpu-perf-hud"
      className="pointer-events-none absolute bottom-2.5 right-3 z-40 flex items-center gap-2 px-2.5 py-1 rounded-ui-md bg-ui-floating border border-ui-default shadow-ui-floating text-[10px] font-ui-mono tabular-nums text-ui-secondary select-none"
      title={
        nativeDiagnostics
          ? `${nativeDiagnostics.adapterName} · ${nativeDiagnostics.compositionMode} · ${nativeDiagnostics.presentMode} (latency=${nativeDiagnostics.maxFrameLatency})`
          : nativeEngineGenericName()
      }
    >
      <span className="inline-flex items-center gap-1 text-ui-primary font-medium">
        <span className="w-1.5 h-1.5 rounded-full bg-ui-success" />
        {nativeDiagnostics?.backend || nativeGpuBackendLabel()}
      </span>
      <span className="max-w-[160px] truncate text-ui-muted">
        {nativeDiagnostics?.adapterName || 'Initializing GPU...'}
      </span>
      <span className="text-ui-subtle">|</span>
      {renderFpsReadout()}
      <span className="text-ui-subtle">|</span>
      <span
        className="inline-block w-[68px] text-right text-ui-primary"
        title="Input-to-present latency"
      >
        {nativeDiagnostics
          ? `I2P ${nativeDiagnostics.inputToPresentMs.toFixed(2)}ms`
          : 'I2P --'}
      </span>
      {hasWave2BCounters && nativeDiagnostics && (
        <span
          data-testid="native-gpu-perf-wave2b"
          className="inline-flex items-center gap-1.5 pl-1.5 border-l border-ui-subtle text-ui-muted"
        >
          {typeof nativeDiagnostics.totalAllocatedVramBytes === 'number' && (
            <span title="Total allocated GPU VRAM">
              {`vramMB ${(nativeDiagnostics.totalAllocatedVramBytes / (1024 * 1024)).toFixed(0)}`}
            </span>
          )}
          {typeof nativeDiagnostics.colorAtlasGrows === 'number' && (
            <span title="Color tile atlas grows">{`atlasGrow ${nativeDiagnostics.colorAtlasGrows}`}</span>
          )}
          {typeof nativeDiagnostics.colorAtlasEvictions === 'number' && (
            <span title="Color tile atlas evictions">{`evict ${nativeDiagnostics.colorAtlasEvictions}`}</span>
          )}
          {typeof nativeDiagnostics.syncReadbackMs === 'number' && (
            <span title="Synchronous GPU readback time">
              {`readbackMs ${nativeDiagnostics.syncReadbackMs.toFixed(1)}`}
            </span>
          )}
          {typeof nativeDiagnostics.validationErrorCount === 'number' && (
            <span
              className={nativeDiagnostics.validationErrorCount > 0 ? 'text-ui-danger font-medium' : undefined}
              title="wgpu validation errors"
            >
              {`valErr ${nativeDiagnostics.validationErrorCount}`}
            </span>
          )}
          {typeof nativeDiagnostics.droppedEvents === 'number' && (
            <span
              className={nativeDiagnostics.droppedEvents > 0 ? 'text-ui-warning font-medium' : undefined}
              title="Dropped telemetry events"
            >
              {`dropEvt ${nativeDiagnostics.droppedEvents}`}
            </span>
          )}
        </span>
      )}
    </div>
  );
});

NativeGpuPerfHud.displayName = 'NativeGpuPerfHud';

interface LoupeState {
  x: number;
  y: number;
  sampledColor: string;
  currentColor: string;
}

/**
 * Isolated Eyedropper Color Loupe ring: listens to `ink:eyedropper-loupe` without re-rendering
 * `CanvasViewportHud`. Top half = newly sampled color, bottom half = current foreground color,
 * double light+dark border for contrast on both dark and white canvases.
 */
const EyedropperColorLoupe: React.FC = React.memo(() => {
  const [loupe, setLoupe] = useState<LoupeState | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleLoupe = (ev: Event) => {
      const detail = (ev as CustomEvent<EyedropperLoupeEventDetail>).detail;
      if (!detail || !detail.active) {
        setLoupe(null);
        return;
      }
      const x = Number.isFinite(detail.x) ? Number(detail.x) : 0;
      const y = Number.isFinite(detail.y) ? Number(detail.y) : 0;
      const sampledColor = detail.sampledColor || '#000000';
      const currentColor = detail.currentColor || useToolStore.getState().primaryColor || '#000000';
      setLoupe({ x, y, sampledColor, currentColor });
    };
    window.addEventListener('ink:eyedropper-loupe', handleLoupe);
    return () => window.removeEventListener('ink:eyedropper-loupe', handleLoupe);
  }, []);

  if (!loupe) return null;

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const clampedX = Math.max(54, Math.min(Math.max(54, vw - 54), loupe.x));
  const clampedY = Math.max(54, Math.min(Math.max(54, vh - 76), loupe.y));
  const hexLabel = loupe.sampledColor.toUpperCase();

  return (
    <div
      data-testid="eyedropper-color-loupe"
      data-sampled-color={hexLabel}
      data-current-color={loupe.currentColor.toUpperCase()}
      className="pointer-events-none fixed z-[70] select-none w-[96px] h-[96px]"
      style={{
        left: `${clampedX}px`,
        top: `${clampedY}px`,
        transform: 'translate(-50%, -50%)',
      }}
    >
      <svg
        width={96}
        height={96}
        viewBox="0 0 96 96"
        aria-hidden="true"
        className="block overflow-visible drop-shadow-[0_3px_10px_rgba(0,0,0,0.45)]"
      >
        {/* Top semicircle: new sampled color */}
        <path
          data-testid="eyedropper-loupe-sampled-arc"
          d="M 10 48 A 38 38 0 0 1 86 48"
          fill="none"
          stroke={loupe.sampledColor}
          strokeWidth={12}
          strokeLinecap="butt"
        />
        {/* Bottom semicircle: current foreground color */}
        <path
          data-testid="eyedropper-loupe-current-arc"
          d="M 86 48 A 38 38 0 0 1 10 48"
          fill="none"
          stroke={loupe.currentColor}
          strokeWidth={12}
          strokeLinecap="butt"
        />
        {/* Crisp horizontal divider seams between new (top) and current (bottom) */}
        <line x1={4} y1={48} x2={16} y2={48} stroke="rgba(0,0,0,0.75)" strokeWidth={1.2} />
        <line x1={80} y1={48} x2={92} y2={48} stroke="rgba(0,0,0,0.75)" strokeWidth={1.2} />
        {/* Outer double border (dark + light) */}
        <circle cx={48} cy={48} r={44.5} fill="none" stroke="rgba(0,0,0,0.78)" strokeWidth={1.25} />
        <circle cx={48} cy={48} r={43.5} fill="none" stroke="rgba(255,255,255,0.92)" strokeWidth={1} />
        {/* Inner double border around transparent sampling window */}
        <circle cx={48} cy={48} r={32} fill="none" stroke="rgba(255,255,255,0.92)" strokeWidth={1} />
        <circle cx={48} cy={48} r={31} fill="none" stroke="rgba(0,0,0,0.75)" strokeWidth={1.25} />
        {/* Center pixel precision crosshair */}
        <line x1={43} y1={48} x2={53} y2={48} stroke="rgba(255,255,255,0.95)" strokeWidth={2} />
        <line x1={48} y1={43} x2={48} y2={53} stroke="rgba(255,255,255,0.95)" strokeWidth={2} />
        <line x1={43} y1={48} x2={53} y2={48} stroke="rgba(0,0,0,0.9)" strokeWidth={1} />
        <line x1={48} y1={43} x2={48} y2={53} stroke="rgba(0,0,0,0.9)" strokeWidth={1} />
      </svg>
      <div
        data-testid="eyedropper-loupe-hex"
        className="absolute left-1/2 top-[calc(100%+4px)] px-2 py-0.5 rounded-full bg-ui-floating border border-ui-default shadow-ui-floating text-[10px] font-ui-mono tabular-nums text-ui-primary tracking-wide whitespace-nowrap"
        style={{ transform: 'translateX(-50%)' }}
      >
        {hexLabel}
      </div>
    </div>
  );
});
EyedropperColorLoupe.displayName = 'EyedropperColorLoupe';

interface ActionToastState {
  message: string;
  kind: 'history' | 'nav' | 'tool';
  fading: boolean;
}

const ACTION_TOAST_FADE_MS = 920;
const ACTION_TOAST_HIDE_MS = 1150;

/**
 * Isolated transient studio feedback pill listening to `ink:action-toast` (e.g. Undo/Redo,
 * rotation detent snap, view reset). Non-blocking (`pointer-events-none`) and auto-fades cleanly.
 */
const StudioActionToast: React.FC = React.memo(() => {
  const [toast, setToast] = useState<ActionToastState | null>(null);
  const fadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const clearTimers = () => {
      if (fadeTimerRef.current !== null) {
        clearTimeout(fadeTimerRef.current);
        fadeTimerRef.current = null;
      }
      if (hideTimerRef.current !== null) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };

    const handleToast = (ev: Event) => {
      const detail = (ev as CustomEvent<ActionToastEventDetail>).detail;
      const msg = detail?.message?.trim();
      if (!msg) return;
      clearTimers();
      const kind = detail.kind ?? 'tool';
      setToast({ message: msg, kind, fading: false });
      fadeTimerRef.current = setTimeout(() => {
        setToast((prev) => (prev ? { ...prev, fading: true } : null));
      }, ACTION_TOAST_FADE_MS);
      hideTimerRef.current = setTimeout(() => {
        setToast(null);
      }, ACTION_TOAST_HIDE_MS);
    };

    window.addEventListener('ink:action-toast', handleToast);
    return () => {
      window.removeEventListener('ink:action-toast', handleToast);
      clearTimers();
    };
  }, []);

  if (!toast) return null;

  return (
    <div
      data-testid="canvas-action-toast"
      data-toast-kind={toast.kind}
      data-fading={String(toast.fading)}
      role="status"
      aria-live="polite"
      className={`pointer-events-none absolute bottom-14 left-1/2 z-[65] px-3 py-1 rounded-full bg-ui-floating border border-ui-default shadow-ui-floating text-[11px] font-medium text-ui-primary flex items-center gap-1.5 whitespace-nowrap select-none transition-opacity duration-200 ${
        toast.fading ? 'opacity-0' : 'opacity-100'
      }`}
      style={{ transform: 'translateX(-50%)' }}
    >
      <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-ui-accent shrink-0" />
      <span>{toast.message}</span>
    </div>
  );
});
StudioActionToast.displayName = 'StudioActionToast';

/**
 * Isolated zero-rerender recovery HUD pill: only mounts DOM when the artboard is completely
 * off-screen (or camera transforms are non-finite) so artists can always bring the canvas back
 * in one click even if the Navigator panel is closed.
 */
const CanvasOffscreenRecoveryPill: React.FC<{
  viewportRef: React.RefObject<HTMLDivElement | null>;
  dimensions: CanvasDimensions;
  navigation?: CanvasNavigationHandle;
  livePan: { x: number; y: number };
  liveZoom: number;
  liveRotation: number;
  onResetZoom?: () => void;
}> = React.memo(
  ({ viewportRef, dimensions, navigation, livePan, liveZoom, liveRotation, onResetZoom }) => {
    const { t } = useI18n();
    const [offscreen, setOffscreen] = useState<boolean>(false);
    const dimsRef = useRef(dimensions);
    dimsRef.current = dimensions;

    useEffect(() => {
      const checkCamera = (cam: {
        pan: { x: number; y: number };
        zoom: number;
        rotation: number;
      }) => {
        const vp = viewportRef.current;
        const vw = vp?.clientWidth ?? 0;
        const vh = vp?.clientHeight ?? 0;
        const next = isCanvasOffscreen(cam.pan, cam.zoom, cam.rotation, dimsRef.current, vw, vh);
        setOffscreen((prev) => (prev === next ? prev : next));
      };

      const initialCam = navigation
        ? navigation.getCameraState()
        : { pan: livePan, zoom: liveZoom, rotation: liveRotation };
      checkCamera(initialCam);

      const cleanups: Array<() => void> = [];
      if (navigation && typeof navigation.subscribeCamera === 'function') {
        cleanups.push(
          navigation.subscribeCamera((cam) => {
            checkCamera(cam);
          })
        );
      }
      if (typeof window !== 'undefined') {
        const handleCam = (ev: Event) => {
          const detail = (ev as CustomEvent<CameraTransformState>).detail;
          if (detail) checkCamera(detail);
        };
        window.addEventListener(CAMERA_CHANGE_EVENT, handleCam);
        cleanups.push(() => window.removeEventListener(CAMERA_CHANGE_EVENT, handleCam));
      }
      const vp = viewportRef.current;
      if (vp && typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => {
          const cur = navigation
            ? navigation.getCameraState()
            : { pan: livePan, zoom: liveZoom, rotation: liveRotation };
          checkCamera(cur);
        });
        ro.observe(vp);
        cleanups.push(() => ro.disconnect());
      }
      return () => {
        for (const fn of cleanups) fn();
      };
    }, [
      viewportRef,
      navigation,
      dimensions.width,
      dimensions.height,
      livePan.x,
      livePan.y,
      liveZoom,
      liveRotation,
    ]);

    useEffect(() => {
      notifyOccludersDirty();
      return () => notifyOccludersDirty();
    }, [offscreen]);

    if (!offscreen) return null;

    const handleRecenter = () => {
      if (onResetZoom) {
        onResetZoom();
      } else {
        shortcutManager.executeCommand('view.resetZoom');
      }
    };

    return (
      <div
        data-testid="canvas-offscreen-recovery-pill"
        data-native-occluder="true"
        role="status"
        aria-live="polite"
        onPointerDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        className="absolute top-1/2 left-1/2 z-[62] flex items-center gap-2.5 px-3.5 py-2 rounded-ui-lg bg-ui-floating border border-ui-default shadow-ui-popover text-xs text-ui-primary select-none"
        style={{ transform: 'translate(-50%, -50%)' }}
      >
        <span className="text-ui-secondary">{t('Canvas is off-screen')}</span>
        <button
          type="button"
          data-testid="canvas-offscreen-recenter-btn"
          onClick={handleRecenter}
          className="px-2.5 py-1 rounded-ui-sm bg-ui-accent text-ui-accent-contrast font-medium text-[11px] hover:opacity-90 transition-opacity cursor-pointer inline-flex items-center gap-1.5"
        >
          <span>{t('Fit to Screen')}</span>
          <span className="font-ui-mono text-[10px] opacity-80">Ctrl+0</span>
        </button>
      </div>
    );
  }
);
CanvasOffscreenRecoveryPill.displayName = 'CanvasOffscreenRecoveryPill';

export interface CanvasViewportHudProps {
  canvasProps: CanvasAreaProps;
  cursorRingRef: React.RefObject<HTMLDivElement | null>;
  pointerStatRef: React.RefObject<HTMLDivElement | null>;
  livePan: { x: number; y: number };
  liveZoom: number;
  liveRotation: number;
  liveFlipX: boolean;
  liveFlipY: boolean;
  cursorWidth: number;
  cursorHeight: number;
  totalAngleDeg: number;
  isCustomTip: boolean;
  isSquare: boolean;
  isCursorRotating?: boolean;
  cursorOrientationOffsetDeg?: number;
  thicknessRatio?: number;
  tipOutline: TipOutline | null;
  isResizingBrush: boolean;
  liveResizePreview?: { size: number; hardness: number } | null;
  resizePreviewX: number;
  resizePreviewY: number;
  quickPalettePos: { x: number; y: number } | null;
  setQuickPalettePos: React.Dispatch<React.SetStateAction<{ x: number; y: number } | null>>;
  nativeCanvasActive?: boolean;
  nativeDiagnostics?: NativeEngineDiagnostics | null;
  onClearNativeCanvas?: () => void;
}

export const CanvasViewportHud: React.FC<CanvasViewportHudProps> = ({
  canvasProps,
  cursorRingRef,
  pointerStatRef: _pointerStatRef,
  livePan,
  liveZoom,
  liveRotation,
  liveFlipX,
  liveFlipY,
  cursorWidth,
  cursorHeight,
  totalAngleDeg,
  isCustomTip,
  isSquare,
  isCursorRotating = false,
  cursorOrientationOffsetDeg = 0,
  thicknessRatio = 1.0,
  tipOutline,
  isResizingBrush,
  liveResizePreview = null,
  resizePreviewX,
  resizePreviewY,
  quickPalettePos,
  setQuickPalettePos,
  nativeCanvasActive = false,
  onClearNativeCanvas: _onClearNativeCanvas,
}) => {
  const { t } = useI18n();
  const [debugPerfHudEnabled, setDebugPerfHudEnabled] = useState<boolean>(readDebugPerfHudEnabled);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncDebugFlag = () => setDebugPerfHudEnabled(readDebugPerfHudEnabled());
    window.addEventListener('storage', syncDebugFlag);
    return () => window.removeEventListener('storage', syncDebugFlag);
  }, []);

  useEffect(() => {
    notifyOccludersDirty();
  }, [quickPalettePos?.x, quickPalettePos?.y, Boolean(quickPalettePos)]);

  const {
    viewportRef,
    dimensions,
    navigation,
    straightRuler = null,
    onUpdateStraightRuler,
    perspectiveRuler = null,
    onUpdatePerspectiveRuler,
    activeLockedAxis = null,
    isDrawing = false,
    tool = 'brush',
    fillSettings,
    liquifySettings,
    retouchSettings,
    brushSettings,
    onUpdateBrushSettings,
    onUndo,
    onRedo,
    onFlipHorizontal,
    animationTimeline = null,
    onUpdateAnimationTimeline,
    layers,
    onAddAnimationCel,
    onAnimationCelAction,
    onSymbolAction,
    onCollectCels,
    onAddCelTrack,
    onDeleteAnimationCel,
    onSelectCelLayer,
    onRenameCelLayer,
    isExternalFileDropActive = false,
    externalFileDropKind,
  } = canvasProps;

  const resizeAngleRad = (totalAngleDeg * Math.PI) / 180;
  const resizePreviewHalfH =
    (Math.abs(cursorWidth * Math.sin(resizeAngleRad)) +
      Math.abs(cursorHeight * Math.cos(resizeAngleRad))) /
    2;

  const showCircleDirectionTick =
    isCursorRotating && !isCustomTip && !isSquare && Math.abs(thicknessRatio - 1) < 0.08;
  const tickLenSvg = Math.max(4, Math.min(28, (7 / Math.max(8, cursorWidth)) * 100));
  const tickHalfSvg = Math.max(3, Math.min(22, (5 / Math.max(8, cursorHeight)) * 100));
  const circleDirectionPath =
    cursorOrientationOffsetDeg === 90
      ? `M ${50 - tickHalfSvg} 0.5 L 50 ${0.5 - tickLenSvg} L ${50 + tickHalfSvg} 0.5`
      : `M 99.5 ${50 - tickHalfSvg} L ${99.5 + tickLenSvg} 50 L 99.5 ${50 + tickHalfSvg}`;

  return (
    <>
      {/* Non-destructive canvas grid guide (View > Grid) */}
      <CanvasGridOverlay
        dimensions={dimensions}
        livePan={livePan}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
        liveFlipX={liveFlipX}
        liveFlipY={liveFlipY}
        navigation={navigation}
      />

      {/* Trim, bleed, inner frame and number of comic project pages */}
      <PrintGuidesOverlay
        dimensions={dimensions}
        livePan={livePan}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
        liveFlipX={liveFlipX}
        liveFlipY={liveFlipY}
        navigation={navigation}
      />

      {/* Brush Studio "Capture from Canvas" box picker (only while a capture is running) */}
      <CanvasTipCaptureOverlay
        dimensions={dimensions}
        livePan={livePan}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
        liveFlipX={liveFlipX}
        liveFlipY={liveFlipY}
        navigation={navigation}
      />

      {/* Interactive Symmetry Ruler Overlay (zero React re-renders on camera moves + draggable center/angle handles) */}
      <SymmetryRulerOverlay
        dimensions={dimensions}
        livePan={livePan}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
        liveFlipX={liveFlipX}
        liveFlipY={liveFlipY}
        navigation={navigation}
        viewportRef={viewportRef}
        offsetForStraightRuler={Boolean(straightRuler && straightRuler.enabled)}
      />

      {/* Interactive Straight Ruler Overlay */}
      {straightRuler && straightRuler.enabled && onUpdateStraightRuler && (
        <StraightRulerOverlay
          ruler={straightRuler}
          onUpdateRuler={onUpdateStraightRuler}
          onCloseRuler={() => onUpdateStraightRuler({ ...straightRuler, enabled: false })}
          dimensions={dimensions}
          pan={livePan}
          zoom={liveZoom}
          rotation={liveRotation}
          flipX={liveFlipX}
          flipY={liveFlipY}
          navigation={navigation}
          viewportRef={viewportRef}
        />
      )}

      {/* Interactive Perspective Ruler Overlay Layer (Clip Studio Paint style) */}
      {perspectiveRuler && onUpdatePerspectiveRuler && (
        <PerspectiveRulerOverlay
          ruler={perspectiveRuler}
          onUpdateRuler={onUpdatePerspectiveRuler}
          onRemoveRuler={() => onUpdatePerspectiveRuler(null)}
          dimensions={dimensions}
          pan={livePan}
          zoom={liveZoom}
          rotation={liveRotation}
          flipX={liveFlipX}
          flipY={liveFlipY}
          navigation={navigation}
          viewportRef={viewportRef}
          activeLockedAxis={activeLockedAxis}
          isDrawing={isDrawing}
        />
      )}

      {/* Dynamic Dual-Tone Brush Silhouette Outline Cursor (CSP / Photoshop style) */}
      <div
        ref={cursorRingRef}
        data-cursor-rotating={isCursorRotating ? 'true' : 'false'}
        className="pointer-events-none absolute top-0 left-0 z-30 select-none"
        style={{
          display: 'none',
          width: `${cursorWidth}px`,
          height: `${cursorHeight}px`,
          willChange: 'transform',
          transformOrigin: 'center center',
        }}
      >
        {/* Fallback crosshair/dot for very small cursor sizes (<= 4px) */}
        {cursorWidth <= 4 || cursorHeight <= 4 ? (
          <svg
            viewBox="0 0 12 12"
            className="w-full h-full overflow-visible pointer-events-none select-none"
            style={{ display: 'block' }}
          >
            {/* Crosshair */}
            <line x1="6" y1="0" x2="6" y2="12" stroke="rgba(255, 255, 255, 0.9)" strokeWidth="1" />
            <line x1="0" y1="6" x2="12" y2="6" stroke="rgba(255, 255, 255, 0.9)" strokeWidth="1" />
            {/* Center dot */}
            <circle cx="6" cy="6" r="1.5" fill="rgba(255, 255, 255, 0.95)" />
          </svg>
        ) : (
        <svg
          viewBox={isCustomTip && tipOutline ? tipOutline.viewBox : '0 0 100 100'}
          preserveAspectRatio="none"
          className="w-full h-full overflow-visible pointer-events-none select-none"
          style={{ display: 'block' }}
        >
          {isCustomTip && tipOutline ? (
            <>
              <path
                d={tipOutline.path}
                fill="none"
                stroke="rgba(255, 255, 255, 0.85)"
                strokeWidth="2.5"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={tipOutline.path}
                fill="none"
                stroke="rgba(0, 0, 0, 0.85)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </>
          ) : isSquare ? (
            <>
              <rect
                x="1"
                y="1"
                width="98"
                height="98"
                fill="none"
                stroke="rgba(255, 255, 255, 0.85)"
                strokeWidth="2.5"
                vectorEffect="non-scaling-stroke"
              />
              <rect
                x="1"
                y="1"
                width="98"
                height="98"
                fill="none"
                stroke="rgba(0, 0, 0, 0.85)"
                strokeWidth="1"
                vectorEffect="non-scaling-stroke"
              />
            </>
          ) : (
            <>
              <ellipse
                cx="50"
                cy="50"
                rx="49.5"
                ry="49.5"
                fill="none"
                stroke="rgba(255, 255, 255, 0.85)"
                strokeWidth="2.5"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="50"
                cy="50"
                rx="49.5"
                ry="49.5"
                fill="none"
                stroke="rgba(0, 0, 0, 0.85)"
                strokeWidth="1"
                vectorEffect="non-scaling-stroke"
              />
              {showCircleDirectionTick && (
                <>
                  <path
                    d={circleDirectionPath}
                    fill="none"
                    stroke="rgba(255, 255, 255, 0.9)"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                  <path
                    d={circleDirectionPath}
                    fill="none"
                    stroke="rgba(0, 0, 0, 0.9)"
                    strokeWidth="1"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                </>
              )}
            </>
          )}
        </svg>
        )}
      </div>

      {/* Floating Visual Preview for On-Canvas Brush Resizing (Ctrl + Alt + Drag) */}
      {isResizingBrush && (
        <div
          data-testid="brush-resize-preview-anchor"
          className="pointer-events-none absolute z-50"
          style={{
            left: `${resizePreviewX}px`,
            top: `${resizePreviewY}px`,
          }}
        >
          {/* Rotated ring centered strictly via single style.transform (never paired with Tailwind -translate-x-1/2) */}
          <div
            data-testid="brush-resize-preview-ring"
            className="pointer-events-none absolute top-0 left-0 flex items-center justify-center"
            style={{
              width: `${cursorWidth}px`,
              height: `${cursorHeight}px`,
              transform: `translate(-50%, -50%) rotate(${totalAngleDeg}deg)`,
              transformOrigin: 'center center',
            }}
          >
            {isCustomTip && tipOutline ? (
              <svg
                viewBox={tipOutline.viewBox}
                preserveAspectRatio="none"
                className="w-full h-full overflow-visible pointer-events-none"
                style={{ display: 'block' }}
              >
                <path
                  d={tipOutline.path}
                  fill="rgba(239, 68, 68, 0.35)"
                  stroke="rgba(255, 255, 255, 0.95)"
                  strokeWidth="2.5"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={tipOutline.path}
                  fill="none"
                  stroke="rgba(0, 0, 0, 0.9)"
                  strokeWidth="1"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            ) : (
              <>
                {/* Outer diameter & hardness preview circle (0-frame lag: no CSS width/height transition) */}
                {(() => {
                  const previewHardness =
                    liveResizePreview?.hardness ?? brushSettings.hardness ?? 1.0;
                  return (
                    <>
                      <div
                        data-testid="brush-resize-preview-disc"
                        className={`w-full h-full ${isSquare ? 'rounded-none' : 'rounded-full'} border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.8),0_4px_16px_rgba(0,0,0,0.5)]`}
                        style={{
                          background:
                            previewHardness < 0.98
                              ? `radial-gradient(circle, rgba(239, 68, 68, 0.45) 0%, rgba(239, 68, 68, 0.45) ${Math.round(
                                  previewHardness * 100
                                )}%, rgba(239, 68, 68, 0.05) 100%)`
                              : 'rgba(239, 68, 68, 0.38)',
                        }}
                      />

                      {/* Inner hardness boundary indicator if soft brush */}
                      {previewHardness < 0.98 && (
                        <div
                          className={`absolute ${isSquare ? 'rounded-none' : 'rounded-full'} border border-dashed border-white/80 pointer-events-none`}
                          style={{
                            width: `${Math.max(2, cursorWidth * previewHardness)}px`,
                            height: `${Math.max(2, cursorHeight * previewHardness)}px`,
                          }}
                        />
                      )}
                    </>
                  );
                })()}
              </>
            )}
          </div>

          {/* Upright HUD Tooltip Pill — sibling outside the rotated ring wrapper so it never rotates */}
          <div
            data-testid="brush-resize-preview-tooltip"
            className="pointer-events-none absolute bg-ui-floating border border-ui-default text-ui-primary px-3 py-1.5 rounded-ui-md shadow-ui-floating flex flex-col items-center whitespace-nowrap min-w-36"
            style={{
              left: 0,
              top: `${Math.round(resizePreviewHalfH) + 14}px`,
              transform: 'translateX(-50%)',
              zIndex: 60,
            }}
          >
            <div className="flex items-center gap-2 text-[11px] font-ui-mono tabular-nums font-medium text-ui-primary">
              <span>
                {t('Size {size}px', {
                  size: liveResizePreview
                    ? tool === 'liquify' ||
                      tool === 'retouch' ||
                      usesFillBrush(tool, fillSettings)
                      ? Math.round(liveResizePreview.size)
                      : liveResizePreview.size
                    : tool === 'liquify' && liquifySettings
                      ? liquifySettings.size
                      : tool === 'retouch' && retouchSettings
                        ? retouchSettings.size
                        : usesFillBrush(tool, fillSettings)
                          ? Math.round(fillSettings?.brushSize ?? 24)
                          : brushSettings.size,
                })}
              </span>
              {!usesFillBrush(tool, fillSettings) &&
                tool !== 'liquify' && (
                  <>
                    <span className="text-ui-muted">·</span>
                    <span>
                      {t('Hard {value}%', {
                        value: liveResizePreview
                          ? Math.round(liveResizePreview.hardness * 100)
                          : tool === 'retouch' && retouchSettings
                            ? retouchSettings.hardness
                            : Math.round((brushSettings.hardness ?? 1.0) * 100),
                      })}
                    </span>
                  </>
                )}
            </div>
          </div>
        </div>
      )}

      {/* Floating Quick Palette Popover (triggered by modifier mapped to 'quick-palette') */}
      {quickPalettePos && (
        <QuickPalettePopover
          pos={quickPalettePos}
          onClose={() => setQuickPalettePos(null)}
          brushSettings={brushSettings}
          onUpdateBrushSettings={onUpdateBrushSettings}
          commandHandlers={canvasProps.commandHandlers}
          onUndo={onUndo}
          onRedo={onRedo}
          onFlipHorizontal={onFlipHorizontal}
          onResetZoom={canvasProps.onResetZoom}
          onSwapColors={canvasProps.onSwapColors}
          hasOpenDocument={canvasProps.hasOpenDocument}
        />
      )}

      {/* Live Eyedropper Color Loupe Ring (isolated listener for ink:eyedropper-loupe) */}
      <EyedropperColorLoupe />

      {/* Transient Non-Blocking Studio Feedback Toast (isolated listener for ink:action-toast) */}
      <StudioActionToast />

      {/* Automatic Off-Screen Canvas Recovery Pill (only mounts when canvas leaves viewport) */}
      <CanvasOffscreenRecoveryPill
        viewportRef={viewportRef}
        dimensions={dimensions}
        navigation={navigation}
        livePan={livePan}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
        onResetZoom={canvasProps.onResetZoom}
      />

      {/* Native Rust + wgpu (DX12) Debug Perf HUD (opt-in via localStorage inkstudio:debugPerfHud=1) */}
      {nativeCanvasActive && debugPerfHudEnabled && <NativeGpuPerfHud />}

      {/* 2D Frame-by-Frame Animation Timeline Scrubber Dock */}
      {animationTimeline && onUpdateAnimationTimeline && (
        <React.Suspense fallback={null}>
          <LazyAnimationTimeline
            timeline={animationTimeline}
            onChangeTimeline={onUpdateAnimationTimeline}
            layers={layers}
            activeLayerId={canvasProps.activeLayerId ?? ''}
            dimensions={dimensions}
            onAddCel={onAddAnimationCel || (() => {})}
            onCelAction={onAnimationCelAction}
            onSymbolAction={onSymbolAction}
            onCollectCels={onCollectCels}
            onAddCelTrack={onAddCelTrack}
            onDeleteCel={onDeleteAnimationCel || (() => {})}
            onSelectCelLayer={onSelectCelLayer}
            onRenameCel={onRenameCelLayer}
            viewportRef={viewportRef}
            navigation={navigation}
          />
        </React.Suspense>
      )}

      {isExternalFileDropActive && (
        <div
          data-testid="canvas-file-drop-overlay"
          className="pointer-events-none absolute inset-2 z-50 rounded-ui-md border-2 border-dashed border-ui-accent bg-ui-accent/14 flex items-center justify-center"
        >
          <div className="px-3.5 py-2 rounded-ui-md bg-ui-floating border border-ui-accent-border text-xs font-medium text-ui-primary shadow-ui-popover">
            {externalFileDropKind === '3d-model'
              ? t('Drop 3D model (.glb, .gltf, .obj) to load')
              : externalFileDropKind === 'any-3d'
                ? t('Drop 3D model (.glb, .gltf, .obj) or image')
                : t('Drop image to import as layer')}
          </div>
        </div>
      )}
    </>
  );
};
