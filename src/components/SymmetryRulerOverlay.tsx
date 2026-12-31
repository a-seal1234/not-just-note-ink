import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Eye,
  EyeOff,
  Lock,
  Move,
  RotateCw,
  SlidersHorizontal,
  Unlock,
  X,
} from 'lucide-react';
import {
  CAMERA_CHANGE_EVENT,
  CameraTransformState,
  CanvasNavigationHandle,
} from '../hooks/useCanvasNavigation';
import { getCanvasToViewportMatrix, screenToCanvas } from '../utils/canvasUtils';
import { CanvasDimensions } from '../types/editor';
import {
  DEFAULT_SYMMETRY_RULER,
  SYMMETRY_MODE_OPTIONS,
  SYMMETRY_RULER_CHANGE_EVENT,
  SymmetryRulerState,
  normalizeSymmetryAngleDeg,
  readSymmetryRulerState,
  sanitizeSymmetryRulerState,
  updateSymmetryRulerState,
} from '../utils/symmetryRuler';
import { notifyOccludersDirty } from './focus/focusHudUtils';
import { ScrubSlider, ToggleSwitch } from './ui';
import { isImeComposing, useI18n } from '../i18n';

export type SymmetryGuideConfig = SymmetryRulerState;

export interface SymmetryGuideSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  isRay: boolean;
}

const ROTATE_HANDLE_SCREEN_DIST = 96;

/**
 * Pure document-space symmetry guide line generator matching `crates/ink-engine/src/stroke/rulers.rs`.
 */
export function computeSymmetryGuideAxes(
  config: SymmetryGuideConfig,
  dimensions: Pick<CanvasDimensions, 'width' | 'height'>
): { cx: number; cy: number; segments: SymmetryGuideSegment[] } {
  const cx = config.centerX * dimensions.width;
  const cy = config.centerY * dimensions.height;
  if (!config.enabled || !config.visible || config.mode === 'off') {
    return { cx, cy, segments: [] };
  }
  const extent = Math.max(512, Math.hypot(dimensions.width, dimensions.height) * 2.5);
  const phi = (config.angleDeg * Math.PI) / 180;
  const vertAxis = phi + Math.PI / 2;

  const fullLine = (angleRad: number): SymmetryGuideSegment => {
    const dx = Math.cos(angleRad) * extent;
    const dy = Math.sin(angleRad) * extent;
    return { x1: cx - dx, y1: cy - dy, x2: cx + dx, y2: cy + dy, isRay: false };
  };

  const ray = (angleRad: number): SymmetryGuideSegment => {
    const dx = Math.cos(angleRad) * extent;
    const dy = Math.sin(angleRad) * extent;
    return { x1: cx, y1: cy, x2: cx + dx, y2: cy + dy, isRay: true };
  };

  switch (config.mode) {
    case 'vertical':
      return { cx, cy, segments: [fullLine(vertAxis)] };
    case 'horizontal':
      return { cx, cy, segments: [fullLine(phi)] };
    case 'quadrant':
      return { cx, cy, segments: [fullLine(vertAxis), fullLine(phi)] };
    case 'radial': {
      const n = Math.max(2, Math.min(16, Math.round(config.radialCount || 6)));
      const step = (Math.PI * 2) / n;
      const segments: SymmetryGuideSegment[] = [];
      for (let k = 0; k < n; k++) {
        segments.push(ray(vertAxis + k * step));
      }
      return { cx, cy, segments };
    }
    case 'kaleidoscope': {
      const n = Math.max(2, Math.min(16, Math.round(config.radialCount || 6)));
      const step = Math.PI / n;
      const segments: SymmetryGuideSegment[] = [];
      for (let k = 0; k < n; k++) {
        segments.push(fullLine(vertAxis + k * step));
      }
      return { cx, cy, segments };
    }
    default:
      return { cx, cy, segments: [] };
  }
}

function getPrimaryAxisAngleRad(config: SymmetryGuideConfig): number {
  const phi = (config.angleDeg * Math.PI) / 180;
  return config.mode === 'horizontal' ? phi : phi + Math.PI / 2;
}

export interface SymmetryRulerOverlayProps {
  dimensions: CanvasDimensions;
  livePan: { x: number; y: number };
  liveZoom: number;
  liveRotation: number;
  liveFlipX: boolean;
  liveFlipY: boolean;
  navigation?: CanvasNavigationHandle;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  offsetForStraightRuler?: boolean;
}

/**
 * Interactive Symmetry Ruler overlay with zero-rerender live camera tracking:
 * - Non-blocking SVG symmetry guide lines & center reticle (`pointer-events-none`)
 * - Draggable on-canvas Center Move Handle & Axis Rotate Handle (hidden when locked or guides hidden)
 * - Compact floating control pill with mode switcher, radial count, lock, visibility, recenter,
 *   and precision Center X/Y & Angle sliders popover
 */
export const SymmetryRulerOverlay: React.FC<SymmetryRulerOverlayProps> = React.memo(
  ({
    dimensions,
    livePan,
    liveZoom,
    liveRotation,
    liveFlipX,
    liveFlipY,
    navigation,
    viewportRef,
    offsetForStraightRuler = false,
  }) => {
    const { t, tc } = useI18n();
    const [config, setConfig] = useState<SymmetryGuideConfig>(readSymmetryRulerState);
    const [optionsOpen, setOptionsOpen] = useState(false);
    const [dragMode, setDragMode] = useState<'move' | 'rotate' | null>(null);

    const matrixGroupRef = useRef<SVGGElement>(null);
    const centerHubRef = useRef<SVGGElement>(null);
    const moveHandleRef = useRef<HTMLDivElement>(null);
    const rotateHandleRef = useRef<HTMLDivElement>(null);
    const optionsPopoverRef = useRef<HTMLDivElement>(null);
    const optionsBtnRef = useRef<HTMLButtonElement>(null);

    const configRef = useRef<SymmetryGuideConfig>(config);
    configRef.current = config;

    const cameraRef = useRef<CameraTransformState>(
      navigation
        ? navigation.getCameraState()
        : {
            pan: livePan,
            zoom: liveZoom,
            rotation: liveRotation,
            flipX: liveFlipX,
            flipY: liveFlipY,
          }
    );

    const dragMetaRef = useRef<{
      pointerId: number | null;
      capturedEl: HTMLElement | null;
      startDocX: number;
      startDocY: number;
      initialCenterDocX: number;
      initialCenterDocY: number;
      initialAngleDeg: number;
      startPointerAngle: number;
    }>({
      pointerId: null,
      capturedEl: null,
      startDocX: 0,
      startDocY: 0,
      initialCenterDocX: 0,
      initialCenterDocY: 0,
      initialAngleDeg: 0,
      startPointerAngle: 0,
    });

    const updateSymmetry = useCallback((patch: Partial<SymmetryRulerState>) => {
      const clean = updateSymmetryRulerState(patch, configRef.current);
      configRef.current = clean;
      setConfig(clean);
    }, []);

    useEffect(() => {
      if (typeof window === 'undefined') return;
      const handleSymChange = (ev: Event) => {
        const detail = (ev as CustomEvent<SymmetryGuideConfig>).detail;
        if (detail && typeof detail === 'object') {
          const clean = sanitizeSymmetryRulerState({ ...DEFAULT_SYMMETRY_RULER, ...detail });
          configRef.current = clean;
          setConfig(clean);
        }
      };
      const handleStorage = () => {
        const next = readSymmetryRulerState();
        configRef.current = next;
        setConfig(next);
      };
      window.addEventListener(SYMMETRY_RULER_CHANGE_EVENT, handleSymChange);
      window.addEventListener('storage', handleStorage);
      return () => {
        window.removeEventListener(SYMMETRY_RULER_CHANGE_EVENT, handleSymChange);
        window.removeEventListener('storage', handleStorage);
      };
    }, []);

    const isActive = config.enabled && config.mode !== 'off';
    const isVisible = isActive && config.visible;
    const isLocked = Boolean(config.locked);
    const showHandles = isVisible && !isLocked;

    const { cx, cy, segments } = useMemo(
      () => computeSymmetryGuideAxes(config, dimensions),
      [config, dimensions]
    );

    const dimsRef = useRef(dimensions);
    dimsRef.current = dimensions;
    const centerDocRef = useRef({ cx, cy });
    centerDocRef.current = { cx, cy };
    const axisAngleRef = useRef(getPrimaryAxisAngleRad(config));
    axisAngleRef.current = getPrimaryAxisAngleRad(config);

    const applyCameraToDom = useCallback((cam: CameraTransformState) => {
      if (
        !matrixGroupRef.current &&
        !centerHubRef.current &&
        !moveHandleRef.current &&
        !rotateHandleRef.current
      ) {
        return;
      }
      const m = getCanvasToViewportMatrix(
        cam.pan,
        cam.zoom,
        cam.rotation,
        dimsRef.current,
        1,
        1,
        cam.flipX,
        cam.flipY
      );
      if (matrixGroupRef.current) {
        matrixGroupRef.current.setAttribute(
          'transform',
          `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`
        );
      }
      const { cx: docX, cy: docY } = centerDocRef.current;
      const sx = Math.round((m.a * docX + m.c * docY + m.e) * 100) / 100;
      const sy = Math.round((m.b * docX + m.d * docY + m.f) * 100) / 100;
      if (centerHubRef.current) {
        centerHubRef.current.setAttribute('transform', `translate(${sx} ${sy})`);
      }
      if (moveHandleRef.current) {
        moveHandleRef.current.style.transform = `translate3d(${sx}px, ${sy}px, 0) translate(-50%, -50%)`;
      }
      if (rotateHandleRef.current) {
        const axisRad = axisAngleRef.current;
        const pDocX = docX + Math.cos(axisRad) * 100;
        const pDocY = docY + Math.sin(axisRad) * 100;
        const px = m.a * pDocX + m.c * pDocY + m.e;
        const py = m.b * pDocX + m.d * pDocY + m.f;
        const sdx = px - sx;
        const sdy = py - sy;
        const sLen = Math.hypot(sdx, sdy) || 1;
        const ux = sdx / sLen;
        const uy = sdy / sLen;
        const rx = Math.round((sx - ux * ROTATE_HANDLE_SCREEN_DIST) * 100) / 100;
        const ry = Math.round((sy - uy * ROTATE_HANDLE_SCREEN_DIST) * 100) / 100;
        rotateHandleRef.current.style.transform = `translate3d(${rx}px, ${ry}px, 0) translate(-50%, -50%)`;
      }
    }, []);

    // Sync camera props into cameraRef ONLY when camera props or navigation handle actually change
    // (never on config-only re-renders, so live CAMERA_CHANGE_EVENT state is never clobbered).
    useEffect(() => {
      const nextCam = navigation
        ? navigation.getCameraState()
        : {
            pan: livePan,
            zoom: liveZoom,
            rotation: liveRotation,
            flipX: liveFlipX,
            flipY: liveFlipY,
          };
      cameraRef.current = nextCam;
      applyCameraToDom(nextCam);
    }, [
      navigation,
      livePan.x,
      livePan.y,
      liveZoom,
      liveRotation,
      liveFlipX,
      liveFlipY,
      applyCameraToDom,
    ]);

    // Re-apply latest live camera when visibility, handles, center hub, angle, or dimensions change.
    useEffect(() => {
      if (!isVisible) return;
      const latestCam = navigation ? navigation.getCameraState() : cameraRef.current;
      cameraRef.current = latestCam;
      applyCameraToDom(latestCam);
    }, [
      isVisible,
      showHandles,
      cx,
      cy,
      config.angleDeg,
      config.mode,
      dimensions.width,
      dimensions.height,
      navigation,
      applyCameraToDom,
    ]);

    // Subscribe to live zero-rerender camera updates even while hidden so toggling Symmetry ON never sees stale cameraRef.
    useEffect(() => {
      const cleanups: Array<() => void> = [];
      if (navigation && typeof navigation.subscribeCamera === 'function') {
        cleanups.push(
          navigation.subscribeCamera((cam) => {
            cameraRef.current = cam;
            applyCameraToDom(cam);
          })
        );
      }
      if (typeof window !== 'undefined') {
        const handleCamera = (ev: Event) => {
          const detail = (ev as CustomEvent<CameraTransformState>).detail;
          if (!detail) return;
          cameraRef.current = detail;
          applyCameraToDom(detail);
        };
        window.addEventListener(CAMERA_CHANGE_EVENT, handleCamera);
        cleanups.push(() => window.removeEventListener(CAMERA_CHANGE_EVENT, handleCamera));
      }
      return () => {
        for (const fn of cleanups) fn();
      };
    }, [navigation, applyCameraToDom]);

    // Close options popover when Symmetry Ruler is disabled
    useEffect(() => {
      if (!isActive) setOptionsOpen(false);
    }, [isActive]);

    // Notify native engine occluder rects whenever floating HUD / handles mount or shift
    useEffect(() => {
      notifyOccludersDirty();
      return () => notifyOccludersDirty();
    }, [isActive, showHandles, optionsOpen, offsetForStraightRuler, config.centerX, config.centerY, config.angleDeg]);

    // Dismiss options popover on outside click or Escape
    useEffect(() => {
      if (!optionsOpen) return;
      const handleOutside = (e: MouseEvent) => {
        const target = e.target as Node;
        if (optionsBtnRef.current?.contains(target) || optionsPopoverRef.current?.contains(target)) {
          return;
        }
        setOptionsOpen(false);
      };
      const handleKey = (e: KeyboardEvent) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Escape') {
          e.stopPropagation();
          setOptionsOpen(false);
        }
      };
      window.addEventListener('mousedown', handleOutside);
      window.addEventListener('keydown', handleKey);
      return () => {
        window.removeEventListener('mousedown', handleOutside);
        window.removeEventListener('keydown', handleKey);
      };
    }, [optionsOpen]);

    const getLiveCamera = useCallback((): CameraTransformState => {
      return navigation ? navigation.getCameraState() : cameraRef.current;
    }, [navigation]);

    const startHandleDrag = (
      mode: 'move' | 'rotate',
      e: React.PointerEvent<HTMLDivElement>
    ) => {
      if (configRef.current.locked || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const vp = viewportRef.current;
      if (!vp) return;
      const targetEl = e.currentTarget;
      try {
        targetEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore pointer capture errors in headless environments
      }
      const vRect = vp.getBoundingClientRect();
      const cam = getLiveCamera();
      const dims = dimsRef.current;
      const docPt = screenToCanvas(
        e.clientX,
        e.clientY,
        vRect,
        cam.pan,
        cam.zoom,
        cam.rotation,
        dims,
        cam.flipX,
        cam.flipY
      );
      const curCfg = configRef.current;
      const centerDocX = curCfg.centerX * dims.width;
      const centerDocY = curCfg.centerY * dims.height;
      const startPointerAngle =
        (Math.atan2(docPt.y - centerDocY, docPt.x - centerDocX) * 180) / Math.PI;
      dragMetaRef.current = {
        pointerId: e.pointerId,
        capturedEl: targetEl,
        startDocX: docPt.x,
        startDocY: docPt.y,
        initialCenterDocX: centerDocX,
        initialCenterDocY: centerDocY,
        initialAngleDeg: curCfg.angleDeg,
        startPointerAngle,
      };
      setDragMode(mode);
    };

    useEffect(() => {
      if (!dragMode) return;
      const handleMove = (e: PointerEvent) => {
        const m = dragMetaRef.current;
        if (m.pointerId !== null && e.pointerId !== m.pointerId) return;
        const vp = viewportRef.current;
        if (!vp) return;
        const curCfg = configRef.current;
        if (curCfg.locked) return;
        const dims = dimsRef.current;
        const vRect = vp.getBoundingClientRect();
        const cam = getLiveCamera();
        const docPt = screenToCanvas(
          e.clientX,
          e.clientY,
          vRect,
          cam.pan,
          cam.zoom,
          cam.rotation,
          dims,
          cam.flipX,
          cam.flipY
        );

        if (dragMode === 'move') {
          const safeW = Math.max(1, dims.width);
          const safeH = Math.max(1, dims.height);
          let nextNormX = (m.initialCenterDocX + (docPt.x - m.startDocX)) / safeW;
          let nextNormY = (m.initialCenterDocY + (docPt.y - m.startDocY)) / safeH;
          nextNormX = Math.max(0, Math.min(1, nextNormX));
          nextNormY = Math.max(0, Math.min(1, nextNormY));
          if (e.shiftKey) {
            nextNormX = Math.round(nextNormX * 20) / 20;
            nextNormY = Math.round(nextNormY * 20) / 20;
          }
          nextNormX = Math.round(nextNormX * 10000) / 10000;
          nextNormY = Math.round(nextNormY * 10000) / 10000;
          updateSymmetry({ centerX: nextNormX, centerY: nextNormY });
        } else {
          const centerDocX = curCfg.centerX * dims.width;
          const centerDocY = curCfg.centerY * dims.height;
          const dx = docPt.x - centerDocX;
          const dy = docPt.y - centerDocY;
          if (Math.hypot(dx, dy) < 1e-3) return;
          const curPointerAngle = (Math.atan2(dy, dx) * 180) / Math.PI;
          const delta = curPointerAngle - m.startPointerAngle;
          const rawNext = m.initialAngleDeg + delta;
          const snapped = e.shiftKey ? Math.round(rawNext / 15) * 15 : rawNext;
          updateSymmetry({ angleDeg: normalizeSymmetryAngleDeg(snapped) });
        }
      };

      const releaseCapture = () => {
        const m = dragMetaRef.current;
        if (m.capturedEl && m.pointerId !== null) {
          try {
            if (m.capturedEl.hasPointerCapture(m.pointerId)) {
              m.capturedEl.releasePointerCapture(m.pointerId);
            }
          } catch {
            // Ignore pointer capture errors
          }
        }
        m.capturedEl = null;
        m.pointerId = null;
      };

      const handleUp = (e: PointerEvent) => {
        if (
          dragMetaRef.current.pointerId !== null &&
          e.pointerId !== dragMetaRef.current.pointerId
        ) {
          return;
        }
        releaseCapture();
        setDragMode(null);
        notifyOccludersDirty();
      };

      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
      return () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
        releaseCapture();
      };
    }, [dragMode, getLiveCamera, updateSymmetry, viewportRef]);

    if (!isActive) return null;

    const activeCam = navigation ? navigation.getCameraState() : cameraRef.current;
    const initialMatrix = getCanvasToViewportMatrix(
      activeCam.pan,
      activeCam.zoom,
      activeCam.rotation,
      dimensions,
      1,
      1,
      activeCam.flipX,
      activeCam.flipY
    );
    const initSx = Math.round((initialMatrix.a * cx + initialMatrix.c * cy + initialMatrix.e) * 100) / 100;
    const initSy = Math.round((initialMatrix.b * cx + initialMatrix.d * cy + initialMatrix.f) * 100) / 100;

    const axisRad = getPrimaryAxisAngleRad(config);
    const pDocX = cx + Math.cos(axisRad) * 100;
    const pDocY = cy + Math.sin(axisRad) * 100;
    const initPx = initialMatrix.a * pDocX + initialMatrix.c * pDocY + initialMatrix.e;
    const initPy = initialMatrix.b * pDocX + initialMatrix.d * pDocY + initialMatrix.f;
    const initSdx = initPx - initSx;
    const initSdy = initPy - initSy;
    const initSLen = Math.hypot(initSdx, initSdy) || 1;
    const initRx = Math.round((initSx - (initSdx / initSLen) * ROTATE_HANDLE_SCREEN_DIST) * 100) / 100;
    const initRy = Math.round((initSy - (initSdy / initSLen) * ROTATE_HANDLE_SCREEN_DIST) * 100) / 100;

    const showRadialCount = config.mode === 'radial' || config.mode === 'kaleidoscope';
    const guideStroke = isLocked ? 'rgba(245, 158, 11, 0.88)' : 'rgba(56, 189, 248, 0.88)';
    const reticleFill = isLocked ? 'rgba(245, 158, 11, 0.2)' : 'rgba(56, 189, 248, 0.18)';
    const centerXPct = Math.round(config.centerX * 1000) / 10;
    const centerYPct = Math.round(config.centerY * 1000) / 10;

    return (
      <>
        {/* Live Non-Blocking Symmetry Axis SVG Guide Lines */}
        {isVisible && segments.length > 0 && (
          <svg
            data-testid="symmetry-ruler-guides"
            data-symmetry-mode={config.mode}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-[25] w-full h-full overflow-hidden select-none"
          >
            <g
              ref={matrixGroupRef}
              data-testid="symmetry-ruler-matrix-group"
              transform={`matrix(${initialMatrix.a} ${initialMatrix.b} ${initialMatrix.c} ${initialMatrix.d} ${initialMatrix.e} ${initialMatrix.f})`}
            >
              {segments.map((seg, idx) => (
                <React.Fragment key={idx}>
                  <line
                    x1={seg.x1}
                    y1={seg.y1}
                    x2={seg.x2}
                    y2={seg.y2}
                    stroke="rgba(0, 0, 0, 0.45)"
                    strokeWidth={2.5}
                    strokeDasharray={seg.isRay ? '5 4' : '7 4'}
                    vectorEffect="non-scaling-stroke"
                  />
                  <line
                    data-testid={`symmetry-guide-axis-${idx}`}
                    x1={seg.x1}
                    y1={seg.y1}
                    x2={seg.x2}
                    y2={seg.y2}
                    stroke={guideStroke}
                    strokeWidth={1.25}
                    strokeDasharray={seg.isRay ? '5 4' : '7 4'}
                    vectorEffect="non-scaling-stroke"
                  />
                </React.Fragment>
              ))}
            </g>

            {/* Constant screen-size center hub reticle */}
            <g
              ref={centerHubRef}
              data-testid="symmetry-ruler-center"
              transform={`translate(${initSx} ${initSy})`}
            >
              <polygon
                points="0,-6 6,0 0,6 -6,0"
                fill={reticleFill}
                stroke="rgba(0, 0, 0, 0.72)"
                strokeWidth={2.2}
              />
              <polygon
                points="0,-6 6,0 0,6 -6,0"
                fill="none"
                stroke={guideStroke}
                strokeWidth={1.2}
              />
              <circle cx={0} cy={0} r={1.5} fill="rgba(255, 255, 255, 0.95)" />
            </g>
          </svg>
        )}

        {/* Interactive On-Canvas Center Move & Axis Rotate Handles (hidden when locked or guides hidden) */}
        {showHandles && (
          <div className="pointer-events-none absolute inset-0 z-[26] overflow-hidden select-none">
            <div
              ref={moveHandleRef}
              data-testid="symmetry-ruler-move-handle"
              data-native-occluder="true"
              onPointerDown={(e) => startHandleDrag('move', e)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                updateSymmetry({ centerX: 0.5, centerY: 0.5 });
              }}
              title={t('Drag to move symmetry center (hold Shift for 5% snap · double-click to recenter)')}
              style={{
                transform: `translate3d(${initSx}px, ${initSy}px, 0) translate(-50%, -50%)`,
              }}
              className="absolute top-0 left-0 pointer-events-auto cursor-move group"
            >
              <div className="w-7 h-7 rounded-full bg-ui-floating border-2 border-sky-500 text-ui-primary shadow-ui-floating flex items-center justify-center transition-transform duration-100 group-hover:scale-110 group-active:scale-95">
                <Move className="w-3.5 h-3.5" />
              </div>
            </div>

            <div
              ref={rotateHandleRef}
              data-testid="symmetry-ruler-rotate-handle"
              data-native-occluder="true"
              onPointerDown={(e) => startHandleDrag('rotate', e)}
              title={t('Drag to rotate symmetry axis (hold Shift for 15° snap)')}
              style={{
                transform: `translate3d(${initRx}px, ${initRy}px, 0) translate(-50%, -50%)`,
              }}
              className="absolute top-0 left-0 pointer-events-auto cursor-grab active:cursor-grabbing group"
            >
              <div className="w-6 h-6 rounded-full bg-ui-floating border-2 border-sky-500 text-ui-primary shadow-ui-floating flex items-center justify-center transition-transform duration-100 group-hover:scale-110 group-active:scale-95">
                <RotateCw className="w-3 h-3" />
              </div>
            </div>
          </div>
        )}

        {/* Compact Floating Symmetry Ruler Control Pill */}
        <div
          data-testid="symmetry-ruler-controls"
          data-native-occluder="true"
          onPointerDown={(e) => e.stopPropagation()}
          onWheel={(e) => {
            e.stopPropagation();
            if (isLocked) return;
            e.preventDefault();
            const step = e.shiftKey ? 15 : 1;
            const dir = e.deltaY < 0 ? 1 : -1;
            updateSymmetry({
              angleDeg: normalizeSymmetryAngleDeg(config.angleDeg + dir * step),
            });
          }}
          className={`absolute ${
            offsetForStraightRuler ? 'top-12' : 'top-3'
          } left-1/2 -translate-x-1/2 z-30 pointer-events-auto flex items-center gap-1 px-2 py-1 rounded-ui-md bg-ui-floating border border-ui-default shadow-ui-floating text-[11px] text-ui-primary select-none`}
        >
          {/* Mode Quick Buttons */}
          <div className="flex items-center gap-0.5 bg-ui-input p-0.5 rounded-ui-sm border border-ui-subtle">
            {SYMMETRY_MODE_OPTIONS.map((opt) => {
              const selected = config.mode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`symmetry-pill-mode-${opt.id}`}
                  aria-pressed={selected}
                  onClick={() => updateSymmetry({ mode: opt.id, enabled: true })}
                  title={t(opt.label)}
                  className={`px-1.5 py-0.5 rounded-ui-xs text-[10px] font-medium transition-colors cursor-pointer ${
                    selected
                      ? 'bg-ui-accent text-ui-accent-contrast'
                      : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
                  }`}
                >
                  {tc('symmetryShort', opt.shortLabel)}
                </button>
              );
            })}
          </div>

          {/* Radial Count Stepper */}
          {showRadialCount && (
            <div
              className="flex items-center gap-1 px-1 py-0.5 rounded-ui-sm bg-ui-input border border-ui-subtle"
              title={t('Radial Count')}
            >
              <button
                type="button"
                data-testid="symmetry-radial-dec-btn"
                disabled={config.radialCount <= 2}
                onClick={() =>
                  updateSymmetry({ radialCount: Math.max(2, config.radialCount - 1) })
                }
                className="w-4 h-4 flex items-center justify-center rounded-ui-xs bg-ui-control hover:bg-ui-control-hover disabled:opacity-30 disabled:pointer-events-none text-ui-primary font-ui-mono text-xs cursor-pointer"
                title={t('Decrease Radial Count')}
              >
                -
              </button>
              <span
                data-testid="symmetry-radial-count-readout"
                className="w-4 text-center font-ui-mono tabular-nums text-[10.5px] text-ui-primary"
              >
                {config.radialCount}
              </span>
              <button
                type="button"
                data-testid="symmetry-radial-inc-btn"
                disabled={config.radialCount >= 16}
                onClick={() =>
                  updateSymmetry({ radialCount: Math.min(16, config.radialCount + 1) })
                }
                className="w-4 h-4 flex items-center justify-center rounded-ui-xs bg-ui-control hover:bg-ui-control-hover disabled:opacity-30 disabled:pointer-events-none text-ui-primary font-ui-mono text-xs cursor-pointer"
                title={t('Increase Radial Count')}
              >
                +
              </button>
            </div>
          )}

          {/* Angle & Center Readout / Options Popover Trigger */}
          <div className="relative">
            <button
              ref={optionsBtnRef}
              type="button"
              data-testid="symmetry-options-btn"
              aria-expanded={optionsOpen}
              onClick={() => setOptionsOpen((prev) => !prev)}
              title={t('Symmetry Center, Angle & Options (scroll to adjust angle)')}
              className={`h-5 px-1.5 rounded-ui-xs flex items-center gap-1 font-ui-mono tabular-nums text-[10px] cursor-pointer transition-colors ${
                optionsOpen
                  ? 'bg-ui-control-active text-ui-accent'
                  : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
            >
              <SlidersHorizontal className="w-3 h-3 shrink-0" />
              <span data-testid="symmetry-center-readout">
                {`${Math.round(centerXPct)}%,${Math.round(centerYPct)}%`}
              </span>
              <span className="text-ui-muted">·</span>
              <span data-testid="symmetry-angle-readout">{`${config.angleDeg}°`}</span>
            </button>

            {optionsOpen && (
              <div
                ref={optionsPopoverRef}
                role="dialog"
                aria-label={t('Symmetry Ruler Options')}
                data-testid="symmetry-ruler-popover"
                data-native-occluder="true"
                onPointerDown={(e) => e.stopPropagation()}
                onWheel={(e) => e.stopPropagation()}
                className="absolute top-full left-1/2 -translate-x-1/2 mt-2 w-[248px] rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover p-2.5 text-[11px] text-ui-primary space-y-2.5 select-none z-50"
              >
                <div className="flex items-center justify-between pb-1.5 border-b border-ui-subtle">
                  <span className="font-medium text-xs">{t('Symmetry Ruler')}</span>
                  <button
                    type="button"
                    onClick={() => setOptionsOpen(false)}
                    aria-label={t('Close Symmetry Ruler Options')}
                    className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>

                {/* Mode Selector Grid */}
                <div className="space-y-1">
                  <div className="text-[9.5px] uppercase tracking-wider text-ui-muted">
                    {t('Axis Mode')}
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {SYMMETRY_MODE_OPTIONS.map((opt) => {
                      const selected = config.mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`symmetry-mode-${opt.id}`}
                          aria-pressed={selected}
                          onClick={() => updateSymmetry({ mode: opt.id, enabled: true })}
                          className={`h-6 px-2 rounded-ui-xs border text-[10.5px] font-medium transition-colors cursor-pointer truncate ${
                            opt.id === 'kaleidoscope' ? 'col-span-2' : ''
                          } ${
                            selected
                              ? 'bg-ui-control-active border-ui-accent-border text-ui-accent'
                              : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                          }`}
                        >
                          {t(opt.label)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Radial Count (2–16) */}
                {showRadialCount && (
                  <ScrubSlider
                    data-testid="symmetry-radial-count-slider"
                    label={t('Radial Count')}
                    size="xs"
                    min={2}
                    max={16}
                    step={1}
                    defaultValue={6}
                    value={config.radialCount}
                    onChange={(v) => updateSymmetry({ radialCount: Math.round(v) })}
                  />
                )}

                {/* Center X & Y Sliders (0%..100%) */}
                <div className="space-y-1.5">
                  <ScrubSlider
                    data-testid="symmetry-center-x-slider"
                    label={t('Center X')}
                    size="xs"
                    min={0}
                    max={100}
                    step={0.5}
                    defaultValue={50}
                    unit="%"
                    value={centerXPct}
                    onChange={(v) =>
                      updateSymmetry({ centerX: Math.max(0, Math.min(1, v / 100)) })
                    }
                  />
                  <ScrubSlider
                    data-testid="symmetry-center-y-slider"
                    label={t('Center Y')}
                    size="xs"
                    min={0}
                    max={100}
                    step={0.5}
                    defaultValue={50}
                    unit="%"
                    value={centerYPct}
                    onChange={(v) =>
                      updateSymmetry({ centerY: Math.max(0, Math.min(1, v / 100)) })
                    }
                  />
                </div>

                {/* Axis Angle (-180°..180°) */}
                <ScrubSlider
                  data-testid="symmetry-angle-slider"
                  label={t('Angle')}
                  size="xs"
                  min={-180}
                  max={180}
                  step={1}
                  defaultValue={0}
                  unit="°"
                  value={config.angleDeg}
                  onChange={(v) => updateSymmetry({ angleDeg: Math.round(v) })}
                />

                {/* Visibility, Lock & Recenter */}
                <div className="pt-1.5 border-t border-ui-subtle space-y-1.5">
                  <ToggleSwitch
                    data-testid="symmetry-visible-toggle"
                    size="xs"
                    label={t('Show Guide Lines')}
                    checked={config.visible}
                    onChange={(checked) => updateSymmetry({ visible: checked })}
                  />
                  <ToggleSwitch
                    data-testid="symmetry-lock-toggle"
                    size="xs"
                    label={t('Lock Handles')}
                    checked={isLocked}
                    onChange={(checked) => updateSymmetry({ locked: checked })}
                  />
                  <button
                    type="button"
                    data-testid="symmetry-recenter-btn"
                    onClick={() => updateSymmetry({ centerX: 0.5, centerY: 0.5 })}
                    className="w-full h-6 px-2 rounded-ui-sm bg-ui-input hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary flex items-center justify-center gap-1 transition-colors cursor-pointer"
                  >
                    <Crosshair className="w-3 h-3" />
                    <span>{t('Recenter Axis (50%, 50%)')}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="h-3.5 w-px bg-ui-subtle mx-0.5" />

          {/* Lock / Unlock On-Canvas Handles */}
          <button
            type="button"
            data-testid="symmetry-ruler-lock-btn"
            onClick={() => updateSymmetry({ locked: !isLocked })}
            title={
              isLocked
                ? t('Unlock Handles (Move Center & Angle)')
                : t('Lock Handles (Freeze Center & Angle)')
            }
            aria-pressed={isLocked}
            className={`px-1.5 py-0.5 rounded-ui-xs border flex items-center gap-1 cursor-pointer transition-colors ${
              isLocked
                ? 'bg-ui-warning/15 text-ui-warning border-ui-warning/40'
                : 'border-transparent text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
          >
            {isLocked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
            <span>{isLocked ? t('Locked') : t('Lock')}</span>
          </button>

          {/* Show / Hide Guide Lines */}
          <button
            type="button"
            data-testid="symmetry-ruler-visible-btn"
            onClick={() => updateSymmetry({ visible: !config.visible })}
            title={config.visible ? t('Hide Guide Lines') : t('Show Guide Lines')}
            aria-pressed={config.visible}
            className={`w-6 h-5 rounded-ui-xs flex items-center justify-center cursor-pointer transition-colors ${
              config.visible
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-inset ring-ui-accent-border'
                : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
          >
            {config.visible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
          </button>

          {/* Quick Recenter Axis */}
          {!isLocked && (
            <button
              type="button"
              data-testid="symmetry-ruler-recenter-btn"
              onClick={() => updateSymmetry({ centerX: 0.5, centerY: 0.5 })}
              title={t('Recenter Axis (50%, 50%)')}
              className="w-6 h-5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer transition-colors"
            >
              <Crosshair className="w-3 h-3" />
            </button>
          )}

          {/* Close / Disable Symmetry Ruler */}
          <button
            type="button"
            data-testid="symmetry-ruler-close-btn"
            onClick={() => updateSymmetry({ enabled: false })}
            title={t('Disable Symmetry Ruler')}
            className="w-6 h-5 rounded-ui-xs flex items-center justify-center text-ui-icon-muted hover:text-ui-danger hover:bg-ui-danger/15 cursor-pointer transition-colors"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </>
    );
  }
);
SymmetryRulerOverlay.displayName = 'SymmetryRulerOverlay';
