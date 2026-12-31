import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AnimationTimeline as AnimationTimelineType,
  CanvasColorMode,
  CanvasDimensions,
  LayerItem,
  SoftProofSettings,
} from '../../types/editor';
import { CanvasNavigationHandle } from '../../hooks/useCanvasNavigation';
import { computeTipStampDimensions } from '../../utils/brushMath';
import { buildCelVisibilityOverrides, getOnionSkinFrames } from '../../utils/animationEngine';
import { planCelFolder } from '../../utils/celFolder';
import { getDrawingVisibility, isInSymbol } from '../../utils/layerSymbols';
import { getCanvasPoses } from '../../utils/layerMotion';
import {
  RuntimePerformanceConfig,
  performanceManager,
  resolveEffectiveDpr,
} from '../../utils/performanceManager';
import {
  NativeEngineDiagnostics,
  flushNativeGpuPool,
  getNativeDiagnostics,
  parseCssColorToRgba,
  setNativeDisplayConfig,
  subscribeNativeDeviceRecovered,
  subscribeNativeDiagnostics,
} from '../../utils/nativeEngineBridge';
import { useDocumentStore, useLayerMotionStore, useUiStore } from '../../stores';
import { getEffectivePhysicalDpr, INTERFACE_SCALE_APPLIED_EVENT, isWebKitGtkRuntime } from '../../utils/interfaceScale';
import { nativeGpuApiName } from '../../utils/nativeGpuApi';
import {
  computeEffectiveCursorAngleDeg,
  CursorConfig,
  formatArtboardTransform,
  formatCursorRingTransform,
} from './types';

// Physical pixels per CSS pixel. WebKitGTK (Linux) keeps the UI zoom out of `devicePixelRatio`,
// so it is folded in there; elsewhere this is `devicePixelRatio` exactly as before.
function readRawDpr(): number {
  if (typeof window === 'undefined') return 1;
  if (isWebKitGtkRuntime()) return getEffectivePhysicalDpr();
  return Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
}

export interface UseCompositorViewportParams {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  onViewportReady?: (viewport: HTMLDivElement) => void;
  artboardRef: React.RefObject<HTMLDivElement | null>;
  cursorRingRef: React.RefObject<HTMLDivElement | null>;
  cursorConfigRef: React.MutableRefObject<CursorConfig>;
  lastPointerPosRef: React.MutableRefObject<{ x: number; y: number } | null>;
  navigation?: CanvasNavigationHandle;
  layers: LayerItem[];
  animationTimeline: AnimationTimelineType | null;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  livePan: { x: number; y: number };
  liveZoom: number;
  liveRotation: number;
  liveFlipX: boolean;
  liveFlipY: boolean;
  dimensions: CanvasDimensions;
  showCheckerboard: boolean;
  showCanvasShadow?: boolean;
  hasOpenDocument: boolean;
  softProofSettings?: SoftProofSettings;
  valueCheckEnabled?: boolean;
  activeLayerId?: string;
  brushOpacity?: number;
  colorMode: CanvasColorMode;
  nativeCanvasActive?: boolean;
  /** Text layer being edited: the editor overlay draws it, so the compositor must not. */
  editingTextLayerId?: string | null;
}

function readCanvasMatteRgba(): [number, number, number, number] {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return [0.086, 0.086, 0.086, 1.0];
  }
  try {
    const val = getComputedStyle(document.documentElement)
      .getPropertyValue('--ui-canvas-matte')
      .trim();
    return parseCssColorToRgba(val, [0.086, 0.086, 0.086, 1.0]);
  } catch {
    return [0.086, 0.086, 0.086, 1.0];
  }
}

/**
 * Lightweight native `ink-engine` DX12 state-sync & overlay coordination hook.
 *
 * Replaces the legacy WebGL2/Canvas2D `ViewportCompositor`: allocates ZERO WebGL2 contexts,
 * ZERO FBOs, and ZERO viewport `<canvas>` elements inside WebView2. Instead, it pushes
 * animation cel overrides, onion skin frames, soft-proofing, value check, checkerboard,
 * matte theme color, and layer-stack-caching settings directly to the native DX12 WGSL
 * compositor while keeping DOM overlays (rulers, selection marching ants, vector handles)
 * synchronized at 60–240 Hz via `navigation.subscribeCamera`.
 */
export function useCompositorViewport({
  viewportRef,
  onViewportReady,
  artboardRef,
  cursorRingRef,
  cursorConfigRef,
  lastPointerPosRef,
  navigation,
  layers,
  animationTimeline,
  livePan,
  liveZoom,
  liveRotation,
  liveFlipX,
  liveFlipY,
  dimensions,
  showCheckerboard,
  showCanvasShadow = false,
  softProofSettings,
  valueCheckEnabled = false,
  activeLayerId,
  nativeCanvasActive = false,
  editingTextLayerId = null,
}: UseCompositorViewportParams): void {
  const [perfConfig, setPerfConfig] = useState<RuntimePerformanceConfig>(() =>
    performanceManager.getConfig()
  );

  useEffect(() => {
    return performanceManager.subscribe((next) => {
      setPerfConfig(next);
    });
  }, []);

  const appearance = useUiStore((s) => s.appSettings.appearance);
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);

  // Track latest native DX12 diagnostics for PerformanceSettingsTab & InfoPanel telemetry
  const latestDiagRef = useRef<NativeEngineDiagnostics | null>(null);
  useEffect(() => {
    let active = true;
    void getNativeDiagnostics().then((diag) => {
      if (active && diag) latestDiagRef.current = diag;
    });
    const unsub = subscribeNativeDiagnostics((diag) => {
      if (active) latestDiagRef.current = diag;
    });
    return () => {
      active = false;
      unsub();
    };
  }, [nativeCanvasActive]);

  // Register DX12 GPU telemetry & VRAM pool flush hooks with performanceManager
  useEffect(() => {
    performanceManager.registerCompositorHooks({
      getTelemetry: () => {
        const d = latestDiagRef.current;
        return {
          backend: 'dx12',
          rendererName: d?.adapterName || `${nativeGpuApiName()} (wgpu)`,
          arrayPoolUsed: d?.gpuTilesResident ?? 0,
          arrayPoolCapacity: d?.gpuTilesCapacity ?? 0,
          texture2DPoolUsed: 0,
          estimatedVramMb: d?.gpuVramUsedBytes
            ? Math.round((d.gpuVramUsedBytes / (1024 * 1024)) * 10) / 10
            : 0,
          stackCacheHits: d?.stackCacheHits ?? 0,
          stackCacheRebuilds: d?.stackCacheRebuilds ?? 0,
        };
      },
      flushGpuCaches: () => {
        void flushNativeGpuPool();
      },
    });
    return () => {
      performanceManager.registerCompositorHooks(null);
    };
  }, []);

  const validLayerIds = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);

  // Compute native onion skin frames & animation cel visibility overrides
  const nativeOnionSkinFrames = useMemo(() => {
    if (!animationTimeline || !animationTimeline.onionSkin?.enabled || animationTimeline.isPlaying) {
      return [];
    }
    return getOnionSkinFrames(animationTimeline, validLayerIds).map((f) => {
      const [r, g, b] = parseCssColorToRgba(f.tint, [0.0, 0.74, 0.83, 1.0]);
      return {
        layerId: f.layerId,
        tint: [r, g, b] as [number, number, number],
        opacity: f.opacity,
      };
    });
  }, [animationTimeline, validLayerIds]);

  const selectedMotionLayerId = useLayerMotionStore((s) => s.selectedLayerId);
  const celVisibilityOverrides = useMemo<Record<string, boolean>>(() => {
    let overrides: Record<string, boolean> = {};
    if (animationTimeline) {
      const { currentFrame, isPlaying } = animationTimeline;
      const isDrawing = !isPlaying && !selectedMotionLayerId;
      overrides = {
        ...buildCelVisibilityOverrides(animationTimeline, currentFrame, validLayerIds),
        ...getDrawingVisibility(
          animationTimeline,
          layers,
          currentFrame,
          isDrawing ? activeLayerId : null
        ),
      };
    }
    // View-only, so a save during the edit never stores the layer as hidden
    return editingTextLayerId ? { ...overrides, [editingTextLayerId]: false } : overrides;
  }, [
    animationTimeline,
    layers,
    validLayerIds,
    activeLayerId,
    selectedMotionLayerId,
    editingTextLayerId,
  ]);

  const motionDraft = useLayerMotionStore((s) => s.draft);
  const layerPoses = useMemo(() => {
    if (!animationTimeline) return {};
    const selected =
      motionDraft ??
      animationTimeline.motions?.find((m) => m.layerId === selectedMotionLayerId) ??
      null;
    return getCanvasPoses(animationTimeline, layers, activeLayerId ? [activeLayerId] : [], selected);
  }, [animationTimeline, layers, activeLayerId, selectedMotionLayerId, motionDraft]);

  const autoCreateCels = useUiStore((s) => s.appSettings.autoCreateAnimationCels);
  const autoCreateCelForFrame = useMemo<number | null>(() => {
    if (!autoCreateCels || !animationTimeline || animationTimeline.isPlaying) return null;
    if (isInSymbol(animationTimeline, layers, activeLayerId)) return null;
    const currentCelId = animationTimeline.cels[animationTimeline.currentFrame];
    if (currentCelId && validLayerIds.has(currentCelId)) return null;
    return animationTimeline.currentFrame;
  }, [autoCreateCels, animationTimeline, layers, activeLayerId, validLayerIds]);
  const groupCels = useUiStore((s) => s.appSettings.groupAnimationCels);
  const autoCreateCelFolder = useMemo(
    () =>
      (groupCels || animationTimeline?.trackId) &&
      animationTimeline &&
      autoCreateCelForFrame !== null
        ? planCelFolder(layers, animationTimeline)
        : null,
    [groupCels, animationTimeline, autoCreateCelForFrame, layers]
  );

  const [rawDpr, setRawDpr] = useState<number>(readRawDpr);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncDpr = () => {
      const next = readRawDpr();
      setRawDpr((prev) => (Math.abs(prev - next) > 0.001 ? next : prev));
    };
    window.addEventListener('resize', syncDpr);
    window.addEventListener(INTERFACE_SCALE_APPLIED_EVENT, syncDpr);
    return () => {
      window.removeEventListener('resize', syncDpr);
      window.removeEventListener(INTERFACE_SCALE_APPLIED_EVENT, syncDpr);
    };
  }, []);

  const toneArea = useUiStore((s) => s.toneArea);
  const pushDisplayConfigRef = useRef<() => void>(() => {});
  pushDisplayConfigRef.current = () => {
    if (!nativeCanvasActive) return;
    const matteColor = readCanvasMatteRgba();
    const effDpr = resolveEffectiveDpr(rawDpr, perfConfig.viewportResolutionScale);
    const renderScale = Math.max(0.5, Math.min(1, effDpr / Math.max(0.05, rawDpr)));
    void setNativeDisplayConfig({
      showCheckerboard,
      matteColor,
      softProof: {
        enabled: Boolean(softProofSettings?.enabled),
        standard: softProofSettings?.standard ?? 'japan-color-2001',
        gamutWarning: Boolean(softProofSettings?.gamutWarning),
        gamutWarningColor: softProofSettings?.gamutWarningColor ?? '#808080',
      },
      valueCheckEnabled: Boolean(valueCheckEnabled),
      toneArea,
      showPixelGrid: true,
      showCanvasShadow,
      onionSkinFrames: nativeOnionSkinFrames,
      celVisibilityOverrides,
      layerPoses,
      autoCreateCelForFrame,
      autoCreateCelFolder,
      layerStackCaching: perfConfig.layerStackCaching,
      renderScale,
    });
  };

  // Push complete display configuration to Rust DX12 WGSL compositor whenever display state changes
  useEffect(() => {
    pushDisplayConfigRef.current();
  }, [
    nativeCanvasActive,
    activeDocumentId,
    showCheckerboard,
    showCanvasShadow,
    softProofSettings,
    valueCheckEnabled,
    toneArea,
    nativeOnionSkinFrames,
    celVisibilityOverrides,
    layerPoses,
    autoCreateCelForFrame,
    autoCreateCelFolder,
    perfConfig.layerStackCaching,
    perfConfig.viewportResolutionScale,
    rawDpr,
    appearance,
    dimensions.width,
    dimensions.height,
  ]);

  // Re-push display configuration after DX12 DeviceRecovered
  useEffect(() => {
    if (!nativeCanvasActive) return;
    return subscribeNativeDeviceRecovered(() => {
      pushDisplayConfigRef.current();
    });
  }, [nativeCanvasActive]);

  const renderParamsRef = useRef({
    pan: livePan,
    zoom: liveZoom,
    rotation: liveRotation,
    flipX: liveFlipX,
    flipY: liveFlipY,
    dimensions,
  });
  renderParamsRef.current = {
    pan: livePan,
    zoom: liveZoom,
    rotation: liveRotation,
    flipX: liveFlipX,
    flipY: liveFlipY,
    dimensions,
  };

  // Direct zero-React-rerender camera subscription for DOM overlays (artboard guides, rulers, selection, cursor ring)
  useEffect(() => {
    if (!navigation) return;
    return navigation.subscribeCamera((cam) => {
      const rp = renderParamsRef.current;
      rp.pan = cam.pan;
      rp.zoom = cam.zoom;
      rp.rotation = cam.rotation;
      rp.flipX = cam.flipX;
      rp.flipY = cam.flipY;

      const cfg = cursorConfigRef.current;
      cfg.rotation = cam.rotation;
      cfg.flipX = cam.flipX;
      cfg.flipY = cam.flipY;

      const artboard = artboardRef.current;
      if (artboard) {
        artboard.style.transform = formatArtboardTransform(
          cam.pan,
          cam.zoom,
          cam.rotation,
          cam.flipX,
          cam.flipY,
          rp.dimensions
        );
      }

      const ring = cursorRingRef.current;
      if (ring) {
        const baseW = Math.max(4, cfg.activeToolSize * cam.zoom);
        const dims = computeTipStampDimensions(
          baseW,
          cfg.thicknessRatio,
          cfg.thicknessVertical,
          1,
          cfg.tipAspect
        );
        const cW = Math.max(2, dims.width);
        const cH = Math.max(2, dims.height);
        ring.style.width = `${cW}px`;
        ring.style.height = `${cH}px`;
        const pos = lastPointerPosRef.current;
        if (pos && ring.style.display !== 'none') {
          ring.style.transform = formatCursorRingTransform(
            pos.x,
            pos.y,
            cam.rotation,
            cam.flipX,
            cam.flipY,
            computeEffectiveCursorAngleDeg(cfg)
          );
        }
      }
    });
  }, [navigation, artboardRef, cursorRingRef, cursorConfigRef, lastPointerPosRef]);

  useEffect(() => {
    return scheduleViewportReadyNotifications(viewportRef, onViewportReady);
  }, [onViewportReady, viewportRef]);
}

/**
 * Notify `onViewportReady` until the viewport reports a real (non-zero) size.
 *
 * Legacy contract: fire immediately on mount and once more on the next
 * animation frame. Consumers (e.g. the adaptive camera fit in
 * DocumentLifecycleManager.handleViewportReady) early-return while the
 * viewport is still 0×0 — which is exactly what happens when the workspace
 * mounts during a home→workspace transition — so a fire-once effect could
 * silently drop the one-shot adaptive fit ("blank document renders
 * completely white": the default camera zoom 1.0 / pan {0,0} is never
 * replaced by a fitted view). This helper RE-ARMS until the viewport has a
 * real size: a ResizeObserver on the element plus a bounded rAF backstop
 * (covers a not-yet-attached ref and environments without ResizeObserver).
 *
 * Consumers are expected to be idempotent (the adaptive-fit consumer gates
 * on its own needsAdaptiveFit flag). Returns a cleanup function; `maxTicks`
 * bounds the rAF backstop so a permanently-0×0 viewport cannot spin forever.
 */
export function scheduleViewportReadyNotifications<T extends HTMLElement>(
  viewportRef: { current: T | null },
  onViewportReady: ((viewport: T) => void) | undefined,
  maxTicks: number = 600
): () => void {
  let disposed = false;
  let raf = 0;
  let ro: ResizeObserver | null = null;

  const notify = (): boolean => {
    const vp = viewportRef.current;
    if (!vp) return false;
    onViewportReady?.(vp);
    return vp.clientWidth > 0 && vp.clientHeight > 0;
  };

  const cleanup = () => {
    disposed = true;
    cancelAnimationFrame(raf);
    if (ro) {
      ro.disconnect();
      ro = null;
    }
  };

  const startReArm = () => {
    if (disposed) return;
    const vp = viewportRef.current;
    if (vp && typeof ResizeObserver !== 'undefined' && !ro) {
      ro = new ResizeObserver(() => {
        if (disposed) return;
        if (notify()) cleanup();
      });
      ro.observe(vp);
    }
    // rAF backstop: bounded so a permanently-0×0 viewport can't spin forever.
    let ticks = 0;
    const tick = () => {
      if (disposed) return;
      if (notify()) {
        cleanup();
        return;
      }
      if (++ticks < maxTicks) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  };

  // Legacy behavior first: immediate fire + one next-frame fire.
  const readyNow = notify();
  raf = requestAnimationFrame(() => {
    if (disposed) return;
    if (!notify() && !readyNow) startReArm();
  });

  return cleanup;
}
