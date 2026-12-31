import type { ReactNode } from 'react';
import { PerspectiveRuler, StraightRuler } from './perspective';
import type { TileSnapshotEntry } from '../utils/tauriEnv';
export type {
  ShapeKind,
  ShapeDrawMode,
  ShapeFillColorMode,
  ShapeSettings,
  ShapeDragPreview,
} from '../utils/shapeEngine';
export type {
  GradientType,
  GradientRepeatMode,
  GradientBlendMode,
  GradientToolStop,
  GradientMeshNode,
  GradientMeshState,
  GradientSettings,
  GradientDragPreview,
  RetouchMode,
  RetouchTonalRange,
  CloneSampleMode,
  RetouchSettings,
  TonalCorrectionType,
} from '../utils/toolConfigs';

export type ToolType =
  | 'brush'
  | 'decoration'
  | 'eraser'
  | 'pipette'
  | 'transform'
  | 'select-rect'
  | 'select-lasso'
  | 'select-wand'
  | 'select-pen'
  | 'select-eraser'
  | 'fill'
  | 'easy-fill'
  | 'gradient'
  | 'retouch'
  | 'shape'
  | 'pen'
  | 'text'
  | 'frame'
  | 'object'
  | 'liquify'
  | '3d';

/** Tools behind the one Selection button; which of them is active is chosen in Tool Property. */
export type SelectionToolType = Extract<ToolType, `select-${string}`>;

export function isSelectionTool(tool: ToolType): tool is SelectionToolType {
  return tool.startsWith('select-');
}

export function isPaintTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'decoration';
}

export function isBrushLikeTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'decoration' || tool === 'eraser';
}

export interface Point {
  x: number;
  y: number;
  pressure: number;
  width: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  timestamp?: number;
  isCorner?: boolean;
}

export type DecorationCategory = 'deco-background' | 'deco-clothing' | 'deco-effect';

export type BrushCategory =
  | 'pen'
  | 'sketch'
  | 'brush'
  | 'blend'
  | 'natural-paint'
  | 'eraser'
  | DecorationCategory;

export type BrushRenderMode = 'stamp' | 'bristle-ribbon' | 'bristle-hybrid';

export type GrainMappingMode =
  | 'canvas-locked'
  | 'brush-aligned'
  | 'stroke-flow'
  | 'random-per-stroke';

export type SurfaceTextureId =
  | 'linen-canvas'
  | 'coarse-burlap'
  | 'fine-cotton'
  | 'cold-press-watercolor'
  | 'rough-pastel'
  | 'gesso-board'
  | 'stipple-grain'
  | 'sketch-tooth'
  | 'sanded-pastel'
  | 'portrait-linen'
  | 'primed-panel';

export const DEFAULT_CANVAS_TEXTURE_STRENGTH = 0.45;
export const DEFAULT_CANVAS_TEXTURE_SCALE = 1.0;

/**
 * Document-level non-destructive canvas/paper surface texture overlay.
 * Composited above all user layers and hidden from the Layers panel.
 */
export interface CanvasTextureSettings {
  textureId: SurfaceTextureId;
  /** Overlay strength in [0.0..1.0] (default 0.45). */
  strength: number;
  /** Document-space tile scale multiplier in [0.25..4.0] (default 1.0). */
  scale: number;
}

const VALID_CANVAS_TEXTURE_IDS: ReadonlySet<string> = new Set<SurfaceTextureId>([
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

export function sanitizeCanvasTextureSettings(
  raw: Partial<CanvasTextureSettings> | null | undefined
): CanvasTextureSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.textureId === 'string' ? raw.textureId.trim() : '';
  if (!id || id === 'none' || !VALID_CANVAS_TEXTURE_IDS.has(id)) return null;
  const strength =
    typeof raw.strength === 'number' && Number.isFinite(raw.strength)
      ? Math.max(0, Math.min(1, raw.strength))
      : DEFAULT_CANVAS_TEXTURE_STRENGTH;
  const scale =
    typeof raw.scale === 'number' && Number.isFinite(raw.scale)
      ? Math.max(0.25, Math.min(4, raw.scale))
      : DEFAULT_CANVAS_TEXTURE_SCALE;
  return {
    textureId: id as SurfaceTextureId,
    strength,
    scale,
  };
}

export type BristleProfilePreset =
  | 'round'
  | 'flat'
  | 'filbert'
  | 'fan'
  | 'rake'
  | 'knife'
  | 'custom';

export type NaturalMixingMode = 'blend' | 'running_color' | 'smear' | 'impasto_mix';

export interface BristleSettings {
  profile: BristleProfilePreset;
  count: number; // 4 to 64 independent strands/tufts across brush width
  clumping: number; // 0.0 to 1.0 (groups bristles into natural paint tufts)
  stiffness: number; // 0.0 to 1.0 (flexibility / bend resistance)
  length: number; // 0.2 to 2.0 (relative strand length)
  splay: number; // 0.0 to 1.0 (width spread under pressure / tilt)
  irregularity: number; // 0.0 to 1.0 (strand length, density & spacing variation)
  edgeRidge?: number; // 0.0 to 1.0 (paint ridge buildup along brush edges / palette knife)
}

export const DEFAULT_BRISTLE_SETTINGS: BristleSettings = {
  profile: 'filbert',
  count: 28,
  clumping: 0.35,
  stiffness: 0.6,
  length: 1.0,
  splay: 0.3,
  irregularity: 0.35,
  edgeRidge: 0.2,
};

export interface NaturalPaintSettings {
  enabled: boolean;
  spatialMixing: boolean; // Per-bristle across-width pigment pickup
  pigmentMixingStrength: number; // 0.0 to 1.0 (Kubelka-Munk subtractive strength)
  paintLoad: number; // 0.0 (pure blender) to 1.0 (fully loaded brush)
  depletionRate: number; // 0.0 (infinite) to 1.0 (rapid dry-brush exhaustion)
  wetness: number; // 0.0 to 1.0 (underlying canvas pickup strength)
  viscosity: number; // 0.0 to 1.0 (mixing resistance / thick oil body)
  autoClean: boolean; // true = clean reload on pointer-up; false = dirty brush persists across strokes
  chargePerPressure: number; // 0.0 to 1.0 (heavy pressure squeezes more paint from ferrule)
  dryBrush: number; // 0.0 to 1.0 (canvas valley-skipping sensitivity)
  granulation?: number; // 0.0 to 1.0 (watercolor pigment settling into paper valleys)
  penetrationCurve?: [number, number][]; // Pressure-to-canvas-valley penetration curve
}

/** Pigment Strength of a brush without natural paint settings (as in `effective_pigment_strength`). */
export const DEFAULT_PIGMENT_STRENGTH = 0.85;

export const DEFAULT_NATURAL_PAINT_SETTINGS: NaturalPaintSettings = {
  enabled: false,
  spatialMixing: false,
  pigmentMixingStrength: 1.0,
  paintLoad: 0.85,
  depletionRate: 0.25,
  wetness: 0.5,
  viscosity: 0.5,
  autoClean: true,
  chargePerPressure: 0.45,
  dryBrush: 0.3,
  granulation: 0,
};

export interface ImpastoSettings {
  enabled: boolean;
  depth: number; // 0.0 to 1.0 (overall paint relief thickness)
  bristleRelief: number; // 0.0 to 1.0 (individual bristle groove depth)
  gloss: number; // 0.0 (matte gouache) to 1.0 (glossy wet oil)
  reliefContrast: number; // 0.0 to 1.0 (diffuse lighting & AO contrast)
  lightAzimuth: number; // 0 to 360 degrees
  lightElevation: number; // 5 to 85 degrees
}

export const DEFAULT_IMPASTO_SETTINGS: ImpastoSettings = {
  enabled: false,
  depth: 0.55,
  bristleRelief: 0.6,
  gloss: 0.45,
  reliefContrast: 0.55,
  lightAzimuth: 225,
  lightElevation: 34,
};

export type BrushPresetId =
  // Pen section
  | 'g-pen'
  | 'real-g-pen'
  | 'textured-pen'
  | 'rough-pen'
  | 'dot-pen'
  | 'calligraphy'
  // Natural Paint section
  | 'impasto-bristle-oil'
  | 'wet-mixing-filbert'
  | 'dry-bristle-rake'
  | 'heavy-body-acrylic'
  | 'palette-knife-impasto'
  | 'velvet-gouache'
  | 'granulating-watercolor'
  | 'oil-bristle-blender'
  | 'pastel-stick-canvas'
  | 'wide-hog-flat-oil'
  | 'splayed-fan-foliage'
  | 'sumi-ink-wash-natural'
  | 'matte-casein-tempera'
  | string;

export interface CspEffectorCurvePoint {
  x: number;
  y: number;
}

export interface CspSubTip {
  dataUrl: string;
  width: number;
  height: number;
  isColor?: boolean;
  isDualToneTip?: boolean;
}

export interface CspSpraySettings {
  enabled: boolean;
  size: number;
  density: number;
  bias: number; // CSP BrushSprayBias / 100 (-1..1): higher = particles gather at the center
  particleSize?: number; // CSP BrushSpraySize (px at the base brush size)
  linkSize?: boolean; // CSP BrushSpraySizeSyncBrushSize
  sizeSensor?: CspSensorConfig; // CSP BrushSpraySizeEffector
  densitySensor?: CspSensorConfig; // CSP BrushSprayDensityEffector
  direction?: number; // CSP BrushRotationInSpray (degrees 0..360)
  directionDynamics?: CspAngleDynamicsMode; // CSP BrushRotationEffectorInSpray mode
  directionSensor?: CspSensorConfig; // CSP particle direction effector BLOB (legacy form)
  directionRandom?: number; // CSP BrushRotationRandomInSpray / 100 (0..1)
  // Engine radial bias (-1..1): negative = toward the center, positive = toward the rim.
  // From CSP files it is -bias.
  deviation?: number;
}

export interface CspTaperSettings {
  useIn?: boolean;
  inLength: number;
  inRatio: number;
  useOut?: boolean;
  outLength: number;
  outRatio: number;
  inOutType?: number;
  inOutBySpeed?: boolean;
  startingSharpness?: number; // 0.0 to 1.0 (CSP Starting sharpness)
  endingSharpness?: number;   // 0.0 to 1.0 (CSP Ending sharpness)
  affectSize?: boolean;       // Taper modulates brush size (default true)
  affectDensity?: boolean;    // Taper modulates brush density (CSP 0x411)
  affectOpacity?: boolean;    // Taper modulates dab opacity (CSP 0x3e9)
  affectAmountOfPaint?: boolean; // Taper modulates CSP Amount of Paint (CSP 0x43a)
  minAmountRatio?: number;    // 0.0 to 1.0 minimum Amount of Paint ratio at taper endpoint
  affectDensityOfPaint?: boolean; // Taper modulates CSP Density of Paint (CSP 0x43c)
  minPaintDensityRatio?: number;  // 0.0 to 1.0 minimum Density of Paint ratio at taper endpoint
  affectLoad?: boolean;       // Taper modulates Natural Paint load / dry-brush fade
  minSizeRatio?: number;      // 0.0 to 1.0 minimum size ratio at taper endpoint (CSP BrushInOutTarget 0x3fd)
  minDensityRatio?: number;   // 0.0 to 1.0 minimum density ratio at taper endpoint
}

export type CspAntiAliasLevel = 0 | 1 | 2 | 3; // 0: None (Binary), 1: Weak, 2: Medium, 3: Strong

export type CspPaperTextureMode =
  | 'normal'
  | 'multiply'
  | 'subtract'
  | 'compare'
  | 'overlay'
  | 'color-burn'
  | 'linear-burn'
  | 'height'
  | 'outline'
  | 'color-dodge'
  | 'hard-mix'
  | 'height-linear';

export type CspBlendTipsMode = 'normal' | 'darken' | 'compare';

export type CspBrushCombineMode =
  | BlendMode
  | 'add'
  | 'behind'
  | 'clear'
  | 'compare-density';

export type CspSubTipOrder =
  | 'sequential'
  | 'reverse'
  | 'random'
  | 'random-no-repeat'
  | 'once'
  | 'direction';

export type CspTipFlipMode = 'none' | 'random' | 'alternate';

export type CspAngleDynamicsMode =
  | 'none'
  | 'initial-direction'
  | 'direction'
  | 'tilt'
  | 'twist'
  | 'random'
  | 'direction-random';

export type DualBrushCompositeMode =
  | 'multiply'
  | 'darken'
  | 'subtract'
  | 'compare-density'
  | 'linear-burn'
  | 'color-burn'
  | 'height'
  | 'overlay'
  | 'screen'
  | 'lighten'
  | 'hard-mix'
  | 'normal'
  | 'add-glow'
  | 'color-dodge'
  | 'height-linear';

export interface CspDualBrushConfig {
  enabled: boolean;
  compositeMode: DualBrushCompositeMode;
  linkSizeWithMain?: boolean;
  size?: number;
  sizeRatio?: number;
  spacing?: number;
  scatter?: number;
  thickness?: number;
  thicknessVertical?: boolean;
  hardness?: number;
  density?: number;
  angle?: number;
  angleDynamics?: CspAngleDynamicsMode;
  angleSensor?: CspSensorConfig;
  rotationRandomScale?: number;
  adjustDensityByGap?: boolean;
  sizeSensor?: CspSensorConfig;
  densitySensor?: CspSensorConfig;
  thicknessSensor?: CspSensorConfig;
  intervalSensor?: CspSensorConfig;
  flipH?: CspTipFlipMode;
  flipV?: CspTipFlipMode;
  spray?: CspSpraySettings;
  tipDataUrl?: string;
  tipImage?: HTMLImageElement;
  subTips?: CspSubTip[];
  subTipImages?: HTMLImageElement[];
  subTipOrder?: CspSubTipOrder;
  isRibbon?: boolean;
  ribbonRepeatMode?: 'repeat' | 'reverse' | 'once';
  /** CSP "Apply RGB value": the second brush blends its color into the stroke, not its opacity. */
  blendColor?: boolean;
  /** Anti-aliasing of the second brush (default: same as the main brush). */
  antiAlias?: number;
  blendTipsMode?: CspBlendTipsMode;
  isColorTip?: boolean;
  isDualToneTip?: boolean;
  /** Paper image of the second brush; `paper` holds its settings. */
  paperTexture?: string;
  paperTextureImage?: HTMLImageElement;
  paper?: CspDualBrushPaper;
}

/** Paper texture settings of the second brush, same meaning as the main brush's `paperTexture*`. */
export interface CspDualBrushPaper {
  density: number; // 0.0 to 1.0
  densitySensor?: CspSensorConfig;
  mode?: CspPaperTextureMode;
  mappingMode?: GrainMappingMode;
  scale?: number;
  rotate?: number;
  brightness?: number; // -100 to 100
  contrast?: number; // -100 to 100
  inverted?: boolean;
  applyEachPlot?: boolean;
  emphasizeDensity?: boolean;
}

export interface CspSensorConfig {
  usePressure?: boolean;
  pressureMin?: number; // 0.0 to 1.0
  pressureCurve?: [number, number][];
  useTilt?: boolean;
  tiltMin?: number; // 0.0 to 1.0
  tiltMax?: number; // 1.0 to 10.0 (CSP Tilt enlargement ceiling, e.g. 1.75 for 175%)
  tiltCurve?: [number, number][];
  invertTilt?: boolean;
  useTiltAzimuth?: boolean;
  useBarrelTwist?: boolean;
  twistMin?: number; // 0.0 to 1.0
  useVelocity?: boolean;
  velocityMin?: number; // 0.0 to 1.0
  velocityCurve?: [number, number][];
  invertVelocity?: boolean;
  useDistance?: boolean;
  distanceMin?: number; // 0.0 to 1.0
  distanceMaxPx?: number; // Arc-length distance over which sensor ramps (default 600)
  useRandom?: boolean;
  randomMin?: number; // 0.0 to 1.0
}

export interface BrushDynamics {
  sizeJitter: number; // 0.0 to 1.0 (random size variance per stamp)
  angleJitter: number; // 0.0 to 1.0 (random 360-degree rotation variance)
  roundnessJitter: number; // 0.0 to 1.0 (random flattening)
  scatter: number; // 0.0 to 5.0 (perpendicular offset from stroke normal)
  scatterBothAxes: boolean;
  count: number; // 1 to 10 (number of dabs emitted per spacing interval)
  flowJitter: number; // 0.0 to 1.0
  // Color Dynamics
  colorJitterEnabled: boolean;
  colorJitterPerStroke?: boolean; // CSP BrushChangeColorPerStroke (true = per stroke, false = per dab)
  hueJitter: number; // 0.0 to 1.0
  saturationJitter: number; // 0.0 to 1.0
  brightnessJitter: number; // 0.0 to 1.0
  temperatureJitter?: number; // 0.0 to 1.0 (warm-cool pigment shift)
  foregroundBackgroundJitter: number; // 0.0 to 1.0 (mix with secondary color)
  subColorMixSensor?: CspSensorConfig;
  hueJitterSensor?: CspSensorConfig;
  saturationJitterSensor?: CspSensorConfig;
  luminanceJitterSensor?: CspSensorConfig;
  /**
   * CSP "Change brush tip color" without "Random": a fixed shift from -1 to 1 instead of a random
   * range (hue: 1 = 360°). The channel's *JitterSensor scales it.
   */
  hueShift?: number;
  saturationShift?: number;
  brightnessShift?: number;
  /** Which color changes; the sub color only shows in two-color tips (default: main). */
  colorChangeTarget?: 'both' | 'main' | 'sub';
  /** CSP "Randomize per stroke" ranges used together with the per-dab change. */
  strokeHueJitter?: number;
  strokeSaturationJitter?: number;
  strokeBrightnessJitter?: number;
  strokeSubColorJitter?: number;
}

export const DEFAULT_BRUSH_DYNAMICS: BrushDynamics = {
  sizeJitter: 0,
  angleJitter: 0,
  roundnessJitter: 0,
  scatter: 0,
  scatterBothAxes: false,
  count: 1,
  flowJitter: 0,
  colorJitterEnabled: false,
  hueJitter: 0,
  saturationJitter: 0,
  brightnessJitter: 0,
  temperatureJitter: 0,
  foregroundBackgroundJitter: 0,
};

export interface CspBrush {
  id: string; // Unique ID, e.g. "csp-1727256000000-xyz"
  name: string; // Brush display name, e.g. "G-Pen"
  category?: BrushCategory | 'custom';
  badge?: string; // Badge text, e.g. "CSP"
  desc?: string; // Short description
  tipDataUrl?: string; // Base64 PNG data URL of the primary brush tip
  tipWidth?: number;
  tipHeight?: number;
  /** Small (≤64 px) PNG thumbnail of the tip, kept in memory for brush lists. */
  previewTipDataUrl?: string;
  /**
   * In-memory marker (never persisted): tips/textures of this brush were left in IndexedDB under
   * this record id. `brushStorage.hydrateCustomBrush` loads them; saves merge them back.
   */
  deferredAssetsId?: string;
  secondaryTipDataUrl?: string; // Secondary tip for Dual Brush
  secondaryTipWidth?: number;
  secondaryTipHeight?: number;
  subTips?: CspSubTip[]; // Multiple tip array for patterned brushes
  subTipOrder?: CspSubTipOrder;
  size: number;
  brushSizeUnit?: number; // CSP BrushSizeUnit (0=px, 1=mm, etc.)
  brushSizeSpecifiedByScreen?: boolean; // CSP BrushSizeSpecifiedByScreen
  minSizeFactor: number;
  opacity: number;
  flow: number;
  spacing: number;
  hardness: number;
  thickness: number; // 0.05 to 20.0 (elliptical aspect ratio)
  thicknessVertical?: boolean;
  thicknessSensor?: CspSensorConfig;
  angle: number;
  angleDynamics?: CspAngleDynamicsMode;
  rotationRandomScale?: number; // 0.0 to 1.0
  rotateCursor?: boolean; // Optional per-brush override for rotating brush outline cursor
  flipH?: CspTipFlipMode;
  flipV?: CspTipFlipMode;
  antiAlias?: number; // 0: none/binary, 1: low, 2: mid, 3: high
  usePressure: boolean;
  useTilt?: boolean;
  tiltScale?: number;
  useVelocity?: boolean;
  smoothing: boolean;
  stabilization: number;
  postCorrection?: number; // 0 to 5 (CSP Post-correction)
  sharpCorners?: boolean; // CSP Sharp angles
  simplifyTolerance?: number; // Vector stroke simplification tolerance (default 0.35; 0.0 = bypass)
  pressureCurve?: [number, number][]; // Exact CSP cubic spline control points
  velocityCurve?: [number, number][];
  // CSP Ink & Density Controls
  brushDensity?: number; // 0.0 to 1.0 (CSP Brush Density)
  adjustDensityByGap?: boolean; // CSP Adjust brush density by gap
  /**
   * Imported from Clip Studio Paint: strokes start without the pointed tip that InkStudio adds,
   * opacity only limits the stroke, and textured tips keep their grays at every anti-aliasing level.
   */
  cspRules?: boolean;
  blendTipsMode?: CspBlendTipsMode; // normal | darken | compare
  brushCombineMode?: CspBrushCombineMode;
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
  // Advanced CSP Mathematics Parameters
  colorMixing?: boolean; // Enable CSP pigment mixing
  perceptualMixing?: boolean; // OKLab / Kubelka-Munk perceptual pigment mixing (default true)
  amountOfPaint?: number; // 0.0 to 1.0 (CSP: Amount of Paint)
  densityOfPaint?: number; // 0.0 to 1.0 (CSP: Density of Paint)
  colorStretch?: number; // 0.0 to 1.0 (CSP: Color Stretch along stroke length)
  amountOfPaintSensor?: CspSensorConfig; // CSP BrushMixColorEffector
  densityOfPaintSensor?: CspSensorConfig; // CSP BrushMixAlphaEffector
  colorStretchSensor?: CspSensorConfig; // CSP BrushMixColorExtensionEffector
  mixGroundColor?: boolean; // CSP BrushMixGroundColor (mix with underlying visible layers)
  useBlur?: boolean; // CSP BrushUseBlur
  blurStrength?: number; // 0.0 to 1.0 (CSP BrushBlur)
  mixingMode?: NaturalMixingMode; // CSP / Natural Paint mixing mode
  wetEdge?: number; // 0.0 to 1.0 (CSP: Watercolor Wet / Water Edge)
  wetEdgeRadius?: number;
  wetEdgeAlphaPower?: number; // Normalized 0.0 to 1.0
  wetEdgeValuePower?: number; // Normalized 0.0 to 1.0
  paperTexture?: string; // Paper grain texture data URL
  surfaceTextureId?: SurfaceTextureId; // Built-in 512x512 seamless surface texture ID
  grainMappingMode?: GrainMappingMode; // Spatial grain mapping mode
  textureDensity?: number; // 0.0 to 1.0 (CSP: Texture / Paper Grain intensity)
  paperTextureMode?: CspPaperTextureMode;
  paperTextureBrightness?: number; // -100 to 100
  paperTextureContrast?: number; // -100 to 100
  paperTextureApplyEachPlot?: boolean;
  paperTextureEmphasizeDensity?: boolean;
  paperTextureScale?: number;
  paperTextureRotate?: number;
  paperTextureOffsetX?: number;
  paperTextureOffsetY?: number;
  paperTextureInverted?: boolean;
  dualBrush?: boolean; // CSP Dual Brush compositing
  dualBrushConfig?: CspDualBrushConfig;
  dualBrushCompositeMode?: DualBrushCompositeMode | string;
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
  dualSubTipOrder?: CspSubTipOrder;
  dualFlipH?: CspTipFlipMode;
  dualFlipV?: CspTipFlipMode;
  dualSpray?: CspSpraySettings;
  dualIsRibbon?: boolean;
  dualScale?: number;
  dualSurfaceTextureId?: SurfaceTextureId;
  dualGrainDepth?: number;
  spray?: CspSpraySettings;
  taper?: CspTaperSettings;
  isRibbon?: boolean;
  ribbonRepeatMode?: 'repeat' | 'reverse' | 'once';
  isColorTip?: boolean;
  isDualToneTip?: boolean;
  pressureCurveGamma?: number; // CSP / Per-pen pressure response sensitivity gamma (0.4 soft .. 2.5 firm)
  pressureSmoothing?: number; // 0.0 to 1.0 (default 0.35) per-pen 1-Euro pressure jitter smoothing
  pressureInputMin?: number; // 0.0 to 0.95 (default 0.0) per-pen activation threshold / deadzone
  pressureInputMax?: number; // 0.05 to 1.0 (default 1.0) per-pen full-pressure saturation ceiling
  ignoreGlobalPressureCurve?: boolean; // true = calibrate this pen directly on raw stylus pressure
  velocityDynamics?: boolean; // Velocity-based taper
  dynamics?: BrushDynamics; // Multi-axis jitter matrix
  // Natural Paint Engine (v2)
  renderMode?: BrushRenderMode;
  bristle?: BristleSettings;
  naturalPaint?: NaturalPaintSettings;
  impasto?: ImpastoSettings;
  importWarnings?: string[]; // Non-fatal diagnostics (e.g., missing external CSP CatalogPath materials)
  importedAt: number;
  importSource?: string; // Which Clip Studio tool this brush was imported from (see `importSourceOf`)
}

export interface BrushSettings {
  size: number;
  brushSizeUnit?: number;
  brushSizeSpecifiedByScreen?: boolean;
  minSizeFactor: number; // minimum width ratio at lowest pressure (e.g. 0.2)
  color: string;
  secondaryColor?: string; // Secondary / background color for color dynamics
  opacity: number; // Brush opacity (0.0 to 1.0)
  flow: number; // Ink flow rate / CSP Brush Density (0.0 to 1.0)
  brushDensity?: number; // Explicit CSP Brush Density alias (0.0 to 1.0)
  adjustDensityByGap?: boolean; // CSP Adjust brush density by gap
  /**
   * Imported from Clip Studio Paint: strokes start without the pointed tip that InkStudio adds,
   * opacity only limits the stroke, and textured tips keep their grays at every anti-aliasing level.
   */
  cspRules?: boolean;
  blendTipsMode?: CspBlendTipsMode; // CSP Blend brush tips with darken / compare
  brushCombineMode?: CspBrushCombineMode;
  spacing: number; // Spacing between stamps (0.01 to 1.0)
  usePressure: boolean;
  useTilt?: boolean; // Explicit pen tilt sensitivity toggle (default false except pencils/tilt brushes)
  tiltScale?: number; // 0.0 to 2.0 tilt spread multiplier
  useVelocity?: boolean;
  smoothing: boolean;
  stabilization: number; // Stroke stabilization slider (0 to 50)
  postCorrection?: number; // 0 to 5 (CSP Post-correction spline refinement)
  sharpCorners?: boolean; // CSP Sharp angles corner-snapping toggle
  simplifyTolerance?: number; // Vector stroke simplification tolerance (default 0.35; 0.0 = bypass)
  hardness: number; // Brush hardness (0.0 to 1.0)
  thickness?: number; // Elliptical thickness ratio (0.05 to 20.0)
  thicknessVertical?: boolean;
  thicknessSensor?: CspSensorConfig;
  flipH?: CspTipFlipMode;
  flipV?: CspTipFlipMode;
  antiAlias?: number; // 0: none, 1: low, 2: mid, 3: high
  preset?: BrushPresetId; // Currently active brush preset
  grain?: number; // Paper grain tooth intensity (0.0 to 1.0)
  // CSP Per-Property Dynamic Sensors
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
  // Custom / CSP brush tip properties
  customTipDataUrl?: string;
  customTipImage?: HTMLImageElement;
  customTipAngle?: number;
  customTipAngleDynamics?: CspAngleDynamicsMode;
  customTipRotationRandomScale?: number;
  rotateCursor?: boolean; // Optional per-brush override for rotating brush outline cursor
  isColorTip?: boolean;
  isDualToneTip?: boolean;
  brushName?: string; // Custom display name
  subTips?: CspSubTip[];
  subTipOrder?: CspSubTipOrder;
  subTipImages?: HTMLImageElement[];
  pressureCurve?: [number, number][];
  velocityCurve?: [number, number][];
  spray?: CspSpraySettings;
  taper?: CspTaperSettings;
  isRibbon?: boolean;
  ribbonRepeatMode?: 'repeat' | 'reverse' | 'once';
  // Advanced CSP Mathematics Settings
  colorMixing?: boolean; // True to activate real-time canvas color mixing
  perceptualMixing?: boolean; // True for OKLab / Kubelka-Munk perceptual pigment mixing
  amountOfPaint?: number; // 0.0 to 1.0 (default 0.7)
  densityOfPaint?: number; // 0.0 to 1.0 (default 0.8)
  colorStretch?: number; // 0.0 to 1.0 (default 0.6)
  amountOfPaintSensor?: CspSensorConfig;
  densityOfPaintSensor?: CspSensorConfig;
  colorStretchSensor?: CspSensorConfig;
  mixGroundColor?: boolean;
  useBlur?: boolean;
  blurStrength?: number;
  mixingMode?: NaturalMixingMode; // 'blend', 'running_color', 'smear', or 'impasto_mix'
  wetEdge?: number; // 0.0 to 1.0 (CSP Water Edge rim density)
  wetEdgeRadius?: number;
  wetEdgeAlphaPower?: number; // Normalized 0.0 to 1.0
  wetEdgeValuePower?: number; // Normalized 0.0 to 1.0
  paperTexture?: string; // Optional paper texture data URL
  paperTextureImage?: HTMLImageElement; // Preloaded paper grain image
  surfaceTextureId?: SurfaceTextureId; // Built-in 512x512 seamless surface texture ID
  grainMappingMode?: GrainMappingMode; // Spatial grain mapping mode
  textureDensity?: number; // 0.0 to 1.0 (paper grain tooth)
  paperTextureMode?: CspPaperTextureMode;
  paperTextureBrightness?: number;
  paperTextureContrast?: number;
  paperTextureApplyEachPlot?: boolean;
  paperTextureEmphasizeDensity?: boolean;
  paperTextureInverted?: boolean;
  paperTextureScale?: number;
  paperTextureRotate?: number;
  paperTextureOffsetX?: number;
  paperTextureOffsetY?: number;
  dualBrush?: boolean;
  dualBrushConfig?: CspDualBrushConfig;
  dualBrushCompositeMode?: DualBrushCompositeMode | string;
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
  dualSurfaceTextureId?: SurfaceTextureId;
  dualGrainDepth?: number;
  dualTipDataUrl?: string;
  dualTipImage?: HTMLImageElement;
  pressureCurveGamma?: number; // 0.4 (soft) to 2.5 (hard) response curve sensitivity
  pressureSmoothing?: number; // 0.0 to 1.0 (default 0.35) per-pen 1-Euro pressure smoothing
  pressureInputMin?: number; // 0.0 to 0.95 (default 0.0) per-pen pressure activation deadzone
  pressureInputMax?: number; // 0.05 to 1.0 (default 1.0) per-pen pressure saturation ceiling
  ignoreGlobalPressureCurve?: boolean; // Bypass global pressure curve for this pen
  velocityDynamics?: boolean;
  useGpu?: boolean; // Run brush mathematics on GPU video card by default
  isTransparentInk?: boolean; // Transparent Ink mode (CSP 'C' key toggle)
  dynamics?: BrushDynamics; // Multi-axis jitter matrix
  // Natural Paint Engine (v2)
  renderMode?: BrushRenderMode;
  bristle?: BristleSettings;
  naturalPaint?: NaturalPaintSettings;
  impasto?: ImpastoSettings;
  importWarnings?: string[];
  // Vector-layer brush panel (stamped onto new VectorStrokes at commit time;
  // optional so persisted brush settings from older builds stay valid).
  vectorCapStyle?: VectorCapStyle;
  vectorJoinStyle?: VectorJoinStyle;
}

export interface OnionSkinSettings {
  enabled: boolean;
  prevFrames: number;
  nextFrames: number;
  prevTint: string;
  nextTint: string;
  opacity: number;
}

/** A sound on the animation timeline. The file itself is kept by `services/animationAudio`. */
export interface AnimationAudioClip {
  id: string;
  /** `audio:<hash>` of the original file, embedded into the `.ink` project */
  sourceId: string;
  name: string;
  startFrame: number;
  /** Seconds skipped at the beginning of the file */
  trimStart: number;
  /** Seconds played */
  duration: number;
  /** 1 is the original loudness, up to 2 */
  volume: number;
  muted?: boolean;
}

/** Movement from a key to the next one. `hold` stays and then jumps. */
export type AnimationEasing = 'linear' | 'ease' | 'ease-in' | 'ease-out' | 'hold';

export interface CameraPose {
  /** Center of the picture in canvas px */
  x: number;
  y: number;
  /** Picture pixels per canvas pixel */
  zoom: number;
  /** Degrees clockwise, not wrapped: 360 is a full turn */
  rotation: number;
}

export interface AnimationCameraKey extends CameraPose {
  frame: number;
  /** Movement towards the next key */
  easing: AnimationEasing;
}

/** Where a layer is shown, relative to where it was drawn. */
export interface LayerMotionPose {
  /** Offset in canvas px */
  x: number;
  y: number;
  scale: number;
  /** Degrees clockwise, not wrapped: 360 is a full turn */
  rotation: number;
}

export interface LayerMotionKey extends LayerMotionPose {
  frame: number;
  /** Movement towards the next key */
  easing: AnimationEasing;
}

/** Movement of a layer, or of a folder with everything in it. */
export interface LayerMotion {
  layerId: string;
  /** Canvas point that the layer turns and grows around, before it is moved */
  pivotX: number;
  pivotY: number;
  /** At least one, sorted by frame */
  keys: LayerMotionKey[];
}

export interface LayerSymbolKey {
  frame: number;
  /** Layer or folder directly in the symbol that is shown from here on, `null` for nothing */
  drawing: string | null;
  /** A drawing stays until the next key */
  easing: 'hold';
}

/** A folder that shows one of the drawings in it at a time, like the shapes of a mouth. */
export interface LayerSymbol {
  /** The folder */
  layerId: string;
  /** At least one, sorted by frame */
  keys: LayerSymbolKey[];
}

/** What the exported picture shows of the canvas, frame by frame. */
export interface AnimationCamera {
  /** Turning the camera off keeps its keys */
  enabled: boolean;
  /** Size of the exported picture in px */
  width: number;
  height: number;
  /** At least one, sorted by frame */
  keys: AnimationCameraKey[];
}

/** A row of cels of the timeline. `id` is its folder in the Layers panel. */
export interface AnimationCelTrack {
  id: string;
  cels: Record<number, string>;
}

export interface AnimationTimeline {
  fps: number;
  totalFrames: number;
  currentFrame: number;
  cels: Record<number, string>; // Mapping frame index to layer ID
  /** With several rows of cels: the folder of the selected row, whose cels are `cels` */
  trackId?: string;
  /** The rows of cels that aren't selected */
  otherTracks?: AnimationCelTrack[];
  audioClips?: AnimationAudioClip[];
  camera?: AnimationCamera;
  /** One per layer at most */
  motions?: LayerMotion[];
  /** One per folder at most */
  symbols?: LayerSymbol[];
  onionSkin: OnionSkinSettings;
  isPlaying?: boolean;
  loop?: boolean;
}

export type AnimationExportFormat = 'gif' | 'apng' | 'webm' | 'mp4' | 'mov' | 'png-zip';

export interface DocumentTab {
  id: string;
  name: string;
  isDirty?: boolean;
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  sourcePath?: string | null;
  savedFileInfo?: {
    name: string;
    handle?: any;
    path?: string;
    extension: string;
  } | null;
  layers: LayerItem[];
  activeLayerId: string;
  historyList?: HistoryItemMeta[];
  historyIndex?: number;
  perspectiveRuler?: PerspectiveRuler | null;
  straightRuler?: StraightRuler | null;
  defaultFrequency?: number;
  animation?: AnimationTimeline | null;
  /** Non-destructive top-level canvas/paper texture overlay (hidden from Layers). */
  canvasTexture?: CanvasTextureSettings | null;
  /** Total active time spent working on this artwork, in milliseconds. */
  workTimeMs?: number;
  /**
   * TASK-214 — frontend notebook model (multi-page `.noteink` documents).
   * Absent/null for single-canvas `.ink` (ink-v2) documents.
   */
  notebook?: NotebookDocumentMeta | null;
}

export type HistoryActionType =
  | 'initial'
  | 'brush'
  | 'pencil'
  | 'eraser'
  | 'clear'
  | 'transform'
  | 'fill'
  | 'shape'
  | 'text'
  | 'frame'
  | 'screentone'
  | 'selection-move'
  | 'tonal-correction'
  | 'layer-color'
  | 'expression-color'
  | 'layer-convert'
  | 'liquify'
  | 'gradient'
  | 'retouch'
  | 'pen'
  | 'filter'
  | 'auto-action'
  | 'layer'
  | 'canvas-resize'
  | 'selection'
  | 'ruler'
  | 'animation';

export type LiquifyMode =
  | 'push'
  | 'expand'
  | 'pinch'
  | 'push-left'
  | 'push-right'
  | 'twirl-cw'
  | 'twirl-ccw'
  | 'reconstruct';

export interface LiquifySettings {
  mode: LiquifyMode;
  size: number;
  strength: number;
  hardness: number;
  usePressure: boolean;
  /** @deprecated Legacy flag; superseded by `target` ('visible' when true). */
  multiLayer?: boolean;
  /** Which layers each Liquify stroke warps. Defaults to `'current'`. */
  target?: LiquifyTarget;
}

/** Liquify layer targeting: active layer only, the multi-selected layers, or every visible unlocked layer. */
export type LiquifyTarget = 'current' | 'selected' | 'visible';

export const LIQUIFY_TARGET_OPTIONS: ReadonlyArray<{ value: LiquifyTarget; label: string }> = [
  { value: 'current', label: 'Current Layer' },
  { value: 'selected', label: 'Selected Layers' },
  { value: 'visible', label: 'All Visible Layers' },
];

/** Resolves the effective Liquify target, migrating the legacy `multiLayer` checkbox. */
export function resolveLiquifyTarget(settings: Pick<LiquifySettings, 'target' | 'multiLayer'>): LiquifyTarget {
  if (settings.target === 'current' || settings.target === 'selected' || settings.target === 'visible') {
    return settings.target;
  }
  return settings.multiLayer ? 'visible' : 'current';
}

export type FillMethod =
  | 'refer-all'
  | 'refer-active'
  | 'refer-reference'
  | 'lasso'
  | 'lasso-erase'
  | 'enclose-and-fill'
  | 'paint-unfilled';

export type SmartFillReferMode = 'refer-reference' | 'refer-all' | 'active';
export type SmartFillTargetMode = 'all-enclosed' | 'unfilled-only';

export interface FillSettings {
  method: FillMethod;
  tolerance: number; // 0 - 100
  closeGap?: number; // 0 - 20 px (CSP Close Gap)
  areaScale?: number; // -20 to +20 px (CSP Area Scaling)
  antiAlias?: boolean; // Anti-aliasing edge smoothing & spill guard
  opacity?: number; // 0.01 - 1.0 (Lasso Fill / Smart Fill opacity)
  /** Reference source for Smart Line Fill (Enclose & Fill / Paint Unfilled Area) */
  smartReferMode?: SmartFillReferMode;
  /** Target area filter for Enclose & Fill ('all-enclosed' | 'unfilled-only') */
  encloseTarget?: SmartFillTargetMode;
  /** Close Gap in px for Smart Line Fill (0 - 40, defaults to 10px for sketchy line art) */
  smartCloseGap?: number;
  /** Area Scaling in px for Smart Line Fill (-20 to +20, defaults to +1px) */
  smartAreaScale?: number;
  /** Brush diameter in px for Paint Unfilled Area and the Easy Fill Brush (2 - 300) */
  brushSize?: number;
  /** Easy Fill Brush: hatching up to this many px wide does not stop the fill (0 - 40, 0 = off) */
  easyFillDetail?: number;
}

export const EASY_FILL_DETAIL_HINT =
  'Hatching and texture lines up to this wide do not stop the fill. 0 turns it off';

/** Fill tools that are dragged like a brush, sized by `FillSettings.brushSize`. */
export function usesFillBrush(tool: ToolType, fillSettings?: Pick<FillSettings, 'method'>): boolean {
  return tool === 'easy-fill' || (tool === 'fill' && fillSettings?.method === 'paint-unfilled');
}

export type TateChuYokoMax = 0 | 2 | 3 | 4;

export interface TextSettings {
  text: string;
  fontFamily: string;
  fontSize: number;
  lineSpacing?: number; // lineHeightRatio, default 1.25 (horizontal) / 1.4 (vertical)
  letterSpacing?: number; // extra tracking in px, default 0
  bold: boolean;
  italic: boolean;
  underline?: boolean;
  align: 'left' | 'center' | 'right';
  outline: boolean;
  outlineColor: string;
  outlineWidth: number;
  color: string;
  writingMode?: 'horizontal-tb' | 'vertical-rl';
  /**
   * Tate-chu-yoko (縦中横): the longest run of half-width letters, digits or "!?" that vertical
   * text sets side by side in one character cell. 0 turns it off. Layers saved before this
   * setting existed have no value and keep their stacked look.
   */
  tateChuYoko?: TateChuYokoMax;
  opacity?: number; // 0.05..1, default 1
  maxWidth?: number | null; // optional word-wrap box width in canvas px
  // Shape of this one text, around its top-left corner (see utils/textTransform)
  rotation?: number; // degrees, clockwise
  scaleX?: number; // stretch of the width, default 1
  scaleY?: number; // stretch of the height, default 1
  skewX?: number; // slant in degrees
}

export interface TextLayerData extends TextSettings {
  x: number;
  y: number;
}

export type FrameToolMode = 'create' | 'divide' | 'edit';
export type FrameDivideMode = 'same-folder' | 'split-folders';

export interface FrameSettings {
  mode?: FrameToolMode;
  divideMode?: FrameDivideMode;
  thickness: number; // 1 - 100
  fillBackground: boolean;
  fillColor: string;
  strokeColor?: string;
  gutterVerticalMm?: number;
  gutterHorizontalMm?: number;
}

export type SelectionCombineMode = 'replace' | 'add' | 'subtract' | 'intersect';

export interface WandSettings {
  tolerance: number; // 0 - 255
  contiguous: boolean;
  antiAlias: boolean;
  referMode: 'active' | 'all' | 'reference';
}

export interface Point2D {
  x: number;
  y: number;
}

export type TransformMode = 'affine' | 'perspective' | 'mesh' | 'puppet' | 'cage';

export type PuppetRigidityMode = 'rigid' | 'normal' | 'distort';
export type PuppetMeshDensity = 'coarse' | 'normal' | 'fine';

export interface PuppetPin {
  id: string;
  /** Pin rest position in document coordinates (before puppet deformation) */
  restX: number;
  restY: number;
  /** Pin current deformed position in document coordinates */
  x: number;
  y: number;
  /** Optional joint rotation offset in degrees */
  rotation: number;
  /** Stacking depth priority for overlapping limbs/folds (higher draws on top) */
  depth: number;
}

export interface PuppetMeshData {
  /** Source canvas dimensions the rest mesh was generated for */
  sourceWidth: number;
  sourceHeight: number;
  /** Rest vertex positions in source-local pixel coords */
  restLocalX: Float32Array;
  restLocalY: Float32Array;
  /** Rest vertex positions in document coordinates */
  restWorldX: Float32Array;
  restWorldY: Float32Array;
  /** Normalized source texture UVs */
  uvX: Float32Array;
  uvY: Float32Array;
  /** Triangle vertex index triplets (length = triangleCount * 3) */
  triangles: Uint32Array;
  /** Unique undirected mesh edges as vertex index pairs (length = edgeCount * 2) */
  edges: Uint32Array;
  /** Connected component ID per vertex */
  componentId: Int32Array;
  componentCount: number;
  density: PuppetMeshDensity;
  expansion: number;
}

export interface PuppetWarpState {
  pins: PuppetPin[];
  selectedPinId: string | null;
  rigidity: PuppetRigidityMode;
  density: PuppetMeshDensity;
  expansion: number;
  showMesh: boolean;
  mesh?: PuppetMeshData;
}

export interface CagePoint {
  id: string;
  /** Cage vertex rest position in document coordinates */
  restX: number;
  restY: number;
  /** Cage vertex deformed position in document coordinates */
  x: number;
  y: number;
}

export interface CageTransformState {
  points: CagePoint[];
  closed?: boolean;
  phase: 'edit' | 'define' | 'deform';
  selectedPointId: string | null;
  showMesh?: boolean;
  showCage?: boolean;
}

export interface CanvasSelection {
  type: 'rect' | 'lasso' | 'wand' | 'mask';
  bounds: { x: number; y: number; width: number; height: number };
  polygon?: Array<{ x: number; y: number }>;
  mask?: Uint8Array;
  maskWidth?: number;
  maskHeight?: number;
  svgPath?: string;
  /** True only during live rect/lasso drag before commit to native DX12 GPU marching ants. */
  isDraftPreview?: boolean;
  /** Monotonic version counter mirrored from Rust SparseSelectionMask. */
  nativeVersion?: number;
  floating?: {
    canvas?: HTMLCanvasElement;
    x: number;
    y: number;
    width?: number;
    height?: number;
    origX: number;
    origY: number;
    layerId: string;
    beforeImageData?: ImageData;
    beforeTileSnapshot?: Map<string, TileSnapshotEntry>;
  } | null;
}

export interface TransformSession {
  active: boolean;
  layerId: string;
  nativeGpuActive?: boolean;
  sourceCanvas?: HTMLCanvasElement;
  sourcePixels?: { data: Uint8ClampedArray; width: number; height: number };
  originalSourceCanvas?: HTMLCanvasElement;
  originalSourcePixels?: { data: Uint8ClampedArray; width: number; height: number };
  beforeImageData?: ImageData;
  beforeTileSnapshot?: Map<string, TileSnapshotEntry>;
  bounds: { x: number; y: number; width: number; height: number };
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number; // degrees
  flipH: boolean;
  flipV: boolean;
  isSelection?: boolean;
  mode: TransformMode;
  perspectiveQuad?: [Point2D, Point2D, Point2D, Point2D];
  meshCols?: number;
  meshRows?: number;
  meshPoints?: Point2D[][];
  puppet?: PuppetWarpState;
  cage?: CageTransformState;
  layerIds?: string[];
  layerSourceCanvases?: Map<string, HTMLCanvasElement>;
  layerSourcePixels?: Map<string, { data: Uint8ClampedArray; width: number; height: number }>;
  originalLayerSourceCanvases?: Map<string, HTMLCanvasElement>;
  originalLayerSourcePixels?: Map<string, { data: Uint8ClampedArray; width: number; height: number }>;
  retiredCanvases?: HTMLCanvasElement[];
  layerBeforeImages?: Map<string, ImageData>;
  layerBeforeSnapshots?: Map<string, Map<string, TileSnapshotEntry>>;
}

export const ALL_BLEND_MODES = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'hard-light',
  'soft-light',
  'difference',
  'exclusion',
  'pass-through',
  'linear-burn',
  'add-glow',
  'color-dodge-glow',
  'divide',
  'vivid-light',
  'linear-light',
  'pin-light',
  'hard-mix',
  'subtract',
  'darker-color',
  'lighter-color',
  'hue',
  'saturation',
  'color',
  'luminosity',
] as const;

export type BlendMode = (typeof ALL_BLEND_MODES)[number];

export interface HistoryItemMeta {
  id: string;
  type: HistoryActionType;
  label: string;
  timestamp: number;
  timeFormatted: string;
  thumbnailUrl: string;
  layerId?: string;
  /** True when selectively undone in collaborative mode (kept for redo instead of spliced out). */
  undone?: boolean;
}

export interface DirtyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BezierHandleType = 'corner' | 'smooth' | 'symmetric';

/** Stroke end cap style (shared: web bake + Hybrid PDF outline parity). */
export type VectorCapStyle = 'round' | 'butt' | 'square';
/** Stroke corner join style (shared: web bake + Hybrid PDF outline parity). */
export type VectorJoinStyle = 'round' | 'miter';

// ============================================================================
// Schema v2 — 1:1 mirror of `crates/ink-engine/src/vector/` (Rust SoT)
// ============================================================================

/** Monotonic, never-reused stroke identifier assigned by the Host (`u64` in Rust). */
export type VecNum = number;
/** Transient client-side id while waiting for Host-assigned `VecNum`. */
export type TempId = string;
/** Identifier for grouping / hierarchy (`parentId`). */
export type VectorNodeId = string;

export type VectorTool = 'brush' | 'pencil' | 'eraser' | 'pen';
export type VectorCurveType = 'catmull-rom' | 'bezier';

/** 2D affine matrix `[a, b, c, d, tx, ty]`. */
export type VectorTransform = [number, number, number, number, number, number];

/** World-space axis-aligned bounding box (always stored AFTER applying `transform`). */
export interface VectorBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Per-stroke overrides on top of the referenced `brushId` preset. */
export interface BrushOverrides {
  hardness?: number;
  spacing?: number;
  taperStart?: number;
  taperEnd?: number;
  pressureMin?: number;
  pressureMax?: number;
  stabilization?: number;
  // --- Phase B: width dynamics captured on the stroke (used when `bakedWidths === false`) ---
  /** CSP Starting/Ending taper settings applied to width at evaluation time. */
  taper?: CspTaperSettings;
  /** Whether raw (already calibrated) knot pressure modulates width (default true). */
  usePressure?: boolean;
  /** Minimum size factor at zero pressure (0..1). */
  minSizeFactor?: number;
  /** Pressure gamma sensitivity (provenance; already applied before pressure is stored). */
  pressureCurveGamma?: number;
  /** Per-pen light-pressure activation threshold / deadzone (0..0.95). */
  pressureInputMin?: number;
  /** Per-pen full-pressure saturation ceiling (0.05..1). */
  pressureInputMax?: number;
  /** Per-pen pressure curve control points `[[x, y], ...]`. */
  pressureCurve?: [number, number][];
  /** Bypass the global pressure curve and use the pen's own sensitivity. */
  ignoreGlobalPressureCurve?: boolean;
  extra?: unknown;
}

/** Single control/sample point along a vector stroke. */
export interface VectorKnot {
  x: number;
  y: number;
  pressure?: number;
  velocity?: number;
  width?: number;
  timestamp?: number;
  angle?: number;
  handleIn?: Point2D;
  handleOut?: Point2D;
  handleType?: BezierHandleType;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
}

/** Schema v2 typed vector stroke (hard-delete via `VectorOp.Delete` snapshot, no `deleted` flag). */
export interface VectorStroke {
  vecNum: VecNum;
  layerId: string;
  parentId?: VectorNodeId;
  name?: string;
  visible: boolean;
  locked: boolean;
  tool: VectorTool;
  curveType: VectorCurveType;
  closed: boolean;
  color: string;
  fillColor?: string;
  baseWidth: number;
  opacity: number;
  capStyle: VectorCapStyle;
  joinStyle: VectorJoinStyle;
  miterLimit?: number;
  /** Canvas zoom at draw time (used to scale simplification tolerance). */
  drawZoom?: number;
  brushId?: string;
  /** Phase C: content hash of the brush snapshot in `.ink` `brushes.json` (canonical SHA-256). */
  brushHash?: string;
  /** Phase C: content hash of a binary asset in `assets/<sha256>.bin` (tip/paper/image). */
  assetHash?: string;
  /** Phase C: content hash of a write-time selection mask in `masks/<sha256>.bin`. */
  activeMaskHash?: string;
  brushOverrides?: BrushOverrides;
  seed?: number;
  /**
   * Width storage mode. `true` (or missing) = legacy/Pen/SVG strokes whose
   * `knot.width` is authoritative. `false` = new stylus strokes whose width is
   * derived non-destructively from raw calibrated `knot.pressure` + `brushOverrides`
   * pressure/taper settings (see `evaluateStrokeWidths`).
   */
  bakedWidths?: boolean;
  knots: VectorKnot[];
  transform: VectorTransform;
  bounds: VectorBounds;
  rev: number;
}

/** Partial style/metadata patch (`undefined` = omitted/unchanged, `null` = explicitly cleared). */
export interface VectorStrokePatch {
  name?: string | null;
  parentId?: VectorNodeId | null;
  visible?: boolean;
  locked?: boolean;
  color?: string;
  fillColor?: string | null;
  baseWidth?: number;
  opacity?: number;
  capStyle?: VectorCapStyle;
  joinStyle?: VectorJoinStyle;
  miterLimit?: number | null;
  brushId?: string | null;
  brushOverrides?: BrushOverrides | null;
}

export interface VectorOrderMove {
  vecNum: VecNum;
  fromIndex: number;
  toIndex: number;
}

/** Append-only op-log entry matching Rust `VectorOp` (`op` kebab-case, fields camelCase). */
export type VectorOp =
  | { op: 'add'; vecNum: VecNum; orderIndex: number; snapshot: VectorStroke }
  | {
      op: 'patch';
      vecNum: VecNum;
      before: VectorStrokePatch;
      after: VectorStrokePatch;
      prevRev: number;
      nextRev: number;
    }
  | {
      op: 'transform';
      vecNum: VecNum;
      before: VectorTransform;
      after: VectorTransform;
      prevRev: number;
      nextRev: number;
    }
  | {
      op: 'geometry';
      vecNum: VecNum;
      beforeKnots: VectorKnot[];
      afterKnots: VectorKnot[];
      beforeClosed: boolean;
      afterClosed: boolean;
      beforeBounds: VectorBounds;
      afterBounds: VectorBounds;
      prevRev: number;
      nextRev: number;
    }
  | { op: 'reorder'; moves: VectorOrderMove[] }
  | { op: 'delete'; vecNum: VecNum; orderIndex: number; snapshot: VectorStroke }
  | {
      op: 'set-layer-brush';
      beforeHash?: string | null;
      afterHash?: string | null;
      beforeDefaults?: StrokeDefaultDynamics | null;
      afterDefaults?: StrokeDefaultDynamics | null;
    };

/** Layer-wide brush width defaults (mirrors Rust `StrokeDefaultDynamics`). */
export interface StrokeDefaultDynamics {
  usePressure?: boolean | null;
  minSizeFactor?: number | null;
  pressureCurve?: [number, number][] | null;
  taper?: CspTaperSettings | null;
}

/** Serialized wire representation of `crates/ink-engine/src/vector::VectorLayerState`. */
export interface VectorLayerState {
  nextVecNum: VecNum;
  strokes: Record<string, VectorStroke>;
  order: VecNum[];
  history: VectorOp[];
  /** Phase C: content hash of the layer-level active brush snapshot (persists across save/reload). */
  layerBrushHash?: string;
}

export type PenToolMode = 'draw' | 'edit';

export interface PenToolSettings {
  mode: PenToolMode;
  strokeWidth: number;
  opacity: number;
  strokeEnabled: boolean;
  fillEnabled: boolean;
  fillColorMode: 'primary' | 'secondary' | 'custom';
  customFillColor: string;
  rubberBandPreview: boolean;
}

export interface PenPathSession {
  editingStrokeId: string | null;
  knots: VectorKnot[];
  closed: boolean;
  selectedAnchorIndex: number | null;
  hoverPoint: Point2D | null;
}

export interface ComicFrame {
  id: string;
  layerId: string;
  polygon: Array<{ x: number; y: number }>;
  borderWidth: number;
  gutterVertical: number;
  gutterHorizontal: number;
  clipChildren: boolean;
  fillBackground?: boolean;
  fillColor?: string;
  strokeColor?: string;
}

export interface TileDelta {
  key: string; // layerId:tileX:tileY
  format: 'monochrome-1bit' | 'grayscale-8bit' | 'color-32bit';
  beforeData?: Uint8Array | null;
  afterData?: Uint8Array | null;
  /** Remote mutation epoch of this tile at the moment the local delta was captured. */
  remoteEpoch?: number;
}

export interface LayerTreeDeltaUpdate {
  layerId: string;
  beforeComicFrames?: ComicFrame[];
  afterComicFrames?: ComicFrame[];
}

export interface LayerTreeDelta {
  addedLayers?: LayerItem[];
  insertBeforeLayerId?: string | null;
  insertIndex?: number;
  updatedLayers?: LayerTreeDeltaUpdate[];
  /** Full layer list snapshots before/after for general layer tree mutations (add, delete, reorder, merge, properties, masks, etc.). */
  beforeLayers?: LayerItem[];
  afterLayers?: LayerItem[];
  /** Optional key to coalesce rapid continuous slider edits (e.g. opacity, tone frequency) into a single undo step. */
  coalesceKey?: string;
  beforeActiveLayerId?: string;
  afterActiveLayerId?: string;
}

export interface DocumentStateDelta {
  beforeDimensions?: CanvasDimensions;
  afterDimensions?: CanvasDimensions;
  beforePerspectiveRuler?: PerspectiveRuler | null;
  afterPerspectiveRuler?: PerspectiveRuler | null;
  beforeStraightRuler?: StraightRuler | null;
  afterStraightRuler?: StraightRuler | null;
  beforeAnimationTimeline?: AnimationTimeline | null;
  afterAnimationTimeline?: AnimationTimeline | null;
  beforeSelection?: CanvasSelection | null;
  afterSelection?: CanvasSelection | null;
  beforeCanvasTexture?: CanvasTextureSettings | null;
  afterCanvasTexture?: CanvasTextureSettings | null;
  /** Optional key to coalesce rapid continuous drags (e.g. ruler handle drag, animation slider). */
  coalesceKey?: string;
}

export interface HistoryItem extends HistoryItemMeta {
  imageData?: ImageData;
  beforeImageData?: ImageData | null;
  afterImageData?: ImageData | null;
  layerId?: string;
  dirtyRect?: DirtyRect;
  // Tile-delta history support (drastically reduces undo memory at 600 DPI)
  tileDeltas?: TileDelta[];
  vectorStrokesDelta?: {
    before: VectorStroke[];
    after: VectorStroke[];
  };
  layerTreeDelta?: LayerTreeDelta;
  documentStateDelta?: DocumentStateDelta;
  peerId?: string | number;
  strokeId?: string;
  isMaskEdit?: boolean;
  /** Collaborative selective undo tombstone: true when undone and available for collaborative redo. */
  undone?: boolean;
  /** Per-tile remote mutation epochs recorded when this step was captured (survives LRU offload). */
  tileRemoteEpochs?: Record<string, number>;
}

export type ExpressionColor = 'color' | 'gray' | 'monochrome';

export type FilterType =
  | 'gaussian-blur'
  | 'motion-blur'
  | 'unsharp-mask'
  | 'film-grain'
  | 'sharpen'
  | 'hsl-adjust'
  | 'desaturate'
  | 'auto-contrast'
  | 'color-to-alpha'
  | 'halftone'
  | 'oil-paint'
  | 'pixelize'
  | 'reduce-colors'
  | 'edge-detect'
  | 'emboss'
  | 'tone-curve'
  | 'gradient-map'
  | 'color-balance';

export interface ToneCurvePoints {
  rgb: [number, number][];
  r: [number, number][];
  g: [number, number][];
  b: [number, number][];
}

export interface GradientStop {
  position: number; // 0.0 to 1.0
  color: string;    // hex color (#rrggbb)
}

export interface CurvesAdjustmentData {
  type: 'curves';
  curves: ToneCurvePoints;
}

export interface GradientMapAdjustmentData {
  type: 'gradient-map';
  stops: GradientStop[];
  interpolation?: 'linear' | 'smooth';
}

export interface LevelsAdjustmentData {
  type: 'levels';
  blackPoint: number; // 0 to 253
  gamma: number;      // 0.1 to 9.99
  whitePoint: number; // 2 to 255
  outputMin?: number; // 0 to 255
  outputMax?: number; // 0 to 255
  channel?: 'rgb' | 'r' | 'g' | 'b';
}

export interface ColorBalanceAdjustmentData {
  type: 'color-balance';
  shadows: [number, number, number];    // Cyan-Red, Magenta-Green, Yellow-Blue (-100 to 100)
  midtones: [number, number, number];   // Cyan-Red, Magenta-Green, Yellow-Blue (-100 to 100)
  highlights: [number, number, number]; // Cyan-Red, Magenta-Green, Yellow-Blue (-100 to 100)
  preserveLuminosity?: boolean;
}

export interface BrightnessContrastAdjustmentData {
  type: 'brightness-contrast';
  brightness: number; // -100 to 100
  contrast: number;   // -100 to 100
}

export interface HueSaturationAdjustmentData {
  type: 'hue-saturation';
  hue: number;        // -180 to 180
  saturation: number; // -100 to 100
  luminosity: number; // -100 to 100
}

export interface PosterizationAdjustmentData {
  type: 'posterization';
  levels: number; // 2 to 32
}

export interface BinarizationAdjustmentData {
  type: 'binarization';
  threshold: number; // 0 to 255
}

export interface ReverseGradientAdjustmentData {
  type: 'reverse-gradient';
}

/** Corrections that are set with plain sliders, or have no settings at all. */
export type SliderAdjustmentData =
  | BrightnessContrastAdjustmentData
  | HueSaturationAdjustmentData
  | PosterizationAdjustmentData
  | BinarizationAdjustmentData
  | ReverseGradientAdjustmentData;

export type AdjustmentLayerData =
  | CurvesAdjustmentData
  | GradientMapAdjustmentData
  | LevelsAdjustmentData
  | ColorBalanceAdjustmentData
  | SliderAdjustmentData;

export type AdjustmentType = AdjustmentLayerData['type'];

export interface LayerStyleStroke {
  enabled: boolean;
  size: number;
  color: string;
  position: 'outside' | 'inside' | 'center';
  opacity: number;
}

export interface LayerStyleDropShadow {
  enabled: boolean;
  color: string;
  opacity: number;
  angle: number; // degrees
  distance: number;
  blur: number;
  spread: number;
}

export interface LayerStyleOuterGlow {
  enabled: boolean;
  color: string;
  opacity: number;
  blur: number;
  spread: number;
}

export interface LayerStyles {
  stroke?: LayerStyleStroke;
  dropShadow?: LayerStyleDropShadow;
  outerGlow?: LayerStyleOuterGlow;
}

/** Screentone dot shapes (Clip Studio Paint EX set + Euclidean + texture). */
export type ToneDotShape =
  | 'circle'
  | 'euclidean'
  | 'line'
  | 'diamond'
  | 'square'
  | 'cross'
  | 'ellipse'
  | 'noise'
  | 'sugar-plum'
  | 'asterisk'
  | 'star'
  | 'carrot'
  | 'cherry-round'
  | 'cherry-mid'
  | 'cherry-thin'
  | 'flower-round'
  | 'flower-mid'
  | 'flower-thin'
  | 'clover-round'
  | 'clover-thin'
  | 'ninja-star'
  | 'gem'
  | 'heart'
  | 'clubs'
  | 'spades'
  | 'texture';

/** Where the density of a tone comes from: a fixed number or the paint of the layer. */
export type ToneDensityType = 'specified' | 'image';

/** Editable screentone parameters of a layer beyond on/off (used by the tone settings UI). */
export type ToneLayerSettings = Pick<
  LayerItem,
  | 'toneFrequency'
  | 'toneAngle'
  | 'toneDotShape'
  | 'toneDensity'
  | 'toneDensityType'
  | 'toneNoiseSize'
  | 'toneNoiseFactor'
  | 'toneOffsetX'
  | 'toneOffsetY'
  | 'toneTextureId'
  | 'toneTextureScale'
  | 'toneTextureMix'
  | 'toneTextureInvert'
  | 'toneReflectOpacity'
  | 'toneWhite'
  | 'tonePosterize'
>;

/** `[from, drawn]` in percent: paint at least `from` dark is drawn with a density of `drawn`. */
export type TonePosterizeStep = [from: number, drawn: number];

export type LayerColorLabel =
  | 'none'
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'cyan'
  | 'blue'
  | 'purple'
  | 'gray';

export type LayerType =
  | 'raster'
  | 'folder'
  | 'frame-folder'
  | 'vector'
  | 'frame'
  | 'adjustment'
  | 'text'
  /**
   * TASK-214 — metadata-only layer referencing a page of an ingested PDF
   * (`manifest.sources[]`). Mirrors the engine's `LayerType::PdfLinked`
   * (kebab-case wire form). Has no tiles of its own (`has_tiles() == false`)
   * and is NOT directly drawable — the LayerCapability mismatch guard on the
   * engine side and `isDirectlyDrawableLayer()` on this side agree.
   */
  | 'pdf-linked'
  /** D3.2 — metadata-only playable media layer (HTML widget / GIF / vector anim / 3D scene). */
  | 'media';

/** D3.2: Placement bounds for a media node in document coordinates. */
export interface MediaBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg?: number;
}

/** D3.2: Playback loop mode for animated media. */
export type MediaLoopMode = 'loop' | 'once' | 'ping_pong';

/** D3.2: Discriminated payload for a playable media node. */
export type MediaPayload =
  | { kind: 'html'; entryAssetHash: string; sandboxFlags?: string[]; initialState?: Record<string, unknown> | null }
  | { kind: 'gif'; assetHash: string; loopMode?: MediaLoopMode; fpsOverride?: number | null }
  | { kind: 'vector_anim'; dslAssetHash?: string | null; inlineDsl?: string | null; targetLayerId?: string | null; durationMs?: number; fps?: number }
  | { kind: 'scene_3d'; sceneAssetHash: string; cameraState?: Record<string, unknown>; lightingState?: Record<string, unknown> | null };

/** D3.2: A playable media node attached to a layer. */
export interface PlayableMediaNode {
  id: string;
  layerId: string;
  bounds: MediaBounds;
  posterAssetHash?: string | null;
  payload: MediaPayload;
  visible?: boolean;
  locked?: boolean;
  opacity?: number;
  rev: number;
  extra?: Record<string, unknown> | null;
}

// ---- TASK-214 Slice 3: `.noteink` (noteink-v1) shared contract mirror ----
//
// These frontend types mirror the shared contract from
// docs/njn/tasks/TASK-214/DESIGN.md (Rev. 2) §2.2 / §3.1 as implemented by
// the ink-engine slices: `LayerNodeMeta` / `PdfLinkedMeta` / `NoteinkManifest`
// serialize with `rename_all = "camelCase"`, so the wire keys are camelCase
// (`pdfLinked`, `sourceId`, `pageIndex`, `cropRect`, `blendMode`, `renderBg`,
// `pageCount`) except the fields the engine pins to snake_case explicitly
// (`schema_version`, `embed_mode`). `LayerType` uses the kebab-case wire form
// (`'pdf-linked'`). Once Slice 1 lands, serialization wiring is a straight
// pass-through.

/** Page template for non-PDF notebook pages (`manifest.pages[].template`). */
export type NoteinkPageTemplate = 'blank' | 'grid' | 'ruled' | 'dot';

/** `renderBg` semantics of a `PdfLinked` layer. */
export type PdfLinkedRenderBg = 'transparent' | 'opaque';

/**
 * Metadata of a `pdf-linked` layer — mirrors the engine's nested
 * `PdfLinkedMeta` (DESIGN.md §2.2). Stored on `LayerItem.pdfLinked`.
 */
export interface PdfLinkedMeta {
  /** References `NoteinkSourceMeta.id` in `manifest.sources[]`. */
  sourceId: string;
  /** Which PDF page this layer shows (0-based). */
  pageIndex: number;
  /** `null`/absent = full page; otherwise `[x, y, w, h]` in PDF points. */
  cropRect?: [number, number, number, number] | null;
  /** `[a, b, c, d, e, f]` affine matrix (scale/rotate/translate). */
  transform?: [number, number, number, number, number, number] | null;
  /** Layer opacity 0.0–1.0 (defaults to the layer opacity when absent). */
  opacity?: number;
  /** Reuses the existing `BlendMode` enum; defaults to 'normal'. */
  blendMode?: BlendMode;
  /** `'transparent'` = overlay only; `null`/`'opaque'` = render the PDF page as background. */
  renderBg?: PdfLinkedRenderBg | null;
}

/** One `manifest.pages[]` entry of a `.noteink` document (DESIGN.md §3.1). */
export interface NoteinkPageMeta {
  id: string;
  dimensions: { width: number; height: number; dpi?: number };
  /** Relative path of the per-page vector strokes JSON, e.g. `layers/p1.json`. */
  ink: string;
  /** Optional page template for non-PDF pages: blank | grid | ruled | dot. */
  template?: NoteinkPageTemplate;
}

/** One `manifest.sources[]` entry — an ingested external file (DESIGN.md §3.1). */
export interface NoteinkSourceMeta {
  id: string;
  kind: 'pdf';
  /** Relative ZIP path, e.g. `sources/pdf/src-abc.pdf` (stored with STORE). */
  path: string;
  /** Hex sha256 of the ingested bytes (recorded at ingest time). */
  sha256?: string;
  pageCount?: number;
  title?: string;
  /** Default 'full'; future: 'subset' | 'external'. */
  embed_mode?: 'full' | 'subset' | 'external';
}

/** Container format of the document being saved (DESIGN.md §1.2). */
export type DocumentContainerFormat = 'ink-v2' | 'noteink-v1';

/**
 * Frontend notebook model for a multi-page document. Multi-page is a
 * frontend/storage concern — the engine always operates on one page at a
 * time (DESIGN.md §1.1), so this meta travels with the document tab and the
 * active page index selects which page the engine currently shows.
 */
export interface NotebookDocumentMeta {
  format: 'noteink-v1';
  schema_version: 1;
  name: string;
  pages: NoteinkPageMeta[];
  sources: NoteinkSourceMeta[];
  /** Index into `pages` the engine currently operates on. */
  activePageIndex: number;
  /** True when this notebook started as a `.ink` (ink-v2) document and the
   *  user explicitly accepted the one-way upgrade (DESIGN.md §1.2). */
  upgradedFromInk?: boolean;
}

/** Selection made by the optional "Start from PDF" picker in the New Canvas dialog. */
export interface NewCanvasPdfSourceSelection {
  name: string;
  sizeBytes: number;
  /** Held for the chunked `File.slice` ingest (TASK-214 Slice 2 / Agent 2 wiring). */
  file?: File;
}

export interface LayerItem {
  id: string;
  name: string;
  type: LayerType;
  visible: boolean;
  opacity: number; // 0.0 to 1.0
  blendMode: BlendMode;
  locked: boolean;
  alphaLocked?: boolean; // Lock Transparent Pixels
  clipped?: boolean; // Clip to Layer Below (Clipping Mask)
  collapsed?: boolean;
  parentId: string | null; // null for root, or folder id
  thumbnailUrl?: string; // live layer thumbnail data URL
  isReference?: boolean; // Clip Studio Paint Reference Layer toggle
  /** Organizational color tag label displayed in the Layers panel (distinct from layerColor tint effect). */
  colorLabel?: LayerColorLabel;
  /** Solid background fill color (normalized #rrggbb or 'transparent') for the Background layer. */
  backgroundColor?: string;
  // Screentone (CSP Tone Effect)
  isToneLayer?: boolean; // True for dedicated screentone fill layers with flat editable density; false/undefined for regular layers whose tone adapts to image tones
  toneEnabled?: boolean;
  toneFrequency?: number; // Lines / LPI (5 to 85 in the panel, default: 60)
  toneAngle?: number; // Clockwise angle in degrees (0 to 359, default: 45)
  toneDotShape?: ToneDotShape; // Default: circle
  toneDensity?: number; // Density percentage (1 to 100, default: 40; editable on dedicated tone layers)
  toneDensityType?: ToneDensityType; // 'specified' (dedicated tone layer) or 'image' (existing layer tones)
  /** Noise shape: grain size in document pixels (0.5 to 32, default 2). */
  toneNoiseSize?: number;
  /** Noise shape: clumping factor 0 (fine) to 100 (blotchy), default 30. */
  toneNoiseFactor?: number;
  /** Tone pattern position offset in document pixels. */
  toneOffsetX?: number;
  toneOffsetY?: number;
  /**
   * Texture for `texture` shape / dot roughening: `paper:<id>`, `tone:<id>` (built-in) or
   * `user:<hash>` (imported, see toneTextureLibrary).
   */
  toneTextureId?: string;
  /** Texture scale in percent (10 to 800, default 100). */
  toneTextureScale?: number;
  /** Roughen dot edges with the texture, 0 to 100 (non-texture shapes only). */
  toneTextureMix?: number;
  toneTextureInvert?: boolean;
  /** CSP "Reflect layer opacity" (default true). */
  toneReflectOpacity?: boolean;
  /** White between the dots where the layer has light paint (default false). */
  toneWhite?: boolean;
  /** CSP "Posterization", empty or missing for off. Only for the density of the image. */
  tonePosterize?: TonePosterizeStep[];
  // Clip Studio Paint Style Layer Color (Tint Effect)
  layerColorEnabled?: boolean;
  layerColor?: string; // Primary tint color (default: '#1c73c2')
  layerSubColor?: string; // Sub color (default: '#ffffff')
  // Clip Studio Paint Style Expression Color
  expressionColor?: ExpressionColor; // 'color' | 'gray' | 'monochrome'
  monoThreshold?: number; // 1 to 255 (default: 128)
  monoExpressBlack?: boolean; // Express black in monochrome (default: true)
  monoExpressWhite?: boolean; // Express white in monochrome (default: true)
  // Non-destructive Layer Mask
  hasMask?: boolean;
  maskCanvas?: HTMLCanvasElement;
  maskVersion?: number;
  maskEnabled?: boolean;
  maskLinked?: boolean;
  maskThumbnailUrl?: string;
  // Non-destructive Adjustment Layer
  adjustmentData?: AdjustmentLayerData;
  // Non-destructive Layer Styles (Stroke, Drop Shadow, Outer Glow)
  styles?: LayerStyles;
  // Vector Layer Data
  vectorStrokes?: VectorStroke[];
  /**
   * TASK-214 — `PdfLinked` metadata; present (and required) when
   * `type === 'pdf-linked'`. Mirrors the engine's nested `PdfLinkedMeta`.
   */
  pdfLinked?: PdfLinkedMeta | null;
  // Comic Frame Data (for 'frame-folder' and legacy 'frame')
  comicFrames?: ComicFrame[];
  // Non-destructive Text Layer Data
  textData?: TextLayerData;
  // Collaborative Layer Ownership & Owner-Locking
  ownerPeerId?: string | number;
  ownerPeerName?: string;
  reservedByPeerId?: string | number;
  reservedByPeerName?: string;
  /** D3.2 — playable media node; present when `type === 'media'`. */
  mediaNode?: PlayableMediaNode;
}

export function isFolderLikeLayer(layer: Pick<LayerItem, 'type'> | null | undefined): boolean {
  return layer?.type === 'folder' || layer?.type === 'frame-folder';
}

/**
 * Returns true if the layer is a dedicated Screen Tone layer (flat tone sheet
 * whose density is directly editable, like Clip Studio Paint's Tone layer).
 * Regular layers with the Screentone effect enabled return false so their
 * halftone dots adapt to the layer's own brightness and opacity tones.
 */
export function isDedicatedToneLayer(
  layer: Pick<LayerItem, 'isToneLayer' | 'toneDensityType'> | null | undefined
): boolean {
  if (!layer) return false;
  if (typeof layer.isToneLayer === 'boolean') return layer.isToneLayer;
  return layer.toneDensityType === 'specified';
}

/**
 * Resolves the effective screentone density mode for rendering:
 * dedicated tone layers use their specified flat density, while existing
 * layers adapt dynamically to their image luminance and alpha.
 */
export function resolveToneDensityType(
  layer: Pick<LayerItem, 'isToneLayer' | 'toneDensityType'> | null | undefined
): ToneDensityType {
  return isDedicatedToneLayer(layer) ? 'specified' : 'image';
}

export function hasTileBackedLayer(layer: Pick<LayerItem, 'type'> | null | undefined): boolean {
  return (
    layer?.type === 'raster' ||
    layer?.type === 'vector' ||
    layer?.type === 'frame' ||
    layer?.type === 'text'
  );
}

/** TASK-214 — true when the layer is a `pdf-linked` (PdfLinked) layer. */
export function isPdfLinkedLayer(
  layer: Pick<LayerItem, 'type'> | null | undefined
): boolean {
  return layer?.type === 'pdf-linked';
}

/**
 * TASK-214 — frontend mirror of the engine's LayerCapability mismatch guard:
 * only raster layers accept direct paint input. `pdf-linked` layers are
 * metadata-only (no tiles, `has_tiles() == false`) and must never receive
 * strokes directly — ink goes on a raster layer above/below them instead.
 */
export function isDirectlyDrawableLayer(
  layer: Pick<LayerItem, 'type' | 'locked'> | null | undefined
): boolean {
  return layer?.type === 'raster' && layer.locked !== true;
}

/** TASK-214 — true when any layer in the list references a PDF source. */
export function hasPdfLinkedLayers(layers: ReadonlyArray<Pick<LayerItem, 'type'>> | null | undefined): boolean {
  return Array.isArray(layers) && layers.some((l) => l?.type === 'pdf-linked');
}

/** TASK-214 — resolves a layer's PdfLinked meta (null for non-pdf-linked layers). */
export function getPdfLinkedMeta(layer: Pick<LayerItem, 'type' | 'pdfLinked'> | null | undefined): PdfLinkedMeta | null {
  if (!layer || layer.type !== 'pdf-linked' || !layer.pdfLinked) return null;
  return layer.pdfLinked;
}

/**
 * Vector layer that has pixels but no strokes, such as a speech balloon from a Clip Studio file.
 * Drawing strokes on it would replace its pixels.
 */
export function isPixelOnlyVectorLayer(
  layer: Pick<LayerItem, 'type' | 'vectorStrokes'> | null | undefined
): boolean {
  return layer?.type === 'vector' && layer.vectorStrokes == null;
}

export type Layer = LayerItem;

export interface LTConversionSettings {
  lineWidth: number; // 1 to 5 px (edge detection stroke width)
  lineThreshold: number; // 0.05 to 0.8 (Sobel edge sensitivity)
  toneCount: number; // 1 to 4 tone layers
  folderName: string; // Target output folder name, e.g. "3D Extraction [Model Name]"
  toneFrequencies?: number[];
  toneDensities?: number[];
  toneAngles?: number[];
  antiAliasing?: boolean;
}

export interface CanvasDimensions {
  width: number;
  height: number;
  dpi?: number;
}

export interface MenuItem {
  id: string;
  label: string;
  shortcut?: string;
  icon?: ReactNode;
  href?: string;
  disabled?: boolean;
  danger?: boolean;
  divider?: boolean;
  checked?: boolean;
  onClick?: () => void;
  submenu?: MenuItem[];
}

export interface MenuSection {
  id: string;
  label: string;
  items: MenuItem[];
}

export type CanvasColorMode = 'color' | 'grayscale' | 'monochrome';

export interface NewCanvasOptions {
  name: string;
  width: number;
  height: number;
  dpi: number;
  aspectRatioPreset: string;
  aspectRatioX: number;
  aspectRatioY: number;
  lockAspectRatio: boolean;
  backgroundColor: string;
  colorMode: CanvasColorMode;
  defaultFrequency?: number;
  canvasTexture?: CanvasTextureSettings | null;
  /**
   * TASK-214 — document mode. Absent/'canvas' keeps the legacy single-canvas
   * path byte-identical (Invariant 1: 1-click New Blank Note stays primary);
   * 'notebook' creates a multi-page `.noteink` notebook instead.
   */
  mode?: 'canvas' | 'notebook';
  /** Notebook page template for non-PDF pages (Blank / Grid / Ruled / Dot). */
  pageTemplate?: NoteinkPageTemplate;
  /** Optional "Start from PDF" selection from the New Canvas dialog. */
  pdfSource?: NewCanvasPdfSourceSelection | null;
}

export type TimelapseCaptureArea = 'artwork' | 'canvas-view' | 'app-window';
export type TimelapseCaptureResolution = '720p' | '1080p' | '2k' | '4k';
export type TimelapseExportResolution = '720p' | '1080p' | '2k' | '4k';
export type TimelapseExportAspectRatio = 'original' | '16:9' | '9:16' | '1:1' | '4:5';
export type TimelapseQualityPreset = 'standard' | 'high' | 'ultra' | 'lossless';

export interface InkTimelapseFrameMetadata {
  index: number;
  path: string;
  timestamp: number;
  width: number;
  height: number;
  mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  bytes: number;
  captureArea?: TimelapseCaptureArea;
}

export interface InkTimelapseFrameData {
  index: number;
  timestamp: number;
  width: number;
  height: number;
  mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  bytes: Uint8Array;
  captureArea?: TimelapseCaptureArea;
}

export interface InkTimelapseMetadata {
  /** Stable local recording ID linking this document to external persistent time-lapse storage (not stored in .ink). */
  recordingId?: string;
  /** 'external' = stored outside .ink in app local storage; 'embedded' = legacy archive frames. */
  storageMode?: 'external' | 'embedded';
  enabled: boolean;
  frameCount: number;
  nextIndex?: number;
  captureArea?: TimelapseCaptureArea;
  captureResolution?: TimelapseCaptureResolution;
  fps?: number;
  resolution?: TimelapseExportResolution;
  aspectRatio?: TimelapseExportAspectRatio;
  quality?: TimelapseQualityPreset;
  /** Legacy embedded frame descriptors (only present in older .ink archives). */
  frames?: InkTimelapseFrameMetadata[];
}

export interface LoadedDocument {
  id?: string;
  name: string;
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  layers: LayerItem[];
  perspectiveRuler?: PerspectiveRuler | null;
  animationTimeline?: AnimationTimeline | null;
  timelapse?: InkTimelapseMetadata | null;
  timelapseFrames?: InkTimelapseFrameData[];
  canvasTexture?: CanvasTextureSettings | null;
  previewDataUrl?: string;
  /** Persisted active work time in milliseconds (restored from .ink, .sora, .psd/.psb). */
  workTimeMs?: number;
  /** TASK-214 — notebook model restored from a `.noteink` (noteink-v1) document. */
  notebook?: NotebookDocumentMeta | null;
  /** Visible Clip Studio correction layers that the import left out. */
  skippedCorrectionLayers?: number;
}

export type CmykStandard = 'japan-color-2001' | 'us-web-coated-swop' | 'iso-coated-v2';

export interface SoftProofSettings {
  enabled: boolean;
  standard: CmykStandard;
  gamutWarning: boolean;
  gamutWarningColor: string; // e.g. '#7f7f7f' or neon green
}

export const DEFAULT_SOFT_PROOF_SETTINGS: SoftProofSettings = {
  enabled: false,
  standard: 'us-web-coated-swop',
  gamutWarning: false,
  gamutWarningColor: '#7f7f7f',
};




