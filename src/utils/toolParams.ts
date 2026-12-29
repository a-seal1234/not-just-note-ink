import type {
  FillMethod,
  LiquifyMode,
  RetouchMode,
  SelectionCombineMode,
  ShapeKind,
  WandSettings,
} from '../types/editor';

/**
 * Ranges, defaults and option lists of tool settings, shared by the Tool Options Bar and the
 * Tool Property panel. Both edit the same store values, so neither may define its own limits.
 */
export interface ToolSliderSpec {
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  unit?: string;
  variant?: 'default' | 'opacity' | 'size';
  logarithmic?: boolean;
}

const OPACITY: ToolSliderSpec = {
  min: 1,
  max: 100,
  step: 1,
  defaultValue: 100,
  unit: '%',
  variant: 'opacity',
};

export const TOOL_SLIDERS = {
  /** Also the size of Selection Pen / Selection Eraser, which draw with `brushSettings.size`. */
  brushSize: { min: 0.5, max: 1000, step: 0.5, defaultValue: 12, unit: 'px', variant: 'size', logarithmic: true },
  brushOpacity: OPACITY,
  brushFlow: { ...OPACITY, defaultValue: 85 },
  stabilization: { min: 0, max: 50, step: 1, defaultValue: 0 },

  fillBrushSize: { min: 2, max: 300, step: 1, defaultValue: 24, unit: 'px', variant: 'size', logarithmic: true },
  fillOpacity: OPACITY,
  fillTolerance: { min: 0, max: 100, step: 1, defaultValue: 32 },
  closeGap: { min: 0, max: 20, step: 1, defaultValue: 0, unit: 'px' },
  smartCloseGap: { min: 0, max: 40, step: 1, defaultValue: 10, unit: 'px' },
  areaScale: { min: -20, max: 20, step: 1, defaultValue: 0, unit: 'px' },
  smartAreaScale: { min: -20, max: 20, step: 1, defaultValue: 1, unit: 'px' },
  easyFillDetail: { min: 0, max: 40, step: 1, defaultValue: 8, unit: 'px' },

  wandTolerance: { min: 0, max: 255, step: 1, defaultValue: 32 },

  gradientOpacity: OPACITY,

  fontSize: { min: 6, max: 400, step: 1, defaultValue: 36, unit: 'px', variant: 'size' },
  lineSpacing: { min: 0.7, max: 3, step: 0.05, defaultValue: 1.25 },
  letterSpacing: { min: -10, max: 40, step: 0.5, defaultValue: 0, unit: 'px' },
  textOutlineWidth: { min: 1, max: 24, step: 1, defaultValue: 3, unit: 'px', variant: 'size' },

  shapeStrokeWidth: { min: 1, max: 120, step: 1, defaultValue: 4, unit: 'px', variant: 'size' },
  shapeOpacity: OPACITY,
  penStrokeWidth: { min: 1, max: 100, step: 1, defaultValue: 4, unit: 'px', variant: 'size' },
  penOpacity: OPACITY,

  liquifySize: { min: 4, max: 500, step: 1, defaultValue: 80, unit: 'px', variant: 'size', logarithmic: true },
  liquifyStrength: { min: 1, max: 100, step: 1, defaultValue: 50, unit: '%' },
  liquifyHardness: { min: 0, max: 100, step: 1, defaultValue: 50, unit: '%' },

  retouchSize: { min: 2, max: 300, step: 1, defaultValue: 40, unit: 'px', variant: 'size', logarithmic: true },
  retouchStrength: { min: 1, max: 100, step: 1, defaultValue: 50, unit: '%' },
  retouchHardness: { min: 0, max: 100, step: 1, defaultValue: 45, unit: '%' },

  frameThickness: { min: 1, max: 100, step: 1, defaultValue: 4, unit: 'px', variant: 'size' },
} satisfies Record<string, ToolSliderSpec>;

export function formatBrushSize(size: number): string {
  return `${size < 10 ? size.toFixed(1) : Math.round(size)}px`;
}

type Option<T extends string> = { value: T; label: string };

export const WAND_REFER_OPTIONS: ReadonlyArray<Option<WandSettings['referMode']>> = [
  { value: 'active', label: 'Active' },
  { value: 'all', label: 'All' },
  { value: 'reference', label: 'Ref' },
];

export const SELECTION_MODE_OPTIONS: ReadonlyArray<{
  value: SelectionCombineMode;
  tooltip: string;
}> = [
  { value: 'replace', tooltip: 'New selection' },
  { value: 'add', tooltip: 'Add to selection' },
  { value: 'subtract', tooltip: 'Subtract from selection' },
  { value: 'intersect', tooltip: 'Intersect with selection' },
];

export function resolveSelectionCombineMode(
  baseMode: SelectionCombineMode,
  modifiers?: { shiftKey?: boolean; altKey?: boolean } | null
): SelectionCombineMode {
  if (modifiers?.shiftKey && modifiers?.altKey) return 'intersect';
  if (modifiers?.shiftKey) return 'add';
  if (modifiers?.altKey) return 'subtract';
  return baseMode;
}

export const FILL_METHOD_LABELS: Record<FillMethod, string> = {
  'refer-all': 'All Visible',
  'refer-active': 'Active Layer',
  'refer-reference': 'Reference Layer',
  'enclose-and-fill': 'Enclose and Fill',
  'paint-unfilled': 'Paint Unfilled Area',
  lasso: 'Lasso Fill',
  'lasso-erase': 'Lasso Erase',
};

export const SHAPE_KIND_OPTIONS: ReadonlyArray<Option<ShapeKind>> = [
  { value: 'rectangle', label: 'Rectangle' },
  { value: 'rounded-rect', label: 'Rounded Rect' },
  { value: 'ellipse', label: 'Ellipse' },
  { value: 'triangle', label: 'Triangle' },
  { value: 'polygon', label: 'Polygon' },
  { value: 'star', label: 'Star' },
  { value: 'line', label: 'Line' },
  { value: 'arrow', label: 'Arrow' },
];

export const LIQUIFY_MODE_OPTIONS: ReadonlyArray<Option<LiquifyMode>> = [
  { value: 'push', label: 'Push' },
  { value: 'expand', label: 'Expand' },
  { value: 'pinch', label: 'Pinch' },
  { value: 'push-left', label: 'Push Left' },
  { value: 'push-right', label: 'Push Right' },
  { value: 'twirl-cw', label: 'Twirl CW' },
  { value: 'twirl-ccw', label: 'Twirl CCW' },
  { value: 'reconstruct', label: 'Reconstruct' },
];

export const RETOUCH_MODE_OPTIONS: ReadonlyArray<Option<RetouchMode>> = [
  { value: 'smudge', label: 'Smudge' },
  { value: 'blur', label: 'Blur' },
  { value: 'dodge', label: 'Dodge' },
  { value: 'burn', label: 'Burn' },
  { value: 'clone-stamp', label: 'Clone Stamp' },
];

/** What the retouch strength means in the given mode. */
export function getRetouchStrengthLabel(mode: RetouchMode): string {
  if (mode === 'dodge' || mode === 'burn') return 'Exposure';
  return mode === 'clone-stamp' ? 'Opacity' : 'Strength';
}
