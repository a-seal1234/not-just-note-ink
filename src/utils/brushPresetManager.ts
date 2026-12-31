import {
  BristleSettings,
  BrushPresetId,
  BrushRenderMode,
  BrushSettings,
  CspBrush,
  BrushDynamics,
  CspAngleDynamicsMode,
  CspBlendTipsMode,
  CspBrushCombineMode,
  CspDualBrushConfig,
  CspPaperTextureMode,
  CspSensorConfig,
  CspSpraySettings,
  CspSubTipOrder,
  CspTaperSettings,
  CspTipFlipMode,
  GrainMappingMode,
  ImpastoSettings,
  NaturalMixingMode,
  NaturalPaintSettings,
  SurfaceTextureId,
} from '../types/editor';
import {
  BUILTIN_BRUSHES,
  DECORATION_BRUSHES,
  DEFAULT_DECORATION_PRESET_ID,
  DEFAULT_ERASER_PRESET_ID,
  getBuiltinBrushConfig,
  isBuiltinEraserPresetId,
  isDecorationPresetId,
} from './presetBrushes';
import {
  getPreloadedTipImage,
  getCachedCustomBrushes,
  isBuiltinBrushDeleted,
} from './brushStorage';
import { safeLocalStorageSetItem } from './safeStorage';

export const BRUSH_SIZE_PRESETS: number[] = [
  0.5, 0.7, 1, 1.5, 2, 2.5, 3,
  4, 5, 6, 7, 8, 10,
  12, 15, 17, 20, 25, 30,
  40, 50, 60, 70, 80, 100,
  120, 150, 170, 200, 250, 300,
  400, 500, 600, 700, 800, 1000,
  1200, 1500, 1700, 2000,
];

/**
 * Steps the given brush size down (-1) or up (+1) through BRUSH_SIZE_PRESETS cleanly.
 */
export function stepBrushSizePreset(currentSize: number, direction: -1 | 1): number {
  const eps = 0.04;
  if (direction > 0) {
    for (let i = 0; i < BRUSH_SIZE_PRESETS.length; i++) {
      if (BRUSH_SIZE_PRESETS[i] > currentSize + eps) {
        return BRUSH_SIZE_PRESETS[i];
      }
    }
    return BRUSH_SIZE_PRESETS[BRUSH_SIZE_PRESETS.length - 1];
  } else {
    for (let i = BRUSH_SIZE_PRESETS.length - 1; i >= 0; i--) {
      if (BRUSH_SIZE_PRESETS[i] < currentSize - eps) {
        return BRUSH_SIZE_PRESETS[i];
      }
    }
    return BRUSH_SIZE_PRESETS[0];
  }
}

export const STORAGE_KEY_SETTINGS = 'ink_studio_brush_settings_by_id';
export const STORAGE_KEY_ACTIVE_PRESET = 'ink_studio_active_brush_preset';
export const STORAGE_KEY_ACTIVE_DECORATION_PRESET = 'ink_studio_active_decoration_preset';
export const STORAGE_KEY_ACTIVE_ERASER_PRESET = 'ink_studio_active_eraser_preset';
export const STORAGE_KEY_BOTTOM_TAB = 'ink_studio_left_bottom_tab';
const STORAGE_KEY_PRESET_SCHEMA = 'ink_studio_brush_preset_schema_v';
export const BUILTIN_PRESET_SCHEMA_VERSION = 7;
const SKETCH_PRESET_IDS = [
  'mechanical-pencil',
  'pencil-hb-2b',
  'pencil-6b-8b',
  'charcoal-pencil',
  'standard-chalk',
];
const CHALK_REWORK_PRESET_IDS = [
  'oil-painting',
  'thick-oil-painting',
  'chalk-painting',
  'blend-brush',
  'blend-chalk-brush',
];

/**
 * Maps legacy built-in brush preset IDs (removed/upgraded across schema v1–v7)
 * to their direct modern v7 equivalents so saved active presets, Quick Access,
 * and Sub Tool group overrides migrate seamlessly without losing custom brushes.
 */
export const LEGACY_PRESET_ID_MAP: Readonly<Record<string, BrushPresetId>> = {
  eraser: DEFAULT_ERASER_PRESET_ID,
  // v1–v3 legacy IDs
  'oil-painting': 'alla-prima-portrait-flat',
  'thick-oil-painting': 'classical-impasto-filbert',
  'chalk-painting': 'comfy-flat-gouache',
  'blend-brush': 'feathered-soften-mop',
  'blend-chalk-brush': 'chalk-grain-blender',
  'soft-round': 'lost-and-found-wedge',
  'noise-shader': 'toned-chalk-scumble',
  'mechanical-pencil': 'mechanical-pencil-03',
  'pencil-hb-2b': 'sketch-pencil-2b',
  'pencil-6b-8b': 'soft-6b-shading-pencil',
  'charcoal-pencil': 'conte-wax-pencil',
  'standard-chalk': 'dusty-sidewalk-chalk',
  // Retired v4 IDs redirected cleanly to surviving Pro collection
  'oil-flat-alla-prima': 'alla-prima-portrait-flat',
  'thick-oil-impasto': 'classical-impasto-filbert',
  'dry-bristle-rake-paint': 'splash-speed-rake',
  'concept-matte-chalk': 'comfy-flat-gouache',
  'silky-portrait-round': 'lost-and-found-wedge',
  'canvas-scumble-oil': 'alla-prima-portrait-flat',
  'soft-glaze-airbrush': 'lost-and-found-wedge',
  'atmospheric-grain-shader': 'toned-chalk-scumble',
  'fine-detail-filbert': 'kolinsky-detail-sable',
  'blend-velvet-soft': 'feathered-soften-mop',
  'blend-oil-bristle': 'blender-oil-smear',
  'blend-matte-chalk': 'chalk-grain-blender',
  'blend-rake-hair': 'hair-fur-rake-smudge',
  'blend-canvas-scumble': 'chalk-grain-blender',
  'blend-fingertip': 'feathered-soften-mop',
  // Retired v5 IDs redirected cleanly to dedicated pencils
  'silky-sketcher': 'hb-graphite-pencil',
  'blender-textured-pencil': 'sketch-pencil-2b',
  // Retired v6 IDs (3 removed Brush presets + entire Texture & FX category)
  'linen-dry-scumble': 'alla-prima-portrait-flat',
  'old-master-sfumato-glaze': 'lost-and-found-wedge',
  'blender-paint-soft': 'lost-and-found-wedge',
  'organic-sponge-stipple': 'toned-chalk-scumble',
  'craggy-rock-concept': 'blender-clay-strip-planar',
  'eclipse-smoke-mist': 'feathered-soften-mop',
  'ember-dust-spatter': 'splash-speed-rake',
  'raw-canvas-scumble': 'alla-prima-portrait-flat',
  'dry-chalk-dust-veil': 'toned-chalk-scumble',
};

const V4_UPGRADED_PRESET_IDS = [
  // Upgraded CSP Pen presets
  'g-pen',
  'real-g-pen',
  'textured-pen',
  'rough-pen',
  // Legacy Brush/Blend IDs replaced in v4
  'oil-painting',
  'thick-oil-painting',
  'chalk-painting',
  'blend-brush',
  'blend-chalk-brush',
  'soft-round',
  'noise-shader',
  // New v4 Brush & Blend IDs (clear any stale cached entries on v3 -> v4 upgrade)
  'oil-flat-alla-prima',
  'thick-oil-impasto',
  'dry-bristle-rake-paint',
  'concept-matte-chalk',
  'silky-portrait-round',
  'canvas-scumble-oil',
  'soft-glaze-airbrush',
  'atmospheric-grain-shader',
  'fine-detail-filbert',
  'blend-velvet-soft',
  'blend-oil-bristle',
  'blend-matte-chalk',
  'blend-rake-hair',
  'blend-canvas-scumble',
  'blend-fingertip',
];

/**
 * IDs cleared on v4 -> v5 upgrade: ONLY remapped legacy/retired IDs plus the
 * 28 newly introduced v5 presets so existing custom brushes and unmodified
 * built-in user tweaks remain 100% preserved.
 */
const V5_MIGRATED_PRESET_IDS = [
  ...Object.keys(LEGACY_PRESET_ID_MAP),
  // 28 new v5 built-in presets
  'clean-lineart-inker',
  'blender-ink-rough',
  'blender-marker-chisel',
  'blender-marker-bold',
  'silky-sketcher',
  'blender-textured-pencil',
  'soft-6b-shading-pencil',
  'academic-charcoal-stick',
  'compressed-charcoal-point',
  'toned-chalk-scumble',
  'blender-clay-strip-planar',
  'lost-and-found-wedge',
  'blender-paint-soft',
  'comfy-flat-gouache',
  'alla-prima-portrait-flat',
  'classical-impasto-filbert',
  'splash-speed-rake',
  'old-master-sfumato-glaze',
  'kolinsky-detail-sable',
  'blender-oil-smear',
  'feathered-soften-mop',
  'charcoal-paper-tortillon',
  'hair-fur-rake-smudge',
  'craggy-rock-concept',
  'eclipse-smoke-mist',
  'ember-dust-spatter',
  'raw-canvas-scumble',
  'gilded-trowel-knife',
];

/**
 * IDs cleared on v5 -> v6 upgrade: remapped legacy IDs plus newly added/re-tuned v6 presets
 * (dry-media height-tooth calibration, Chalk Blender, Pencils, Matte-Satin Natural Paint)
 * while 100% preserving user custom brushes (`csp-*`, `inkb-*`) and unmodified core inking pens.
 */
const V6_MIGRATED_PRESET_IDS = [
  ...Object.keys(LEGACY_PRESET_ID_MAP),
  // Re-tuned Pen presets
  'blender-ink-rough',
  'blender-marker-chisel',
  'blender-marker-bold',
  // Full v6 Sketch suite (5 Pencils, 2 Charcoals, 5 Chalks)
  'mechanical-pencil-03',
  'hb-graphite-pencil',
  'sketch-pencil-2b',
  'soft-6b-shading-pencil',
  'conte-wax-pencil',
  'academic-charcoal-stick',
  'compressed-charcoal-point',
  'dusty-sidewalk-chalk',
  'compressed-pastel-chalk',
  'square-conte-chalk',
  'textured-chalk-layin',
  'toned-chalk-scumble',
  // Full v6 Brush suite
  'alla-prima-portrait-flat',
  'classical-impasto-filbert',
  'linen-dry-scumble',
  'old-master-sfumato-glaze',
  'comfy-flat-gouache',
  'silky-hair-wisp',
  'blender-clay-strip-planar',
  'lost-and-found-wedge',
  'blender-paint-soft',
  'splash-speed-rake',
  'kolinsky-detail-sable',
  // Full v6 Blend suite
  'chalk-grain-blender',
  'charcoal-paper-tortillon',
  'chamois-soft-blush',
  'feathered-soften-mop',
  'blender-oil-smear',
  'hair-fur-rake-smudge',
  // Re-tuned matte-satin Natural Paint suite
  'impasto-bristle-oil',
  'wet-mixing-filbert',
  'dry-bristle-rake',
  'heavy-body-acrylic',
  'palette-knife-impasto',
  'velvet-gouache',
  'granulating-watercolor',
  'oil-bristle-blender',
  'pastel-stick-canvas',
  'wide-hog-flat-oil',
  'splayed-fan-foliage',
  'sumi-ink-wash-natural',
  'matte-casein-tempera',
  'gilded-trowel-knife',
  // Full v6 Texture & FX suite
  'organic-sponge-stipple',
  'craggy-rock-concept',
  'eclipse-smoke-mist',
  'ember-dust-spatter',
  'raw-canvas-scumble',
  'dry-chalk-dust-veil',
];

/**
 * IDs cleared on v6 -> v7 upgrade: ONLY the 9 removed built-in presets
 * (3 Brush presets + all 6 Texture & FX presets) so existing custom brushes
 * (`csp-*`, `inkb-*`) and user tweaks to surviving built-ins stay 100% preserved.
 */
const V7_MIGRATED_PRESET_IDS = [
  'linen-dry-scumble',
  'old-master-sfumato-glaze',
  'blender-paint-soft',
  'organic-sponge-stipple',
  'craggy-rock-concept',
  'eclipse-smoke-mist',
  'ember-dust-spatter',
  'raw-canvas-scumble',
  'dry-chalk-dust-veil',
];

export function migrateLegacyPresetId(presetId: string): string {
  return LEGACY_PRESET_ID_MAP[presetId] ?? presetId;
}

/** The default eraser (Hard Eraser). Other erasers have their own preset ids. */
export const ERASER_PRESET_ID = DEFAULT_ERASER_PRESET_ID;
export const DEFAULT_BRUSH_PRESET_ID = 'g-pen';

export interface BrushPersistentSettings {
  size?: number;
  brushSizeUnit?: number;
  brushSizeSpecifiedByScreen?: boolean;
  minSizeFactor?: number;
  opacity?: number;
  flow?: number;
  brushDensity?: number;
  adjustDensityByGap?: boolean;
  cspRules?: boolean;
  blendTipsMode?: CspBlendTipsMode;
  brushCombineMode?: CspBrushCombineMode;
  spacing?: number;
  hardness?: number;
  grain?: number;
  stabilization?: number;
  postCorrection?: number;
  sharpCorners?: boolean;
  simplifyTolerance?: number;
  usePressure?: boolean;
  useVelocity?: boolean;
  useTilt?: boolean;
  tiltScale?: number;
  smoothing?: boolean;
  thickness?: number;
  thicknessVertical?: boolean;
  thicknessSensor?: CspSensorConfig;
  antiAlias?: number;
  flipH?: CspTipFlipMode;
  flipV?: CspTipFlipMode;
  subTipOrder?: CspSubTipOrder;
  isRibbon?: boolean;
  ribbonRepeatMode?: 'repeat' | 'reverse' | 'once';
  isDualToneTip?: boolean;
  customTipAngle?: number;
  customTipAngleDynamics?: CspAngleDynamicsMode;
  customTipRotationRandomScale?: number;
  rotateCursor?: boolean;
  colorMixing?: boolean;
  perceptualMixing?: boolean;
  amountOfPaint?: number;
  densityOfPaint?: number;
  colorStretch?: number;
  amountOfPaintSensor?: CspSensorConfig;
  densityOfPaintSensor?: CspSensorConfig;
  colorStretchSensor?: CspSensorConfig;
  mixGroundColor?: boolean;
  useBlur?: boolean;
  blurStrength?: number;
  mixingMode?: NaturalMixingMode;
  wetEdge?: number;
  wetEdgeRadius?: number;
  wetEdgeAlphaPower?: number;
  wetEdgeValuePower?: number;
  textureDensity?: number;
  surfaceTextureId?: SurfaceTextureId;
  grainMappingMode?: GrainMappingMode;
  paperTextureScale?: number;
  paperTextureRotate?: number;
  paperTextureOffsetX?: number;
  paperTextureOffsetY?: number;
  paperTextureMode?: CspPaperTextureMode;
  paperTextureBrightness?: number;
  paperTextureContrast?: number;
  paperTextureApplyEachPlot?: boolean;
  paperTextureEmphasizeDensity?: boolean;
  paperTextureInverted?: boolean;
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
  bristleSplaySensor?: CspSensorConfig;
  paintLoadSensor?: CspSensorConfig;
  grainPenetrationSensor?: CspSensorConfig;
  angleSensor?: CspSensorConfig;
  scatterSensor?: CspSensorConfig;
  spray?: CspSpraySettings;
  taper?: CspTaperSettings;
  dynamics?: BrushDynamics;
  dualBrush?: boolean;
  dualBrushConfig?: CspDualBrushConfig;
  dualBrushCompositeMode?: string;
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
  dualSubTipOrder?: CspSubTipOrder;
  dualFlipH?: CspTipFlipMode;
  dualFlipV?: CspTipFlipMode;
  dualSpray?: CspSpraySettings;
  dualIsRibbon?: boolean;
  dualScale?: number;
  dualSurfaceTextureId?: SurfaceTextureId;
  dualGrainDepth?: number;
  renderMode?: BrushRenderMode;
  bristle?: BristleSettings;
  naturalPaint?: NaturalPaintSettings;
  impasto?: ImpastoSettings;
}

export const NEUTRAL_BRUSH_DEFAULTS: Partial<BrushSettings> = {
  brushSizeUnit: undefined,
  brushSizeSpecifiedByScreen: undefined,
  brushDensity: undefined,
  adjustDensityByGap: false,
  cspRules: undefined,
  blendTipsMode: 'normal',
  brushCombineMode: undefined,
  useTilt: false,
  tiltScale: 1.0,
  useVelocity: false,
  velocityDynamics: false,
  postCorrection: 0,
  sharpCorners: true,
  simplifyTolerance: 0.35,
  thickness: 1.0,
  thicknessVertical: false,
  thicknessSensor: undefined,
  flipH: 'none',
  flipV: 'none',
  antiAlias: 2,
  grain: 0,
  textureDensity: 0,
  sizeSensor: undefined,
  opacitySensor: undefined,
  densitySensor: undefined,
  intervalSensor: undefined,
  textureDensitySensor: undefined,
  bristleSplaySensor: undefined,
  paintLoadSensor: undefined,
  grainPenetrationSensor: undefined,
  angleSensor: undefined,
  scatterSensor: undefined,
  customTipDataUrl: undefined,
  customTipImage: undefined,
  customTipAngle: 0,
  customTipAngleDynamics: 'none',
  customTipRotationRandomScale: 0,
  rotateCursor: undefined,
  isColorTip: false,
  isDualToneTip: false,
  subTips: undefined,
  subTipOrder: undefined,
  subTipImages: undefined,
  pressureCurve: undefined,
  velocityCurve: undefined,
  pressureCurveGamma: 1.0,
  pressureSmoothing: 0.35,
  pressureInputMin: 0.0,
  pressureInputMax: 1.0,
  ignoreGlobalPressureCurve: false,
  spray: undefined,
  taper: undefined,
  isRibbon: false,
  ribbonRepeatMode: undefined,
  colorMixing: false,
  perceptualMixing: true,
  amountOfPaint: 0.7,
  densityOfPaint: 0.8,
  colorStretch: 0.6,
  amountOfPaintSensor: undefined,
  densityOfPaintSensor: undefined,
  colorStretchSensor: undefined,
  mixGroundColor: false,
  useBlur: false,
  blurStrength: undefined,
  mixingMode: 'blend',
  wetEdge: 0,
  wetEdgeRadius: undefined,
  wetEdgeAlphaPower: undefined,
  wetEdgeValuePower: undefined,
  paperTexture: undefined,
  paperTextureImage: undefined,
  surfaceTextureId: undefined,
  grainMappingMode: 'canvas-locked',
  paperTextureMode: 'subtract',
  paperTextureBrightness: 0,
  paperTextureContrast: 0,
  paperTextureApplyEachPlot: undefined,
  paperTextureEmphasizeDensity: false,
  paperTextureInverted: false,
  paperTextureScale: 1.0,
  paperTextureRotate: 0,
  paperTextureOffsetX: 0,
  paperTextureOffsetY: 0,
  dualBrush: false,
  dualBrushConfig: undefined,
  dualBrushCompositeMode: 'multiply',
  dualSize: undefined,
  dualLinkSize: undefined,
  dualSpacing: undefined,
  dualScatter: 0,
  dualThickness: undefined,
  dualThicknessVertical: undefined,
  dualAngle: 0,
  dualAngleDynamics: undefined,
  dualAngleSensor: undefined,
  dualHardness: undefined,
  dualDensity: undefined,
  dualSubTips: undefined,
  dualSubTipImages: undefined,
  dualSubTipOrder: undefined,
  dualFlipH: undefined,
  dualFlipV: undefined,
  dualSpray: undefined,
  dualIsRibbon: undefined,
  dualScale: 1.0,
  dualSurfaceTextureId: undefined,
  dualGrainDepth: 0,
  dualTipDataUrl: undefined,
  dualTipImage: undefined,
  dynamics: undefined,
  renderMode: 'stamp',
  bristle: undefined,
  naturalPaint: undefined,
  impasto: undefined,
  importWarnings: undefined,
  useGpu: true,
};

let _memorySettingsCache: Record<string, BrushPersistentSettings> | null = null;
let _saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Clears the in-memory settings cache so subsequent reads re-load from localStorage.
 * Primarily used by schema-migration tests.
 */
export function resetBrushSettingsCache(): void {
  if (_saveDebounceTimer) {
    clearTimeout(_saveDebounceTimer);
    _saveDebounceTimer = null;
  }
  _memorySettingsCache = null;
}

const SENSOR_KEYS = [
  'sizeSensor',
  'opacitySensor',
  'densitySensor',
  'thicknessSensor',
  'angleSensor',
  'scatterSensor',
  'intervalSensor',
  'textureDensitySensor',
  'bristleSplaySensor',
  'paintLoadSensor',
  'grainPenetrationSensor',
  'amountOfPaintSensor',
  'densityOfPaintSensor',
  'colorStretchSensor',
  'dualAngleSensor',
] as const;

function sanitizeCurveTupleList(raw: unknown): [number, number][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const valid: [number, number][] = [];
  for (const pt of raw) {
    if (
      Array.isArray(pt) &&
      pt.length >= 2 &&
      typeof pt[0] === 'number' &&
      typeof pt[1] === 'number' &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1])
    ) {
      valid.push([pt[0], pt[1]]);
    }
  }
  return valid.length > 0 ? valid : undefined;
}

function sanitizePersistedBrushEntry(raw: unknown): BrushPersistentSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const copy = { ...(raw as Record<string, unknown>) };

  for (const curveKey of ['pressureCurve', 'velocityCurve'] as const) {
    if (curveKey in copy) {
      const cleaned = sanitizeCurveTupleList(copy[curveKey]);
      if (cleaned) copy[curveKey] = cleaned;
      else delete copy[curveKey];
    }
  }

  for (const sensorKey of SENSOR_KEYS) {
    if (!(sensorKey in copy)) continue;
    const sensor = copy[sensorKey];
    if (!sensor || typeof sensor !== 'object' || Array.isArray(sensor)) {
      delete copy[sensorKey];
      continue;
    }
    const cleanSensor = { ...(sensor as Record<string, unknown>) };
    for (const cKey of ['pressureCurve', 'tiltCurve', 'velocityCurve'] as const) {
      if (cKey in cleanSensor) {
        const cleaned = sanitizeCurveTupleList(cleanSensor[cKey]);
        if (cleaned) cleanSensor[cKey] = cleaned;
        else delete cleanSensor[cKey];
      }
    }
    copy[sensorKey] = cleanSensor;
  }

  for (const numKey of [
    'size',
    'minSizeFactor',
    'opacity',
    'flow',
    'spacing',
    'hardness',
    'stabilization',
    'pressureCurveGamma',
    'pressureSmoothing',
    'pressureInputMin',
    'pressureInputMax',
  ] as const) {
    if (numKey in copy && (typeof copy[numKey] !== 'number' || !Number.isFinite(copy[numKey]))) {
      delete copy[numKey];
    }
  }
  if ('ignoreGlobalPressureCurve' in copy && typeof copy.ignoreGlobalPressureCurve !== 'boolean') {
    delete copy.ignoreGlobalPressureCurve;
  }

  if ('dualBrushConfig' in copy) {
    const cfg = copy.dualBrushConfig;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      delete copy.dualBrushConfig;
    }
  }

  return copy as BrushPersistentSettings;
}

export function loadAllSavedBrushSettings(): Record<string, BrushPersistentSettings> {
  if (_memorySettingsCache) return _memorySettingsCache;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY_SETTINGS) : null;
    const parsedRaw: unknown = raw ? JSON.parse(raw) : {};
    const parsed: Record<string, BrushPersistentSettings> = {};
    if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
      for (const [id, entry] of Object.entries(parsedRaw as Record<string, unknown>)) {
        const clean = sanitizePersistedBrushEntry(entry);
        if (clean) parsed[id] = clean;
      }
    }
    if (typeof localStorage !== 'undefined') {
      const storedVer = Number(localStorage.getItem(STORAGE_KEY_PRESET_SCHEMA) || '0');
      if (storedVer < BUILTIN_PRESET_SCHEMA_VERSION) {
        let mutated = false;
        if (storedVer < 2) {
          for (const id of SKETCH_PRESET_IDS) {
            if (parsed[id]) {
              delete parsed[id];
              mutated = true;
            }
          }
        }
        if (storedVer < 3) {
          for (const id of CHALK_REWORK_PRESET_IDS) {
            if (parsed[id]) {
              delete parsed[id];
              mutated = true;
            }
          }
        }
        if (storedVer < 4) {
          for (const id of V4_UPGRADED_PRESET_IDS) {
            if (parsed[id]) {
              delete parsed[id];
              mutated = true;
            }
          }
        }
        if (storedVer < 5) {
          for (const id of V5_MIGRATED_PRESET_IDS) {
            if (parsed[id]) {
              delete parsed[id];
              mutated = true;
            }
          }
        }
        if (storedVer < 6) {
          for (const id of V6_MIGRATED_PRESET_IDS) {
            if (parsed[id]) {
              delete parsed[id];
              mutated = true;
            }
          }
        }
        if (storedVer < 7) {
          for (const id of V7_MIGRATED_PRESET_IDS) {
            if (parsed[id]) {
              delete parsed[id];
              mutated = true;
            }
          }
        }
        if (mutated) {
          safeLocalStorageSetItem(STORAGE_KEY_SETTINGS, JSON.stringify(parsed), 'brush settings');
        }
        safeLocalStorageSetItem(STORAGE_KEY_PRESET_SCHEMA, String(BUILTIN_PRESET_SCHEMA_VERSION), 'brush settings');
      }
    }
    _memorySettingsCache = parsed;
  } catch {
    _memorySettingsCache = {};
  }
  return _memorySettingsCache || {};
}

export function getSavedBrushSettings(presetId: string): BrushPersistentSettings | null {
  const all = loadAllSavedBrushSettings();
  return all[presetId] || null;
}

const PERSISTENT_KEYS: (keyof BrushPersistentSettings)[] = [
  'size',
  'brushSizeUnit',
  'brushSizeSpecifiedByScreen',
  'minSizeFactor',
  'opacity',
  'flow',
  'brushDensity',
  'adjustDensityByGap',
  'cspRules',
  'blendTipsMode',
  'brushCombineMode',
  'spacing',
  'hardness',
  'grain',
  'stabilization',
  'postCorrection',
  'sharpCorners',
  'simplifyTolerance',
  'usePressure',
  'useVelocity',
  'useTilt',
  'tiltScale',
  'smoothing',
  'thickness',
  'thicknessVertical',
  'thicknessSensor',
  'antiAlias',
  'flipH',
  'flipV',
  'subTipOrder',
  'isRibbon',
  'ribbonRepeatMode',
  'isDualToneTip',
  'customTipAngle',
  'customTipAngleDynamics',
  'customTipRotationRandomScale',
  'rotateCursor',
  'colorMixing',
  'perceptualMixing',
  'amountOfPaint',
  'densityOfPaint',
  'colorStretch',
  'amountOfPaintSensor',
  'densityOfPaintSensor',
  'colorStretchSensor',
  'mixGroundColor',
  'useBlur',
  'blurStrength',
  'mixingMode',
  'wetEdge',
  'wetEdgeRadius',
  'wetEdgeAlphaPower',
  'wetEdgeValuePower',
  'textureDensity',
  'surfaceTextureId',
  'grainMappingMode',
  'paperTextureScale',
  'paperTextureRotate',
  'paperTextureOffsetX',
  'paperTextureOffsetY',
  'paperTextureMode',
  'paperTextureBrightness',
  'paperTextureContrast',
  'paperTextureApplyEachPlot',
  'paperTextureEmphasizeDensity',
  'paperTextureInverted',
  'pressureCurve',
  'pressureCurveGamma',
  'pressureSmoothing',
  'pressureInputMin',
  'pressureInputMax',
  'ignoreGlobalPressureCurve',
  'velocityCurve',
  'sizeSensor',
  'opacitySensor',
  'densitySensor',
  'intervalSensor',
  'textureDensitySensor',
  'bristleSplaySensor',
  'paintLoadSensor',
  'grainPenetrationSensor',
  'angleSensor',
  'scatterSensor',
  'spray',
  'taper',
  'dynamics',
  'dualBrush',
  'dualBrushConfig',
  'dualBrushCompositeMode',
  'dualSize',
  'dualLinkSize',
  'dualSpacing',
  'dualScatter',
  'dualThickness',
  'dualThicknessVertical',
  'dualAngle',
  'dualAngleDynamics',
  'dualAngleSensor',
  'dualHardness',
  'dualDensity',
  'dualSubTipOrder',
  'dualFlipH',
  'dualFlipV',
  'dualSpray',
  'dualIsRibbon',
  'dualScale',
  'dualSurfaceTextureId',
  'dualGrainDepth',
  'renderMode',
  'bristle',
  'naturalPaint',
  'impasto',
];

function sanitizeDualBrushConfigForPresetStorage(
  cfg: CspDualBrushConfig
): CspDualBrushConfig {
  const {
    tipImage: _tipImg,
    subTipImages: _subImgs,
    tipDataUrl: _tipUrl,
    subTips: _subTips,
    ...lightweight
  } = cfg;
  return lightweight;
}

/**
 * Merges a lightweight/saved `dualBrushConfig` override onto a base config that carries
 * tip/sub-tip data URLs and decoded images, without wiping out those tip assets.
 */
export function mergeDualBrushConfigPreservingAssets(
  base?: CspDualBrushConfig,
  override?: CspDualBrushConfig
): CspDualBrushConfig | undefined {
  if (!base && !override) return undefined;
  if (!override) return base;
  if (!base) return override;
  return {
    ...base,
    ...override,
    tipDataUrl: override.tipDataUrl ?? base.tipDataUrl,
    tipImage: override.tipImage ?? base.tipImage,
    subTips: override.subTips ?? base.subTips,
    subTipImages: override.subTipImages ?? base.subTipImages,
  };
}

function mergeIntoMemoryCache(presetId: string, settings: Partial<BrushSettings>): Record<string, BrushPersistentSettings> {
  const all = loadAllSavedBrushSettings();
  const persistent: BrushPersistentSettings = { ...(all[presetId] || {}) };

  for (let i = 0; i < PERSISTENT_KEYS.length; i++) {
    const key = PERSISTENT_KEYS[i];
    const val = settings[key];
    if (val !== undefined) {
      if (key === 'dualBrushConfig' && val && typeof val === 'object') {
        persistent.dualBrushConfig = sanitizeDualBrushConfigForPresetStorage(
          val as CspDualBrushConfig
        );
      } else {
        (persistent as Record<string, unknown>)[key] = val;
      }
    } else if (key === 'rotateCursor' && 'rotateCursor' in settings) {
      delete persistent.rotateCursor;
    }
  }

  all[presetId] = persistent;
  _memorySettingsCache = all;
  return all;
}

function flushMemoryCacheToStorage(): void {
  if (!_memorySettingsCache) return;
  safeLocalStorageSetItem(STORAGE_KEY_SETTINGS, JSON.stringify(_memorySettingsCache), 'brush settings');
}

export function saveBrushSettingsImmediately(
  presetId: string,
  settings: Partial<BrushSettings>
): void {
  if (!presetId) return;
  if (_saveDebounceTimer) {
    clearTimeout(_saveDebounceTimer);
    _saveDebounceTimer = null;
  }
  mergeIntoMemoryCache(presetId, settings);
  flushMemoryCacheToStorage();
}

/**
 * Updates in-memory brush settings synchronously for zero-lag reads while debouncing
 * localStorage JSON serialization by 250ms during continuous slider drags.
 */
export function saveBrushSettingsDebounced(
  presetId: string,
  settings: Partial<BrushSettings>,
  delayMs: number = 250
): void {
  if (!presetId) return;
  mergeIntoMemoryCache(presetId, settings);
  if (_saveDebounceTimer) clearTimeout(_saveDebounceTimer);
  _saveDebounceTimer = setTimeout(() => {
    _saveDebounceTimer = null;
    flushMemoryCacheToStorage();
  }, delayMs);
}

export function flushPendingBrushSettingsSave(): void {
  if (_saveDebounceTimer) {
    clearTimeout(_saveDebounceTimer);
    _saveDebounceTimer = null;
    flushMemoryCacheToStorage();
  }
}

export function deleteSavedBrushSettings(presetId: string): void {
  if (!presetId) return;
  const all = loadAllSavedBrushSettings();
  if (all[presetId]) {
    delete all[presetId];
    _memorySettingsCache = all;
    flushMemoryCacheToStorage();
  }
}

export function resetBrushSettingsToDefault(
  presetId: string,
  customBrushes?: CspBrush[]
): Partial<BrushSettings> {
  const all = loadAllSavedBrushSettings();
  if (all[presetId]) {
    delete all[presetId];
    _memorySettingsCache = all;
    flushMemoryCacheToStorage();
  }
  return getEffectiveBrushSettings(presetId, customBrushes);
}

/**
 * Returns the unmodified factory defaults for a built-in brush, eraser, or custom brush
 * (without applying user overrides from `STORAGE_KEY_SETTINGS`), useful for per-pen pressure
 * customization indicators and selective pressure resets.
 */
export function getFactoryBrushDefaults(
  presetId: string,
  customBrushes?: CspBrush[]
): Partial<BrushSettings> | null {
  const resolvedPresetId = migrateLegacyPresetId(presetId);
  const builtinCfg = getBuiltinBrushConfig(resolvedPresetId as BrushPresetId);
  if (builtinCfg) {
    return { ...NEUTRAL_BRUSH_DEFAULTS, ...builtinCfg };
  }
  const effectiveCustomList =
    customBrushes && customBrushes.length > 0 ? customBrushes : getCachedCustomBrushes();
  const custom = effectiveCustomList.find((b) => b.id === presetId);
  if (custom) {
    return {
      ...NEUTRAL_BRUSH_DEFAULTS,
      usePressure: custom.usePressure,
      minSizeFactor: custom.minSizeFactor,
      pressureCurve: custom.pressureCurve,
      pressureCurveGamma: custom.pressureCurveGamma ?? 1.0,
      pressureSmoothing: custom.pressureSmoothing ?? 0.35,
      pressureInputMin: custom.pressureInputMin ?? 0.0,
      pressureInputMax: custom.pressureInputMax ?? 1.0,
      ignoreGlobalPressureCurve: custom.ignoreGlobalPressureCurve ?? false,
      sizeSensor: custom.sizeSensor,
      opacitySensor: custom.opacitySensor,
      densitySensor: custom.densitySensor,
    };
  }
  return null;
}

export function getFallbackBrushPresetId(
  customBrushes?: readonly CspBrush[],
  excludeId?: string
): string {
  const firstBuiltin = BUILTIN_BRUSHES.find(
    (b) => b.id !== excludeId && b.category !== 'eraser' && !isBuiltinBrushDeleted(b.id)
  );
  if (firstBuiltin) return firstBuiltin.id;
  const customs = customBrushes ?? getCachedCustomBrushes();
  const firstCustom = customs.find((b) => b.id !== excludeId && b.category !== 'eraser');
  if (firstCustom) return firstCustom.id;
  return DEFAULT_BRUSH_PRESET_ID;
}

/**
 * First available eraser. The default eraser is the last resort even when deleted, because the
 * Eraser tool must always have settings to work with.
 */
export function getFallbackEraserPresetId(
  customBrushes?: readonly CspBrush[],
  excludeId?: string
): string {
  const firstBuiltin = BUILTIN_BRUSHES.find(
    (b) => b.category === 'eraser' && b.id !== excludeId && !isBuiltinBrushDeleted(b.id)
  );
  if (firstBuiltin) return firstBuiltin.id;
  const customs = customBrushes ?? getCachedCustomBrushes();
  const firstCustom = customs.find((b) => b.category === 'eraser' && b.id !== excludeId);
  return firstCustom?.id ?? ERASER_PRESET_ID;
}

export function getActiveEraserPresetId(): string {
  try {
    const saved =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(STORAGE_KEY_ACTIVE_ERASER_PRESET)
        : null;
    if (saved) {
      if (saved.startsWith('csp-') || saved.startsWith('inkb-')) return saved;
      if (getBuiltinBrushConfig(saved) && !isBuiltinBrushDeleted(saved)) return saved;
    }
  } catch {
    // Ignore storage errors
  }
  return getFallbackEraserPresetId();
}

export function saveActiveEraserPresetId(presetId: string): void {
  if (!presetId) return;
  safeLocalStorageSetItem(STORAGE_KEY_ACTIVE_ERASER_PRESET, presetId, 'active eraser preset');
}

export function getActivePresetId(): string {
  const fallback = getFallbackBrushPresetId();
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const saved = localStorage.getItem(STORAGE_KEY_ACTIVE_PRESET);
    if (!saved || isDecorationPresetId(saved) || isBuiltinEraserPresetId(saved)) return fallback;
    const migrated = migrateLegacyPresetId(saved);
    if (migrated !== saved && getBuiltinBrushConfig(migrated) && !isBuiltinBrushDeleted(migrated)) {
      safeLocalStorageSetItem(STORAGE_KEY_ACTIVE_PRESET, migrated, 'active brush preset');
      return migrated;
    }
    if (saved.startsWith('csp-') || saved.startsWith('inkb-')) return saved;
    if (getBuiltinBrushConfig(saved) && !isBuiltinBrushDeleted(saved)) return saved;
    return fallback;
  } catch {
    return fallback;
  }
}

export function saveActivePresetId(presetId: string): void {
  if (!presetId || isBuiltinEraserPresetId(migrateLegacyPresetId(presetId))) return;
  if (getCachedCustomBrushes().find((b) => b.id === presetId)?.category === 'eraser') return;
  if (isDecorationPresetId(presetId)) {
    saveActiveDecorationPresetId(presetId);
    return;
  }
  safeLocalStorageSetItem(STORAGE_KEY_ACTIVE_PRESET, presetId, 'active brush preset');
}

export function getActiveDecorationPresetId(): string {
  const firstDecoBuiltin = DECORATION_BRUSHES.find((b) => !isBuiltinBrushDeleted(b.id));
  const fallback = firstDecoBuiltin?.id ?? DEFAULT_DECORATION_PRESET_ID;
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const saved = localStorage.getItem(STORAGE_KEY_ACTIVE_DECORATION_PRESET);
    if (!saved) return fallback;
    if (saved.startsWith('csp-') || saved.startsWith('inkb-')) {
      return saved;
    }
    if (getBuiltinBrushConfig(saved) && !isBuiltinBrushDeleted(saved)) {
      return saved;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function saveActiveDecorationPresetId(presetId: string): void {
  if (!presetId || isBuiltinEraserPresetId(migrateLegacyPresetId(presetId))) return;
  safeLocalStorageSetItem(
    STORAGE_KEY_ACTIVE_DECORATION_PRESET,
    presetId,
    'active decoration preset'
  );
}

export function getEffectiveBrushSettings(
  presetId: string,
  customBrushes?: CspBrush[]
): Partial<BrushSettings> {
  const resolvedPresetId = migrateLegacyPresetId(presetId);
  const saved = getSavedBrushSettings(resolvedPresetId);

  // 1. Custom CSP brush (consults explicit array or global in-memory custom brush registry)
  const effectiveCustomList =
    customBrushes && customBrushes.length > 0 ? customBrushes : getCachedCustomBrushes();

  if (effectiveCustomList.length > 0) {
    const cspMatch = effectiveCustomList.find((b) => b.id === presetId);
    if (cspMatch) {
      const tipImg = cspMatch.tipDataUrl
        ? getPreloadedTipImage(cspMatch.tipDataUrl) || undefined
        : undefined;
      const dualTipUrl = cspMatch.secondaryTipDataUrl || cspMatch.dualBrushConfig?.tipDataUrl;
      const dualTipImg = dualTipUrl
        ? getPreloadedTipImage(dualTipUrl) || undefined
        : undefined;
      const paperTextureImage = cspMatch.paperTexture
        ? getPreloadedTipImage(cspMatch.paperTexture) || undefined
        : undefined;
      let subTipImages: HTMLImageElement[] | undefined = undefined;
      if (cspMatch.subTips && cspMatch.subTips.length > 0) {
        const imgs: HTMLImageElement[] = [];
        for (const st of cspMatch.subTips) {
          const im = getPreloadedTipImage(st.dataUrl);
          if (im) imgs.push(im);
        }
        if (imgs.length > 0) subTipImages = imgs;
      }
      const resolvedDualSubTips = cspMatch.dualSubTips || cspMatch.dualBrushConfig?.subTips;
      let dualSubTipImages: HTMLImageElement[] | undefined = undefined;
      if (resolvedDualSubTips && resolvedDualSubTips.length > 0) {
        const imgs: HTMLImageElement[] = [];
        for (const dst of resolvedDualSubTips) {
          const im = getPreloadedTipImage(dst.dataUrl);
          if (im) imgs.push(im);
        }
        if (imgs.length > 0) dualSubTipImages = imgs;
      }

      const baseDualBrushConfig = cspMatch.dualBrushConfig
        ? {
            ...cspMatch.dualBrushConfig,
            tipImage: dualTipImg ?? cspMatch.dualBrushConfig.tipImage,
            subTipImages: dualSubTipImages ?? cspMatch.dualBrushConfig.subTipImages,
          }
        : undefined;
      const mergedDualBrushConfig = mergeDualBrushConfigPreservingAssets(
        baseDualBrushConfig,
        saved?.dualBrushConfig
      );

      return {
        ...NEUTRAL_BRUSH_DEFAULTS,
        preset: cspMatch.id,
        brushName: cspMatch.name,
        size: cspMatch.size,
        brushSizeUnit: cspMatch.brushSizeUnit,
        brushSizeSpecifiedByScreen: cspMatch.brushSizeSpecifiedByScreen,
        minSizeFactor: cspMatch.minSizeFactor,
        flow: cspMatch.flow,
        brushDensity: cspMatch.brushDensity,
        adjustDensityByGap: cspMatch.adjustDensityByGap,
        cspRules: cspMatch.cspRules,
        blendTipsMode: cspMatch.blendTipsMode,
        brushCombineMode: cspMatch.brushCombineMode,
        opacity: cspMatch.opacity,
        spacing: cspMatch.spacing,
        hardness: cspMatch.hardness,
        thickness: cspMatch.thickness,
        thicknessVertical: cspMatch.thicknessVertical,
        thicknessSensor: cspMatch.thicknessSensor,
        antiAlias: cspMatch.antiAlias,
        stabilization: cspMatch.stabilization,
        postCorrection: cspMatch.postCorrection,
        sharpCorners: cspMatch.sharpCorners ?? true,
        simplifyTolerance: cspMatch.simplifyTolerance ?? 0.35,
        customTipDataUrl: cspMatch.tipDataUrl,
        customTipImage: tipImg,
        isColorTip: cspMatch.isColorTip,
        isDualToneTip: cspMatch.isDualToneTip,
        flipH: cspMatch.flipH,
        flipV: cspMatch.flipV,
        customTipAngle: cspMatch.angle,
        customTipAngleDynamics: cspMatch.angleDynamics,
        customTipRotationRandomScale: cspMatch.rotationRandomScale,
        rotateCursor: cspMatch.rotateCursor,
        subTips: cspMatch.subTips,
        subTipOrder: cspMatch.subTipOrder,
        subTipImages,
        pressureCurve: cspMatch.pressureCurve,
        pressureCurveGamma: cspMatch.pressureCurveGamma ?? 1.0,
        pressureSmoothing: cspMatch.pressureSmoothing ?? 0.35,
        pressureInputMin: cspMatch.pressureInputMin ?? 0.0,
        pressureInputMax: cspMatch.pressureInputMax ?? 1.0,
        ignoreGlobalPressureCurve: cspMatch.ignoreGlobalPressureCurve ?? false,
        velocityCurve: cspMatch.velocityCurve,
        usePressure: cspMatch.usePressure,
        useVelocity: cspMatch.useVelocity,
        useTilt: cspMatch.useTilt ?? false,
        tiltScale: cspMatch.tiltScale,
        sizeSensor: cspMatch.sizeSensor,
        opacitySensor: cspMatch.opacitySensor,
        densitySensor: cspMatch.densitySensor,
        intervalSensor: cspMatch.intervalSensor,
        textureDensitySensor: cspMatch.textureDensitySensor,
        bristleSplaySensor: cspMatch.bristleSplaySensor,
        paintLoadSensor: cspMatch.paintLoadSensor,
        grainPenetrationSensor: cspMatch.grainPenetrationSensor,
        angleSensor: cspMatch.angleSensor,
        scatterSensor: cspMatch.scatterSensor,
        smoothing: cspMatch.smoothing ?? true,
        spray: cspMatch.spray,
        taper: cspMatch.taper,
        isRibbon: cspMatch.isRibbon,
        ribbonRepeatMode: cspMatch.ribbonRepeatMode,
        colorMixing: cspMatch.colorMixing,
        perceptualMixing: cspMatch.perceptualMixing ?? true,
        amountOfPaint: cspMatch.amountOfPaint ?? 0.7,
        densityOfPaint: cspMatch.densityOfPaint ?? 0.8,
        colorStretch: cspMatch.colorStretch ?? 0.6,
        amountOfPaintSensor: cspMatch.amountOfPaintSensor,
        densityOfPaintSensor: cspMatch.densityOfPaintSensor,
        colorStretchSensor: cspMatch.colorStretchSensor,
        mixGroundColor: cspMatch.mixGroundColor,
        useBlur: cspMatch.useBlur,
        blurStrength: cspMatch.blurStrength,
        mixingMode: cspMatch.mixingMode ?? 'blend',
        wetEdge: cspMatch.wetEdge ?? 0,
        wetEdgeRadius: cspMatch.wetEdgeRadius,
        wetEdgeAlphaPower: cspMatch.wetEdgeAlphaPower,
        wetEdgeValuePower: cspMatch.wetEdgeValuePower,
        grain: cspMatch.textureDensity ?? 0,
        textureDensity: cspMatch.textureDensity,
        paperTexture: cspMatch.paperTexture,
        paperTextureImage,
        surfaceTextureId: cspMatch.surfaceTextureId,
        grainMappingMode: cspMatch.grainMappingMode,
        paperTextureScale: cspMatch.paperTextureScale,
        paperTextureRotate: cspMatch.paperTextureRotate,
        paperTextureOffsetX: cspMatch.paperTextureOffsetX,
        paperTextureOffsetY: cspMatch.paperTextureOffsetY,
        paperTextureMode: cspMatch.paperTextureMode,
        paperTextureBrightness: cspMatch.paperTextureBrightness,
        paperTextureContrast: cspMatch.paperTextureContrast,
        paperTextureApplyEachPlot: cspMatch.paperTextureApplyEachPlot,
        paperTextureEmphasizeDensity: cspMatch.paperTextureEmphasizeDensity,
        paperTextureInverted: cspMatch.paperTextureInverted,
        dualBrush: cspMatch.dualBrush,
        dualBrushConfig: baseDualBrushConfig,
        dualTipDataUrl: dualTipUrl,
        dualTipImage: dualTipImg,
        dualBrushCompositeMode: (cspMatch.dualBrushCompositeMode as BrushSettings['dualBrushCompositeMode']) || 'multiply',
        dualSize: cspMatch.dualSize,
        dualLinkSize: cspMatch.dualLinkSize,
        dualSpacing: cspMatch.dualSpacing,
        dualScatter: cspMatch.dualScatter,
        dualThickness: cspMatch.dualThickness,
        dualThicknessVertical: cspMatch.dualThicknessVertical,
        dualAngle: cspMatch.dualAngle,
        dualAngleDynamics: cspMatch.dualAngleDynamics,
        dualAngleSensor: cspMatch.dualAngleSensor,
        dualHardness: cspMatch.dualHardness,
        dualDensity: cspMatch.dualDensity,
        dualSubTips: resolvedDualSubTips,
        dualSubTipImages,
        dualSubTipOrder: cspMatch.dualSubTipOrder,
        dualFlipH: cspMatch.dualFlipH,
        dualFlipV: cspMatch.dualFlipV,
        dualSpray: cspMatch.dualSpray,
        dualIsRibbon: cspMatch.dualIsRibbon,
        dualScale: cspMatch.dualScale,
        dualSurfaceTextureId: cspMatch.dualSurfaceTextureId,
        dualGrainDepth: cspMatch.dualGrainDepth,
        dynamics: cspMatch.dynamics,
        renderMode: cspMatch.renderMode,
        bristle: cspMatch.bristle,
        naturalPaint: cspMatch.naturalPaint,
        impasto: cspMatch.impasto,
        importWarnings: cspMatch.importWarnings,
        useGpu: true,
        ...saved,
        ...(mergedDualBrushConfig ? { dualBrushConfig: mergedDualBrushConfig } : {}),
      };
    }
  }

  // 2. Builtin brush
  const builtinCfg = getBuiltinBrushConfig(resolvedPresetId as BrushPresetId);
  if (builtinCfg) {
    const mergedDualBrushConfig = mergeDualBrushConfigPreservingAssets(
      builtinCfg.dualBrushConfig,
      saved?.dualBrushConfig
    );
    return {
      ...NEUTRAL_BRUSH_DEFAULTS,
      preset: resolvedPresetId,
      ...builtinCfg,
      ...saved,
      ...(mergedDualBrushConfig ? { dualBrushConfig: mergedDualBrushConfig } : {}),
    };
  }

  // 3. Default fallback (g-pen)
  const defaultCfg = getBuiltinBrushConfig(DEFAULT_BRUSH_PRESET_ID);
  const defaultSaved = getSavedBrushSettings(DEFAULT_BRUSH_PRESET_ID);
  return {
    ...NEUTRAL_BRUSH_DEFAULTS,
    preset: DEFAULT_BRUSH_PRESET_ID,
    brushName: 'G-Pen',
    size: 12,
    minSizeFactor: 0.03,
    flow: 1.0,
    opacity: 1.0,
    hardness: 1.0,
    spacing: 0.05,
    stabilization: 10,
    usePressure: true,
    smoothing: true,
    useGpu: true,
    ...defaultCfg,
    ...defaultSaved,
  };
}
