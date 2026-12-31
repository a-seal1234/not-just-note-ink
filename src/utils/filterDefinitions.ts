import type { FilterType } from '../types/editor';

/** English names, used as translation keys for dialog titles, toasts and recorded actions. */
export const FILTER_LABELS: Record<FilterType, string> = {
  'gaussian-blur': 'Gaussian Blur',
  'motion-blur': 'Motion Blur',
  'unsharp-mask': 'Unsharp Mask',
  'film-grain': 'Film Grain',
  sharpen: 'Sharpen',
  'hsl-adjust': 'HSV/HSL Adjustment',
  desaturate: 'Desaturate',
  'auto-contrast': 'Auto Contrast',
  'color-to-alpha': 'Color to Alpha',
  halftone: 'Halftone',
  'oil-paint': 'Oil Paint',
  pixelize: 'Pixelize',
  'reduce-colors': 'Reduce Colors',
  'edge-detect': 'Edge Detection',
  emboss: 'Emboss',
  'tone-curve': 'Tone Curves',
  'gradient-map': 'Gradient Map',
  'color-balance': 'Color Balance',
};

/** Filters edited with the same controls as the adjustment layer of that kind. */
export type AdjustmentFilterType = Extract<
  FilterType,
  'tone-curve' | 'gradient-map' | 'color-balance'
>;

/** Filters edited in `FilterModal`. */
export type ControlFilterType = Exclude<FilterType, AdjustmentFilterType>;

export function isAdjustmentFilter(type: FilterType): type is AdjustmentFilterType {
  return type === 'tone-curve' || type === 'gradient-map' || type === 'color-balance';
}

export const HUE_RANGE_IDS = [
  'master',
  'reds',
  'yellows',
  'greens',
  'cyans',
  'blues',
  'magentas',
] as const;
export type HueRangeId = (typeof HUE_RANGE_IDS)[number];

export interface HueRangeValues {
  /** -180..180 */
  hue: number;
  /** -100..100 */
  saturation: number;
  /** -100..100 */
  lightness: number;
}

export type HueRanges = Record<HueRangeId, HueRangeValues>;

export type FilterParams = Record<string, unknown>;

interface ControlBase {
  key: string;
  /** English label, used as the translation key. */
  label: string;
  visibleWhen?: (params: FilterParams) => boolean;
}

export type FilterControl =
  | (ControlBase & {
      kind: 'slider';
      min: number;
      max: number;
      step: number;
      defaultValue: number;
    })
  | (ControlBase & { kind: 'toggle'; defaultValue: boolean })
  | (ControlBase & { kind: 'color'; defaultValue: string })
  | (ControlBase & {
      kind: 'select';
      options: ReadonlyArray<{ value: string; label: string }>;
      defaultValue: string;
    })
  | (ControlBase & { kind: 'hue-ranges' });

function slider(
  key: string,
  label: string,
  [min, max, step]: [number, number, number],
  defaultValue: number
): FilterControl {
  return { kind: 'slider', key, label, min, max, step, defaultValue };
}

export const FILTER_CONTROLS: Record<ControlFilterType, readonly FilterControl[]> = {
  'gaussian-blur': [slider('radius', 'Radius (px)', [1, 100, 1], 5)],
  'motion-blur': [
    slider('distance', 'Distance (px)', [1, 100, 1], 15),
    slider('angle', 'Angle (°)', [0, 360, 1], 0),
  ],
  'unsharp-mask': [
    slider('radius', 'Radius (px)', [0.5, 20, 0.5], 2),
    slider('amount', 'Amount', [0.1, 5, 0.1], 1.5),
    slider('threshold', 'Threshold', [0, 255, 1], 0),
  ],
  'film-grain': [
    slider('intensity', 'Intensity (%)', [1, 100, 1], 25),
    slider('size', 'Grain Size (px)', [1, 4, 0.5], 1),
    { kind: 'toggle', key: 'monochromatic', label: 'Monochromatic Grain', defaultValue: true },
  ],
  sharpen: [slider('strength', 'Strength (%)', [1, 100, 1], 40)],
  'hsl-adjust': [
    {
      kind: 'select',
      key: 'model',
      label: 'Color Model',
      options: [
        { value: 'hsl', label: 'HSL' },
        { value: 'hsv', label: 'HSV' },
      ],
      defaultValue: 'hsl',
      visibleWhen: (p) => p.colorize !== true,
    },
    { kind: 'hue-ranges', key: 'ranges', label: 'Color Range' },
    { kind: 'toggle', key: 'colorize', label: 'Colorize', defaultValue: false },
  ],
  desaturate: [
    {
      kind: 'select',
      key: 'method',
      label: 'Method',
      options: [
        { value: 'luminosity', label: 'Luminosity' },
        { value: 'lightness', label: 'Lightness' },
        { value: 'average', label: 'Average' },
        { value: 'max', label: 'Brightest' },
        { value: 'min', label: 'Darkest' },
      ],
      defaultValue: 'luminosity',
    },
  ],
  'auto-contrast': [
    slider('clip', 'Ignore Extremes (%)', [0, 5, 0.1], 0.5),
    { kind: 'toggle', key: 'perChannel', label: 'Remove Color Cast', defaultValue: false },
  ],
  'color-to-alpha': [
    { kind: 'color', key: 'color', label: 'Color to Remove', defaultValue: '#ffffff' },
    slider('tolerance', 'Tolerance (%)', [0, 90, 1], 0),
  ],
  halftone: [
    {
      kind: 'select',
      key: 'mode',
      label: 'Ink',
      options: [
        { value: 'mono', label: 'One Color' },
        { value: 'color', label: 'Artwork Colors' },
        { value: 'cmyk', label: 'CMYK Print' },
      ],
      defaultValue: 'mono',
    },
    {
      kind: 'select',
      key: 'pattern',
      label: 'Pattern',
      options: [
        { value: 'dot', label: 'Dots' },
        { value: 'line', label: 'Lines' },
        { value: 'diamond', label: 'Diamonds' },
      ],
      defaultValue: 'dot',
    },
    slider('size', 'Dot Size (px)', [3, 64, 1], 8),
    slider('angle', 'Angle (°)', [0, 180, 1], 45),
    {
      kind: 'color',
      key: 'inkColor',
      label: 'Ink Color',
      defaultValue: '#000000',
      visibleWhen: (p) => p.mode === 'mono',
    },
    {
      kind: 'toggle',
      key: 'transparent',
      label: 'Transparent Background',
      defaultValue: false,
      visibleWhen: (p) => p.mode !== 'cmyk',
    },
  ],
  'oil-paint': [
    slider('radius', 'Brush Size (px)', [1, 16, 1], 5),
    slider('detail', 'Detail', [4, 32, 1], 16),
  ],
  pixelize: [slider('size', 'Block Size (px)', [2, 128, 1], 12)],
  'reduce-colors': [
    slider('colors', 'Number of Colors', [2, 64, 1], 8),
    { kind: 'toggle', key: 'dither', label: 'Dithering', defaultValue: false },
  ],
  'edge-detect': [
    slider('strength', 'Strength (%)', [10, 400, 5], 100),
    {
      kind: 'select',
      key: 'output',
      label: 'Output',
      options: [
        { value: 'dark-lines', label: 'Dark Lines' },
        { value: 'light-lines', label: 'Light Lines' },
        { value: 'transparent-lines', label: 'Lines Only' },
      ],
      defaultValue: 'dark-lines',
    },
  ],
  emboss: [
    slider('angle', 'Light Angle (°)', [0, 360, 1], 135),
    slider('height', 'Height (px)', [1, 20, 1], 2),
    slider('amount', 'Amount (%)', [10, 300, 5], 100),
    { kind: 'toggle', key: 'keepColor', label: 'Keep Artwork Colors', defaultValue: false },
  ],
};

export function createDefaultHueRanges(): HueRanges {
  return Object.fromEntries(
    HUE_RANGE_IDS.map((id) => [id, { hue: 0, saturation: 0, lightness: 0 }])
  ) as HueRanges;
}

export function getDefaultFilterParams(type: ControlFilterType): FilterParams {
  return Object.fromEntries(
    FILTER_CONTROLS[type].map((control) => [
      control.key,
      control.kind === 'hue-ranges' ? createDefaultHueRanges() : control.defaultValue,
    ])
  );
}
