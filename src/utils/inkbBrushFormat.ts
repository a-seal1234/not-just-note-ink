import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import {
  ALL_BLEND_MODES,
  BristleProfilePreset,
  BristleSettings,
  BrushCategory,
  BrushDynamics,
  BrushRenderMode,
  BrushSettings,
  CspAngleDynamicsMode,
  CspBlendTipsMode,
  CspBrush,
  CspBrushCombineMode,
  CspDualBrushConfig,
  CspPaperTextureMode,
  CspSensorConfig,
  CspSpraySettings,
  CspSubTip,
  CspSubTipOrder,
  CspTaperSettings,
  CspTipFlipMode,
  GrainMappingMode,
  ImpastoSettings,
  NaturalMixingMode,
  NaturalPaintSettings,
  SurfaceTextureId,
} from '../types/editor';
import { getEffectiveBrushSettings } from './brushPresetManager';
import { isBuiltinEraserPresetId } from './presetBrushes';
import {
  deleteCustomBrush,
  getCachedCustomBrushes,
  hydrateCustomBrush,
  loadCustomBrushes,
  prepareBrushSettingsForCsp,
  saveCustomBrush,
} from './brushStorage';
import { saveFileWithDialog } from './fileSaveDialog';
import { normalizeDualBrushCompositeMode } from './dualBrushConfig';
import { subToolGroupStoreActions, toolStoreActions, useSubToolGroupStore } from '../stores';
import { isDecorationCustomGroup } from './subToolGroups';
import { t } from '../i18n';

export const INKB_FORMAT = 'inkb';
export const INKB_VERSION = 2;
export const INKB_EXTENSION = '.inkb';

const MAX_INKB_FILE_BYTES = 25 * 1024 * 1024;
const MAX_INKB_JSON_BYTES = 32 * 1024 * 1024;
const MAX_SUB_TIPS = 32;
const MAX_CURVE_POINTS = 64;
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

const VALID_SUBTIP_ORDERS = new Set<CspSubTipOrder>([
  'random',
  'random-no-repeat',
  'sequential',
  'direction',
  'reverse',
  'once',
]);
const VALID_ANGLE_DYNAMICS = new Set<CspAngleDynamicsMode>([
  'none',
  'initial-direction',
  'direction',
  'tilt',
  'twist',
  'random',
  'direction-random',
]);
const VALID_FLIP_MODES = new Set<CspTipFlipMode>(['none', 'random', 'alternate']);
const VALID_BLEND_TIPS = new Set<CspBlendTipsMode>(['normal', 'darken', 'compare']);
const VALID_MIXING_MODES = new Set<NaturalMixingMode>([
  'blend',
  'running_color',
  'smear',
  'impasto_mix',
]);
const VALID_TEXTURE_MODES = new Set<CspPaperTextureMode>([
  'normal',
  'multiply',
  'subtract',
  'compare',
  'overlay',
  'color-burn',
  'linear-burn',
  'height',
  'outline',
  'color-dodge',
  'hard-mix',
  'height-linear',
]);
const VALID_RENDER_MODES = new Set<BrushRenderMode>(['stamp', 'bristle-ribbon', 'bristle-hybrid']);
const VALID_GRAIN_MAPPING_MODES = new Set<GrainMappingMode>([
  'canvas-locked',
  'brush-aligned',
  'stroke-flow',
  'random-per-stroke',
]);
const VALID_SURFACE_TEXTURES = new Set<SurfaceTextureId>([
  'linen-canvas',
  'coarse-burlap',
  'fine-cotton',
  'cold-press-watercolor',
  'rough-pastel',
  'gesso-board',
  'stipple-grain',
  'sketch-tooth',
  'sanded-pastel',
  'portrait-linen',
  'primed-panel',
]);
const VALID_BRISTLE_PROFILES = new Set<BristleProfilePreset>([
  'round',
  'flat',
  'filbert',
  'fan',
  'rake',
  'knife',
  'custom',
]);
const VALID_CATEGORIES = new Set<BrushCategory | 'custom'>([
  'pen',
  'sketch',
  'brush',
  'blend',
  'natural-paint',
  'eraser',
  'deco-background',
  'deco-clothing',
  'deco-effect',
  'custom',
]);
const VALID_BRUSH_COMBINE_MODES = new Set<CspBrushCombineMode>([
  ...ALL_BLEND_MODES,
  'add',
  'behind',
  'clear',
  'compare-density',
]);

interface InkbArchivePayload {
  format: typeof INKB_FORMAT;
  version: number;
  exportedAt: number;
  brush: Partial<CspBrush>;
}

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function optNum(val: unknown, min: number, max: number): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
  return Math.max(min, Math.min(max, val));
}

function optBool(val: unknown): boolean | undefined {
  return typeof val === 'boolean' ? val : undefined;
}

function sanitizeDataUrl(val: unknown): string | undefined {
  if (typeof val !== 'string' || val.length > 16 * 1024 * 1024) return undefined;
  return SAFE_RASTER_DATA_URL_RE.test(val) ? val : undefined;
}

function sanitizeCurve(val: unknown): [number, number][] | undefined {
  if (!Array.isArray(val) || val.length === 0 || val.length > MAX_CURVE_POINTS) return undefined;
  const out: [number, number][] = [];
  for (const pt of val) {
    if (
      Array.isArray(pt) &&
      pt.length === 2 &&
      typeof pt[0] === 'number' &&
      typeof pt[1] === 'number' &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1])
    ) {
      out.push([Math.max(0, Math.min(1, pt[0])), Math.max(0, Math.min(1, pt[1]))]);
    }
  }
  return out.length >= 2 ? out : undefined;
}

function sanitizeSensor(val: unknown): CspSensorConfig | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const s = val as Record<string, unknown>;
  const out: CspSensorConfig = {};
  if (typeof s.usePressure === 'boolean') out.usePressure = s.usePressure;
  const pMin = optNum(s.pressureMin, 0, 1);
  if (pMin !== undefined) out.pressureMin = pMin;
  const pCurve = sanitizeCurve(s.pressureCurve);
  if (pCurve) out.pressureCurve = pCurve;
  if (typeof s.useTilt === 'boolean') out.useTilt = s.useTilt;
  const tMin = optNum(s.tiltMin, 0, 1);
  if (tMin !== undefined) out.tiltMin = tMin;
  const tMax = optNum(s.tiltMax, 1, 10);
  if (tMax !== undefined && tMax > 1) out.tiltMax = tMax;
  const tCurve = sanitizeCurve(s.tiltCurve);
  if (tCurve) out.tiltCurve = tCurve;
  if (typeof s.invertTilt === 'boolean') out.invertTilt = s.invertTilt;
  if (typeof s.useTiltAzimuth === 'boolean') out.useTiltAzimuth = s.useTiltAzimuth;
  if (typeof s.useBarrelTwist === 'boolean') out.useBarrelTwist = s.useBarrelTwist;
  const twMin = optNum(s.twistMin, 0, 1);
  if (twMin !== undefined) out.twistMin = twMin;
  if (typeof s.useVelocity === 'boolean') out.useVelocity = s.useVelocity;
  const vMin = optNum(s.velocityMin, 0, 1);
  if (vMin !== undefined) out.velocityMin = vMin;
  const vCurve = sanitizeCurve(s.velocityCurve);
  if (vCurve) out.velocityCurve = vCurve;
  if (typeof s.invertVelocity === 'boolean') out.invertVelocity = s.invertVelocity;
  if (typeof s.useDistance === 'boolean') out.useDistance = s.useDistance;
  const dMin = optNum(s.distanceMin, 0, 1);
  if (dMin !== undefined) out.distanceMin = dMin;
  const dMax = optNum(s.distanceMaxPx, 10, 10000);
  if (dMax !== undefined) out.distanceMaxPx = dMax;
  if (typeof s.useRandom === 'boolean') out.useRandom = s.useRandom;
  const rMin = optNum(s.randomMin, 0, 1);
  if (rMin !== undefined) out.randomMin = rMin;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeBristle(val: unknown): BristleSettings | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const b = val as Record<string, unknown>;
  const profile =
    typeof b.profile === 'string' && VALID_BRISTLE_PROFILES.has(b.profile as BristleProfilePreset)
      ? (b.profile as BristleProfilePreset)
      : 'filbert';
  return {
    profile,
    count: Math.round(clampNum(b.count, 4, 64, 28)),
    clumping: clampNum(b.clumping, 0, 1, 0.35),
    stiffness: clampNum(b.stiffness, 0, 1, 0.6),
    length: clampNum(b.length, 0.2, 2.0, 1.0),
    splay: clampNum(b.splay, 0, 1, 0.3),
    irregularity: clampNum(b.irregularity, 0, 1, 0.35),
    edgeRidge: optNum(b.edgeRidge, 0, 1),
  };
}

function sanitizeNaturalPaint(val: unknown): NaturalPaintSettings | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const n = val as Record<string, unknown>;
  return {
    enabled: Boolean(n.enabled),
    spatialMixing: Boolean(n.spatialMixing),
    pigmentMixingStrength: clampNum(n.pigmentMixingStrength, 0, 1, 0.85),
    paintLoad: clampNum(n.paintLoad, 0, 1, 0.85),
    depletionRate: clampNum(n.depletionRate, 0, 1, 0.25),
    wetness: clampNum(n.wetness, 0, 1, 0.5),
    viscosity: clampNum(n.viscosity, 0, 1, 0.5),
    autoClean: typeof n.autoClean === 'boolean' ? n.autoClean : true,
    chargePerPressure: clampNum(n.chargePerPressure, 0, 1, 0.45),
    dryBrush: clampNum(n.dryBrush, 0, 1, 0.3),
    granulation: optNum(n.granulation, 0, 1),
    penetrationCurve: sanitizeCurve(n.penetrationCurve),
  };
}

function sanitizeImpasto(val: unknown): ImpastoSettings | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const imp = val as Record<string, unknown>;
  return {
    enabled: Boolean(imp.enabled),
    depth: clampNum(imp.depth, 0, 1, 0.55),
    bristleRelief: clampNum(imp.bristleRelief, 0, 1, 0.6),
    gloss: clampNum(imp.gloss, 0, 1, 0.45),
    reliefContrast: clampNum(imp.reliefContrast, 0, 1, 0.55),
    lightAzimuth: clampNum(imp.lightAzimuth, 0, 360, 315),
    lightElevation: clampNum(imp.lightElevation, 5, 85, 42),
  };
}

function sanitizeSpray(val: unknown): CspSpraySettings | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const s = val as Record<string, unknown>;
  if (typeof s.enabled !== 'boolean') return undefined;
  const out: CspSpraySettings = {
    enabled: s.enabled,
    size: clampNum(s.size, 0, 1000, 10),
    density: clampNum(s.density, 0, 100, 5),
    bias: clampNum(s.bias, -100, 100, 0),
  };
  const particleSize = optNum(s.particleSize, 0.5, 2000);
  if (particleSize !== undefined) out.particleSize = particleSize;
  const linkSize = optBool(s.linkSize);
  if (linkSize !== undefined) out.linkSize = linkSize;
  const sizeSensor = sanitizeSensor(s.sizeSensor);
  if (sizeSensor) out.sizeSensor = sizeSensor;
  const densitySensor = sanitizeSensor(s.densitySensor);
  if (densitySensor) out.densitySensor = densitySensor;
  const direction = optNum(s.direction, -360, 360);
  if (direction !== undefined) out.direction = direction;
  if (
    typeof s.directionDynamics === 'string' &&
    VALID_ANGLE_DYNAMICS.has(s.directionDynamics as CspAngleDynamicsMode)
  ) {
    out.directionDynamics = s.directionDynamics as CspAngleDynamicsMode;
  }
  const directionSensor = sanitizeSensor(s.directionSensor);
  if (directionSensor) out.directionSensor = directionSensor;
  const deviation = optNum(s.deviation, -1, 1);
  if (deviation !== undefined) out.deviation = deviation;
  const directionRandom = optNum(s.directionRandom, 0, 1);
  if (directionRandom !== undefined) out.directionRandom = directionRandom;
  return out;
}

function sanitizeTaper(val: unknown): CspTaperSettings | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const t = val as Record<string, unknown>;
  return {
    useIn: optBool(t.useIn),
    inLength: clampNum(t.inLength, 0, 2000, 0),
    inRatio: clampNum(t.inRatio, 0, 1, 0),
    useOut: optBool(t.useOut),
    outLength: clampNum(t.outLength, 0, 2000, 0),
    outRatio: clampNum(t.outRatio, 0, 1, 0),
    inOutType: optNum(t.inOutType, 0, 10),
    inOutBySpeed: optBool(t.inOutBySpeed),
    startingSharpness: optNum(t.startingSharpness, 0, 1),
    endingSharpness: optNum(t.endingSharpness, 0, 1),
    affectSize: optBool(t.affectSize),
    affectDensity: optBool(t.affectDensity),
    affectOpacity: optBool(t.affectOpacity),
    affectAmountOfPaint: optBool(t.affectAmountOfPaint),
    minAmountRatio: optNum(t.minAmountRatio, 0, 1),
    affectDensityOfPaint: optBool(t.affectDensityOfPaint),
    minPaintDensityRatio: optNum(t.minPaintDensityRatio, 0, 1),
    affectLoad: optBool(t.affectLoad),
    minSizeRatio: optNum(t.minSizeRatio, 0, 1),
    minDensityRatio: optNum(t.minDensityRatio, 0, 1),
  };
}

function sanitizeDynamics(val: unknown): BrushDynamics | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const d = val as Record<string, unknown>;
  return {
    sizeJitter: clampNum(d.sizeJitter, 0, 1, 0),
    angleJitter: clampNum(d.angleJitter, 0, 1, 0),
    roundnessJitter: clampNum(d.roundnessJitter, 0, 1, 0),
    scatter: clampNum(d.scatter, 0, 5, 0),
    scatterBothAxes: Boolean(d.scatterBothAxes),
    count: Math.round(clampNum(d.count, 1, 10, 1)),
    flowJitter: clampNum(d.flowJitter, 0, 1, 0),
    colorJitterEnabled: Boolean(d.colorJitterEnabled),
    colorJitterPerStroke: optBool(d.colorJitterPerStroke),
    hueJitter: clampNum(d.hueJitter, 0, 1, 0),
    saturationJitter: clampNum(d.saturationJitter, 0, 1, 0),
    brightnessJitter: clampNum(d.brightnessJitter, 0, 1, 0),
    temperatureJitter: optNum(d.temperatureJitter, 0, 1),
    foregroundBackgroundJitter: clampNum(d.foregroundBackgroundJitter, 0, 1, 0),
    subColorMixSensor: sanitizeSensor(d.subColorMixSensor),
    hueJitterSensor: sanitizeSensor(d.hueJitterSensor),
    saturationJitterSensor: sanitizeSensor(d.saturationJitterSensor),
    luminanceJitterSensor: sanitizeSensor(d.luminanceJitterSensor),
    hueShift: optNum(d.hueShift, -1, 1),
    saturationShift: optNum(d.saturationShift, -1, 1),
    brightnessShift: optNum(d.brightnessShift, -1, 1),
    colorChangeTarget:
      d.colorChangeTarget === 'both' || d.colorChangeTarget === 'sub'
        ? d.colorChangeTarget
        : undefined,
    strokeHueJitter: optNum(d.strokeHueJitter, 0, 1),
    strokeSaturationJitter: optNum(d.strokeSaturationJitter, 0, 1),
    strokeBrightnessJitter: optNum(d.strokeBrightnessJitter, 0, 1),
    strokeSubColorJitter: optNum(d.strokeSubColorJitter, 0, 1),
  };
}

function sanitizeSubTips(val: unknown): CspSubTip[] | undefined {
  if (!Array.isArray(val) || val.length === 0) return undefined;
  const out: CspSubTip[] = [];
  for (const item of val.slice(0, MAX_SUB_TIPS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const st = item as Record<string, unknown>;
    const dataUrl = sanitizeDataUrl(st.dataUrl);
    if (!dataUrl) continue;
    out.push({
      dataUrl,
      width: Math.round(clampNum(st.width, 1, 4096, 128)),
      height: Math.round(clampNum(st.height, 1, 4096, 128)),
      isColor: optBool(st.isColor),
      isDualToneTip: optBool(st.isDualToneTip),
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeDualBrushConfig(val: unknown): CspDualBrushConfig | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const d = val as Record<string, unknown>;
  if (typeof d.enabled !== 'boolean') return undefined;
  const out: CspDualBrushConfig = {
    enabled: d.enabled,
    compositeMode: normalizeDualBrushCompositeMode(
      typeof d.compositeMode === 'string' ? d.compositeMode : undefined
    ),
  };
  const linkSizeWithMain = optBool(d.linkSizeWithMain);
  if (linkSizeWithMain !== undefined) out.linkSizeWithMain = linkSizeWithMain;
  const size = optNum(d.size, 0.5, 2000);
  if (size !== undefined) out.size = size;
  const sizeRatio = optNum(d.sizeRatio, 0.01, 20);
  if (sizeRatio !== undefined) out.sizeRatio = sizeRatio;
  const spacing = optNum(d.spacing, 0.003, 5);
  if (spacing !== undefined) out.spacing = spacing;
  const scatter = optNum(d.scatter, 0, 5);
  if (scatter !== undefined) out.scatter = scatter;
  const thickness = optNum(d.thickness, 0.05, 20);
  if (thickness !== undefined) out.thickness = thickness;
  const thicknessVertical = optBool(d.thicknessVertical);
  if (thicknessVertical !== undefined) out.thicknessVertical = thicknessVertical;
  const hardness = optNum(d.hardness, 0, 1);
  if (hardness !== undefined) out.hardness = hardness;
  const density = optNum(d.density, 0, 1);
  if (density !== undefined) out.density = density;
  const angle = optNum(d.angle, -360, 360);
  if (angle !== undefined) out.angle = angle;
  if (
    typeof d.angleDynamics === 'string' &&
    VALID_ANGLE_DYNAMICS.has(d.angleDynamics as CspAngleDynamicsMode)
  ) {
    out.angleDynamics = d.angleDynamics as CspAngleDynamicsMode;
  }
  const angleSensor = sanitizeSensor(d.angleSensor);
  if (angleSensor) out.angleSensor = angleSensor;
  if (typeof d.flipH === 'string' && VALID_FLIP_MODES.has(d.flipH as CspTipFlipMode)) {
    out.flipH = d.flipH as CspTipFlipMode;
  }
  if (typeof d.flipV === 'string' && VALID_FLIP_MODES.has(d.flipV as CspTipFlipMode)) {
    out.flipV = d.flipV as CspTipFlipMode;
  }
  const spray = sanitizeSpray(d.spray);
  if (spray) out.spray = spray;
  const tipDataUrl = sanitizeDataUrl(d.tipDataUrl);
  if (tipDataUrl) out.tipDataUrl = tipDataUrl;
  const subTips = sanitizeSubTips(d.subTips);
  if (subTips) out.subTips = subTips;
  if (
    typeof d.subTipOrder === 'string' &&
    VALID_SUBTIP_ORDERS.has(d.subTipOrder as CspSubTipOrder)
  ) {
    out.subTipOrder = d.subTipOrder as CspSubTipOrder;
  }
  const isRibbon = optBool(d.isRibbon);
  if (isRibbon !== undefined) out.isRibbon = isRibbon;
  const blendColor = optBool(d.blendColor);
  if (blendColor !== undefined) out.blendColor = blendColor;
  const antiAlias = optNum(d.antiAlias, 0, 3);
  if (antiAlias !== undefined) out.antiAlias = Math.round(antiAlias);
  if (d.blendTipsMode === 'darken' || d.blendTipsMode === 'compare') {
    out.blendTipsMode = d.blendTipsMode;
  }
  const isColorTip = optBool(d.isColorTip);
  if (isColorTip !== undefined) out.isColorTip = isColorTip;
  const isDualToneTip = optBool(d.isDualToneTip);
  if (isDualToneTip !== undefined) out.isDualToneTip = isDualToneTip;
  const paperTexture = sanitizeDataUrl(d.paperTexture);
  if (paperTexture) out.paperTexture = paperTexture;
  if (d.paper && typeof d.paper === 'object' && !Array.isArray(d.paper)) {
    const p = d.paper as Record<string, unknown>;
    out.paper = {
      density: clampNum(p.density, 0, 1, 0),
      densitySensor: sanitizeSensor(p.densitySensor),
      mode: VALID_TEXTURE_MODES.has(p.mode as CspPaperTextureMode)
        ? (p.mode as CspPaperTextureMode)
        : undefined,
      mappingMode: VALID_GRAIN_MAPPING_MODES.has(p.mappingMode as GrainMappingMode)
        ? (p.mappingMode as GrainMappingMode)
        : undefined,
      scale: optNum(p.scale, 0.01, 20),
      rotate: optNum(p.rotate, -360, 360),
      brightness: optNum(p.brightness, -100, 100),
      contrast: optNum(p.contrast, -100, 100),
      inverted: optBool(p.inverted),
      applyEachPlot: optBool(p.applyEachPlot),
      emphasizeDensity: optBool(p.emphasizeDensity),
    };
  }
  return out;
}

function sanitizeImportWarnings(val: unknown): string[] | undefined {
  if (!Array.isArray(val) || val.length === 0) return undefined;
  const out: string[] = [];
  for (const item of val.slice(0, 32)) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 500);
    if (cleaned) out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

function stripDomImagesFromDualConfig(
  cfg: CspDualBrushConfig | undefined
): CspDualBrushConfig | undefined {
  if (!cfg) return undefined;
  const { tipImage: _ti, subTipImages: _sti, ...clean } = cfg;
  return clean;
}

function sanitizeBrushName(raw: unknown, fallbackFileName?: string): string {
  const base =
    typeof raw === 'string' && raw.trim()
      ? raw.trim()
      : (fallbackFileName || 'Brush').replace(/\.inkb$/i, '').trim();
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80).trim();
  return cleaned || 'Imported Brush';
}

export function sanitizeBrushFileName(name: string): string {
  const cleaned = name
    .replace(/\.inkb$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const safeBase = cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'brush';
  return `${safeBase}${INKB_EXTENSION}`;
}

function imageToPngDataUrl(img?: HTMLImageElement | null): string | undefined {
  if (!img || !img.complete || typeof document === 'undefined') return undefined;
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return undefined;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  }
}

function resolveExportDataUrl(
  url?: string,
  img?: HTMLImageElement | null
): string | undefined {
  if (!url) return undefined;
  if (SAFE_RASTER_DATA_URL_RE.test(url)) return url;
  return imageToPngDataUrl(img) ?? url;
}

/**
 * Converts any active or listed brush (built-in or custom) into a self-contained CspBrush
 * suitable for serialization to a `.inkb` file.
 */
export function buildExportableBrush(
  presetId: string,
  customBrushes?: CspBrush[],
  liveSettings?: Partial<BrushSettings>
): CspBrush {
  const effective = getEffectiveBrushSettings(presetId, customBrushes);
  const list = customBrushes && customBrushes.length > 0 ? customBrushes : getCachedCustomBrushes();
  const existingCustom = list.find((b) => b.id === presetId);
  const merged: Partial<BrushSettings> = {
    ...effective,
    ...(liveSettings && liveSettings.preset === presetId ? liveSettings : {}),
  };

  const name = sanitizeBrushName(merged.brushName || existingCustom?.name || presetId);
  const exportTipDataUrl = resolveExportDataUrl(
    merged.customTipDataUrl ?? existingCustom?.tipDataUrl,
    merged.customTipImage
  );
  const rawSubTips = merged.subTips ?? existingCustom?.subTips;
  const exportSubTips = rawSubTips
    ? rawSubTips.map((st, idx) => ({
        ...st,
        dataUrl:
          resolveExportDataUrl(st.dataUrl, merged.subTipImages?.[idx]) ?? st.dataUrl,
      }))
    : undefined;

  const exported: CspBrush = {
    id: existingCustom?.id || `inkb-${presetId}`,
    name,
    category:
      existingCustom?.category ?? (isBuiltinEraserPresetId(presetId) ? 'eraser' : undefined),
    badge: 'INKB',
    desc: existingCustom?.desc,
    tipDataUrl: exportTipDataUrl,
    tipWidth: existingCustom?.tipWidth,
    tipHeight: existingCustom?.tipHeight,
    secondaryTipDataUrl: merged.dualTipDataUrl ?? existingCustom?.secondaryTipDataUrl,
    secondaryTipWidth: existingCustom?.secondaryTipWidth,
    secondaryTipHeight: existingCustom?.secondaryTipHeight,
    subTips: exportSubTips,
    subTipOrder: merged.subTipOrder ?? existingCustom?.subTipOrder,
    size: clampNum(merged.size, 0.5, 2000, 12),
    brushSizeUnit: merged.brushSizeUnit,
    brushSizeSpecifiedByScreen: merged.brushSizeSpecifiedByScreen,
    minSizeFactor: clampNum(merged.minSizeFactor, 0, 1, 0.1),
    opacity: clampNum(merged.opacity, 0.01, 1, 1),
    flow: clampNum(merged.flow, 0.01, 1, 1),
    spacing: clampNum(merged.spacing, 0.01, 5, 0.05),
    hardness: clampNum(merged.hardness, 0, 1, 0.9),
    thickness: clampNum(merged.thickness, 0.05, 20, 1),
    thicknessVertical: merged.thicknessVertical,
    thicknessSensor: merged.thicknessSensor,
    angle: clampNum(merged.customTipAngle ?? existingCustom?.angle, -360, 360, 0),
    angleDynamics: merged.customTipAngleDynamics ?? existingCustom?.angleDynamics,
    rotationRandomScale: merged.customTipRotationRandomScale ?? existingCustom?.rotationRandomScale,
    rotateCursor:
      'rotateCursor' in merged ? merged.rotateCursor : existingCustom?.rotateCursor,
    flipH: merged.flipH,
    flipV: merged.flipV,
    antiAlias: merged.antiAlias,
    usePressure: merged.usePressure ?? true,
    useTilt: merged.useTilt,
    tiltScale: merged.tiltScale,
    useVelocity: merged.useVelocity,
    smoothing: merged.smoothing ?? true,
    stabilization: clampNum(merged.stabilization, 0, 50, 10),
    postCorrection: merged.postCorrection,
    sharpCorners: merged.sharpCorners,
    simplifyTolerance: merged.simplifyTolerance ?? 0.35,
    pressureCurve: merged.pressureCurve,
    velocityCurve: merged.velocityCurve,
    brushDensity: merged.brushDensity,
    adjustDensityByGap: merged.adjustDensityByGap,
    cspRules: merged.cspRules,
    blendTipsMode: merged.blendTipsMode,
    brushCombineMode: merged.brushCombineMode,
    sizeSensor: merged.sizeSensor,
    opacitySensor: merged.opacitySensor,
    densitySensor: merged.densitySensor,
    intervalSensor: merged.intervalSensor,
    textureDensitySensor: merged.textureDensitySensor,
    bristleSplaySensor: merged.bristleSplaySensor,
    paintLoadSensor: merged.paintLoadSensor,
    grainPenetrationSensor: merged.grainPenetrationSensor,
    angleSensor: merged.angleSensor,
    scatterSensor: merged.scatterSensor,
    colorMixing: merged.colorMixing,
    perceptualMixing: merged.perceptualMixing,
    amountOfPaint: merged.amountOfPaint,
    densityOfPaint: merged.densityOfPaint,
    colorStretch: merged.colorStretch,
    amountOfPaintSensor: merged.amountOfPaintSensor,
    densityOfPaintSensor: merged.densityOfPaintSensor,
    colorStretchSensor: merged.colorStretchSensor,
    mixGroundColor: merged.mixGroundColor,
    useBlur: merged.useBlur,
    blurStrength: merged.blurStrength,
    mixingMode: merged.mixingMode,
    wetEdge: merged.wetEdge,
    wetEdgeRadius: merged.wetEdgeRadius,
    wetEdgeAlphaPower: merged.wetEdgeAlphaPower,
    wetEdgeValuePower: merged.wetEdgeValuePower,
    paperTexture: merged.paperTexture ?? existingCustom?.paperTexture,
    surfaceTextureId: merged.surfaceTextureId ?? existingCustom?.surfaceTextureId,
    grainMappingMode: merged.grainMappingMode ?? existingCustom?.grainMappingMode,
    textureDensity: merged.textureDensity ?? merged.grain,
    paperTextureMode: merged.paperTextureMode,
    paperTextureBrightness: merged.paperTextureBrightness,
    paperTextureContrast: merged.paperTextureContrast,
    paperTextureApplyEachPlot: merged.paperTextureApplyEachPlot,
    paperTextureEmphasizeDensity: merged.paperTextureEmphasizeDensity,
    paperTextureInverted: merged.paperTextureInverted,
    paperTextureScale: merged.paperTextureScale,
    paperTextureRotate: merged.paperTextureRotate,
    paperTextureOffsetX: merged.paperTextureOffsetX,
    paperTextureOffsetY: merged.paperTextureOffsetY,
    dualBrush: merged.dualBrush,
    dualBrushConfig: stripDomImagesFromDualConfig(
      merged.dualBrushConfig ?? existingCustom?.dualBrushConfig
    ),
    dualBrushCompositeMode: merged.dualBrushCompositeMode,
    dualSize: merged.dualSize,
    dualLinkSize: merged.dualLinkSize,
    dualSpacing: merged.dualSpacing,
    dualScatter: merged.dualScatter,
    dualThickness: merged.dualThickness,
    dualThicknessVertical: merged.dualThicknessVertical,
    dualAngle: merged.dualAngle,
    dualAngleDynamics: merged.dualAngleDynamics,
    dualAngleSensor: merged.dualAngleSensor,
    dualHardness: merged.dualHardness,
    dualDensity: merged.dualDensity,
    dualSubTips: merged.dualSubTips ?? existingCustom?.dualSubTips,
    dualSubTipOrder: merged.dualSubTipOrder ?? existingCustom?.dualSubTipOrder,
    dualFlipH: merged.dualFlipH,
    dualFlipV: merged.dualFlipV,
    dualSpray: merged.dualSpray,
    dualIsRibbon: merged.dualIsRibbon,
    dualScale: merged.dualScale,
    dualSurfaceTextureId: merged.dualSurfaceTextureId,
    dualGrainDepth: merged.dualGrainDepth,
    spray: merged.spray,
    taper: merged.taper,
    isRibbon: merged.isRibbon,
    ribbonRepeatMode: merged.ribbonRepeatMode,
    isColorTip: merged.isColorTip,
    isDualToneTip: merged.isDualToneTip,
    pressureCurveGamma: merged.pressureCurveGamma,
    pressureSmoothing: merged.pressureSmoothing,
    pressureInputMin: merged.pressureInputMin,
    pressureInputMax: merged.pressureInputMax,
    ignoreGlobalPressureCurve: merged.ignoreGlobalPressureCurve,
    velocityDynamics: merged.velocityDynamics,
    dynamics: merged.dynamics,
    renderMode: merged.renderMode,
    bristle: merged.bristle,
    naturalPaint: merged.naturalPaint,
    impasto: merged.impasto,
    importWarnings: merged.importWarnings ?? existingCustom?.importWarnings,
    importedAt: Date.now(),
  };
  if (existingCustom?.previewTipDataUrl) {
    exported.previewTipDataUrl = existingCustom.previewTipDataUrl;
  }
  // Lazily stored source: tips it lacks are filled in from IndexedDB on save / export.
  if (existingCustom?.deferredAssetsId) {
    exported.deferredAssetsId = existingCustom.deferredAssetsId;
  }
  return exported;
}

/** Fills tips/textures of a lazily stored brush (or a copy of one) before it leaves the app. */
async function resolveDeferredBrushAssets(brush: CspBrush): Promise<CspBrush> {
  if (!brush.deferredAssetsId) return brush;
  const source = await hydrateCustomBrush(brush.deferredAssetsId).catch(() => null);
  const { deferredAssetsId: _deferred, ...own } = brush;
  if (!source || source.deferredAssetsId) return own;
  const out: CspBrush = { ...own };
  out.tipDataUrl ??= source.tipDataUrl;
  out.secondaryTipDataUrl ??= source.secondaryTipDataUrl;
  out.subTips ??= source.subTips;
  out.dualSubTips ??= source.dualSubTips;
  out.paperTexture ??= source.paperTexture;
  if (out.dualBrushConfig && source.dualBrushConfig) {
    out.dualBrushConfig = {
      ...out.dualBrushConfig,
      tipDataUrl: out.dualBrushConfig.tipDataUrl ?? source.dualBrushConfig.tipDataUrl,
      subTips: out.dualBrushConfig.subTips ?? source.dualBrushConfig.subTips,
      paperTexture: out.dualBrushConfig.paperTexture ?? source.dualBrushConfig.paperTexture,
    };
  }
  return out;
}

/**
 * Serializes a brush into a compressed `.inkb` binary archive.
 */
export function serializeInkbBrush(brush: CspBrush): Uint8Array {
  const payload: InkbArchivePayload = {
    format: INKB_FORMAT,
    version: INKB_VERSION,
    exportedAt: Date.now(),
    brush: {
      ...brush,
      dualBrushConfig: stripDomImagesFromDualConfig(brush.dualBrushConfig),
      badge: 'INKB',
    },
  };
  const jsonBytes = strToU8(JSON.stringify(payload));
  return zipSync({ 'brush.json': jsonBytes }, { level: 6 });
}

/**
 * Parses and strictly validates an `.inkb` brush file (ZIP-packed or raw JSON).
 */
export function parseInkbFile(buffer: ArrayBuffer, fileName: string = 'Brush.inkb'): CspBrush {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(t('Invalid .inkb file: file is empty.'));
  }
  if (buffer.byteLength > MAX_INKB_FILE_BYTES) {
    throw new Error(t('Invalid .inkb file: exceeds 25 MB safety limit.'));
  }

  const bytes = new Uint8Array(buffer);
  let jsonText: string;

  // Detect ZIP magic header ("PK\x03\x04") vs raw UTF-8 JSON
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(bytes, {
        filter: (file) => file.name === 'brush.json' && file.originalSize <= MAX_INKB_JSON_BYTES,
      });
    } catch {
      throw new Error(t('Invalid .inkb file: corrupted archive.'));
    }
    const entry = entries['brush.json'];
    if (!entry || entry.byteLength === 0 || entry.byteLength > MAX_INKB_JSON_BYTES) {
      throw new Error(t('Invalid .inkb file: missing or oversized brush.json.'));
    }
    jsonText = strFromU8(entry);
  } else {
    if (bytes.byteLength > MAX_INKB_JSON_BYTES) {
      throw new Error(t('Invalid .inkb file: payload too large.'));
    }
    jsonText = strFromU8(bytes);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error(t('Invalid .inkb file: malformed JSON payload.'));
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(t('Invalid .inkb file: root must be an object.'));
  }

  const root = parsed as Record<string, unknown>;
  if (root.format !== INKB_FORMAT) {
    throw new Error(t('Invalid .inkb file: unrecognized format header.'));
  }
  if (typeof root.version !== 'number' || root.version < 1 || root.version > INKB_VERSION) {
    throw new Error(t('Unsupported .inkb brush version: {version}', { version: String(root.version) }));
  }

  const rawBrush = root.brush;
  if (!rawBrush || typeof rawBrush !== 'object' || Array.isArray(rawBrush)) {
    throw new Error(t('Invalid .inkb file: missing brush definition.'));
  }
  const b = rawBrush as Record<string, unknown>;

  const name = sanitizeBrushName(b.name, fileName);
  const idSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  return {
    id: `inkb-${idSuffix}`,
    name,
    category:
      b.category === 'texture-fx'
        ? 'brush'
        : typeof b.category === 'string' && VALID_CATEGORIES.has(b.category as BrushCategory | 'custom')
          ? (b.category as BrushCategory | 'custom')
          : undefined,
    badge: 'INKB',
    desc: typeof b.desc === 'string' ? b.desc.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) : undefined,
    tipDataUrl: sanitizeDataUrl(b.tipDataUrl),
    tipWidth: optNum(b.tipWidth, 1, 4096),
    tipHeight: optNum(b.tipHeight, 1, 4096),
    secondaryTipDataUrl: sanitizeDataUrl(b.secondaryTipDataUrl),
    secondaryTipWidth: optNum(b.secondaryTipWidth, 1, 4096),
    secondaryTipHeight: optNum(b.secondaryTipHeight, 1, 4096),
    subTips: sanitizeSubTips(b.subTips),
    subTipOrder:
      typeof b.subTipOrder === 'string' && VALID_SUBTIP_ORDERS.has(b.subTipOrder as CspSubTipOrder)
        ? (b.subTipOrder as CspBrush['subTipOrder'])
        : undefined,
    size: clampNum(b.size, 0.5, 2000, 12),
    brushSizeUnit: optNum(b.brushSizeUnit, 0, 10),
    brushSizeSpecifiedByScreen: optBool(b.brushSizeSpecifiedByScreen),
    minSizeFactor: clampNum(b.minSizeFactor, 0, 1, 0.1),
    opacity: clampNum(b.opacity, 0.01, 1, 1),
    flow: clampNum(b.flow, 0.01, 1, 1),
    spacing: clampNum(b.spacing, 0.01, 5, 0.05),
    hardness: clampNum(b.hardness, 0, 1, 0.9),
    thickness: clampNum(b.thickness, 0.05, 20, 1),
    thicknessVertical: optBool(b.thicknessVertical),
    thicknessSensor: sanitizeSensor(b.thicknessSensor),
    angle: clampNum(b.angle, -360, 360, 0),
    angleDynamics:
      typeof b.angleDynamics === 'string' &&
      VALID_ANGLE_DYNAMICS.has(b.angleDynamics as CspAngleDynamicsMode)
        ? (b.angleDynamics as CspAngleDynamicsMode)
        : undefined,
    rotationRandomScale: optNum(b.rotationRandomScale, 0, 1),
    rotateCursor: optBool(b.rotateCursor),
    flipH:
      typeof b.flipH === 'string' && VALID_FLIP_MODES.has(b.flipH as CspTipFlipMode)
        ? (b.flipH as CspTipFlipMode)
        : undefined,
    flipV:
      typeof b.flipV === 'string' && VALID_FLIP_MODES.has(b.flipV as CspTipFlipMode)
        ? (b.flipV as CspTipFlipMode)
        : undefined,
    antiAlias: optNum(b.antiAlias, 0, 3),
    usePressure: typeof b.usePressure === 'boolean' ? b.usePressure : true,
    useTilt: optBool(b.useTilt),
    tiltScale: optNum(b.tiltScale, 0, 2),
    useVelocity: optBool(b.useVelocity),
    smoothing: typeof b.smoothing === 'boolean' ? b.smoothing : true,
    stabilization: clampNum(b.stabilization, 0, 50, 10),
    postCorrection: optNum(b.postCorrection, 0, 5),
    sharpCorners: optBool(b.sharpCorners),
    simplifyTolerance: optNum(b.simplifyTolerance, 0, 5),
    pressureCurve: sanitizeCurve(b.pressureCurve),
    velocityCurve: sanitizeCurve(b.velocityCurve),
    brushDensity: optNum(b.brushDensity, 0, 1),
    adjustDensityByGap: optBool(b.adjustDensityByGap),
    cspRules: optBool(b.cspRules),
    blendTipsMode:
      typeof b.blendTipsMode === 'string' &&
      VALID_BLEND_TIPS.has(b.blendTipsMode as CspBlendTipsMode)
        ? (b.blendTipsMode as CspBlendTipsMode)
        : undefined,
    brushCombineMode:
      typeof b.brushCombineMode === 'string' &&
      VALID_BRUSH_COMBINE_MODES.has(b.brushCombineMode as CspBrushCombineMode)
        ? (b.brushCombineMode as CspBrushCombineMode)
        : undefined,
    sizeSensor: sanitizeSensor(b.sizeSensor),
    opacitySensor: sanitizeSensor(b.opacitySensor),
    densitySensor: sanitizeSensor(b.densitySensor),
    intervalSensor: sanitizeSensor(b.intervalSensor),
    textureDensitySensor: sanitizeSensor(b.textureDensitySensor),
    bristleSplaySensor: sanitizeSensor(b.bristleSplaySensor),
    paintLoadSensor: sanitizeSensor(b.paintLoadSensor),
    grainPenetrationSensor: sanitizeSensor(b.grainPenetrationSensor),
    angleSensor: sanitizeSensor(b.angleSensor),
    scatterSensor: sanitizeSensor(b.scatterSensor),
    colorMixing: optBool(b.colorMixing),
    perceptualMixing: optBool(b.perceptualMixing),
    amountOfPaint: optNum(b.amountOfPaint, 0, 1),
    densityOfPaint: optNum(b.densityOfPaint, 0, 1),
    colorStretch: optNum(b.colorStretch, 0, 1),
    amountOfPaintSensor: sanitizeSensor(b.amountOfPaintSensor),
    densityOfPaintSensor: sanitizeSensor(b.densityOfPaintSensor),
    colorStretchSensor: sanitizeSensor(b.colorStretchSensor),
    mixGroundColor: optBool(b.mixGroundColor),
    useBlur: optBool(b.useBlur),
    blurStrength: optNum(b.blurStrength, 0, 1),
    mixingMode:
      typeof b.mixingMode === 'string' && VALID_MIXING_MODES.has(b.mixingMode as NaturalMixingMode)
        ? (b.mixingMode as CspBrush['mixingMode'])
        : undefined,
    wetEdge: optNum(b.wetEdge, 0, 1),
    wetEdgeRadius: optNum(b.wetEdgeRadius, 0, 100),
    wetEdgeAlphaPower:
      typeof b.wetEdgeAlphaPower === 'number' && Number.isFinite(b.wetEdgeAlphaPower)
        ? b.wetEdgeAlphaPower > 1
          ? Math.max(0, Math.min(1, b.wetEdgeAlphaPower / 100))
          : Math.max(0, Math.min(1, b.wetEdgeAlphaPower))
        : undefined,
    wetEdgeValuePower:
      typeof b.wetEdgeValuePower === 'number' && Number.isFinite(b.wetEdgeValuePower)
        ? b.wetEdgeValuePower > 1
          ? Math.max(0, Math.min(1, b.wetEdgeValuePower / 100))
          : Math.max(0, Math.min(1, b.wetEdgeValuePower))
        : undefined,
    paperTexture: sanitizeDataUrl(b.paperTexture),
    surfaceTextureId:
      typeof b.surfaceTextureId === 'string' &&
      VALID_SURFACE_TEXTURES.has(b.surfaceTextureId as SurfaceTextureId)
        ? (b.surfaceTextureId as SurfaceTextureId)
        : undefined,
    grainMappingMode:
      typeof b.grainMappingMode === 'string' &&
      VALID_GRAIN_MAPPING_MODES.has(b.grainMappingMode as GrainMappingMode)
        ? (b.grainMappingMode as GrainMappingMode)
        : undefined,
    textureDensity: optNum(b.textureDensity, 0, 1),
    paperTextureMode:
      typeof b.paperTextureMode === 'string' &&
      VALID_TEXTURE_MODES.has(b.paperTextureMode as CspPaperTextureMode)
        ? (b.paperTextureMode as CspPaperTextureMode)
        : undefined,
    paperTextureBrightness: optNum(b.paperTextureBrightness, -100, 100),
    paperTextureContrast: optNum(b.paperTextureContrast, -100, 100),
    paperTextureApplyEachPlot: optBool(b.paperTextureApplyEachPlot),
    paperTextureEmphasizeDensity: optBool(b.paperTextureEmphasizeDensity),
    paperTextureScale: optNum(b.paperTextureScale, 0.05, 20),
    paperTextureRotate: optNum(b.paperTextureRotate, -360, 360),
    paperTextureOffsetX: optNum(b.paperTextureOffsetX, -10000, 10000),
    paperTextureOffsetY: optNum(b.paperTextureOffsetY, -10000, 10000),
    paperTextureInverted: optBool(b.paperTextureInverted),
    dualBrush: optBool(b.dualBrush),
    dualBrushConfig: sanitizeDualBrushConfig(b.dualBrushConfig),
    dualBrushCompositeMode:
      typeof b.dualBrushCompositeMode === 'string' ? b.dualBrushCompositeMode.slice(0, 32) : undefined,
    dualSize: optNum(b.dualSize, 0.5, 2000),
    dualLinkSize: optBool(b.dualLinkSize),
    dualSpacing: optNum(b.dualSpacing, 0.003, 5),
    dualScatter: optNum(b.dualScatter, 0, 5),
    dualThickness: optNum(b.dualThickness, 0.05, 20),
    dualThicknessVertical: optBool(b.dualThicknessVertical),
    dualAngle: optNum(b.dualAngle, -360, 360),
    dualAngleDynamics:
      typeof b.dualAngleDynamics === 'string' &&
      VALID_ANGLE_DYNAMICS.has(b.dualAngleDynamics as CspAngleDynamicsMode)
        ? (b.dualAngleDynamics as CspAngleDynamicsMode)
        : undefined,
    dualAngleSensor: sanitizeSensor(b.dualAngleSensor),
    dualHardness: optNum(b.dualHardness, 0, 1),
    dualDensity: optNum(b.dualDensity, 0, 1),
    dualSubTips: sanitizeSubTips(b.dualSubTips),
    dualSubTipOrder:
      typeof b.dualSubTipOrder === 'string' &&
      VALID_SUBTIP_ORDERS.has(b.dualSubTipOrder as CspSubTipOrder)
        ? (b.dualSubTipOrder as CspSubTipOrder)
        : undefined,
    dualFlipH:
      typeof b.dualFlipH === 'string' && VALID_FLIP_MODES.has(b.dualFlipH as CspTipFlipMode)
        ? (b.dualFlipH as CspTipFlipMode)
        : undefined,
    dualFlipV:
      typeof b.dualFlipV === 'string' && VALID_FLIP_MODES.has(b.dualFlipV as CspTipFlipMode)
        ? (b.dualFlipV as CspTipFlipMode)
        : undefined,
    dualSpray: sanitizeSpray(b.dualSpray),
    dualIsRibbon: optBool(b.dualIsRibbon),
    dualScale: optNum(b.dualScale, 0.05, 10),
    dualSurfaceTextureId:
      typeof b.dualSurfaceTextureId === 'string' &&
      VALID_SURFACE_TEXTURES.has(b.dualSurfaceTextureId as SurfaceTextureId)
        ? (b.dualSurfaceTextureId as SurfaceTextureId)
        : undefined,
    dualGrainDepth: optNum(b.dualGrainDepth, 0, 1),
    spray: sanitizeSpray(b.spray),
    taper: sanitizeTaper(b.taper),
    isRibbon: optBool(b.isRibbon),
    ribbonRepeatMode:
      b.ribbonRepeatMode === 'repeat' || b.ribbonRepeatMode === 'reverse' || b.ribbonRepeatMode === 'once'
        ? b.ribbonRepeatMode
        : undefined,
    isColorTip: optBool(b.isColorTip),
    isDualToneTip: optBool(b.isDualToneTip),
    pressureCurveGamma: optNum(b.pressureCurveGamma, 0.1, 5),
    pressureSmoothing: optNum(b.pressureSmoothing, 0, 1),
    pressureInputMin: optNum(b.pressureInputMin, 0, 0.95),
    pressureInputMax: optNum(b.pressureInputMax, 0.05, 1),
    ignoreGlobalPressureCurve: optBool(b.ignoreGlobalPressureCurve),
    velocityDynamics: optBool(b.velocityDynamics),
    dynamics: sanitizeDynamics(b.dynamics),
    renderMode:
      typeof b.renderMode === 'string' && VALID_RENDER_MODES.has(b.renderMode as BrushRenderMode)
        ? (b.renderMode as BrushRenderMode)
        : undefined,
    bristle: sanitizeBristle(b.bristle),
    naturalPaint: sanitizeNaturalPaint(b.naturalPaint),
    impasto: sanitizeImpasto(b.impasto),
    importWarnings: sanitizeImportWarnings(b.importWarnings),
    importedAt: Date.now(),
  };
}

/**
 * Triggers a native Save As dialog (or browser picker / download fallback) for a `[brush].inkb` file.
 */
export async function exportBrushToInkbFile(
  brushInput: CspBrush
): Promise<{ exported: boolean; fileName: string; path?: string }> {
  const brush = await resolveDeferredBrushAssets(brushInput);
  const bytes = serializeInkbBrush(brush);
  const suggestedName = sanitizeBrushFileName(brush.name);
  const res = await saveFileWithDialog({
    data: bytes,
    suggestedName,
    mimeType: 'application/octet-stream',
    description: t('Ink Studio Brush'),
    extensions: [INKB_EXTENSION],
    category: 'brush',
    title: t('Save Brush As'),
  });
  return {
    exported: res.saved && !res.canceled,
    fileName: res.fileName,
    ...(res.path ? { path: res.path } : {}),
  };
}

export function isSupportedBrushFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(INKB_EXTENSION) || lower.endsWith('.sut') || isBrushPackFileName(lower);
}

/** Clip Studio tool groups (`.sutg`) hold many brushes: import them with `importBrushPack`. */
export function isBrushPackFileName(fileName: string): boolean {
  return fileName.toLowerCase().endsWith('.sutg');
}

export interface BrushPackImportResult {
  groupId: string;
  groupName: string;
  brushes: CspBrush[];
  /** Tools in the pack that are not brushes and were left out. */
  skippedCount: number;
}

/**
 * Imports every brush of a `.sutg` pack into a sub tool group named after it and selects the first
 * one. Importing a pack again replaces its brushes instead of duplicating them; brushes outside
 * that group are never touched, even when they share a name.
 */
export async function importBrushPack(file: File): Promise<BrushPackImportResult> {
  const parsed = await (await import('./sutParser')).parseSutgFile(
    await file.arrayBuffer(),
    file.name
  );
  if (parsed.brushes.length === 0) {
    throw new Error(t('No brushes were found in this file.'));
  }

  const groupLabel = parsed.groupName.slice(0, 32).trim();
  const existingGroup = useSubToolGroupStore
    .getState()
    .groups.find((g) => !isDecorationCustomGroup(g) && g.name === groupLabel);
  const importedNames = new Set(parsed.brushes.map((b) => b.name.toLowerCase()));
  const replacedIds = existingGroup
    ? (await loadCustomBrushes())
        .filter(
          (b) => existingGroup.brushIds.includes(b.id) && importedNames.has(b.name.toLowerCase())
        )
        .map((b) => b.id)
    : [];

  for (const brush of parsed.brushes) {
    await saveCustomBrush(brush);
  }
  const brushIds = parsed.brushes.map((b) => b.id);
  let group = existingGroup;
  if (group) {
    for (const id of brushIds) subToolGroupStoreActions.moveBrushToGroup(id, group.id);
    subToolGroupStoreActions.setActiveTab(group.id);
  } else {
    group = subToolGroupStoreActions.createGroup({ name: groupLabel, initialBrushIds: brushIds });
  }
  // The old copies go last, so a failed import never loses brushes.
  for (const id of replacedIds) {
    subToolGroupStoreActions.removeBrushFromAllGroups(id);
    await deleteCustomBrush(id).catch(() => {});
  }

  toolStoreActions.setToolRaw('brush');
  toolStoreActions.updateBrushSettings(await prepareBrushSettingsForCsp(parsed.brushes[0]));
  return {
    groupId: group.id,
    groupName: group.name,
    brushes: parsed.brushes,
    skippedCount: parsed.skippedCount,
  };
}

/** Toast text for a finished pack import. */
export function describeBrushPackImport(result: BrushPackImportResult): string {
  const params = { count: result.brushes.length, group: result.groupName };
  return result.skippedCount > 0
    ? t('Imported {count} brushes into "{group}" ({skipped} other tools skipped)', {
        ...params,
        skipped: result.skippedCount,
      })
    : t('Imported {count} brushes into "{group}"', params);
}

/**
 * Unified brush importer supporting both `.inkb` (Ink Studio Brush) and `.sut` (CSP).
 */
export async function importBrushFile(file: File): Promise<CspBrush> {
  const lower = file.name.toLowerCase();
  const buffer = await file.arrayBuffer();
  const parsedBrush = lower.endsWith(INKB_EXTENSION)
    ? parseInkbFile(buffer, file.name)
    : await (await import('./sutParser')).parseSutFile(buffer, file.name);

  const existing = (await loadCustomBrushes()).filter(
    (b) => b.name.toLowerCase() === parsedBrush.name.toLowerCase() || b.id === parsedBrush.id
  );
  for (const old of existing) {
    await deleteCustomBrush(old.id).catch(() => {});
  }

  await saveCustomBrush(parsedBrush);
  if (parsedBrush.category === 'eraser') {
    subToolGroupStoreActions.moveBrushToGroup(parsedBrush.id, 'eraser');
    toolStoreActions.selectEraserPreset(parsedBrush.id);
    return parsedBrush;
  }
  toolStoreActions.setToolRaw('brush');
  const fullSettings = await prepareBrushSettingsForCsp(parsedBrush);
  toolStoreActions.updateBrushSettings(fullSettings);
  return parsedBrush;
}
