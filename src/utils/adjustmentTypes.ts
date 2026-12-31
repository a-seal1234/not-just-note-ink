import type { AdjustmentType, SliderAdjustmentData } from '../types/editor';

/** Every kind of adjustment layer, in menu order. The values are source strings for `td()`. */
export const ADJUSTMENT_LABELS: Record<AdjustmentType, string> = {
  'brightness-contrast': 'Brightness/Contrast',
  levels: 'Levels',
  curves: 'Tone Curves',
  'hue-saturation': 'Hue/Saturation/Luminosity',
  'color-balance': 'Color Balance',
  'reverse-gradient': 'Reverse Gradient',
  posterization: 'Posterization',
  binarization: 'Binarization',
  'gradient-map': 'Gradient Map',
};

export const ADJUSTMENT_TYPES = Object.keys(ADJUSTMENT_LABELS) as AdjustmentType[];

export function isAdjustmentType(type: unknown): type is AdjustmentType {
  return (ADJUSTMENT_TYPES as unknown[]).includes(type);
}

export type SliderAdjustmentType = SliderAdjustmentData['type'];

export interface AdjustmentSlider {
  key: string;
  label: string;
  min: number;
  max: number;
  initial: number;
}

const slider = (key: string, label: string, min: number, max: number, initial = 0) => ({
  key,
  label,
  min,
  max,
  initial,
});

export const ADJUSTMENT_SLIDERS: Record<SliderAdjustmentType, readonly AdjustmentSlider[]> = {
  'brightness-contrast': [
    slider('brightness', 'Brightness', -100, 100),
    slider('contrast', 'Contrast', -100, 100),
  ],
  'hue-saturation': [
    slider('hue', 'Hue', -180, 180),
    slider('saturation', 'Saturation', -100, 100),
    slider('luminosity', 'Luminosity', -100, 100),
  ],
  posterization: [slider('levels', 'Levels', 2, 32, 4)],
  binarization: [slider('threshold', 'Threshold', 0, 255, 128)],
  'reverse-gradient': [],
};

export function isSliderAdjustmentType(type: AdjustmentType): type is SliderAdjustmentType {
  return Object.prototype.hasOwnProperty.call(ADJUSTMENT_SLIDERS, type);
}

/** The settings of `data`, which can come from a file or a collaborator, limited to the sliders. */
export function sliderAdjustment(type: SliderAdjustmentType, data: object = {}): SliderAdjustmentData {
  const values = ADJUSTMENT_SLIDERS[type].map((s) => {
    const value: unknown = (data as Record<string, unknown>)[s.key];
    return [
      s.key,
      typeof value === 'number' && Number.isFinite(value)
        ? Math.max(s.min, Math.min(s.max, value))
        : s.initial,
    ];
  });
  return { type, ...Object.fromEntries(values) } as SliderAdjustmentData;
}
