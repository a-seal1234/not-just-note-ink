import {
  BristleSettings,
  BrushDynamics,
  BrushPresetId,
  BrushRenderMode,
  BrushSettings,
  CspAngleDynamicsMode,
  CspAntiAliasLevel,
  CspBlendTipsMode,
  CspBrushCombineMode,
  CspDualBrushConfig,
  CspPaperTextureMode,
  CspSensorConfig,
  CspSpraySettings,
  CspSubTip,
  CspSubTipOrder,
  CspTaperSettings,
  CspTipFlipMode,
  DualBrushCompositeMode,
  GrainMappingMode,
  ImpastoSettings,
  NaturalMixingMode,
  NaturalPaintSettings,
  Point,
  SurfaceTextureId,
} from '../types/editor';
import { getBuiltinBrushConfig } from './presetBrushes';
import { getLegacyPencilPresetDefaults } from './brushMath';
import { evaluatePenPressureCurve, resolveEffectiveBrushPressureCurve } from './pressureCurve';
import { resolveDualBrushConfig } from './dualBrushConfig';
import { isNativeCanvasActive, renderNativeBrushPreview } from './nativeEngineBridge';
import { recoveryService } from '../services/recoveryService';
import { getEffectivePhysicalDpr } from './interfaceScale';

export interface BrushPreviewOptions {
  preset?: BrushPresetId;
  size?: number;
  flow?: number;
  brushDensity?: number;
  opacity?: number;
  grain?: number;
  textureDensity?: number;
  paperTexture?: string;
  paperTextureImage?: HTMLImageElement;
  paperTextureMode?: CspPaperTextureMode;
  paperTextureScale?: number;
  paperTextureRotate?: number;
  paperTextureOffsetX?: number;
  paperTextureOffsetY?: number;
  paperTextureContrast?: number;
  paperTextureBrightness?: number;
  paperTextureApplyEachPlot?: boolean;
  paperTextureEmphasizeDensity?: boolean;
  paperTextureInverted?: boolean;
  hardness?: number;
  spacing?: number;
  minSizeFactor?: number;
  usePressure?: boolean;
  useTilt?: boolean;
  tiltScale?: number;
  useVelocity?: boolean;
  color?: string;
  secondaryColor?: string;
  backgroundColor?: string;
  isSelected?: boolean;
  tool?: 'brush' | 'eraser';
  customTipDataUrl?: string;
  customTipImage?: HTMLImageElement;
  customTipAngle?: number;
  customTipAngleDynamics?: CspAngleDynamicsMode;
  customTipRotationRandomScale?: number;
  isColorTip?: boolean;
  isDualToneTip?: boolean;
  isRibbon?: boolean;
  subTips?: CspSubTip[];
  subTipOrder?: CspSubTipOrder;
  subTipImages?: HTMLImageElement[];
  thickness?: number;
  thicknessVertical?: boolean;
  thicknessSensor?: CspSensorConfig;
  flipH?: CspTipFlipMode;
  flipV?: CspTipFlipMode;
  blendTipsMode?: CspBlendTipsMode;
  brushCombineMode?: CspBrushCombineMode;
  adjustDensityByGap?: boolean;
  cspRules?: boolean;
  antiAlias?: number;
  pressureCurve?: [number, number][];
  pressureCurveGamma?: number;
  pressureSmoothing?: number;
  pressureInputMin?: number;
  pressureInputMax?: number;
  ignoreGlobalPressureCurve?: boolean;
  velocityCurve?: [number, number][];
  sizeSensor?: CspSensorConfig;
  opacitySensor?: CspSensorConfig;
  densitySensor?: CspSensorConfig;
  intervalSensor?: CspSensorConfig;
  textureDensitySensor?: CspSensorConfig;
  angleSensor?: CspSensorConfig;
  scatterSensor?: CspSensorConfig;
  spray?: CspSpraySettings;
  taper?: CspTaperSettings;
  dynamics?: BrushDynamics;
  colorMixing?: boolean;
  perceptualMixing?: boolean;
  amountOfPaint?: number;
  densityOfPaint?: number;
  colorStretch?: number;
  amountOfPaintSensor?: CspSensorConfig;
  densityOfPaintSensor?: CspSensorConfig;
  colorStretchSensor?: CspSensorConfig;
  useBlur?: boolean;
  blurStrength?: number;
  mixingMode?: NaturalMixingMode;
  wetEdge?: number;
  wetEdgeRadius?: number;
  wetEdgeAlphaPower?: number;
  wetEdgeValuePower?: number;
  dualBrush?: boolean;
  dualBrushConfig?: CspDualBrushConfig;
  dualBrushCompositeMode?: DualBrushCompositeMode | string;
  dualTipDataUrl?: string;
  dualTipImage?: HTMLImageElement;
  dualSize?: number;
  dualLinkSize?: boolean;
  dualSpacing?: number;
  dualScatter?: number;
  dualThickness?: number;
  dualThicknessVertical?: boolean;
  dualAngle?: number;
  dualAngleDynamics?: CspAngleDynamicsMode;
  dualAngleSensor?: CspSensorConfig;
  dualHardness?: number;
  dualDensity?: number;
  dualSubTips?: CspSubTip[];
  dualSubTipImages?: HTMLImageElement[];
  dualSubTipOrder?: CspSubTipOrder;
  dualFlipH?: CspTipFlipMode;
  dualFlipV?: CspTipFlipMode;
  dualSpray?: CspSpraySettings;
  dualIsRibbon?: boolean;
  dualScale?: number;
  surfaceTextureId?: SurfaceTextureId;
  grainMappingMode?: GrainMappingMode;
  dualSurfaceTextureId?: SurfaceTextureId;
  dualGrainDepth?: number;
  renderMode?: BrushRenderMode;
  bristle?: BristleSettings;
  naturalPaint?: NaturalPaintSettings;
  impasto?: ImpastoSettings;
  width?: number;
  height?: number;
}

interface NativePreviewTask {
  canvas: HTMLCanvasElement;
  token: number;
  cacheKey: string;
  tool: 'brush' | 'eraser';
  previewSettings: BrushSettings;
  strokeColor: string;
  secondaryColor: string;
  bgColor: string;
  targetWidth: number;
  targetHeight: number;
}

const previewCache = new Map<string, HTMLCanvasElement>();
const gpuUpgradedCacheKeys = new Set<string>();
const inFlightNativeKeys = new Set<string>();
const nativePreviewQueue: NativePreviewTask[] = [];
const canvasRequestTokens = new WeakMap<HTMLCanvasElement, number>();
const liveCardDebounceTimers = new WeakMap<HTMLCanvasElement, ReturnType<typeof setTimeout>>();

const MAX_CACHE_ENTRIES = 220;
const MAX_CONCURRENT_NATIVE_PREVIEWS = 2;
const LIVE_CARD_NATIVE_DEBOUNCE_MS = 64;

let inFlightNativeCount = 0;
let drawingActiveUnsub: (() => void) | null = null;

function ensureDrawingIdleResumeListener(): void {
  if (drawingActiveUnsub !== null) return;
  drawingActiveUnsub = recoveryService.subscribeDrawingActive((active) => {
    if (!active && nativePreviewQueue.length > 0) {
      drainNativePreviewQueue();
    }
  });
}

function releaseCanvasBackingStore(
  canvas: HTMLCanvasElement | OffscreenCanvas | null | undefined
): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function getCachedPreview(cacheKey: string): HTMLCanvasElement | undefined {
  const cached = previewCache.get(cacheKey);
  if (!cached) return undefined;
  previewCache.delete(cacheKey);
  previewCache.set(cacheKey, cached);
  return cached;
}

function setCachedPreview(cacheKey: string, canvas: HTMLCanvasElement, isGpuUpgraded: boolean): void {
  const existing = previewCache.get(cacheKey);
  if (existing) {
    previewCache.delete(cacheKey);
    if (existing !== canvas) {
      releaseCanvasBackingStore(existing);
    }
  } else {
    while (previewCache.size >= MAX_CACHE_ENTRIES) {
      const firstKey = previewCache.keys().next().value;
      if (!firstKey) break;
      const evicted = previewCache.get(firstKey);
      previewCache.delete(firstKey);
      gpuUpgradedCacheKeys.delete(firstKey);
      releaseCanvasBackingStore(evicted);
    }
  }
  previewCache.set(cacheKey, canvas);
  if (isGpuUpgraded) {
    gpuUpgradedCacheKeys.add(cacheKey);
  } else {
    gpuUpgradedCacheKeys.delete(cacheKey);
  }
}

function removeQueuedTasksForCanvas(canvas: HTMLCanvasElement): void {
  for (let i = nativePreviewQueue.length - 1; i >= 0; i--) {
    if (nativePreviewQueue[i].canvas === canvas) {
      nativePreviewQueue.splice(i, 1);
    }
  }
}

/**
 * Cancels any pending or stale native GPU preview work associated with `canvas`
 * (called when a `BrushPreview` unmounts or starts a fresh render during slider drag).
 */
export function cancelBrushPreviewForCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  const nextToken = (canvasRequestTokens.get(canvas) ?? 0) + 1;
  canvasRequestTokens.set(canvas, nextToken);
  const timer = liveCardDebounceTimers.get(canvas);
  if (timer !== undefined) {
    clearTimeout(timer);
    liveCardDebounceTimers.delete(canvas);
  }
  removeQueuedTasksForCanvas(canvas);
}

function paintCanvasIfCurrent(
  canvas: HTMLCanvasElement,
  token: number,
  source: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number
): void {
  if (canvasRequestTokens.get(canvas) !== token) return;
  const liveCtx = canvas.getContext('2d');
  if (liveCtx && canvas.width === targetWidth && canvas.height === targetHeight) {
    liveCtx.clearRect(0, 0, targetWidth, targetHeight);
    liveCtx.drawImage(source, 0, 0, targetWidth, targetHeight);
  }
}

function drainNativePreviewQueue(): void {
  if (!isNativeCanvasActive()) return;
  if (recoveryService.getIsDrawingActive()) return;

  while (inFlightNativeCount < MAX_CONCURRENT_NATIVE_PREVIEWS && nativePreviewQueue.length > 0) {
    if (recoveryService.getIsDrawingActive()) return;

    const idx = nativePreviewQueue.findIndex((t) => !inFlightNativeKeys.has(t.cacheKey));
    if (idx < 0) return;

    const [task] = nativePreviewQueue.splice(idx, 1);
    if (!task) continue;

    // Drop stale request if the canvas has already been re-rendered or unmounted
    if (canvasRequestTokens.get(task.canvas) !== task.token) {
      continue;
    }

    // If an identical config was already GPU-rendered while this task waited, paint from cache
    if (gpuUpgradedCacheKeys.has(task.cacheKey)) {
      const cached = getCachedPreview(task.cacheKey);
      if (cached) {
        paintCanvasIfCurrent(task.canvas, task.token, cached, task.targetWidth, task.targetHeight);
      }
      continue;
    }

    inFlightNativeCount += 1;
    inFlightNativeKeys.add(task.cacheKey);

    void renderNativeBrushPreview(
      task.tool,
      task.previewSettings,
      task.strokeColor,
      task.secondaryColor,
      task.targetWidth,
      task.targetHeight
    )
      .then((img) => {
        if (!img || typeof ImageData === 'undefined') return;
        const gpuCanvas = document.createElement('canvas');
        gpuCanvas.width = img.width;
        gpuCanvas.height = img.height;
        let cached = false;
        try {
          const gCtx = gpuCanvas.getContext('2d');
          if (!gCtx) return;
          if (task.bgColor && task.bgColor !== 'transparent') {
            gCtx.fillStyle = task.bgColor;
            gCtx.fillRect(0, 0, gpuCanvas.width, gpuCanvas.height);
            const tmp = document.createElement('canvas');
            tmp.width = img.width;
            tmp.height = img.height;
            try {
              const tCtx = tmp.getContext('2d');
              tCtx?.putImageData(new ImageData(img.rgba, img.width, img.height), 0, 0);
              gCtx.drawImage(tmp, 0, 0);
            } finally {
              releaseCanvasBackingStore(tmp);
            }
          } else {
            gCtx.putImageData(new ImageData(img.rgba, img.width, img.height), 0, 0);
          }
          setCachedPreview(task.cacheKey, gpuCanvas, true);
          cached = true;
          paintCanvasIfCurrent(task.canvas, task.token, gpuCanvas, task.targetWidth, task.targetHeight);

          // Paint any other queued canvases waiting on the exact same config hash
          for (let i = nativePreviewQueue.length - 1; i >= 0; i--) {
            const waiter = nativePreviewQueue[i];
            if (waiter.cacheKey === task.cacheKey) {
              nativePreviewQueue.splice(i, 1);
              paintCanvasIfCurrent(
                waiter.canvas,
                waiter.token,
                gpuCanvas,
                waiter.targetWidth,
                waiter.targetHeight
              );
            }
          }
        } finally {
          if (!cached) {
            releaseCanvasBackingStore(gpuCanvas);
          }
        }
      })
      .catch((err) => {
        console.warn('[BrushPreview] Native preview render failed:', err);
      })
      .finally(() => {
        inFlightNativeCount = Math.max(0, inFlightNativeCount - 1);
        inFlightNativeKeys.delete(task.cacheKey);
        drainNativePreviewQueue();
      });
  }
}

function enqueueNativePreviewTask(task: NativePreviewTask, debounceMs: number): void {
  ensureDrawingIdleResumeListener();
  removeQueuedTasksForCanvas(task.canvas);
  const existingTimer = liveCardDebounceTimers.get(task.canvas);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    liveCardDebounceTimers.delete(task.canvas);
  }

  const pushAndDrain = () => {
    if (canvasRequestTokens.get(task.canvas) !== task.token) return;
    removeQueuedTasksForCanvas(task.canvas);
    nativePreviewQueue.push(task);
    drainNativePreviewQueue();
  };

  if (debounceMs > 0) {
    const timer = setTimeout(() => {
      liveCardDebounceTimers.delete(task.canvas);
      pushAndDrain();
    }, debounceMs);
    liveCardDebounceTimers.set(task.canvas, timer);
  } else {
    pushAndDrain();
  }
}

const assetFingerprintCache = new Map<string, string>();
const MAX_ASSET_FINGERPRINT_ENTRIES = 64;

function fingerprintDataUrl(value?: string): string {
  if (!value) return '';
  const cached = assetFingerprintCache.get(value);
  if (cached !== undefined) {
    assetFingerprintCache.delete(value);
    assetFingerprintCache.set(value, cached);
    return cached;
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const fp = `${h.toString(16)}_${value.length}`;
  while (assetFingerprintCache.size >= MAX_ASSET_FINGERPRINT_ENTRIES) {
    const firstKey = assetFingerprintCache.keys().next().value;
    if (firstKey === undefined) break;
    assetFingerprintCache.delete(firstKey);
  }
  assetFingerprintCache.set(value, fp);
  return fp;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(obj) as Array<keyof T>) {
    const value = obj[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function buildCacheKey(
  options: BrushPreviewOptions,
  targetWidth: number,
  targetHeight: number,
  strokeColor: string,
  bgColor: string
): string {
  return JSON.stringify([
    targetWidth,
    targetHeight,
    options.preset ?? '',
    options.tool ?? 'brush',
    Math.round((options.size ?? 12) * 10),
    Math.round((options.opacity ?? 1) * 100),
    Math.round((options.flow ?? 1) * 100),
    Math.round((options.hardness ?? 0.9) * 100),
    Math.round((options.spacing ?? 0.1) * 100),
    Math.round((options.grain ?? options.textureDensity ?? 0) * 100),
    options.renderMode ?? 'stamp',
    Boolean(options.isRibbon),
    Boolean(options.colorMixing),
    Math.round((options.amountOfPaint ?? 0.7) * 100),
    Boolean(options.useBlur),
    Math.round((options.blurStrength ?? 0) * 100),
    Boolean(options.dualBrush),
    Boolean(options.cspRules),
    Boolean(options.spray?.enabled),
    options.bristle?.profile ?? '',
    options.bristle?.count ?? 0,
    options.naturalPaint?.enabled ?? false,
    options.impasto?.enabled ?? false,
    fingerprintDataUrl(options.customTipDataUrl || options.subTips?.[0]?.dataUrl),
    options.subTips?.length ?? 0,
    fingerprintDataUrl(options.dualTipDataUrl ?? options.dualBrushConfig?.tipDataUrl),
    options.surfaceTextureId ?? fingerprintDataUrl(options.paperTexture),
    options.paperTextureMode ?? '',
    Boolean(options.paperTextureEmphasizeDensity),
    Boolean(options.paperTextureApplyEachPlot),
    Boolean(options.paperTextureInverted),
    Math.round((options.paperTextureContrast ?? 0) * 100),
    Math.round((options.paperTextureBrightness ?? 0) * 100),
    Math.round((options.paperTextureScale ?? 100) * 10),
    Math.round((options.paperTextureRotate ?? 0) * 10),
    Math.round((options.paperTextureOffsetX ?? 0) * 10),
    Math.round((options.paperTextureOffsetY ?? 0) * 10),
    options.grainMappingMode ?? '',
    options.dualSurfaceTextureId ?? '',
    Math.round((options.dualGrainDepth ?? 0) * 100),
    Math.round((options.customTipAngle ?? 0) * 10),
    Math.round((options.thickness ?? 1) * 100),
    options.usePressure !== false,
    Math.round((options.minSizeFactor ?? 0.15) * 100),
    Math.round((options.pressureCurveGamma ?? 1.0) * 100),
    Math.round((options.pressureInputMin ?? 0) * 100),
    Math.round((options.pressureInputMax ?? 1) * 100),
    options.pressureCurve ?? options.sizeSensor?.pressureCurve ?? null,
    options.opacitySensor?.usePressure ? Math.round((options.opacitySensor.pressureMin ?? 0) * 100) : -1,
    options.densitySensor?.usePressure ? Math.round((options.densitySensor.pressureMin ?? 0) * 100) : -1,
    strokeColor,
    bgColor,
  ]);
}

function buildScurvePoints(
  width: number,
  height: number,
  displayWidth: number,
  minSizeFactor: number,
  usePressure: boolean,
  options: BrushPreviewOptions
): Point[] {
  const steps = 48;
  const padX = Math.max(8, width * 0.1);
  const spanX = Math.max(16, width - padX * 2);
  const midY = height * 0.5;
  const ampY = Math.max(4, height * 0.28);
  const effectiveCurve = resolveEffectiveBrushPressureCurve(options);
  const calibration = {
    pressureCurve: effectiveCurve,
    pressureCurveGamma: options.pressureCurveGamma,
    pressureInputMin: options.pressureInputMin,
    pressureInputMax: options.pressureInputMax,
    ignoreGlobalPressureCurve: true,
  };
  const pts: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = padX + spanX * t;
    const y = midY - Math.sin(t * Math.PI * 2) * ampY;
    const rawP = clamp(Math.pow(Math.sin(t * Math.PI), 0.65), 0.08, 1.0);
    const p = evaluatePenPressureCurve(rawP, calibration, null);
    const w = usePressure ? displayWidth * (minSizeFactor + (1 - minSizeFactor) * p) : displayWidth;
    pts.push({
      x,
      y,
      pressure: p,
      width: Math.max(0.75, w),
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      timestamp: i * 4,
    });
  }
  return pts;
}

export function calculatePreviewWidth(size: number, height: number, dpr: number = 1): number {
  return clamp(size * dpr * 0.75, 2.0 * dpr, Math.max(4, height * 0.54));
}

function applyDeterministicGrainBreakup(
  ctx: CanvasRenderingContext2D,
  pts: Point[],
  grainStrength: number
): void {
  if (grainStrength <= 0.18 || pts.length === 0) return;
  let seed = 0x51f15e1d;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  const poresPerPt = Math.max(3, Math.min(14, Math.round(grainStrength * 14)));
  const poreAlpha = clamp(grainStrength * 0.48, 0.12, 0.52);
  ctx.fillStyle = '#000000';
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    const spread = Math.max(1.5, pt.width * 0.56);
    const pressureFill = clamp(1.15 - pt.pressure * 0.55, 0.35, 1.0);
    for (let j = 0; j < poresPerPt; j++) {
      const ox = (rand() * 2 - 1) * spread;
      const oy = (rand() * 2 - 1) * spread;
      const r = Math.max(0.45, (0.55 + rand() * 0.95) * (pt.width * 0.075 + 0.45));
      ctx.globalAlpha = poreAlpha * pressureFill * (0.45 + rand() * 0.55);
      ctx.beginPath();
      ctx.arc(pt.x + ox, pt.y + oy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function renderLightweightBlenderPreview(
  ctx: CanvasRenderingContext2D,
  pts: Point[],
  strokeColor: string,
  options: BrushPreviewOptions,
  displayWidth: number
): void {
  const opacity = clamp(options.opacity ?? 1.0, 0.2, 1.0);
  const grainStrength = clamp(options.grain ?? options.textureDensity ?? 0, 0, 1);
  const isDryToothBlend = grainStrength > 0.25 && !options.useBlur;
  const stretch = clamp(options.colorStretch ?? 0.65, 0.15, 1.0);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = strokeColor;
  ctx.strokeStyle = strokeColor;

  // Soft seeded pigment cloud on the entry half of the S-curve to show tonal pickup & smear
  const firstPt = pts[0];
  const midPt = pts[Math.floor(pts.length * 0.32)] ?? firstPt;
  if (firstPt && midPt) {
    const patchR = Math.max(4, displayWidth * 0.72);
    ctx.globalAlpha = opacity * 0.2;
    ctx.beginPath();
    ctx.arc(firstPt.x + (midPt.x - firstPt.x) * 0.35, firstPt.y, patchR, 0, Math.PI * 2);
    ctx.fill();
  }

  // Soft outer feathered blend ribbon tapering smoothly from picked-up pigment to wispy dissolve
  const passes = options.useBlur
    ? [
        { scale: 1.48, alpha: 0.14 },
        { scale: 1.12, alpha: 0.24 },
        { scale: 0.72, alpha: 0.34 },
      ]
    : [
        { scale: 1.24, alpha: 0.18 },
        { scale: 0.88, alpha: 0.36 },
      ];

  for (const pass of passes) {
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      const t = i / Math.max(1, pts.length - 1);
      // Pigment fades along stroke length according to colorStretch
      const carry = clamp(1.0 - t * (1.05 - stretch * 0.65), 0.12, 1.0);
      ctx.globalAlpha = clamp(opacity * pass.alpha * carry, 0.03, 0.78);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.lineWidth = Math.max(1.0, ((p0.width + p1.width) * 0.5) * pass.scale);
      ctx.stroke();
    }
  }

  // Directional smear filaments (fine hair/oil/chalk drag streaks)
  const strands = isDryToothBlend ? 7 : options.useBlur ? 4 : 6;
  for (let s = 0; s < strands; s++) {
    const frac = strands > 1 ? (s / (strands - 1)) * 2 - 1 : 0;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const pt = pts[i];
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const tx = next.x - prev.x;
      const ty = next.y - prev.y;
      const len = Math.hypot(tx, ty) || 1;
      const nx = -ty / len;
      const ny = tx / len;
      const off = frac * pt.width * 0.38;
      const sx = pt.x + nx * off;
      const sy = pt.y + ny * off;
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.globalAlpha = opacity * (isDryToothBlend ? 0.32 : 0.24) * (1 - Math.abs(frac) * 0.45);
    ctx.lineWidth = Math.max(0.7, (displayWidth / strands) * (isDryToothBlend ? 0.85 : 0.7));
    ctx.stroke();
  }

  ctx.restore();

  // Preserve crisp chalk/pastel dry tooth across blended smudge for dry-media blenders
  if (isDryToothBlend) {
    applyDeterministicGrainBreakup(ctx, pts, clamp(grainStrength * 1.15, 0.35, 0.95));
  }
}

function renderLightweightScurvePreview(
  ctx: CanvasRenderingContext2D,
  pts: Point[],
  strokeColor: string,
  options: BrushPreviewOptions,
  displayWidth: number
): void {
  const hardness = clamp(options.hardness ?? 0.9, 0.05, 1.0);
  const opacity = clamp(options.opacity ?? 1.0, 0.08, 1.0);
  const grainStrength = clamp(options.grain ?? options.textureDensity ?? 0, 0, 1);
  const isPureBlender =
    Boolean(options.colorMixing) &&
    (options.amountOfPaint ?? 0.7) < 0.15 &&
    !options.naturalPaint?.enabled;
  const isBristle =
    options.renderMode === 'bristle-ribbon' ||
    options.renderMode === 'bristle-hybrid' ||
    Boolean(options.naturalPaint?.enabled) ||
    Boolean(options.impasto?.enabled);
  const isSpray = Boolean(options.spray?.enabled);
  const tipImg = options.customTipImage ?? options.subTipImages?.[0];
  const readySubTips = (options.subTipImages ?? []).filter(
    (img) => img && img.complete && (img.naturalWidth || img.width) > 0
  );
  const tipPool =
    readySubTips.length > 0
      ? readySubTips
      : tipImg && tipImg.complete && (tipImg.naturalWidth || tipImg.width) > 0
        ? [tipImg]
        : [];
  const spacingPx = Math.max(1.2, displayWidth * clamp(options.spacing ?? 0.12, 0.05, 0.85));

  if (isPureBlender) {
    renderLightweightBlenderPreview(ctx, pts, strokeColor, options, displayWidth);
    return;
  }

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.fillStyle = strokeColor;
  ctx.strokeStyle = strokeColor;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (isSpray) {
    let seed = 0x13579bdf;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const count = Math.max(3, Math.min(12, Math.round((options.spray?.density ?? 3) * 2)));
    for (let i = 0; i < pts.length; i += 2) {
      const pt = pts[i];
      const rad = Math.max(2, pt.width * 0.65);
      for (let j = 0; j < count; j++) {
        const ang = rand() * Math.PI * 2;
        const dist = Math.sqrt(rand()) * rad;
        const pr = Math.max(0.7, (options.spray?.particleSize ?? 3) * 0.25 * (0.5 + rand()));
        ctx.beginPath();
        ctx.arc(pt.x + Math.cos(ang) * dist, pt.y + Math.sin(ang) * dist, pr, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
    return;
  }

  if (isBristle) {
    const strands = Math.max(5, Math.min(14, Math.round((options.bristle?.count ?? 18) * 0.45)));
    for (let s = 0; s < strands; s++) {
      const frac = strands > 1 ? (s / (strands - 1)) * 2 - 1 : 0;
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        const prev = pts[Math.max(0, i - 1)];
        const next = pts[Math.min(pts.length - 1, i + 1)];
        const tx = next.x - prev.x;
        const ty = next.y - prev.y;
        const len = Math.hypot(tx, ty) || 1;
        const nx = -ty / len;
        const ny = tx / len;
        const off = frac * pt.width * 0.42;
        const sx = pt.x + nx * off;
        const sy = pt.y + ny * off;
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.globalAlpha = opacity * (0.45 + 0.45 * (1 - Math.abs(frac) * 0.5));
      ctx.lineWidth = Math.max(0.8, (displayWidth / strands) * 1.15);
      ctx.stroke();
    }
    ctx.restore();
    if (grainStrength > 0.25) {
      applyDeterministicGrainBreakup(ctx, pts, grainStrength * 0.65);
    }
    return;
  }

  if (tipPool.length > 0) {
    const tipThickness = clamp(options.thickness ?? 1, 0.15, 1.0);
    const angleRad = ((options.customTipAngle ?? 0) * Math.PI) / 180;
    const canTransform =
      Math.abs(angleRad) > 0.001 &&
      typeof ctx.translate === 'function' &&
      typeof ctx.rotate === 'function';
    let acc = 0;
    let stampIdx = 0;
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      const segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const steps = Math.max(1, Math.ceil((segLen + acc) / spacingPx));
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        const x = p0.x + (p1.x - p0.x) * t;
        const y = p0.y + (p1.y - p0.y) * t;
        const w = p0.width + (p1.width - p0.width) * t;
        const h = w * tipThickness;
        const stampImg = tipPool[stampIdx % tipPool.length];
        stampIdx += 1;
        if (canTransform) {
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(angleRad);
          ctx.drawImage(stampImg, -w * 0.5, -h * 0.5, w, h);
          ctx.restore();
        } else {
          ctx.drawImage(stampImg, x - w * 0.5, y - h * 0.5, w, h);
        }
      }
      acc = 0;
    }
    if (!options.isColorTip) {
      ctx.globalCompositeOperation = 'source-in';
      ctx.globalAlpha = 1.0;
      ctx.fillStyle = strokeColor;
      ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    }
    ctx.restore();
    if (grainStrength > 0.22) {
      applyDeterministicGrainBreakup(ctx, pts, grainStrength);
    }
    return;
  }

  // Smooth tapered soft/hard S-curve stamp preview (with optional pressure opacity modulation)
  const useOpPressure = Boolean(options.opacitySensor?.usePressure || options.densitySensor?.usePressure);
  const opMin = options.opacitySensor?.usePressure
    ? clamp(options.opacitySensor.pressureMin ?? 0, 0, 1)
    : options.densitySensor?.usePressure
      ? clamp(options.densitySensor.pressureMin ?? 0, 0, 1)
      : 1;
  const blurPasses = hardness < 0.75 ? 2 : 1;
  for (let pass = 0; pass < blurPasses; pass++) {
    const scale = pass === 0 && blurPasses === 2 ? 1.28 : 1.0;
    const passAlpha = pass === 0 && blurPasses === 2 ? opacity * 0.35 : opacity;
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      const avgP = (p0.pressure + p1.pressure) * 0.5;
      const segAlpha = useOpPressure
        ? clamp(passAlpha * (opMin + (1 - opMin) * avgP), 0.03, 1)
        : passAlpha;
      ctx.globalAlpha = segAlpha;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.lineWidth = Math.max(0.8, ((p0.width + p1.width) * 0.5) * scale);
      ctx.stroke();
    }
  }
  ctx.restore();
  if (grainStrength > 0.22) {
    applyDeterministicGrainBreakup(ctx, pts, grainStrength);
  }
}

/** Shrinks spray particles together with the brush, so big ones don't fill the whole preview. */
export function scaleSprayForPreview(
  spray: CspSpraySettings | undefined,
  brushSize: number,
  previewSize: number
): CspSpraySettings | undefined {
  if (!spray?.enabled || spray.particleSize === undefined || previewSize >= brushSize) return spray;
  const scaled = (spray.particleSize * previewSize) / brushSize;
  // Fine sprays keep a visible speck.
  return { ...spray, particleSize: Math.max(scaled, Math.min(spray.particleSize, 1.5)) };
}

export function renderBrushStrokePreview(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  options: BrushPreviewOptions = {},
  isLiveCard: boolean = false
): void {
  renderBrushPreview(canvas, { ...options, width, height }, isLiveCard);
}

export function renderBrushPreview(
  canvas: HTMLCanvasElement,
  options: BrushPreviewOptions = {},
  isLiveCard: boolean = false
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const token = (canvasRequestTokens.get(canvas) ?? 0) + 1;
  canvasRequestTokens.set(canvas, token);
  const existingTimer = liveCardDebounceTimers.get(canvas);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    liveCardDebounceTimers.delete(canvas);
  }
  removeQueuedTasksForCanvas(canvas);

  const dpr = Math.min(2, getEffectivePhysicalDpr());
  const targetWidth = Math.max(32, Math.round((options.width ?? canvas.width ?? 160) * (options.width ? dpr : 1)));
  const targetHeight = Math.max(16, Math.round((options.height ?? canvas.height ?? 44) * (options.height ? dpr : 1)));
  if (canvas.width !== targetWidth) canvas.width = targetWidth;
  if (canvas.height !== targetHeight) canvas.height = targetHeight;

  const builtinCfg = options.preset ? getBuiltinBrushConfig(options.preset) : undefined;
  const legacyPencil = getLegacyPencilPresetDefaults(options.preset);
  const definedBuiltin: Partial<BrushPreviewOptions> | undefined = builtinCfg
    ? stripUndefined(builtinCfg)
    : undefined;
  const definedOptions: Partial<BrushPreviewOptions> = stripUndefined(options);
  const merged: BrushPreviewOptions = { ...legacyPencil, ...definedBuiltin, ...definedOptions };
  if (definedBuiltin?.dualBrushConfig && definedOptions.dualBrushConfig) {
    merged.dualBrushConfig = {
      ...definedBuiltin.dualBrushConfig,
      ...stripUndefined(definedOptions.dualBrushConfig),
    };
  }

  const isEraser = merged.tool === 'eraser';
  const strokeColor =
    merged.color ??
    (isEraser ? '#9ca3af' : merged.isSelected ? '#ffffff' : '#e4e4e7');
  const bgColor = merged.backgroundColor ?? 'transparent';

  const cacheKey = buildCacheKey(merged, targetWidth, targetHeight, strokeColor, bgColor);
  const cached = getCachedPreview(cacheKey);
  if (cached) {
    ctx.clearRect(0, 0, targetWidth, targetHeight);
    ctx.drawImage(cached, 0, 0);
    if (!isNativeCanvasActive() || gpuUpgradedCacheKeys.has(cacheKey)) {
      return;
    }
  }

  const size = merged.size ?? 12;
  const displayWidth = calculatePreviewWidth(size, targetHeight, dpr);
  merged.spray = scaleSprayForPreview(merged.spray, size, displayWidth);
  const minSizeFactor = clamp(merged.minSizeFactor ?? 0.15, 0.02, 1.0);
  const usePressure = merged.usePressure !== false;

  if (!cached) {
    const pts = buildScurvePoints(
      targetWidth,
      targetHeight,
      displayWidth,
      minSizeFactor,
      usePressure,
      merged
    );

    const offscreen = document.createElement('canvas');
    offscreen.width = targetWidth;
    offscreen.height = targetHeight;
    const offCtx = offscreen.getContext('2d');
    if (!offCtx) {
      releaseCanvasBackingStore(offscreen);
      return;
    }

    if (bgColor && bgColor !== 'transparent') {
      const strokeLayer = document.createElement('canvas');
      strokeLayer.width = targetWidth;
      strokeLayer.height = targetHeight;
      try {
        const strokeCtx = strokeLayer.getContext('2d');
        offCtx.fillStyle = bgColor;
        offCtx.fillRect(0, 0, targetWidth, targetHeight);
        if (strokeCtx) {
          renderLightweightScurvePreview(strokeCtx, pts, strokeColor, merged, displayWidth);
          offCtx.drawImage(strokeLayer, 0, 0);
        } else {
          renderLightweightScurvePreview(offCtx, pts, strokeColor, merged, displayWidth);
        }
      } finally {
        releaseCanvasBackingStore(strokeLayer);
      }
    } else {
      renderLightweightScurvePreview(offCtx, pts, strokeColor, merged, displayWidth);
    }

    ctx.clearRect(0, 0, targetWidth, targetHeight);
    ctx.drawImage(offscreen, 0, 0);

    // Avoid caching a provisional round-stroke fallback while a procedural/custom tip PNG
    // is still decoding asynchronously; once decode completes, the re-render caches the real tip.
    const usesTipImageInCanvas2d =
      !(
        Boolean(merged.colorMixing) &&
        (merged.amountOfPaint ?? 0.7) < 0.15 &&
        !merged.naturalPaint?.enabled
      ) &&
      !Boolean(merged.spray?.enabled) &&
      !(
        merged.renderMode === 'bristle-ribbon' ||
        merged.renderMode === 'bristle-hybrid' ||
        Boolean(merged.naturalPaint?.enabled) ||
        Boolean(merged.impasto?.enabled)
      );
    const expectsTipImage = Boolean(
      merged.customTipDataUrl || (merged.subTips && merged.subTips.length > 0)
    );
    const hasReadyTipImage = Boolean(
      (merged.customTipImage &&
        merged.customTipImage.complete &&
        (merged.customTipImage.naturalWidth || merged.customTipImage.width) > 0) ||
        merged.subTipImages?.some(
          (img) => img && img.complete && (img.naturalWidth || img.width) > 0
        )
    );
    const isProvisionalCanvas2d = usesTipImageInCanvas2d && expectsTipImage && !hasReadyTipImage;

    if (!isProvisionalCanvas2d) {
      setCachedPreview(cacheKey, offscreen, false);
    } else {
      releaseCanvasBackingStore(offscreen);
    }
  }

  // On Windows Desktop with native DX12 engine active, queue a concurrency-limited GPU upgrade
  // (max 2 in-flight, stale requests cancelled on slider drag, skipped while actively drawing).
  if (isNativeCanvasActive() && !gpuUpgradedCacheKeys.has(cacheKey)) {
    const dualCfg = resolveDualBrushConfig(merged as BrushSettings);
    const previewSettings: BrushSettings = {
      size: displayWidth,
      minSizeFactor,
      color: strokeColor,
      secondaryColor: merged.secondaryColor ?? '#ffffff',
      opacity: clamp(merged.opacity ?? 1.0, 0.05, 1.0),
      flow: clamp(merged.flow ?? 1.0, 0.05, 1.0),
      brushDensity: merged.brushDensity ?? merged.flow ?? 1.0,
      adjustDensityByGap: Boolean(merged.adjustDensityByGap),
      cspRules: merged.cspRules,
      blendTipsMode: merged.blendTipsMode,
      brushCombineMode: merged.brushCombineMode,
      spacing: clamp(merged.spacing ?? 0.1, 0.02, 0.65),
      hardness: clamp(merged.hardness ?? 0.9, 0.0, 1.0),
      thickness: merged.thickness ?? 1.0,
      thicknessVertical: Boolean(merged.thicknessVertical),
      flipH: merged.flipH,
      flipV: merged.flipV,
      antiAlias: (merged.antiAlias ?? 2) as CspAntiAliasLevel,
      usePressure,
      useTilt: Boolean(merged.useTilt),
      tiltScale: merged.tiltScale,
      smoothing: true,
      stabilization: 0,
      postCorrection: 0,
      sharpCorners: true,
      simplifyTolerance: 0.35,
      pressureCurve: merged.pressureCurve,
      pressureCurveGamma: merged.pressureCurveGamma,
      pressureSmoothing: merged.pressureSmoothing,
      pressureInputMin: merged.pressureInputMin,
      pressureInputMax: merged.pressureInputMax,
      ignoreGlobalPressureCurve: merged.ignoreGlobalPressureCurve,
      sizeSensor: merged.sizeSensor,
      opacitySensor: merged.opacitySensor,
      densitySensor: merged.densitySensor,
      thicknessSensor: merged.thicknessSensor,
      intervalSensor: merged.intervalSensor,
      textureDensitySensor: merged.textureDensitySensor,
      customTipDataUrl: merged.customTipDataUrl,
      customTipImage: merged.customTipImage,
      customTipAngle: merged.customTipAngle,
      customTipAngleDynamics: merged.customTipAngleDynamics,
      customTipRotationRandomScale: merged.customTipRotationRandomScale,
      isColorTip: merged.isColorTip,
      isDualToneTip: merged.isDualToneTip,
      isRibbon: merged.isRibbon,
      subTips: merged.subTips,
      subTipOrder: merged.subTipOrder,
      subTipImages: merged.subTipImages,
      spray: merged.spray,
      taper: merged.taper,
      dynamics: merged.dynamics,
      colorMixing: merged.colorMixing,
      perceptualMixing: merged.perceptualMixing,
      amountOfPaint: merged.amountOfPaint,
      densityOfPaint: merged.densityOfPaint,
      colorStretch: merged.colorStretch,
      useBlur: merged.useBlur,
      blurStrength: merged.blurStrength,
      mixingMode: merged.mixingMode,
      wetEdge: merged.wetEdge,
      wetEdgeRadius: merged.wetEdgeRadius,
      wetEdgeAlphaPower: merged.wetEdgeAlphaPower,
      wetEdgeValuePower: merged.wetEdgeValuePower,
      grain: merged.grain,
      textureDensity: merged.textureDensity ?? merged.grain,
      paperTexture: merged.paperTexture,
      surfaceTextureId: merged.surfaceTextureId,
      grainMappingMode: merged.grainMappingMode,
      paperTextureMode: merged.paperTextureMode,
      paperTextureScale: merged.paperTextureScale,
      paperTextureRotate: merged.paperTextureRotate,
      paperTextureOffsetX: merged.paperTextureOffsetX,
      paperTextureOffsetY: merged.paperTextureOffsetY,
      paperTextureContrast: merged.paperTextureContrast,
      paperTextureBrightness: merged.paperTextureBrightness,
      paperTextureApplyEachPlot: merged.paperTextureApplyEachPlot,
      paperTextureEmphasizeDensity: merged.paperTextureEmphasizeDensity,
      paperTextureInverted: merged.paperTextureInverted,
      dualBrush: Boolean(dualCfg?.enabled),
      dualBrushConfig: dualCfg ?? undefined,
      dualSurfaceTextureId: merged.dualSurfaceTextureId,
      dualGrainDepth: merged.dualGrainDepth,
      renderMode: merged.renderMode,
      bristle: merged.bristle,
      naturalPaint: merged.naturalPaint,
      impasto: merged.impasto,
      preset: merged.preset,
    };

    enqueueNativePreviewTask(
      {
        canvas,
        token,
        cacheKey,
        tool: isEraser ? 'eraser' : 'brush',
        previewSettings,
        strokeColor,
        secondaryColor: merged.secondaryColor ?? '#ffffff',
        bgColor,
        targetWidth,
        targetHeight,
      },
      isLiveCard ? LIVE_CARD_NATIVE_DEBOUNCE_MS : 0
    );
  }
}

export function clearBrushPreviewCache() {
  for (const canvas of previewCache.values()) {
    releaseCanvasBackingStore(canvas);
  }
  previewCache.clear();
  gpuUpgradedCacheKeys.clear();
  assetFingerprintCache.clear();
  inFlightNativeKeys.clear();
  nativePreviewQueue.length = 0;
  inFlightNativeCount = 0;
}
