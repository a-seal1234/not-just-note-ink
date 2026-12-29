import React, { useRef, useState, useMemo, useCallback } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import { PressureCurvePoint, PressureCurveSettings } from '../types/settings';
import {
  CSP_PRESSURE_CURVE_PRESETS,
  PEN_PRESSURE_PRESET_IDS,
  calculatePressureOpacity,
  clampPressureGamma,
  createPressureCurvePreset,
  detectMatchingPressurePreset,
  evaluateGlobalPressureCurve,
  evaluatePenPressureCurve,
  normalizePressureCurve,
  samplePenPressureCurve,
  samplePressureCurve,
  sanitizePressureCurvePoints,
  sanitizePressureInputRange,
} from '../utils/pressureCurve';
import { useI18n } from '../i18n';

export interface PressureCurveEditorProps {
  value: PressureCurveSettings;
  onChange: (next: PressureCurveSettings) => void;
  /** 'full' = side-by-side graph + test strip (Settings modal); 'compact' = single-column (Inspector / Studio / Popover). */
  variant?: 'full' | 'compact';
  title?: string;
  subtitle?: string;
  showHeader?: boolean;
  showEnabledToggle?: boolean;
  showTestStrip?: boolean;
  presets?: 'global' | 'pen';
  /** Optional per-pen sensitivity gamma (0.4..2.5) overlaid on the curve preview. */
  gamma?: number;
  /** Optional per-pen deadzone / activation threshold (0..0.95) shaded on the curve preview. */
  inputMin?: number;
  /** Optional per-pen max pressure saturation ceiling (0.05..1.0) shaded on the curve preview. */
  inputMax?: number;
  onReset?: () => void;
  resetLabel?: string;
  height?: number;
  /** External live stylus input pressure (0..1) from Brush Studio scratchpad to animate crosshair. */
  liveInputPressure?: number | null;
  disabled?: boolean;
}

const SVG_W = 220;
const SVG_H = 180;
const PAD = 14;
const PLOT_W = SVG_W - PAD * 2;
const PLOT_H = SVG_H - PAD * 2;
const MAX_CONTROL_POINTS = 8;

const PEN_PRESET_DISPLAY_LABELS: Record<(typeof PEN_PRESSURE_PRESET_IDS)[number], string> = {
  linear: 'Linear',
  soft: 'Soft',
  'g-pen': 'G-Pen',
  firm: 'Firm',
  chisel: 'Hard',
};

function toSvgX(nx: number): number {
  return PAD + Math.max(0, Math.min(1, nx)) * PLOT_W;
}

function toSvgY(ny: number): number {
  return PAD + (1 - Math.max(0, Math.min(1, ny))) * PLOT_H;
}

function fromClientToNorm(
  svg: SVGSVGElement,
  clientX: number,
  clientY: number
): PressureCurvePoint {
  const rect = svg.getBoundingClientRect();
  const sx = ((clientX - rect.left) / Math.max(1, rect.width)) * SVG_W;
  const sy = ((clientY - rect.top) / Math.max(1, rect.height)) * SVG_H;
  const nx = Math.max(0, Math.min(1, (sx - PAD) / PLOT_W));
  const ny = Math.max(0, Math.min(1, 1 - (sy - PAD) / PLOT_H));
  return [nx, ny];
}

export const PressureCurveEditor: React.FC<PressureCurveEditorProps> = ({
  value,
  onChange,
  variant = 'full',
  title,
  subtitle,
  showHeader,
  showEnabledToggle,
  showTestStrip,
  presets,
  gamma,
  inputMin,
  inputMax,
  onReset,
  resetLabel,
  height,
  liveInputPressure,
  disabled = false,
}) => {
  const { t, tc, td } = useI18n();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const testCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingIdxRef = useRef<number | null>(null);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [liveSample, setLiveSample] = useState<{ input: number; output: number } | null>(null);

  const isCompact = variant === 'compact';
  const resolvedShowHeader = showHeader ?? (!isCompact || Boolean(title));
  const resolvedShowEnabledToggle = showEnabledToggle ?? !isCompact;
  const resolvedShowTestStrip = showTestStrip ?? !isCompact;
  const resolvedPresetsMode = presets ?? (isCompact ? 'pen' : 'global');
  const resolvedHeight = height ?? (isCompact ? 148 : 180);
  const resolvedTitle = title ?? t('Global Pen Pressure Curve');
  const resolvedSubtitle =
    subtitle ??
    (isCompact
      ? undefined
      : t('Click curve to add point, drag to adjust, double-click interior point to remove'));

  const testStrokeRef = useRef<{
    active: boolean;
    pointerId: number;
    lastX: number;
    lastY: number;
    lastWidth: number;
    lastAlpha: number;
  }>({
    active: false,
    pointerId: -1,
    lastX: 0,
    lastY: 0,
    lastWidth: 1,
    lastAlpha: 1,
  });

  const safeValue = useMemo(() => normalizePressureCurve(value), [value]);
  const points = safeValue.points;
  const isInteractive = !disabled && (resolvedShowEnabledToggle ? safeValue.enabled : true);

  const safeGamma = useMemo(() => clampPressureGamma(gamma), [gamma]);
  const safeRange = useMemo(
    () => sanitizePressureInputRange(inputMin, inputMax),
    [inputMin, inputMax]
  );
  const hasInputCalibration =
    Math.abs(safeGamma - 1.0) > 0.01 ||
    safeRange.inputMin > 0.005 ||
    safeRange.inputMax < 0.995;

  const activePresetId = useMemo(
    () => detectMatchingPressurePreset(points, resolvedPresetsMode),
    [points, resolvedPresetsMode]
  );

  const rawCurveSettings = useMemo<PressureCurveSettings>(
    () => ({
      enabled: resolvedShowEnabledToggle ? safeValue.enabled : true,
      preset: safeValue.preset,
      points,
    }),
    [points, resolvedShowEnabledToggle, safeValue.enabled, safeValue.preset]
  );

  const sampledRawCurve = useMemo(
    () => samplePressureCurve(rawCurveSettings, 64),
    [rawCurveSettings]
  );

  const sampledEffectiveCurve = useMemo(() => {
    if (!hasInputCalibration) return sampledRawCurve;
    return samplePenPressureCurve(
      {
        pressureCurve: points,
        pressureCurveGamma: safeGamma,
        pressureInputMin: safeRange.inputMin,
        pressureInputMax: safeRange.inputMax,
        ignoreGlobalPressureCurve: true,
      },
      64
    );
  }, [hasInputCalibration, points, safeGamma, safeRange.inputMax, safeRange.inputMin, sampledRawCurve]);

  const rawCurvePathD = useMemo(() => {
    if (sampledRawCurve.length === 0) return '';
    return sampledRawCurve
      .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${toSvgX(x).toFixed(2)},${toSvgY(y).toFixed(2)}`)
      .join(' ');
  }, [sampledRawCurve]);

  const curvePathD = useMemo(() => {
    if (sampledEffectiveCurve.length === 0) return '';
    return sampledEffectiveCurve
      .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${toSvgX(x).toFixed(2)},${toSvgY(y).toFixed(2)}`)
      .join(' ');
  }, [sampledEffectiveCurve]);

  const areaPathD = useMemo(() => {
    if (!curvePathD) return '';
    const xEnd = toSvgX(1).toFixed(2);
    const xStart = toSvgX(0).toFixed(2);
    const yBase = toSvgY(0).toFixed(2);
    return `${curvePathD} L${xEnd},${yBase} L${xStart},${yBase} Z`;
  }, [curvePathD]);

  const evaluateEffective = useCallback(
    (rawP: number): number => {
      if (resolvedShowEnabledToggle && !safeValue.enabled) {
        return Math.max(0, Math.min(1, rawP));
      }
      if (hasInputCalibration) {
        return evaluatePenPressureCurve(
          rawP,
          {
            pressureCurve: points,
            pressureCurveGamma: safeGamma,
            pressureInputMin: safeRange.inputMin,
            pressureInputMax: safeRange.inputMax,
            ignoreGlobalPressureCurve: true,
          },
          null
        );
      }
      return evaluateGlobalPressureCurve(rawP, rawCurveSettings);
    },
    [
      hasInputCalibration,
      points,
      rawCurveSettings,
      resolvedShowEnabledToggle,
      safeGamma,
      safeRange.inputMax,
      safeRange.inputMin,
      safeValue.enabled,
    ]
  );

  const displayedLiveSample = useMemo(() => {
    if (typeof liveInputPressure === 'number' && Number.isFinite(liveInputPressure)) {
      const clampedIn = Math.max(0, Math.min(1, liveInputPressure));
      return {
        input: clampedIn,
        output: evaluateEffective(clampedIn),
      };
    }
    return liveSample;
  }, [evaluateEffective, liveInputPressure, liveSample]);

  const updatePoints = useCallback(
    (nextPts: PressureCurvePoint[]) => {
      const sanitized = sanitizePressureCurvePoints(nextPts);
      const matched = detectMatchingPressurePreset(sanitized, 'global');
      onChange({
        enabled: safeValue.enabled,
        preset:
          matched === 'linear' || matched === 'soft' || matched === 'hard'
            ? matched
            : 'custom',
        points: sanitized,
      });
    },
    [onChange, safeValue.enabled]
  );

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!isInteractive || e.button !== 0 || !svgRef.current) return;
    const [nx, ny] = fromClientToNorm(svgRef.current, e.clientX, e.clientY);

    // Hit-test existing control points first
    let hitIdx = -1;
    let bestDist = 14;
    const px = toSvgX(nx);
    const py = toSvgY(ny);
    for (let i = 0; i < points.length; i++) {
      const d = Math.hypot(toSvgX(points[i][0]) - px, toSvgY(points[i][1]) - py);
      if (d < bestDist) {
        bestDist = d;
        hitIdx = i;
      }
    }

    if (hitIdx >= 0) {
      draggingIdxRef.current = hitIdx;
      setSelectedIdx(hitIdx);
      try {
        svgRef.current.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic pointer capture failures
      }
      return;
    }

    // Insert new interior point if under limit
    if (points.length < MAX_CONTROL_POINTS && nx > 0.03 && nx < 0.97) {
      const next = [...points, [nx, ny] as PressureCurvePoint].sort((a, b) => a[0] - b[0]);
      const insertedIdx = next.findIndex(
        (p) => Math.abs(p[0] - nx) < 1e-4 && Math.abs(p[1] - ny) < 1e-4
      );
      updatePoints(next);
      if (insertedIdx >= 0) {
        draggingIdxRef.current = insertedIdx;
        setSelectedIdx(insertedIdx);
        try {
          svgRef.current.setPointerCapture(e.pointerId);
        } catch {
          // Ignore synthetic pointer capture failures
        }
      }
    }
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const idx = draggingIdxRef.current;
    if (!isInteractive || idx === null || !svgRef.current) return;
    const [nx, ny] = fromClientToNorm(svgRef.current, e.clientX, e.clientY);
    const next = points.map(([x, y]) => [x, y] as PressureCurvePoint);
    if (next.length < 2 || idx < 0 || idx >= next.length) return;

    if (idx === 0) {
      next[0] = [0, ny];
    } else if (idx === next.length - 1) {
      next[next.length - 1] = [1, ny];
    } else {
      const prevPt = next[idx - 1];
      const nextPt = next[idx + 1];
      const minX = (prevPt ? prevPt[0] : 0) + 0.03;
      const maxX = (nextPt ? nextPt[0] : 1) - 0.03;
      next[idx] = [Math.max(minX, Math.min(maxX, nx)), ny];
    }
    onChange({
      enabled: safeValue.enabled,
      preset: 'custom',
      points: next,
    });
  };

  const handleSvgPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (draggingIdxRef.current !== null && svgRef.current) {
      try {
        if (svgRef.current.hasPointerCapture(e.pointerId)) {
          svgRef.current.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors
      }
    }
    draggingIdxRef.current = null;
  };

  const removePointAt = (idx: number) => {
    if (!isInteractive || idx <= 0 || idx >= points.length - 1) return;
    const next = points.filter((_, i) => i !== idx);
    setSelectedIdx(null);
    updatePoints(next);
  };

  // --- Live Stylus Testing Strip ---
  const clearTestCanvas = () => {
    const canvas = testCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    setLiveSample(null);
  };

  const getTestRawPressure = (e: React.PointerEvent<HTMLCanvasElement>, normX: number): number => {
    if (e.pointerType === 'pen' || e.pointerType === 'touch') {
      return Math.max(0, Math.min(1, e.pressure || 0));
    }
    // Mouse fallback: smooth horizontal pressure ramp 0.05..1.0 so mouse users can preview curve response
    return Math.max(0.05, Math.min(1, normX));
  };

  const drawTestDotOrSegment = (
    x0: number,
    y0: number,
    w0: number,
    a0: number,
    x1: number,
    y1: number,
    w1: number,
    a1: number
  ) => {
    const canvas = testCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist / 1.5));
    const resolvedInk =
      (typeof window !== 'undefined'
        ? getComputedStyle(document.documentElement).getPropertyValue('--ui-text-primary').trim()
        : '') || 'rgb(128, 128, 128)';
    ctx.save();
    ctx.fillStyle = resolvedInk;
    for (let i = 0; i <= steps; i++) {
      const tStep = i / steps;
      const x = x0 + (x1 - x0) * tStep;
      const y = y0 + (y1 - y0) * tStep;
      const r = Math.max(0.6, (w0 + (w1 - w0) * tStep) * 0.5);
      const alpha = Math.max(0.06, Math.min(1, a0 + (a1 - a0) * tStep));
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  };

  const handleTestPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = testCanvasRef.current;
    if (!canvas || e.button !== 0) return;
    e.preventDefault();
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic capture errors
    }

    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;
    const rawP = getTestRawPressure(e, (e.clientX - rect.left) / Math.max(1, rect.width));
    const mappedP = evaluateEffective(rawP);
    const width = 1.5 + mappedP * 18;
    const alpha = calculatePressureOpacity(1.0, mappedP, true, 0.12, null);

    testStrokeRef.current = {
      active: true,
      pointerId: e.pointerId,
      lastX: x,
      lastY: y,
      lastWidth: width,
      lastAlpha: alpha,
    };
    setLiveSample({ input: rawP, output: mappedP });
    drawTestDotOrSegment(x, y, width, alpha, x, y, width, alpha);
  };

  const handleTestPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const st = testStrokeRef.current;
    const canvas = testCanvasRef.current;
    if (!st.active || st.pointerId !== e.pointerId || !canvas) return;

    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;
    const rawP = getTestRawPressure(e, (e.clientX - rect.left) / Math.max(1, rect.width));
    const mappedP = evaluateEffective(rawP);
    const width = 1.5 + mappedP * 18;
    const alpha = calculatePressureOpacity(1.0, mappedP, true, 0.12, null);

    drawTestDotOrSegment(st.lastX, st.lastY, st.lastWidth, st.lastAlpha, x, y, width, alpha);
    st.lastX = x;
    st.lastY = y;
    st.lastWidth = width;
    st.lastAlpha = alpha;
    setLiveSample({ input: rawP, output: mappedP });
  };

  const handleTestPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const st = testStrokeRef.current;
    if (!st.active || st.pointerId !== e.pointerId) return;
    st.active = false;
    st.pointerId = -1;
    try {
      if (testCanvasRef.current?.hasPointerCapture(e.pointerId)) {
        testCanvasRef.current.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }
  };

  const handleSelectPenPreset = (presetId: (typeof PEN_PRESSURE_PRESET_IDS)[number]) => {
    if (disabled) return;
    const def = CSP_PRESSURE_CURVE_PRESETS[presetId];
    const pts: PressureCurvePoint[] = def
      ? def.points.map(([x, y]) => [x, y] as PressureCurvePoint)
      : [
          [0, 0],
          [1, 1],
        ];
    onChange({
      enabled: safeValue.enabled,
      preset: presetId === 'linear' || presetId === 'soft' ? presetId : 'custom',
      points: pts,
    });
  };

  const deadzoneSvgW = Math.max(0, toSvgX(safeRange.inputMin) - PAD);
  const ceilingSvgX = toSvgX(safeRange.inputMax);
  const ceilingSvgW = Math.max(0, PAD + PLOT_W - ceilingSvgX);

  const curveGraphCard = (
    <div className="bg-ui-header border border-ui-subtle rounded-ui-md p-1.5 flex flex-col items-center">
      <svg
        ref={svgRef}
        data-testid="pressure-curve-svg"
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        onPointerDown={handleSvgPointerDown}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
        onPointerCancel={handleSvgPointerUp}
        style={{ height: `${resolvedHeight}px` }}
        className={`w-full touch-none select-none ${
          isInteractive ? 'cursor-crosshair' : 'opacity-45 pointer-events-none'
        }`}
      >
        {/* Plot background */}
        <rect
          x={PAD}
          y={PAD}
          width={PLOT_W}
          height={PLOT_H}
          fill="var(--ui-bg-input)"
          stroke="var(--ui-border-default)"
          strokeWidth="1"
        />

        {/* Per-pen input deadzone & ceiling bands */}
        {safeRange.inputMin > 0.005 && (
          <g pointerEvents="none">
            <rect
              x={PAD}
              y={PAD}
              width={deadzoneSvgW}
              height={PLOT_H}
              fill="var(--ui-border-subtle)"
              opacity="0.55"
            />
            <line
              x1={toSvgX(safeRange.inputMin)}
              y1={PAD}
              x2={toSvgX(safeRange.inputMin)}
              y2={PAD + PLOT_H}
              stroke="var(--ui-border-strong)"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
          </g>
        )}
        {safeRange.inputMax < 0.995 && (
          <g pointerEvents="none">
            <rect
              x={ceilingSvgX}
              y={PAD}
              width={ceilingSvgW}
              height={PLOT_H}
              fill="var(--ui-border-subtle)"
              opacity="0.55"
            />
            <line
              x1={ceilingSvgX}
              y1={PAD}
              x2={ceilingSvgX}
              y2={PAD + PLOT_H}
              stroke="var(--ui-border-strong)"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
          </g>
        )}

        {/* 25% / 50% / 75% grid lines */}
        {[0.25, 0.5, 0.75].map((gridT) => (
          <g key={gridT} stroke="var(--ui-border-subtle)" strokeWidth="1">
            <line x1={toSvgX(gridT)} y1={PAD} x2={toSvgX(gridT)} y2={PAD + PLOT_H} />
            <line x1={PAD} y1={toSvgY(gridT)} x2={PAD + PLOT_W} y2={toSvgY(gridT)} />
          </g>
        ))}

        {/* Linear reference diagonal */}
        <line
          x1={toSvgX(0)}
          y1={toSvgY(0)}
          x2={toSvgX(1)}
          y2={toSvgY(1)}
          stroke="var(--ui-border-strong)"
          strokeWidth="1"
          strokeDasharray="3 3"
        />

        {/* Area fill under effective curve */}
        {areaPathD && <path d={areaPathD} fill="var(--ui-accent)" fillOpacity={0.14} />}

        {/* Subtle dashed base control spline when gamma/range shifts effective curve */}
        {hasInputCalibration && rawCurvePathD && (
          <path
            d={rawCurvePathD}
            fill="none"
            stroke="var(--ui-text-muted)"
            strokeWidth="1.25"
            strokeDasharray="3 3"
            opacity="0.65"
          />
        )}

        {/* Effective monotone spline curve */}
        {curvePathD && (
          <path
            d={curvePathD}
            fill="none"
            stroke="var(--ui-accent)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {/* Live test / scratchpad input-output crosshair */}
        {displayedLiveSample && (
          <g pointerEvents="none" data-testid="pressure-curve-live-crosshair">
            <line
              x1={toSvgX(displayedLiveSample.input)}
              y1={PAD}
              x2={toSvgX(displayedLiveSample.input)}
              y2={PAD + PLOT_H}
              stroke="var(--ui-border-strong)"
              strokeWidth="1"
            />
            <circle
              cx={toSvgX(displayedLiveSample.input)}
              cy={toSvgY(displayedLiveSample.output)}
              r="4"
              fill="var(--ui-text-primary)"
              stroke="var(--ui-bg-input)"
              strokeWidth="1.5"
            />
          </g>
        )}

        {/* Draggable Control Points */}
        {points.map(([px, py], idx) => {
          const isEndpoint = idx === 0 || idx === points.length - 1;
          const isSelected = selectedIdx === idx;
          return (
            <circle
              key={`${idx}-${px.toFixed(3)}`}
              cx={toSvgX(px)}
              cy={toSvgY(py)}
              r={isSelected ? 5.5 : 4.5}
              fill={isEndpoint ? 'var(--ui-text-primary)' : 'var(--ui-accent)'}
              stroke="var(--ui-bg-input)"
              strokeWidth="1.5"
              className="cursor-grab"
              onDoubleClick={(e) => {
                e.stopPropagation();
                removePointAt(idx);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                removePointAt(idx);
              }}
            />
          );
        })}
      </svg>
      <div className="w-full flex justify-between items-center px-1.5 pt-0.5 text-[9px] font-ui-mono tabular-nums text-ui-muted">
        <span>{t('Input 0%')}</span>
        <span>
          {displayedLiveSample
            ? t('In {inPct}% -> Out {outPct}%', {
                inPct: Math.round(displayedLiveSample.input * 100),
                outPct: Math.round(displayedLiveSample.output * 100),
              })
            : t('Output Y / Input X')}
        </span>
        <span>100%</span>
      </div>
    </div>
  );

  return (
    <section className={isCompact ? 'space-y-1.5' : 'space-y-3'}>
      {resolvedShowHeader && (
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className={isCompact ? 'text-[11px] font-medium text-ui-primary' : 'text-xs font-medium text-ui-primary'}>
              {resolvedTitle}
            </h3>
            {resolvedSubtitle && (
              <p className="text-[11px] text-ui-muted">{resolvedSubtitle}</p>
            )}
          </div>
          {resolvedShowEnabledToggle && (
            <label className="flex items-center gap-1.5 text-[11px] text-ui-primary cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={safeValue.enabled}
                onChange={(e) => onChange({ ...safeValue, enabled: e.target.checked })}
              />
              <span>{t('Enabled')}</span>
            </label>
          )}
        </div>
      )}

      {/* Preset Row */}
      <div className="flex items-center gap-1 flex-wrap">
        {resolvedPresetsMode === 'global'
          ? (['linear', 'soft', 'hard'] as const).map((preset) => {
              const active = activePresetId === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  disabled={disabled}
                  data-testid={`pressure-preset-${preset}`}
                  onClick={() => onChange(createPressureCurvePreset(preset, safeValue.enabled))}
                  className={`px-2.5 py-1 rounded-ui-sm text-[11px] capitalize transition-colors cursor-pointer border ${
                    active
                      ? 'bg-ui-control-active text-ui-primary border-ui-accent-border font-medium'
                      : 'bg-ui-header text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
                  } ${disabled ? 'opacity-45 cursor-not-allowed' : ''}`}
                >
                  {tc('pressure', preset)}
                </button>
              );
            })
          : PEN_PRESSURE_PRESET_IDS.map((presetId) => {
              const active = activePresetId === presetId;
              const def = CSP_PRESSURE_CURVE_PRESETS[presetId];
              return (
                <button
                  key={presetId}
                  type="button"
                  disabled={disabled}
                  data-testid={`pressure-preset-${presetId}`}
                  title={def?.label ? td(def.label) : undefined}
                  onClick={() => handleSelectPenPreset(presetId)}
                  className={`flex-1 min-w-0 px-1.5 py-0.5 rounded-ui-xs text-[10px] transition-colors cursor-pointer border text-center truncate ${
                    active
                      ? 'bg-ui-control-active text-ui-primary border-ui-accent-border font-medium'
                      : 'bg-ui-header text-ui-secondary border-ui-subtle hover:text-ui-primary hover:bg-ui-control-hover'
                  } ${disabled ? 'opacity-45 cursor-not-allowed' : ''}`}
                >
                  {tc('pressure', PEN_PRESET_DISPLAY_LABELS[presetId])}
                </button>
              );
            })}

        {onReset && (
          <button
            type="button"
            disabled={disabled}
            onClick={onReset}
            title={resetLabel ?? t('Reset Curve')}
            className="h-5 px-1.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary flex items-center gap-1 cursor-pointer shrink-0 transition-colors"
          >
            <RotateCcw className="w-2.5 h-2.5" />
            {resetLabel && <span>{resetLabel}</span>}
          </button>
        )}

        {!isCompact && displayedLiveSample && (
          <span className="ml-auto font-ui-mono tabular-nums text-[10px] text-ui-muted">
            {t('In {inPct}% -> Out {outPct}%', {
              inPct: Math.round(displayedLiveSample.input * 100),
              outPct: Math.round(displayedLiveSample.output * 100),
            })}
          </span>
        )}
      </div>

      {/* Curve Graph (+ optional Live Stylus Test Strip) */}
      {resolvedShowTestStrip ? (
        <div className="grid grid-cols-1 sm:grid-cols-[220px_1fr] gap-3 items-stretch">
          {curveGraphCard}

          {/* Live Stylus Test Strip */}
          <div className="bg-ui-header border border-ui-subtle rounded-ui-md p-2.5 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[11px] font-medium text-ui-primary">
                  {t('Live Stylus Test Strip')}
                </div>
                <div className="text-[10px] text-ui-muted">
                  {t('Draw with pen (or drag left-to-right with mouse) to test size & opacity')}
                </div>
              </div>
              <button
                type="button"
                onClick={clearTestCanvas}
                className="flex items-center gap-1 px-2 py-1 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary cursor-pointer transition-colors"
                title={t('Clear test strip')}
              >
                <Trash2 className="w-3 h-3" />
                <span>{t('Clear')}</span>
              </button>
            </div>
            <canvas
              ref={testCanvasRef}
              width={360}
              height={132}
              onPointerDown={handleTestPointerDown}
              onPointerMove={handleTestPointerMove}
              onPointerUp={handleTestPointerUp}
              onPointerCancel={handleTestPointerUp}
              className="w-full h-[132px] rounded-ui-sm bg-ui-input border border-ui-default touch-none cursor-crosshair block"
            />
          </div>
        </div>
      ) : (
        curveGraphCard
      )}
    </section>
  );
};
